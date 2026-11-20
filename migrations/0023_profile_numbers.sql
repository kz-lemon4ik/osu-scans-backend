ALTER TABLE submissions ADD COLUMN current_accuracy REAL;
ALTER TABLE submissions ADD COLUMN potential_accuracy REAL;
ALTER TABLE submissions ADD COLUMN lost_in_top INTEGER;
ALTER TABLE submissions ADD COLUMN include_all INTEGER;
CREATE INDEX accounts_username ON accounts (username COLLATE NOCASE);
