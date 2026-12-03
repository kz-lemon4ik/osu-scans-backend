import gzip
import hashlib
import json
import os
import re
import subprocess
import tarfile
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

LIBRARY = os.environ.get("SCAN_LIBRARY", "http://library.scans")
DUMPS = os.environ.get("SCAN_DUMPS", "http://ppy.dumps")
PROGRESS = "/tmp/library.json"
MODE = re.compile(rb"^\s*Mode\s*:\s*(\d+)", re.MULTILINE)
SENDERS = 16
MAX_MAP = 8 * 1024 * 1024


def standard(data):
    general = data.split(b"[Difficulty]", 1)[0]
    found = MODE.search(general)
    return found is None or found.group(1) == b"0"


def known():
    md5s, after = set(), ""
    while True:
        with urllib.request.urlopen(f"{LIBRARY}/?after={after}", timeout=60) as response:
            page = json.load(response)
        md5s.update(page["md5s"])
        if not page["more"] or not page["md5s"]:
            return md5s
        after = page["md5s"][-1]


def send(md5, packed):
    for attempt in range(5):
        try:
            request = urllib.request.Request(f"{LIBRARY}/{md5}", data=packed, method="PUT")
            with urllib.request.urlopen(request, timeout=60):
                return True
        except urllib.error.HTTPError as error:
            if error.code == 400:
                return False
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(1 + attempt * 2)
    return False


def build(dump):
    have = known()
    counts = {"dump": dump, "files": 0, "standard": 0, "new": 0, "sent": 0, "failed": 0, "known": len(have)}
    lock = threading.Lock()
    room = threading.BoundedSemaphore(SENDERS * 4)

    def save():
        with open(PROGRESS, "w") as file:
            json.dump(counts, file)

    def done(future):
        room.release()
        with lock:
            counts["sent" if future.result() else "failed"] += 1

    source = subprocess.Popen(
        ["bash", "-o", "pipefail", "-c", f"curl -sS --fail {DUMPS}/{dump}_osu_files.tar.bz2 | lbzip2 -d -n 4"],
        stdout=subprocess.PIPE,
    )
    with ThreadPoolExecutor(SENDERS) as pool:
        with tarfile.open(fileobj=source.stdout, mode="r|") as archive:
            for member in archive:
                if not member.isfile() or not member.name.endswith(".osu") or member.size > MAX_MAP:
                    continue
                data = archive.extractfile(member).read()
                counts["files"] += 1
                if not standard(data):
                    continue
                counts["standard"] += 1
                md5 = hashlib.md5(data).hexdigest()
                if md5 in have:
                    continue
                have.add(md5)
                counts["new"] += 1
                room.acquire()
                pool.submit(send, md5, gzip.compress(data, 6)).add_done_callback(done)
                if counts["files"] % 1000 == 0:
                    save()
    if source.wait() != 0:
        raise RuntimeError(f"the dump {dump} could not be read")
    save()
    if counts["failed"] > counts["new"] // 100:
        raise RuntimeError(f"{counts['failed']} maps were not stored")
    meta = {"dump": dump, "maps": counts["standard"], "built_at": int(time.time())}
    request = urllib.request.Request(f"{LIBRARY}/meta.json", data=json.dumps(meta).encode(), method="PUT")
    with urllib.request.urlopen(request, timeout=60):
        pass
    return counts
