-- Access keys for assistants and scripts (e.g. a Claude session putting something on the shopping
-- list). A key acts as the user who created it, but ONLY on the routes its scopes allow
-- (auth/apiToken.ts) — never login, never key management, never anything else. No password is
-- involved, and a key is revoked with one tap in the profile.
--
-- Only the SHA-256 of the key is stored; the key itself is shown once, at creation. `prefix` keeps
-- the first characters so the profile can tell keys apart. Keyed by user_id with NO household_id
-- (like webauthn_credential), so RLS-exempt on the demo — where the feature is off anyway.
CREATE TABLE IF NOT EXISTS api_token (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT        NOT NULL,
  token_hash   TEXT        NOT NULL UNIQUE,
  prefix       TEXT        NOT NULL,
  scopes       TEXT[]      NOT NULL DEFAULT '{einkaufsliste}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_api_token_user ON api_token(user_id);
