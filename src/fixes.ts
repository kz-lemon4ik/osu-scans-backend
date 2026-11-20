import type { Env } from "./env";
import { gateOf } from "./gate";
import { ranker } from "./osudaily";
import { TOLERANCE, fixOf, fixScoresOf, lostOf, medalsOf, mergedFix, type Fix, type MedalId, type Row } from "./progress";
import { loadScan } from "./scans";
import { json, privately, type SavedScan } from "./submissions";

const TRACKED_PER_TICK = 5;
const SELECTED_PER_TICK = 60;
const RECENT_PER_TICK = 20;
const BUDGET_MS = 40_000;
const LEASE_S = 120;
const MAX_TRIES = 3;
const SCORES_VERSION = "20240529";
const PAGE_SIZE = 20;
const PAGE_LIMIT = 50;
const MAX_OFFSET = 10_000;
const DAY_S = 86400;
const WEEK_S = 7 * DAY_S;
const LISTED = "SELECT osu_id FROM submissions WHERE visibility = 'public' AND status IN ('unverified', 'verified')";
const DUE = "(state = 'pending' OR due = 1 OR (state = 'open' AND checked_at <= ?))";
const FREE = "(leased_until IS NULL OR leased_until <= ?)";
const UNFINISHED = "(state = 'open' OR (state = 'fixed' AND NOT (json_extract(fix, '$.fc') AND json_extract(fix, '$.ss') AND json_extract(fix, '$.harder'))))";
const QUEUED = "osu_id, beatmap_id, lost_pp, mods, first_at, in_scan, tries, state, fixed_at, fix, checked_at";
const QUEUE = `SELECT osu_id, beatmap_id, lost_pp, mods, first_at, in_scan, tries, state, fixed_at, fix FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY osu_id, urgent ORDER BY checked_at IS NOT NULL, checked_at, beatmap_id) AS turn FROM (SELECT ${QUEUED}, 1 AS urgent FROM fix_list WHERE state = 'pending' AND ${FREE} UNION ALL SELECT ${QUEUED}, 1 FROM fix_list WHERE due = 1 AND state <> 'pending' AND ${FREE} UNION ALL SELECT ${QUEUED}, 0 FROM fix_list WHERE state = 'open' AND due = 0 AND checked_at <= ? AND ${FREE}) WHERE osu_id IN (${LISTED})) ORDER BY urgent DESC, turn, checked_at IS NOT NULL, checked_at, osu_id, beatmap_id LIMIT ?`;

const UPSERT =
  "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state, checked_at) SELECT ?, json_extract(value, '$.beatmap_id'), json_extract(value, '$.lost_pp'), json_extract(value, '$.kept_pp'), json_extract(value, '$.played_at'), json_extract(value, '$.mods'), json_extract(value, '$.play'), ?, ?, ?, 1, CASE WHEN json_extract(value, '$.above') THEN 'pending' ELSE 'open' END, CASE WHEN json_extract(value, '$.above') THEN NULL ELSE ? END FROM json_each(?) WHERE true ON CONFLICT(osu_id, beatmap_id) DO UPDATE SET lost_pp = excluded.lost_pp, kept_pp = excluded.kept_pp, played_at = excluded.played_at, mods = excluded.mods, play = excluded.play, seen_at = excluded.seen_at, in_scan = 1, later = CASE WHEN fix_list.state = 'gone' THEN 1 ELSE fix_list.later END, state = CASE WHEN fix_list.state = 'pending' OR excluded.state = 'pending' THEN 'pending' ELSE 'open' END WHERE fix_list.state <> 'fixed'";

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

async function trackScan(env: Env, osuId: number, scan: SavedScan, createdAt: number): Promise<D1PreparedStatement[]> {
  const at = Math.min(Math.max(scan.made_at, createdAt - DAY_S), createdAt);
  const [newest, known] = await env.DB.batch<{ newest: number | null; count: number }>([
    env.DB.prepare("SELECT MAX(MIN(MAX(made_at, created_at - ?), created_at)) AS newest FROM submissions WHERE osu_id = ? AND (progress_at IS NOT NULL OR (visibility = 'public' AND status IN ('unverified', 'verified')))").bind(DAY_S, osuId),
    env.DB.prepare("SELECT COUNT(*) AS count FROM fix_list WHERE osu_id = ?").bind(osuId),
  ]);
  const latest = newest.results[0]?.newest ?? null;
  if (latest !== null && at < latest) {
    return [];
  }
  const online = onlineBest(scan);
  const plays = JSON.stringify(lostOf(scan).map((play) => ({ ...play, above: (online.get(play.beatmap_id) ?? -Infinity) >= play.lost_pp - TOLERANCE })));
  return [
    env.DB.prepare(UPSERT).bind(osuId, at, at, (known.results[0]?.count ?? 0) > 0 ? 1 : 0, at, plays),
    env.DB.prepare(
      "UPDATE fix_list SET state = 'pending', in_scan = 0 WHERE osu_id = ? AND state IN ('open', 'pending') AND beatmap_id NOT IN (SELECT json_extract(value, '$.beatmap_id') FROM json_each(?))",
    ).bind(osuId, plays),
  ];
}

export async function trackProgress(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, osu_id, created_at, potential_pp FROM submissions INDEXED BY submissions_untracked WHERE visibility = 'public' AND status IN ('unverified', 'verified') AND progress_at IS NULL ORDER BY published_at, id LIMIT ?",
  )
    .bind(TRACKED_PER_TICK)
    .all<{ id: string; osu_id: number; created_at: number; potential_pp: number | null }>();
  const rankFor = ranker(env);
  for (const { id, osu_id, created_at, potential_pp } of results) {
    let statements: D1PreparedStatement[];
    try {
      const scan = await loadScan(env, id);
      statements = scan ? await trackScan(env, osu_id, scan, created_at) : [];
      const rank = scan ? await rankFor(potential_pp) : null;
      await env.DB.batch([...statements, env.DB.prepare("UPDATE submissions SET progress_at = ?, potential_rank = ? WHERE id = ?").bind(nowS, rank, id)]);
    } catch {
      await env.DB.prepare("UPDATE submissions SET progress_tries = progress_tries + 1, progress_at = CASE WHEN progress_tries + 1 >= ? THEN ? END WHERE id = ?")
        .bind(MAX_TRIES, nowS, id)
        .run();
      continue;
    }
    if (statements.length > 0) {
      await recordMedals(env, osu_id).catch(() => undefined);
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
  state: Row["state"];
  fixed_at: number | null;
  fix: string | null;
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

async function loadList(env: Env, osuId: number): Promise<{ list: Row[]; earned: Map<MedalId, number> }> {
  const [rows, stored] = await env.DB.batch<Stored | { medal: MedalId; at: number }>([
    env.DB.prepare("SELECT beatmap_id, lost_pp, kept_pp, played_at, state, fixed_at, fix FROM fix_list WHERE osu_id = ?").bind(osuId),
    env.DB.prepare("SELECT medal, at FROM medals WHERE osu_id = ?").bind(osuId),
  ]);
  return {
    list: (rows.results as Stored[]).map((row): Row => ({ ...row, fix: parsed<Fix>(row.fix) })),
    earned: new Map((stored.results as { medal: MedalId; at: number }[]).map((medal) => [medal.medal, medal.at])),
  };
}

export async function recordMedals(env: Env, osuId: number): Promise<void> {
  const { list, earned } = await loadList(env, osuId);
  const fresh = medalsOf(list, earned).filter((medal) => medal.at !== null && !earned.has(medal.id));
  if (fresh.length > 0) {
    await env.DB.batch(fresh.map((medal) => env.DB.prepare("INSERT OR IGNORE INTO medals (osu_id, medal, at) VALUES (?, ?, ?)").bind(osuId, medal.id, medal.at)));
  }
}

async function settle(env: Env, row: Pending, scores: ReturnType<typeof fixScoresOf>, nowS: number): Promise<void> {
  const where = "WHERE osu_id = ? AND beatmap_id = ?";
  const unfixed = `${where} AND state <> 'fixed'`;
  if (scores === null) {
    const last = row.tries + 1 >= MAX_TRIES;
    await env.DB.prepare(
      last
        ? `UPDATE fix_list SET state = CASE WHEN state = 'fixed' THEN 'fixed' ELSE 'open' END, due = 0, tries = 0, checked_at = ?, leased_until = NULL ${where}`
        : `UPDATE fix_list SET tries = tries + 1, checked_at = ?, leased_until = NULL ${where}`,
    )
      .bind(nowS, row.osu_id, row.beatmap_id)
      .run();
    return;
  }
  const fix = fixOf({ lost_pp: row.lost_pp, first_at: row.first_at, mods: parsed<string[]>(row.mods) ?? [] }, scores);
  const stored = parsed<Fix>(row.fix);
  if (row.state === "fixed" && stored && row.fixed_at !== null) {
    await env.DB.prepare(`UPDATE fix_list SET fix = ?, checked_at = ?, tries = 0, due = 0, leased_until = NULL ${where} AND state = 'fixed'`)
      .bind(JSON.stringify(mergedFix(stored, row.fixed_at, fix)), nowS, row.osu_id, row.beatmap_id)
      .run();
    return;
  }
  if (fix) {
    await env.DB.prepare(`UPDATE fix_list SET state = 'fixed', fixed_at = ?, fix = ?, checked_at = ?, tries = 0, due = 0, leased_until = NULL ${where}`)
      .bind(fix.ended_at, JSON.stringify(fix), nowS, row.osu_id, row.beatmap_id)
      .run();
    return;
  }
  await env.DB.prepare(`UPDATE fix_list SET state = CASE WHEN in_scan = 1 THEN 'open' ELSE 'gone' END, checked_at = ?, tries = 0, due = 0, leased_until = NULL ${unfixed}`)
    .bind(nowS, row.osu_id, row.beatmap_id)
    .run();
}

function playedMaps(body: string): number[] {
  const scores = parsed<unknown>(body);
  const ids = (Array.isArray(scores) ? scores : []).map((score) => fieldsOf(score)?.beatmap_id ?? fieldsOf(fieldsOf(score)?.beatmap)?.id);
  return [...new Set(ids.filter((id): id is number => Number.isInteger(id)))];
}

async function recentPlays(env: Env, nowS: number, deadline: number): Promise<boolean> {
  const { results } = await env.DB.prepare(
    `SELECT s.osu_id, p.recent_at FROM (SELECT DISTINCT osu_id FROM (${LISTED})) s LEFT JOIN fix_players p ON p.osu_id = s.osu_id WHERE (p.recent_at IS NULL OR p.recent_at <= ?) AND EXISTS (SELECT 1 FROM fix_list WHERE fix_list.osu_id = s.osu_id AND ${UNFINISHED}) ORDER BY p.recent_at IS NOT NULL, p.recent_at, s.osu_id LIMIT ?`,
  )
    .bind(nowS - DAY_S, RECENT_PER_TICK)
    .all<{ osu_id: number; recent_at: number | null }>();
  for (const player of results) {
    if (Date.now() >= deadline) {
      return false;
    }
    const taken = await env.DB.prepare(
      "INSERT INTO fix_players (osu_id, recent_at) VALUES (?, ?) ON CONFLICT(osu_id) DO UPDATE SET recent_at = excluded.recent_at WHERE fix_players.recent_at <= ?",
    )
      .bind(player.osu_id, nowS, nowS - DAY_S)
      .run();
    if (taken.meta.changes === 0) {
      continue;
    }
    const answer = await gateOf(env).lane(`/users/${player.osu_id}/scores/recent?mode=osu&limit=100&include_fails=0`, SCORES_VERSION);
    if (answer.kind !== "ok") {
      await (
        player.recent_at === null
          ? env.DB.prepare("DELETE FROM fix_players WHERE osu_id = ? AND recent_at = ?").bind(player.osu_id, nowS)
          : env.DB.prepare("UPDATE fix_players SET recent_at = ? WHERE osu_id = ? AND recent_at = ?").bind(player.recent_at, player.osu_id, nowS)
      ).run();
      return false;
    }
    if (answer.status !== 200 && answer.status !== 404) {
      return false;
    }
    const maps = answer.status === 200 ? playedMaps(answer.body) : [];
    if (maps.length > 0) {
      await env.DB.prepare(`UPDATE fix_list SET due = 1 WHERE osu_id = ? AND ${UNFINISHED} AND beatmap_id IN (SELECT value FROM json_each(?))`)
        .bind(player.osu_id, JSON.stringify(maps))
        .run();
    }
  }
  return true;
}

export async function checkProgress(env: Env, nowS: number, budgetMs = BUDGET_MS): Promise<void> {
  const deadline = nowS * 1000 + budgetMs;
  if (!(await recentPlays(env, nowS, deadline))) {
    return;
  }
  const weekAgo = nowS - WEEK_S;
  const { results } = await env.DB.prepare(QUEUE).bind(nowS, nowS, weekAgo, nowS, SELECTED_PER_TICK).all<Pending>();
  const changed = new Set<number>();
  for (const row of results) {
    if (Date.now() >= deadline) {
      break;
    }
    const lease = nowS + LEASE_S;
    const taken = await env.DB.prepare(`UPDATE fix_list SET leased_until = ? WHERE osu_id = ? AND beatmap_id = ? AND ${FREE} AND ${DUE}`)
      .bind(lease, row.osu_id, row.beatmap_id, nowS, weekAgo)
      .run();
    if (taken.meta.changes === 0) {
      continue;
    }
    const answer = await gateOf(env).lane(`/beatmaps/${row.beatmap_id}/scores/users/${row.osu_id}/all?ruleset=osu`, SCORES_VERSION);
    if (answer.kind !== "ok") {
      await env.DB.prepare("UPDATE fix_list SET leased_until = NULL WHERE osu_id = ? AND beatmap_id = ? AND leased_until = ?").bind(row.osu_id, row.beatmap_id, lease).run();
      break;
    }
    const failed = answer.status !== 200 && answer.status !== 404;
    const scores = failed ? null : answer.status === 404 ? [] : fixScoresOf(answer.body);
    try {
      await settle(env, row, scores, nowS);
      if (scores !== null) {
        changed.add(row.osu_id);
      }
    } catch {
      await env.DB.prepare("UPDATE fix_list SET tries = tries + 1, checked_at = ?, leased_until = NULL WHERE osu_id = ? AND beatmap_id = ? AND state <> 'fixed'")
        .bind(nowS, row.osu_id, row.beatmap_id)
        .run();
    }
    if (failed) {
      break;
    }
  }
  for (const osuId of changed) {
    await recordMedals(env, osuId);
  }
}

interface Listed {
  beatmap_id: number;
  lost_pp: number;
  kept_pp: number;
  play: string;
  fix: string | null;
  fixed_at: number;
}

function fixOut(row: Listed): Record<string, unknown> {
  const play = parsed<Record<string, unknown>>(row.play) ?? {};
  const fix = parsed<Fix>(row.fix);
  return {
    beatmap_id: row.beatmap_id,
    beatmapset_id: play.beatmapset_id ?? null,
    title: play.title ?? null,
    artist: play.artist ?? null,
    version: play.version ?? null,
    creator: play.creator ?? null,
    status: play.status ?? null,
    lost_pp: row.lost_pp,
    kept_pp: row.kept_pp,
    pp: fix?.pp ?? null,
    grade: fix?.grade ?? null,
    accuracy: fix?.accuracy ?? null,
    mods: fix?.mods ?? [],
    fc: fix?.fc ?? false,
    lazer: fix?.lazer ?? false,
    fixed_at: row.fixed_at,
  };
}

export async function progressPage(env: Env, osuId: number, offset: number, limit: number, origin: string): Promise<Response> {
  const listed = await env.DB.prepare("SELECT 1 FROM submissions WHERE osu_id = ? AND visibility = 'public' AND status IN ('unverified', 'verified') LIMIT 1")
    .bind(osuId)
    .first();
  if (!listed) {
    return json({ error: "not_found" }, 404);
  }
  const take = Math.min(PAGE_LIMIT, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : PAGE_SIZE));
  const skip = Math.min(MAX_OFFSET, Math.max(0, Number.isFinite(offset) ? Math.floor(offset) : 0));
  const key = new Request(`${origin}/api/v1/progress/${osuId}?offset=${skip}&limit=${take}`);
  const cached = await caches.default.match(key);
  if (cached) {
    return privately(cached);
  }
  const { list, earned } = await loadList(env, osuId);
  const [page, later] = await env.DB.batch<Listed | { count: number }>([
    env.DB.prepare("SELECT beatmap_id, lost_pp, kept_pp, play, fix, fixed_at FROM fix_list WHERE osu_id = ? AND state = 'fixed' ORDER BY fixed_at DESC, beatmap_id LIMIT ? OFFSET ?").bind(osuId, take, skip),
    env.DB.prepare("SELECT COUNT(*) AS count FROM fix_list WHERE osu_id = ? AND later = 1 AND state <> 'gone'").bind(osuId),
  ]);
  const live = list.filter((row) => row.state !== "gone");
  const fixed = live.filter((row) => row.state === "fixed").length;
  const answer = json({
    total: live.length,
    fixed,
    later: (later.results[0] as { count: number } | undefined)?.count ?? 0,
    medals: medalsOf(list, earned),
    fixes: (page.results as Listed[]).map(fixOut),
    fixes_total: fixed,
  });
  answer.headers.set("cache-control", "public, max-age=60");
  await caches.default.put(key, answer.clone());
  return privately(answer);
}
