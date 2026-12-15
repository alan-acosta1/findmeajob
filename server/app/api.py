"""JSON API for a signed-in user's tracker data. Every query is scoped by user_id."""
from datetime import date as Day

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field, field_validator

from . import db
from .auth import SESSION_COOKIE, current_user, user_from_request
from .config import settings

router = APIRouter(prefix="/api")

STATUSES = {"applied", "oa", "phone", "interview", "final", "offer", "rejected", "ghosted", "withdrawn"}


# ---------- request bodies ----------

def _day(v):
    """The browser stores dates as 'YYYY-MM-DD' strings and '' for none."""
    if v in (None, ""):
        return None
    return Day.fromisoformat(str(v)[:10])


class HistoryItem(BaseModel):
    status: str
    date: Day | None = None

    @field_validator("date", mode="before")
    @classmethod
    def _date(cls, v):
        return _day(v)


class Application(BaseModel):
    uid: str = Field(min_length=1, max_length=100)
    job_id: str | None = None
    company: str = Field(min_length=1, max_length=300)
    title: str = Field(min_length=1, max_length=300)
    job_type: str = "internship"
    location: str = ""
    url: str = ""
    role_category: str | None = None
    date_posted: Day | None = None
    source: str = "manual"
    applied_date: Day
    status: str = "applied"
    status_updated: Day | None = None
    next_step: str = ""
    next_date: Day | None = None
    contact: str = ""
    resume: str = ""
    notes: str = Field("", max_length=20000)
    history: list[HistoryItem] = []

    @field_validator("date_posted", "applied_date", "status_updated", "next_date", mode="before")
    @classmethod
    def _dates(cls, v):
        return _day(v)

    @field_validator("job_type")
    @classmethod
    def _type(cls, v):
        return v if v in ("internship", "fulltime") else "internship"

    @field_validator("status")
    @classmethod
    def _status(cls, v):
        if v not in STATUSES:
            raise ValueError(f"unknown status {v!r}")
        return v

    @field_validator("location", "url", "next_step", "contact", "resume", "source", mode="before")
    @classmethod
    def _text(cls, v):
        return "" if v is None else str(v)


class Rating(BaseModel):
    resume_hash: str = ""
    score: int = Field(ge=0, le=100)
    details: dict = {}


class RatingItem(Rating):
    job_id: str


class ImportBody(BaseModel):
    # Caps keep one request from being enormous; far above what a real tracker holds.
    applications: list[Application] = Field([], max_length=5000)
    hidden: list[str] = Field([], max_length=20000)
    ratings: list[RatingItem] = Field([], max_length=20000)


# ---------- SQL ----------

APP_COLS = ["job_id", "company", "title", "job_type", "location", "url", "role_category", "date_posted", "source",
            "applied_date", "status", "status_updated", "next_step", "next_date", "contact", "resume", "notes"]


def _save_application(c, user_id: int, a: Application, overwrite: bool = True) -> bool:
    """Insert or update one application and its history. With overwrite=False an existing row is left alone."""
    cols = ", ".join(APP_COLS)
    marks = ", ".join(["%s"] * len(APP_COLS))
    on_conflict = ("DO UPDATE SET " + ", ".join(f"{k} = EXCLUDED.{k}" for k in APP_COLS) + ", updated_at = now()") if overwrite else "DO NOTHING"
    row = c.execute(
        f"INSERT INTO applications (user_id, uid, {cols}) VALUES (%s, %s, {marks}) "
        f"ON CONFLICT (user_id, uid) {on_conflict} RETURNING uid",
        (user_id, a.uid, *[getattr(a, k) for k in APP_COLS]),
    ).fetchone()
    if not row:
        return False
    # The history list is small, so replacing it is simpler than diffing it.
    c.execute("DELETE FROM application_status_history WHERE user_id = %s AND uid = %s", (user_id, a.uid))
    hist = [(user_id, a.uid, h.status, h.date or a.applied_date) for h in a.history] or [(user_id, a.uid, a.status, a.applied_date)]
    c.cursor().executemany("INSERT INTO application_status_history (user_id, uid, status, day) VALUES (%s, %s, %s, %s)", hist)
    return True


def _iso(v):
    return v.isoformat() if v else ""


def load_state(user_id: int) -> dict:
    with db.conn() as c:
        apps = c.execute(
            """SELECT a.*,
                      COALESCE((SELECT json_agg(json_build_object('status', h.status, 'date', h.day) ORDER BY h.id)
                                  FROM application_status_history h
                                 WHERE h.user_id = a.user_id AND h.uid = a.uid), '[]') AS history
                 FROM applications a
                WHERE a.user_id = %s
                ORDER BY a.applied_date DESC, a.created_at DESC""",
            (user_id,),
        ).fetchall()
        hidden = [r["job_id"] for r in c.execute("SELECT job_id FROM hidden_jobs WHERE user_id = %s ORDER BY hidden_at", (user_id,))]
        ratings = c.execute(
            "SELECT job_id, resume_hash, score, details, rated_at FROM ratings WHERE user_id = %s ORDER BY rated_at",
            (user_id,),
        ).fetchall()
    out = []
    for a in apps:
        out.append({
            "uid": a["uid"], **{k: a[k] for k in APP_COLS},
            **{k: _iso(a[k]) for k in ("date_posted", "applied_date", "status_updated", "next_date")},
            "role_category": a["role_category"], "job_id": a["job_id"],
            "created": int(a["created_at"].timestamp() * 1000), "history": a["history"],
        })
    return {
        "applications": out,
        "hidden": hidden,
        "ratings": [{**r, "rated_at": r["rated_at"].isoformat()} for r in ratings],
    }


# ---------- routes ----------

@router.get("/config")
def config():
    """Lets the page know there's a backend, and which sign-in buttons to show."""
    return {"providers": settings.providers()}


@router.get("/me")
def me(request: Request, response: Response):
    """{"user": {...}} when signed in, {"user": null} when not (200 either way, so the page has no error to log)."""
    user = user_from_request(request)
    if not user and request.cookies.get(SESSION_COOKIE):
        response.delete_cookie(SESSION_COOKIE, path="/")  # expired or signed out elsewhere
    return {"user": user}


@router.get("/state")
def state(user=Depends(current_user)):
    return load_state(user["id"])


@router.put("/applications/{uid}")
def put_application(uid: str, a: Application, user=Depends(current_user)):
    if a.uid != uid:
        raise HTTPException(400, "uid in the URL and the body differ")
    with db.conn() as c:
        _save_application(c, user["id"], a)
    return {"ok": True}


@router.delete("/applications/{uid}")
def delete_application(uid: str, user=Depends(current_user)):
    with db.conn() as c:
        c.execute("DELETE FROM applications WHERE user_id = %s AND uid = %s", (user["id"], uid))
    return {"ok": True}


@router.put("/hidden/{job_id}")
def hide(job_id: str, user=Depends(current_user)):
    with db.conn() as c:
        c.execute("INSERT INTO hidden_jobs (user_id, job_id) VALUES (%s, %s) ON CONFLICT DO NOTHING", (user["id"], job_id))
    return {"ok": True}


@router.delete("/hidden/{job_id}")
def unhide(job_id: str, user=Depends(current_user)):
    with db.conn() as c:
        c.execute("DELETE FROM hidden_jobs WHERE user_id = %s AND job_id = %s", (user["id"], job_id))
    return {"ok": True}


@router.put("/ratings/{job_id}")
def put_rating(job_id: str, r: Rating, user=Depends(current_user)):
    with db.conn() as c:
        c.execute(
            """INSERT INTO ratings (user_id, job_id, resume_hash, score, details) VALUES (%s, %s, %s, %s, %s)
               ON CONFLICT (user_id, job_id, resume_hash)
               DO UPDATE SET score = EXCLUDED.score, details = EXCLUDED.details, rated_at = now()""",
            (user["id"], job_id, r.resume_hash, r.score, Jsonb(r.details)),
        )
    return {"ok": True}


@router.post("/import")
def import_local(body: ImportBody, user=Depends(current_user)):
    """Merge what this browser had before signing in. Rows the account already has win."""
    uid = user["id"]
    added = 0
    with db.conn() as c:
        for a in body.applications:
            added += _save_application(c, uid, a, overwrite=False)
        c.cursor().executemany("INSERT INTO hidden_jobs (user_id, job_id) VALUES (%s, %s) ON CONFLICT DO NOTHING", [(uid, j) for j in body.hidden])
        c.cursor().executemany(
            "INSERT INTO ratings (user_id, job_id, resume_hash, score, details) VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING",
            [(uid, r.job_id, r.resume_hash, r.score, Jsonb(r.details)) for r in body.ratings],
        )
    return {"added_applications": added, **load_state(uid)}


@router.delete("/account")
def delete_account(response: Response, user=Depends(current_user)):
    """Deletes the user and, through ON DELETE CASCADE, everything they own."""
    with db.conn() as c:
        c.execute("DELETE FROM users WHERE id = %s", (user["id"],))
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}
