CREATE TABLE replays (sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE submission_replays (submission_id TEXT NOT NULL, row INTEGER NOT NULL, sha256 TEXT NOT NULL, PRIMARY KEY (submission_id, row));
CREATE INDEX submission_replays_file ON submission_replays (sha256);
