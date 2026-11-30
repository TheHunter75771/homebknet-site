-- Account requests for homebknet.us (Worker /api/*). D1 database "homebknet-requests".
-- Apply: npx wrangler d1 migrations apply homebknet-requests --remote
-- Times are Unix milliseconds (UTC). Nothing here is ever a password in clear text: `sealed` is
-- ciphertext only the friend's pickup link can open, and `token_hash` is a SHA-256 of the link secret.

CREATE TABLE requests (
  id           TEXT PRIMARY KEY NOT NULL,   -- 16 random bytes, base64url (22 chars)
  name         TEXT NOT NULL,               -- 1-60 chars
  username     TEXT,                        -- wanted username, ^[a-z0-9._-]{2,32}$, or NULL
  contact      TEXT,                        -- optional, up to 100 chars, or NULL
  token_hash   TEXT NOT NULL,               -- lowercase hex SHA-256 of the pickup token
  pub_key      TEXT NOT NULL,               -- base64url raw P-256 public key (65 bytes)
  state        TEXT NOT NULL DEFAULT 'pending'
               CHECK (state IN ('pending', 'approved', 'denied', 'picked_up')),
  note         TEXT,                        -- deny note, up to 200 chars, or NULL
  sealed       TEXT,                        -- JSON {"v":1,"epk","iv","ct"} while approved, else NULL
  access       TEXT,                        -- access summary shown on the pickup page (approved)
  created_at   INTEGER NOT NULL,
  answered_at  INTEGER,                     -- set by approve or deny
  picked_up_at INTEGER                      -- set by ack on an approved request
);

-- Pending cap and pending-row retention.
CREATE INDEX requests_state_created ON requests (state, created_at);
-- Answered-row retention.
CREATE INDEX requests_answered ON requests (answered_at) WHERE answered_at IS NOT NULL;
-- Admin list, newest first.
CREATE INDEX requests_created ON requests (created_at);

-- Per-client limits per UTC day. The client IP is never stored: `hmac` is the lowercase hex
-- HMAC-SHA-256 of the IP under the IP_SALT secret.
CREATE TABLE ip_counters (
  hmac      TEXT NOT NULL,
  day       TEXT NOT NULL,                  -- UTC date, YYYY-MM-DD
  accepted  INTEGER NOT NULL DEFAULT 0,     -- requests stored today
  bad_codes INTEGER NOT NULL DEFAULT 0,     -- wrong house codes today
  PRIMARY KEY (hmac, day)
);

CREATE INDEX ip_counters_day ON ip_counters (day);
