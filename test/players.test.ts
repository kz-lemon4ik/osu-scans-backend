import { SELF, abortAllDurableObjects, env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { OsuGate } from "../src/gate";
import { bearer, fakeOsu, user } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

function gate() {
  return env.GATE.get(env.GATE.idFromName("osu"));
}

async function get(path: string): Promise<Response> {
  return SELF.fetch(`https://api.test${path}`, { headers: await bearer(1) });
}

describe("player data", () => {
  it("passes osu! JSON through", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/users/Synthetic/osu" ? Response.json(user) : undefined));
    const response = await get("/api/v1/osu/users/Synthetic/osu?key=username");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(user);
    expect(osu.apiCalls()[0].url.searchParams.get("key")).toBe("username");
    expect(osu.apiCalls()[0].authorization).toBe("Bearer t1");
  });

  it("answers a second lookup within five minutes from the cache", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/users/7/osu" ? Response.json(user) : undefined));
    await get("/api/v1/osu/users/7/osu?key=id");
    const again = await get("/api/v1/osu/users/7/osu?key=id");
    expect(again.status).toBe(200);
    expect(osu.apiCalls()).toHaveLength(1);
  });

  it("drops player answers older than five minutes", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/users/8/osu" ? Response.json(user) : undefined));
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      state.storage.sql.exec(
        "INSERT INTO cache (path, status, body, at) VALUES (?, ?, ?, ?)",
        "/users/9/osu?key=id",
        200,
        "{}",
        Date.now() - 6 * 60_000,
      );
    });
    await get("/api/v1/osu/users/8/osu?key=id");
    const paths = await runInDurableObject(gate(), async (_: OsuGate, state) =>
      state.storage.sql
        .exec<{ path: string }>("SELECT path FROM cache")
        .toArray()
        .map((row) => row.path),
    );
    expect(paths.sort()).toEqual(["/users/8/osu?key=id", "/users/Synthetic/osu?key=username"]);
  });

  it("drops a token osu! no longer accepts and gets a new one", async () => {
    let first = true;
    osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/5/osu") {
        if (first) {
          first = false;
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        return Response.json(user);
      }
      return undefined;
    });
    const refused = await get("/api/v1/osu/users/5/osu?key=id");
    expect(refused.status).toBe(429);
    const again = await get("/api/v1/osu/users/5/osu?key=id");
    expect(again.status).toBe(200);
    expect(osu.tokenCalls()).toHaveLength(2);
    expect(osu.apiCalls()[1].authorization).toBe("Bearer t2");
  });

  it("gives every osu! request a timeout", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/users/6/osu" ? Response.json(user) : undefined));
    await get("/api/v1/osu/users/6/osu?key=id");
    expect(osu.calls.length).toBeGreaterThan(0);
    expect(osu.calls.every((call) => call.signal instanceof AbortSignal)).toBe(true);
  });

  it("keeps osu!'s 404", async () => {
    osu = fakeOsu(() => undefined);
    const response = await get("/api/v1/osu/users/Nobody/osu?key=username");
    expect(response.status).toBe(404);
  });

  it("passes the best scores through", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/users/7/scores/best" ? Response.json([{ id: 1 }]) : undefined));
    const response = await get("/api/v1/osu/users/7/scores/best?mode=osu&limit=100&offset=100");
    expect(await response.json()).toEqual([{ id: 1 }]);
    expect(osu.apiCalls()[0].url.searchParams.get("offset")).toBe("100");
  });

  it("never sends bad parameters to osu!", async () => {
    osu = fakeOsu(() => Response.json({}));
    for (const path of [
      "/api/v1/osu/users/7/osu?key=email",
      "/api/v1/osu/users/abc/osu?key=id",
      "/api/v1/osu/users/" + "x".repeat(40) + "/osu?key=username",
      "/api/v1/osu/users/a%2Fb/osu?key=username",
      "/api/v1/osu/users/7/scores/best?mode=osu&limit=100&offset=50",
      "/api/v1/osu/users/7/scores/best?mode=taiko&limit=100&offset=0",
      "/api/v1/osu/users/7/scores/best?mode=osu&limit=50&offset=0",
      "/api/v1/osu/users/7/scores/recent?mode=osu&limit=100&offset=0",
    ]) {
      const response = await get(path);
      expect([400, 404], path).toContain(response.status);
    }
    expect(osu.calls).toHaveLength(0);
  });

  it("asks for the token once and reuses it", async () => {
    osu = fakeOsu((url) => (url.pathname.startsWith("/api/v2/users/") ? Response.json(user) : undefined));
    await get("/api/v1/osu/users/1/osu?key=id");
    await get("/api/v1/osu/users/2/osu?key=id");
    expect(osu.tokenCalls()).toHaveLength(1);
    expect(osu.apiCalls()).toHaveLength(2);
  });

  it("answers 429 with Retry-After when the window is full", async () => {
    osu = fakeOsu(() => Response.json(user));
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      const now = Date.now();
      await state.storage.put(
        "calls",
        Array.from({ length: Number(env.OSU_RATE_PER_MINUTE) }, (_, i) => now - 1000 + i),
      );
    });
    await abortAllDurableObjects();
    const response = await get("/api/v1/osu/users/3/osu?key=id");
    expect(response.status).toBe(429);
    const wait = Number(response.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(await response.json()).toEqual({ retry_after: wait });
    expect(osu.calls).toHaveLength(0);
  });

  it("keeps a profile found by name under its id too, and one found by id under its name", async () => {
    const other = { id: 8, username: "Other", statistics: { pp: 99 } };
    osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/Synthetic/osu") {
        return Response.json(user);
      }
      return url.pathname === "/api/v2/users/8/osu" ? Response.json(other) : undefined;
    });
    expect((await get("/api/v1/osu/users/Synthetic/osu?key=username")).status).toBe(200);
    expect(await (await get("/api/v1/osu/users/7/osu?key=id")).json()).toEqual(user);
    expect((await get("/api/v1/osu/users/8/osu?key=id")).status).toBe(200);
    expect(await (await get("/api/v1/osu/users/Other/osu?key=username")).json()).toEqual(other);
    expect(osu.apiCalls()).toHaveLength(2);
  });

  it("serves cached answers above the day's ceiling and spends it only on requests that go to osu!", async () => {
    osu = fakeOsu((url) => (/^\/api\/v2\/users\/\d+\/osu$/.test(url.pathname) ? Response.json(user) : undefined));
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      await state.storage.put("day", { date: new Date().toISOString().slice(0, 10), count: Number(env.DAILY_CEILING) - 2 });
      await state.storage.put("token", { value: "t0", expiresAt: Date.now() + 86_400_000 });
    });
    await abortAllDurableObjects();
    for (let i = 0; i < 4; i++) {
      expect((await get("/api/v1/osu/users/7/osu?key=id")).status).toBe(200);
    }
    expect((await get("/api/v1/osu/users/8/osu?key=id")).status).toBe(200);
    expect((await get("/api/v1/osu/users/9/osu?key=id")).status).toBe(503);
    expect((await get("/api/v1/osu/users/7/osu?key=id")).status).toBe(200);
    expect(osu.apiCalls()).toHaveLength(2);
  });

  it("answers 503 busy_today above the daily ceiling", async () => {
    osu = fakeOsu(() => Response.json(user));
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      await state.storage.put("day", { date: new Date().toISOString().slice(0, 10), count: Number(env.DAILY_CEILING) });
    });
    await abortAllDurableObjects();
    const response = await get("/api/v1/osu/users/4/osu?key=id");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "busy_today" });
    expect(osu.calls).toHaveLength(0);
  });
});
