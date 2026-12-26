import { SELF, env, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { gateOf, type OsuGate } from "../src/gate";
import { afterEach, describe, expect, it } from "vitest";
import { bearer, fakeOsu } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu.restore());

async function restore(path: string, owner = 1, method = "POST") {
  return SELF.fetch(`https://api.test/api/v1/restore/${path}`, { method, headers: owner ? await bearer(owner) : {} });
}

describe("restore", () => {
  it("confirms successful searches once, without counting idle clients or estimates", async () => {
    osu = fakeOsu(() => Response.json([]));
    const gate = () => gateOf(env);
    await restore("1/estimate");
    expect((await restore("1/finish", 0)).status).toBe(401);
    expect((await restore("2/finish")).status).not.toBe(200);
    expect((await restore("1/finish")).status).toBe(200);
    expect((await gate().restoreStats()).today.finished).toBe(0);
    await restore("1/maps/100");
    expect(await gate().restoreStats()).toMatchObject({
      active: 1, searches: [{ phase: "maps", maps: 100 }], today: { lists: 1, finished: 0, submitted: 0 },
    });
    await restore("1/finish");
    await restore("1/finish");
    await gate().restoreEvent(1, "submitted");
    await gate().restoreEvent(1, "submitted");
    expect(await gate().restoreStats()).toMatchObject({ active: 0, today: { lists: 1, finished: 1, submitted: 1 } });
    expect(osu.apiCalls()).toHaveLength(1);
    await abortAllDurableObjects();
    expect(await gate().restoreStats()).toMatchObject({ active: 0, today: { lists: 1, finished: 1, submitted: 1 } });
  });

  it("only lets the signed-in player request their own history", async () => {
    osu = fakeOsu(() => undefined);
    expect((await restore("1/maps/0", 0)).status).toBe(401);
    expect((await restore("2/scores/45")).status).toBe(403);
    expect((await restore("1/maps/0", 1, "GET")).status).toBe(405);
    for (const path of ["1/maps/1", "1/maps/0?user=9", "1/scores/0", "1/scores/9999999999", "1/scores/5/all"]) {
      expect((await restore(path)).status).toBe(400);
    }
    expect(osu.apiCalls()).toHaveLength(0);
  });

  it("pages the index and keeps negative score lookups separate by owner", async () => {
    osu = fakeOsu((url) => url.pathname.endsWith("most_played") ? Response.json([]) : new Response("{}", { status: 404 }));
    expect((await restore("1/maps/100")).status).toBe(200);
    const scores = await restore("1/scores/43");
    expect(scores.headers.get("cache-control")).toBe("private, no-store");
    expect(await scores.json()).toEqual({ scores: [] });
    await restore("1/scores/43");
    await restore("2/scores/43", 2);
    expect(osu.apiCalls().map(({ url }) => url.pathname + url.search)).toEqual([
      "/api/v2/users/1/beatmapsets/most_played?limit=100&offset=100",
      "/api/v2/beatmaps/43/scores/users/1/all?ruleset=osu",
      "/api/v2/beatmaps/43/scores/users/2/all?ruleset=osu",
    ]);
    expect(osu.apiCalls()[1].version).toBe("20240529");
  });

  it("propagates the upstream pause without starting another request", async () => {
    osu = fakeOsu(() => new Response("", { status: 429, headers: { "retry-after": "120" } }));
    const result = await restore("1/scores/23");
    expect(result.status).toBe(429);
    expect(result.headers.get("retry-after")).toBe("120");
    expect((await restore("1/scores/24")).status).toBe(429);
    expect(osu.apiCalls()).toHaveLength(1);
  });

  it("gives a private estimate without spending a slot or joining the queue", async () => {
    osu = fakeOsu(() => Response.json({ scores: [] }));
    const first = await restore("1/estimate");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ players: 1, per_minute: 55, remaining_today: 0xffff_ffff });
    expect((await restore("1/estimate", 0)).status).toBe(401);
    expect((await restore("2/estimate")).status).not.toBe(200);
    expect(osu.apiCalls()).toHaveLength(0);
    await restore("1/scores/45");
    expect(await (await restore("2/estimate", 2)).json()).toMatchObject({ players: 2, remaining_today: 0xffff_ffff });
    expect(await (await restore("1/estimate")).json()).toMatchObject({ players: 1, remaining_today: 0xffff_ffff });
    expect(osu.apiCalls()).toHaveLength(1);
  });

  it("rotates by authenticated account, leaving cache hits outside the round", async () => {
    osu = fakeOsu(() => Response.json({ scores: [] }));
    for (const owner of [1, 2, 1]) {
      const id = osu.apiCalls().length + 1;
      expect((await restore(`${owner}/scores/${id}`, owner)).status).toBe(200);
    }
    expect((await restore("1/scores/1")).status).toBe(200);
    expect((await restore("1/scores/4")).status).toBe(429);
    expect((await restore("2/scores/4", 2)).status).toBe(200);
    expect((await restore("1/scores/4")).status).toBe(200);
    expect(osu.apiCalls()).toHaveLength(5);
  });

  it("keeps Restore outside the daily account budget and still serves cached answers", async () => {
    osu = fakeOsu(() => Response.json({ scores: [] }));
    const count = Number(env.ACCOUNT_CEILING) + 2;
    for (let id = 1; id <= count; id++) {
      expect((await restore(`1/scores/${id}`)).status).toBe(200);
    }
    expect((await restore("1/scores/1")).status).toBe(200);
    const profile = async () => SELF.fetch("https://api.test/api/v1/osu/users/1/osu?key=id", { headers: await bearer(1) });
    for (let i = 0; i < Number(env.ACCOUNT_CEILING); i++) expect((await profile()).status).toBe(200);
    expect((await profile()).status).toBe(503);
    expect((await restore("1/maps/0")).status).toBe(200);
    expect(osu.apiCalls()).toHaveLength(count + 2);
  });

  it("keeps both Restore phases running after ordinary daily limits and counts token renewal in the minute", async () => {
    osu = fakeOsu((url) => Response.json(url.pathname.endsWith("most_played") ? [] : { scores: [] }));
    const date = new Date().toISOString().slice(0, 10);
    const count = Number(env.DAILY_CEILING);
    await runInDurableObject(gateOf(env), async (_: OsuGate, state) => {
      await state.storage.put("day", { date, count });
      state.storage.sql.exec("INSERT INTO usage (source, count) VALUES (?, ?)", "acct:1", Number(env.ACCOUNT_CEILING));
    });
    await abortAllDurableObjects();
    expect((await restore("1/maps/0")).status).toBe(200);
    expect((await restore("1/scores/77")).status).toBe(200);
    await abortAllDurableObjects();
    expect(await gateOf(env).restoreStats()).toMatchObject({ calls: 3, per_minute: 55 });
    await runInDurableObject(gateOf(env), async (_: OsuGate, state) => {
      expect(await state.storage.get("day")).toMatchObject({ date, count, restore: 3 });
    });
    expect((await SELF.fetch("https://api.test/api/v1/osu/users/2/osu?key=id", { headers: await bearer(2) })).status).toBe(503);
    expect(osu.tokenCalls()).toHaveLength(1);
    expect(osu.apiCalls()).toHaveLength(2);
  });
});
