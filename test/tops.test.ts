import { SELF, env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { gateOf } from "../src/gate";
import { fillPlays } from "../src/plays";
import { decisive, fillTops, reworksOf } from "../src/tops";
import type { SavedScan } from "../src/submissions";
import { bearer, fakeOsu, lostRow, publish, scanOf, timelineOf } from "./helpers";

let osu: ReturnType<typeof fakeOsu> | undefined;

afterEach(() => osu?.restore());

const nowS = () => Math.floor(Date.now() / 1000);
const FULL = { kind: "full", first: 1_400_000_000, missing: 0.01, late: false };

interface MapMock {
  status?: string;
  mapper?: number;
  host?: number;
  checkedAt?: number;
}

async function knownMap(id: number, { status = "loved", mapper = 777, host = 777, checkedAt = nowS() }: MapMock = {}): Promise<void> {
  const body = { id, beatmapset_id: id * 10, checksum: null, status, mode: "osu", user_id: mapper, beatmapset: { id: id * 10, status, user_id: host } };
  await env.DB.prepare("INSERT OR REPLACE INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, NULL, ?, ?, ?)").bind(id, status, JSON.stringify(body), checkedAt).run();
}

function extra(id: number, pp: number, kind = "loved", overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...lostRow(id), place: 1, weight: 0, weighted: 0, pp, lost: false, kept_pp: null, status: kind === "loved" ? "loved" : "graveyard", extra: kind, beatmap_id: id, ...overrides };
}

function scanWith(osuId: number, options: { extras?: Record<string, unknown>[]; reworks?: [number, number][]; coverage?: unknown; current?: number; potential?: number; made?: number } = {}): Record<string, unknown> {
  const current = options.current ?? 1000;
  return scanOf(osuId, {
    made_at: options.made ?? 1_790_000_000,
    ...(options.reworks ? { timeline: timelineOf({ reworks: options.reworks.map(([before, after], index) => ({ system: index % 2, time: 1_549_324_800 + index, before, after })) }) } : {}),
    coverage: options.coverage === undefined ? FULL : options.coverage,
    potential: {
      current_pp: current,
      potential_pp: options.potential ?? current,
      global_rank: 500,
      lost_in_top: 0,
      rows: [],
      online: [
        { place: 1, pp: 200, weight: 1, weighted: 200, beatmap_id: 900_001 },
        { place: 2, pp: 100, weight: 0.95, weighted: 95, beatmap_id: 900_002 },
      ],
      ...(options.extras ? { extras: options.extras } : {}),
    },
  });
}

async function numbers(osuId: number): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT reworks_pp, reworks_rough, loved_pp, unranked_pp, tops_at FROM submissions WHERE osu_id = ? AND visibility = 'public' ORDER BY created_at DESC LIMIT 1").bind(osuId).first();
}

async function top(query: string): Promise<{ total: number; rows: Record<string, unknown>[] }> {
  const response = await SELF.fetch(`https://api.test/api/submissions/list${query}`);
  expect(response.status).toBe(200);
  return response.json();
}

const places = async (query: string) => (await top(query)).rows.map((row) => [row.place, row.username, row.value]);

describe("the pp reworks took", () => {
  const of = (scan: Record<string, unknown>) => reworksOf(scan as unknown as SavedScan, nowS());

  it("is the sum of every rework of a full history", () => {
    expect(of(scanWith(1, { reworks: [[880, 900], [900, 650.5]] }))?.pp).toBeCloseTo(-229.5, 6);
    expect(of(scanWith(1, { reworks: [] }))?.pp).toBe(0);
  });

  it("is left out when replays are missing, when there are none or when the scan has no history", () => {
    for (const kind of ["partial", "none"]) {
      expect(of(scanWith(1, { reworks: [[880, 900]], coverage: { ...FULL, kind } })), kind).toBeNull();
    }
    expect(of(scanWith(1, { reworks: [[880, 900]], coverage: null }))).toBeNull();
    expect(of(scanWith(1))).toBeNull();
    expect(of(scanWith(1, { reworks: [[-5, 900]] }))).toBeNull();
  });

  it("counts a history whose replays start later than the first play, as an estimate", () => {
    const late = of(scanWith(1, { reworks: [[880, 900], [900, 850]], coverage: { ...FULL, kind: "partial", missing: 0.4, late: true } }));
    expect(late?.pp).toBeCloseTo(-30, 6);
    expect(late?.rough).toBe(true);
    expect(of(scanWith(1, { reworks: [[880, 900]], coverage: { ...FULL, kind: "partial", missing: 0.4, late: false } }))).toBeNull();
  });

  it("says when a rework next to an estimated system is part of it", () => {
    expect(of(scanWith(1, { reworks: [[880, 900]] }))?.rough).toBe(true);
    const exact = scanWith(1, { reworks: [[880, 900]] });
    for (const system of (exact.timeline as { systems: { approximate: boolean }[] }).systems) {
      system.approximate = false;
    }
    expect(of(exact)?.rough).toBe(false);
    const after = scanWith(1, { reworks: [[880, 900]] });
    for (const rework of (after.timeline as { reworks: { system: number }[] }).reworks) {
      rework.system = 1;
    }
    expect(of(after)?.rough).toBe(true);
    expect(of(scanWith(1, { reworks: [] }))?.rough).toBe(false);
  });

  it("is kept with the scan when it arrives", async () => {
    await publish(1, scanWith(1, { reworks: [[900, 296]] }));
    expect(await numbers(1)).toMatchObject({ reworks_pp: -604, reworks_rough: 1 });
    await publish(2, scanWith(2, { reworks: [[900, 296]], coverage: { ...FULL, kind: "partial" } }));
    expect(await numbers(2)).toMatchObject({ reworks_pp: null, reworks_rough: 0 });
    await publish(3, scanWith(3, { reworks: [[900, 296]], coverage: { ...FULL, kind: "partial", late: true } }));
    expect(await numbers(3)).toMatchObject({ reworks_pp: -604, reworks_rough: 1 });
  });
});

describe("what Loved and Unranked plays would add", () => {
  const base = 200 + 100 * 0.95;

  it("counts each kind alone against the player's online top, and practice in neither", async () => {
    for (const id of [1, 2, 3]) {
      await knownMap(id, { status: id === 2 ? "graveyard" : "loved" });
    }
    await publish(1, scanWith(1, { extras: [extra(1, 150), extra(2, 300, "unranked"), extra(3, 390, "practice"), extra(1, 120)] }));
    await fillTops(env, nowS());
    const row = await numbers(1);
    expect(row?.loved_pp).toBeCloseTo(200 + 150 * 0.95 + 100 * 0.95 ** 2 - base, 6);
    expect(row?.unranked_pp).toBeCloseTo(300 + 200 * 0.95 + 100 * 0.95 ** 2 - base, 6);
    expect(row?.tops_at).toEqual(expect.any(Number));
  });

  it("leaves out a map osu! does not have, has under another status or that the player made", async () => {
    await knownMap(1, { status: "ranked" });
    await knownMap(2, { mapper: 1 });
    await knownMap(3, { host: 1 });
    await env.DB.prepare("INSERT INTO missing_ids (beatmap_id, checked_at) VALUES (4, ?)").bind(nowS()).run();
    await knownMap(5, { status: "qualified" });
    await knownMap(6);
    await publish(1, scanWith(1, { extras: [extra(1, 390), extra(2, 390), extra(3, 390), extra(4, 390), extra(5, 390), extra(6, 150), extra(6, 390, "unranked"), extra(0, 390, "unranked", { beatmap_id: null })] }));
    await fillTops(env, nowS());
    const row = await numbers(1);
    expect(row?.loved_pp).toBeCloseTo(200 + 150 * 0.95 + 100 * 0.95 ** 2 - base, 6);
    expect(row?.unranked_pp).toBe(0);
  });

  it("counts and lists the play osu! kept where the best one was lost, and nothing for a lost play that names none", async () => {
    for (const id of [1, 2]) {
      await knownMap(id);
    }
    const kept = extra(1, 150, "loved", { title: "Kept 1" });
    await publish(1, scanWith(1, { extras: [extra(1, 390, "loved", { lost: true, kept_pp: 150, kept }), extra(2, 380, "loved", { lost: true, kept_pp: 120 })] }));
    await fillTops(env, nowS());
    await fillTops(env, nowS());
    expect((await numbers(1))?.loved_pp).toBeCloseTo(200 + 150 * 0.95 + 100 * 0.95 ** 2 - base, 6);
    const listed = await (await SELF.fetch("https://api.test/api/plays?top=loved")).json<{ rows: Record<string, unknown>[] }>();
    expect(listed.rows.map((row) => [row.title, row.pp])).toEqual([["Kept 1", 150]]);
  });

  it("lists a lazer play with its mark and a stable play without one", async () => {
    for (const id of [1, 2]) {
      await knownMap(id);
    }
    await publish(1, scanWith(1, { extras: [extra(1, 390, "loved", { lazer: true }), extra(2, 380)] }));
    await fillTops(env, nowS());
    const listed = await (await SELF.fetch("https://api.test/api/plays?top=loved")).json<{ rows: Record<string, unknown>[] }>();
    expect(listed.rows.map((row) => [row.pp, row.lazer ?? false])).toEqual([
      [390, true],
      [380, false],
    ]);
  });

  it("counts one play of a map, the better one, also against the online top", async () => {
    await knownMap(900_001);
    await knownMap(900_002);
    await publish(1, scanWith(1, { extras: [extra(900_001, 300), extra(900_002, 50)] }));
    await fillTops(env, nowS());
    expect((await numbers(1))?.loved_pp).toBeCloseTo(300 + 100 * 0.95 - base, 6);
  });

  it("leaves out a play worth more than twice the best play on osu!, as broken maps and invented plays are", async () => {
    for (const id of [1, 2, 3]) {
      await knownMap(id, { status: id === 3 ? "graveyard" : "loved" });
    }
    await publish(1, scanWith(1, { extras: [extra(1, 5000), extra(2, 400), extra(3, 400.1, "unranked")] }));
    await publish(2, scanWith(2, { extras: [extra(1, 400.1), extra(3, 5000, "unranked")] }));
    await fillTops(env, nowS());
    expect((await numbers(1))?.loved_pp).toBeCloseTo(400 + 200 * 0.95 + 100 * 0.95 ** 2 - base, 6);
    expect((await numbers(1))?.unranked_pp).toBe(0);
    expect(await numbers(2)).toMatchObject({ loved_pp: 0, unranked_pp: 0 });
    const { results } = await env.DB.prepare("SELECT osu_id, kind, pp FROM top_plays ORDER BY osu_id, kind").all();
    expect(results).toEqual([{ osu_id: 1, kind: "loved", pp: 400 }]);
  });

  it("counts nothing for a player without a single play on osu!", async () => {
    await knownMap(1);
    const scan = scanWith(1, { extras: [extra(1, 100)] });
    (scan.potential as { online: unknown[] }).online = [];
    await publish(1, scan);
    await fillTops(env, nowS());
    expect((await numbers(1))?.loved_pp).toBe(0);
  });

  it("takes graveyard, pending and work in progress maps as unranked", async () => {
    for (const [id, status] of [[1, "graveyard"], [2, "pending"], [3, "wip"]] as const) {
      await knownMap(id, { status });
    }
    await publish(1, scanWith(1, { extras: [extra(1, 300, "unranked"), extra(2, 290, "unranked"), extra(3, 280, "unranked")] }));
    await fillTops(env, nowS());
    const sum = [300, 290, 280, 200, 100].reduce((total, pp, index) => total + pp * 0.95 ** index, 0);
    expect((await numbers(1))?.unranked_pp).toBeCloseTo(sum - base, 6);
  });

  it("looks only at the plays that reach the top 200", () => {
    const plays = Array.from({ length: 300 }, (_, index) => ({ map: index + 1, pp: 500 - index, kind: "loved" as const, row: {} }));
    const ids = decisive([{ map: null, pp: 450.5 }], plays).map((play) => play.map);
    expect(ids).toHaveLength(199);
    expect(ids[0]).toBe(1);
    expect(ids.at(-1)).toBe(199);
  });

  it("brings the next plays in when the first ones do not count", async () => {
    const count = 230;
    for (let id = 1; id <= count; id++) {
      await knownMap(id, { mapper: id <= 20 ? 1 : 777 });
    }
    await publish(1, scanWith(1, { extras: Array.from({ length: count }, (_, index) => extra(index + 1, 400 - index)) }));
    await fillTops(env, nowS());
    const kept = [...Array.from({ length: count - 20 }, (_, index) => 400 - (index + 20)), 200, 100].sort((a, b) => b - a).slice(0, 200);
    expect((await numbers(1))?.loved_pp).toBeCloseTo(kept.reduce((total, pp, index) => total + pp * 0.95 ** index, 0) - base, 6);
  });

  it("asks osu! about maps the server does not know and fills the numbers once it does", async () => {
    const asked: number[][] = [];
    osu = fakeOsu((url) => {
      if (url.pathname !== "/api/v2/beatmaps") {
        return undefined;
      }
      const ids = url.searchParams.getAll("ids[]").map(Number);
      asked.push(ids);
      return Response.json({ beatmaps: ids.map((id) => ({ id, status: "loved", mode: "osu", checksum: null, beatmapset_id: id, user_id: 777, beatmapset: { id, status: "loved", user_id: 777 } })) });
    });
    await knownMap(1);
    await publish(1, scanWith(1, { extras: [extra(1, 150), extra(2, 140)] }));
    await fillTops(env, nowS());
    if ((await numbers(1))?.tops_at === null) {
      await runDurableObjectAlarm(gateOf(env));
      await fillTops(env, nowS());
    }
    expect(asked.flat()).toEqual([2]);
    expect((await numbers(1))?.loved_pp).toBeCloseTo(200 + 150 * 0.95 + 140 * 0.95 ** 2 + 100 * 0.95 ** 3 - base, 6);
  });

  it("never asks about more than the thousand best plays of a kind", async () => {
    const count = 1_005;
    await env.DB.batch(Array.from({ length: count }, (_, index) => env.DB.prepare("INSERT INTO missing_ids (beatmap_id, checked_at) VALUES (?, ?)").bind(index + 1, index < 1_000 ? nowS() : 0)));
    await publish(1, scanWith(1, { extras: Array.from({ length: count }, (_, index) => extra(index + 1, 900 - index / 10)).reverse() }));
    await fillTops(env, nowS());
    expect(await numbers(1)).toMatchObject({ loved_pp: 0, tops_at: expect.any(Number) });
  });

  it("stays empty while osu! does not answer, and one waiting scan does not hold up another", async () => {
    osu = fakeOsu(() => new Response("down", { status: 503 }));
    await publish(1, scanWith(1, { extras: [extra(1, 150)] }));
    await knownMap(2);
    await publish(2, scanWith(2, { extras: [extra(2, 150)] }));
    await env.DB.prepare("UPDATE submissions SET published_at = published_at - 100 WHERE osu_id = 1").run();
    await fillTops(env, nowS());
    expect(await numbers(1)).toMatchObject({ loved_pp: null, unranked_pp: null, tops_at: null });
    expect((await numbers(2))?.loved_pp).toBeGreaterThan(0);
  });

  it("is nothing for a scan without such plays and unknown for a scan of an older program", async () => {
    await publish(1, scanWith(1, { extras: [] }));
    await publish(2, scanWith(2));
    await fillTops(env, nowS());
    expect(await numbers(1)).toMatchObject({ loved_pp: 0, unranked_pp: 0 });
    expect(await numbers(2)).toMatchObject({ loved_pp: null, unranked_pp: null, tops_at: expect.any(Number) });
  });

  it("is counted again when the scan is published again and only for the scan on show", async () => {
    await knownMap(1);
    const first = await publish(1, scanWith(1, { extras: [extra(1, 150)] }));
    await fillTops(env, nowS());
    const headers = await bearer(1);
    await SELF.fetch(`https://api.test/api/v1/submissions/${first}/unpublish`, { method: "POST", headers });
    expect(await env.DB.prepare("SELECT loved_pp, tops_at FROM submissions WHERE id = ?").bind(first).first()).toEqual({ loved_pp: null, tops_at: null });
    await SELF.fetch(`https://api.test/api/v1/submissions/${first}/publish`, { method: "POST", headers });
    const second = await publish(1, scanWith(1, { extras: [extra(1, 180)], made: 1_790_000_100 }));
    await fillTops(env, nowS());
    const state = async (id: string) => (await env.DB.prepare("SELECT tops_at FROM submissions WHERE id = ?").bind(id).first<{ tops_at: number | null }>())?.tops_at;
    expect(await state(second)).toEqual(expect.any(Number));
    expect(await state(first)).toBeNull();
    await SELF.fetch(`https://api.test/api/v1/submissions/${second}/publish`, { method: "POST", headers });
    expect(await state(second)).toBeNull();
    await fillTops(env, nowS());
    expect(await state(second)).toEqual(expect.any(Number));
  });

  it("does not count a scan again while nothing about it changed", async () => {
    await knownMap(1);
    const id = await publish(1, scanWith(1, { extras: [extra(1, 150)] }));
    const counted = nowS();
    await fillTops(env, counted);
    await fillTops(env, counted + 60);
    expect(await env.DB.prepare("SELECT tops_at FROM submissions WHERE id = ?").bind(id).first()).toEqual({ tops_at: counted });
  });

  it("writes nothing into a scan unpublished while it was being counted", async () => {
    await knownMap(1);
    const id = await publish(1, scanWith(1, { extras: [extra(1, 150)] }));
    const headers = await bearer(1);
    const batch = env.DB.batch.bind(env.DB);
    const racing = new Proxy(env.DB, {
      get: (target, key) => {
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await SELF.fetch(`https://api.test/api/v1/submissions/${id}/unpublish`, { method: "POST", headers });
            return batch(statements);
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await fillTops({ ...env, DB: racing }, nowS());
    expect(await env.DB.prepare("SELECT loved_pp, unranked_pp, tops_at FROM submissions WHERE id = ?").bind(id).first()).toEqual({ loved_pp: null, unranked_pp: null, tops_at: null });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM top_plays WHERE submission_id = ?").bind(id).first<{ n: number }>())?.n).toBe(0);
  });
});

describe("the tops of the Hall", () => {
  async function filled(): Promise<void> {
    for (const id of [1, 2, 3, 4]) {
      await knownMap(id, { status: id > 2 ? "graveyard" : "loved" });
    }
    await publish(1, scanWith(1, { current: 5000, potential: 5040, reworks: [[900, 296]], extras: [extra(1, 150), extra(3, 120, "unranked")] }));
    await publish(2, scanWith(2, { current: 6000, reworks: [[900, 1000]], extras: [extra(1, 250)] }), "unverified");
    await publish(3, scanWith(3, { current: 7000, potential: 7010, reworks: [[900, 899.8]], extras: [extra(4, 400, "unranked")] }));
    await publish(4, scanWith(4, { current: 8000, reworks: [[900, 100]], coverage: { ...FULL, kind: "partial" } }));
    await fillTops(env, nowS());
    await fillTops(env, nowS());
  }

  it("ranks by the pp reworks took, and by the pp they gave when asked", async () => {
    await filled();
    expect(await places("?top=reworks")).toEqual([
      [1, "Player1", -604],
      [2, "Player3", expect.closeTo(-0.2, 6)],
      [3, "Player2", 100],
    ]);
    expect(await places("?top=reworks&order=gained")).toEqual([
      [1, "Player2", 100],
      [2, "Player3", expect.closeTo(-0.2, 6)],
      [3, "Player1", -604],
    ]);
    const { total, rows } = await top("?top=reworks&limit=1&offset=1");
    expect(total).toBe(3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ place: 2, user_id: 3, rough: true, current_pp: 7000, global_rank: 500 });
  });

  it("ranks by what Loved and Unranked plays would add, zeros last by their own pp", async () => {
    await filled();
    expect((await places("?top=loved")).map(([place, name]) => [place, name])).toEqual([
      [1, "Player2"],
      [2, "Player1"],
      [3, "Player3"],
    ]);
    expect((await places("?top=unranked")).map(([place, name]) => [place, name])).toEqual([
      [1, "Player3"],
      [2, "Player1"],
      [3, "Player2"],
    ]);
    const tiny = await top("?top=loved&limit=100");
    expect(tiny.rows.at(-1)).toMatchObject({ username: "Player3", value: 0 });
  });

  it("keeps the list by lost pp as it was, also for a page that names no top", async () => {
    await filled();
    const expected = [
      [1, "Player1", 40],
      [2, "Player3", 10],
      [3, "Player4", 0],
      [4, "Player2", 0],
    ];
    for (const query of ["", "?top=lost", "?top=nonsense", "?top=constructor", "?top=lost&order=gained"]) {
      const { rows } = await top(query);
      expect(rows.map((row) => [row.place, row.username, row.total_pp_gain]), query).toEqual(expected);
      expect(rows[0].value, query).toBe(query === "" ? undefined : 40);
    }
  });

  it("finds players by id in the top that is asked for", async () => {
    await filled();
    expect(await places("?top=reworks&ids=2,4")).toEqual([[3, "Player2", 100]]);
    expect((await places("?top=lost&notable=1&limit=5")).length).toBe(0);
  });

  it("tells a player's places, and none for a number that shows as zero", async () => {
    await filled();
    const of = async (id: number) => (await (await SELF.fetch(`https://api.test/api/submissions/${id}`)).json<{ hall_places: unknown; hall_rank: number }>());
    expect((await of(1)).hall_places).toEqual({ reworks: 1, loved: 2, unranked: 2, lost: 1 });
    expect((await of(1)).hall_rank).toBe(1);
    expect((await of(2)).hall_places).toEqual({ reworks: null, loved: 1, unranked: null, lost: null });
    expect((await of(3)).hall_places).toEqual({ reworks: null, loved: null, unranked: 1, lost: 2 });
    expect((await of(4)).hall_places).toEqual({ reworks: null, loved: null, unranked: null, lost: null });
    expect((await of(4)).hall_rank).toBe(3);
  });

  it("orders equal numbers by the player's pp", async () => {
    await publish(1, scanWith(1, { current: 5000, reworks: [[900, 800]] }));
    await publish(2, scanWith(2, { current: 6000, reworks: [[900, 800]] }));
    expect((await places("?top=reworks")).map(([, name]) => name)).toEqual(["Player2", "Player1"]);
    expect((await places("?top=reworks&order=gained")).map(([, name]) => name)).toEqual(["Player2", "Player1"]);
  });
});

describe("the plays of a top", () => {
  async function plays(query: string): Promise<{ total: number; rows: Record<string, unknown>[] }> {
    const response = await SELF.fetch(`https://api.test/api/plays${query}`);
    expect(response.status).toBe(200);
    return response.json();
  }

  it("lists the best Loved or Unranked plays of verified players, five of each player at most", async () => {
    for (let id = 1; id <= 8; id++) {
      await knownMap(id, { mapper: id === 8 ? 1 : 777 });
    }
    await knownMap(20, { status: "graveyard" });
    await publish(1, scanWith(1, { extras: [...Array.from({ length: 8 }, (_, index) => extra(index + 1, 300 + index)), extra(20, 250, "unranked")] }));
    await publish(2, scanWith(2, { extras: [extra(1, 305.5)] }));
    await publish(3, scanWith(3, { extras: [extra(2, 390)] }), "unverified");
    await fillTops(env, nowS());
    await fillTops(env, nowS());
    const loved = await plays("?top=loved");
    expect(loved.rows.map((row) => [row.username, row.pp])).toEqual([
      ["Player1", 306],
      ["Player2", 305.5],
      ["Player1", 305],
      ["Player1", 304],
      ["Player1", 303],
      ["Player1", 302],
    ]);
    expect(loved.total).toBe(6);
    expect(loved.rows[0]).toMatchObject({ user_id: 1, title: "Title 7", beatmap_id: 7, status: "loved", mods: ["HD", "DT"], replay: null, place: null });
    expect((await plays("?top=unranked")).rows.map((row) => row.pp)).toEqual([250]);
    expect((await plays("?top=loved&limit=2&offset=1")).rows.map((row) => row.pp)).toEqual([305.5, 305]);
  });

  it("forgets them when the scan is unpublished or deleted, and when a newer one counts", async () => {
    await knownMap(1);
    await knownMap(2);
    const first = await publish(1, scanWith(1, { extras: [extra(1, 300)] }));
    await fillTops(env, nowS());
    expect((await plays("?top=loved")).total).toBe(1);
    await publish(1, scanWith(1, { extras: [extra(2, 280)], made: 1_790_000_100 }));
    await fillTops(env, nowS());
    expect((await plays("?top=loved")).rows.map((row) => row.pp)).toEqual([280]);
    const headers = await bearer(1);
    await SELF.fetch(`https://api.test/api/v1/submissions/${first}`, { method: "DELETE", headers });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM top_plays WHERE submission_id = ?").bind(first).first()).toEqual({ n: 0 });
    const { id: second } = (await env.DB.prepare("SELECT id FROM submissions WHERE osu_id = 1").first<{ id: string }>())!;
    await SELF.fetch(`https://api.test/api/v1/submissions/${second}/unpublish`, { method: "POST", headers });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM top_plays").first()).toEqual({ n: 0 });
    expect((await plays("?top=loved")).total).toBe(0);
  });

  it("keeps listing lost plays when no other top is named", async () => {
    await publish(1, { ...scanWith(1, { extras: [extra(1, 300)] }), lost: [{ ...lostRow(5), status: "loved", pp: 222, kept_pp: 150 }] });
    await fillPlays(env, nowS());
    for (const query of ["", "?top=lost"]) {
      expect((await plays(query)).rows.map((row) => row.pp), query).toEqual([222]);
    }
    expect((await plays("?top=reworks")).rows).toEqual([]);
  });

  it("fills them again when the numbers are counted again", async () => {
    await knownMap(1);
    await knownMap(2);
    await publish(1, scanWith(1, { extras: [extra(1, 300), extra(2, 280)] }));
    await fillTops(env, nowS());
    expect((await plays("?top=loved")).rows.map((row) => row.pp)).toEqual([300, 280]);
    await knownMap(1, { status: "graveyard" });
    await env.DB.prepare("UPDATE submissions SET tops_at = NULL").run();
    await fillTops(env, nowS());
    expect((await plays("?top=loved")).rows.map((row) => row.pp)).toEqual([280]);
  });
});

