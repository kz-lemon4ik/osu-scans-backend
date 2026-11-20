CREATE TABLE fix_players (osu_id INTEGER PRIMARY KEY, recent_at INTEGER NOT NULL);
ALTER TABLE fix_list ADD COLUMN due INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fix_list ADD COLUMN leased_until INTEGER;
UPDATE fix_list SET checked_at = first_at WHERE state = 'open' AND checked_at IS NULL;
CREATE INDEX fix_list_due ON fix_list (osu_id) WHERE due = 1;
CREATE INDEX submissions_untracked ON submissions (published_at) WHERE progress_at IS NULL AND visibility = 'public';
CREATE INDEX submissions_unfilled ON submissions (published_at) WHERE plays_at IS NULL AND visibility = 'public';
