import type { Env } from "./env";
import { gateOf } from "./gate";
import { lookUp } from "./maps";
import { loadScan } from "./submissions";

const SOURCE = "checker";
const MAX_ATTEMPTS = 5;
const MAP_BATCH = 50;
const MAX_NOTES = 100;
const MAX_DETAIL = 200;
const BEST_PAGE = 100;

export interface OsuUser {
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
}

interface Facts {
  user?: OsuUser | null;
  maps?: Record<string, MapFacts | null>;
  best?: BestScore[] | null;
}

interface Note {
  code: string;
  beatmap_id: number | null;
  flag: boolean;
  detail: string;
}

interface Verdict {
  verdict: "passed" | "flagged";
  notes: Note[];
}

type Answer = { need: { user: boolean; beatmap_ids: number[]; best: boolean } } | Verdict;

interface Waiting {
  submission_id: string;
  attempts: number;
  osu_id: number;
  made_at: number;
  app: string;
  formula: string;
}

type Fields = Record<string, unknown>;

function fieldsOf(value: unknown): Fields | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function parsed(text: string): Fields | null {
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
  return { pp, global_rank: numberOrNull(statistics.global_rank), hit_accuracy: accuracy };
}

function noteOk(value: unknown): boolean {
  const note = fieldsOf(value);
  return (
    note !== null &&
    typeof note.code === "string" &&
    (note.beatmap_id === null || typeof note.beatmap_id === "number") &&
    typeof note.flag === "boolean" &&
    typeof note.detail === "string"
  );
}

function answerOf(value: unknown): Answer | null {
  const answer = fieldsOf(value);
  const need = fieldsOf(answer?.need);
  if (
    need &&
    typeof need.user === "boolean" &&
    (need.best === undefined || typeof need.best === "boolean") &&
    Array.isArray(need.beatmap_ids) &&
    need.beatmap_ids.every((id) => Number.isInteger(id))
  ) {
    return { need: { user: need.user, beatmap_ids: need.beatmap_ids as number[], best: need.best === true } };
  }
  if (answer && (answer.verdict === "passed" || answer.verdict === "flagged") && Array.isArray(answer.notes) && answer.notes.every(noteOk)) {
    return { verdict: answer.verdict, notes: answer.notes as Note[] };
  }
  return null;
}

async function ask(env: Env, body: unknown): Promise<Answer | null> {
  try {
    const response = await env.CHECKER.fetch("https://checker/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.ok ? answerOf(await response.json()) : null;
  } catch {
    return null;
  }
}

async function playerOf(env: Env, osuId: number): Promise<OsuUser | null | undefined> {
  const answer = await gateOf(env).player(`/users/${osuId}/osu?key=id`, SOURCE);
  if (answer.kind !== "ok") {
    return undefined;
  }
  if (answer.status === 404) {
    return null;
  }
  return answer.status === 200 ? (userFacts(answer.body) ?? undefined) : undefined;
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
    return typeof fields?.pp === "number" && Number.isFinite(fields.pp) && Number.isInteger(id) ? [{ beatmap_id: id as number, pp: fields.pp }] : [];
  });
  return { plays, size: scores.length };
}

async function bestOf(env: Env, osuId: number): Promise<BestScore[] | null | undefined> {
  const plays: BestScore[] = [];
  for (const offset of [0, BEST_PAGE]) {
    const answer = await gateOf(env).player(`/users/${osuId}/scores/best?mode=osu&limit=${BEST_PAGE}&offset=${offset}`, SOURCE);
    if (answer.kind !== "ok" || (answer.status !== 200 && answer.status !== 404)) {
      return undefined;
    }
    if (answer.status === 404) {
      return null;
    }
    const page = pageOf(answer.body);
    if (page === null) {
      return undefined;
    }
    plays.push(...page.plays);
    if (page.size < BEST_PAGE) {
      break;
    }
  }
  return plays;
}

async function mapsOf(env: Env, ids: number[], nowS: number): Promise<{ maps: Record<string, MapFacts | null>; pending: number[] }> {
  const lookup = await lookUp(env.DB, { ids, md5s: [], oddIds: [], oddMd5s: [] }, nowS);
  const maps: Record<string, MapFacts | null> = {};
  for (const body of lookup.bodies) {
    const id = parsed(body)?.id;
    if (typeof id === "number") {
      maps[String(id)] = mapFacts(body);
    }
  }
  for (const id of lookup.missingIds) {
    maps[String(id)] = null;
  }
  return { maps, pending: lookup.pendingIds };
}

function bounded(notes: Note[]): Note[] {
  const short = notes.map((note) => (note.detail.length > MAX_DETAIL ? { ...note, detail: `${note.detail.slice(0, MAX_DETAIL - 3)}...` } : note));
  if (short.length <= MAX_NOTES) {
    return short;
  }
  const rest = short.slice(MAX_NOTES - 1);
  return [
    ...short.slice(0, MAX_NOTES - 1),
    { code: "more_notes", beatmap_id: null, flag: rest.some((note) => note.flag), detail: `${rest.length} more notes` },
  ];
}

async function settle(env: Env, id: string, answer: Verdict, nowS: number): Promise<void> {
  const statements = [
    env.DB.prepare("UPDATE checks SET verdict = ?, notes = ?, checked_at = ? WHERE submission_id = ?").bind(
      answer.verdict,
      JSON.stringify(bounded(answer.notes)),
      nowS,
      id,
    ),
  ];
  if (answer.verdict === "passed") {
    statements.push(env.DB.prepare("UPDATE submissions SET status = 'verified' WHERE id = ? AND status = 'unverified'").bind(id));
  }
  await env.DB.batch(statements);
}

async function failed(env: Env, waiting: Waiting, nowS: number): Promise<void> {
  const attempts = waiting.attempts + 1;
  if (attempts < MAX_ATTEMPTS) {
    await env.DB.prepare("UPDATE checks SET attempts = ?, queued_at = ? WHERE submission_id = ?").bind(attempts, nowS, waiting.submission_id).run();
    return;
  }
  const note: Note = { code: "checker_failed", beatmap_id: null, flag: true, detail: `the checker did not answer after ${MAX_ATTEMPTS} attempts` };
  await env.DB.prepare("UPDATE checks SET attempts = ?, verdict = 'failed', notes = ?, checked_at = ? WHERE submission_id = ?")
    .bind(attempts, JSON.stringify([note]), nowS, waiting.submission_id)
    .run();
}

async function wait(env: Env, waiting: Waiting, nowS: number): Promise<void> {
  await env.DB.prepare("UPDATE checks SET queued_at = ? WHERE submission_id = ?").bind(nowS, waiting.submission_id).run();
}

async function finish(env: Env, waiting: Waiting, answer: Verdict, nowS: number): Promise<void> {
  try {
    await settle(env, waiting.submission_id, answer, nowS);
  } catch {
    await failed(env, waiting, nowS);
  }
}

export async function runChecks(env: Env, nowS: number): Promise<void> {
  const waiting = await env.DB.prepare(
    "SELECT c.submission_id, c.attempts, s.osu_id, s.made_at, s.app, s.formula FROM checks c JOIN submissions s ON s.id = c.submission_id WHERE c.verdict IS NULL AND s.visibility = 'public' AND s.status = 'unverified' ORDER BY c.queued_at, c.submission_id LIMIT 1",
  ).first<Waiting>();
  if (!waiting) {
    return;
  }
  const scan = await loadScan(env, waiting.submission_id);
  if (!scan) {
    return failed(env, waiting, nowS);
  }
  const submission = {
    id: waiting.submission_id,
    osu_id: waiting.osu_id,
    made_at: waiting.made_at,
    app: waiting.app,
    formula: waiting.formula,
    scan,
  };
  const first = await ask(env, { submission });
  if (!first) {
    return failed(env, waiting, nowS);
  }
  if ("verdict" in first) {
    return finish(env, waiting, first, nowS);
  }
  const facts: Facts = {};
  if (first.need.user) {
    const user = await playerOf(env, waiting.osu_id);
    if (user === undefined) {
      return wait(env, waiting, nowS);
    }
    facts.user = user;
  }
  if (first.need.best) {
    const best = await bestOf(env, waiting.osu_id);
    if (best === undefined) {
      return wait(env, waiting, nowS);
    }
    facts.best = best;
  }
  if (first.need.beatmap_ids.length > 0) {
    let found = await mapsOf(env, first.need.beatmap_ids, nowS);
    if (found.pending.length > 0) {
      await gateOf(env).enqueue(SOURCE, found.pending.slice(0, MAP_BATCH), []);
      found = await mapsOf(env, first.need.beatmap_ids, nowS);
      if (found.pending.length > 0) {
        return wait(env, waiting, nowS);
      }
    }
    facts.maps = found.maps;
  }
  const second = await ask(env, { submission, facts });
  if (!second || !("verdict" in second)) {
    return failed(env, waiting, nowS);
  }
  return finish(env, waiting, second, nowS);
}
