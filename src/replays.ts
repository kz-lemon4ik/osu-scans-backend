import { accountOf, bearerOf, randomToken, settings, sha256Hex, webSessionOf } from "./auth";
import { countPut, pausedFor, takeWrite, warn } from "./budget";
import type { Env } from "./env";
import { readBytes } from "./maps";
import { fromAnotherServer, parseReplay, type ReplayFile } from "./osr";
import { chunked } from "./gate";
import { loadScan } from "./scans";
import { removeObjects } from "./objects";

const MAX_REPLAY = 4 * 1024 * 1024;
export const QUOTA = 100 * 1024 * 1024;
const NIGHTCORE = 512;
const DOUBLE_TIME = 64;
const PERFECT = 16384;
const SUDDEN_DEATH = 32;
const ACRONYMS: [number, string][] = [
  [1, "NF"],
  [2, "EZ"],
  [4, "TD"],
  [8, "HD"],
  [16, "HR"],
  [32, "SD"],
  [64, "DT"],
  [256, "HT"],
  [512, "NC"],
  [1024, "FL"],
  [4096, "SO"],
  [16384, "PF"],
];
const RANKED = ACRONYMS.reduce((bits, [bit]) => bits | bit, 0);
const MATCHED = ["mods", "beatmap_md5", "score", "hits", "max_combo", "unix_time"];
const REMEMBERED = 4;
const recentScans = new Map<string, (Record<string, unknown> | null)[]>();

async function lostRowsOf(env: Env, id: string): Promise<(Record<string, unknown> | null)[] | null> {
  const known = recentScans.get(id);
  if (known) {
    return known;
  }
  const scan = await loadScan(env, id);
  if (!scan) {
    return null;
  }
  const rows = (Array.isArray(scan.lost) ? scan.lost : []).map((value) => {
    const fields = fieldsOf(value);
    return fields ? Object.fromEntries(MATCHED.filter((key) => key in fields).map((key) => [key, fields[key]])) : null;
  });
  recentScans.set(id, rows);
  if (recentScans.size > REMEMBERED) {
    recentScans.delete(recentScans.keys().next().value as string);
  }
  return rows;
}

const KEY_BYTES = 9;
const LINK =
  "INSERT INTO submission_replays (submission_id, row, sha256) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ?)";
const RELINK = " ON CONFLICT(submission_id, row) DO UPDATE SET sha256 = excluded.sha256";
const OWN_FILES = "SELECT r.sha256 FROM submission_replays r JOIN submissions s ON s.id = r.submission_id WHERE s.osu_id = ?";
const ROOM = ` AND (? IN (${OWN_FILES}) OR (SELECT COALESCE(SUM(size), 0) FROM replays WHERE sha256 IN (${OWN_FILES})) + ? <= ?)`;

function room(osuId: number, sha256: string, size: number): unknown[] {
  return [sha256, osuId, osuId, size, QUOTA];
}

function replayKey(sha256: string): string {
  return `replays/${sha256}/${randomToken(KEY_BYTES)}.osr`;
}

function acronymsOf(bits: number): string {
  let shown = bits;
  if (shown & NIGHTCORE) {
    shown &= ~DOUBLE_TIME;
  }
  if (shown & PERFECT) {
    shown &= ~SUDDEN_DEATH;
  }
  return ACRONYMS.filter(([bit]) => shown & bit)
    .map(([, name]) => name)
    .join("");
}

function fieldsOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function samePlay(file: ReplayFile, row: Record<string, unknown>): boolean {
  const hits = fieldsOf(row.hits);
  return (
    !fromAnotherServer(file) &&
    (file.mods & ~RANKED) === 0 &&
    acronymsOf(file.mods) === row.mods &&
    file.beatmap_md5 === row.beatmap_md5 &&
    file.score === row.score &&
    file.n300 === hits?.n300 &&
    file.n100 === hits?.n100 &&
    file.n50 === hits?.n50 &&
    file.misses === hits?.misses &&
    file.max_combo === row.max_combo &&
    file.played_at_s === row.unix_time
  );
}

export async function namesOf(db: D1Database, osuId: number): Promise<string[]> {
  const account = await db.prepare("SELECT username, previous_names FROM accounts WHERE osu_id = ?").bind(osuId).first<{ username: string; previous_names: string }>();
  if (!account) {
    return [];
  }
  const previous: unknown = JSON.parse(account.previous_names);
  const names = [account.username, ...(Array.isArray(previous) ? previous : [])];
  return names.filter((name): name is string => typeof name === "string").map((name) => name.toLowerCase());
}

const HASHES_PER_QUERY = 90;

export async function forgetUnused(env: Env, files: string[]): Promise<void> {
  const keys: string[] = [];
  for (const part of chunked([...new Set(files)], HASHES_PER_QUERY)) {
    const { results } = await env.DB.prepare(
      `DELETE FROM replays WHERE sha256 IN (${part.map(() => "?").join(", ")}) AND NOT EXISTS (SELECT 1 FROM submission_replays l WHERE l.sha256 = replays.sha256) RETURNING object_key`,
    )
      .bind(...part)
      .all<{ object_key: string }>();
    keys.push(...results.map((result) => result.object_key));
  }
  await removeObjects(env, keys);
}

export async function attach(request: Request, env: Env, nowS: number, id: string, row: number, ctx: ExecutionContext): Promise<Response> {
  return attachAs(await accountOf(bearerOf(request), env.DB, nowS), request, env, nowS, id, row, ctx);
}

export async function attachOnSite(request: Request, env: Env, nowS: number, id: string, row: number, ctx: ExecutionContext): Promise<Response> {
  if (request.headers.get("origin") !== settings(env).site || request.headers.has("authorization")) {
    return Response.json({ error: "forbidden" }, { status: 403 });
  }
  return attachAs(await webSessionOf(request, env.DB, nowS), request, env, nowS, id, row, ctx);
}

async function attachAs(
  osuId: number | null,
  request: Request,
  env: Env,
  nowS: number,
  id: string,
  row: number,
  ctx: ExecutionContext,
): Promise<Response> {
  if (osuId === null) {
    return Response.json({ error: "login_required" }, { status: 401 });
  }
  if (!(await env.DB.prepare("SELECT 1 FROM submissions WHERE id = ? AND osu_id = ?").bind(id, osuId).first())) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const bytes = await readBytes(request, MAX_REPLAY);
  if (bytes === null) {
    return Response.json({ error: "too_big" }, { status: 413 });
  }
  const lost = await lostRowsOf(env, id);
  if (!lost) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const claimed = lost[row] ?? null;
  if (!claimed) {
    return Response.json({ error: "no_such_play" }, { status: 404 });
  }
  const file = parseReplay(bytes);
  if (!file) {
    return Response.json({ error: "not_a_replay" }, { status: 400 });
  }
  if (!samePlay(file, claimed)) {
    return Response.json({ error: "replay_mismatch" }, { status: 400 });
  }
  if (!(await namesOf(env.DB, osuId)).includes(file.player_name.toLowerCase())) {
    return Response.json({ error: "replay_player" }, { status: 400 });
  }
  const sha256 = await sha256Hex(bytes);
  if (await env.DB.prepare("SELECT 1 FROM submission_replays WHERE submission_id = ? AND sha256 = ? AND row != ?").bind(id, sha256, row).first()) {
    return Response.json({ error: "replay_used" }, { status: 409 });
  }
  const owned = await env.DB.prepare(
    `SELECT COALESCE(SUM(size), 0) AS used, COALESCE(MAX(sha256 = ?), 0) AS held FROM replays WHERE sha256 IN (${OWN_FILES})`,
  )
    .bind(sha256, osuId)
    .first<{ used: number; held: number }>();
  if (!owned?.held && (owned?.used ?? 0) + bytes.length > QUOTA) {
    return Response.json({ error: "quota" }, { status: 409 });
  }
  const previous = await env.DB.prepare("SELECT sha256 FROM submission_replays WHERE submission_id = ? AND row = ?")
    .bind(id, row)
    .first<{ sha256: string }>();
  const linked = await env.DB.prepare(`${LINK} AND EXISTS (SELECT 1 FROM replays WHERE sha256 = ?)${ROOM}${RELINK}`)
    .bind(id, row, sha256, id, sha256, ...room(osuId, sha256, bytes.length))
    .run();
  if (linked.meta.changes === 0) {
    const stored = await store(env, ctx, osuId, nowS, id, row, sha256, bytes);
    if (stored) {
      return stored;
    }
  }
  if (previous && previous.sha256 !== sha256) {
    await forgetUnused(env, [previous.sha256]);
  }
  return Response.json({ sha256 });
}

async function store(
  env: Env,
  ctx: ExecutionContext,
  osuId: number,
  nowS: number,
  id: string,
  row: number,
  sha256: string,
  bytes: Uint8Array,
): Promise<Response | null> {
  if (!(await env.DB.prepare("SELECT 1 FROM submissions WHERE id = ?").bind(id).first())) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  if (await env.DB.prepare("SELECT 1 FROM replays WHERE sha256 = ?").bind(sha256).first()) {
    return Response.json({ error: "quota" }, { status: 409 });
  }
  const wait = await pausedFor(env, nowS, bytes.length);
  if (wait > 0) {
    await warn(env, nowS, ctx, true);
    return Response.json({ error: "replays_paused", retry_after: wait }, { status: 503 });
  }
  if (!(await takeWrite(env, osuId, nowS))) {
    return Response.json({ error: "quota" }, { status: 409 });
  }
  const key = replayKey(sha256);
  await env.SUBMISSIONS.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream" } });
  await countPut(env, nowS);
  const [kept, link] = await env.DB.batch([
    env.DB.prepare("INSERT INTO replays (sha256, size, created_at, object_key) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING").bind(
      sha256,
      bytes.length,
      nowS,
      key,
    ),
    env.DB.prepare(`${LINK}${ROOM}${RELINK}`).bind(id, row, sha256, id, ...room(osuId, sha256, bytes.length)),
  ]);
  if (kept.meta.changes === 0) {
    await env.SUBMISSIONS.delete(key);
  }
  if (link.meta.changes === 0) {
    await forgetUnused(env, [sha256]);
    return (await env.DB.prepare("SELECT 1 FROM submissions WHERE id = ?").bind(id).first())
      ? Response.json({ error: "quota" }, { status: 409 })
      : Response.json({ error: "not_found" }, { status: 404 });
  }
  if (kept.meta.changes > 0) {
    await warn(env, nowS, ctx);
  }
  return null;
}

export async function serve(env: Env, sha256: string): Promise<Response> {
  const shared = await env.DB.prepare(
    "SELECT f.object_key FROM replays f WHERE f.sha256 = ? AND EXISTS (SELECT 1 FROM submission_replays r JOIN submissions s ON s.id = r.submission_id WHERE r.sha256 = f.sha256 AND s.visibility = 'public' AND s.status IN ('unverified', 'verified'))",
  )
    .bind(sha256)
    .first<{ object_key: string }>();
  const object = shared ? await env.SUBMISSIONS.get(shared.object_key) : null;
  if (!object) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  return new Response(object.body, {
    headers: {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${sha256}.osr"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=3600",
    },
  });
}
