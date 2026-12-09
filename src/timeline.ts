import { GRADES, HIT_COUNTS, MAX_ID, MAX_MODS, MAX_PP, MAX_TEXT, MODS, amount, dated, objectOf, whole } from "./values";

const MAX_SYSTEMS = 32;
const MAX_POINTS = 2_000;
const MAX_MARKS = 200;
const MAX_NAME = 64;
const MAX_MOVED = 3;
const MAX_MONTHS = 600;
const MAX_PLAYS = 1_000_000;

type Fields = Record<string, unknown>;

function text(value: unknown, max = MAX_TEXT): value is string {
  return typeof value === "string" && value.length <= max;
}

function listOf(value: unknown, max: number, item: (value: unknown) => Fields | null): Fields[] | null {
  if (!Array.isArray(value) || value.length > max) {
    return null;
  }
  const items: Fields[] = [];
  for (const entry of value) {
    const cleaned = item(entry);
    if (cleaned === null) {
      return null;
    }
    items.push(cleaned);
  }
  return items;
}

function systemOf(value: unknown): Fields | null {
  const v = objectOf(value);
  return v && whole(v.start) && text(v.name, MAX_NAME) && typeof v.approximate === "boolean" ? { start: v.start, name: v.name, approximate: v.approximate } : null;
}

function pointOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  if (!v || !dated(v.time, nowS) || !amount(v.kept) || !amount(v.all) || (v.today !== undefined && !amount(v.today))) {
    return null;
  }
  return { time: v.time, kept: v.kept, all: v.all, ...(v.today !== undefined ? { today: v.today } : {}) };
}

function monthOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  return v && dated(v.time, nowS) && whole(v.count, MAX_PLAYS) ? { time: v.time, count: v.count } : null;
}

function movedOf(value: unknown): Fields | null {
  const v = objectOf(value);
  if (!v || !text(v.title) || !text(v.version) || !amount(v.before) || !amount(v.after) || (v.creator !== undefined && !text(v.creator))) {
    return null;
  }
  return { title: v.title, version: v.version, ...(v.creator ? { creator: v.creator } : {}), before: v.before, after: v.after };
}

function reworkOf(value: unknown, nowS: number, systems: number): Fields | null {
  const v = objectOf(value);
  if (!v || !whole(v.system) || v.system >= systems || !dated(v.time, nowS) || !amount(v.before) || !amount(v.after)) {
    return null;
  }
  const moved = v.moved === undefined ? [] : listOf(v.moved, MAX_MOVED, movedOf);
  if (moved === null) {
    return null;
  }
  return { system: v.system, time: v.time, before: v.before, after: v.after, ...(moved.length > 0 ? { moved } : {}) };
}

function earlierOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  return v && dated(v.time, nowS) && amount(v.pp) && text(v.title) && text(v.version) ? { time: v.time, pp: v.pp, title: v.title, version: v.version } : null;
}

const SCORE_PAGE = /^(osu\/)?[1-9]\d{0,18}$/;

function detailsOf(value: unknown, nowS: number, outer: boolean): Fields | null {
  const v = objectOf(value);
  const hits = objectOf(v?.hits);
  if (
    !v ||
    !hits ||
    !text(v.artist) ||
    !text(v.creator) ||
    !amount(v.accuracy, 100) ||
    !HIT_COUNTS.every((key) => whole(hits[key], MAX_ID)) ||
    !whole(v.max_combo, MAX_ID) ||
    !whole(v.score, MAX_ID) ||
    !GRADES.has(v.grade as string) ||
    (v.score_page !== undefined && !(typeof v.score_page === "string" && SCORE_PAGE.test(v.score_page))) ||
    (v.loved !== undefined && typeof v.loved !== "boolean") ||
    (v.unranked !== undefined && typeof v.unranked !== "boolean")
  ) {
    return null;
  }
  const without = !outer || v.without === undefined ? undefined : firstOf(v.without, nowS, false);
  if (without === null) {
    return null;
  }
  return {
    artist: v.artist,
    creator: v.creator,
    accuracy: v.accuracy,
    hits: Object.fromEntries(HIT_COUNTS.map((key) => [key, hits[key]])),
    max_combo: v.max_combo,
    score: v.score,
    grade: v.grade,
    ...(v.score_page === undefined ? {} : { score_page: v.score_page }),
    ...(v.loved === true ? { loved: true } : {}),
    ...(v.unranked === true ? { unranked: true } : {}),
    ...(without ? { without } : {}),
  };
}

function firstOf(value: unknown, nowS: number, outer = true): Fields | null {
  const v = objectOf(value);
  if (
    !v ||
    !whole(v.milestone, MAX_PP) ||
    !dated(v.time, nowS) ||
    !amount(v.then) ||
    !amount(v.now) ||
    typeof v.deleted !== "boolean" ||
    typeof v.overweighted !== "boolean" ||
    !text(v.title) ||
    !text(v.version) ||
    !whole(v.beatmap_id, MAX_ID) ||
    !whole(v.beatmapset_id, MAX_ID) ||
    (v.from_profile !== undefined && typeof v.from_profile !== "boolean") ||
    (v.lazer !== undefined && typeof v.lazer !== "boolean") ||
    (v.mods !== undefined && !(typeof v.mods === "string" && v.mods.length <= MAX_MODS && MODS.test(v.mods)))
  ) {
    return null;
  }
  const earlier = v.earlier === undefined || v.earlier === null ? undefined : earlierOf(v.earlier, nowS);
  if (earlier === null) {
    return null;
  }
  const details = v.details !== undefined ? detailsOf(v.details, nowS, outer) : null;
  return {
    milestone: v.milestone,
    time: v.time,
    then: v.then,
    now: v.now,
    deleted: v.deleted,
    overweighted: v.overweighted,
    title: v.title,
    version: v.version,
    beatmap_id: v.beatmap_id,
    beatmapset_id: v.beatmapset_id,
    ...(earlier ? { earlier } : {}),
    ...(v.from_profile === true ? { from_profile: true } : {}),
    ...(v.lazer === true ? { lazer: true } : {}),
    ...(typeof v.mods === "string" && v.mods !== "" ? { mods: v.mods } : {}),
    ...(details ? { details } : {}),
  };
}

function starSideOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  if (!v) {
    return null;
  }
  const kinds: Fields = {};
  for (const kind of ["pass", "full_combo", "perfect"]) {
    const rows = v[kind];
    const firsts = Array.isArray(rows) ? listOf(rows.slice(0, MAX_MARKS), MAX_MARKS, (first) => firstOf(first, nowS)) : null;
    if (!firsts) {
      return null;
    }
    kinds[kind] = firsts;
  }
  return kinds;
}

const NO_STARS: Fields = { pass: [], full_combo: [], perfect: [] };

function starsOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  const then = v && starSideOf(v.then, nowS);
  const now = v && starSideOf(v.now, nowS);
  if (!v || !then || !now) {
    return null;
  }
  const stars: Fields = { then, now };
  for (const kind of ["strict", "loved", "loved_strict", "unranked", "unranked_strict"]) {
    const [before, today] = [v[`then_${kind}`], v[`now_${kind}`]].map((side) => (side === undefined ? undefined : starSideOf(side, nowS)));
    if (before === null || today === null) {
      return null;
    }
    if (before || today) {
      stars[`then_${kind}`] = before ?? NO_STARS;
      stars[`now_${kind}`] = today ?? NO_STARS;
    }
  }
  return stars;
}

function totalOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  return v && whole(v.milestone, MAX_PP) && dated(v.time, nowS) ? { milestone: v.milestone, time: v.time } : null;
}

const COVERAGE = new Set(["none", "partial", "full"]);
const NO_REPLAYS = { kind: "none", first: null, missing: 1, late: false };

export function coverageOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  if (!v || !COVERAGE.has(v.kind as string) || !(v.first === null || dated(v.first, nowS)) || !amount(v.missing, 1) || typeof v.late !== "boolean") {
    return null;
  }
  return { kind: v.kind, first: v.first, missing: v.missing, late: v.late };
}

export function shownHistory(timeline: unknown, sent: unknown, nowS: number): { history: Fields | null; coverage: Fields | null } {
  const history = historyOf(timeline, nowS);
  const coverage = coverageOf(sent, nowS);
  if (coverage) {
    return { history: coverage.kind === "none" ? null : history, coverage };
  }
  const firsts = (history?.firsts_then ?? []) as Fields[];
  const borrowed = firsts.length > 0 && firsts.every((first) => first.from_profile === true);
  return borrowed ? { history: null, coverage: NO_REPLAYS } : { history, coverage: null };
}

export function historyOf(value: unknown, nowS: number): Fields | null {
  const v = objectOf(value);
  if (
    !v ||
    !dated(v.made_at, nowS) ||
    [v.first_play, v.first_lazer, v.lazer_since].some((time) => time !== undefined && time !== null && !dated(time, nowS))
  ) {
    return null;
  }
  const systems = listOf(v.systems, MAX_SYSTEMS, systemOf);
  const points = listOf(v.points, MAX_POINTS, (point) => pointOf(point, nowS));
  const reworks = systems && listOf(v.reworks, MAX_SYSTEMS, (rework) => reworkOf(rework, nowS, systems.length));
  const firstsThen = listOf(v.firsts_then, MAX_MARKS, (first) => firstOf(first, nowS));
  const firstsNow = listOf(v.firsts_now, MAX_MARKS, (first) => firstOf(first, nowS));
  const regains = v.regains === undefined ? [] : listOf(v.regains, MAX_MARKS, (first) => firstOf(first, nowS));
  const stars = v.stars === undefined ? undefined : starsOf(v.stars, nowS);
  const totalsThen = listOf(v.totals_then, MAX_MARKS, (total) => totalOf(total, nowS));
  const totalsNow = listOf(v.totals_now, MAX_MARKS, (total) => totalOf(total, nowS));
  const formulas = Array.isArray(v.formulas) && v.formulas.length <= MAX_SYSTEMS && v.formulas.every((total) => amount(total)) ? v.formulas : null;
  const playcounts = v.playcounts === undefined ? [] : listOf(v.playcounts, MAX_MONTHS, (month) => monthOf(month, nowS));
  if (!systems || !points || !reworks || !firstsThen || !firstsNow || !regains || stars === null || !totalsThen || !totalsNow || !formulas || !playcounts) {
    return null;
  }
  return {
    made_at: v.made_at,
    ...(dated(v.first_play, nowS) ? { first_play: v.first_play } : {}),
    ...(dated(v.first_lazer, nowS) ? { first_lazer: v.first_lazer } : {}),
    ...(dated(v.lazer_since, nowS) ? { lazer_since: v.lazer_since } : {}),
    systems,
    points,
    reworks,
    firsts_then: firstsThen,
    firsts_now: firstsNow,
    regains,
    ...(stars ? { stars } : {}),
    totals_then: totalsThen,
    totals_now: totalsNow,
    formulas,
    ...(playcounts.length > 0 ? { playcounts } : {}),
  };
}
