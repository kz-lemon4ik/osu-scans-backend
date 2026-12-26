import type { GateAnswer } from "./gate";

const BEST_PAGE = 100;
const SCORES_VERSION = "20240529";

export type Read = (path: string, version?: string) => Promise<GateAnswer>;

export interface OsuUser {
  is_ranked?: boolean;
  pp: number;
  global_rank: number | null;
  hit_accuracy: number;
}

export interface MapFacts {
  status: string;
  ranked_date: string | null;
  max_combo: number | null;
  checksum: string | null;
  objects: number | null;
}

export interface BestScore {
  beatmap_id: number;
  pp: number;
  ended_at: string | null;
}

export interface OnlineScore {
  legacy_total_score: number;
  mods: string[];
  pp: number | null;
  ended_at: string | null;
}

export interface Facts {
  user?: OsuUser | null;
  maps?: Record<string, MapFacts | null>;
  best?: BestScore[] | null;
  scores?: Record<string, OnlineScore[] | null>;
}

export interface Gathered extends Omit<Facts, "maps"> {
  firstPage?: BestScore[];
}

type Fields = Record<string, unknown>;

export function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

export function parsed(text: string): Fields | null {
  try {
    return fieldsOf(JSON.parse(text));
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function mapFacts(body: string): MapFacts | null {
  const map = parsed(body);
  if (!map || typeof map.status !== "string") {
    return null;
  }
  const counts = [map.count_circles, map.count_sliders, map.count_spinners];
  const ranked = fieldsOf(map.beatmapset)?.ranked_date;
  return {
    status: map.status,
    ranked_date: typeof ranked === "string" ? ranked : null,
    max_combo: numberOrNull(map.max_combo),
    checksum: typeof map.checksum === "string" ? map.checksum : null,
    objects: counts.every((count) => Number.isInteger(count)) ? (counts as number[]).reduce((total, count) => total + count, 0) : null,
  };
}

export function userFacts(body: string): OsuUser | null {
  const statistics = fieldsOf(parsed(body)?.statistics);
  const pp = numberOrNull(statistics?.pp);
  const accuracy = numberOrNull(statistics?.hit_accuracy);
  if (!statistics || pp === null || accuracy === null) {
    return null;
  }
  return {
    pp, global_rank: numberOrNull(statistics.global_rank), hit_accuracy: accuracy,
    ...(typeof statistics.is_ranked === "boolean" ? { is_ranked: statistics.is_ranked } : {}),
  };
}

export function scoresOf(body: string): OnlineScore[] | null {
  const scores = parsed(body)?.scores;
  if (!Array.isArray(scores)) {
    return null;
  }
  return scores.flatMap((value) => {
    const score = fieldsOf(value);
    if (!score) {
      return [];
    }
    const mods = Array.isArray(score.mods) ? score.mods.map((mod) => fieldsOf(mod)?.acronym) : [];
    return [
      {
        legacy_total_score: numberOrNull(score.legacy_total_score) ?? 0,
        mods: mods.filter((acronym) => typeof acronym === "string"),
        pp: numberOrNull(score.pp),
        ended_at: typeof score.ended_at === "string" ? score.ended_at : null,
      },
    ];
  });
}

export type Progress = "done" | "waiting" | "unreadable";

export async function playerOf(read: Read, osuId: number): Promise<OsuUser | null | undefined | false> {
  const answer = await read(`/users/${osuId}/osu?key=id`);
  if (answer.kind !== "ok") {
    return undefined;
  }
  if (answer.status === 404) {
    return null;
  }
  return answer.status === 200 ? (userFacts(answer.body) ?? false) : undefined;
}

function pageOf(body: string): { plays: BestScore[]; size: number } | null {
  let scores: unknown;
  try {
    scores = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(scores)) {
    return null;
  }
  const plays = scores.flatMap((score) => {
    const fields = fieldsOf(score);
    const id = fieldsOf(fields?.beatmap)?.id;
    const ended = typeof fields?.ended_at === "string" ? fields.ended_at : typeof fields?.created_at === "string" ? fields.created_at : null;
    return typeof fields?.pp === "number" && Number.isFinite(fields.pp) && Number.isInteger(id) ? [{ beatmap_id: id as number, pp: fields.pp, ended_at: ended }] : [];
  });
  return { plays, size: scores.length };
}

async function pageAt(read: Read, osuId: number, offset: number): Promise<{ plays: BestScore[]; size: number } | null | undefined | false> {
  const answer = await read(`/users/${osuId}/scores/best?mode=osu&limit=${BEST_PAGE}&offset=${offset}`);
  if (answer.kind !== "ok" || (answer.status !== 200 && answer.status !== 404)) {
    return undefined;
  }
  return answer.status === 404 ? null : (pageOf(answer.body) ?? false);
}

export async function gatherBest(read: Read, osuId: number, gathered: Gathered): Promise<Progress> {
  if (gathered.firstPage === undefined) {
    const first = await pageAt(read, osuId, 0);
    if (first === undefined || first === false) {
      return first === false ? "unreadable" : "waiting";
    }
    if (first === null || first.size < BEST_PAGE) {
      gathered.best = first?.plays ?? null;
      return "done";
    }
    gathered.firstPage = first.plays;
  }
  const second = await pageAt(read, osuId, BEST_PAGE);
  if (second === undefined || second === false) {
    return second === false ? "unreadable" : "waiting";
  }
  gathered.best = second === null ? null : [...gathered.firstPage, ...second.plays];
  delete gathered.firstPage;
  return "done";
}

export async function gatherScores(read: Read, osuId: number, ids: number[], gathered: Gathered): Promise<boolean> {
  const scores = (gathered.scores ??= {});
  for (const id of ids.filter((wanted) => !Object.hasOwn(scores, String(wanted)))) {
    const answer = await read(`/beatmaps/${id}/scores/users/${osuId}/all?legacy_only=1&ruleset=osu`, SCORES_VERSION);
    if (answer.kind !== "ok" || (answer.status !== 200 && answer.status !== 404)) {
      return false;
    }
    scores[String(id)] = answer.status === 404 ? null : scoresOf(answer.body);
  }
  return true;
}

export function factsOf({ firstPage, ...facts }: Gathered): Facts {
  return facts;
}

export async function snapshot(read: Read, osuId: number): Promise<Gathered> {
  const gathered: Gathered = {};
  const user = await playerOf(read, osuId);
  if (user !== undefined && user !== false) {
    gathered.user = user;
  }
  await gatherBest(read, osuId, gathered);
  return gathered;
}
