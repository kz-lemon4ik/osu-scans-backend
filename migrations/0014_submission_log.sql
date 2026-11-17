CREATE TABLE submission_log (osu_id INTEGER NOT NULL, at INTEGER NOT NULL);

CREATE INDEX submission_log_owner ON submission_log (osu_id, at);

INSERT INTO submission_log (osu_id, at) SELECT osu_id, last_at FROM submission_clock;

DROP TABLE submission_clock;
