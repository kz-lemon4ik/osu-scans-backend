CREATE TABLE fix_list (osu_id INTEGER NOT NULL, beatmap_id INTEGER NOT NULL, lost_pp REAL NOT NULL, kept_pp REAL NOT NULL, played_at INTEGER, mods TEXT NOT NULL, play TEXT NOT NULL, first_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, later INTEGER NOT NULL DEFAULT 0, in_scan INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, checked_at INTEGER, fixed_at INTEGER, fix TEXT, PRIMARY KEY (osu_id, beatmap_id));
CREATE INDEX fix_list_queue ON fix_list (state, checked_at);
CREATE TABLE medals (osu_id INTEGER NOT NULL, medal TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (osu_id, medal));
ALTER TABLE submissions ADD COLUMN progress_at INTEGER;
