import { accountOf, bearerOf, randomToken, sha256Hex } from "./auth";
import type { Env } from "./env";
import { readLimited } from "./maps";

const MAX_BODY = 2 * 1024 * 1024;
const HOUR_S = 3600;
const MAX_ROWS = 20_000;
const ID_BYTES = 16;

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

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function whole(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function label(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 32;
}

function potentialOf(value: unknown): Potential | null | undefined {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "object") {
    return undefined;
  }
  const { current_pp, potential_pp, global_rank } = value as Record<string, unknown>;
  if (!amount(current_pp) || !amount(potential_pp)) {
    return undefined;
  }
  if (global_rank !== null && global_rank !== undefined && !whole(global_rank)) {
    return undefined;
  }
  return value as Potential;
}

function sentOf(text: string): Sent | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) {
    return null;
  }
  const { app, formula, scan } = data as Record<string, unknown>;
  if (!label(app) || !label(formula) || typeof scan !== "object" || scan === null) {
    return null;
  }
  const fields = scan as Record<string, unknown>;
  if (
    fields.version !== 1 ||
    !whole(fields.made_at) ||
    !whole(fields.player_id) ||
    fields.player_id === 0 ||
    !Array.isArray(fields.lost) ||
    fields.lost.length > MAX_ROWS ||
    !whole(fields.lost_total) ||
    !whole(fields.lost_ranked) ||
    potentialOf(fields.potential) === undefined
  ) {
    return null;
  }
  return { app, formula, scan: scan as SavedScan };
}

export function keyOf(id: string): string {
  return `submissions/${id}.json.gz`;
}

async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

export async function loadScan(env: Env, id: string): Promise<SavedScan | null> {
  const object = await env.SUBMISSIONS.get(keyOf(id));
  if (!object) {
    return null;
  }
  return JSON.parse(await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text());
}

async function sameScan(db: D1Database, osuId: number, hash: string): Promise<Answer | null> {
  return db
    .prepare("SELECT id, visibility, status FROM submissions WHERE osu_id = ? AND data_hash = ?")
    .bind(osuId, hash)
    .first<Answer>();
}

export async function submit(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const text = await readLimited(request, MAX_BODY);
  const sent = text === null ? null : sentOf(text);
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
  const id = randomToken(ID_BYTES);
  const potential = sent.scan.potential ?? null;
  const inserted = await env.DB.prepare(
    "INSERT INTO submissions (id, osu_id, created_at, made_at, visibility, status, current_pp, potential_pp, lost_pp, global_rank, lost_total, lost_ranked, app, formula, data_hash, size) SELECT ?, ?, ?, ?, 'private', 'unverified', ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM submissions WHERE osu_id = ? AND created_at > ?)",
  )
    .bind(
      id,
      osuId,
      nowS,
      sent.scan.made_at,
      potential?.current_pp ?? null,
      potential?.potential_pp ?? null,
      potential ? potential.potential_pp - potential.current_pp : null,
      potential?.global_rank ?? null,
      sent.scan.lost_total,
      sent.scan.lost_ranked,
      sent.app,
      sent.formula,
      hash,
      new TextEncoder().encode(scanText).byteLength,
      osuId,
      nowS - HOUR_S,
    )
    .run()
    .catch((error: unknown) => {
      if (String(error).includes("UNIQUE constraint failed")) {
        return null;
      }
      throw error;
    });
  if (!inserted?.meta.changes) {
    const raced = await sameScan(env.DB, osuId, hash);
    if (raced) {
      return json(raced);
    }
    const last = await env.DB.prepare("SELECT MAX(created_at) AS at FROM submissions WHERE osu_id = ?")
      .bind(osuId)
      .first<{ at: number | null }>();
    return json({ error: "one_per_hour", retry_after: Math.max(1, HOUR_S - (nowS - (last?.at ?? nowS))) }, 429);
  }
  try {
    await env.SUBMISSIONS.put(keyOf(id), await gzip(scanText), { httpMetadata: { contentType: "application/gzip" } });
  } catch (error) {
    await env.DB.prepare("DELETE FROM submissions WHERE id = ?").bind(id).run();
    throw error;
  }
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
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const row = await env.DB.prepare("SELECT lost_pp FROM submissions WHERE id = ? AND osu_id = ?")
    .bind(id, osuId)
    .first<{ lost_pp: number | null }>();
  if (!row) {
    return json({ error: "not_found" }, 404);
  }
  if (visibility === "public" && row.lost_pp === null) {
    return json({ error: "no_potential_top" }, 409);
  }
  const statement =
    visibility === "public"
      ? env.DB.prepare(
          "UPDATE submissions SET visibility = 'public', published_at = ? WHERE id = ? RETURNING id, visibility, status",
        ).bind(nowS, id)
      : env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE id = ? RETURNING id, visibility, status").bind(id);
  return json(await statement.first<Answer>());
}

export async function removeOwn(request: Request, env: Env, nowS: number, id: string): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const removed = await env.DB.prepare("DELETE FROM submissions WHERE id = ? AND osu_id = ? RETURNING id").bind(id, osuId).first();
  if (!removed) {
    return json({ error: "not_found" }, 404);
  }
  await env.SUBMISSIONS.delete(keyOf(id));
  return new Response(null, { status: 204 });
}
