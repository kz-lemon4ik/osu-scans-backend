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
});
