"""Rate limiting: how many requests one visitor may make in a time window.

A sliding-window counter kept in memory. Each key (an IP address, or a signed-in session) has a list of
recent request times; a request is refused with 429 Too Many Requests when the list already holds
`limit` times from the last `window` seconds.

In memory means it's per server process and resets on restart. That's fine for one Render instance.
If you ever run several, move the counters to Postgres or Redis so they're shared.
"""
import hashlib
import math
import threading
import time
from collections import deque
from dataclasses import dataclass

from fastapi import Request
from fastapi.responses import JSONResponse


@dataclass(frozen=True)
class Rule:
    name: str
    limit: int      # requests allowed...
    window: int     # ...per this many seconds


# Sign-in: per IP. Generous for a person, slow for a script hammering GitHub/Google through us.
AUTH = Rule("auth", 20, 60)
# Importing a whole local tracker: per account. It only happens once per browser.
IMPORT = Rule("import", 10, 3600)
# Saves (PUT/DELETE): per account. Clicking Hide on job after job stays well under this.
WRITE = Rule("write", 120, 60)
# Reads: per account.
READ = Rule("read", 120, 60)
# Every /api and /auth request from one IP, signed in or not, so rotating cookies doesn't get around it.
PER_IP = Rule("ip", 300, 60)


class Limiter:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.hits: dict[tuple[str, str], deque[float]] = {}
        self.lock = threading.Lock()
        self.last_sweep = clock()

    def hit(self, rule: Rule, key: str) -> int:
        """Record a request. Returns 0 if allowed, else how many seconds until one would be."""
        now = self.clock()
        with self.lock:
            q = self.hits.setdefault((rule.name, key), deque())
            while q and q[0] <= now - rule.window:
                q.popleft()
            if len(q) >= rule.limit:
                return max(1, math.ceil(q[0] + rule.window - now))
            q.append(now)
            if now - self.last_sweep > 300:  # forget idle visitors so memory doesn't grow forever
                self.hits = {k: v for k, v in self.hits.items() if v and v[-1] > now - 3600}
                self.last_sweep = now
            return 0

    def reset(self):
        with self.lock:
            self.hits.clear()


limiter = Limiter()


def client_ip(request: Request) -> str:
    # Behind Render's proxy, uvicorn --proxy-headers puts the visitor's real IP here.
    return request.client.host if request.client else "unknown"


def rules_for(request: Request) -> list[tuple[Rule, str]]:
    path, method = request.url.path, request.method
    if not (path.startswith("/api/") or path.startswith("/auth/")):
        return []  # the static site isn't limited
    ip = client_ip(request)
    # Key per signed-in browser by its session token (header or cookie) (hashed, so raw tokens aren't kept in memory).
    auth = request.headers.get("authorization", "")
    cookie = auth[7:].strip() if auth[:7].lower() == "bearer " else request.cookies.get("fmj_session")
    who = "s:" + hashlib.sha256(cookie.encode()).hexdigest()[:32] if cookie else "ip:" + ip
    rules = [(PER_IP, ip)]
    if path.startswith("/auth/") and path != "/auth/logout":
        rules.append((AUTH, ip))
    elif path == "/api/import":
        rules.append((IMPORT, who))
    elif path.startswith("/api/"):
        rules.append((READ if method in ("GET", "HEAD") else WRITE, who))
    return rules


async def middleware(request: Request, call_next):
    for rule, key in rules_for(request):
        wait = limiter.hit(rule, key)
        if wait:
            return JSONResponse(
                {"detail": "Too many requests. Please wait a moment and try again."},
                status_code=429, headers={"Retry-After": str(wait)},
            )
    return await call_next(request)
