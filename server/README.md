# findmeajob server (accounts)

A small FastAPI app that serves the existing site in `web/` and adds sign-in with GitHub or Google.
Signed-in users keep their **Applied tracker, hidden jobs and AI ratings** in Postgres, so they follow
them to every device. Resumes, tailored versions and the Claude API key stay in the browser.

The site still works on GitHub Pages without this server: the Sign in button just doesn't appear there.

```
server/
  app/main.py        the app: static site + routers + a same-origin check on writes (CSRF)
  app/security.py    security headers, allowed host names, request size limit
  app/ratelimit.py   per-IP and per-account request limits
  app/auth.py        OAuth login/callback for GitHub and Google, session cookies
  app/api.py         /api/* endpoints, all plain SQL
  app/db.py          connection pool + migration runner
  app/config.py      settings from environment variables
  migrations/        the schema, one .sql file per change, applied in order at startup
  tests/             pytest, against a real throwaway Postgres
web/account.js       the browser side: Sign in menu and syncing
```

## Run it on your computer

1. **Postgres.** Mac: `brew install postgresql@17 && brew services start postgresql@17`, then `createdb findmeajob`.
   (Or Docker: `docker run -d --name pg -e POSTGRES_PASSWORD=pg -p 5432:5432 postgres:17` and use
   `postgresql://postgres:pg@localhost/postgres`.)
2. **A GitHub OAuth app** (takes a minute): https://github.com/settings/developers › OAuth Apps › New OAuth App.
   Homepage `http://localhost:8000`, callback `http://localhost:8000/auth/github/callback`. Copy the client id
   and generate a client secret. Google is optional; see `.env.example`.
3. **Settings:** `cp server/.env.example server/.env` and fill it in.
4. **Start**, from the repository root:
   ```
   python3 -m venv .venv && . .venv/bin/activate
   pip install -r server/requirements-dev.txt
   set -a; . server/.env; set +a
   uvicorn server.app.main:app --reload
   ```
   Open http://localhost:8000 (use `localhost`, not `127.0.0.1`, so it matches the callback URL).
   The tables are created on first start. API docs: http://localhost:8000/api/docs.

Look around the data with `psql findmeajob`, for example:
```sql
\dt
SELECT status, count(*) FROM applications GROUP BY status ORDER BY 2 DESC;
SELECT a.company, a.title, h.status, h.day
  FROM applications a JOIN application_status_history h USING (user_id, uid)
 ORDER BY a.company, h.id;
```

## Tests
```
createdb findmeajob_test
TEST_DATABASE_URL=postgresql://localhost/findmeajob_test pytest server/tests
```
The tests wipe that database each time, so never point them at real data.

## Changing the schema
Add a new file such as `migrations/002_add_salary.sql` with `ALTER TABLE ...`. Each file runs once, in a
transaction, the next time the app starts; `schema_migrations` records which ones ran. Don't edit a file
that has already run anywhere.

## Put it online (free): pages on GitHub Pages, API on Render, database on Neon
The pages stay on GitHub Pages; Render runs only this server. `web/config.js` says where the API is
(`window.FMJ_API_BASE`), and `FRONTEND_URL` (already in `render.yaml`) tells the server where the pages are,
so it lets them call it (CORS) and sends you back there after signing in.

1. **Database (Neon):** sign up at https://neon.com, create a project, and copy its connection string
   (`postgresql://...neon.tech/neondb?sslmode=require`).
2. **Server (Render):** https://dashboard.render.com › New › Blueprint › connect GitHub › pick this repository.
   It reads `render.yaml` and asks for the secret values: paste `DATABASE_URL` from Neon; leave the OAuth
   ones empty for now if you don't have them yet. Create it, wait for the deploy, and note the address,
   e.g. `https://findmeajob.onrender.com`. `https://<address>/api/config` should answer `{"providers":[]}`.
3. **GitHub OAuth app:** https://github.com/settings/developers › New OAuth App. Homepage URL
   `https://alan-acosta1.github.io/findmeajob/`, callback URL `https://<render address>/auth/github/callback`.
   Generate a client secret, then put both in the Render service › Environment (`GITHUB_CLIENT_ID`,
   `GITHUB_CLIENT_SECRET`) and save; Render restarts it. Google is the same with `/auth/google/callback`.
4. **Point the pages at it:** set `window.FMJ_API_BASE = 'https://<render address>';` in `web/config.js`
   and push. The Pages workflow publishes it.

Render redeploys only when `server/` or `render.yaml` change. The free instance sleeps after about
15 minutes without requests, so the first visit after that waits up to a minute before Sign in appears;
the job board itself loads from Pages right away.

## How sign-in works
1. `/auth/github/login` redirects to GitHub with a random `state`, which is also put in a 10-minute cookie.
2. GitHub sends the browser back to `/auth/github/callback?code=...&state=...`. If `state` matches the cookie,
   the server trades the `code` for an access token using the client secret (server to GitHub, never via the browser),
   then reads the profile and verified email.
3. It finds the user by `(provider, provider_user_id)` in `oauth_accounts`, else by the same verified email
   (so GitHub and Google land in one account), else creates one.
4. It makes a random session token, stores its SHA-256 in `sessions`, and sets the token in an `HttpOnly`,
   `SameSite=Lax` cookie (`Secure` on https). Every `/api` call looks the session up.
5. Writes whose `Origin` isn't this site are refused, so another website can't use your cookie.
6. When the pages are on another domain (`FRONTEND_URL`, e.g. GitHub Pages), browsers won't send this server's
   cookie from there. So step 4 changes: the callback redirects to `FRONTEND_URL#login=<one-time code>`. The
   page sends the code to `POST /auth/exchange` (it works once, for 2 minutes) and gets a session token, keeps it
   in localStorage, and sends it as `Authorization: Bearer <token>` on each call. CORS lets only that origin call the API.

## Protection
Requests pass through these layers in order (`app/main.py`):

| Layer | What it stops |
|---|---|
| **Security headers** (`security.py`) | `Content-Security-Policy` lets the page run only our own scripts and talk only to this site, api.anthropic.com and Ollama on localhost, so injected HTML can't load or send anything elsewhere. `frame-ancestors 'none'` / `X-Frame-Options: DENY` stop other sites framing the page (clickjacking). `nosniff` stops the browser treating a file as another type. `Referrer-Policy` sends other sites only the domain. `Permissions-Policy` turns off camera, mic and location. `Strict-Transport-Security` (https only) makes browsers always use https. |
| **Allowed hosts** (Starlette's `TrustedHostMiddleware`) | Requests whose `Host` isn't BASE_URL's domain (or `ALLOWED_HOSTS`) get 400. `/healthz` is exempt for the host's health checks. |
| **Size limit** | Bodies over 256 KB (5 MB for `/api/import`) get 413 before they're read. |
| **Rate limits** (`ratelimit.py`) | 429 with `Retry-After` past: 300 requests/min per IP overall; 20 sign-in requests/min per IP; per signed-in browser 120 reads/min, 120 saves/min and 10 imports/hour. Counters are in memory, so they reset on restart and are per instance. |
| **Same-origin writes** | POST/PUT/DELETE from another website's page get 403 (CSRF). |

Ollama on another machine (not localhost) would be blocked by the CSP's `connect-src`; add its address there if you need that.

## Syncing (web/account.js)
- First sign-in on a browser uploads what it already had (`POST /api/import`); the account's copy wins on conflicts.
- After that, every change is diffed against the last copy the server confirmed and sent as
  `PUT`/`DELETE /api/applications/{uid}` and `/api/hidden/{job_id}`. New AI ratings go to `PUT /api/ratings/{job_id}`.
- Coming back to the tab re-reads the account, so changes from your phone show up.
- Sign out clears the tracker from that browser; it stays in your account.
