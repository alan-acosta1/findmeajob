"""Postgres access: a connection pool, plain SQL, and a tiny migration runner.

No ORM on purpose: every query in this app is written out in SQL so you can read
exactly what hits the database. psycopg sends values separately from the SQL text
(the %s placeholders), which is what keeps it safe from SQL injection; never build
a query with f-strings or + on user input.
"""
from contextlib import contextmanager
from pathlib import Path

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import settings

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"

pool: ConnectionPool | None = None


def open_pool(url: str | None = None) -> ConnectionPool:
    global pool
    # min_size=1 keeps one connection warm; managed hosts (Neon, Render) cap connections, so stay small.
    # prepare_threshold=None: no server-side prepared statements, which connection poolers like Neon's
    # "-pooler" address (PgBouncer) may not keep between queries.
    pool = ConnectionPool(url or settings.database_url, min_size=1, max_size=5, kwargs={"row_factory": dict_row, "prepare_threshold": None}, open=True)
    return pool


def close_pool() -> None:
    global pool
    if pool is not None:
        pool.close()
        pool = None


@contextmanager
def conn():
    """A connection inside a transaction: committed when the block ends, rolled back on an error."""
    assert pool is not None, "database pool is not open"
    with pool.connection() as c:
        yield c


def migrate() -> list[str]:
    """Apply every migrations/NNN_*.sql not applied yet, in order. Returns the names applied."""
    applied = []
    with conn() as c:
        c.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        # Two app instances starting at once would race; an advisory lock makes the second one wait.
        c.execute("SELECT pg_advisory_xact_lock(4242)")
        done = {r["name"] for r in c.execute("SELECT name FROM schema_migrations")}
        for f in sorted(MIGRATIONS.glob("*.sql")):
            if f.name in done:
                continue
            c.execute(f.read_text())
            c.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (f.name,))
            applied.append(f.name)
    return applied
