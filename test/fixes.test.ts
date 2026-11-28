import { SELF, applyD1Migrations, createExecutionContext, createScheduledController, env, reset, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import type { Env } from "../src/env";
import { checkProgress, trackProgress } from "../src/fixes";
import { gateOf } from "../src/gate";
import worker from "../src/index";
import { bearer, fakeOsu, lostRow, publish, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);
const MADE = Math.floor(Date.now() / 1000) - 7200;
const SCORED = MADE + 3600;
const SCORED_AT = new Date(SCORED * 1000).toISOString();

function scanWith(osuId: number, ids: number[], made = MADE, extra: { loved?: number[]; online?: [number, number][] } = {}) {
  const lost = [...ids.map((id) => lostRow(id)), ...(extra.loved ?? []).map((id) => ({ ...lostRow(id), status: "loved" }))];
  return scanOf(osuId, {
    made_at: made,
    lost,
    lost_total: lost.length,
    lost_ranked: ids.length,
    potential: {
      current_pp: 1000,
      potential_pp: 1100,
      global_rank: 500,
      lost_in_top: 0,
      rows: (extra.online ?? []).map(([id, pp], index) => ({ ...lostRow(id), pp, place: index + 1, weight: 1, weighted: pp, lost: false })),
      online: [],
    },
  });
}

async function listOf(osuId: number) {
  return (
    await env.DB.prepare("SELECT beatmap_id, state, later, in_scan, first_at, seen_at FROM fix_list WHERE osu_id = ? ORDER BY beatmap_id").bind(osuId).all()
  ).results;
}

describe("the fix list", () => {
  it("turns the first published scan into the list", async () => {
    const id = await publish(7, scanWith(7, [1, 2, 3], MADE, { loved: [4] }));
    await trackProgress(env, nowS());
    expect(await listOf(7)).toEqual([1, 2, 3].map((beatmap_id) => ({ beatmap_id, state: "open", later: 0, in_scan: 1, first_at: MADE, seen_at: MADE })));
    const marked = await env.DB.prepare("SELECT progress_at FROM submissions WHERE id = ?").bind(id).first<{ progress_at: number | null }>();
    expect(marked?.progress_at).not.toBeNull();
  });

  it("adds lost plays first seen later with a mark and queues the ones that left the scan", async () => {
    await publish(7, scanWith(7, [1, 2, 3]));
    await trackProgress(env, nowS());
    await publish(7, scanWith(7, [2, 3, 5], MADE + 100));
    await trackProgress(env, nowS());
    expect(await listOf(7)).toEqual([
      { beatmap_id: 1, state: "pending", later: 0, in_scan: 0, first_at: MADE, seen_at: MADE },
      { beatmap_id: 2, state: "open", later: 0, in_scan: 1, first_at: MADE, seen_at: MADE + 100 },
      { beatmap_id: 3, state: "open", later: 0, in_scan: 1, first_at: MADE, seen_at: MADE + 100 },
      { beatmap_id: 5, state: "open", later: 1, in_scan: 1, first_at: MADE + 100, seen_at: MADE + 100 },
    ]);
  });

  it("reopens a lost play that comes back after leaving", async () => {
    await publish(7, scanWith(7, [1, 2]));
    await trackProgress(env, nowS());
    await env.DB.prepare("UPDATE fix_list SET state = 'gone', in_scan = 0 WHERE osu_id = 7 AND beatmap_id = 1").run();
    await publish(7, scanWith(7, [1, 2], MADE + 100));
    await trackProgress(env, nowS());
    expect((await listOf(7))[0]).toEqual({ beatmap_id: 1, state: "open", later: 1, in_scan: 1, first_at: MADE, seen_at: MADE + 100 });
  });

  it("queues a check when the Potential Top holds an online play above a lost play", async () => {
    await publish(
      7,
      scanWith(7, [1, 2], MADE, {
        online: [
          [1, 205],
          [2, 150],
        ],
      }),
    );
    await trackProgress(env, nowS());
    expect((await listOf(7)).map((row) => [row.beatmap_id, row.state, row.in_scan])).toEqual([
      [1, "pending", 1],
      [2, "open", 1],
    ]);
  });

  it("does not read private or hidden scans", async () => {
    await publish(7, scanWith(7, [1]), "hidden");
    await saveAccount(env.DB, { id: 8, username: "Player8", previous_usernames: [] }, nowS());
    const sent = await SELF.fetch("https://api.test/api/v1/submissions", {
      method: "POST",
      headers: await bearer(8),
      body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanWith(8, [1]) }),
    });
    expect(sent.status).toBe(201);
    await trackProgress(env, nowS());
    expect(await listOf(7)).toEqual([]);
    expect(await listOf(8)).toEqual([]);
  });

  it("tracks a published scan before its check passes", async () => {
    await publish(7, scanWith(7, [1, 2]), "unverified");
    await trackProgress(env, nowS());
    expect(await listOf(7)).toHaveLength(2);
  });

  it("does not let a scan that fails to save block the scans after it, and gives it up after three tries", async () => {
    const broken = await publish(7, scanWith(7, [1, 2]));
    await publish(8, scanWith(8, [3]));
    await env.DB.prepare("CREATE TRIGGER refuse_seven BEFORE INSERT ON fix_list WHEN NEW.osu_id = 7 BEGIN SELECT RAISE(ABORT, 'refused'); END").run();
    const marked = async () => (await env.DB.prepare("SELECT progress_at FROM submissions WHERE id = ?").bind(broken).first<{ progress_at: number | null }>())?.progress_at;
    await trackProgress(env, nowS());
    expect(await listOf(8)).toHaveLength(1);
    expect(await marked()).toBeNull();
    await trackProgress(env, nowS());
    await trackProgress(env, nowS());
    expect(await marked()).not.toBeNull();
  });

  it("tries a scan again on the next tick when saving its list fails", async () => {
    await publish(7, scanWith(7, [1, 2]));
    await env.DB.prepare("CREATE TRIGGER refuse_seven BEFORE INSERT ON fix_list WHEN NEW.osu_id = 7 BEGIN SELECT RAISE(ABORT, 'refused'); END").run();
    await trackProgress(env, nowS());
    await env.DB.prepare("DROP TRIGGER refuse_seven").run();
    await trackProgress(env, nowS());
    expect(await listOf(7)).toHaveLength(2);
  });

  it("ignores an older scan published after a newer one", async () => {
    await publish(7, scanWith(7, [1, 2], MADE + 100));
    await trackProgress(env, nowS());
    await publish(7, scanWith(7, [3], MADE));
    await trackProgress(env, nowS());
    expect((await listOf(7)).map((row) => [row.beatmap_id, row.state])).toEqual([
      [1, "open"],
      [2, "open"],
    ]);
  });

  it("does not let an older scan nobody tracked rewind the list of a newer listed scan", async () => {
    const older = await publish(7, scanWith(7, [1, 2, 3]), "unverified");
    await env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE id = ?").bind(older).run();
    const newer = await publish(7, scanWith(7, [2, 3, 4, 5], MADE + 100));
    await trackProgress(env, nowS());
    await env.DB.batch([
      env.DB.prepare("UPDATE submissions SET visibility = 'public', published_at = published_at - 60 WHERE id = ?").bind(older),
      env.DB.prepare("UPDATE submissions SET progress_at = NULL WHERE id = ?").bind(newer),
    ]);
    await trackProgress(env, nowS());
    expect(await listOf(7)).toEqual(
      [2, 3, 4, 5].map((beatmap_id) => ({ beatmap_id, state: "open", later: 0, in_scan: 1, first_at: MADE + 100, seen_at: MADE + 100 })),
    );
    const marked = await env.DB.prepare("SELECT progress_at FROM submissions WHERE id = ?").bind(older).first<{ progress_at: number | null }>();
    expect(marked?.progress_at).not.toBeNull();
  });
});

describe("the progress migrations", () => {
  const before = (name: string) => env.TEST_MIGRATIONS.filter((migration) => migration.name < name);
  const scanRow = (id: string, osuId: number, made: number, status: string, progressAt: number | null) =>
    env.DB.prepare(
      "INSERT INTO submissions (id, osu_id, created_at, made_at, visibility, status, published_at, lost_total, lost_ranked, app, formula, data_hash, size, progress_at) VALUES (?, ?, ?, ?, 'public', ?, ?, 0, 0, '0.7.27', '2026.1026.0', ?, 0, ?)",
    ).bind(id, osuId, made, made, status, made, `hash-${id}`, progressAt);
  const progressOf = (id: string) => env.DB.prepare("SELECT progress_at, potential_rank FROM submissions WHERE id = ?").bind(id).first();

  it("leave tracked scans alone until the new worker runs, then re-track each latest listed scan that has no rank", async () => {
    await reset();
    await applyD1Migrations(env.DB, before("0020"));
    await env.DB.batch([scanRow("older", 7, MADE, "unverified", null), scanRow("latest", 7, MADE + 100, "verified", MADE + 200), scanRow("other", 8, MADE, "verified", MADE + 200)]);
    await applyD1Migrations(env.DB, before("0025"));
    expect(await progressOf("latest")).toEqual({ progress_at: MADE + 200, potential_rank: null });
    expect(await progressOf("other")).toEqual({ progress_at: MADE + 200, potential_rank: null });
    await env.DB.batch([
      scanRow("ranked", 9, MADE, "verified", MADE + 300),
      env.DB.prepare("UPDATE submissions SET potential_rank = 4321 WHERE id = 'ranked'"),
      env.DB.prepare(
        "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state, checked_at) VALUES (8, 1, 201, 150, 1, '[]', '{}', ?, ?, 0, 1, 'open', NULL)",
      ).bind(MADE, MADE),
    ]);
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await progressOf("latest")).toEqual({ progress_at: null, potential_rank: null });
    expect(await progressOf("other")).toEqual({ progress_at: null, potential_rank: null });
    expect(await progressOf("older")).toEqual({ progress_at: null, potential_rank: null });
    expect(await progressOf("ranked")).toEqual({ progress_at: MADE + 300, potential_rank: 4321 });
    expect(await env.DB.prepare("SELECT checked_at FROM fix_list WHERE osu_id = 8 AND beatmap_id = 1").first()).toEqual({ checked_at: MADE });
  });
});

interface Seed {
  osu_id: number;
  beatmap_id: number;
  in_scan?: number;
  checked_at?: number | null;
}

function listedScan(osuId: number) {
  return env.DB.prepare(
    "INSERT OR IGNORE INTO submissions (id, osu_id, created_at, made_at, visibility, status, published_at, lost_total, lost_ranked, app, formula, data_hash, size, progress_at) VALUES (?, ?, ?, ?, 'public', 'verified', ?, 0, 0, '0.7.27', '2026.1026.0', ?, 0, ?)",
  ).bind(`listed-${osuId}`, osuId, MADE, MADE, MADE, `hash-${osuId}`, MADE);
}

async function seed(rows: Seed[]): Promise<void> {
  await env.DB.batch([
    ...[...new Set(rows.map((row) => row.osu_id))].map(listedScan),
    ...rows.map((row) =>
      env.DB.prepare(
        "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state, checked_at) VALUES (?, ?, 201, 150, ?, '[\"HD\",\"DT\"]', '{}', ?, ?, 0, ?, 'pending', ?)",
      ).bind(row.osu_id, row.beatmap_id, row.beatmap_id, MADE, MADE, row.in_scan ?? 1, row.checked_at ?? null),
    ),
  ]);
}

function onlineScore(overrides: Record<string, unknown>) {
  return {
    id: 4_000_000_001,
    user_id: 7,
    beatmap_id: 1,
    ruleset_id: 0,
    pp: 210,
    accuracy: 0.985,
    max_combo: 690,
    rank: "S",
    mods: [{ acronym: "HD" }, { acronym: "DT" }],
    statistics: { great: 500, ok: 8, meh: 1, miss: 0 },
    passed: true,
    ended_at: SCORED_AT,
    legacy_score_id: 3_000_000_001,
    legacy_total_score: 950_000,
    legacy_perfect: false,
    is_perfect_combo: false,
    ...overrides,
  };
}

function scoresAt(osuId: number, answer: (map: number) => Response | Promise<Response>) {
  return fakeOsu((url) => {
    const map = url.pathname.match(new RegExp(`^/api/v2/beatmaps/(\\d+)/scores/users/${osuId}/all$`))?.[1];
    return map === undefined ? undefined : answer(Number(map));
  });
}

function answered(url: URL): Response | undefined {
  if (url.pathname.endsWith("/scores/recent")) {
    return Response.json([]);
  }
  return url.pathname.endsWith("/all") ? Response.json({ scores: [] }) : undefined;
}

function recentScore(beatmapId: number) {
  return { id: 4_100_000_000 + beatmapId, user_id: 7, beatmap_id: beatmapId, pp: 120, ended_at: SCORED_AT, beatmap: { id: beatmapId } };
}

function mapCalls(osu: ReturnType<typeof fakeOsu>): string[] {
  return osu
    .apiCalls()
    .map((call) => call.url.pathname)
    .filter((path) => path.endsWith("/all"));
}

function recentCalls(osu: ReturnType<typeof fakeOsu>) {
  return osu.apiCalls().filter((call) => call.url.pathname.endsWith("/scores/recent"));
}

async function forgetAnswers(): Promise<void> {
  await runInDurableObject(gateOf(env), async (_gate, state) => {
    state.storage.sql.exec("DELETE FROM cache");
  });
}

async function stateOf(osuId: number, beatmapId: number) {
  return env.DB.prepare("SELECT state, tries, checked_at, fixed_at, fix FROM fix_list WHERE osu_id = ? AND beatmap_id = ?")
    .bind(osuId, beatmapId)
    .first<{ state: string; tries: number; checked_at: number | null; fixed_at: number | null; fix: string | null }>();
}

describe("checks with osu!", () => {
  it("fixes a lost play with a lazer score set after the first scan and records the medals it earns", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1 }]);
    const osu = scoresAt(7, () => Response.json({ scores: [onlineScore({ legacy_score_id: null, legacy_total_score: 0 })] }));
    try {
      await checkProgress(env, nowS());
      const call = osu.apiCalls()[0];
      expect(call.url.searchParams.get("ruleset")).toBe("osu");
      expect(call.url.searchParams.has("legacy_only")).toBe(false);
      expect(call.version).toBe("20240529");
    } finally {
      osu.restore();
    }
    const row = await stateOf(7, 1);
    expect(row).toMatchObject({ state: "fixed", fixed_at: SCORED });
    expect(JSON.parse(row?.fix ?? "null")).toMatchObject({ pp: 210, lazer: true, fc: false, ss: false });
    const medals = (await env.DB.prepare("SELECT medal, at FROM medals WHERE osu_id = 7 ORDER BY medal").all<{ medal: string; at: number }>()).results;
    expect(medals.map((medal) => medal.medal)).toEqual(["all", "biggest", "first", "five", "half", "oldest", "ppHalf", "ppQuarter", "ppThreeQuarters", "quarter", "threeQuarters"]);
    expect(new Set(medals.map((medal) => medal.at))).toEqual(new Set([SCORED]));
  });

  it("does not count a score set before the first scan and drops a play that left the scan", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 1, in_scan: 0 },
      { osu_id: 7, beatmap_id: 2, in_scan: 1 },
    ]);
    const osu = scoresAt(7, () => Response.json({ scores: [onlineScore({ pp: 250, ended_at: "2026-09-01T00:00:00Z" })] }));
    try {
      await checkProgress(env, nowS());
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "gone", fixed_at: null });
    expect(await stateOf(7, 2)).toMatchObject({ state: "open", fixed_at: null });
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM medals").first<{ count: number }>())?.count).toBe(0);
  });

  it("leaves rows pending when osu! asks to slow down", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1 }]);
    const osu = scoresAt(7, () => new Response("slow down", { status: 429, headers: { "retry-after": "60" } }));
    try {
      await checkProgress(env, nowS());
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "pending", tries: 0, checked_at: null });
  });

  it("sends a row back to open after three unreadable answers", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, in_scan: 1 }]);
    const osu = scoresAt(7, () => new Response("<html>", { status: 200 }));
    const seen: [string | undefined, number | undefined][] = [];
    try {
      for (let tick = 0; tick < 3; tick += 1) {
        await checkProgress(env, nowS());
        const row = await stateOf(7, 1);
        seen.push([row?.state, row?.tries]);
      }
    } finally {
      osu.restore();
    }
    expect(seen).toEqual([
      ["pending", 1],
      ["pending", 2],
      ["open", 0],
    ]);
  });

  it("ends the tick on an osu! error and counts the error against that map only", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, in_scan: 0 }, { osu_id: 8, beatmap_id: 2 }]);
    const osu = fakeOsu((url) => (url.pathname.endsWith("/all") ? new Response("bad gateway", { status: 502 }) : undefined));
    try {
      await checkProgress(env, nowS());
      expect(osu.apiCalls()).toHaveLength(1);
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "pending", tries: 1 });
    expect(await stateOf(8, 2)).toMatchObject({ state: "pending", tries: 0, checked_at: null });
  });

  it("moves a map osu! keeps failing on to the back of the queue so other maps still get checked", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1 }, { osu_id: 8, beatmap_id: 2 }]);
    const osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/beatmaps/1/scores/users/7/all") {
        return new Response("server error", { status: 500 });
      }
      return url.pathname === "/api/v2/beatmaps/2/scores/users/8/all" ? Response.json({ scores: [] }) : undefined;
    });
    try {
      await checkProgress(env, nowS());
      await checkProgress(env, nowS());
    } finally {
      osu.restore();
    }
    expect(await stateOf(8, 2)).toMatchObject({ state: "open" });
    expect(await stateOf(7, 1)).toMatchObject({ state: "pending", tries: 2 });
  });

  it("returns a map to the list after three osu! errors, never out of it", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, in_scan: 0 }]);
    const osu = scoresAt(7, () => new Response("unavailable", { status: 503 }));
    try {
      for (let tick = 0; tick < 3; tick += 1) {
        await checkProgress(env, nowS());
      }
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "open", tries: 0 });
  });

  it("never drops a play that left the scan because osu! kept answering badly", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, in_scan: 0 }]);
    const osu = scoresAt(7, () => new Response("<html>", { status: 200 }));
    try {
      for (let tick = 0; tick < 3; tick += 1) {
        await checkProgress(env, nowS());
      }
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "open", tries: 0 });
  });

  it("takes one queued map per player in turn so one backlog does not hold up others", async () => {
    await seed([...[1, 2, 3, 4, 5, 6].map((beatmap_id) => ({ osu_id: 7, beatmap_id })), { osu_id: 8, beatmap_id: 9 }]);
    const osu = fakeOsu((url) => (url.pathname.endsWith("/all") ? Response.json({ scores: [] }) : undefined));
    try {
      await checkProgress(env, nowS());
      expect(osu.apiCalls().map((call) => call.url.pathname)).toContain("/api/v2/beatmaps/9/scores/users/8/all");
    } finally {
      osu.restore();
    }
  });

  it("rechecks open maps after a week, not a day, after the urgent ones", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 1 },
      { osu_id: 8, beatmap_id: 2, checked_at: nowS() - 8 * 86400 },
      { osu_id: 9, beatmap_id: 3, checked_at: nowS() - 2 * 86400 },
    ]);
    await env.DB.prepare("UPDATE fix_list SET state = 'open' WHERE beatmap_id IN (2, 3)").run();
    const osu = fakeOsu(answered);
    try {
      await checkProgress(env, nowS());
      expect(mapCalls(osu)).toEqual(["/api/v2/beatmaps/1/scores/users/7/all", "/api/v2/beatmaps/2/scores/users/8/all"]);
    } finally {
      osu.restore();
    }
    expect(await stateOf(8, 2)).toMatchObject({ state: "open" });
    expect((await stateOf(8, 2))?.checked_at).toBeGreaterThan(nowS() - 60);
    expect((await stateOf(9, 3))?.checked_at).toBeLessThan(nowS() - 86400);
  });

  it("counts a new open map as checked at its scan, so only recent plays or a week bring a check", async () => {
    await publish(7, scanWith(7, [1, 2]));
    await trackProgress(env, nowS());
    const osu = fakeOsu(answered);
    try {
      await checkProgress(env, nowS());
      expect(mapCalls(osu)).toEqual([]);
      expect(recentCalls(osu)).toHaveLength(1);
    } finally {
      osu.restore();
    }
  });

  it("asks for a listed player's recent plays once a day", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, checked_at: nowS() - 3600 }]);
    await env.DB.prepare("UPDATE fix_list SET state = 'open'").run();
    const osu = fakeOsu(answered);
    try {
      await checkProgress(env, nowS());
      await checkProgress(env, nowS() + 3600);
      expect(recentCalls(osu)).toHaveLength(1);
      expect(Object.fromEntries(recentCalls(osu)[0].url.searchParams)).toEqual({ mode: "osu", limit: "100", include_fails: "0" });
      expect(recentCalls(osu)[0].version).toBe("20240529");
      await forgetAnswers();
      await checkProgress(env, nowS() + 25 * 3600);
      expect(recentCalls(osu)).toHaveLength(2);
    } finally {
      osu.restore();
    }
  });

  it("checks a list map the player played recently and no other", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 2, checked_at: nowS() - 3600 },
      { osu_id: 7, beatmap_id: 3, checked_at: nowS() - 3600 },
    ]);
    await env.DB.prepare("UPDATE fix_list SET state = 'open'").run();
    const osu = fakeOsu((url) =>
      url.pathname === "/api/v2/users/7/scores/recent"
        ? Response.json([recentScore(2), recentScore(99), { ...recentScore(2), id: 5 }])
        : answered(url),
    );
    try {
      await checkProgress(env, nowS());
      expect(mapCalls(osu)).toEqual(["/api/v2/beatmaps/2/scores/users/7/all"]);
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 2)).toMatchObject({ state: "open" });
    expect((await env.DB.prepare("SELECT SUM(due) AS due FROM fix_list WHERE osu_id = 7").first<{ due: number }>())?.due).toBe(0);
  });

  it("keeps checking while the lane has room and stops when it is busy", async () => {
    await seed(Array.from({ length: 50 }, (_, index) => ({ osu_id: 7, beatmap_id: index + 1 })));
    const osu = fakeOsu(answered);
    let asked = 0;
    try {
      await checkProgress(env, nowS());
      asked = mapCalls(osu).length;
    } finally {
      osu.restore();
    }
    expect(asked).toBeGreaterThan(5);
    expect(asked).toBeLessThan(50);
    const rows = (await env.DB.prepare("SELECT state, tries, checked_at, leased_until FROM fix_list WHERE osu_id = 7").all()).results;
    expect(rows.filter((row) => row.checked_at !== null)).toHaveLength(asked);
    expect(rows.filter((row) => row.checked_at === null)).toEqual(Array(50 - asked).fill({ state: "pending", tries: 0, checked_at: null, leased_until: null }));
  });

  it("leases a map before asking osu!, so overlapping ticks ask about it once", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 1 },
      { osu_id: 8, beatmap_id: 2 },
    ]);
    const osu = fakeOsu((url) =>
      url.pathname.endsWith("/all") ? new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ scores: [] })), 20)) : undefined,
    );
    try {
      await Promise.all([checkProgress(env, nowS()), checkProgress(env, nowS())]);
      expect(mapCalls(osu).sort()).toEqual(["/api/v2/beatmaps/1/scores/users/7/all", "/api/v2/beatmaps/2/scores/users/8/all"]);
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "open" });
    expect(await stateOf(8, 2)).toMatchObject({ state: "open" });
  });

  it("runs scan checks before progress in the minute tick", async () => {
    await seed([{ osu_id: 8, beatmap_id: 1 }]);
    await publish(7, scanWith(7, [5]), "unverified");
    const checker = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const body = await new Request(input, init).json<Record<string, unknown>>();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return Response.json(body.facts ? { verdict: "passed", notes: [] } : { need: { user: true, beatmap_ids: [] } });
      },
    } as unknown as Fetcher;
    const osu = fakeOsu((url) => (url.pathname === "/api/v2/users/7/osu" ? Response.json({ id: 7, username: "Player7", statistics: { pp: 1000, global_rank: 500, hit_accuracy: 98 } }) : answered(url)));
    try {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron: "* * * * *" }), { ...env, CHECKER: checker } as Env, ctx);
      await waitOnExecutionContext(ctx);
      const paths = osu.apiCalls().map((call) => call.url.pathname);
      const progress = paths.findIndex((path) => path.endsWith("/all") || path.endsWith("/scores/recent"));
      expect(paths.indexOf("/api/v2/users/7/osu")).toBeGreaterThanOrEqual(0);
      expect(progress).toBeGreaterThan(paths.indexOf("/api/v2/users/7/osu"));
    } finally {
      osu.restore();
    }
  });

  it("does not undo a fix another tick recorded while osu! was answering", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1 }]);
    const osu = scoresAt(7, async () => {
      await env.DB.prepare("UPDATE fix_list SET state = 'fixed', fixed_at = 5 WHERE osu_id = 7 AND beatmap_id = 1").run();
      return Response.json({ scores: [] });
    });
    try {
      await checkProgress(env, nowS());
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "fixed", fixed_at: 5 });
  });

  it("upgrades a fixed map when a later score adds FC and dates the medal by that score", async () => {
    await seed([{ osu_id: 7, beatmap_id: 1, checked_at: nowS() - 3600 }]);
    const stored = { pp: 210, ended_at: SCORED, grade: "S", accuracy: 98.5, mods: ["HD", "DT"], fc: false, ss: false, harder: false, lazer: true, fc_at: null, ss_at: null, harder_at: null };
    await env.DB.prepare("UPDATE fix_list SET state = 'fixed', fixed_at = ?, fix = ? WHERE osu_id = 7").bind(SCORED, JSON.stringify(stored)).run();
    const laterAt = SCORED + 1800;
    const later = onlineScore({ id: 4_000_000_002, pp: 215, ended_at: new Date(laterAt * 1000).toISOString(), is_perfect_combo: true, legacy_score_id: null });
    const osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/7/scores/recent") {
        return Response.json([recentScore(1)]);
      }
      return url.pathname.endsWith("/all") ? Response.json({ scores: [onlineScore({ legacy_score_id: null }), later] }) : undefined;
    });
    try {
      await checkProgress(env, nowS());
      expect(mapCalls(osu)).toEqual(["/api/v2/beatmaps/1/scores/users/7/all"]);
    } finally {
      osu.restore();
    }
    const row = await stateOf(7, 1);
    expect(row).toMatchObject({ state: "fixed", fixed_at: SCORED });
    expect(JSON.parse(row?.fix ?? "null")).toEqual({ ...stored, fc: true, fc_at: laterAt });
    const fc = await env.DB.prepare("SELECT at FROM medals WHERE osu_id = 7 AND medal = 'fc'").first<{ at: number }>();
    expect(fc?.at).toBe(laterAt);
  });

  it("does not ask osu! about players without a listed public scan", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 1 },
      { osu_id: 8, beatmap_id: 2 },
      { osu_id: 9, beatmap_id: 3 },
    ]);
    await env.DB.batch([
      env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE osu_id = 8"),
      env.DB.prepare("UPDATE submissions SET status = 'rejected' WHERE osu_id = 9"),
    ]);
    const osu = fakeOsu((url) => (url.pathname.endsWith("/all") ? Response.json({ scores: [] }) : undefined));
    try {
      await checkProgress(env, nowS());
      expect(osu.apiCalls().map((call) => call.url.pathname)).toEqual(["/api/v2/beatmaps/1/scores/users/7/all"]);
    } finally {
      osu.restore();
    }
    expect(await stateOf(8, 2)).toMatchObject({ state: "pending", checked_at: null });
  });

  it("checks the longest-waiting rows first across players", async () => {
    await seed([
      { osu_id: 7, beatmap_id: 1, checked_at: 500 },
      { osu_id: 8, beatmap_id: 2, checked_at: null },
      { osu_id: 9, beatmap_id: 3, checked_at: 100 },
    ]);
    const osu = fakeOsu((url) => (url.pathname.endsWith("/all") ? Response.json({ scores: [] }) : undefined));
    try {
      await checkProgress(env, nowS());
      expect(osu.apiCalls().map((call) => call.url.pathname)).toEqual([
        "/api/v2/beatmaps/2/scores/users/8/all",
        "/api/v2/beatmaps/3/scores/users/9/all",
        "/api/v2/beatmaps/1/scores/users/7/all",
      ]);
    } finally {
      osu.restore();
    }
  });
});

function fixedRow(beatmapId: number, at: number) {
  return env.DB.prepare(
    "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state, fixed_at, fix) VALUES (7, ?, 201, 150, ?, '[]', ?, ?, ?, 0, 1, 'fixed', ?, ?)",
  ).bind(
    beatmapId,
    beatmapId,
    JSON.stringify({ title: `Title ${beatmapId}`, artist: "Artist", version: "Insane", creator: "Mapper", beatmapset_id: beatmapId * 10, status: "ranked", grade: "A", accuracy: 98.5 }),
    MADE,
    MADE,
    at,
    JSON.stringify({ pp: 210, ended_at: at, grade: "S", accuracy: 99.1, mods: ["HD"], fc: true, ss: false, harder: false, lazer: true }),
  );
}

function plainRow(beatmapId: number, state: string) {
  return env.DB.prepare(
    "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state) VALUES (7, ?, 201, 150, ?, '[]', '{}', ?, ?, 0, 1, ?)",
  ).bind(beatmapId, beatmapId, MADE, MADE, state);
}

async function page(query = "") {
  const response = await SELF.fetch(`https://api.test/api/v1/progress/7${query}`);
  expect(response.status).toBe(200);
  return response.json<{ total: number; fixed: number; later: number; medals: { id: string; at: number | null }[]; fixes: Record<string, unknown>[]; fixes_total: number }>();
}

describe("the progress page", () => {
  it("is public only while the player has a published scan", async () => {
    const id = await publish(7, scanWith(7, [1]));
    await trackProgress(env, nowS());
    expect((await SELF.fetch("https://api.test/api/v1/progress/7")).status).toBe(200);
    await env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE id = ?").bind(id).run();
    expect((await SELF.fetch("https://api.test/api/v1/progress/7")).status).toBe(404);
    await env.DB.prepare("UPDATE submissions SET visibility = 'public', status = 'hidden' WHERE id = ?").bind(id).run();
    expect((await SELF.fetch("https://api.test/api/v1/progress/7")).status).toBe(404);
  });

  it("gives a player without ranked lost plays zeros and fourteen locked medals", async () => {
    await publish(7, scanWith(7, [], MADE, { loved: [1, 2] }));
    await trackProgress(env, nowS());
    const ids = ["first", "quarter", "half", "threeQuarters", "all", "ppQuarter", "ppHalf", "ppThreeQuarters", "biggest", "five", "oldest", "fc", "ss", "harder"];
    expect(await page()).toEqual({ total: 0, fixed: 0, later: 0, medals: ids.map((id) => ({ id, at: null })), fixes: [], fixes_total: 0 });
  });

  it("lists fixes newest first, pages them and leaves gone plays out of the totals", async () => {
    await publish(7, scanWith(7, [9]));
    await env.DB.batch([fixedRow(1, 10), fixedRow(2, 30), fixedRow(3, 20), plainRow(4, "open"), plainRow(5, "gone")]);
    const first = await page("?offset=0&limit=2");
    expect(first).toMatchObject({ total: 4, fixed: 3, fixes_total: 3 });
    expect(first.fixes.map((fix) => fix.beatmap_id)).toEqual([2, 3]);
    expect(first.fixes[0]).toEqual({
      beatmap_id: 2,
      beatmapset_id: 20,
      title: "Title 2",
      artist: "Artist",
      version: "Insane",
      creator: "Mapper",
      status: "ranked",
      lost_pp: 201,
      kept_pp: 150,
      pp: 210,
      grade: "S",
      accuracy: 99.1,
      mods: ["HD"],
      fc: true,
      lazer: true,
      fixed_at: 30,
    });
    expect(first.medals.find((medal) => medal.id === "half")?.at).toBe(20);
    expect((await page("?offset=2&limit=2")).fixes.map((fix) => fix.beatmap_id)).toEqual([1]);
  });

  it("counts the plays found in later scans, leaving gone ones out", async () => {
    await publish(7, scanWith(7, [9]));
    await env.DB.batch([plainRow(1, "open"), plainRow(2, "open"), plainRow(3, "gone")]);
    await env.DB.prepare("UPDATE fix_list SET later = 1 WHERE beatmap_id IN (2, 3)").run();
    expect((await page("?offset=0&limit=3")).later).toBe(1);
  });

  it("keeps one cached copy of a page whatever else the address carries", async () => {
    await publish(7, scanWith(7, [9]));
    await env.DB.batch([plainRow(1, "open")]);
    expect((await (await SELF.fetch("https://api.test/api/v1/progress/7?offset=0&limit=6")).json<{ total: number }>()).total).toBe(1);
    await env.DB.batch([plainRow(2, "open")]);
    expect((await (await SELF.fetch("https://api.test/api/v1/progress/7?limit=6&offset=0&noise=1")).json<{ total: number }>()).total).toBe(1);
  });

  it("treats every offset past the last page as the same page", async () => {
    await publish(7, scanWith(7, [9]));
    await env.DB.batch([plainRow(1, "open")]);
    expect((await (await SELF.fetch("https://api.test/api/v1/progress/7?offset=20000&limit=3")).json<{ total: number }>()).total).toBe(1);
    await env.DB.batch([plainRow(2, "open")]);
    expect((await (await SELF.fetch("https://api.test/api/v1/progress/7?offset=99999999&limit=3")).json<{ total: number }>()).total).toBe(1);
  });

  it("keeps the progress page for a minute at the edge and tells browsers not to keep it", async () => {
    await publish(7, scanWith(7, [9]));
    await env.DB.batch([plainRow(1, "open")]);
    const first = await SELF.fetch("https://api.test/api/v1/progress/7?offset=0&limit=7");
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    expect((await first.json<{ total: number }>()).total).toBe(1);
    await env.DB.batch([plainRow(2, "open")]);
    const second = await SELF.fetch("https://api.test/api/v1/progress/7?offset=0&limit=7");
    expect(second.headers.get("cache-control")).toBe("private, no-cache");
    expect((await second.json<{ total: number }>()).total).toBe(1);
  });

  it("reads new scans and confirms their fixes in the same minute tick", async () => {
    await publish(7, scanWith(7, [1], MADE, { online: [[1, 210]] }));
    const osu = scoresAt(7, () => Response.json({ scores: [onlineScore({ pp: 210 })] }));
    try {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron: "* * * * *" }), env, ctx);
      await waitOnExecutionContext(ctx);
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "fixed", fixed_at: SCORED });
  });
});

describe("the potential rank", () => {
  const keyed = () => ({ ...env, OSUDAILY_KEY: "test-key" }) as Env;

  it("stores the rank osu!daily gives for the potential pp when a scan is tracked", async () => {
    const id = await publish(7, scanWith(7, [1]));
    const asked: URL[] = [];
    const osu = fakeOsu((url) => {
      if (url.hostname !== "osudaily.net") {
        return undefined;
      }
      asked.push(url);
      return Response.json({ rank: 17120, pp: 1100 });
    });
    try {
      await trackProgress(keyed(), nowS());
    } finally {
      osu.restore();
    }
    expect(asked.map((url) => url.searchParams.get("v"))).toEqual(["1100.00"]);
    const row = await env.DB.prepare("SELECT potential_rank FROM submissions WHERE id = ?").bind(id).first<{ potential_rank: number | null }>();
    expect(row?.potential_rank).toBe(17120);
  });

  it("asks osu!daily at most once a second", async () => {
    await publish(7, scanWith(7, [1]));
    await publish(8, scanWith(8, [1]));
    const at: number[] = [];
    const osu = fakeOsu((url) => {
      if (url.hostname !== "osudaily.net") {
        return undefined;
      }
      at.push(Date.now());
      return Response.json({ rank: 5 });
    });
    try {
      await trackProgress(keyed(), nowS());
    } finally {
      osu.restore();
    }
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(1000);
  });
});

describe("timing and medals of scans", () => {
  it("times a scan by the server clock, so a scan dated years back cannot turn old scores into fixes", async () => {
    await publish(7, scanWith(7, [1], 1_212_300_000, { online: [[1, 250]] }));
    await trackProgress(env, nowS());
    const listed = await env.DB.prepare("SELECT first_at FROM fix_list WHERE osu_id = 7").first<{ first_at: number }>();
    expect(listed?.first_at).toBeGreaterThan(nowS() - 2 * 86400);
    const osu = scoresAt(7, () => Response.json({ scores: [onlineScore({ pp: 250, ended_at: "2020-01-01T00:00:00Z" })] }));
    try {
      await checkProgress(env, nowS());
    } finally {
      osu.restore();
    }
    expect(await stateOf(7, 1)).toMatchObject({ state: "open", fixed_at: null });
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM medals").first<{ count: number }>())?.count).toBe(0);
  });

  it("stores a medal that a scan update earns without a check", async () => {
    await env.DB.batch([
      fixedRow(1, 10),
      env.DB.prepare(
        "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state) VALUES (7, 2, 261, 150, 2, '[]', '{}', ?, ?, 0, 1, 'open')",
      ).bind(MADE, MADE),
    ]);
    await publish(7, scanOf(7, { made_at: MADE, lost: [{ ...lostRow(2), pp: 190 }], lost_total: 1, lost_ranked: 1 }));
    await trackProgress(env, nowS());
    const medals = (await env.DB.prepare("SELECT medal, at FROM medals WHERE osu_id = 7").all<{ medal: string; at: number }>()).results;
    expect(medals).toContainEqual({ medal: "biggest", at: 10 });
  });
});
