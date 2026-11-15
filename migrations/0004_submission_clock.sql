CREATE TABLE submission_clock (
  osu_id INTEGER PRIMARY KEY,
  last_at INTEGER NOT NULL
);

INSERT INTO submission_clock (osu_id, last_at) SELECT osu_id, MAX(created_at) FROM submissions GROUP BY osu_id;
