import { accountOf, bearerOf, randomToken, settings, sha256Hex, webSessionOf } from "./auth";
import type { Env } from "./env";
import { snapshot } from "./facts";
import { gateOf } from "./gate";
import { readLimited } from "./maps";
import { countPut, warn } from "./budget";
import { forgetUnused } from "./replays";
import { keyOf } from "./scans";
import { coverageOf, historyOf } from "./timeline";
import { reworksOf } from "./tops";
import { DAY_S, GRADES, HIT_COUNTS, MAX_ID, MAX_PP, MAX_TEXT, MODS, amount, dated, objectOf, whole } from "./values";

const MAX_BODY = 4 * 1024 * 1024;
const HOUR_S = 3600;
const PER_HOUR = 5;
const MAX_ROWS = 20_000;
const ID_BYTES = 16;
const PP_SLACK = 0.001;
const ROW_TEXTS = ["mods", "grade", "status", "artist", "title", "version", "creator"];
const ROW_WHOLES = ["score", "kept_score", "max_combo"];
const MD5 = /^[0-9a-f]{32}$/;
export const MAP_STATUSES = new Set(["ranked", "approved", "qualified", "loved", "pending", "wip", "graveyard", "unknown"]);
export { MODS } from "./values";
export const TOP_ROWS = 200;
const EXTRAS = new Set(["loved", "unranked", "practice"]);
const MAX_EXTRAS = 20_000;
const ONLINE_TEXTS = ["artist", "title", "version", "creator"];

export interface Potential {
  current_pp: number;
  potential_pp: number;
  global_rank?: number | null;
}

export interface SavedScan {
  version: number;
  made_at: number;
  player_id: number;
  player_name?: string;
  lost: Record<string, unknown>[];
  lost_total: number;
  lost_ranked: number;
  potential?: Potential | null;
  timeline?: unknown;
  restored_timeline?: unknown;
  coverage?: unknown;
}

interface Sent {
  app: string;
  formula: string;
  scan: SavedScan;
}

export interface Answer {
  id: string;
  visibility: string;
  status: string;
}

export interface Kept {
  current_accuracy: number | null;
  potential_accuracy: number | null;
  lost_in_top: number | null;
  include_all: number;
  reworks_pp: number | null;
  reworks_rough: number;
}

function finiteOr(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function keptNumbers(scan: SavedScan, nowS: number): Kept {
  const reworks = reworksOf(scan, nowS);
  const potential = objectOf(scan.potential) ?? {};
  return {
    current_accuracy: finiteOr(potential.current_accuracy),
    potential_accuracy: finiteOr(potential.potential_accuracy),
    lost_in_top: finiteOr(potential.lost_in_top),
    include_all: (scan as { include_all?: unknown }).include_all === true ? 1 : 0,
    reworks_pp: reworks?.pp ?? null,
    reworks_rough: reworks?.rough ? 1 : 0,
  };
}

export function privately(response: Response): Response {
  const copy = new Response(response.body, response);
  copy.headers.set("cache-control", "private, no-cache");
  return copy;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32;
}

function optionalId(value: unknown): boolean {
  return value === undefined || value === null || whole(value, MAX_ID);
}

function rowOk(value: unknown, nowS: number): boolean {
  const row = objectOf(value);
  const hits = objectOf(row?.hits);
  return (
    row !== null &&
    hits !== null &&
    amount(row.pp) &&
    amount(row.accuracy, 100) &&
    dated(row.unix_time, nowS) &&
    optionalId(row.beatmap_id) &&
    optionalId(row.beatmapset_id) &&
    ROW_TEXTS.every((key) => typeof row[key] === "string" && (row[key] as string).length <= MAX_TEXT) &&
    GRADES.has(row.grade as string) &&
    MAP_STATUSES.has(row.status as string) &&
    MODS.test(row.mods as string) &&
    ROW_WHOLES.every((key) => whole(row[key], MAX_ID)) &&
    typeof row.beatmap_md5 === "string" &&
    MD5.test(row.beatmap_md5) &&
    HIT_COUNTS.every((key) => whole(hits[key], MAX_ID)) &&
    optionalAmount(row.kept_pp, MAX_PP) &&
    optionalAmount(row.counted_pp, MAX_PP)
  );
}

function potentialRowOk(value: unknown, nowS: number, places = TOP_ROWS): boolean {
  const row = objectOf(value);
  const hits = objectOf(row?.hits);
  return (
    row !== null &&
    hits !== null &&
    whole(row.place, places) &&
    row.place >= 1 &&
    amount(row.pp) &&
    amount(row.weighted) &&
    amount(row.weight, 1) &&
    typeof row.lost === "boolean" &&
    (row.kept_pp === null || row.kept_pp === undefined || amount(row.kept_pp)) &&
    amount(row.accuracy, 100) &&
    dated(row.unix_time, nowS) &&
    optionalId(row.beatmap_id) &&
    optionalId(row.beatmapset_id) &&
    ROW_TEXTS.every((key) => typeof row[key] === "string" && (row[key] as string).length <= MAX_TEXT) &&
    GRADES.has(row.grade as string) &&
    MAP_STATUSES.has(row.status as string) &&
    MODS.test(row.mods as string) &&
    whole(row.score, MAX_ID) &&
    HIT_COUNTS.every((key) => whole(hits[key], MAX_ID))
  );
}

function keptOk(row: Record<string, unknown>, nowS: number): boolean {
  if (row.kept === undefined || row.kept === null) {
    return true;
  }
  const kept = objectOf(row.kept);
  return (
    row.lost === true &&
    kept !== null &&
    potentialRowOk(kept, nowS, MAX_EXTRAS) &&
    kept.lost === false &&
    kept.extra === row.extra &&
    kept.beatmap_id === row.beatmap_id &&
    (kept.kept === undefined || kept.kept === null)
  );
}

function extraRowOk(value: unknown, nowS: number): boolean {
  const row = objectOf(value);
  return row !== null && potentialRowOk(row, nowS, MAX_EXTRAS) && EXTRAS.has(row.extra as string) && keptOk(row, nowS);
}

export function extrasOk(value: unknown, nowS: number): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length <= MAX_EXTRAS && value.every((row) => extraRowOk(row, nowS));
}

function onlineRowOk(value: unknown): boolean {
  const row = objectOf(value);
  return (
    row !== null &&
    whole(row.place, TOP_ROWS) &&
    row.place >= 1 &&
    amount(row.pp) &&
    optionalId(row.beatmap_id) &&
    optionalId(row.beatmapset_id) &&
    (row.accuracy === undefined || amount(row.accuracy, 100)) &&
    (row.mods === undefined || (typeof row.mods === "string" && MODS.test(row.mods))) &&
    ONLINE_TEXTS.every((key) => row[key] === undefined || (typeof row[key] === "string" && (row[key] as string).length <= MAX_TEXT))
  );
}

function optionalAmount(value: unknown, max: number): boolean {
  return value === null || value === undefined || amount(value, max);
}

function potentialOf(value: unknown, nowS: number): Potential | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  const fields = objectOf(value);
  if (!fields) {
    return undefined;
  }
  const { current_pp, potential_pp, global_rank, current_accuracy, potential_accuracy, lost_in_top, rows, online } = fields;
  if (!amount(current_pp) || !amount(potential_pp) || potential_pp < current_pp - PP_SLACK) {
    return undefined;
  }
  if (global_rank !== null && global_rank !== undefined && !whole(global_rank, MAX_ID)) {
    return undefined;
  }
  if (!optionalAmount(current_accuracy, 100) || !optionalAmount(potential_accuracy, 100)) {
    return undefined;
  }
  if (lost_in_top !== null && lost_in_top !== undefined && !whole(lost_in_top, TOP_ROWS)) {
    return undefined;
  }
  if (rows !== undefined && (!Array.isArray(rows) || rows.length > TOP_ROWS || !rows.every((row) => potentialRowOk(row, nowS)))) {
    return undefined;
  }
  if (online !== undefined && (!Array.isArray(online) || online.length > TOP_ROWS || !online.every(onlineRowOk))) {
    return undefined;
  }
  return fields as unknown as Potential;
}

function sentOf(text: string, nowS: number): Sent | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const { app, formula, scan } = objectOf(data) ?? {};
  const fields = objectOf(scan);
  if (!label(app) || !label(formula) || !fields) {
    return null;
  }
  if (
    fields.version !== 1 ||
    !dated(fields.made_at, nowS) ||
    !whole(fields.player_id, MAX_ID) ||
    fields.player_id === 0 ||
    !Array.isArray(fields.lost) ||
    fields.lost.length > MAX_ROWS ||
    !fields.lost.every((row) => rowOk(row, nowS)) ||
    !whole(fields.lost_total, MAX_ROWS) ||
    !whole(fields.lost_ranked, MAX_ROWS) ||
    potentialOf(fields.potential, nowS) === undefined
  ) {
    return null;
  }
  const coverage = coverageOf(fields.coverage, nowS);
  if (coverage) {
    fields.coverage = coverage;
  } else {
    delete fields.coverage;
  }
  const history = coverage?.kind === "none" ? null : historyOf(fields.timeline, nowS);
  if (history) {
    fields.timeline = history;
  } else {
    delete fields.timeline;
  }
  const restored = historyOf(fields.restored_timeline, nowS);
  if (restored) {
    fields.restored_timeline = restored;
  } else {
    delete fields.restored_timeline;
  }
  const potential = objectOf(fields.potential);
  if (potential) {
    delete potential.what_if;
    if (potential.extras !== undefined && !extrasOk(potential.extras, nowS)) {
      delete potential.extras;
    }
  }
  return { app, formula, scan: fields as unknown as SavedScan };
}

async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

async function sameScan(db: D1Database, osuId: number, hash: string): Promise<Answer | null> {
  return db
    .prepare("SELECT id, visibility, status FROM submissions WHERE osu_id = ? AND data_hash = ?")
    .bind(osuId, hash)
    .first<Answer>();
}

export async function waitOf(db: D1Database, osuId: number, nowS: number): Promise<number> {
  const oldest = await db
    .prepare("SELECT at FROM submission_log WHERE osu_id = ? AND at > ? ORDER BY at DESC LIMIT 1 OFFSET ?")
    .bind(osuId, nowS - HOUR_S, PER_HOUR - 1)
    .first<{ at: number }>();
  return oldest ? Math.max(0, HOUR_S - (nowS - oldest.at)) : 0;
}

function tooSoon(wait: number): Response {
  return json({ error: "hourly_limit", retry_after: Math.max(1, wait) }, 429);
}

export async function submit(request: Request, env: Env, nowS: number, ctx: ExecutionContext): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const text = await readLimited(request, MAX_BODY);
  const sent = text === null ? null : sentOf(text, nowS);
  if (!sent) {
    return json({ error: "bad_request" }, 400);
  }
  if (sent.scan.player_id !== osuId) {
    return json({ error: "not_your_scan" }, 403);
  }
  const scanText = JSON.stringify(sent.scan);
  const hash = await sha256Hex(scanText);
  const same = await sameScan(env.DB, osuId, hash);
  if (same) {
    return json(same);
  }
  const wait = await waitOf(env.DB, osuId, nowS);
  if (wait > 0) {
    return tooSoon(wait);
  }
  const id = randomToken(ID_BYTES);
  const potential = sent.scan.potential ?? null;
  const packed = await gzip(scanText);
  await env.SUBMISSIONS.put(keyOf(id), packed, { httpMetadata: { contentType: "application/gzip" } });
  await countPut(env, nowS);
  const inserted = await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO submissions (id, osu_id, created_at, made_at, visibility, status, current_pp, potential_pp, lost_pp, global_rank, lost_total, lost_ranked, app, formula, data_hash, size, current_accuracy, potential_accuracy, lost_in_top, include_all, reworks_pp, reworks_rough) SELECT ?, ?, ?, ?, 'private', 'unverified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM submission_log WHERE osu_id = ? AND at > ?) < ?",
    ).bind(
      id,
      osuId,
      nowS,
      sent.scan.made_at,
      potential?.current_pp ?? null,
      potential?.potential_pp ?? null,
      potential ? Math.max(0, potential.potential_pp - potential.current_pp) : null,
      potential?.global_rank ?? null,
      sent.scan.lost_total,
      sent.scan.lost_ranked,
      sent.app,
      sent.formula,
      hash,
      packed.byteLength,
      ...Object.values(keptNumbers(sent.scan, nowS)),
      osuId,
      nowS - HOUR_S,
      PER_HOUR,
    ),
    env.DB.prepare("INSERT INTO submission_log (osu_id, at) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ?)").bind(osuId, nowS, id),
  ])
    .then(([row]) => row.meta.changes > 0)
    .catch(async (error: unknown) => {
      if (String(error).includes("UNIQUE constraint failed")) {
        return false;
      }
      await env.SUBMISSIONS.delete(keyOf(id));
      throw error;
    });
  if (!inserted) {
    await env.SUBMISSIONS.delete(keyOf(id));
    const raced = await sameScan(env.DB, osuId, hash);
    return raced ? json(raced) : tooSoon(await waitOf(env.DB, osuId, nowS));
  }
  ctx.waitUntil(gateOf(env).restoreEvent(osuId, "submitted").catch(() => undefined));
  await warn(env, nowS, ctx);
  return json({ id, visibility: "private", status: "unverified" }, 201);
}

const OWN_FIELDS = "id, made_at, created_at, visibility, status, current_pp, potential_pp, lost_pp, lost_total, lost_ranked";

export async function ownList(db: D1Database, osuId: number): Promise<Record<string, unknown>[]> {
  const { results } = await db
    .prepare(`SELECT ${OWN_FIELDS} FROM submissions WHERE osu_id = ? ORDER BY created_at DESC, id`)
    .bind(osuId)
    .all();
  return results;
}

export async function listOwn(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  return json(await ownList(env.DB, osuId));
}

export async function setVisibility(
  request: Request,
  env: Env,
  nowS: number,
  id: string,
  visibility: "public" | "private",
): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS, visibility === "public");
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  if (visibility === "private") {
    return unpublishOwn(env, osuId, id);
  }
  const row = await env.DB.prepare("SELECT lost_pp FROM submissions WHERE id = ? AND osu_id = ?")
    .bind(id, osuId)
    .first<{ lost_pp: number | null }>();
  if (!row) {
    return json({ error: "not_found" }, 404);
  }
  if (row.lost_pp === null) {
    return json({ error: "no_potential_top" }, 409);
  }
  const known = await snapshot((path) => gateOf(env).peek(path), osuId);
  const facts = Object.keys(known).length > 0 ? JSON.stringify(known) : null;
  const [published] = await env.DB.batch<Answer>([
    env.DB.prepare("UPDATE submissions SET visibility = 'public', published_at = ?, plays_at = NULL, tops_at = NULL WHERE id = ? RETURNING id, visibility, status").bind(nowS, id),
    env.DB.prepare(
      "INSERT INTO checks (submission_id, queued_at, facts) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ? AND visibility = 'public') ON CONFLICT(submission_id) DO UPDATE SET queued_at = excluded.queued_at, facts = excluded.facts, attempts = 0 WHERE checks.verdict IS NULL",
    ).bind(id, nowS, facts, id),
  ]);
  return json(published.results[0] ?? null);
}

export async function removeOwn(request: Request, env: Env, nowS: number, id: string): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS, false);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  return deleteOwn(env, osuId, id);
}

export async function ownOnSite(request: Request, env: Env, nowS: number, id: string, action: "unpublish" | "delete"): Promise<Response> {
  if (request.headers.get("origin") !== settings(env).site || request.headers.has("authorization")) {
    return json({ error: "forbidden" }, 403);
  }
  const osuId = await webSessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  return action === "unpublish" ? unpublishOwn(env, osuId, id) : deleteOwn(env, osuId, id);
}

async function unpublishOwn(env: Env, osuId: number, id: string): Promise<Response> {
  const owned = await env.DB.prepare("SELECT 1 FROM submissions WHERE id = ? AND osu_id = ?").bind(id, osuId).first();
  if (!owned) {
    return json({ error: "not_found" }, 404);
  }
  const [hidden] = await env.DB.batch<Answer>([
    env.DB.prepare("UPDATE submissions SET visibility = 'private', plays_at = NULL, tops_at = NULL, loved_pp = NULL, unranked_pp = NULL WHERE id = ? RETURNING id, visibility, status").bind(id),
    env.DB.prepare("DELETE FROM lost_plays WHERE submission_id = ?").bind(id),
    env.DB.prepare("DELETE FROM top_plays WHERE submission_id = ?").bind(id),
  ]);
  return json(hidden.results[0] ?? null);
}

async function deleteOwn(env: Env, osuId: number, id: string): Promise<Response> {
  const hidden = await env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE id = ? AND osu_id = ? RETURNING id")
    .bind(id, osuId)
    .first();
  if (!hidden) {
    return json({ error: "not_found" }, 404);
  }
  await erase(env, id, osuId);
  return new Response(null, { status: 204 });
}

export async function erase(env: Env, id: string, osuId: number): Promise<void> {
  await env.SUBMISSIONS.delete(keyOf(id));
  const [, unlinked] = await env.DB.batch<{ sha256: string }>([
    env.DB.prepare("DELETE FROM checks WHERE submission_id = ?").bind(id),
    env.DB.prepare("DELETE FROM submission_replays WHERE submission_id = ? RETURNING sha256").bind(id),
    env.DB.prepare("DELETE FROM lost_plays WHERE submission_id = ?").bind(id),
    env.DB.prepare("DELETE FROM top_plays WHERE submission_id = ?").bind(id),
    env.DB.prepare("DELETE FROM submissions WHERE id = ? AND osu_id = ?").bind(id, osuId),
  ]);
  await forgetUnused(
    env,
    unlinked.results.map((result) => result.sha256),
  );
}
