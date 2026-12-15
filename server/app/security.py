"""Security headers, allowed host names, and a request size limit.

Each is a small ASGI middleware, so you can see exactly what it does to a request or response.
"""
from urllib.parse import urlsplit

from starlette.datastructures import Headers
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse

from .config import settings

# ---------- security headers ----------

# Content-Security-Policy: the browser only runs, loads and connects to what's listed here,
# so injected HTML can't load a script from somewhere else or send your data to another site.
CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self'",                       # only our own .js files: no inline <script>, no eval
    "style-src 'self' 'unsafe-inline'",        # the app sets a few style="" attributes
    "img-src 'self' data: https://avatars.githubusercontent.com https://*.googleusercontent.com",  # profile pictures
    # Where fetch() may go: our API, Claude ratings with your own key, and Ollama on your computer.
    "connect-src 'self' https://api.anthropic.com http://localhost:* http://127.0.0.1:*",
    "worker-src 'self'",                       # the PDF reader's worker
    "frame-src 'self'",                        # the resume PDF preview
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",                  # no other site may put this page in a frame (clickjacking)
])

HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",       # trust our Content-Type; don't guess a .json is HTML or script
    "X-Frame-Options": "DENY",                 # frame-ancestors for older browsers
    "Referrer-Policy": "strict-origin-when-cross-origin",  # other sites see only the domain, not the full URL
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",  # features we never use
    "Cross-Origin-Opener-Policy": "same-origin",  # pages we open can't reach back into this one
}
# HSTS: "only ever use https for this site, for a year". Only sent over https, never on localhost.
HSTS = "max-age=31536000; includeSubDomains"


class SecurityHeaders:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        # The API docs page loads Swagger UI from a CDN, so it keeps the default (no CSP).
        docs = scope["path"] in ("/api/docs", "/api/docs/oauth2-redirect")

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                for k, v in HEADERS.items():
                    if docs and k == "Content-Security-Policy":
                        continue
                    headers.append((k.lower().encode(), v.encode()))
                if settings.secure_cookies:  # base_url is https
                    headers.append((b"strict-transport-security", HSTS.encode()))
            await send(message)

        await self.app(scope, receive, send_with_headers)


# ---------- allowed host names ----------

def allowed_hosts() -> list[str]:
    """Requests must say they're for our own domain (the Host header).
    Stops tricks where a request for another name ends up here and links get built with that name."""
    host = urlsplit(settings.base_url).hostname or "localhost"
    hosts = {host, *settings.extra_hosts}
    if host in ("localhost", "127.0.0.1"):
        hosts |= {"localhost", "127.0.0.1"}
    return sorted(hosts)


class TrustedHosts(TrustedHostMiddleware):
    """Starlette's TrustedHostMiddleware, except /healthz, which the host's health checker
    may call by internal address."""

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope["path"] == "/healthz":
            return await self.app(scope, receive, send)
        return await super().__call__(scope, receive, send)


# ---------- request size limit ----------

KB = 1024
LIMITS = {"/api/import": 5 * 1024 * KB}   # a whole tracker in one go
DEFAULT_LIMIT = 256 * KB                   # anything else: one application, rating, etc.


class BodySizeLimit:
    """Refuse request bodies over the limit with 413, before reading them into memory.
    Bodies must say their size up front (Content-Length). Browsers always do for fetch() with a string
    body; a sender streaming an unknown amount ("chunked") is refused with 411."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = Headers(scope=scope)
        limit = LIMITS.get(scope["path"], DEFAULT_LIMIT)
        length = headers.get("content-length")
        if length is None:
            if "chunked" in headers.get("transfer-encoding", "").lower():
                return await JSONResponse({"detail": "Send a Content-Length."}, status_code=411)(scope, receive, send)
        elif not length.isdigit():
            return await JSONResponse({"detail": "Bad Content-Length."}, status_code=400)(scope, receive, send)
        elif int(length) > limit:
            msg = {"detail": f"Request is too large (limit {limit // KB} KB)."}
            return await JSONResponse(msg, status_code=413)(scope, receive, send)
        await self.app(scope, receive, send)
