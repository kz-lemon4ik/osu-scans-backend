CREATE TABLE lost_plays (submission_id TEXT NOT NULL, row INTEGER NOT NULL, osu_id INTEGER NOT NULL, place INTEGER NOT NULL, gap REAL NOT NULL, play TEXT NOT NULL, PRIMARY KEY (submission_id, row));
CREATE INDEX lost_plays_gap ON lost_plays (gap DESC);
ALTER TABLE submissions ADD COLUMN plays_at INTEGER;
