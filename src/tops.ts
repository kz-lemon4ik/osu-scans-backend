import type { Env } from "./env";
import { fieldsOf, parsed } from "./facts";
import { LANE, gateOf } from "./gate";
import { LATEST } from "./listed";
import { lookUp } from "./maps";
import { loadScan } from "./scans";
import { TOP_ROWS, extrasOk, type SavedScan } from "./submissions";
import { historyOf } from "./timeline";

const WEIGHT = 0.95;
const SCANS_PER_TICK = 5;
const MAP_BATCH = 50;
const PLAYS_KEPT = 5;
const CONSIDERED = 1_000;
const OVER_BEST = 2;
const KEPT = ["pp", "score", "beatmap_id", "beatmapset_id", "artist", "title", "creator", "version", "mods", "accuracy", "hits", "grade", "status", "unix_time", "lazer"];

export const KINDS = ["loved", "unranked"] as const;
export type Kind = (typeof KINDS)[number];

const STATUSES: Record<Kind, Set<string>> = { loved: new Set(["loved"]), unranked: new Set(["graveyard", "pending", "wip"]) };

type Fields = Record<string, unknown>;

export interface OnlinePlay {
  map: number | null;
  pp: number;
}

export interface ExtraPlay {
  map: number;
  pp: number;
  kind: Kind;
  row: Fields;
}

export interface Reworks {
  pp: number;
  rough: boolean;
}

interface MapOwner {
  status: string;
  makers: unknown[];
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function reworksOf(scan: SavedScan, nowS: number): Reworks | null {
  const coverage = fieldsOf(scan.coverage);
  const lateStart = coverage?.kind === "partial" && coverage.late === true;
  if (coverage?.kind !== "full" && !lateStart) {
    return null;
  }
  const history = historyOf(scan.timeline, nowS);
  if (!history) {
    return null;
  }
  const systems = history.systems as { approximate: boolean }[];
  const reworks = history.reworks as { system: number; before: number; after: number }[];
  return {
    pp: reworks.reduce((sum, rework) => sum + rework.after - rework.before, 0),
    rough: lateStart || reworks.some((rework) => systems[rework.system]?.approximate === true || systems[rework.system - 1]?.approximate === true),
  };
}

export function onlineOf(scan: SavedScan): OnlinePlay[] {
  const online = fieldsOf(scan.potential)?.online;
  return (Array.isArray(online) ? online : []).flatMap((value) => {
    const row = fieldsOf(value);
    return row && finite(row.pp) ? [{ map: finite(row.beatmap_id) ? row.beatmap_id : null, pp: row.pp }] : [];
  });
}

export function believable(online: OnlinePlay[], extras: ExtraPlay[]): ExtraPlay[] {
  const best = online.reduce((most, play) => Math.max(most, play.pp), 0);
  return extras.filter((play) => play.pp <= best * OVER_BEST);
}

export function playsOfKind(rows: Fields[], kind: Kind): ExtraPlay[] {
  return rows
    .flatMap((value) => {
      const row = value.lost === true ? fieldsOf(value.kept) : value;
      return row && row.extra === kind && finite(row.beatmap_id) && row.beatmap_id > 0 && finite(row.pp) ? [{ map: row.beatmap_id, pp: row.pp, kind, row }] : [];
    })
    .sort((a, b) => b.pp - a.pp)
    .slice(0, CONSIDERED);
}

function bestPerMap<T extends OnlinePlay>(plays: T[]): T[] {
  const best = new Map<string, T>();
  plays.forEach((play, index) => {
    const key = play.map ? `map${play.map}` : `row${index}`;
    const known = best.get(key);
    if (!known || play.pp > known.pp) {
      best.set(key, play);
    }
  });
  return [...best.values()].sort((a, b) => b.pp - a.pp).slice(0, TOP_ROWS);
}

export function decisive(online: OnlinePlay[], extras: ExtraPlay[]): ExtraPlay[] {
  return bestPerMap<OnlinePlay | ExtraPlay>([...online, ...extras]).filter((play): play is ExtraPlay => "kind" in play);
}

export function gain(online: OnlinePlay[], extras: ExtraPlay[]): number {
  const sum = (plays: OnlinePlay[]) => bestPerMap(plays).reduce((total, play, index) => total + play.pp * WEIGHT ** index, 0);
  return Math.max(0, sum([...online, ...extras]) - sum(online));
}

function ownerOf(body: string): [number, MapOwner] | null {
  const map = parsed(body);
  return map && finite(map.id) && typeof map.status === "string" ? [map.id, { status: map.status, makers: [map.user_id, fieldsOf(map.beatmapset)?.user_id] }] : null;
}

interface Settled {
  plays: ExtraPlay[];
  pending: number[];
}

async function settle(env: Env, osuId: number, online: OnlinePlay[], extras: ExtraPlay[], nowS: number): Promise<Settled> {
  const owners = new Map<number, MapOwner | null>();
  let left = extras;
  for (;;) {
    const reached = decisive(online, left);
    const unknown = [...new Set(reached.map((play) => play.map).filter((id) => !owners.has(id)))];
    if (unknown.length > 0) {
      const found = await lookUp(env.DB, { ids: unknown, md5s: [], oddIds: [], oddMd5s: [], names: false }, nowS);
      if (found.pendingIds.length > 0) {
        return { plays: [], pending: found.pendingIds };
      }
      for (const entry of found.bodies.map(ownerOf)) {
        if (entry) {
          owners.set(...entry);
        }
      }
      for (const id of unknown) {
        owners.set(id, owners.get(id) ?? null);
      }
    }
    const counts = (play: ExtraPlay) => {
      const owner = owners.get(play.map);
      return owner != null && STATUSES[play.kind].has(owner.status) && !owner.makers.includes(osuId);
    };
    const refused = new Set(reached.filter((play) => !counts(play)));
    if (refused.size === 0) {
      return { plays: reached, pending: [] };
    }
    left = left.filter((play) => !refused.has(play));
  }
}

async function keep(env: Env, id: string, gains: Record<Kind, number | null>, plays: { kind: Kind; osuId: number; list: ExtraPlay[] }[], nowS: number): Promise<void> {
  const rows = plays.flatMap(({ kind, osuId, list }) =>
    list.slice(0, PLAYS_KEPT).map((play, row) => ({ kind, row, osuId, pp: play.pp, play: Object.fromEntries(KEPT.filter((key) => key in play.row).map((key) => [key, play.row[key]])) })),
  );
  await env.DB.batch([
    env.DB.prepare("DELETE FROM top_plays WHERE submission_id = ?").bind(id),
    env.DB.prepare(
      "INSERT INTO top_plays (submission_id, kind, row, osu_id, pp, play) SELECT ?, json_extract(value, '$.kind'), json_extract(value, '$.row'), json_extract(value, '$.osuId'), json_extract(value, '$.pp'), json_extract(value, '$.play') FROM json_each(?) WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ? AND visibility = 'public')",
    ).bind(id, JSON.stringify(rows), id),
    env.DB.prepare("UPDATE submissions SET loved_pp = ?, unranked_pp = ?, tops_at = ? WHERE id = ? AND visibility = 'public'").bind(gains.loved, gains.unranked, nowS, id),
  ]);
}

export async function fillTops(env: Env, nowS: number): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT s.id, s.osu_id FROM submissions s WHERE ${LATEST} AND s.tops_at IS NULL ORDER BY s.published_at, s.id LIMIT ?`)
    .bind(SCANS_PER_TICK)
    .all<{ id: string; osu_id: number }>();
  for (const { id, osu_id: osuId } of results) {
    const scan = await loadScan(env, id);
    const extras = fieldsOf(scan?.potential)?.extras;
    if (!scan || !extrasOk(extras, nowS)) {
      await keep(env, id, { loved: null, unranked: null }, [], nowS);
      continue;
    }
    const online = onlineOf(scan);
    const settled = await Promise.all(
      KINDS.map(async (kind) => ({
        kind,
        osuId,
        ...(await settle(env, osuId, online, believable(online, playsOfKind(extras, kind)), nowS)),
      })),
    );
    const pending = settled.flatMap((part) => part.pending);
    if (pending.length > 0) {
      await gateOf(env).enqueue(LANE, pending.slice(0, MAP_BATCH), []);
      continue;
    }
    const gains = Object.fromEntries(settled.map((part) => [part.kind, gain(online, part.plays)])) as Record<Kind, number>;
    await keep(
      env,
      id,
      gains,
      settled.map((part) => ({ kind: part.kind, osuId, list: part.plays })),
      nowS,
    );
  }
}
