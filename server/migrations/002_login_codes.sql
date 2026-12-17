-- One-time sign-in codes, for when the site runs on another domain (GitHub Pages) than this API.
-- After OAuth, the server sends the browser back to the site with a code in the URL fragment;
-- the page trades it once, within 2 minutes, for a session token (POST /auth/exchange).
-- Like sessions, only the SHA-256 of the code is stored.
CREATE TABLE login_codes (
    code_hash   bytea  PRIMARY KEY,
    user_id     bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    expires_at  timestamptz NOT NULL
);
