CREATE TABLE admin_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, osu_id INTEGER NOT NULL, action TEXT NOT NULL, submission_id TEXT, detail TEXT);
CREATE INDEX admin_log_at ON admin_log (at DESC);
