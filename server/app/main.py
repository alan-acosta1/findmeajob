"""findmeajob server: the existing static site, plus accounts.

Run locally (from the repository root):
    uvicorn server.app.main:app --reload
"""
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from . import api, auth, db, ratelimit, security
from .config import settings


@asynccontextmanager
async def lifespan(app: FastAPI):
    if db.pool is None:
        db.open_pool()
    for name in db.migrate():
        print(f"applied migration {name}")
    yield
    db.close_pool()


app = FastAPI(title="findmeajob", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json", redoc_url=None)


def _origin(url: str) -> str:
    u = urlsplit(url)
    return f"{u.scheme}://{u.netloc}"


@app.middleware("http")
async def same_origin_writes(request: Request, call_next):
    """Refuse writes that a different website tries to make with this site's cookie (CSRF).
    Browsers always send Origin on cross-site POST/PUT/DELETE, so a mismatch means another site."""
    if request.method not in ("GET", "HEAD", "OPTIONS"):
        origin = request.headers.get("origin")
        if origin and origin not in (_origin(settings.base_url), settings.frontend_origin):
            return JSONResponse({"detail": "Cross-site request refused"}, status_code=403)
    return await call_next(request)


# Middleware wraps the app like layers of an onion: the one added LAST sees each request FIRST.
# So a request goes: CORS -> security headers -> allowed host -> size limit -> rate limit -> same-origin check -> route.
app.middleware("http")(ratelimit.middleware)
app.add_middleware(security.BodySizeLimit)
app.add_middleware(security.TrustedHosts, allowed_hosts=security.allowed_hosts())
app.add_middleware(security.SecurityHeaders)
if settings.frontend_origin:
    # CORS: let pages from FRONTEND_URL's origin (e.g. https://alan-acosta1.github.io) call this API.
    # Browsers block cross-site fetch() unless the server answers with these headers. No cookies are
    # involved (allow_credentials=False): those pages send the session token in the Authorization header.
    app.add_middleware(
        CORSMiddleware, allow_origins=[settings.frontend_origin], allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "DELETE"], allow_headers=["Authorization", "Content-Type"],
        max_age=600,
    )


@app.get("/healthz")
def healthz():
    with db.conn() as c:
        c.execute("SELECT 1")
    return {"ok": True}


app.include_router(auth.router)
app.include_router(api.router)
# Last, so /api and /auth win: everything else is the existing site in web/.
app.mount("/", StaticFiles(directory=settings.web_dir, html=True), name="web")
