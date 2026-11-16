ALTER TABLE replays ADD COLUMN object_key TEXT NOT NULL DEFAULT '';
UPDATE replays SET object_key = 'replays/' || sha256 || '.osr';
