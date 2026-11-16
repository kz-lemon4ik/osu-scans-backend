import type { Env } from "./env";
import { type Gathered, type MapFacts, type Read, factsOf, fieldsOf, gatherBest, gatherScores, mapFacts, parsed, playerOf } from "./facts";
import { LANE, gateOf } from "./gate";
import { lookUp } from "./maps";
import { notify } from "./notify";
import { loadScan } from "./scans";

const MAX_ATTEMPTS = 5;
const STALLED_S = 6 * 3600;
const RETRY_BASE_S = 60;
const UNREADABLE = "osu! gave answers the check could not read";
const MAX_SCORES = 20;
const CHECKS_PER_TICK = 3;
const MAP_BATCH = 50;
const MAX_NOTES = 100;
const MAX_DETAIL = 200;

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

type Answer = { need: { user: boolean; beatmap_ids: number[]; best: boolean; scores: number[] } } | Verdict;

interface Waiting {
  submission_id: string;
  attempts: number;
  facts: string | null;
  flagged: number;
  osu_id: number;
  made_at: number;
  app: string;
  formula: string;
}

function idsOk(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((id) => Number.isInteger(id));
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
    idsOk(need.beatmap_ids) &&
    (need.scores === undefined || (idsOk(need.scores) && need.scores.length <= MAX_SCORES))
  ) {
    return { need: { user: need.user, beatmap_ids: need.beatmap_ids, best: need.best === true, scores: need.scores ?? [] } };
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
  } else {
    statements.push(
      env.DB.prepare(
        "INSERT INTO account_flags (osu_id, flagged, last_at) SELECT osu_id, 1, ? FROM submissions WHERE id = ? ON CONFLICT(osu_id) DO UPDATE SET flagged = flagged + 1, last_at = excluded.last_at",
      ).bind(nowS, id),
    );
  }
  await env.DB.batch(statements);
}

async function failed(env: Env, waiting: Waiting, nowS: number, reason = "the checker did not answer"): Promise<void> {
  const attempts = waiting.attempts + 1;
  if (attempts < MAX_ATTEMPTS) {
    await env.DB.prepare("UPDATE checks SET attempts = ?, queued_at = ? WHERE submission_id = ?")
      .bind(attempts, nowS + RETRY_BASE_S * 2 ** attempts, waiting.submission_id)
      .run();
    return;
  }
  const note: Note = { code: "checker_failed", beatmap_id: null, flag: true, detail: `${reason} after ${MAX_ATTEMPTS} attempts` };
  await env.DB.prepare("UPDATE checks SET attempts = ?, verdict = 'failed', notes = ?, checked_at = ? WHERE submission_id = ?")
    .bind(attempts, JSON.stringify([note]), nowS, waiting.submission_id)
    .run();
}

async function wait(env: Env, waiting: Waiting, nowS: number, gathered: Gathered): Promise<void> {
  const facts = JSON.stringify(gathered);
  const statement =
    facts === (waiting.facts ?? "{}")
      ? env.DB.prepare("UPDATE checks SET queued_at = ? WHERE submission_id = ?").bind(nowS, waiting.submission_id)
      : env.DB.prepare("UPDATE checks SET facts = ? WHERE submission_id = ?").bind(facts, waiting.submission_id);
  await statement.run();
}

async function finish(env: Env, waiting: Waiting, answer: Verdict, nowS: number): Promise<boolean> {
  try {
    await settle(env, waiting.submission_id, answer, nowS);
    return true;
  } catch {
    await failed(env, waiting, nowS);
    return false;
  }
}

export async function reportStalled(env: Env, nowS: number): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) FILTER (WHERE c.verdict IS NULL AND s.status = 'unverified') AS waiting, MIN(s.published_at) FILTER (WHERE c.verdict IS NULL AND s.status = 'unverified') AS oldest, COUNT(*) FILTER (WHERE c.verdict = 'failed') AS failed FROM checks c JOIN submissions s ON s.id = c.submission_id WHERE s.visibility = 'public'",
  ).first<{ waiting: number; oldest: number | null; failed: number }>();
  const lines: string[] = [];
  if (row?.oldest != null && nowS - row.oldest >= STALLED_S) {
    const hours = Math.floor((nowS - row.oldest) / 3600);
    lines.push(`Lost Scores: проверки отправок застряли: ждут ${row.waiting}, самая старая опубликована ${hours} ч назад.`);
  }
  if (row && row.failed > 0) {
    lines.push(`Lost Scores: проверка не удалась у ${row.failed} опубликованных отправок, они ждут тебя.`);
  }
  if (lines.length > 0) {
    await notify(env, lines.join("\n"));
  }
}

export async function runChecks(env: Env, nowS: number): Promise<void> {
  for (let turn = 0; turn < CHECKS_PER_TICK; turn++) {
    if (!(await runOne(env, nowS))) {
      return;
    }
  }
}

async function runOne(env: Env, nowS: number): Promise<boolean> {
  const waiting = await env.DB.prepare(
    "SELECT c.submission_id, c.attempts, c.facts, COALESCE(f.flagged, 0) AS flagged, s.osu_id, s.made_at, s.app, s.formula FROM checks c JOIN submissions s ON s.id = c.submission_id LEFT JOIN account_flags f ON f.osu_id = s.osu_id WHERE c.verdict IS NULL AND s.visibility = 'public' AND s.status = 'unverified' AND c.queued_at <= ? ORDER BY c.queued_at, c.submission_id LIMIT 1",
  )
    .bind(nowS)
    .first<Waiting>();
  if (!waiting) {
    return false;
  }
  const scan = await loadScan(env, waiting.submission_id);
  if (!scan) {
    await failed(env, waiting, nowS);
    return false;
  }
  const submission = {
    id: waiting.submission_id,
    osu_id: waiting.osu_id,
    made_at: waiting.made_at,
    app: waiting.app,
    formula: waiting.formula,
    scan,
    flagged: waiting.flagged,
  };
  const read: Read = (path, version) => gateOf(env).lane(path, version);
  const gathered: Gathered = waiting.facts === null ? {} : JSON.parse(waiting.facts);
  const known = factsOf(gathered);
  const first = await ask(env, Object.keys(known).length > 0 ? { submission, facts: known } : { submission });
  if (!first) {
    await failed(env, waiting, nowS);
    return false;
  }
  if ("verdict" in first) {
    return finish(env, waiting, first, nowS);
  }
  if (first.need.user) {
    const user = await playerOf(read, waiting.osu_id);
    if (user === undefined || user === false) {
      await (user === false ? failed(env, waiting, nowS, UNREADABLE) : wait(env, waiting, nowS, gathered));
      return false;
    }
    gathered.user = user;
  }
  const best = first.need.best ? await gatherBest(read, waiting.osu_id, gathered) : "done";
  if (best !== "done") {
    await (best === "unreadable" ? failed(env, waiting, nowS, UNREADABLE) : wait(env, waiting, nowS, gathered));
    return false;
  }
  if (first.need.scores.length > 0 && !(await gatherScores(read, waiting.osu_id, first.need.scores, gathered))) {
    await wait(env, waiting, nowS, gathered);
    return false;
  }
  const facts = factsOf(gathered);
  if (first.need.beatmap_ids.length > 0) {
    let found = await mapsOf(env, first.need.beatmap_ids, nowS);
    if (found.pending.length > 0) {
      await gateOf(env).enqueue(LANE, found.pending.slice(0, MAP_BATCH), []);
      found = await mapsOf(env, first.need.beatmap_ids, nowS);
      if (found.pending.length > 0) {
        await wait(env, waiting, nowS, gathered);
        return false;
      }
    }
    facts.maps = found.maps;
  }
  const second = await ask(env, { submission, facts });
  if (!second || !("verdict" in second)) {
    await failed(env, waiting, nowS);
    return false;
  }
  return finish(env, waiting, second, nowS);
}
