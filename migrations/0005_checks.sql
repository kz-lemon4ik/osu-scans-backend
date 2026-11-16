CREATE TABLE checks (
  submission_id TEXT PRIMARY KEY,
  queued_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  verdict TEXT,
  notes TEXT,
  checked_at INTEGER
);

CREATE INDEX checks_waiting ON checks (verdict, queued_at);
