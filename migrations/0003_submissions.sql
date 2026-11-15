CREATE TABLE submissions (
  id TEXT PRIMARY KEY,
  osu_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  made_at INTEGER NOT NULL,
  visibility TEXT NOT NULL,
  status TEXT NOT NULL,
  published_at INTEGER,
  current_pp REAL,
  potential_pp REAL,
  lost_pp REAL,
  global_rank INTEGER,
  lost_total INTEGER NOT NULL,
  lost_ranked INTEGER NOT NULL,
  app TEXT NOT NULL,
  formula TEXT NOT NULL,
  data_hash TEXT NOT NULL,
  size INTEGER NOT NULL
);

CREATE UNIQUE INDEX submissions_hash ON submissions (osu_id, data_hash);

CREATE INDEX submissions_owner ON submissions (osu_id, created_at);

CREATE INDEX submissions_public ON submissions (visibility, status, lost_pp);
