import { onlinePp, withOnline } from "./counted";
import type { Env } from "./env";
import { lostScore } from "./hall";
import { LATEST } from "./listed";
import { topMatches } from "./matches";
import { loadScan } from "./scans";
import { TOP_ROWS, json, type SavedScan } from "./submissions";

const PER_PLAYER = 5;
const FILLS_PER_TICK = 5;
const PAGE = 50;
const MAX_PAGE = 100;
const KEPT = ["pp", "kept_pp", "counted_pp", "score", "kept_score", "beatmap_id", "beatmapset_id", "artist", "title", "creator", "version", "mods", "accuracy", "hits", "grade", "status", "unix_time"];

export interface Play {
  row: number;
  place: number;
  gap: number;
  play: Record<string, unknown>;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function playsOf(scan: SavedScan): Play[] {
  const online = onlinePp(scan);
  const lost = Array.isArray(scan.lost) ? scan.lost.map(objectOf).map((row) => row && withOnline(row, online)) : [];
  const top = objectOf(scan.potential)?.rows;
  const entries = Array.isArray(top) ? top.slice(0, TOP_ROWS).map(objectOf) : [];
  const taken = new Set<number>();
  const plays: Play[] = [];
  const add = (index: number, place: number) => {
    const row = lost[index];
    if (!row || !finite(row.pp) || !finite(row.kept_pp)) {
      return;
    }
    const counted = finite(row.counted_pp) ? row.counted_pp : row.kept_pp;
    if (row.pp <= counted) {
      return;
    }
    taken.add(index);
    plays.push({ row: index, place, gap: row.pp - counted, play: Object.fromEntries(KEPT.filter((key) => key in row).map((key) => [key, row[key]])) });
  };
  topMatches(scan).forEach((index, at) => {
    const place = entries[at]?.place;
    if (index !== null && finite(place)) {
      add(index, place);
    }
  });
  lost.forEach((row, index) => {
    if (row?.status === "loved" && !taken.has(index)) {
      add(index, 0);
    }
  });
  return plays;
}

export async function fillPlays(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id, osu_id FROM submissions INDEXED BY submissions_unfilled WHERE visibility = 'public' AND plays_at IS NULL ORDER BY published_at, id LIMIT ?")
    .bind(FILLS_PER_TICK)
    .all<{ id: string; osu_id: number }>();
  for (const { id, osu_id } of results) {
    const scan = await loadScan(env, id);
    const plays = scan ? playsOf(scan) : [];
    await env.DB.batch([
      env.DB.prepare("DELETE FROM lost_plays WHERE submission_id = ?").bind(id),
      env.DB.prepare(
        "INSERT INTO lost_plays (submission_id, row, osu_id, place, gap, play) SELECT ?, json_extract(value, '$.row'), ?, json_extract(value, '$.place'), json_extract(value, '$.gap'), json_extract(value, '$.play') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ? AND visibility = 'public')",
      ).bind(id, osu_id, JSON.stringify(plays), id),
      env.DB.prepare("UPDATE submissions SET plays_at = ? WHERE id = ? AND visibility = 'public'").bind(nowS, id),
    ]);
  }
}

interface Listed {
  submission_id: string;
  row: number;
  osu_id: number;
  username: string;
  place: number;
  play: string;
  replay: string | null;
  total: number;
}

export async function plays(env: Env, url: URL): Promise<Response> {
  const top = url.searchParams.get("top");
  if (top !== null && top !== "lost") {
    return topPlays(env, url, top);
  }
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? String(PAGE));
  const replays = url.searchParams.get("replay") === "1";
  const { results } = await env.DB.prepare(
    `WITH shown AS (SELECT s.id FROM submissions s WHERE s.visibility = 'public' AND s.status = 'verified' AND s.id = (SELECT t.id FROM submissions t WHERE t.osu_id = s.osu_id AND t.visibility = 'public' AND t.status IN ('unverified', 'verified') ORDER BY t.created_at DESC, t.id DESC LIMIT 1)),
    ranked AS (SELECT p.submission_id, p.row, p.osu_id, p.place, p.gap, p.play, ROW_NUMBER() OVER (PARTITION BY p.osu_id ORDER BY p.gap DESC, p.row) AS nth FROM lost_plays p JOIN shown ON shown.id = p.submission_id WHERE ? = 0 OR EXISTS (SELECT 1 FROM submission_replays r WHERE r.submission_id = p.submission_id AND r.row = p.row))
    SELECT r.submission_id, r.row, r.osu_id, a.username, r.place, r.play, rp.sha256 AS replay, COUNT(*) OVER () AS total FROM ranked r JOIN accounts a ON a.osu_id = r.osu_id LEFT JOIN submission_replays rp ON rp.submission_id = r.submission_id AND rp.row = r.row WHERE r.nth <= ? ORDER BY r.gap DESC, r.osu_id, r.row LIMIT ? OFFSET ?`,
  )
    .bind(replays ? 1 : 0, PER_PLAYER, Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_PAGE) : PAGE, Number.isInteger(offset) && offset >= 0 ? offset : 0)
    .all<Listed>();
  return json({
    total: results[0]?.total ?? 0,
    rows: results.map((entry) => ({
      ...lostScore(JSON.parse(entry.play) as Record<string, unknown>, entry.replay),
      user_id: entry.osu_id,
      username: entry.username,
      place: entry.place > 0 ? entry.place : null,
    })),
  });
}

async function topPlays(env: Env, url: URL, kind: string): Promise<Response> {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? String(PAGE));
  const { results } = await env.DB.prepare(
    `SELECT p.osu_id, a.username, p.play, COUNT(*) OVER () AS total FROM top_plays p JOIN submissions s ON s.id = p.submission_id JOIN accounts a ON a.osu_id = p.osu_id WHERE p.kind = ? AND s.status = 'verified' AND ${LATEST} ORDER BY p.pp DESC, p.osu_id, p.row LIMIT ? OFFSET ?`,
  )
    .bind(kind, Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_PAGE) : PAGE, Number.isInteger(offset) && offset >= 0 ? offset : 0)
    .all<Pick<Listed, "osu_id" | "username" | "play" | "total">>();
  return json({
    total: results[0]?.total ?? 0,
    rows: results.map((entry) => {
      const play = JSON.parse(entry.play) as Record<string, unknown>;
      return { ...lostScore(play, null), ...(play.lazer === true ? { lazer: true } : {}), user_id: entry.osu_id, username: entry.username, place: null };
    }),
  });
}
