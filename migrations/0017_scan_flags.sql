DROP TABLE account_flags;
CREATE TABLE scan_flags (submission_id TEXT PRIMARY KEY, osu_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX scan_flags_osu ON scan_flags (osu_id);
