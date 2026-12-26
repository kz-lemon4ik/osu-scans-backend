import { sessionOf } from "./auth";
import { onlinePp, withOnline } from "./counted";
import type { Env } from "./env";
import { fieldsOf } from "./facts";
import { topMatches } from "./matches";
import { LATEST, SHOWN } from "./listed";
import { loadScan } from "./scans";
import { MODS, TOP_ROWS, extrasOk, json, keptNumbers, ownList, privately, type SavedScan } from "./submissions";
import { historyOf, shownHistory } from "./timeline";
import { gain, onlineOf, playsOfKind } from "./tops";
import { GRADES } from "./values";

const PAGE = 50;
const MAX_PAGE = 100;
const MAX_IDS = 50;
const NOTABLE_RANK = 50;
const NOTABLE = 12;
const zeroed = (column: string) => `CASE WHEN ROUND(s.${column}, 1) > 0 THEN s.${column} ELSE 0 END`;
const TIE = "s.current_pp DESC, s.created_at ASC, s.id";

const TOPS = {
  lost: { value: "lost_pp", known: "1", orders: { lost: `${zeroed("lost_pp")} DESC, ${TIE}` } },
  reworks: { value: "reworks_pp", known: "s.reworks_pp IS NOT NULL", orders: { lost: `s.reworks_pp ASC, ${TIE}`, gained: `s.reworks_pp DESC, ${TIE}` } },
  loved: { value: "loved_pp", known: "s.loved_pp IS NOT NULL", orders: { lost: `${zeroed("loved_pp")} DESC, ${TIE}` } },
  unranked: { value: "unranked_pp", known: "s.unranked_pp IS NOT NULL", orders: { lost: `${zeroed("unranked_pp")} DESC, ${TIE}` } },
} as const;

type Top = keyof typeof TOPS;

function topOf(text: string | null): Top {
  return text !== null && Object.hasOwn(TOPS, text) ? (text as Top) : "lost";
}

function hallOf(top: Top, gained: boolean): string {
  const { value, known, orders } = TOPS[top];
  const order = gained && "gained" in orders ? orders.gained : orders.lost;
  return `WITH hall AS (SELECT s.osu_id, a.username, s.made_at, s.status, s.current_pp, s.potential_pp, s.lost_pp, s.lost_ranked, s.global_rank, s.${value} AS value, s.reworks_rough AS rough, ROW_NUMBER() OVER (ORDER BY ${order}) AS place FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id WHERE ${LATEST} AND ${known})`;
}

const PLACES = `WITH hall AS (SELECT s.osu_id, ${Object.entries(TOPS)
  .map(([top, { value, known, orders }]) => `s.${value} AS ${top}_value, ROW_NUMBER() OVER (PARTITION BY ${known} ORDER BY ${orders.lost}) AS ${top}_place`)
  .join(", ")} FROM submissions s WHERE ${LATEST}) SELECT * FROM hall WHERE osu_id = ?`;

const SHOWS: Record<Top, (value: number) => boolean> = {
  lost: (value) => Math.round(value * 10) > 0,
  reworks: (value) => Math.round(-value) > 0,
  loved: (value) => Math.round(value * 10) > 0,
  unranked: (value) => Math.round(value * 10) > 0,
};

function placesOf(row: Record<string, number | null> | undefined): Record<Top, number | null> | null {
  return row
    ? (Object.fromEntries(
        (Object.keys(TOPS) as Top[]).map((top) => {
          const value = row[`${top}_value`];
          return [top, value !== null && SHOWS[top](value) ? row[`${top}_place`] : null];
        }),
      ) as Record<Top, number | null>)
    : null;
}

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
  current_accuracy: number | null;
  potential_accuracy: number | null;
  lost_in_top: number | null;
  include_all: number | null;
}

interface Page {
  offset: number;
  limit: number;
  potential: boolean;
  extras: boolean;
  gap: boolean;
  statuses: Status[] | null;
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
  value: number | null;
  rough: number;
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
  const online = onlinePp(scan);
  const rows = Array.isArray(scan.lost) ? scan.lost.map((value, index) => ({ row: rowOf(value), index })) : [];
  return rows
    .filter((entry): entry is { row: Record<string, unknown>; index: number } => entry.row !== null)
    .map(({ row, index }) => ({ row: withOnline(row, online), index }));
}

export function pageOf(url: URL): Page {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? String(PAGE));
  const wanted = new Set((url.searchParams.get("with") ?? "").split(","));
  return {
    offset: Number.isInteger(offset) && offset >= 0 ? offset : 0,
    limit: Number.isInteger(limit) && limit >= 0 ? Math.min(limit, MAX_PAGE) : PAGE,
    potential: wanted.has("potential"),
    extras: wanted.has("extras"),
    gap: url.searchParams.get("sort") === "gap",
    statuses: statusesOf(url.searchParams.get("status")),
  };
}

const STATUSES = ["ranked", "loved", "unranked"] as const;

type Status = (typeof STATUSES)[number];

function statusesOf(text: string | null): Status[] | null {
  if (text === null) {
    return null;
  }
  const wanted = new Set(text.split(","));
  return STATUSES.filter((status) => wanted.has(status));
}

function statusOf(row: Record<string, unknown>): Status {
  if (row.status === "ranked" || row.status === "approved") {
    return "ranked";
  }
  return row.status === "loved" ? "loved" : "unranked";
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
  const top = topOf(url.searchParams.get("top"));
  const hall = hallOf(top, url.searchParams.get("order") === "gained");
  const { results } = await env.DB.prepare(`${hall} SELECT *, COUNT(*) OVER () AS total FROM hall ${filter} ORDER BY ${order} LIMIT ? OFFSET ?`)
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
      ...(url.searchParams.has("top") ? { value: row.value, rough: top === "reworks" && row.rough === 1 } : {}),
    })),
  });
}

export function lostScore(row: Record<string, unknown>, replay: string | null): Record<string, unknown> {
  const hits = rowOf(row.hits) ?? {};
  return {
    replay,
    pp: numberOr(row.pp),
    kept_pp: numberOr(row.kept_pp),
    counted_pp: numberOr(row.counted_pp),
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

function potentialRow(row: Record<string, unknown>, replay: string | null): Record<string, unknown> {
  return {
    ...lostScore(row, replay),
    place: numberOr(row.place),
    weight: numberOr(row.weight),
    weighted: numberOr(row.weighted),
    lost: row.lost === true,
    kept_pp: numberOr(row.kept_pp),
    ...(row.lazer === true ? { lazer: true } : {}),
  };
}

function gapOf(row: Record<string, unknown>): number {
  const pp = numberOr(row.pp);
  const counted = numberOr(row.counted_pp) ?? numberOr(row.kept_pp);
  return pp !== null && counted !== null ? pp - counted : Number.NEGATIVE_INFINITY;
}

function sums(rows: Record<string, unknown>[]): { average_gap: number | null; biggest_gap: number | null; oldest_played: string | null } {
  const gaps = rows.map(gapOf).filter((gap) => Number.isFinite(gap) && gap > 0);
  const times = rows.map((row) => numberOr(row.unix_time)).filter((time): time is number => time !== null);
  return {
    average_gap: gaps.length > 0 ? gaps.reduce((total, gap) => total + gap, 0) / gaps.length : null,
    biggest_gap: gaps.length > 0 ? Math.max(...gaps) : null,
    oldest_played: times.length > 0 ? iso(Math.min(...times)) : null,
  };
}

function extraRow(row: Record<string, unknown>): Record<string, unknown> {
  const extra = typeof row.extra === "string" ? row.extra : null;
  const kept = row.lost === true ? fieldsOf(row.kept) : null;
  return { ...potentialRow(row, null), extra, kept: kept ? { ...potentialRow(kept, null), extra } : null };
}

function onlineRow(row: Record<string, unknown>): Record<string, unknown> {
  return { ...lostScore(row, null), status: "ranked", place: numberOr(row.place), weight: numberOr(row.weight), weighted: numberOr(row.weighted) };
}

function unrankedGain(scan: SavedScan, extras: Record<string, unknown>[], currentPp: number | null): number | null {
  return extras.length === 0 || currentPp === null ? null : gain(onlineOf(scan), playsOfKind(extras, "loved"));
}

function detail(row: Row, scan: SavedScan | null, page: Page, files: Map<number, string>, placed: Record<string, number | null> | undefined): Record<string, unknown> {
  const nowS = Math.floor(Date.now() / 1000);
  const listed = scan ? rowsOf(scan) : [];
  const picked = page.statuses;
  const kept = picked ? listed.filter((entry) => picked.includes(statusOf(entry.row))) : listed;
  const shownRows = page.gap ? [...kept].sort((a, b) => gapOf(b.row) - gapOf(a.row) || a.index - b.index) : kept;
  const potential = rowOf(scan?.potential) ?? {};
  const body: Record<string, unknown> = {
    metadata: { analysis_timestamp: iso(row.made_at), user_identifier: row.username, user_id: row.osu_id },
    summary_stats: {
      lost_scores_found: row.lost_ranked,
      lost_scores_total: row.lost_total,
      current_pp: row.current_pp,
      potential_pp: row.potential_pp,
      delta_pp: row.lost_pp,
      current_global_rank: row.global_rank ?? 0,
      current_accuracy: row.current_accuracy,
      potential_accuracy: row.potential_accuracy,
      lost_in_top: row.lost_in_top,
      ...sums(listed.map((entry) => entry.row)),
      ...(scan ? { lost_by_status: Object.fromEntries(STATUSES.map((status) => [status, listed.filter((entry) => statusOf(entry.row) === status).length])) } : {}),
    },
    lost_scores: shownRows.slice(page.offset, page.offset + page.limit).map(({ row: lost, index }) => lostScore(lost, files.get(index) ?? null)),
    total_count: scan ? shownRows.length : row.lost_total,
    verified: row.status === "verified",
    hall_rank: placed?.lost_place ?? null,
    hall_places: placesOf(placed),
    potential_rank: row.potential_rank,
    include_all: row.include_all === null ? null : row.include_all === 1,
  };
  if (scan && page.offset === 0) {
    const extras = extrasOk(potential.extras, nowS) ? potential.extras : [];
    (body.summary_stats as Record<string, unknown>).unranked_gain = unrankedGain(scan, extras, row.current_pp);
    if (page.extras) {
      body.extras = extras.map(extraRow);
    } else if (!page.potential) {
      Object.assign(body, shownHistory(scan.timeline, scan.coverage, nowS));
      const restored = historyOf(scan.restored_timeline, nowS);
      if (restored) {
        body.restored_history = restored;
      }
      body.extras_count = extras.length;
    }
  }
  if (page.potential) {
    const online = Array.isArray(potential.online) ? potential.online.slice(0, TOP_ROWS) : [];
    body.online_top = online.flatMap((value) => {
      const entry = rowOf(value);
      return entry ? [onlineRow(entry)] : [];
    });
    const top = Array.isArray(potential.rows) ? potential.rows.slice(0, TOP_ROWS) : [];
    const matches = scan ? topMatches(scan) : [];
    const byIndex = new Map(listed.map((item) => [item.index, item.row]));
    body.potential_top = top.flatMap((value, at) => {
      const entry = rowOf(value);
      const index = matches[at] ?? null;
      const counted = index === null ? undefined : byIndex.get(index)?.counted_pp;
      const measured = entry && counted !== undefined ? { ...entry, counted_pp: counted } : entry;
      return measured ? [potentialRow(measured, index === null ? null : (files.get(index) ?? null))] : [];
    });
  }
  return body;
}

const ROW =
  "SELECT s.id, s.osu_id, a.username, s.made_at, s.visibility, s.status, s.current_pp, s.potential_pp, s.lost_pp, s.global_rank, s.lost_total, s.lost_ranked, s.potential_rank, s.current_accuracy, s.potential_accuracy, s.lost_in_top, s.include_all FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id";

async function accountByName(db: D1Database, name: string): Promise<number | null> {
  const byName = await db.prepare("SELECT osu_id FROM accounts WHERE username = ? COLLATE NOCASE").bind(name).first<{ osu_id: number }>();
  if (byName) {
    return byName.osu_id;
  }
  const byPrevious = await db
    .prepare("SELECT a.osu_id FROM accounts a, json_each(a.previous_names) p WHERE p.value = ? COLLATE NOCASE LIMIT 1")
    .bind(name)
    .first<{ osu_id: number }>();
  return byPrevious?.osu_id ?? null;
}

function listedOf(db: D1Database, osuId: number): Promise<Row | null> {
  return db.prepare(`${ROW} WHERE s.osu_id = ? AND ${SHOWN} ORDER BY s.created_at DESC, s.id DESC LIMIT 1`).bind(osuId).first<Row>();
}

async function latestOf(db: D1Database, identifier: string): Promise<Row | null> {
  if (/^\d{1,10}$/.test(identifier)) {
    const row = await listedOf(db, Number(identifier));
    if (row || (await db.prepare("SELECT 1 FROM accounts WHERE osu_id = ?").bind(Number(identifier)).first())) {
      return row;
    }
  }
  const osuId = await accountByName(db, identifier);
  return osuId === null ? null : listedOf(db, osuId);
}

async function shown(env: Env, found: Row | null, page: Page, latest: boolean): Promise<Response> {
  if (!found) {
    return json({ error: "not_found" }, 404);
  }
  let row = found;
  let scan: SavedScan | null = null;
  if (row.include_all === null || page.limit > 0 || page.potential) {
    scan = await loadScan(env, row.id);
    if (!scan) {
      return json({ error: "not_found" }, 404);
    }
    if (row.include_all === null) {
      const kept = keptNumbers(scan, Math.floor(Date.now() / 1000));
      row = { ...row, ...kept };
      await env.DB.prepare("UPDATE submissions SET current_accuracy = ?, potential_accuracy = ?, lost_in_top = ?, include_all = ? WHERE id = ? AND include_all IS NULL")
        .bind(kept.current_accuracy, kept.potential_accuracy, kept.lost_in_top, kept.include_all, row.id)
        .run();
    }
  }
  const asked = [
    ...(page.limit > 0 || page.potential ? [env.DB.prepare("SELECT row, sha256 FROM submission_replays WHERE submission_id = ?").bind(row.id)] : []),
    ...(latest ? [env.DB.prepare(PLACES).bind(row.osu_id)] : []),
  ];
  const answers = asked.length > 0 ? await env.DB.batch<Record<string, unknown>>(asked) : [];
  const files = page.limit > 0 || page.potential ? (answers[0].results as { row: number; sha256: string }[]) : [];
  const placed = latest ? (answers.at(-1)?.results[0] as Record<string, number | null> | undefined) : undefined;
  return json(detail(row, scan, page, new Map(files.map(({ row: index, sha256 }) => [index, sha256])), placed));
}

export async function player(env: Env, identifier: string, page: Page, origin: string): Promise<Response> {
  const row = await latestOf(env.DB, identifier);
  if (!row) {
    return json({ error: "not_found" }, 404);
  }
  const wanted = [page.potential ? "potential" : "", page.extras ? "extras" : ""].filter(Boolean).join(",");
  const key = new Request(`${origin}/api/submissions/~${row.id}?offset=${page.offset}&limit=${page.limit}${wanted ? `&with=${wanted}` : ""}${page.gap ? "&sort=gap" : ""}${page.statuses ? `&status=${page.statuses.join(",")}` : ""}`);
  const cached = await caches.default.match(key);
  if (cached) {
    return privately(cached);
  }
  const answer = await shown(env, row, page, true);
  if (answer.status !== 200) {
    return answer;
  }
  answer.headers.set("cache-control", "public, max-age=60");
  await caches.default.put(key, answer.clone());
  return privately(answer);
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
