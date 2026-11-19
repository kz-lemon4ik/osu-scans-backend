import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import { checkProgress, trackProgress } from "../src/fixes";
import { bearer, fakeOsu, lostRow, publish, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);
const MADE = 1_790_000_000;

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

  it("does not let a scan that fails to save block the scans after it", async () => {
    const broken = await publish(7, scanWith(7, [1, 2]));
    await publish(8, scanWith(8, [3]));
    await env.DB.prepare("CREATE TRIGGER refuse_seven BEFORE INSERT ON fix_list WHEN NEW.osu_id = 7 BEGIN SELECT RAISE(ABORT, 'refused'); END").run();
    await trackProgress(env, nowS());
    expect(await listOf(8)).toHaveLength(1);
    const marked = await env.DB.prepare("SELECT progress_at FROM submissions WHERE id = ?").bind(broken).first<{ progress_at: number | null }>();
    expect(marked?.progress_at).not.toBeNull();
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
});

interface Seed {
  osu_id: number;
  beatmap_id: number;
  in_scan?: number;
  checked_at?: number | null;
}

async function seed(rows: Seed[]): Promise<void> {
  await env.DB.batch(
    rows.map((row) =>
      env.DB.prepare(
        "INSERT INTO fix_list (osu_id, beatmap_id, lost_pp, kept_pp, played_at, mods, play, first_at, seen_at, later, in_scan, state, checked_at) VALUES (?, ?, 201, 150, ?, '[\"HD\",\"DT\"]', '{}', ?, ?, 0, ?, 'pending', ?)",
      ).bind(row.osu_id, row.beatmap_id, row.beatmap_id, MADE, MADE, row.in_scan ?? 1, row.checked_at ?? null),
    ),
  );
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
    ended_at: "2026-11-25T12:00:00Z",
    legacy_score_id: 3_000_000_001,
    legacy_total_score: 950_000,
    legacy_perfect: false,
    is_perfect_combo: false,
    ...overrides,
  };
}

function scoresAt(osuId: number, answer: (map: number) => Response) {
  return fakeOsu((url) => {
    const map = url.pathname.match(new RegExp(`^/api/v2/beatmaps/(\\d+)/scores/users/${osuId}/all$`))?.[1];
    return map === undefined ? undefined : answer(Number(map));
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
    expect(row).toMatchObject({ state: "fixed", fixed_at: 1_795_608_000 });
    expect(JSON.parse(row?.fix ?? "null")).toMatchObject({ pp: 210, lazer: true, fc: false, ss: false });
    const medals = (await env.DB.prepare("SELECT medal, at FROM medals WHERE osu_id = 7 ORDER BY medal").all<{ medal: string; at: number }>()).results;
    expect(medals.map((medal) => medal.medal)).toEqual(["all", "biggest", "first", "five", "half", "oldest", "ppHalf", "ppQuarter", "quarter", "threeQuarters"]);
    expect(new Set(medals.map((medal) => medal.at))).toEqual(new Set([1_795_608_000]));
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
