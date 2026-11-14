CREATE TABLE maps (
  beatmap_id INTEGER PRIMARY KEY,
  md5 TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  body TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);

CREATE TABLE missing_ids (
  beatmap_id INTEGER PRIMARY KEY,
  checked_at INTEGER NOT NULL
);

CREATE TABLE missing_md5s (
  md5 TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL
);
