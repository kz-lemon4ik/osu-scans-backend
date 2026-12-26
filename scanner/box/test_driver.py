import gzip
import hashlib
import http.client
import io
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

import driver


class MapDownload(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.songs = Path(folder.name)
        self.data = b"osu file format v14"
        self.key = hashlib.md5(self.data).hexdigest()
        sleeper = patch("driver.time.sleep")
        sleeper.start()
        self.addCleanup(sleeper.stop)

    def fetch(self, answers):
        with patch("driver.urllib.request.urlopen", side_effect=answers) as request:
            ok = driver.fetch_map(self.key, self.songs)
            return ok, request.call_count

    def test_bad_or_truncated_archive_skips_one_map(self):
        for body in [b"invalid", gzip.compress(self.data)[:-4], gzip.compress(b"another map")]:
            self.assertEqual(self.fetch([io.BytesIO(body) for _ in range(4)]), (False, 4))
        self.assertEqual(list(self.songs.iterdir()), [])

    def test_retry_uses_the_first_valid_copy(self):
        class Broken(io.BytesIO):
            def read(self):
                raise http.client.IncompleteRead(b"partial")
        answers = [Broken(), io.BytesIO(gzip.compress(self.data))]
        self.assertEqual(self.fetch(answers), (True, 2))
        self.assertEqual((self.songs / f"{self.key}.osu").read_bytes(), self.data)

    def test_missing_map_is_not_retried(self):
        missing = urllib.error.HTTPError("http://test", 404, "missing", {}, None)
        self.assertEqual(self.fetch([missing]), (False, 1))

    def test_library_outage_is_reported(self):
        with self.assertRaises(RuntimeError):
            self.fetch([urllib.error.URLError("offline")] * 4)
