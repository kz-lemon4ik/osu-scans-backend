import { SELF, abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { OsuGate } from "../src/gate";
import { bearer, fakeOsu, user } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

const DAY = 86_400;

function md5Of(id: number): string {
  return id.toString(16).padStart(32, "0");
}

function beatmap(id: number, status = "ranked") {
  return {
    id,
    checksum: md5Of(id),
    status,
    mode: "osu",
    beatmapset_id: id * 10,
    beatmapset: { id: id * 10, ranked_date: "2015-01-01T00:00:00Z" },
  };
}

function osuKnowing(known: (id: number) => boolean) {
  return fakeOsu((url) => {
    if (url.pathname === "/api/v2/beatmaps") {
      const ids = url.searchParams.getAll("ids[]").map(Number);
      return Response.json({ beatmaps: ids.filter(known).map((id) => beatmap(id)) });
    }
    if (url.pathname === "/api/v2/beatmaps/lookup") {
      const checksum = url.searchParams.get("checksum") ?? "";
      const id = Number.parseInt(checksum, 16);
      return known(id) ? Response.json(beatmap(id)) : undefined;
    }
    if (url.pathname.startsWith("/api/v2/users/")) {
      return Response.json(user);
    }
    return undefined;
  });
}

function gate() {
  return env.GATE.get(env.GATE.idFromName("osu"));
}

async function ask(account: number, ids: number[] = [], md5s: string[] = [], names?: unknown) {
  const response = await SELF.fetch("https://api.test/api/v1/maps", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "10.0.0.1", ...(await bearer(account)) },
    body: JSON.stringify({ ids, md5s, names }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function seed(id: number, status: string, checkedAt: number) {
  await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, md5Of(id), status, JSON.stringify(beatmap(id, status)), checkedAt)
    .run();
}

function batchSizes() {
  return osu
    .apiCalls()
    .filter((call) => call.url.pathname === "/api/v2/beatmaps")
    .map((call) => call.url.searchParams.getAll("ids[]").length);
}

function idsOf(body: Record<string, unknown>): number[] {
  return (body.beatmaps as { id: number }[]).map((map) => map.id).sort((a, b) => a - b);
}

const now = () => Math.floor(Date.now() / 1000);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe("maps", () => {
  it("answers known maps at once", async () => {
    osu = osuKnowing(() => true);
    await seed(1, "ranked", now() - 400 * DAY);
    const { status, body } = await ask(1, [1]);
    expect(status).toBe(200);
    expect(idsOf(body)).toEqual([1]);
    expect(body.pending_ids).toEqual([]);
    expect(body.retry_after).toBeNull();
    expect(osu.calls).toHaveLength(0);
  });

  it("answers each map with only the fields the program reads", async () => {
    osu = osuKnowing(() => true);
    const full = {
      ...beatmap(2),
      version: "Insane",
      max_combo: 500,
      count_circles: 300,
      url: "https://osu.ppy.sh/beatmaps/2",
      beatmapset: { id: 20, title: "Song", artist: "Artist", status: "ranked", ranked_date: "2015-01-01T00:00:00Z", covers: { cover: "https://assets.ppy.sh/c.jpg" } },
    };
    await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, ?, ?, ?)").bind(2, md5Of(2), "ranked", JSON.stringify(full), now()).run();
    await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, ?, ?, ?)").bind(3, md5Of(3), "ranked", JSON.stringify(beatmap(3)), now()).run();
    const { body } = await ask(1, [2, 3]);
    const maps = (body.beatmaps as { id: number }[]).sort((a, b) => a.id - b.id);
    expect(maps).toEqual([
      { id: 2, beatmapset_id: 20, checksum: md5Of(2), status: "ranked", beatmapset: { status: "ranked", ranked_date: "2015-01-01T00:00:00Z" } },
      { id: 3, beatmapset_id: 30, checksum: md5Of(3), status: "ranked" },
    ]);
  });

  it("names the sets of the maps when the request asks for names", async () => {
    osu = osuKnowing(() => true);
    const full = { ...beatmap(2), beatmapset: { id: 20, title: "Song", artist: "Artist", status: "graveyard", ranked_date: null } };
    const untitled = { ...beatmap(3), beatmapset: { id: 30, title: 5, artist: "Artist", status: "graveyard", ranked_date: null } };
    for (const map of [full, untitled]) {
      await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, ?, ?, ?)").bind(map.id, md5Of(map.id), "graveyard", JSON.stringify(map), now()).run();
    }
    const sets = async (names: unknown) => ((await ask(1, [3], [md5Of(2)], names)).body.beatmaps as { id: number; beatmapset: unknown }[]).sort((a, b) => a.id - b.id).map((map) => map.beatmapset);
    const plain = { status: "graveyard", ranked_date: null };
    expect(await sets(true)).toEqual([{ ...plain, artist: "Artist", title: "Song" }, plain]);
    for (const names of [undefined, false, "yes", 1]) {
      expect(await sets(names)).toEqual([plain, plain]);
    }
  });

  it("answers a few new maps in the same request when nobody else waits", async () => {
    osu = osuKnowing(() => true);
    const first = await ask(1, range(1, 120), [md5Of(500)]);
    expect(idsOf(first.body)).toEqual([...range(1, 120), 500]);
    expect(first.body.pending_ids).toEqual([]);
    expect(first.body.pending_md5s).toEqual([]);
    expect(first.body.retry_after).toBeNull();
    expect(batchSizes()).toEqual([50, 50, 20]);
  });

  it("leaves a small request to the queue when another scan is waiting", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 300));
    const small = await ask(2, [1001]);
    expect(small.body.pending_ids).toEqual([1001]);
    expect(osu.apiCalls()).toHaveLength(0);
  });

  it("queues a big request in batches of 50", async () => {
    osu = osuKnowing(() => true);
    const first = await ask(1, range(1, 320));
    expect((first.body.pending_ids as number[]).length).toBe(320);
    expect(first.body.retry_after).toBeGreaterThanOrEqual(2);
    expect(batchSizes()).toEqual([]);
    while (await runDurableObjectAlarm(gate())) {}
    expect(batchSizes()).toEqual([50, 50, 50, 50, 50, 50, 20]);
    const again = await ask(1, range(1, 320));
    expect(idsOf(again.body)).toEqual(range(1, 320));
    expect(again.body.pending_ids).toEqual([]);
  });

  it("gives two accounts behind one address their own turns", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 500));
    await ask(2, [1001, 1002, 1003]);
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const small = await ask(2, [1001, 1002, 1003]);
    expect(idsOf(small.body)).toEqual([1001, 1002, 1003]);
  });

  it("asks osu! once for a map that two scans want", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 10));
    await ask(2, range(5, 15));
    while (await runDurableObjectAlarm(gate())) {}
    const asked = osu
      .apiCalls()
      .flatMap((call) => call.url.searchParams.getAll("ids[]").map(Number))
      .sort((a, b) => a - b);
    expect(asked).toEqual(range(1, 15));
  });

  it("gives a written map to the second scan before the first one ends", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 400));
    await runDurableObjectAlarm(gate());
    const other = await ask(2, [3]);
    expect(idsOf(other.body)).toEqual([3]);
    const first = await ask(1, range(1, 400));
    expect((first.body.pending_ids as number[]).length).toBe(350);
  });

  it("does not let a big scan starve a small one", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 500));
    await ask(2, [1001, 1002, 1003]);
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const small = await ask(2, [1001, 1002, 1003]);
    expect(idsOf(small.body)).toEqual([1001, 1002, 1003]);
  });

  it("does not ask again for 30 days about ids osu! does not know", async () => {
    osu = osuKnowing((id) => id !== 7);
    await ask(1, [6, 7]);
    while (await runDurableObjectAlarm(gate())) {}
    const again = await ask(1, [6, 7]);
    expect(again.body.missing_ids).toEqual([7]);
    expect(again.body.pending_ids).toEqual([]);
    expect(batchSizes()).toEqual([2]);
    await env.DB.prepare("UPDATE missing_ids SET checked_at = ?").bind(now() - 31 * DAY).run();
    const later = await ask(1, [7]);
    expect(later.body.pending_ids).toEqual([7]);
  });

  it("looks maps without an id up by md5, one request each", async () => {
    osu = osuKnowing((id) => id !== 9);
    await ask(1, [], [md5Of(8), md5Of(9)]);
    while (await runDurableObjectAlarm(gate())) {}
    const lookups = osu.apiCalls().filter((call) => call.url.pathname === "/api/v2/beatmaps/lookup");
    expect(lookups).toHaveLength(2);
    const again = await ask(1, [], [md5Of(8), md5Of(9)]);
    expect(idsOf(again.body)).toEqual([8]);
    expect(again.body.missing_md5s).toEqual([md5Of(9)]);
  });

  it("asks again about a week-old qualified map but never about a ranked one", async () => {
    osu = osuKnowing(() => true);
    await seed(11, "qualified", now() - 8 * DAY);
    await seed(12, "ranked", now() - 800 * DAY);
    await seed(13, "graveyard", now() - 2 * DAY);
    const { body } = await ask(1, [11, 12, 13]);
    expect(idsOf(body)).toEqual([11, 12, 13]);
    expect(body.pending_ids).toEqual([]);
    expect(osu.apiCalls().flatMap((call) => call.url.searchParams.getAll("ids[]"))).toEqual(["11"]);
  });

  it("writes a refreshed map once, without clearing its own checksum first", async () => {
    osu = osuKnowing(() => true);
    await seed(11, "qualified", now() - 8 * DAY);
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE cleared (beatmap_id INTEGER)"),
      env.DB.prepare("CREATE TRIGGER clearing AFTER UPDATE OF md5 ON maps WHEN NEW.md5 IS NULL BEGIN INSERT INTO cleared VALUES (NEW.beatmap_id); END"),
    ]);
    expect(idsOf((await ask(1, [11])).body)).toEqual([11]);
    expect(osu.apiCalls().flatMap((call) => call.url.searchParams.getAll("ids[]"))).toEqual(["11"]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM cleared").first<{ count: number }>())?.count).toBe(0);
    expect(await env.DB.prepare("SELECT md5 FROM maps WHERE beatmap_id = 11").first()).toEqual({ md5: md5Of(11) });
  });

  it("keeps maps queued and tells the app to wait out the backoff when osu! fails", async () => {
    osu = fakeOsu(() => new Response("down", { status: 502 }));
    await ask(1, [21]);
    await runDurableObjectAlarm(gate());
    const again = await ask(1, [21]);
    expect(again.body.pending_ids).toEqual([21]);
    expect(again.body.retry_after).toBeGreaterThanOrEqual(4);
    const status = await (await SELF.fetch("https://api.test/api/v1/status")).json<{ queue: { maps: number } }>();
    expect(status.queue.maps).toBe(1);
  });

  it("rebuilds the queue from the next poll after a restart", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(41, 340));
    await abortAllDurableObjects();
    await runDurableObjectAlarm(gate());
    expect(batchSizes()).toEqual([]);
    await ask(1, range(41, 340));
    while (await runDurableObjectAlarm(gate())) {}
    expect(batchSizes()).toEqual([50, 50, 50, 50, 50, 50]);
  });

  it("keeps the queue out of storage", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 300));
    await runDurableObjectAlarm(gate());
    const kept = await runInDurableObject(gate(), async (_: OsuGate, state) => {
      const keys = [...(await state.storage.list()).keys()];
      const tables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('queue', 'sources')")
        .toArray();
      return { keys, tables };
    });
    expect(kept.keys.every((key) => ["token", "calls", "day", "reservedCalls"].includes(key))).toBe(true);
    expect(kept.tables).toEqual([]);
  });

  it("gives a scan its own turns for maps another scan queued first", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 300));
    await ask(2, range(101, 150));
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const second = await ask(2, range(101, 150));
    expect(idsOf(second.body)).toEqual(range(101, 150));
  });

  it("does not queue again a map it has just stored", async () => {
    osu = osuKnowing(() => true);
    await ask(1, [51]);
    while (await runDurableObjectAlarm(gate())) {}
    await runInDurableObject(gate(), async (instance: OsuGate) => {
      await instance.enqueue("late", [51], []);
    });
    while (await runDurableObjectAlarm(gate())) {}
    expect(batchSizes()).toEqual([1]);
  });

  it("stores a batch with a map without a checksum and a checksum that moved", async () => {
    await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, ?, ?, ?)")
      .bind(900, md5Of(62), "graveyard", "{}", now() - DAY)
      .run();
    osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/beatmaps") {
        return Response.json({ beatmaps: [beatmap(61), { ...beatmap(62) }, { ...beatmap(63), checksum: null }] });
      }
      return undefined;
    });
    await ask(1, [61, 62, 63]);
    while (await runDurableObjectAlarm(gate())) {}
    const again = await ask(1, [61, 62, 63]);
    expect(idsOf(again.body)).toEqual([61, 62, 63]);
    expect(again.body.pending_ids).toEqual([]);
    const byMd5 = await ask(1, [], [md5Of(62)]);
    expect(idsOf(byMd5.body)).toEqual([62]);
  });

  it("answers odd ids and md5s as missing instead of failing the request", async () => {
    osu = osuKnowing(() => true);
    const upper = md5Of(71).toUpperCase();
    const { status, body } = await ask(1, [3_000_000_000, 72], [upper, "not-an-md5"]);
    expect(status).toBe(200);
    expect(body.missing_ids).toEqual([3_000_000_000]);
    expect(body.missing_md5s).toEqual(["not-an-md5"]);
    expect(idsOf(body)).toEqual([71, 72]);
    expect(body.pending_ids).toEqual([]);
    expect(body.pending_md5s).toEqual([]);
  });

  it("purges old player answers in the alarm too", async () => {
    osu = osuKnowing(() => true);
    await SELF.fetch("https://api.test/api/v1/osu/users/7/osu?key=id", { headers: await bearer(1) });
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      state.storage.sql.exec("UPDATE cache SET at = ?", Date.now() - 6 * 60_000);
    });
    expect(await runDurableObjectAlarm(gate())).toBe(true);
    const left = await runInDurableObject(gate(), async (_: OsuGate, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM cache").one().count,
    );
    expect(left).toBe(0);
  });

  it("leaves room in the window for player lookups", async () => {
    osu = osuKnowing(() => true);
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      const at = Date.now();
      const mapsLimit = Number(env.OSU_RATE_PER_MINUTE) - 5;
      await state.storage.put("calls", Array.from({ length: mapsLimit + 1 }, (_, i) => at - 1000 + i));
      await state.storage.put("token", { value: "t1", expiresAt: at + 86_400_000 });
    });
    await abortAllDurableObjects();
    await ask(1, [31]);
    await runDurableObjectAlarm(gate());
    expect(batchSizes()).toEqual([]);
    const player = await SELF.fetch("https://api.test/api/v1/osu/users/7/osu?key=id", { headers: await bearer(1) });
    expect(player.status).toBe(200);
  });

  it("rejects bad bodies without queuing anything", async () => {
    osu = osuKnowing(() => true);
    const bad = [
      "not json",
      JSON.stringify({ ids: [1] }),
      JSON.stringify({ ids: ["1"], md5s: [] }),
      JSON.stringify({ ids: range(1, 501), md5s: [] }),
      JSON.stringify({ ids: [], md5s: [7] }),
      JSON.stringify({ ids: [1.5], md5s: [] }),
      "x".repeat(70_000),
    ];
    for (const body of bad) {
      const response = await SELF.fetch("https://api.test/api/v1/maps", { method: "POST", headers: await bearer(1), body });
      expect(response.status).toBe(400);
    }
    expect(await runDurableObjectAlarm(gate())).toBe(false);
    expect(osu.calls).toHaveLength(0);
  });

  it("treats two scans of one account as one turn", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 300));
    await ask(1, range(301, 600));
    await ask(2, range(1001, 1010));
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const other = await ask(2, range(1001, 1010));
    expect(idsOf(other.body)).toEqual(range(1001, 1010));
  });

  it("lets one account queue at most 2000 maps", async () => {
    osu = osuKnowing(() => true);
    for (let start = 1; start <= 2500; start += 500) {
      await ask(1, range(start, start + 499));
    }
    const status = await (await SELF.fetch("https://api.test/api/v1/status")).json<{ queue: { maps: number } }>();
    expect(status.queue.maps).toBe(2000);
    const more = await ask(1, range(2001, 2010));
    expect(more.body.pending_ids).toEqual(range(2001, 2010));
    expect(more.body.retry_after).toBeGreaterThanOrEqual(2);
  });

  it("caps a body without Content-Length", async () => {
    osu = osuKnowing(() => true);
    const chunk = new TextEncoder().encode("x".repeat(10_000));
    const body = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 8; i++) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const response = await SELF.fetch("https://api.test/api/v1/maps", {
      method: "POST",
      headers: await bearer(1),
      body,
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(400);
    expect(osu.calls).toHaveLength(0);
  });

  it("starts on new maps at once even when a cache purge is due later", async () => {
    osu = osuKnowing(() => true);
    await SELF.fetch("https://api.test/api/v1/osu/users/7/osu?key=id", { headers: await bearer(1) });
    await ask(1, range(1, 300));
    const alarm = await runInDurableObject(gate(), async (_: OsuGate, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm ?? Infinity).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it("counts the queue in the status", async () => {
    osu = osuKnowing(() => true);
    await ask(1, range(1, 300));
    await ask(2, [1000]);
    const status = await (await SELF.fetch("https://api.test/api/v1/status")).json();
    expect(status).toEqual({ queue: { maps: 301, scans: 2 }, rate_per_minute: 60 });
  });
});
