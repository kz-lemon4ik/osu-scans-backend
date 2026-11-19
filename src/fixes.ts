import type { Env } from "./env";
import { gateOf } from "./gate";
import { TOLERANCE, fixOf, fixScoresOf, lostOf, medalsOf, type Fix, type MedalId, type Row } from "./progress";
import { loadScan } from "./scans";
import type { SavedScan } from "./submissions";

const TRACKED_PER_TICK = 5;
const CHECKED_PER_TICK = 5;
const MAX_TRIES = 3;
const SCORES_VERSION = "20240529";

const UPSERT =
  "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state) SELECT ?, json_extract(value, '$.beatmap_id'), json_extract(value, '$.lost_pp'), json_extract(value, '$.kept_pp'), json_extract(value, '$.played_at'), json_extract(value, '$.mods'), json_extract(value, '$.play'), ?, ?, ?, 1, CASE WHEN json_extract(value, '$.above') THEN 'pending' ELSE 'open' END FROM json_each(?) WHERE true ON CONFLICT(osu_id, beatmap_id) DO UPDATE SET lost_pp = excluded.lost_pp, kept_pp = excluded.kept_pp, played_at = excluded.played_at, mods = excluded.mods, play = excluded.play, seen_at = excluded.seen_at, in_scan = 1, later = CASE WHEN fix_list.state = 'gone' THEN 1 ELSE fix_list.later END, state = CASE WHEN fix_list.state = 'pending' OR excluded.state = 'pending' THEN 'pending' ELSE 'open' END WHERE fix_list.state <> 'fixed'";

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

async function trackScan(env: Env, osuId: number, scan: SavedScan): Promise<D1PreparedStatement[]> {
  const known = await env.DB.prepare("SELECT COUNT(*) AS count, MAX(seen_at) AS newest FROM fix_list WHERE osu_id = ?").bind(osuId).first<{ count: number; newest: number | null }>();
  if (known?.newest != null && scan.made_at < known.newest) {
    return [];
  }
  const online = onlineBest(scan);
  const plays = JSON.stringify(lostOf(scan).map((play) => ({ ...play, above: (online.get(play.beatmap_id) ?? -Infinity) >= play.lost_pp - TOLERANCE })));
  return [
    env.DB.prepare(UPSERT).bind(osuId, scan.made_at, scan.made_at, known?.count ? 1 : 0, plays),
    env.DB.prepare(
      "UPDATE fix_list SET state = 'pending', in_scan = 0 WHERE osu_id = ? AND state IN ('open', 'pending') AND beatmap_id NOT IN (SELECT json_extract(value, '$.beatmap_id') FROM json_each(?))",
    ).bind(osuId, plays),
  ];
}

export async function trackProgress(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, osu_id FROM submissions WHERE visibility = 'public' AND status IN ('unverified', 'verified') AND progress_at IS NULL ORDER BY published_at, id LIMIT ?",
  )
    .bind(TRACKED_PER_TICK)
    .all<{ id: string; osu_id: number }>();
  for (const { id, osu_id } of results) {
    const done = env.DB.prepare("UPDATE submissions SET progress_at = ? WHERE id = ?").bind(nowS, id);
    try {
      const scan = await loadScan(env, id);
      await env.DB.batch([...(scan ? await trackScan(env, osu_id, scan) : []), done]);
    } catch {
      await done.run();
    }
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
