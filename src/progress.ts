import { lostScore } from "./hall";
import type { SavedScan } from "./submissions";

const RANKED = new Set(["ranked", "approved"]);
export const TOLERANCE = 0.05;
const HARD = ["HR", "DT", "HD", "FL"];
const CLASSIC = "CL";
const EASY = ["EZ", "HT", "NF"];
const SHARES = { quarter: 0.25, half: 0.5, threeQuarters: 0.75, all: 1 } as const;
const PP_SHARES = { ppQuarter: 0.25, ppHalf: 0.5, ppThreeQuarters: 0.75 } as const;
const FLAGS = [
  ["fc", "fc_at"],
  ["ss", "ss_at"],
  ["harder", "harder_at"],
] as const;

export type MedalId =
  | "first"
  | "quarter"
  | "half"
  | "threeQuarters"
  | "all"
  | "ppQuarter"
  | "ppHalf"
  | "ppThreeQuarters"
  | "biggest"
  | "five"
  | "oldest"
  | "fc"
  | "ss"
  | "harder";

export const MEDALS: MedalId[] = ["first", "quarter", "half", "threeQuarters", "all", "ppQuarter", "ppHalf", "ppThreeQuarters", "biggest", "five", "oldest", "fc", "ss", "harder"];

export interface Lost {
  beatmap_id: number;
  lost_pp: number;
  kept_pp: number;
  played_at: number | null;
  mods: string[];
  play: Record<string, unknown>;
}

export interface FixScore {
  pp: number;
  ended_at: number;
  grade: string;
  accuracy: number;
  mods: string[];
  fc: boolean;
  lazer: boolean;
}

export interface Fix {
  pp: number;
  ended_at: number;
  grade: string;
  accuracy: number;
  mods: string[];
  fc: boolean;
  ss: boolean;
  harder: boolean;
  lazer: boolean;
  fc_at?: number | null;
  ss_at?: number | null;
  harder_at?: number | null;
}

type Flag = (typeof FLAGS)[number];

export interface Row {
  beatmap_id: number;
  lost_pp: number;
  kept_pp: number;
  played_at: number | null;
  state: "open" | "pending" | "fixed" | "gone";
  fixed_at: number | null;
  fix: Fix | null;
}

export interface Medal {
  id: MedalId;
  at: number | null;
  have?: number;
  need?: number;
  percent?: boolean;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function fieldsOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function lostOf(scan: SavedScan): Lost[] {
  const best = new Map<number, Lost>();
  for (const value of Array.isArray(scan.lost) ? scan.lost : []) {
    const raw = fieldsOf(value);
    if (!raw) {
      continue;
    }
    const row = lostScore(raw, null);
    const { pp, kept_pp: kept, beatmap_id: id } = row;
    if (!finite(pp) || !finite(kept) || !finite(id) || pp <= kept || typeof row.status !== "string" || !RANKED.has(row.status)) {
      continue;
    }
    if ((best.get(id)?.lost_pp ?? -Infinity) >= pp) {
      continue;
    }
    best.set(id, {
      beatmap_id: id,
      lost_pp: pp,
      kept_pp: kept,
      played_at: finite(raw.unix_time) ? raw.unix_time : null,
      mods: Array.isArray(row.mods) ? (row.mods as string[]) : [],
      play: {
        title: row.title,
        artist: row.artist,
        version: row.version,
        creator: row.creator,
        beatmapset_id: row.beatmapset_id,
        status: row.status,
        grade: row.rank,
        accuracy: row.accuracy,
      },
    });
  }
  return [...best.values()];
}

export function fixScoresOf(body: string): FixScore[] | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const scores = fieldsOf(data)?.scores;
  if (!Array.isArray(scores)) {
    return null;
  }
  return scores.flatMap((value) => {
    const score = fieldsOf(value);
    const ended = typeof score?.ended_at === "string" ? Date.parse(score.ended_at) : NaN;
    if (!score || !finite(score.pp) || !Number.isFinite(ended)) {
      return [];
    }
    const accuracy = finite(score.accuracy) ? score.accuracy : 0;
    const mods = Array.isArray(score.mods)
      ? score.mods.map((mod) => fieldsOf(mod)?.acronym).filter((acronym): acronym is string => typeof acronym === "string" && acronym !== CLASSIC)
      : [];
    return [
      {
        pp: score.pp,
        ended_at: Math.floor(ended / 1000),
        grade: typeof score.rank === "string" ? score.rank : "",
        accuracy: Math.round((accuracy <= 1 ? accuracy * 100 : accuracy) * 100) / 100,
        mods,
        fc: score.is_perfect_combo === true || score.legacy_perfect === true,
        lazer: score.legacy_score_id === null || score.legacy_score_id === undefined,
      },
    ];
  });
}

function normal(mods: string[]): Set<string> {
  return new Set(mods.filter((mod) => mod !== CLASSIC).map((mod) => (mod === "NC" ? "DT" : mod === "DC" ? "HT" : mod)));
}

function harder(before: string[], after: string[]): boolean {
  const was = normal(before);
  const now = normal(after);
  const added = [...now].filter((mod) => !was.has(mod));
  const dropped = [...was].filter((mod) => !now.has(mod));
  return added.some((mod) => HARD.includes(mod)) && !added.some((mod) => EASY.includes(mod)) && !dropped.some((mod) => HARD.includes(mod));
}

export function fixOf(row: { lost_pp: number; first_at: number; mods: string[] }, scores: FixScore[]): Fix | null {
  const qualifying = scores.filter((score) => score.pp >= row.lost_pp - TOLERANCE && score.ended_at > row.first_at).sort((a, b) => a.ended_at - b.ended_at);
  const first = qualifying[0];
  if (!first) {
    return null;
  }
  const at = (earned: (score: FixScore) => boolean) => qualifying.find(earned)?.ended_at ?? null;
  const fc_at = at((score) => score.fc);
  const ss_at = at((score) => score.grade === "X" || score.grade === "XH");
  const harder_at = at((score) => harder(row.mods, score.mods));
  return {
    pp: first.pp,
    ended_at: first.ended_at,
    grade: first.grade,
    accuracy: first.accuracy,
    mods: first.mods,
    fc: fc_at !== null,
    ss: ss_at !== null,
    harder: harder_at !== null,
    lazer: first.lazer,
    fc_at,
    ss_at,
    harder_at,
  };
}

function dateOf(fix: Fix, [flag, key]: Flag, fixedAt: number): number | null {
  return fix[key] ?? (fix[flag] ? fixedAt : null);
}

export function mergedFix(stored: Fix, fixedAt: number, fresh: Fix | null): Fix {
  if (!fresh) {
    return stored;
  }
  const merged = { ...stored };
  for (const pair of FLAGS) {
    const dates = [dateOf(stored, pair, fixedAt), dateOf(fresh, pair, fixedAt)].filter((date): date is number => date !== null);
    const at = dates.length > 0 ? Math.min(...dates) : null;
    merged[pair[0]] = at !== null;
    merged[pair[1]] = at;
  }
  return merged;
}

const gapOf = (row: Row) => row.lost_pp - row.kept_pp;

function bySize(a: Row, b: Row): number {
  return gapOf(b) - gapOf(a) || (a.played_at ?? Infinity) - (b.played_at ?? Infinity);
}

function computed(rows: Row[]): Map<MedalId, Medal> {
  const live = rows.filter((row) => row.state !== "gone");
  const total = live.length;
  const medals = new Map<MedalId, Medal>(MEDALS.map((id) => [id, { id, at: null }]));
  if (total === 0) {
    return medals;
  }
  const fixes = live.filter((row) => row.state === "fixed" && row.fixed_at !== null && row.fix !== null).sort((a, b) => (a.fixed_at ?? 0) - (b.fixed_at ?? 0));
  const fixedAt = (row: Row | undefined) => (row && row.state === "fixed" ? row.fixed_at : null);
  medals.set("first", { id: "first", at: fixes[0]?.fixed_at ?? null });
  for (const [id, share] of Object.entries(SHARES) as [MedalId, number][]) {
    const need = Math.max(1, Math.ceil(share * total));
    const at = fixes[need - 1]?.fixed_at ?? null;
    medals.set(id, at !== null ? { id, at } : { id, at, have: Math.min(fixes.length, need), need });
  }
  const totalGap = live.reduce((sum, row) => sum + gapOf(row), 0);
  for (const [id, share] of Object.entries(PP_SHARES) as [MedalId, number][]) {
    let running = 0;
    const crossing = fixes.find((row) => (running += gapOf(row)) >= share * totalGap);
    const fixedGap = fixes.reduce((sum, row) => sum + gapOf(row), 0);
    medals.set(
      id,
      crossing ? { id, at: crossing.fixed_at } : { id, at: null, have: totalGap > 0 ? Math.floor((100 * fixedGap) / totalGap) : 0, need: share * 100, percent: true },
    );
  }
  const largest = [...live].sort(bySize);
  medals.set("biggest", { id: "biggest", at: fixedAt(largest[0]) });
  const five = largest.slice(0, Math.min(5, total));
  const done = five.filter((row) => fixedAt(row) !== null);
  medals.set(
    "five",
    done.length === five.length ? { id: "five", at: Math.max(...done.map((row) => row.fixed_at ?? 0)) } : { id: "five", at: null, have: done.length, need: five.length },
  );
  const oldest = [...live].sort((a, b) => (a.played_at ?? Infinity) - (b.played_at ?? Infinity))[0];
  medals.set("oldest", { id: "oldest", at: fixedAt(oldest) });
  for (const pair of FLAGS) {
    const dates = fixes.flatMap((row) => {
      const date = row.fix && row.fixed_at !== null ? dateOf(row.fix, pair, row.fixed_at) : null;
      return date === null ? [] : [date];
    });
    medals.set(pair[0], { id: pair[0], at: dates.length > 0 ? Math.min(...dates) : null });
  }
  return medals;
}

export function medalsOf(rows: Row[], earned: Map<MedalId, number>): Medal[] {
  const medals = computed(rows);
  return MEDALS.map((id) => {
    const stored = earned.get(id);
    return stored !== undefined ? { id, at: stored } : (medals.get(id) ?? { id, at: null });
  });
}
