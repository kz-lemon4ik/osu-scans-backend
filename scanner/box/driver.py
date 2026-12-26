import gzip
import hashlib
import http.client
import http.server
import io
import json
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed

BIN = os.environ.get("SCAN_BIN", "/app/bin")
WORK = os.environ.get("SCAN_WORK", "/work")
JOBS = os.environ.get("SCAN_JOBS", "http://jobs.scans")
LIBRARY = os.environ.get("SCAN_LIBRARY", "http://library.scans")
SERVER = os.environ.get("SCAN_SERVER", "http://api.scans")
TERMS_VERSION = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MD5 = re.compile(r"^[0-9a-f]{32}$")
ID = re.compile(r"^[A-Za-z0-9_-]{22}$")
MAX_REPLAYS = 200_000
MAX_HEAD = 1024 * 1024
MAX_UNPACKED = 256 * 1024 * 1024
JOB_LIMIT_S = 16 * 60
SCAN_LIMIT_S = 12 * 60
PICTURES_LIMIT_S = 4 * 60
MIN_FREE = 512 * 1024 * 1024
FETCHERS = 24
STAY = os.environ.get("SCAN_STAY") == "1"
QUIET_S = int(os.environ.get("SCAN_QUIET_S", "600"))
SEEN = {"at": time.time()}
STATE = {"state": "idle", "job": None}
LOCK = threading.Lock()


def call(url, body=None, method=None, timeout=60):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method or ("POST" if data else "GET"), headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read()


class Abandoned(Exception):
    pass


def report(job, stage, done=None, total=None):
    try:
        answer = call(f"{JOBS}/{job}/progress", {"stage": stage, "done": done, "total": total}, timeout=20)
    except Exception:
        return
    if answer.strip() == b"ignored":
        raise Abandoned()


def program_terms(job_terms):
    try:
        with open(os.path.join(BIN, "terms")) as file:
            terms = file.read().strip()
    except OSError:
        return job_terms
    return terms if TERMS_VERSION.match(terms) else job_terms


def text_at(data, at):
    marker = data[at]
    at += 1
    if marker == 0:
        return "", at
    if marker != 0x0B:
        raise ValueError("not a string")
    length, shift = 0, 0
    while True:
        byte = data[at]
        at += 1
        length |= (byte & 0x7F) << shift
        if not byte & 0x80:
            break
        shift += 7
        if shift > 28:
            raise ValueError("string too long")
    return data[at : at + length].decode("utf-8", "replace"), at + length


def map_of(head):
    if len(head) < 6 or head[0] != 0:
        return None
    md5, _ = text_at(head, 5)
    return md5.lower() if MD5.match(md5.lower()) else None


def unpacked(packed):
    with gzip.GzipFile(fileobj=io.BytesIO(packed)) as stream:
        bundle = stream.read(MAX_UNPACKED + 1)
    if len(bundle) > MAX_UNPACKED:
        raise ValueError("the upload is too big once unpacked")
    return bundle


def unpack(bundle, folder):
    os.makedirs(folder, exist_ok=True)
    names, maps, at = set(), set(), 0
    while at < len(bundle):
        if at + 2 > len(bundle):
            raise ValueError("the upload is cut")
        (name_length,) = struct.unpack_from("<H", bundle, at)
        at += 2
        name = bundle[at : at + name_length].decode("utf-8", "replace")
        at += name_length
        if at + 4 > len(bundle):
            raise ValueError("the upload is cut")
        (size,) = struct.unpack_from("<I", bundle, at)
        at += 4
        head = bundle[at : at + size]
        at += size
        if len(head) != size:
            raise ValueError("the upload is cut")
        name = os.path.basename(name.replace("\\", "/"))
        if not name.lower().endswith(".osr") or name in names or "\0" in name or name.startswith(".") or size > MAX_HEAD:
            continue
        names.add(name)
        if len(names) > MAX_REPLAYS:
            raise ValueError("too many replays")
        with open(os.path.join(folder, name), "wb") as file:
            file.write(head)
        try:
            md5 = map_of(head)
        except (ValueError, IndexError):
            md5 = None
        if md5:
            maps.add(md5)
    return len(names), maps


def fetch_map(md5, songs):
    for attempt in range(4):
        try:
            with urllib.request.urlopen(f"{LIBRARY}/{md5}", timeout=60) as response:
                try:
                    data = gzip.decompress(response.read())
                except (gzip.BadGzipFile, EOFError, zlib.error, http.client.IncompleteRead):
                    data = None
            if data is None or hashlib.md5(data).hexdigest() != md5:
                if attempt == 3:
                    return False
                time.sleep(1 + attempt * 2)
                continue
            with open(os.path.join(songs, f"{md5}.osu"), "wb") as file:
                file.write(data)
            return True
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return False
        except (urllib.error.URLError, OSError, EOFError):
            pass
        time.sleep(1 + attempt * 2)
    raise RuntimeError("the map library did not answer")


def fetch_maps(job, maps, songs):
    os.makedirs(songs, exist_ok=True)
    total, done, found = len(maps), 0, 0
    report(job, "maps", 0, total)
    pool = ThreadPoolExecutor(FETCHERS)
    try:
        for future in as_completed([pool.submit(fetch_map, md5, songs) for md5 in sorted(maps)]):
            done += 1
            found += 1 if future.result() else 0
            if done % 250 == 0:
                if shutil.disk_usage(songs).free < MIN_FREE:
                    raise RuntimeError("the box ran out of disk space")
                report(job, "maps", done, total)
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    report(job, "maps", total, total)
    return found


def settle(home, job):
    config = os.path.join(home, "config", "osu-scans")
    os.makedirs(config, exist_ok=True)
    terms = program_terms(job["terms"])
    settings = {"include_all": True, "terms_agreed": terms, "terms_reported": terms}
    with open(os.path.join(config, "config.json"), "w") as file:
        json.dump(settings, file)
    session = {"token": job["token"], "osu_id": job["osu_id"], "username": job["username"], "server": SERVER}
    path = os.path.join(config, "session.json")
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(session, file)
    return {
        **{key: value for key, value in os.environ.items() if key in ("PATH", "LANG", "TZ")},
        "HOME": home,
        "XDG_CONFIG_HOME": os.path.join(home, "config"),
        "XDG_DATA_HOME": os.path.join(home, "data"),
        "XDG_CACHE_HOME": os.path.join(home, "cache"),
        "OSU_SCANS_SERVER": SERVER,
    }


def last_line(text):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    for line in reversed(lines):
        if line.startswith("error:"):
            return line[len("error:") :].strip()
    return lines[-1] if lines else "the scan stopped"


def scan(job):
    folder = os.path.join(WORK, job["id"])
    shutil.rmtree(folder, ignore_errors=True)
    osu = os.path.join(folder, "osu")
    replays = os.path.join(osu, "Data", "r")
    songs = os.path.join(osu, "Songs")
    try:
        report(job["id"], "replays")
        bundle = unpacked(call(f"{JOBS}/{job['id']}/heads", timeout=120))
        count, maps = unpack(bundle, replays)
        del bundle
        if count == 0:
            return {"state": "failed", "error": "No replays came with the upload"}
        fetch_maps(job["id"], maps, songs)
        env = settle(os.path.join(folder, "home"), job)
        report(job["id"], "scan")
        waiting = os.path.join(folder, "waiting.json")
        command = [f"{BIN}/osu-scans", "submit", "--osu-dir", osu, "--songs-dir", songs, f"--player={job['username']}", "--replays-to", waiting]
        done = subprocess.run(command, env=env, capture_output=True, text=True, timeout=SCAN_LIMIT_S)
        if done.returncode != 0 or not os.path.exists(waiting):
            return {"state": "failed", "error": last_line(done.stderr)}
        with open(waiting) as file:
            sent = json.load(file)
        PUBLISHED[job["id"]] = {"state": "done", "submission_id": sent["id"], "replays": sent["replays"], "warning": "Pictures took too long"}
        report(job["id"], "pictures")
        warning = None
        try:
            drawn = subprocess.run([f"{BIN}/osu-scans-gui", "share-images", sent["folder"]], env=env, capture_output=True, text=True, timeout=PICTURES_LIMIT_S)
            if drawn.returncode != 0:
                warning = "Pictures: " + last_line(drawn.stderr)
        except subprocess.TimeoutExpired:
            warning = "Pictures took too long"
        outcome = {"state": "done", "submission_id": sent["id"], "replays": sent["replays"]}
        return {**outcome, "warning": warning} if warning else outcome
    except subprocess.TimeoutExpired:
        return {"state": "failed", "error": "The scan took too long"}
    except Abandoned:
        os._exit(0)
    except Exception as error:
        return {"state": "failed", "error": str(error)[:300] or "The scan stopped"}
    finally:
        shutil.rmtree(folder, ignore_errors=True)


def leave_if_idle():
    if STAY:
        return
    time.sleep(1)
    with LOCK:
        idle = STATE["state"] != "running"
    if idle:
        os._exit(0)


def leave_when_quiet():
    while True:
        time.sleep(min(60, QUIET_S))
        with LOCK:
            quiet = STATE["state"] not in ("running", "finishing") and time.time() - SEEN["at"] > QUIET_S
        if quiet:
            os._exit(0)


PUBLISHED = {}


def finish_now(job, outcome):
    for attempt in range(5):
        try:
            call(f"{JOBS}/{job['id']}/finish", outcome, timeout=60)
            return
        except Exception:
            time.sleep(2 + attempt * 3)


def watchdog(job):
    time.sleep(JOB_LIMIT_S)
    with LOCK:
        late = STATE.get("job") == job["id"] and STATE.get("state") == "running"
    if late:
        finish_now(job, PUBLISHED.get(job["id"]) or {"state": "failed", "error": "The scan took too long"})
        os._exit(1)


def run(job):
    threading.Thread(target=watchdog, args=(job,), daemon=True).start()
    outcome = scan(job)
    with LOCK:
        STATE.update(state="finishing", job=None, last=job["id"], finished=time.time())
    finish_now(job, outcome)
    PUBLISHED.pop(job["id"], None)
    with LOCK:
        if STATE["state"] == "finishing":
            STATE["state"] = "idle"
    leave_if_idle()


def library(dump):
    import library as builder

    try:
        built = builder.build(dump)
        with LOCK:
            STATE.update(state="done", job=None, library=built)
        leave_if_idle()
    except Exception as error:
        with LOCK:
            STATE.update(state="failed", job=None, error=str(error)[:500])


def valid(job):
    return (
        isinstance(job, dict)
        and isinstance(job.get("id"), str)
        and ID.match(job["id"])
        and isinstance(job.get("osu_id"), int)
        and isinstance(job.get("username"), str)
        and 0 < len(job["username"]) <= 32
        and isinstance(job.get("token"), str)
        and isinstance(job.get("terms"), str)
        and TERMS_VERSION.match(job["terms"])
    )


class Handler(http.server.BaseHTTPRequestHandler):
    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        SEEN["at"] = time.time()
        length = int(self.headers.get("content-length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"null")
        except ValueError:
            return self.answer(400, {"error": "bad request"})
        with LOCK:
            if STATE["state"] == "running":
                return self.answer(409, {"error": "busy", "job": STATE["job"]})
            if self.path == "/run" and valid(body):
                STATE.clear()
                STATE.update(state="running", job=body["id"], started=time.time())
                threading.Thread(target=run, args=(body,), daemon=True).start()
                return self.answer(202, {"job": body["id"]})
            if self.path == "/library" and isinstance(body, dict) and re.match(r"^\d{4}_\d{2}_\d{2}$", str(body.get("dump"))):
                STATE.clear()
                STATE.update(state="running", job="library", started=time.time())
                threading.Thread(target=library, args=(body["dump"],), daemon=True).start()
                return self.answer(202, {"job": "library"})
        self.answer(400, {"error": "bad request"})

    def do_GET(self):
        SEEN["at"] = time.time()
        with LOCK:
            state = dict(STATE)
        progress = {}
        if os.path.exists("/tmp/library.json"):
            try:
                with open("/tmp/library.json") as file:
                    progress = json.load(file)
            except ValueError:
                progress = {}
        self.answer(200, {**state, "progress": progress, "now": time.time()})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    if not STAY:
        threading.Thread(target=leave_when_quiet, daemon=True).start()
    http.server.ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Handler).serve_forever()
