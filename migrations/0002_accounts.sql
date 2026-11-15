CREATE TABLE accounts (
  osu_id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  previous_names TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  osu_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX sessions_osu_id ON sessions (osu_id);

CREATE TABLE logins (
  state TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  browser TEXT NOT NULL,
  challenge TEXT,
  port INTEGER,
  code TEXT UNIQUE,
  osu_id INTEGER,
  username TEXT,
  created_at INTEGER NOT NULL
);
