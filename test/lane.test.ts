import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { LANE, type OsuGate, gateOf } from "../src/gate";
import { fakeOsu, user } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

function gate() {
  return gateOf(env);
}

async function used(calls: number): Promise<void> {
  await runInDurableObject(gate(), async (_: OsuGate, state) => {
    await state.storage.put("calls", Array.from({ length: calls }, () => Date.now()));
    await state.storage.put("token", { value: "t0", expiresAt: Date.now() + 86_400_000 });
  });
  await abortAllDurableObjects();
}

function players(url: URL): Response | undefined {
  return url.pathname.startsWith("/api/v2/users/") ? Response.json(user) : undefined;
}

function maps(url: URL): Response | undefined {
  return url.pathname === "/api/v2/beatmaps"
    ? Response.json({ beatmaps: url.searchParams.getAll("ids[]").map((id) => ({ id: Number(id), checksum: null, status: "ranked" })) })
    : players(url);
}

async function laneSpent(): Promise<number> {
  return runInDurableObject(gate(), async (_: OsuGate, state) => {
    return state.storage.sql.exec<{ count: number }>("SELECT count FROM usage WHERE source = ?", LANE).toArray()[0]?.count ?? 0;
  });
}

function failing(id: number) {
  return (url: URL): Response | undefined =>
    url.pathname === "/api/v2/beatmaps" && url.searchParams.getAll("ids[]").includes(String(id)) ? new Response("down", { status: 500 }) : maps(url);
}

function askedMaps(): number[] {
  return osu
    .apiCalls()
    .filter((call) => call.url.pathname === "/api/v2/beatmaps")
    .flatMap((call) => call.url.searchParams.getAll("ids[]").map(Number));
}

describe("the slow lane", () => {
  it("the lane takes the room players leave and answers cached requests at any time", async () => {
    osu = fakeOsu(players);
    await used(40);
    for (const id of [1, 2, 3, 4, 5]) {
      expect((await gate().lane(`/users/${id}/osu?key=id`)).kind, String(id)).toBe("ok");
    }
    expect(await gate().lane("/users/6/osu?key=id")).toMatchObject({ kind: "busy" });
    for (let i = 0; i < 12; i++) {
      expect((await gate().lane("/users/1/osu?key=id")).kind).toBe("ok");
    }
    expect((await gate().enqueue(LANE, [5000], [])).kind).toBe("queued");
    expect(osu.apiCalls().map((call) => call.url.pathname)).toEqual([1, 2, 3, 4, 5].map((id) => `/api/v2/users/${id}/osu`));
  });

  it("the lane waits while players fill the window", async () => {
    osu = fakeOsu(maps);
    await used(45);
    expect(await gate().lane("/users/1/osu?key=id")).toMatchObject({ kind: "busy" });
    await gate().enqueue(LANE, [5000], []);
    expect(askedMaps()).toEqual([]);
    expect((await gate().player("/users/2/osu?key=id", "player:2")).kind).toBe("ok");
    await used(44);
    expect((await gate().lane("/users/1/osu?key=id")).kind).toBe("ok");
    expect(osu.apiCalls().map((call) => call.url.pathname)).toEqual(["/api/v2/users/2/osu", "/api/v2/users/1/osu"]);
    await used(44);
    await gate().enqueue(LANE, [5000], []);
    expect(askedMaps()).toEqual([5000]);
  });

  it("the checker's maps wait while a player's maps are queued", async () => {
    osu = fakeOsu(maps);
    const ids = Array.from({ length: 300 }, (_, index) => 1000 + index);
    await gate().enqueue("player:1", ids, []);
    await gate().enqueue(LANE, [5000, 5001], []);
    expect(await gate().lane("/users/1/osu?key=id")).toMatchObject({ kind: "busy" });
    while (await runDurableObjectAlarm(gate())) {}
    expect(askedMaps()).toEqual([...ids, 5000, 5001]);
    expect((await gate().lane("/users/1/osu?key=id")).kind).toBe("ok");
    await gate().enqueue(LANE, [5002], []);
    expect(askedMaps()).toEqual([...ids, 5000, 5001, 5002]);
  });

  it("the version header goes only with the lane's request that asks for it", async () => {
    osu = fakeOsu((url) => (url.pathname === "/api/v2/beatmaps/1/scores/users/7/all" ? Response.json({ scores: [] }) : players(url)));
    expect((await gate().lane("/beatmaps/1/scores/users/7/all?ruleset=osu", "20240529")).kind).toBe("ok");
    expect((await gate().lane("/users/7/osu?key=id")).kind).toBe("ok");
    expect((await gate().player("/users/8/osu?key=id", "player:8")).kind).toBe("ok");
    expect(osu.apiCalls().map((call) => [call.url.pathname, call.version])).toEqual([
      ["/api/v2/beatmaps/1/scores/users/7/all", "20240529"],
      ["/api/v2/users/7/osu", null],
      ["/api/v2/users/8/osu", null],
    ]);
  });

  it("a player's maps are answered at once while only the checker's maps wait", async () => {
    osu = fakeOsu(maps);
    await used(45);
    await gate().enqueue(LANE, [5000], []);
    await gate().enqueue("player:1", [7000], []);
    expect(askedMaps()).toEqual([7000]);
  });

  it("the lane goes on while the players' maps wait for their retry", async () => {
    osu = fakeOsu(failing(7000));
    await gate().enqueue("player:1", [7000], []);
    expect(askedMaps()).toEqual([7000]);
    expect((await gate().lane("/users/1/osu?key=id")).kind).toBe("ok");
    await gate().enqueue(LANE, [5000], []);
    await runDurableObjectAlarm(gate());
    expect(askedMaps()).toEqual([7000, 5000]);
  });

  it("the lane spends the day's ceiling only on requests that go to osu!", async () => {
    osu = fakeOsu(players);
    for (let i = 0; i < 6; i++) {
      expect((await gate().lane("/users/1/osu?key=id")).kind).toBe("ok");
    }
    await used(45);
    expect(await gate().lane("/users/2/osu?key=id")).toMatchObject({ kind: "busy" });
    expect(await laneSpent()).toBe(1);
  });

  it("a player's request does not run the checker's maps while its own wait for a retry", async () => {
    osu = fakeOsu(failing(7000));
    await gate().enqueue("player:1", [7000], []);
    await gate().enqueue(LANE, [5000], []);
    expect(askedMaps()).toEqual([7000]);
    await gate().enqueue("player:1", [7000], []);
    expect(askedMaps()).toEqual([7000]);
    await runDurableObjectAlarm(gate());
    expect(askedMaps()).toEqual([7000, 5000]);
  });

  it("charges the day's ceiling for the map batches the queue sends", async () => {
    osu = fakeOsu(maps);
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      await state.storage.put("day", { date: new Date().toISOString().slice(0, 10), count: Number(env.DAILY_CEILING) - 3 });
      await state.storage.put("token", { value: "t0", expiresAt: Date.now() + 86_400_000 });
    });
    await abortAllDurableObjects();
    await gate().enqueue("player:1", Array.from({ length: 120 }, (_, index) => 9000 + index), []);
    expect(askedMaps()).toHaveLength(120);
    expect(await gate().lane("/users/3/osu?key=id")).toEqual({ kind: "busy_today" });
  });

  it("wakes to purge old answers at most once a minute", async () => {
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      for (const [path, age] of [
        ["/users/1/osu?key=id", 5 * 60_000 + 2000],
        ["/users/2/osu?key=id", 5 * 60_000 - 1000],
      ] as const) {
        state.storage.sql.exec("INSERT INTO cache (path, status, body, at) VALUES (?, 200, '{}', ?)", path, Date.now() - age);
      }
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(gate())).toBe(true);
    const alarm = await runInDurableObject(gate(), (_: OsuGate, state) => state.storage.getAlarm());
    expect((alarm ?? 0) - Date.now()).toBeGreaterThanOrEqual(55_000);
  });

  it("a 429 on the lane pauses the lane and the queue", async () => {
    osu = fakeOsu((url) =>
      url.pathname === "/api/v2/users/1/osu" ? new Response("slow", { status: 429, headers: { "retry-after": "30" } }) : maps(url),
    );
    expect(await gate().lane("/users/1/osu?key=id")).toMatchObject({ kind: "busy", retryAfter: 30 });
    expect(await gate().lane("/users/2/osu?key=id")).toMatchObject({ kind: "busy" });
    await gate().enqueue("player:1", [7000], []);
    expect(osu.apiCalls().map((call) => call.url.pathname)).toEqual(["/api/v2/users/1/osu"]);
  });
});
