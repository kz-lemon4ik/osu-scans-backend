CREATE TABLE replay_writes (osu_id INTEGER NOT NULL, month TEXT NOT NULL, puts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (osu_id, month));
