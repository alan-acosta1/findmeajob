"""Sign in with GitHub or Google (OAuth 2.0 authorization-code flow), and session cookies.

The flow, for either provider:
  1. /auth/{provider}/login   sends the browser to the provider with our client id and a random `state`
                              (also kept in a short-lived cookie, so we know the callback is ours).
  2. The person approves, and the provider sends the browser back to /auth/{provider}/callback?code=...&state=...
  3. The server swaps the code for an access token (this is where the client secret is used; it never
                              reaches the browser), asks the provider who the person is, finds or creates the
                              user row, and starts a session.
  4. The session is a random token. Postgres stores only its SHA-256.
     - Same domain (this server also serves the pages): the token goes in an HttpOnly cookie.
     - Pages on another domain (FRONTEND_URL, e.g. GitHub Pages): browsers won't send this server's cookie
       from there, so the callback redirects to FRONTEND_URL#login=<one-time code>, and the page trades the
       code for the token at POST /auth/exchange and sends it as "Authorization: Bearer <token>".
"""
import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from . import db
from .config import settings

SESSION_COOKIE = "fmj_session"
STATE_COOKIE = "fmj_oauth_state"

router = APIRouter()

PROVIDERS = {
    "github": {
        "authorize": "https://github.com/login/oauth/authorize",
        "token": "https://github.com/login/oauth/access_token",
        "scope": "read:user user:email",
    },
    "google": {
        "authorize": "https://accounts.google.com/o/oauth2/v2/auth",
        "token": "https://oauth2.googleapis.com/token",
        "scope": "openid email profile",
    },
}


def _client(provider: str) -> tuple[str, str]:
    if provider not in settings.providers():
        raise HTTPException(404, f"Sign in with {provider} isn't set up on this server.")
    return getattr(settings, f"{provider}_client_id"), getattr(settings, f"{provider}_client_secret")


def _redirect_uri(provider: str) -> str:
    return f"{settings.base_url}/auth/{provider}/callback"


def _hash(token: str) -> bytes:
    return hashlib.sha256(token.encode()).digest()


# ---------- sessions ----------

def create_session(user_id: int) -> str:
    token = secrets.token_urlsafe(32)
    expires = datetime.now(timezone.utc) + timedelta(days=settings.session_days)
    with db.conn() as c:
        c.execute("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (%s, %s, %s)", (_hash(token), user_id, expires))
        c.execute("DELETE FROM sessions WHERE expires_at < now()")  # tidy up while we're here
    return token


def session_token(request: Request) -> str | None:
    """The session token from "Authorization: Bearer ..." or else the cookie."""
    auth = request.headers.get("authorization", "")
    if auth[:7].lower() == "bearer ":
        return auth[7:].strip() or None
    return request.cookies.get(SESSION_COOKIE)


def user_from_request(request: Request) -> dict | None:
    token = session_token(request)
    if not token:
        return None
    with db.conn() as c:
        return c.execute(
            """SELECT u.id, u.email, u.name, u.avatar_url
                 FROM sessions s JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = %s AND s.expires_at > now()""",
            (_hash(token),),
        ).fetchone()


def current_user(request: Request) -> dict:
    """FastAPI dependency: the signed-in user, or 401."""
    user = user_from_request(request)
    if not user:
        raise HTTPException(401, "Not signed in")
    return user


def _set_cookie(resp, name: str, value: str, max_age: int) -> None:
    resp.set_cookie(name, value, max_age=max_age, httponly=True, secure=settings.secure_cookies, samesite="lax", path="/")


# ---------- users ----------

def upsert_user(provider: str, provider_user_id: str, email: str | None, name: str, avatar_url: str) -> int:
    """Find the user for this login, or link it to the user with the same verified email, or create one."""
    with db.conn() as c:
        row = c.execute(
            "SELECT user_id FROM oauth_accounts WHERE provider = %s AND provider_user_id = %s",
            (provider, provider_user_id),
        ).fetchone()
        if row:
            user_id = row["user_id"]
            c.execute(
                "UPDATE users SET name = %s, avatar_url = %s, email = COALESCE(email, %s) WHERE id = %s",
                (name, avatar_url, email, user_id),
            )
            return user_id
        row = c.execute("SELECT id FROM users WHERE lower(email) = lower(%s)", (email,)).fetchone() if email else None
        if row:
            user_id = row["id"]
        else:
            user_id = c.execute(
                "INSERT INTO users (email, name, avatar_url) VALUES (%s, %s, %s) RETURNING id",
                (email, name, avatar_url),
            ).fetchone()["id"]
        c.execute(
            "INSERT INTO oauth_accounts (provider, provider_user_id, user_id) VALUES (%s, %s, %s)",
            (provider, provider_user_id, user_id),
        )
        return user_id


async def _profile(provider: str, http: httpx.AsyncClient, access_token: str) -> tuple[str, str | None, str, str]:
    """(provider_user_id, verified email or None, name, avatar_url)"""
    auth = {"Authorization": f"Bearer {access_token}"}
    if provider == "github":
        u = (await http.get("https://api.github.com/user", headers=auth)).raise_for_status().json()
        emails = (await http.get("https://api.github.com/user/emails", headers=auth)).json()
        email = next((e["email"] for e in emails if isinstance(e, dict) and e.get("primary") and e.get("verified")), None) if isinstance(emails, list) else None
        return str(u["id"]), email, u.get("name") or u.get("login") or "", u.get("avatar_url") or ""
    u = (await http.get("https://openidconnect.googleapis.com/v1/userinfo", headers=auth)).raise_for_status().json()
    email = u.get("email") if u.get("email_verified") else None
    return str(u["sub"]), email, u.get("name") or "", u.get("picture") or ""


# ---------- routes ----------

@router.get("/auth/{provider}/login")
def login(provider: str):
    client_id, _ = _client(provider)
    state = secrets.token_urlsafe(24)
    p = PROVIDERS[provider]
    params = {"client_id": client_id, "redirect_uri": _redirect_uri(provider), "scope": p["scope"], "state": state}
    if provider == "google":
        params |= {"response_type": "code", "prompt": "select_account"}
    resp = RedirectResponse(f"{p['authorize']}?{urlencode(params)}", status_code=302)
    _set_cookie(resp, STATE_COOKIE, state, max_age=600)
    return resp


@router.get("/auth/{provider}/callback")
async def callback(provider: str, request: Request, code: str = "", state: str = "", error: str = ""):
    client_id, client_secret = _client(provider)
    expected = request.cookies.get(STATE_COOKIE)
    if error:
        back = f"{settings.frontend_url}#signin=cancelled" if settings.frontend_url else "/?signin=cancelled"
        return RedirectResponse(back, status_code=302)
    if not code or not expected or not secrets.compare_digest(state, expected):
        raise HTTPException(400, "Sign-in expired or came from somewhere else. Please try again.")
    async with httpx.AsyncClient(timeout=15, headers={"Accept": "application/json", "User-Agent": "findmeajob"}) as http:
        tok = await http.post(PROVIDERS[provider]["token"], data={
            "client_id": client_id, "client_secret": client_secret, "code": code,
            "redirect_uri": _redirect_uri(provider), "grant_type": "authorization_code",
        })
        access_token = tok.json().get("access_token") if tok.status_code == 200 else None
        if not access_token:
            raise HTTPException(400, "The provider didn't accept the sign-in. Please try again.")
        provider_user_id, email, name, avatar = await _profile(provider, http, access_token)
    user_id = upsert_user(provider, provider_user_id, email, name, avatar)
    if settings.frontend_url:
        # The fragment (#...) never leaves the browser, so the code isn't in any server's logs.
        resp = RedirectResponse(f"{settings.frontend_url}#login={create_login_code(user_id)}", status_code=302)
    else:
        resp = RedirectResponse("/?signin=ok", status_code=302)
        _set_cookie(resp, SESSION_COOKIE, create_session(user_id), max_age=settings.session_days * 86400)
    resp.delete_cookie(STATE_COOKIE, path="/")
    return resp


def create_login_code(user_id: int) -> str:
    code = secrets.token_urlsafe(24)
    with db.conn() as c:
        c.execute("DELETE FROM login_codes WHERE expires_at < now()")
        c.execute("INSERT INTO login_codes (code_hash, user_id, expires_at) VALUES (%s, %s, now() + interval '2 minutes')",
                  (_hash(code), user_id))
    return code


class Exchange(BaseModel):
    code: str = Field(min_length=1, max_length=200)


@router.post("/auth/exchange")
def exchange(body: Exchange):
    """Trade a one-time sign-in code for a session token. Each code works once."""
    with db.conn() as c:
        row = c.execute("DELETE FROM login_codes WHERE code_hash = %s AND expires_at > now() RETURNING user_id",
                        (_hash(body.code),)).fetchone()
    if not row:
        raise HTTPException(400, "Sign-in code expired or already used. Please sign in again.")
    return {"token": create_session(row["user_id"]), "expires_in": settings.session_days * 86400}


@router.post("/auth/logout")
def logout(request: Request):
    token = session_token(request)
    if token:
        with db.conn() as c:
            c.execute("DELETE FROM sessions WHERE token_hash = %s", (_hash(token),))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp
