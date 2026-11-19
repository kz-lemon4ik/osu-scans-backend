import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import { trackProgress } from "../src/fixes";
import { bearer, lostRow, publish, scanOf } from "./helpers";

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
