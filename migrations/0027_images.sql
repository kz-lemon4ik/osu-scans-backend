CREATE TABLE images (osu_id INTEGER NOT NULL, kind TEXT NOT NULL, object_key TEXT NOT NULL, tag TEXT NOT NULL, size INTEGER NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (osu_id, kind));
CREATE TRIGGER images_bytes_added AFTER INSERT ON images BEGIN UPDATE storage_total SET bytes = bytes + NEW.size WHERE id = 1; END;
CREATE TRIGGER images_bytes_resized AFTER UPDATE OF size ON images BEGIN UPDATE storage_total SET bytes = bytes - OLD.size + NEW.size WHERE id = 1; END;
CREATE TRIGGER images_bytes_removed AFTER DELETE ON images BEGIN UPDATE storage_total SET bytes = bytes - OLD.size WHERE id = 1; END;
CREATE TABLE picture_blocks (osu_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, by_id INTEGER NOT NULL);
