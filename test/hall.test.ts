import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSession, saveAccount } from "../src/auth";
import { keyOf } from "../src/scans";
import { bearer, lostRow, scanOf, timelineOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);

interface Options {
  publish?: boolean;
  status?: string;
}

async function account(osuId: number, username: string, previous: string[] = []): Promise<void> {
  await saveAccount(env.DB, { id: osuId, username, previous_usernames: previous }, nowS());
}

async function scanFor(osuId: number, scan: Record<string, unknown>, options: Options = {}): Promise<string> {
  await env.DB.prepare("UPDATE submissions SET created_at = created_at - 3601 WHERE osu_id = ?").bind(osuId).run();
  await env.DB.prepare("UPDATE submission_log SET at = at - 3601 WHERE osu_id = ?").bind(osuId).run();
  const headers = await bearer(osuId);
  const response = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan }),
  });
  expect(response.status).toBe(201);
  const { id } = await response.json<{ id: string }>();
  if (options.publish !== false) {
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers });
  }
  if (options.status) {
    await env.DB.prepare("UPDATE submissions SET status = ? WHERE id = ?").bind(options.status, id).run();
  }
  return id;
}

function gain(osuId: number, current: number, potential: number, made = 1_790_000_000): Record<string, unknown> {
  return scanOf(osuId, {
    made_at: made,
    potential: { current_pp: current, potential_pp: potential, global_rank: 100 + osuId },
  });
}

async function hall(query = ""): Promise<{ total: number; rows: Record<string, unknown>[] }> {
  const response = await SELF.fetch(`https://api.test/api/submissions/list${query}`);
  expect(response.status).toBe(200);
  return response.json();
}

async function table(query = ""): Promise<Record<string, unknown>[]> {
  return (await hall(query)).rows;
}

describe("hall of fame", () => {
  it("shows the latest public scan of each player by lost pp", async () => {
    await account(1, "Alpha");
    await account(2, "Beta");
    await account(3, "Gamma");
    await account(4, "Delta");
    await account(5, "Echo");
    const alphaOld = await scanFor(1, gain(1, 1000, 1080));
    const alphaNew = await scanFor(1, gain(1, 1000, 1100, 1_790_000_100));
    await scanFor(2, gain(2, 2000, 2050), { status: "verified" });
    await scanFor(3, gain(3, 3000, 3500), { status: "hidden" });
    await scanFor(4, gain(4, 4000, 4500), { publish: false });
    await scanFor(5, gain(5, 5000, 5500), { status: "rejected" });
    expect(await table()).toEqual([
      {
        username: "Alpha",
        user_id: 1,
        place: 1,
        scan_date: new Date(1_790_000_100 * 1000).toISOString(),
        lost_scores_count: 2,
        total_pp_gain: 100,
        current_pp: 1000,
        potential_pp: 1100,
        global_rank: 101,
        verified: false,
      },
      {
        username: "Beta",
        user_id: 2,
        place: 2,
        scan_date: new Date(1_790_000_000 * 1000).toISOString(),
        lost_scores_count: 2,
        total_pp_gain: 50,
        current_pp: 2000,
        potential_pp: 2050,
        global_rank: 102,
        verified: true,
      },
    ]);
    const owner = await bearer(1);
    await SELF.fetch(`https://api.test/api/v1/submissions/${alphaNew}/unpublish`, { method: "POST", headers: owner });
    expect((await table()).map((row) => [row.username, row.total_pp_gain])).toEqual([
      ["Alpha", 80],
      ["Beta", 50],
    ]);
    await SELF.fetch(`https://api.test/api/v1/submissions/${alphaOld}`, { method: "DELETE", headers: owner });
    expect((await table()).map((row) => row.username)).toEqual(["Beta"]);
  });

  it("lists everyone who shows +0.0 pp by their own pp, one place each", async () => {
    await account(1, "Alpha");
    await account(2, "Beta");
    await account(3, "Gamma");
    await account(4, "Delta");
    await account(5, "Echo");
    await scanFor(4, gain(4, 1500, 1500));
    await scanFor(2, gain(2, 2000, 2000));
    await scanFor(1, gain(1, 1000, 1100));
    await scanFor(3, gain(3, 3000, 3000.04));
    await scanFor(5, gain(5, 4000, 4006.2));
    expect((await table()).map((row) => [row.username, row.place])).toEqual([
      ["Alpha", 1],
      ["Echo", 2],
      ["Gamma", 3],
      ["Beta", 4],
      ["Delta", 5],
    ]);
    const page = await (await SELF.fetch("https://api.test/api/submissions/4")).json<{ hall_rank: number }>();
    expect(page.hall_rank).toBe(5);
  });

  it("pages the lost plays of a player in the site's shape", async () => {
    await account(7, "Synthetic");
    await scanFor(7, scanOf(7, { lost: [lostRow(1), lostRow(2), lostRow(3)], lost_total: 3, lost_ranked: 3 }));
    const response = await SELF.fetch("https://api.test/api/submissions/synthetic?offset=1&limit=1");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      metadata: { analysis_timestamp: new Date(1_790_000_000 * 1000).toISOString(), user_identifier: "Synthetic", user_id: 7 },
      summary_stats: {
        lost_scores_found: 3,
        lost_scores_total: 3,
        current_pp: 1000,
        potential_pp: 1054.5,
        delta_pp: 54.5,
        current_global_rank: 12345,
        current_accuracy: 98.1,
        potential_accuracy: 98,
        lost_in_top: 2,
        average_gap: 52,
        biggest_gap: 53,
        oldest_played: new Date(1_700_000_001 * 1000).toISOString(),
        lost_by_status: { ranked: 3, loved: 0, unranked: 0 },
      },
      lost_scores: [
        {
          replay: null,
          pp: 202,
          kept_pp: 150,
          counted_pp: null,
          score: 900_000,
          kept_score: 950_000,
          beatmap_id: 2,
          beatmapset_id: 20,
          artist: "Artist",
          title: "Title 2",
          creator: "Mapper",
          version: "Insane",
          mods: ["HD", "DT"],
          accuracy: 98.5,
          count100: 10,
          count50: 1,
          countMiss: 2,
          rank: "A",
          status: "ranked",
          score_time: new Date(1_700_000_002 * 1000).toISOString(),
        },
      ],
      total_count: 3,
      verified: false,
      hall_rank: 1,
      hall_places: { lost: 1, reworks: null, loved: null, unranked: null },
      potential_rank: null,
      include_all: false,
    });
    const all = await (await SELF.fetch("https://api.test/api/submissions/Synthetic?limit=500")).json<{ lost_scores: unknown[] }>();
    expect(all.lost_scores).toHaveLength(3);
    const missing = await SELF.fetch("https://api.test/api/submissions/Nobody");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  it("sums up every lost play of the scan, whatever page is asked", async () => {
    await account(7, "Synthetic");
    await scanFor(7, scanOf(7, { lost: [lostRow(1), { ...lostRow(2), pp: 300 }, { ...lostRow(3), unix_time: 1_600_000_000 }], lost_total: 3, lost_ranked: 3 }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/7?offset=2&limit=1")).json<{ summary_stats: Record<string, unknown> }>();
    expect(body.summary_stats).toMatchObject({ average_gap: (51 + 150 + 53) / 3, biggest_gap: 150, oldest_played: new Date(1_600_000_000 * 1000).toISOString() });
    const badge = await (await SELF.fetch("https://api.test/api/submissions/7?limit=0")).json<{ summary_stats: Record<string, unknown> }>();
    expect(badge.summary_stats).toMatchObject({ average_gap: null, biggest_gap: null, oldest_played: null });
  });

  it("sums up the gaps against what osu! counts now when the scan says it", async () => {
    await account(8, "Counted");
    await scanFor(8, scanOf(8, { lost: [{ ...lostRow(1), counted_pp: 181 }, { ...lostRow(2), pp: 300 }], lost_total: 2, lost_ranked: 2 }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ summary_stats: Record<string, unknown> }>();
    expect(body.summary_stats).toMatchObject({ average_gap: (20 + 150) / 2, biggest_gap: 150 });
    const rows = (await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ lost_scores: Record<string, unknown>[] }>()).lost_scores;
    expect(rows.map((row) => [row.pp, row.kept_pp, row.counted_pp])).toEqual([
      [201, 150, 181],
      [300, 150, null],
    ]);
  });

  it("leaves plays osu! now counts in full out of the gap figures", async () => {
    await account(8, "Recovered");
    await scanFor(8, scanOf(8, { lost: [{ ...lostRow(1), counted_pp: 250 }, { ...lostRow(2), pp: 300 }], lost_total: 2, lost_ranked: 2 }));
    const partly = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ summary_stats: Record<string, unknown> }>();
    expect(partly.summary_stats).toMatchObject({ average_gap: 150, biggest_gap: 150 });
    await scanFor(8, scanOf(8, { made_at: 1_790_000_001, lost: [{ ...lostRow(1), counted_pp: 260 }, { ...lostRow(2), counted_pp: 310 }], lost_total: 2, lost_ranked: 2 }));
    const recovered = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ summary_stats: Record<string, unknown> }>();
    expect(recovered.summary_stats).toMatchObject({ average_gap: null, biggest_gap: null });
  });

  it("measures the gaps of a profile against its online top when it lists the map", async () => {
    await account(8, "Counted");
    const potential = { current_pp: 1000, potential_pp: 1050, global_rank: 500, lost_in_top: 0, rows: [], online: [{ place: 1, pp: 190, weight: 1, weighted: 190, beatmap_id: 1 }] };
    await scanFor(8, scanOf(8, { lost: [{ ...lostRow(1), kept_pp: 0, counted_pp: 0 }, { ...lostRow(2), pp: 300 }], lost_total: 2, lost_ranked: 2, potential }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ summary_stats: Record<string, unknown>; lost_scores: Record<string, unknown>[] }>();
    expect(body.summary_stats).toMatchObject({ average_gap: (11 + 150) / 2, biggest_gap: 150 });
    expect(body.lost_scores.map((row) => row.counted_pp)).toEqual([190, null]);
  });

  it("tells what the Loved plays would add to the pp, as the Unranked PP top starts", async () => {
    await account(8, "Lover");
    const extra = { ...lostRow(5), place: 1, weight: 0, weighted: 0, pp: 230, lost: false, kept_pp: null, status: "loved", extra: "loved", beatmap_id: 5 };
    const potential = {
      current_pp: 1000,
      potential_pp: 1050,
      global_rank: 500,
      lost_in_top: 0,
      rows: [],
      online: [{ place: 1, pp: 190, weight: 1, weighted: 190, beatmap_id: 1 }],
      extras: [extra, { ...extra, place: 2, pp: 900, status: "graveyard", extra: "practice", beatmap_id: 6 }, { ...extra, place: 3, pp: 100, beatmap_id: 1 }],
    };
    await scanFor(8, scanOf(8, { potential }));
    const gain = async (query: string) =>
      (await (await SELF.fetch(`https://api.test/api/submissions/8${query}`)).json<{ summary_stats: { unranked_gain: number | null } }>()).summary_stats.unranked_gain;
    expect(await gain("")).toBeCloseTo(810 + 230 + 190 * 0.95 - 1000, 6);
    expect(await gain("?limit=1")).toBeCloseTo(220.5, 6);
    await scanFor(8, scanOf(8, { made_at: 1_790_000_001, potential: { ...potential, extras: [] } }));
    expect(await gain("")).toBeNull();
  });

  it("counts and lists the play osu! kept in place of a lost Unranked PP play, and only one that fits it", async () => {
    await account(8, "Keeper");
    const extra = { ...lostRow(5), place: 1, weight: 0, weighted: 0, pp: 230, lost: false, kept_pp: null, status: "loved", extra: "loved", beatmap_id: 5 };
    const kept = { ...extra, pp: 150, title: "Kept 5" };
    const pink = { ...extra, lost: true, kept_pp: 150, kept: { ...kept, secret: "x" } };
    const potential = { current_pp: 1000, potential_pp: 1000, global_rank: 500, lost_in_top: 0, rows: [], online: [{ place: 1, pp: 190, weight: 1, weighted: 190, beatmap_id: 1 }], extras: [pink] };
    type Page = { extras: Record<string, unknown>[]; extras_count: number; summary_stats: { unranked_gain: number | null } };
    const page = async () => (await SELF.fetch("https://api.test/api/submissions/8?with=potential,extras")).json<Page>();
    await scanFor(8, scanOf(8, { potential }));
    const body = await page();
    expect(body.summary_stats.unranked_gain).toBeCloseTo(150 * 0.95, 6);
    expect(body.extras[0]).toMatchObject({ pp: 230, lost: true, kept: { pp: 150, title: "Kept 5", lost: false, extra: "loved" } });
    expect(body.extras[0].kept).not.toHaveProperty("secret");
    const odd = [{ ...pink, kept: { ...kept, extra: "unranked" } }, { ...pink, kept: { ...kept, lost: true } }, { ...pink, kept: { ...kept, pp: -1 } }, { ...pink, kept: "kept" }, { ...extra, kept }, { ...pink, kept: { ...kept, beatmap_id: 6 } }];
    for (const [index, row] of odd.entries()) {
      await scanFor(8, scanOf(8, { made_at: 1_790_000_001 + index, potential: { ...potential, extras: [row] } }));
      expect((await page()).extras_count ?? 0, JSON.stringify(row.kept)).toBe(0);
    }
    await scanFor(8, scanOf(8, { made_at: 1_790_000_100, potential: { ...potential, extras: [{ ...pink, kept: undefined }] } }));
    const bare = await page();
    expect(bare.extras[0]).toMatchObject({ pp: 230, lost: true, kept: null });
    expect(bare.summary_stats.unranked_gain).toBe(0);
  });

  it("shows the milestones, reworks and every play osu! does not count of a published scan and nothing it does not know", async () => {
    await account(8, "Historian");
    const extra = { ...lostRow(5), place: 1, weight: 0, weighted: 0, pp: 230, lost: false, kept_pp: null, status: "loved", extra: "loved", secret: "x" };
    const timeline = { ...timelineOf(), secret: "x" };
    (timeline.points[0] as Record<string, unknown>).secret = "x";
    const potential = { ...scanOf(8).potential, extras: [extra, { ...extra, place: 2, pp: 120, status: "graveyard", extra: "practice" }] };
    await scanFor(8, scanOf(8, { timeline, potential }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(body.history).toEqual(timelineOf());
    expect(body.extras_count).toBe(2);
    expect(body).not.toHaveProperty("extras");
    const listed = await (await SELF.fetch("https://api.test/api/submissions/8?with=potential,extras")).json<{ extras: Record<string, unknown>[] } & Record<string, unknown>>();
    expect(listed.extras).toHaveLength(2);
    expect(listed.extras[0]).toMatchObject({ place: 1, pp: 230, extra: "loved", title: "Title 5", status: "loved" });
    expect(listed.extras[1]).toMatchObject({ place: 2, pp: 120, extra: "practice" });
    expect(listed.extras[0]).not.toHaveProperty("secret");
    expect(listed).not.toHaveProperty("history");
    expect(listed).toHaveProperty("potential_top");
    for (const query of ["?limit=0", "?offset=1", "?with=potential"]) {
      const other = await (await SELF.fetch(`https://api.test/api/submissions/8${query}`)).json<Record<string, unknown>>();
      expect(other, query).not.toHaveProperty("extras");
      if (query !== "?limit=0") {
        expect(other, query).not.toHaveProperty("history");
      }
    }
  });

  it("shows the history of an older program, which sent no milestones won back, as having none", async () => {
    await account(8, "Older");
    const { regains: _regains, stars: _stars, playcounts: _playcounts, ...older } = timelineOf();
    older.points = older.points.map(({ today: _today, ...point }) => point) as typeof older.points;
    await scanFor(8, scanOf(8, { timeline: older }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: Record<string, unknown> | null }>();
    expect(body.history).toEqual({ ...older, regains: [] });
  });

  it("lists the lost plays of the picked statuses and counts all of them", async () => {
    await account(7, "Statuses");
    const row = (id: number, status: string | null) => ({ ...lostRow(id), status });
    const lost = [row(1, "ranked"), row(2, "approved"), row(3, "loved"), row(4, "graveyard"), row(5, "qualified"), row(6, "unknown"), row(7, "pending")];
    await scanFor(7, scanOf(7, { lost, lost_total: 7, lost_ranked: 2 }));
    type Answer = { lost_scores: { beatmap_id: number }[]; total_count: number; summary_stats: { lost_by_status: unknown; lost_scores_total: number } };
    const ask = async (query: string) => (await SELF.fetch(`https://api.test/api/submissions/7?${query}`)).json<Answer>();
    const ids = (answer: Answer) => answer.lost_scores.map((play) => play.beatmap_id);
    const all = ids(await ask(""));
    expect(all).toHaveLength(7);
    const picked: [string, number[]][] = [
      ["status=ranked", [all[0], all[1]]],
      ["status=loved", [all[2]]],
      ["status=unranked", all.slice(3)],
      ["status=loved,ranked", all.slice(0, 3)],
      ["status=ranked,loved,unranked", all],
      ["status=", []],
      ["status=nonsense", []],
    ];
    for (const [query, expected] of picked) {
      const answer = await ask(query);
      expect(ids(answer), query).toEqual(expected);
      expect(answer.total_count, query).toBe(expected.length);
      expect(answer.summary_stats.lost_by_status, query).toEqual({ ranked: 2, loved: 1, unranked: 4 });
      expect(answer.summary_stats.lost_scores_total, query).toBe(7);
    }
    expect(ids(await ask("status=unranked&offset=2&limit=1"))).toEqual([all[5]]);
    expect(ids(await ask(""))).toEqual(all);
  });

  it("keeps what the score sheet of a milestone shows and nothing it does not know", async () => {
    await account(8, "Detailed");
    const known = timelineOf();
    const details = { artist: "supercell", creator: "Mapper", accuracy: 98.65, hits: { n300: 500, n100: 5, n50: 0, misses: 1 }, max_combo: 700, score: 4_100_000_000, grade: "S", score_page: "osu/4973600436", loved: true, unranked: true };
    const without = { ...known.firsts_now[0], milestone: 500, details: { ...details, score_page: "osu/5" } };
    const nested = { ...without, details: { ...without.details, without: known.firsts_now[0] } };
    const first = { ...known.firsts_now[0], details: { ...details, without: nested, secret: "x" } };
    const loved = { pass: [first], full_combo: [], perfect: [] };
    const stars = { then: loved, now: loved, then_loved: loved, now_loved: loved, then_unranked: loved, now_unranked: loved, then_strict: loved, now_strict: loved, then_loved_strict: loved, now_loved_strict: loved, then_unranked_strict: loved, now_unranked_strict: loved, then_other: loved, then_other_strict: loved };
    await scanFor(8, scanOf(8, { timeline: { ...known, firsts_then: [first], stars } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { firsts_then: unknown[]; stars: Record<string, unknown> } }>();
    const shown = { ...known.firsts_now[0], details: { ...details, without } };
    expect(body.history.firsts_then).toEqual([shown]);
    expect(Object.keys(body.history.stars).sort()).toEqual([
      "now", "now_loved", "now_loved_strict", "now_strict", "now_unranked", "now_unranked_strict",
      "then", "then_loved", "then_loved_strict", "then_strict", "then_unranked", "then_unranked_strict",
    ]);
    for (const kind of Object.keys(body.history.stars)) {
      expect(body.history.stars[kind], kind).toEqual({ pass: [shown], full_combo: [], perfect: [] });
    }
  });

  it("shows the first stars of a list that is too long instead of losing the history", async () => {
    await account(8, "Starry");
    const known = timelineOf();
    const rows = Array.from({ length: 262 }, (_, index) => ({ ...known.firsts_now[0], milestone: index + 1 }));
    const side = { pass: rows, full_combo: [], perfect: [] };
    const stars = { then: side, now: side, then_loved: side, now_loved: side, then_unranked: side, now_unranked: side, then_strict: side, now_strict: side, then_loved_strict: side, now_loved_strict: side, then_unranked_strict: side, now_unranked_strict: side };
    await scanFor(8, scanOf(8, { timeline: { ...known, stars } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { stars: Record<string, { pass: { milestone: number }[] }> } }>();
    expect(Object.keys(body.history.stars).length).toBe(12);
    for (const kind of Object.keys(body.history.stars)) {
      const shown = body.history.stars[kind].pass.map((first) => first.milestone);
      expect(shown, kind).toEqual(Array.from({ length: 200 }, (_, index) => index + 1));
    }
  });

  it("reads a list the program left out because it is empty as an empty one", async () => {
    await account(8, "Halves");
    const known = timelineOf();
    const side = { pass: [known.firsts_now[0]], full_combo: [], perfect: [] };
    const empty = { pass: [], full_combo: [], perfect: [] };
    await scanFor(8, scanOf(8, { timeline: { ...known, stars: { then: side, now: side, now_unranked: side, then_loved_strict: side } } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { stars: Record<string, unknown> } }>();
    expect(body.history.stars).toEqual({ then: side, now: side, then_unranked: empty, now_unranked: side, then_loved_strict: side, now_loved_strict: empty });
  });

  it("shows no stars of a scan whose list it cannot read", async () => {
    await account(8, "Unreadable");
    const known = timelineOf();
    const side = { pass: [known.firsts_now[0]], full_combo: [], perfect: [] };
    for (const [index, kind] of ["then_loved", "now_loved", "then_unranked", "now_unranked", "then_strict", "now_strict", "now_loved_strict", "then_unranked_strict"].entries()) {
      const stars = { then: side, now: side, then_loved: side, now_loved: side, then_unranked: side, now_unranked: side, then_strict: side, now_strict: side, then_loved_strict: side, now_loved_strict: side, then_unranked_strict: side, now_unranked_strict: side, [kind]: { pass: "all" } };
      await scanFor(8, scanOf(8, { made_at: 1_790_000_100 + index, timeline: { ...known, stars } }));
      const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { stars?: unknown } | null }>();
      expect(body.history?.stars, kind).toBeUndefined();
    }
  });

  it("keeps the score page of a lazer play, which has no ruleset in it", async () => {
    await account(8, "Lazer");
    const known = timelineOf();
    const details = { artist: "a", creator: "b", accuracy: 98, hits: { n300: 5, n100: 0, n50: 0, misses: 0 }, max_combo: 7, score: 10, grade: "A", score_page: "7769615563" };
    const first = { ...known.firsts_now[0], details };
    await scanFor(8, scanOf(8, { timeline: { ...known, firsts_then: [first] } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { firsts_then: { details?: { score_page?: string } }[] } }>();
    expect(body.history.firsts_then[0].details?.score_page).toBe("7769615563");
  });

  it("keeps the lazer mark of a milestone and the dates lazer began and took over, and drops a mark of the wrong type", async () => {
    await account(8, "Switcher");
    const known = timelineOf();
    const lazer = { ...known.firsts_now[0], lazer: true };
    await scanFor(8, scanOf(8, { timeline: { ...known, firsts_now: [lazer], first_lazer: 1_710_000_000, lazer_since: 1_711_929_600 } }));
    type Shown = { history: { firsts_now: Record<string, unknown>[]; first_lazer?: number; lazer_since?: number } | null };
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Shown>();
    expect(body.history?.firsts_now[0]).toMatchObject({ lazer: true });
    expect([body.history?.first_lazer, body.history?.lazer_since]).toEqual([1_710_000_000, 1_711_929_600]);
    await scanFor(8, scanOf(8, { made_at: 1_790_000_001, timeline: { ...known, firsts_now: [{ ...known.firsts_now[0], lazer: "yes" }] } }));
    const odd = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Shown>();
    expect(odd.history).toBeNull();
    await scanFor(8, scanOf(8, { made_at: 1_790_000_002, timeline: { ...known, firsts_now: [{ ...known.firsts_now[0], lazer: false }] } }));
    const stable = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Shown>();
    expect(stable.history?.firsts_now[0]).not.toHaveProperty("lazer");
    expect(stable.history).not.toHaveProperty("first_lazer");
    expect(stable.history).not.toHaveProperty("lazer_since");
  });

  it("keeps the lazer mark of an Unranked PP play and of the play osu! kept", async () => {
    await account(8, "Lazer rows");
    const extra = { ...lostRow(5), place: 1, weight: 0, weighted: 0, pp: 230, lost: false, kept_pp: null, status: "loved", extra: "loved", beatmap_id: 5, lazer: true };
    const potential = { current_pp: 1000, potential_pp: 1000, global_rank: 500, lost_in_top: 0, rows: [], online: [{ place: 1, pp: 190, weight: 1, weighted: 190, beatmap_id: 1 }], extras: [extra, { ...extra, place: 2, pp: 200, beatmap_id: 6, lazer: undefined }] };
    await scanFor(8, scanOf(8, { potential }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8?with=potential,extras")).json<{ extras: Record<string, unknown>[] }>();
    expect(body.extras[0]).toMatchObject({ lazer: true });
    expect(body.extras[1]).not.toHaveProperty("lazer");
  });

  it("leaves out the details of a milestone it cannot read and keeps the milestone", async () => {
    await account(8, "Broken");
    const known = timelineOf();
    const good = { artist: "a", creator: "b", accuracy: 98, hits: { n300: 5, n100: 0, n50: 0, misses: 0 }, max_combo: 7, score: 10, grade: "A" };
    const broken = [
      { ...good, accuracy: 101 },
      { ...good, hits: { n300: 5 } },
      { ...good, grade: "Z" },
      { ...good, artist: "x".repeat(5000) },
      { ...good, score_page: 5 },
      { ...good, score_page: "osu/0" },
      { ...good, score_page: "osu/1/../../x" },
      { ...good, score_page: "taiko/7" },
      { ...good, loved: "yes" },
      { ...good, unranked: 1 },
      { ...good, without: { milestone: 1 } },
      "details",
    ];
    for (const [index, details] of broken.entries()) {
      const first = { ...known.firsts_now[0], details };
      await scanFor(8, scanOf(8, { made_at: 1_790_000_000 + index, timeline: { ...known, firsts_then: [first] } }));
      const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ history: { firsts_then: unknown[] } }>();
      expect(body.history.firsts_then, JSON.stringify(details).slice(0, 80)).toEqual([known.firsts_now[0]]);
    }
  });

  it("tells how much of a player's history the replays of the scan cover", async () => {
    await account(8, "Historian");
    const partial = { kind: "partial", first: 1_625_000_000, missing: 0.432, late: true };
    await scanFor(8, scanOf(8, { timeline: timelineOf(), coverage: { ...partial, secret: "x" } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(body.coverage).toEqual(partial);
    expect(body.history).toEqual(timelineOf());
    for (const query of ["?offset=1", "?with=potential"]) {
      expect(await (await SELF.fetch(`https://api.test/api/submissions/8${query}`)).json(), query).not.toHaveProperty("coverage");
    }
  });

  it("keeps reconstructed milestones separate even on an empty installation", async () => {
    await account(8, "Newcomer");
    const coverage = { kind: "none", first: null, missing: 1, late: false };
    const restored = { ...timelineOf(), token: "x" };
    await scanFor(8, scanOf(8, { restored_timeline: restored, coverage }));
    const response = await SELF.fetch("https://api.test/api/submissions/8");
    const body = await response.json<Record<string, unknown>>();
    expect(body.history).toBeNull();
    expect(body.restored_history).toEqual(timelineOf());
    expect(body.coverage).toEqual(coverage);
    expect(body.hall_places).not.toHaveProperty("reworks", expect.any(Number));
  });

  it("leaves the history out when the scan has no replays of the player", async () => {
    await account(8, "Newcomer");
    const none = { kind: "none", first: null, missing: 1, late: false };
    await scanFor(8, scanOf(8, { timeline: timelineOf(), coverage: none }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(body.history).toBeNull();
    expect(body.coverage).toEqual(none);
  });

  it("leaves out an older history made of nothing but the plays of a profile", async () => {
    await account(8, "Profile");
    const known = timelineOf();
    const borrowed = known.firsts_now.map((first) => ({ ...first, from_profile: true }));
    await scanFor(8, scanOf(8, { timeline: { ...known, firsts_then: borrowed, firsts_now: borrowed } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(body.history).toBeNull();
    expect(body.coverage).toEqual({ kind: "none", first: null, missing: 1, late: false });
    await scanFor(8, scanOf(8, { made_at: 1_790_000_100, timeline: { ...known, firsts_then: [...borrowed, known.firsts_now[0]], firsts_now: borrowed } }));
    const mixed = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(mixed.history).not.toBeNull();
    expect(mixed.coverage).toBeNull();
  });

  it("drops what it cannot read about the replays and keeps the scan", async () => {
    await account(8, "Broken");
    const good = { kind: "full", first: 1_400_000_000, missing: 0, late: false };
    const broken = [{ ...good, kind: "some" }, { ...good, first: "soon" }, { ...good, missing: 2 }, { ...good, late: 1 }, "full", []];
    for (const [index, coverage] of broken.entries()) {
      await scanFor(8, scanOf(8, { made_at: 1_790_000_000 + index, timeline: timelineOf(), coverage }));
      const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
      expect(body.coverage, JSON.stringify(coverage)).toBeNull();
      expect(body.history, JSON.stringify(coverage)).toEqual(timelineOf());
    }
  });

  it("keeps a scan whose history or uncounted plays are broken and leaves them out", async () => {
    await account(9, "Broken");
    const good = { ...lostRow(5), place: 1, weight: 0, weighted: 0, pp: 230, lost: false, kept_pp: null, status: "loved", extra: "loved" };
    const broken = [
      timelineOf({ points: [{ time: "soon", kept: 1, all: 1 }] }),
      timelineOf({ points: [{ time: 1_400_000_000, kept: 1, all: 1, today: "x" }] }),
      timelineOf({ playcounts: [{ time: 1_400_000_000, count: -1 }] }),
      timelineOf({ playcounts: [{ time: 1_100_000_000, count: 5 }] }),
      timelineOf({ playcounts: Array.from({ length: 700 }, (_, index) => ({ time: 1_400_000_000 + index, count: 1 })) }),
      timelineOf({ formulas: [null] }),
      timelineOf({ regains: [{ milestone: 300 }] }),
      timelineOf({ firsts_now: [{ ...timelineOf().firsts_now[0], mods: "<script>" }] }),
      timelineOf({ stars: { then: { pass: "x", full_combo: [], perfect: [] }, now: { pass: [], full_combo: [], perfect: [] } } }),
      timelineOf({ firsts_then: Array.from({ length: 500 }, () => timelineOf().firsts_now[0]) }),
      timelineOf({ reworks: [{ system: 7, time: 1_549_324_800, before: 1, after: 2 }] }),
      timelineOf({ reworks: [{ system: 1, time: 1_549_324_800, before: 1, after: 2, moved: [{ title: "Song", version: "Insane", creator: "x".repeat(5000), before: 1, after: 2 }] }] }),
      "history",
    ];
    const extras = [[{ ...good, extra: "everything" }], [good, { ...good, place: 2, pp: "a lot" }], [{ ...good, extra: null }], "plays"];
    for (const [index, timeline] of broken.entries()) {
      const potential = { ...scanOf(9).potential, extras: extras[index % extras.length] };
      await scanFor(9, scanOf(9, { made_at: 1_790_000_000 + index, timeline, potential }));
      const body = await (await SELF.fetch("https://api.test/api/submissions/9")).json<{ history: unknown; extras_count: number; lost_scores: unknown[] }>();
      expect(body.history, JSON.stringify(timeline).slice(0, 80)).toBeNull();
      expect(body.extras_count).toBe(0);
      expect(body.lost_scores).toHaveLength(2);
      const listed = await (await SELF.fetch("https://api.test/api/submissions/9?with=extras")).json<{ extras: unknown[] }>();
      expect(listed.extras).toEqual([]);
    }
  });

  it("lists the online top beside the potential top for counting any mix of plays", async () => {
    await account(8, "Mixer");
    const online = [
      { ...lostRow(1), place: 1, pp: 190, weight: 1, weighted: 190, secret: "x" },
      { place: 2, pp: 150, weight: 0.95, weighted: 142.5, beatmap_id: 2 },
    ];
    await scanFor(8, scanOf(8, { potential: { ...scanOf(8).potential, online } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8?with=potential")).json<{ online_top: Record<string, unknown>[] }>();
    expect(body.online_top).toHaveLength(2);
    expect(body.online_top[0]).toMatchObject({ place: 1, pp: 190, weight: 1, weighted: 190, title: "Title 1", status: "ranked" });
    expect(body.online_top[0]).not.toHaveProperty("secret");
    expect(body.online_top[1]).toMatchObject({ place: 2, pp: 150, beatmap_id: 2, title: null, status: "ranked" });
    const plain = await (await SELF.fetch("https://api.test/api/submissions/8")).json<Record<string, unknown>>();
    expect(plain).not.toHaveProperty("online_top");
  });

  it("opens a profile by id first, even when another player is named that number", async () => {
    await account(7, "Synthetic");
    await account(8, "7");
    await scanFor(7, scanOf(7));
    await scanFor(8, scanOf(8));
    const body = await (await SELF.fetch("https://api.test/api/submissions/7?limit=0")).json<{ metadata: { user_id: number } }>();
    expect(body.metadata.user_id).toBe(7);
    expect((await (await SELF.fetch("https://api.test/api/submissions/synthetic?limit=0")).json<{ metadata: { user_id: number } }>()).metadata.user_id).toBe(7);
  });

  it("gives a Potential Top row the replay shared with its lost play", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(
      7,
      scanOf(7, {
        lost: [lostRow(1), lostRow(2)],
        lost_total: 2,
        lost_ranked: 2,
        potential: {
          current_pp: 1000,
          potential_pp: 1054.5,
          global_rank: 107,
          lost_in_top: 2,
          rows: [
            { ...lostRow(2), place: 1, weight: 1, weighted: 202, lost: true },
            { ...lostRow(1), place: 2, weight: 0.95, weighted: 190.95, lost: true },
            { ...lostRow(9), pp: 190, place: 3, weight: 0.9025, weighted: 171.475, lost: false },
          ],
          online: [],
        },
      }),
    );
    await env.DB.prepare("INSERT INTO submission_replays (submission_id, row, sha256) VALUES (?, 1, ?)").bind(id, "b".repeat(64)).run();
    const answer = await (await SELF.fetch("https://api.test/api/submissions/7?offset=0&limit=1&with=potential")).json<{ potential_top: { beatmap_id: number; replay: string | null }[] }>();
    expect(answer.potential_top.map((row) => [row.beatmap_id, row.replay])).toEqual([
      [2, "b".repeat(64)],
      [1, null],
      [9, null],
    ]);
  });

  it("says whether the scan included loved and unranked maps", async () => {
    await account(7, "Synthetic");
    await account(8, "Other");
    await scanFor(7, { ...scanOf(7), include_all: true });
    await scanFor(8, scanOf(8));
    const includes = async (osuId: number) => (await (await SELF.fetch(`https://api.test/api/submissions/${osuId}?limit=0`)).json<{ include_all: boolean | null }>()).include_all;
    expect([await includes(7), await includes(8)]).toEqual([true, false]);
  });

  it("answers the badge from the numbers kept with the scan, without its file", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7, { lost: [lostRow(1), lostRow(2), lostRow(3)], lost_total: 3, lost_ranked: 3 }));
    await env.SUBMISSIONS.delete(keyOf(id));
    const badge = await SELF.fetch("https://api.test/api/submissions/7?limit=0");
    expect(badge.status).toBe(200);
    expect(await badge.json()).toMatchObject({
      summary_stats: { current_pp: 1000, potential_pp: 1054.5, current_accuracy: 98.1, potential_accuracy: 98, lost_in_top: 2 },
      lost_scores: [],
      total_count: 3,
      hall_rank: 1,
    });
  });

  it("fills the numbers of a scan saved before they were kept, once", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    await env.DB.prepare("UPDATE submissions SET current_accuracy = NULL, potential_accuracy = NULL, lost_in_top = NULL, include_all = NULL WHERE id = ?").bind(id).run();
    expect((await SELF.fetch("https://api.test/api/submissions/7?limit=0")).status).toBe(200);
    expect(await env.DB.prepare("SELECT current_accuracy, potential_accuracy, lost_in_top, include_all FROM submissions WHERE id = ?").bind(id).first()).toEqual({
      current_accuracy: 98.1,
      potential_accuracy: 98,
      lost_in_top: 2,
      include_all: 0,
    });
    await env.SUBMISSIONS.delete(keyOf(id));
    expect((await SELF.fetch("https://api.test/api/submissions/7?limit=0&offset=1")).status).toBe(200);
  });

  it("keeps the player page a minute at the edge and drops it at once when the scan is unpublished", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    const first = await SELF.fetch("https://api.test/api/submissions/7?offset=0&limit=2");
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    expect((await first.json<{ potential_rank: number | null }>()).potential_rank).toBeNull();
    await env.DB.prepare("UPDATE submissions SET potential_rank = 5 WHERE id = ?").bind(id).run();
    const second = await SELF.fetch("https://api.test/api/submissions/7?limit=2&offset=0&noise=1");
    expect(second.headers.get("cache-control")).toBe("private, no-cache");
    expect((await second.json<{ potential_rank: number | null }>()).potential_rank).toBeNull();
    await env.DB.prepare("UPDATE submissions SET visibility = 'private' WHERE id = ?").bind(id).run();
    expect((await SELF.fetch("https://api.test/api/submissions/7?offset=0&limit=2")).status).toBe(404);
  });

  it("carries the potential rank osu!daily gave for the shown scan", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    await env.DB.prepare("UPDATE submissions SET potential_rank = 17120 WHERE id = ?").bind(id).run();
    const body = await (await SELF.fetch("https://api.test/api/submissions/Synthetic")).json<{ potential_rank: number | null }>();
    expect(body.potential_rank).toBe(17120);
  });

  it("measures a lost play the same way in the Lost tab and in the Potential Top", async () => {
    await account(7, "Synthetic");
    const lost = { ...lostRow(1), counted_pp: 181 };
    const top = { ...lostRow(1), place: 1, weight: 1, weighted: 201, lost: true, kept_pp: 150 };
    await scanFor(7, scanOf(7, { lost: [lost], lost_total: 1, lost_ranked: 1, potential: { ...scanOf(7).potential, rows: [top] } }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/7?with=potential")).json<{ lost_scores: Record<string, unknown>[]; potential_top: Record<string, unknown>[] }>();
    expect(body.lost_scores[0].counted_pp).toBe(181);
    expect(body.potential_top[0].counted_pp).toBe(181);
  });

  it("never says osu! counts less on a map than the play it kept", async () => {
    await account(8, "Drift");
    const potential = { ...scanOf(8).potential, online: [{ place: 1, pp: 240, weight: 1, weighted: 240, beatmap_id: 1 }] };
    await scanFor(8, scanOf(8, { lost: [{ ...lostRow(1), pp: 300, kept_pp: 250, counted_pp: 250 }], lost_total: 1, lost_ranked: 1, potential }));
    const body = await (await SELF.fetch("https://api.test/api/submissions/8")).json<{ lost_scores: Record<string, unknown>[]; summary_stats: Record<string, unknown> }>();
    expect(body.lost_scores[0].counted_pp).toBe(250);
    expect(body.summary_stats).toMatchObject({ biggest_gap: 50 });
  });

  it("adds the Potential Top only when asked, capped and with grades and mods it can show", async () => {
    await account(7, "Synthetic");
    const good = { ...lostRow(1), place: 1, weight: 1, weighted: 201, lost: true, kept_pp: 150 };
    const id = await scanFor(7, scanOf(7, { potential: { ...scanOf(7).potential, rows: [good] } }));
    const plain = await (await SELF.fetch("https://api.test/api/submissions/7")).json<Record<string, unknown>>();
    expect(plain.potential_top).toBeUndefined();
    const shown = await (await SELF.fetch("https://api.test/api/submissions/7?with=potential")).json<{ potential_top: Record<string, unknown>[] }>();
    expect(shown.potential_top).toEqual([
      expect.objectContaining({ place: 1, pp: 201, weight: 1, weighted: 201, lost: true, kept_pp: 150, rank: "A", mods: ["HD", "DT"], title: "Title 1" }),
    ]);
    const odd = { ...scanOf(7), potential: { ...scanOf(7).potential, rows: [{ ...good, grade: "<b>", mods: "x<y" }, ...Array.from({ length: 250 }, () => good)] } };
    await env.SUBMISSIONS.put(`submissions/${id}.json.gz`, await gzip(JSON.stringify(odd)));
    const capped = await (await SELF.fetch("https://api.test/api/submissions/7?with=potential&limit=49")).json<{ potential_top: Record<string, unknown>[] }>();
    expect(capped.potential_top).toHaveLength(200);
    expect(capped.potential_top[0]).toMatchObject({ rank: null, mods: [] });
  });

  it("finds a renamed player by an old name and by id", async () => {
    await account(9, "NewName", ["OldName"]);
    await scanFor(9, scanOf(9));
    for (const identifier of ["NewName", "oldname", "9"]) {
      const response = await SELF.fetch(`https://api.test/api/submissions/${identifier}`);
      expect(response.status, identifier).toBe(200);
      const body = await response.json<{ metadata: { user_identifier: string } }>();
      expect(body.metadata.user_identifier).toBe("NewName");
    }
  });

  it("lists the own scans for the site's cookie", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7), { publish: false });
    const cookie = `__Host-lost_scores_session=${await createSession(env.DB, 7, "web", nowS())}`;
    const response = await SELF.fetch("https://api.test/api/user/submissions", { headers: { cookie } });
    expect(response.status).toBe(200);
    expect((await response.json<{ id: string; visibility: string }[]>()).map((item) => [item.id, item.visibility])).toEqual([[id, "private"]]);
    expect((await SELF.fetch("https://api.test/api/user/submissions")).status).toBe(401);
  });

  it("opens one submission for anybody when public and for its owner when private", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7), { publish: false });
    const cookie = `__Host-lost_scores_session=${await createSession(env.DB, 7, "web", nowS())}`;
    const stranger = `__Host-lost_scores_session=${await createSession(env.DB, 8, "web", nowS())}`;
    const open = (headers: Record<string, string> = {}) => SELF.fetch(`https://api.test/api/submission/${id}`, { headers });
    expect((await open()).status).toBe(404);
    expect((await open({ cookie: stranger })).status).toBe(404);
    const own = await open({ cookie });
    expect(own.status).toBe(200);
    expect((await own.json<{ total_count: number }>()).total_count).toBe(2);
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers: await bearer(7) });
    expect((await open()).status).toBe(200);
    await env.DB.prepare("UPDATE submissions SET status = 'hidden' WHERE id = ?").bind(id).run();
    expect((await open()).status).toBe(404);
    expect((await open({ cookie })).status).toBe(200);
  });
});

async function gzip(text: string): Promise<ArrayBuffer> {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
}

describe("odd stored data", () => {
  it("never fails the table or the player page", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    await env.DB.prepare("UPDATE submissions SET made_at = 9000000000000 WHERE id = ?").bind(id).run();
    const odd = { ...scanOf(7), lost: [null, "row", { ...lostRow(1), unix_time: 1e14 }, lostRow(2)] };
    await env.SUBMISSIONS.put(`submissions/${id}.json.gz`, await gzip(JSON.stringify(odd)));
    expect((await table())[0]).toMatchObject({ user_id: 7, scan_date: null });
    const response = await SELF.fetch("https://api.test/api/submissions/Synthetic");
    expect(response.status).toBe(200);
    const page = await response.json<{
      metadata: { analysis_timestamp: unknown };
      lost_scores: { score_time: unknown }[];
      total_count: number;
    }>();
    expect(page.metadata.analysis_timestamp).toBeNull();
    expect(page.lost_scores.map((score) => score.score_time)).toEqual([null, new Date(1_700_000_002 * 1000).toISOString()]);
    expect(page.total_count).toBe(2);
  });

  it("a player page shows every lost play with its map status", async () => {
    await account(7, "Synthetic");
    await scanFor(
      7,
      scanOf(7, {
        lost: [
          lostRow(1),
          { ...lostRow(2), status: "loved" },
          { ...lostRow(3), status: "approved" },
          { ...lostRow(4), status: "graveyard" },
        ],
        lost_total: 4,
        lost_ranked: 2,
      }),
    );
    const response = await SELF.fetch("https://api.test/api/submissions/Synthetic");
    const page = await response.json<{
      summary_stats: { lost_scores_found: number; lost_scores_total: number };
      lost_scores: { beatmap_id: number; status: string }[];
      total_count: number;
    }>();
    expect(page.lost_scores.map((score) => [score.beatmap_id, score.status])).toEqual([
      [1, "ranked"],
      [2, "loved"],
      [3, "approved"],
      [4, "graveyard"],
    ]);
    expect(page.total_count).toBe(4);
    expect(page.summary_stats).toMatchObject({ lost_scores_found: 2, lost_scores_total: 4 });
  });
});

describe("the owner's actions on the site", () => {
  const site = { origin: "https://site.test" };

  async function webCookie(osuId: number): Promise<string> {
    return `__Host-lost_scores_session=${await createSession(env.DB, osuId, "web", nowS())}`;
  }

  function act(id: string, method: "POST" | "DELETE", headers: Record<string, string>): Promise<Response> {
    const path = method === "POST" ? `${id}/unpublish` : id;
    return SELF.fetch(`https://api.test/api/user/submissions/${path}`, { method, headers });
  }

  it("takes a published scan out of the Hall and keeps it in the owner's list", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    expect((await SELF.fetch(`https://api.test/api/submission/${id}`)).status).toBe(200);
    const cookie = await webCookie(7);
    const response = await act(id, "POST", { cookie, ...site });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, visibility: "private" });
    expect((await SELF.fetch(`https://api.test/api/submission/${id}`)).status).toBe(404);
    const own = await SELF.fetch("https://api.test/api/user/submissions", { headers: { cookie } });
    expect((await own.json<{ id: string; visibility: string }[]>()).map((item) => [item.id, item.visibility])).toEqual([[id, "private"]]);
  });

  it("deletes the owner's scan", async () => {
    await account(7, "Synthetic");
    const id = await scanFor(7, scanOf(7));
    const cookie = await webCookie(7);
    expect((await act(id, "DELETE", { cookie, ...site })).status).toBe(204);
    expect((await SELF.fetch(`https://api.test/api/submission/${id}`, { headers: { cookie } })).status).toBe(404);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE id = ?").bind(id).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it("refuses without the site's origin, for a stranger, for an app token and without a login", async () => {
    await account(7, "Synthetic");
    await account(8, "Stranger");
    const id = await scanFor(7, scanOf(7));
    const cookie = await webCookie(7);
    expect((await act(id, "DELETE", { cookie })).status).toBe(403);
    expect((await act(id, "DELETE", { cookie, origin: "https://evil.test" })).status).toBe(403);
    expect((await act(id, "DELETE", { cookie: await webCookie(8), ...site })).status).toBe(404);
    expect((await act(id, "DELETE", { ...(await bearer(7)), ...site })).status).toBe(403);
    expect((await act(id, "POST", { ...site })).status).toBe(401);
    expect((await SELF.fetch(`https://api.test/api/submission/${id}`)).status).toBe(200);
  });
});
