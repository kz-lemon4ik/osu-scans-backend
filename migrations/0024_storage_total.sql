CREATE TABLE storage_total (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL);
INSERT INTO storage_total (id, bytes) SELECT 1, (SELECT COALESCE(SUM(size), 0) FROM replays) + (SELECT COALESCE(SUM(size), 0) FROM submissions);
CREATE TRIGGER submissions_bytes_added AFTER INSERT ON submissions BEGIN UPDATE storage_total SET bytes = bytes + NEW.size WHERE id = 1; END;
CREATE TRIGGER submissions_bytes_resized AFTER UPDATE OF size ON submissions BEGIN UPDATE storage_total SET bytes = bytes - OLD.size + NEW.size WHERE id = 1; END;
CREATE TRIGGER submissions_bytes_removed AFTER DELETE ON submissions BEGIN UPDATE storage_total SET bytes = bytes - OLD.size WHERE id = 1; END;
CREATE TRIGGER replays_bytes_added AFTER INSERT ON replays BEGIN UPDATE storage_total SET bytes = bytes + NEW.size WHERE id = 1; END;
CREATE TRIGGER replays_bytes_resized AFTER UPDATE OF size ON replays BEGIN UPDATE storage_total SET bytes = bytes - OLD.size + NEW.size WHERE id = 1; END;
CREATE TRIGGER replays_bytes_removed AFTER DELETE ON replays BEGIN UPDATE storage_total SET bytes = bytes - OLD.size WHERE id = 1; END;
