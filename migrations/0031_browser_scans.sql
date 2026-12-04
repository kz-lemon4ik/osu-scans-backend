CREATE TABLE browser_scans (
  id TEXT PRIMARY KEY,
  osu_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  terms TEXT NOT NULL,
  size INTEGER NOT NULL,
  state TEXT NOT NULL,
  slot TEXT,
  session_hash TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  stage TEXT,
  done INTEGER,
  total INTEGER,
  error TEXT,
  submission_id TEXT,
  replays TEXT
);

CREATE INDEX browser_scans_osu_id ON browser_scans (osu_id, created_at);
CREATE INDEX browser_scans_state ON browser_scans (state, created_at);

CREATE TABLE browser_spend (
  month TEXT PRIMARY KEY,
  scans INTEGER NOT NULL DEFAULT 0,
  usd REAL NOT NULL DEFAULT 0,
  alerted TEXT NOT NULL DEFAULT '[]'
);
