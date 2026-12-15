-- findmeajob accounts: the first schema.
-- Migrations run in filename order, each once, inside a transaction (see app/db.py).
-- To change the schema later, add 002_something.sql instead of editing this file.

-- One row per person.
CREATE TABLE users (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email       text,                      -- verified email from the provider, may be NULL
    name        text NOT NULL DEFAULT '',
    avatar_url  text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now()
);
-- Lets a person sign in with GitHub one day and Google the next and land in the same account.
CREATE UNIQUE INDEX users_email_key ON users (lower(email)) WHERE email IS NOT NULL;

-- Which OAuth logins belong to which user. One user can have several (GitHub + Google).
CREATE TABLE oauth_accounts (
    provider          text   NOT NULL CHECK (provider IN ('github', 'google')),
    provider_user_id  text   NOT NULL,     -- the provider's own id; stable even if the email changes
    user_id           bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX oauth_accounts_user_idx ON oauth_accounts (user_id);

-- Signed-in browsers. The cookie holds a random token; only its SHA-256 is stored,
-- so a leaked database dump can't be used to sign in.
CREATE TABLE sessions (
    token_hash  bytea  PRIMARY KEY,
    user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- The Applied tracker. `uid` is the id the browser already gives each application,
-- so the same row can be updated from any device.
CREATE TABLE applications (
    user_id         bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    uid             text   NOT NULL,
    job_id          text,                  -- feed job id, NULL for jobs added by hand
    company         text   NOT NULL,
    title           text   NOT NULL,
    job_type        text   NOT NULL DEFAULT 'internship' CHECK (job_type IN ('internship', 'fulltime')),
    location        text   NOT NULL DEFAULT '',
    url             text   NOT NULL DEFAULT '',
    role_category   text,
    date_posted     date,
    source          text   NOT NULL DEFAULT 'manual',
    applied_date    date   NOT NULL,
    status          text   NOT NULL DEFAULT 'applied'
                    CHECK (status IN ('applied', 'oa', 'phone', 'interview', 'final', 'offer', 'rejected', 'ghosted', 'withdrawn')),
    status_updated  date,
    next_step       text   NOT NULL DEFAULT '',
    next_date       date,
    contact         text   NOT NULL DEFAULT '',
    resume          text   NOT NULL DEFAULT '',
    notes           text   NOT NULL DEFAULT '',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, uid)
);
CREATE INDEX applications_status_idx ON applications (user_id, status);

-- Every status an application has been through, oldest first.
CREATE TABLE application_status_history (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id   bigint NOT NULL,
    uid       text   NOT NULL,
    status    text   NOT NULL,
    day       date   NOT NULL,
    FOREIGN KEY (user_id, uid) REFERENCES applications (user_id, uid) ON DELETE CASCADE
);
CREATE INDEX status_history_app_idx ON application_status_history (user_id, uid, id);

-- Jobs the person clicked Hide on.
CREATE TABLE hidden_jobs (
    user_id    bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    job_id     text   NOT NULL,
    hidden_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, job_id)
);

-- AI ratings. One per job per resume version (resume_hash), like the browser keeps them.
-- The score gets its own column so it can be sorted and filtered in SQL;
-- the rest of the rating (verdict, matched, missing, tips...) stays as JSON.
CREATE TABLE ratings (
    user_id      bigint  NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    job_id       text    NOT NULL,
    resume_hash  text    NOT NULL DEFAULT '',
    score        integer NOT NULL CHECK (score BETWEEN 0 AND 100),
    details      jsonb   NOT NULL DEFAULT '{}',
    rated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, job_id, resume_hash)
);
