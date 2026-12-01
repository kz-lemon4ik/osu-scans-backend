ALTER TABLE submissions ADD COLUMN reworks_pp REAL;
ALTER TABLE submissions ADD COLUMN reworks_rough INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN loved_pp REAL;
ALTER TABLE submissions ADD COLUMN unranked_pp REAL;
ALTER TABLE submissions ADD COLUMN tops_at INTEGER;
CREATE INDEX submissions_untopped ON submissions (published_at) WHERE tops_at IS NULL AND visibility = 'public';
CREATE TABLE top_plays (submission_id TEXT NOT NULL, kind TEXT NOT NULL, row INTEGER NOT NULL, osu_id INTEGER NOT NULL, pp REAL NOT NULL, play TEXT NOT NULL, PRIMARY KEY (submission_id, kind, row));
CREATE INDEX top_plays_pp ON top_plays (kind, pp DESC);
