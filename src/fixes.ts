import type { Env } from "./env";
import { gateOf } from "./gate";
import { TOLERANCE, fixOf, fixScoresOf, lostOf, medalsOf, type Fix, type Lost, type MedalId, type Row } from "./progress";
import { loadScan } from "./scans";
import type { SavedScan } from "./submissions";

const TRACKED_PER_TICK = 5;
const CHECKED_PER_TICK = 5;
const MAX_TRIES = 3;
const SCORES_VERSION = "20240529";

interface Known {
  beatmap_id: number;
  state: string;
  seen_at: number;
  later: number;
}

function fieldsOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function onlineBest(scan: SavedScan): Map<number, number> {
  const best = new Map<number, number>();
  const rows = fieldsOf(scan.potential)?.rows;
  for (const value of Array.isArray(rows) ? rows : []) {
    const row = fieldsOf(value);
    if (!row || row.lost === true || typeof row.beatmap_id !== "number" || typeof row.pp !== "number") {
      continue;
    }
    best.set(row.beatmap_id, Math.max(best.get(row.beatmap_id) ?? -Infinity, row.pp));
  }
  return best;
}

function insert(env: Env, osuId: number, play: Lost, made: number, later: number, state: string): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
  ).bind(osuId, play.beatmap_id, play.lost_pp, play.kept_pp, play.played_at, JSON.stringify(play.mods), JSON.stringify(play.play), made, made, later, state);
}

function refresh(env: Env, osuId: number, play: Lost, made: number, later: number, state: string): D1PreparedStatement {
  return env.DB.prepare(
    "UPDATE fix_list SET lost_pp = ?, kept_pp = ?, played_at = ?, mods = ?, play = ?, seen_at = ?, in_scan = 1, later = ?, state = ? WHERE osu_id = ? AND beatmap_id = ?",
  ).bind(play.lost_pp, play.kept_pp, play.played_at, JSON.stringify(play.mods), JSON.stringify(play.play), made, later, state, osuId, play.beatmap_id);
}

async function trackScan(env: Env, osuId: number, scan: SavedScan): Promise<D1PreparedStatement[]> {
  const { results } = await env.DB.prepare("SELECT beatmap_id, state, seen_at, later FROM fix_list WHERE osu_id = ?").bind(osuId).all<Known>();
  if (results.length > 0 && scan.made_at < Math.max(...results.map((row) => row.seen_at))) {
    return [];
  }
  const first = results.length === 0;
  const known = new Map(results.map((row) => [row.beatmap_id, row]));
  const online = onlineBest(scan);
  const lost = lostOf(scan);
  const present = new Set(lost.map((play) => play.beatmap_id));
  const statements: D1PreparedStatement[] = [];
  for (const play of lost) {
    const row = known.get(play.beatmap_id);
    const above = (online.get(play.beatmap_id) ?? -Infinity) >= play.lost_pp - TOLERANCE;
    if (!row) {
      statements.push(insert(env, osuId, play, scan.made_at, first ? 0 : 1, above ? "pending" : "open"));
    } else if (row.state !== "fixed") {
      const state = row.state === "pending" || above ? "pending" : "open";
      statements.push(refresh(env, osuId, play, scan.made_at, row.state === "gone" ? 1 : row.later, state));
    }
  }
  for (const row of results) {
    if ((row.state === "open" || row.state === "pending") && !present.has(row.beatmap_id)) {
      statements.push(env.DB.prepare("UPDATE fix_list SET state = 'pending', in_scan = 0 WHERE osu_id = ? AND beatmap_id = ?").bind(osuId, row.beatmap_id));
    }
  }
  return statements;
}

export async function trackProgress(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, osu_id FROM submissions WHERE visibility = 'public' AND status IN ('unverified', 'verified') AND progress_at IS NULL ORDER BY published_at, id LIMIT ?",
  )
    .bind(TRACKED_PER_TICK)
    .all<{ id: string; osu_id: number }>();
  for (const { id, osu_id } of results) {
    const scan = await loadScan(env, id);
    const statements = scan ? await trackScan(env, osu_id, scan) : [];
    statements.push(env.DB.prepare("UPDATE submissions SET progress_at = ? WHERE id = ?").bind(nowS, id));
    await env.DB.batch(statements);
  }
}

interface Pending {
  osu_id: number;
  beatmap_id: number;
  lost_pp: number;
  mods: string;
  first_at: number;
  in_scan: number;
  tries: number;
}

interface Stored {
  beatmap_id: number;
  lost_pp: number;
  kept_pp: number;
  played_at: number | null;
  state: Row["state"];
  fixed_at: number | null;
  fix: string | null;
}

function parsed<T>(text: string | null): T | null {
  try {
    return text === null ? null : (JSON.parse(text) as T);
  } catch {
    return null;
  }
}

export async function recordMedals(env: Env, osuId: number): Promise<void> {
  const [rows, stored] = await env.DB.batch<Stored | { medal: MedalId; at: number }>([
    env.DB.prepare("SELECT beatmap_id, lost_pp, kept_pp, played_at, state, fixed_at, fix FROM fix_list WHERE osu_id = ?").bind(osuId),
    env.DB.prepare("SELECT medal, at FROM medals WHERE osu_id = ?").bind(osuId),
  ]);
  const earned = new Map((stored.results as { medal: MedalId; at: number }[]).map((medal) => [medal.medal, medal.at]));
  const list = (rows.results as Stored[]).map((row): Row => ({ ...row, fix: parsed<Fix>(row.fix) }));
  const fresh = medalsOf(list, earned).filter((medal) => medal.at !== null && !earned.has(medal.id));
  if (fresh.length > 0) {
    await env.DB.batch(fresh.map((medal) => env.DB.prepare("INSERT OR IGNORE INTO medals (osu_id, medal, at) VALUES (?, ?, ?)").bind(osuId, medal.id, medal.at)));
  }
}

async function settle(env: Env, row: Pending, scores: ReturnType<typeof fixScoresOf>, nowS: number): Promise<void> {
  const where = "WHERE osu_id = ? AND beatmap_id = ?";
  if (scores === null && row.tries + 1 < MAX_TRIES) {
    await env.DB.prepare(`UPDATE fix_list SET tries = tries + 1 ${where}`).bind(row.osu_id, row.beatmap_id).run();
    return;
  }
  const fix = scores ? fixOf({ lost_pp: row.lost_pp, first_at: row.first_at, mods: parsed<string[]>(row.mods) ?? [] }, scores) : null;
  if (fix) {
    await env.DB.prepare(`UPDATE fix_list SET state = 'fixed', fixed_at = ?, fix = ?, checked_at = ?, tries = 0 ${where}`)
      .bind(fix.ended_at, JSON.stringify(fix), nowS, row.osu_id, row.beatmap_id)
      .run();
    return;
  }
  await env.DB.prepare(`UPDATE fix_list SET state = CASE WHEN in_scan = 1 THEN 'open' ELSE 'gone' END, checked_at = ?, tries = 0 ${where}`)
    .bind(nowS, row.osu_id, row.beatmap_id)
    .run();
}

export async function checkProgress(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT osu_id, beatmap_id, lost_pp, mods, first_at, in_scan, tries FROM fix_list WHERE state = 'pending' ORDER BY checked_at IS NOT NULL, checked_at, osu_id, beatmap_id LIMIT ?",
  )
    .bind(CHECKED_PER_TICK)
    .all<Pending>();
  const changed = new Set<number>();
  for (const row of results) {
    const answer = await gateOf(env).lane(`/beatmaps/${row.beatmap_id}/scores/users/${row.osu_id}/all?ruleset=osu`, SCORES_VERSION);
    if (answer.kind !== "ok") {
      break;
    }
    const scores = answer.status === 404 ? [] : answer.status === 200 ? fixScoresOf(answer.body) : null;
    try {
      await settle(env, row, scores, nowS);
    } catch {
      await env.DB.prepare("UPDATE fix_list SET tries = tries + 1, checked_at = ? WHERE osu_id = ? AND beatmap_id = ?").bind(nowS, row.osu_id, row.beatmap_id).run();
      continue;
    }
    changed.add(row.osu_id);
  }
  for (const osuId of changed) {
    await recordMedals(env, osuId);
  }
}
