import { sessionOf } from "./auth";
import type { Env } from "./env";
import { filesOf } from "./replays";
import { loadScan } from "./scans";
import { GRADES, MODS, TOP_ROWS, json, ownList, type SavedScan } from "./submissions";

const PAGE = 50;
const MAX_PAGE = 100;
const MAX_IDS = 50;
const NOTABLE_RANK = 50;
const NOTABLE = 12;
const SHOWN = "s.visibility = 'public' AND s.status IN ('unverified', 'verified')";
const LATEST = `${SHOWN} AND s.id = (SELECT t.id FROM submissions t WHERE t.osu_id = s.osu_id AND t.visibility = 'public' AND t.status IN ('unverified', 'verified') ORDER BY t.created_at DESC, t.id DESC LIMIT 1)`;
const HALL = `WITH hall AS (SELECT s.osu_id, a.username, s.made_at, s.status, s.current_pp, s.potential_pp, s.lost_pp, s.lost_ranked, s.global_rank, ROW_NUMBER() OVER (ORDER BY s.lost_pp DESC, s.created_at ASC, s.id) AS place FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id WHERE ${LATEST})`;

interface Row {
  id: string;
  osu_id: number;
  username: string;
  made_at: number;
  visibility: string;
  status: string;
  current_pp: number | null;
  potential_pp: number | null;
  lost_pp: number | null;
  global_rank: number | null;
  lost_total: number;
  lost_ranked: number;
  potential_rank: number | null;
}

interface Page {
  offset: number;
  limit: number;
  potential: boolean;
  gap: boolean;
}

interface Placed {
  osu_id: number;
  username: string;
  made_at: number;
  status: string;
  current_pp: number | null;
  potential_pp: number | null;
  lost_pp: number | null;
  lost_ranked: number;
  global_rank: number | null;
  place: number;
  total: number;
}

function iso(unixS: unknown): string | null {
  const date = typeof unixS === "number" ? new Date(unixS * 1000) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function textOr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOr(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rowOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function rowsOf(scan: SavedScan): { row: Record<string, unknown>; index: number }[] {
  const rows = Array.isArray(scan.lost) ? scan.lost.map((value, index) => ({ row: rowOf(value), index })) : [];
  return rows.filter((entry): entry is { row: Record<string, unknown>; index: number } => entry.row !== null);
}

export function pageOf(url: URL): Page {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? String(PAGE));
  return {
    offset: Number.isInteger(offset) && offset >= 0 ? offset : 0,
    limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_PAGE) : PAGE,
    potential: url.searchParams.get("with") === "potential",
    gap: url.searchParams.get("sort") === "gap",
  };
}

function idsOf(text: string | null): number[] | null {
  if (text === null) {
    return null;
  }
  const ids = text.split(",").filter((part) => /^\d{1,10}$/.test(part)).map(Number).slice(0, MAX_IDS);
  return ids;
}

export async function table(env: Env, url: URL): Promise<Response> {
  const page = pageOf(url);
  const ids = idsOf(url.searchParams.get("ids"));
  const notable = url.searchParams.get("notable") === "1";
  const filter = ids !== null ? "WHERE osu_id IN (SELECT value FROM json_each(?))" : notable ? "WHERE status = 'verified' AND global_rank BETWEEN 1 AND ?" : "WHERE ? IS NULL";
  const order = notable ? "global_rank, place" : "place";
  const { results } = await env.DB.prepare(`${HALL} SELECT *, COUNT(*) OVER () AS total FROM hall ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .bind(ids !== null ? JSON.stringify(ids) : notable ? NOTABLE_RANK : null, notable ? Math.min(page.limit, NOTABLE) : page.limit, page.offset)
    .all<Placed>();
  return json({
    total: results[0]?.total ?? 0,
    rows: results.map((row) => ({
      username: row.username,
      user_id: row.osu_id,
      place: row.place,
      scan_date: iso(row.made_at),
      lost_scores_count: row.lost_ranked,
      total_pp_gain: row.lost_pp,
      current_pp: row.current_pp,
      potential_pp: row.potential_pp,
      global_rank: row.global_rank,
      verified: row.status === "verified",
    })),
  });
}

async function placeOf(db: D1Database, osuId: number): Promise<number | null> {
  const row = await db.prepare(`${HALL} SELECT place FROM hall WHERE osu_id = ?`).bind(osuId).first<{ place: number }>();
  return row?.place ?? null;
}

export function lostScore(row: Record<string, unknown>, replay: string | null): Record<string, unknown> {
  const hits = rowOf(row.hits) ?? {};
  return {
    replay,
    pp: numberOr(row.pp),
    kept_pp: numberOr(row.kept_pp),
    score: numberOr(row.score),
    kept_score: numberOr(row.kept_score),
    beatmap_id: numberOr(row.beatmap_id),
    beatmapset_id: numberOr(row.beatmapset_id),
    artist: textOr(row.artist),
    title: textOr(row.title),
    creator: textOr(row.creator),
    version: textOr(row.version),
    mods: typeof row.mods === "string" && MODS.test(row.mods) ? (row.mods.match(/.{2}/g) ?? []) : [],
    accuracy: numberOr(row.accuracy),
    count100: numberOr(hits.n100),
    count50: numberOr(hits.n50),
    countMiss: numberOr(hits.misses),
    rank: typeof row.grade === "string" && GRADES.has(row.grade) ? row.grade : null,
    status: textOr(row.status),
    score_time: iso(row.unix_time),
  };
}

function potentialRow(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...lostScore(row, null),
    place: numberOr(row.place),
    weight: numberOr(row.weight),
    weighted: numberOr(row.weighted),
    lost: row.lost === true,
    kept_pp: numberOr(row.kept_pp),
  };
}

function gapOf(row: Record<string, unknown>): number {
  const pp = numberOr(row.pp);
  const kept = numberOr(row.kept_pp);
  return pp !== null && kept !== null ? pp - kept : Number.NEGATIVE_INFINITY;
}

function detail(row: Row, scan: SavedScan, page: Page, files: Map<number, string>, place: number | null): Record<string, unknown> {
  const listed = rowsOf(scan);
  const shownRows = page.gap ? [...listed].sort((a, b) => gapOf(b.row) - gapOf(a.row) || a.index - b.index) : listed;
  const potential = rowOf(scan.potential) ?? {};
  const body: Record<string, unknown> = {
    metadata: { analysis_timestamp: iso(row.made_at), user_identifier: row.username, user_id: row.osu_id },
    summary_stats: {
      lost_scores_found: row.lost_ranked,
      lost_scores_total: row.lost_total,
      current_pp: row.current_pp,
      potential_pp: row.potential_pp,
      delta_pp: row.lost_pp,
      current_global_rank: row.global_rank ?? 0,
      current_accuracy: numberOr(potential.current_accuracy),
      potential_accuracy: numberOr(potential.potential_accuracy),
      lost_in_top: numberOr(potential.lost_in_top),
    },
    lost_scores: shownRows.slice(page.offset, page.offset + page.limit).map(({ row: lost, index }) => lostScore(lost, files.get(index) ?? null)),
    total_count: shownRows.length,
    verified: row.status === "verified",
    hall_rank: place,
    potential_rank: row.potential_rank,
  };
  if (page.potential) {
    const top = Array.isArray(potential.rows) ? potential.rows.slice(0, TOP_ROWS) : [];
    body.potential_top = top.flatMap((value) => {
      const entry = rowOf(value);
      return entry ? [potentialRow(entry)] : [];
    });
  }
  return body;
}

const ROW = "SELECT s.id, s.osu_id, a.username, s.made_at, s.visibility, s.status, s.current_pp, s.potential_pp, s.lost_pp, s.global_rank, s.lost_total, s.lost_ranked, s.potential_rank FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id";

async function accountOfIdentifier(db: D1Database, identifier: string): Promise<number | null> {
  const byName = await db.prepare("SELECT osu_id FROM accounts WHERE username = ? COLLATE NOCASE").bind(identifier).first<{ osu_id: number }>();
  if (byName) {
    return byName.osu_id;
  }
  const byPrevious = await db
    .prepare("SELECT a.osu_id FROM accounts a, json_each(a.previous_names) p WHERE p.value = ? COLLATE NOCASE LIMIT 1")
    .bind(identifier)
    .first<{ osu_id: number }>();
  if (byPrevious) {
    return byPrevious.osu_id;
  }
  if (/^\d{1,10}$/.test(identifier)) {
    const byId = await db.prepare("SELECT osu_id FROM accounts WHERE osu_id = ?").bind(Number(identifier)).first<{ osu_id: number }>();
    return byId?.osu_id ?? null;
  }
  return null;
}

async function shown(env: Env, row: Row | null, page: Page, latest: boolean): Promise<Response> {
  const scan = row ? await loadScan(env, row.id) : null;
  if (!row || !scan) {
    return json({ error: "not_found" }, 404);
  }
  return json(detail(row, scan, page, await filesOf(env, row.id), latest ? await placeOf(env.DB, row.osu_id) : null));
}

export async function player(env: Env, identifier: string, page: Page): Promise<Response> {
  const osuId = await accountOfIdentifier(env.DB, identifier);
  if (osuId === null) {
    return json({ error: "not_found" }, 404);
  }
  const row = await env.DB.prepare(`${ROW} WHERE s.osu_id = ? AND ${SHOWN} ORDER BY s.created_at DESC, s.id DESC LIMIT 1`)
    .bind(osuId)
    .first<Row>();
  return shown(env, row, page, true);
}

export async function one(request: Request, env: Env, nowS: number, id: string, page: Page): Promise<Response> {
  const row = await env.DB.prepare(`${ROW} WHERE s.id = ?`).bind(id).first<Row>();
  if (!row) {
    return json({ error: "not_found" }, 404);
  }
  const listed = row.visibility === "public" && (row.status === "unverified" || row.status === "verified");
  if (!listed && (await sessionOf(request, env.DB, nowS)) !== row.osu_id) {
    return json({ error: "not_found" }, 404);
  }
  return shown(env, row, page, false);
}

export async function ownForSite(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await sessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  return json(await ownList(env.DB, osuId));
}
