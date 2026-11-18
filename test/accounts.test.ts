import { SELF, abortAllDurableObjects, env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createSession } from "../src/auth";
import { bearer, fakeOsu, user } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

const nowS = () => Math.floor(Date.now() / 1000);

function maps(headers: Record<string, string>): Promise<Response> {
  return SELF.fetch("https://api.test/api/v1/maps", { method: "POST", headers, body: JSON.stringify({ ids: [1], md5s: [] }) });
}

function player(headers: Record<string, string>): Promise<Response> {
  return SELF.fetch("https://api.test/api/v1/osu/users/7/osu?key=id", { headers });
}

describe("accounts", () => {
  it("serves maps and player data only with a bearer session", async () => {
    osu = fakeOsu(() => Response.json(user));
    const web = await createSession(env.DB, 7, "web", nowS());
    const strangers: Record<string, string>[] = [{}, { authorization: "Bearer unknown" }, { cookie: `__Host-lost_scores_session=${web}` }];
    for (const headers of strangers) {
      for (const response of [await maps(headers), await player(headers)]) {
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: "login_required" });
      }
    }
    expect(osu.calls).toHaveLength(0);
    const status = await (await SELF.fetch("https://api.test/api/v1/status")).json<{ queue: { maps: number } }>();
    expect(status.queue.maps).toBe(0);
  });

  it("asks an expired session to log in again", async () => {
    osu = fakeOsu(() => Response.json(user));
    const headers = await bearer(7);
    expect((await player(headers)).status).toBe(200);
    await env.DB.prepare("UPDATE sessions SET expires_at = ?").bind(nowS() - 1).run();
    const expired = await player(headers);
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ error: "login_required" });
  });

  it("stops one account over its daily count while others go on", async () => {
    osu = fakeOsu(() => Response.json(user));
    const heavy = await bearer(1);
    for (let i = 0; i < Number(env.ACCOUNT_CEILING); i++) {
      expect((await player(heavy)).status).toBe(200);
    }
    const over = await player(heavy);
    expect(over.status).toBe(503);
    expect(await over.json()).toEqual({ error: "busy_today" });
    expect((await maps(heavy)).status).toBe(503);
    expect((await player(await bearer(2))).status).toBe(200);
  });

  it("a scan asking again for maps still in the queue is not charged for them", async () => {
    osu = fakeOsu(() => new Response("down", { status: 500 }));
    const heavy = await bearer(1);
    for (let i = 0; i < Number(env.ACCOUNT_CEILING) + 5; i++) {
      expect((await maps(heavy)).status).toBe(200);
    }
    const more = await SELF.fetch("https://api.test/api/v1/maps", { method: "POST", headers: heavy, body: JSON.stringify({ ids: [2], md5s: [] }) });
    expect(more.status).toBe(200);
  });

  it("an account over its daily count cannot keep its queue alive by asking again", async () => {
    osu = fakeOsu(() => new Response("down", { status: 500 }));
    const heavy = await bearer(1);
    expect((await maps(heavy)).status).toBe(200);
    for (let i = 1; i < Number(env.ACCOUNT_CEILING); i++) {
      await player(heavy);
    }
    const again = await maps(heavy);
    expect(again.status).toBe(503);
    expect(await again.json()).toEqual({ error: "busy_today" });
  });

  it("a scan whose queue is full is not charged for maps that cannot join it yet", async () => {
    osu = fakeOsu(() => new Response("down", { status: 500 }));
    const heavy = await bearer(1);
    const ask = (from: number) =>
      SELF.fetch("https://api.test/api/v1/maps", {
        method: "POST",
        headers: heavy,
        body: JSON.stringify({ ids: Array.from({ length: 500 }, (_, index) => from + index), md5s: [] }),
      });
    for (const from of [1, 501, 1001, 1501]) {
      expect((await ask(from)).status).toBe(200);
    }
    for (let i = 0; i < Number(env.ACCOUNT_CEILING); i++) {
      expect((await ask(2001)).status).toBe(200);
    }
  });

  it("keeps one account's player lookups from taking the whole window", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/beatmaps" ? Response.json({ beatmaps: [] }) : Response.json(user)));
    const heavy = await bearer(1);
    const statuses: number[] = [];
    for (let id = 1; id <= 8; id++) {
      statuses.push((await SELF.fetch(`https://api.test/api/v1/osu/users/${id}/osu?key=id`, { headers: heavy })).status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
    expect((await SELF.fetch("https://api.test/api/v1/osu/users/1/osu?key=id", { headers: heavy })).status).toBe(200);
    const other = await bearer(2);
    expect((await player(other)).status).toBe(200);
    await SELF.fetch("https://api.test/api/v1/maps", { method: "POST", headers: other, body: JSON.stringify({ ids: [500], md5s: [] }) });
    await runDurableObjectAlarm(env.GATE.get(env.GATE.idFromName("osu")));
    expect(osu.apiCalls().filter((call) => call.url.pathname === "/api/v2/beatmaps")).toHaveLength(1);
  });

  it("keeps an account's daily count when the gate restarts", async () => {
    osu = fakeOsu(() => Response.json(user));
    const heavy = await bearer(1);
    for (let i = 0; i < Number(env.ACCOUNT_CEILING); i++) {
      expect((await player(heavy)).status).toBe(200);
    }
    await abortAllDurableObjects();
    expect((await player(heavy)).status).toBe(503);
  });
});
