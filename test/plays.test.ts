import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fillPlays, playsOf } from "../src/plays";
import type { SavedScan } from "../src/submissions";
import { bearer, lostRow, publish, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);

function lost(id: number, pp: number, kept: number | null) {
  return { ...lostRow(id), pp, kept_pp: kept };
}

function top(row: ReturnType<typeof lost>, place: number, isLost = true) {
  const weight = 0.95 ** (place - 1);
  return { ...row, place, weight, weighted: row.pp * weight, lost: isLost };
}

function scanWith(osuId: number, rows: ReturnType<typeof lost>[], made = 1_790_000_000) {
  return scanOf(osuId, {
    made_at: made,
    lost: rows,
    lost_total: rows.length,
    lost_ranked: rows.length,
    potential: {
      current_pp: 1000,
      potential_pp: 1100,
      global_rank: 500,
      lost_in_top: rows.length,
      rows: rows.map((row, index) => top(row, index + 1)),
      online: [],
    },
  });
}

async function list(query = ""): Promise<{ total: number; rows: Record<string, unknown>[] }> {
  const response = await SELF.fetch(`https://api.test/api/plays${query}`);
  expect(response.status).toBe(200);
  return response.json();
}

describe("lost plays across players", () => {
  it("pairs Potential Top rows with their lost plays and skips the ones without a kept play", () => {
    const scan = scanWith(1, [lost(1, 300, 250), lost(2, 280, 279), lost(3, 260, null), lost(4, 240, 300)]) as unknown as SavedScan;
    const plays = playsOf(scan);
    expect(plays.map((play) => [play.row, play.place, play.gap])).toEqual([
      [0, 1, 50],
      [1, 2, 1],
    ]);
    expect(plays[0].play).toMatchObject({ pp: 300, kept_pp: 250, score: 900_000, kept_score: 950_000, title: "Title 1" });
    expect(plays[0].play).not.toHaveProperty("beatmap_md5");
  });

  it("measures each loss against what osu! counts on the map now when the program sends it", () => {
    const later = { ...lost(1, 356, 240), counted_pp: 320 };
    const recovered = { ...lost(2, 300, 250), counted_pp: 300 };
    const older = lost(3, 280, 230);
    const scan = scanWith(1, [later, recovered, older]) as unknown as SavedScan;
    const plays = playsOf(scan);
    expect(plays.map((play) => [play.row, play.gap])).toEqual([
      [0, 36],
      [2, 50],
    ]);
    expect(plays[0].play).toMatchObject({ pp: 356, kept_pp: 240, counted_pp: 320 });
  });

  it("never measures a loss against less than the scan's own online top counts on the map", () => {
    const lowered = { ...lost(1, 356, 0), counted_pp: 0 };
    const honest = { ...lost(2, 300, 250), counted_pp: 250 };
    const scan = scanWith(1, [lowered, honest]);
    (scan.potential as { online: unknown[] }).online = [
      { place: 1, pp: 320, weight: 1, weighted: 320, beatmap_id: 1 },
      { place: 2, pp: 250, weight: 0.95, weighted: 237.5, beatmap_id: 2 },
    ];
    expect(playsOf(scan as unknown as SavedScan).map((play) => [play.row, play.gap])).toEqual([
      [0, 36],
      [1, 50],
    ]);
  });

  it("adds lost plays on loved maps from outside the Potential Top and leaves unranked ones out", async () => {
    const rows = [lost(1, 300, 250), { ...lost(2, 280, 200), status: "loved" }, { ...lost(3, 270, 100), status: "graveyard" }, { ...lost(4, 260, 270), status: "loved" }];
    const scan = scanOf(6, {
      made_at: 1_790_000_000,
      lost: rows,
      lost_total: rows.length,
      lost_ranked: 1,
      potential: { current_pp: 1000, potential_pp: 1050, global_rank: 500, lost_in_top: 1, rows: [top(rows[0], 1)], online: [] },
    });
    expect(playsOf(scan as unknown as SavedScan).map((play) => [play.row, play.place, play.gap, play.play.status])).toEqual([
      [0, 1, 50, "ranked"],
      [1, 0, 80, "loved"],
    ]);
    await publish(6, scan);
    await fillPlays(env, nowS());
    expect((await list()).rows.map((row) => [row.pp, row.status, row.place])).toEqual([
      [280, "loved", null],
      [300, "ranked", 1],
    ]);
  });

  it("lists verified shown scans by the pp lost on one map, five plays per player at most", async () => {
    await publish(1, scanWith(1, [1, 2, 3, 4, 5, 6, 7].map((id) => lost(id, 400 - id, 300))));
    await publish(2, scanWith(2, [lost(11, 500, 350), lost(12, 300, 290)]));
    await publish(3, scanWith(3, [lost(21, 900, 100)]), "unverified");
    await fillPlays(env, nowS());
    const page = await list();
    expect(page.total).toBe(7);
    expect(page.rows.map((row) => [row.username, row.pp, row.kept_pp])).toEqual([
      ["Player2", 500, 350],
      ["Player1", 399, 300],
      ["Player1", 398, 300],
      ["Player1", 397, 300],
      ["Player1", 396, 300],
      ["Player1", 395, 300],
      ["Player2", 300, 290],
    ]);
    expect(page.rows[0]).toMatchObject({ user_id: 2, place: 1, score: 900_000, kept_score: 950_000, replay: null, mods: ["HD", "DT"] });
    expect((await list("?offset=6&limit=1")).rows.map((row) => row.pp)).toEqual([300]);
  });

  it("filters plays with a shared replay and forgets plays when a scan is unpublished or deleted", async () => {
    const id = await publish(4, scanWith(4, [lost(31, 300, 200), lost(32, 290, 200)]));
    await fillPlays(env, nowS());
    await env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 1, ?)").bind(id, "a".repeat(64)).run();
    expect((await list("?replay=1")).rows.map((row) => [row.pp, row.replay])).toEqual([[290, "a".repeat(64)]]);
    const headers = await bearer(4);
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/unpublish`, { method: "POST", headers });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM lost_plays").first<{ n: number }>())?.n).toBe(0);
    expect((await list()).total).toBe(0);
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers });
    await fillPlays(env, nowS());
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM lost_plays").first<{ n: number }>())?.n).toBe(2);
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM lost_plays").first<{ n: number }>())?.n).toBe(0);
  });

  it("hides a player's plays while the newest published scan waits for its check", async () => {
    await publish(5, scanWith(5, [lost(41, 300, 200)]));
    await fillPlays(env, nowS());
    expect((await list()).total).toBe(1);
    await publish(5, scanWith(5, [lost(42, 310, 200)], 1_790_000_100), "unverified");
    await fillPlays(env, nowS());
    expect((await list()).total).toBe(0);
  });
});

describe("hall of copium pages", () => {
  it("pages every player with places, finds players by id and lists the verified global top 50", async () => {
    for (const [osuId, gain, rank] of [
      [1, 100, 5000],
      [2, 300, 40],
      [3, 200, 900],
      [4, 50, 1],
    ]) {
      await publish(osuId, scanOf(osuId, { potential: { current_pp: 1000, potential_pp: 1000 + gain, global_rank: rank } }), osuId === 4 ? "unverified" : "verified");
    }
    const hall = async (query: string) => (await (await SELF.fetch(`https://api.test/api/submissions/list${query}`)).json()) as { total: number; rows: Record<string, unknown>[] };
    const second = await hall("?offset=1&limit=2");
    expect(second.total).toBe(4);
    expect(second.rows.map((row) => [row.user_id, row.place])).toEqual([
      [3, 2],
      [1, 3],
    ]);
    expect((await hall("?ids=4,2,999")).rows.map((row) => [row.user_id, row.place])).toEqual([
      [2, 1],
      [4, 4],
    ]);
    expect((await hall("?notable=1")).rows.map((row) => [row.user_id, row.global_rank])).toEqual([[2, 40]]);
    const page = await (await SELF.fetch("https://api.test/api/submissions/3")).json<{ hall_rank: number }>();
    expect(page.hall_rank).toBe(2);
  });

  it("sorts a player's lost plays by the pp lost on each map when asked", async () => {
    await publish(6, scanWith(6, [lost(51, 400, 390), lost(52, 380, 300), lost(53, 370, null)]));
    const page = await (await SELF.fetch("https://api.test/api/submissions/6?sort=gap")).json<{ lost_scores: { pp: number }[] }>();
    expect(page.lost_scores.map((score) => score.pp)).toEqual([380, 400, 370]);
  });
});

describe("the plays migration", () => {
  it("measures the plays of every public scan again against what osu! counts on the map now", async () => {
    const rows = [{ ...lost(51, 300, 250), counted_pp: 290 }];
    const id = await publish(7, scanOf(7, { lost: rows, lost_total: 1, lost_ranked: 1, potential: { current_pp: 1000, potential_pp: 1050, global_rank: 500, lost_in_top: 1, rows: [top(rows[0], 1)], online: [] } }));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO lost_plays (submission_id, row, osu_id, place, gap, play) VALUES (?, 0, 7, 1, 50, ?)").bind(id, JSON.stringify(rows[0])),
      env.DB.prepare("UPDATE submissions SET plays_at = ? WHERE id = ?").bind(nowS(), id),
    ]);
    const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0028"));
    expect(migration).toBeDefined();
    for (const query of migration?.queries ?? []) {
      await env.DB.prepare(query).run();
    }
    await fillPlays(env, nowS());
    const gap = await env.DB.prepare("SELECT gap FROM lost_plays WHERE submission_id = ?").bind(id).first<{ gap: number }>();
    expect(gap?.gap).toBe(10);
  });


  it("makes every public scan fill its plays again, so loved plays join the list", async () => {
    const rows = [lost(51, 300, 250), { ...lost(52, 280, 200), status: "loved" }];
    const id = await publish(7, scanOf(7, { lost: rows, lost_total: 2, lost_ranked: 1, potential: { current_pp: 1000, potential_pp: 1050, global_rank: 500, lost_in_top: 1, rows: [top(rows[0], 1)], online: [] } }));
    await env.DB.batch([
      env.DB.prepare("INSERT INTO lost_plays (submission_id, row, osu_id, place, gap, play) VALUES (?, 0, 7, 1, 50, ?)").bind(id, JSON.stringify(rows[0])),
      env.DB.prepare("UPDATE submissions SET plays_at = ? WHERE id = ?").bind(nowS(), id),
    ]);
    const migration = env.TEST_MIGRATIONS.find((entry) => entry.name.startsWith("0026"));
    expect(migration).toBeDefined();
    for (const query of migration?.queries ?? []) {
      await env.DB.prepare(query).run();
    }
    await fillPlays(env, nowS());
    expect((await list()).rows.map((row) => [row.pp, row.status])).toEqual([
      [280, "loved"],
      [300, "ranked"],
    ]);
  });
});
