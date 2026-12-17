"""Runs against a real, throwaway Postgres database.

    createdb findmeajob_test
    TEST_DATABASE_URL=postgresql://localhost/findmeajob_test pytest server/tests
"""
import os
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

TEST_DB = os.environ.get("TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not TEST_DB, reason="set TEST_DATABASE_URL to a throwaway database")

os.environ.setdefault("GITHUB_CLIENT_ID", "gh-id")
os.environ.setdefault("GITHUB_CLIENT_SECRET", "gh-secret")
os.environ.setdefault("BASE_URL", "http://testserver")
os.environ.setdefault("FRONTEND_URL", "https://pages.test/findmeajob/")  # the site on another domain, like GitHub Pages

from fastapi.testclient import TestClient  # noqa: E402

from server.app import auth, db, ratelimit, security  # noqa: E402
from server.app.config import settings  # noqa: E402
from server.app.main import app  # noqa: E402


@pytest.fixture()
def client():
    db.open_pool(TEST_DB)
    with db.conn() as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
    ratelimit.limiter.reset()
    with TestClient(app) as tc:
        yield tc
    db.close_pool()


def sign_in(client, provider_user_id="1", email="a@example.com"):
    uid = auth.upsert_user("github", provider_user_id, email, "Alan", "")
    client.cookies.set(auth.SESSION_COOKIE, auth.create_session(uid))
    return uid


APP = {
    "uid": "u1", "job_id": "j1", "company": "Acme", "title": "SWE Intern", "job_type": "internship",
    "location": "NYC", "url": "https://acme.test/job", "applied_date": "2026-12-01", "status": "applied",
    "next_step": "", "next_date": "", "contact": "", "resume": "", "notes": "hi",
    "history": [{"status": "applied", "date": "2026-12-01"}],
}


def test_static_site_and_config(client):
    assert client.get("/").status_code == 200
    assert client.get("/api/config").json() == {"providers": ["github"]}
    assert client.get("/api/me").json() == {"user": None}
    assert client.get("/api/state").status_code == 401


def test_applications_round_trip(client):
    sign_in(client)
    assert client.get("/api/me").json()["user"]["name"] == "Alan"
    assert client.put("/api/applications/u1", json=APP).status_code == 200
    changed = {**APP, "status": "oa", "status_updated": "2026-12-05",
               "history": APP["history"] + [{"status": "oa", "date": "2026-12-05"}]}
    assert client.put("/api/applications/u1", json=changed).status_code == 200
    [a] = client.get("/api/state").json()["applications"]
    assert a["status"] == "oa" and a["next_date"] == "" and a["applied_date"] == "2026-12-01"
    assert [h["status"] for h in a["history"]] == ["applied", "oa"]
    assert client.delete("/api/applications/u1").status_code == 200
    assert client.get("/api/state").json()["applications"] == []


def test_bad_status_rejected(client):
    sign_in(client)
    assert client.put("/api/applications/u1", json={**APP, "status": "hired!"}).status_code == 422


def test_hidden_ratings_and_import(client):
    sign_in(client)
    client.put("/api/hidden/j9")
    client.put("/api/ratings/j1", json={"resume_hash": "r1", "score": 80, "details": {"verdict": "good"}})
    client.put("/api/applications/u1", json=APP)
    r = client.post("/api/import", json={
        "applications": [{**APP, "notes": "local copy"}, {**APP, "uid": "u2", "job_id": "j2"}],
        "hidden": ["j9", "j10"],
        "ratings": [{"job_id": "j1", "resume_hash": "r1", "score": 10, "details": {}},
                    {"job_id": "j3", "resume_hash": "r1", "score": 55, "details": {}}],
    }).json()
    assert r["added_applications"] == 1
    assert {a["uid"]: a["notes"] for a in r["applications"]} == {"u1": "hi", "u2": "hi"}  # u1: the account copy wins over "local copy"
    assert r["hidden"] == ["j9", "j10"]
    assert {x["job_id"]: x["score"] for x in r["ratings"]} == {"j1": 80, "j3": 55}


def test_users_cannot_see_each_other(client):
    sign_in(client, "1", "a@example.com")
    client.put("/api/applications/u1", json=APP)
    client.cookies.clear()
    sign_in(client, "2", "b@example.com")
    assert client.get("/api/state").json()["applications"] == []
    client.delete("/api/applications/u1")  # someone else's uid: must not touch it
    with db.conn() as c:
        assert c.execute("SELECT count(*) AS n FROM applications").fetchone()["n"] == 1


def test_same_email_links_accounts(client):
    a = auth.upsert_user("github", "1", "Same@example.com", "Alan", "")
    b = auth.upsert_user("google", "g-1", "same@example.com", "Alan", "")
    assert a == b


def test_cross_site_write_refused(client):
    sign_in(client)
    r = client.put("/api/hidden/j1", headers={"Origin": "https://evil.test"})
    assert r.status_code == 403


def test_logout_and_delete_account(client):
    sign_in(client)
    client.put("/api/applications/u1", json=APP)
    assert client.delete("/api/account").status_code == 200
    with db.conn() as c:
        assert c.execute("SELECT count(*) AS n FROM applications").fetchone()["n"] == 0
    sign_in(client, "5", "c@example.com")
    client.post("/auth/logout", follow_redirects=False)
    assert client.get("/api/me").json()["user"] is None


def test_github_oauth_flow(client, monkeypatch):
    def handler(req: httpx.Request):
        if req.url.path == "/login/oauth/access_token":
            assert b"code=the-code" in req.content and b"client_secret=gh-secret" in req.content
            return httpx.Response(200, json={"access_token": "tok"})
        if req.url.path == "/user":
            return httpx.Response(200, json={"id": 42, "login": "alan", "name": "Alan A", "avatar_url": "https://x/a.png"})
        if req.url.path == "/user/emails":
            return httpx.Response(200, json=[{"email": "alan@example.com", "primary": True, "verified": True}])
        return httpx.Response(404)

    real = httpx.AsyncClient
    monkeypatch.setattr(auth.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))

    r = client.get("/auth/github/login", follow_redirects=False)
    assert r.status_code == 302
    state = parse_qs(urlsplit(r.headers["location"]).query)["state"][0]

    bad = client.get(f"/auth/github/callback?code=the-code&state=wrong", follow_redirects=False)
    assert bad.status_code == 400

    ok = client.get(f"/auth/github/callback?code=the-code&state={state}", follow_redirects=False)
    assert ok.status_code == 302
    back, _, frag = ok.headers["location"].partition("#login=")
    assert back == "https://pages.test/findmeajob/" and frag
    assert "fmj_session" not in ok.cookies  # cross-site: no cookie, a one-time code instead
    client.cookies.clear()

    tok = client.post("/auth/exchange", json={"code": frag}, headers={"Origin": "https://pages.test"}).json()["token"]
    assert client.post("/auth/exchange", json={"code": frag}).status_code == 400  # one use only
    me = client.get("/api/me", headers={"Authorization": f"Bearer {tok}"}).json()["user"]
    assert me["email"] == "alan@example.com" and me["name"] == "Alan A"
    assert client.get("/auth/google/login").status_code == 404  # not configured


def test_rate_limits(client, monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(ratelimit.limiter, "clock", lambda: now[0])
    # sign-in: 20 a minute per IP
    for _ in range(ratelimit.AUTH.limit):
        assert client.get("/auth/github/login", follow_redirects=False).status_code == 302
    r = client.get("/auth/github/login", follow_redirects=False)
    assert r.status_code == 429 and int(r.headers["Retry-After"]) > 0
    # the site itself is never limited
    assert client.get("/").status_code == 200
    # a minute later it works again
    now[0] += 61
    assert client.get("/auth/github/login", follow_redirects=False).status_code == 302

    # writes: 120 a minute per signed-in browser
    sign_in(client)
    for i in range(ratelimit.WRITE.limit):
        assert client.put(f"/api/hidden/j{i}").status_code == 200
    assert client.put("/api/hidden/one-more").status_code == 429
    assert client.get("/api/state").status_code == 200  # reads have their own budget


def test_import_limit(client):
    sign_in(client)
    for _ in range(ratelimit.IMPORT.limit):
        assert client.post("/api/import", json={}).status_code == 200
    assert client.post("/api/import", json={}).status_code == 429


def test_security_headers(client):
    r = client.get("/")
    assert "script-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"
    assert r.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert "strict-transport-security" not in r.headers  # http in tests; only sent over https
    assert client.get("/api/config").headers["x-frame-options"] == "DENY"
    assert "content-security-policy" not in client.get("/api/docs").headers


def test_unknown_host_refused(client):
    assert client.get("/api/config", headers={"Host": "evil.test"}).status_code == 400
    assert client.get("/healthz", headers={"Host": "10.0.0.5:10000"}).status_code == 200


def test_body_size_limit(client):
    sign_in(client)
    big = {**APP, "notes": "x" * (security.DEFAULT_LIMIT + 10)}
    assert client.put("/api/applications/u1", json=big).status_code == 413
    # import allows more
    ok = {"applications": [{**APP, "uid": f"u{i}", "notes": "x" * 1000} for i in range(300)]}
    assert client.post("/api/import", json=ok).status_code == 200
    def chunks():
        yield b"{}"
    assert client.post("/api/import", content=chunks(), headers={"content-type": "application/json"}).status_code == 411


def test_cookie_mode_when_pages_are_served_here(client, monkeypatch):
    monkeypatch.setattr(auth.httpx, "AsyncClient", _fake_github())
    object.__setattr__(settings, "frontend_url", "")
    try:
        state = parse_qs(urlsplit(client.get("/auth/github/login", follow_redirects=False).headers["location"]).query)["state"][0]
        ok = client.get(f"/auth/github/callback?code=the-code&state={state}", follow_redirects=False)
        assert ok.headers["location"] == "/?signin=ok"
        assert client.get("/api/me").json()["user"]["name"] == "Alan A"
    finally:
        object.__setattr__(settings, "frontend_url", "https://pages.test/findmeajob/")


def _fake_github():
    def handler(req: httpx.Request):
        if req.url.path == "/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "tok"})
        if req.url.path == "/user":
            return httpx.Response(200, json={"id": 42, "login": "alan", "name": "Alan A", "avatar_url": ""})
        return httpx.Response(200, json=[{"email": "alan@example.com", "primary": True, "verified": True}])
    real = httpx.AsyncClient
    return lambda **kw: real(transport=httpx.MockTransport(handler), **kw)


def test_cors_and_bearer_from_pages(client):
    uid = auth.upsert_user("github", "7", "p@example.com", "P", "")
    tok = auth.create_session(uid)
    pre = client.options("/api/hidden/j1", headers={
        "Origin": "https://pages.test", "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "authorization,content-type"})
    assert pre.status_code == 200 and pre.headers["access-control-allow-origin"] == "https://pages.test"
    r = client.put("/api/hidden/j1", headers={"Origin": "https://pages.test", "Authorization": f"Bearer {tok}"})
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "https://pages.test"
    assert client.get("/api/state", headers={"Authorization": f"Bearer {tok}"}).json()["hidden"] == ["j1"]
    # other sites get no CORS permission, and their writes are refused
    bad = client.options("/api/hidden/j1", headers={"Origin": "https://evil.test", "Access-Control-Request-Method": "PUT"})
    assert "access-control-allow-origin" not in bad.headers
    assert client.put("/api/hidden/j2", headers={"Origin": "https://evil.test", "Authorization": f"Bearer {tok}"}).status_code == 403
    # sign out ends the token
    client.post("/auth/logout", headers={"Origin": "https://pages.test", "Authorization": f"Bearer {tok}"})
    assert client.get("/api/me", headers={"Authorization": f"Bearer {tok}"}).json()["user"] is None
