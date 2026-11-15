import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { OsuGate } from "../src/gate";
import { fakeOsu, user } from "./helpers";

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

async function ask(source: string, ids: number[] = [], md5s: string[] = []) {
  const response = await SELF.fetch("https://api.test/v1/maps", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": source },
    body: JSON.stringify({ ids, md5s }),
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
    const { status, body } = await ask("10.0.0.1", [1]);
    expect(status).toBe(200);
    expect(idsOf(body)).toEqual([1]);
    expect(body.pending_ids).toEqual([]);
    expect(body.retry_after).toBeNull();
    expect(osu.calls).toHaveLength(0);
  });

  it("fetches unknown ids in batches of 50", async () => {
    osu = osuKnowing(() => true);
    const first = await ask("10.0.0.1", range(1, 120));
    expect((first.body.pending_ids as number[]).length).toBe(120);
    expect(first.body.retry_after).toBeGreaterThanOrEqual(2);
    while (await runDurableObjectAlarm(gate())) {}
    expect(batchSizes()).toEqual([50, 50, 20]);
    const again = await ask("10.0.0.1", range(1, 120));
    expect(idsOf(again.body)).toEqual(range(1, 120));
    expect(again.body.pending_ids).toEqual([]);
  });

  it("asks osu! once for a map that two scans want", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", range(1, 10));
    await ask("10.0.0.2", range(5, 15));
    while (await runDurableObjectAlarm(gate())) {}
    const asked = osu
      .apiCalls()
      .flatMap((call) => call.url.searchParams.getAll("ids[]").map(Number))
      .sort((a, b) => a - b);
    expect(asked).toEqual(range(1, 15));
  });

  it("gives a written map to the second scan before the first one ends", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", range(1, 200));
    await runDurableObjectAlarm(gate());
    const other = await ask("10.0.0.2", [3]);
    expect(idsOf(other.body)).toEqual([3]);
    const first = await ask("10.0.0.1", range(1, 200));
    expect((first.body.pending_ids as number[]).length).toBe(150);
  });

  it("does not let a big scan starve a small one", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", range(1, 500));
    await ask("10.0.0.2", [1001, 1002, 1003]);
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const small = await ask("10.0.0.2", [1001, 1002, 1003]);
    expect(idsOf(small.body)).toEqual([1001, 1002, 1003]);
  });

  it("does not ask again for 30 days about ids osu! does not know", async () => {
    osu = osuKnowing((id) => id !== 7);
    await ask("10.0.0.1", [6, 7]);
    while (await runDurableObjectAlarm(gate())) {}
    const again = await ask("10.0.0.1", [6, 7]);
    expect(again.body.missing_ids).toEqual([7]);
    expect(again.body.pending_ids).toEqual([]);
    expect(batchSizes()).toEqual([2]);
    await env.DB.prepare("UPDATE missing_ids SET checked_at = ?").bind(now() - 31 * DAY).run();
    const later = await ask("10.0.0.1", [7]);
    expect(later.body.pending_ids).toEqual([7]);
  });

  it("looks maps without an id up by md5, one request each", async () => {
    osu = osuKnowing((id) => id !== 9);
    await ask("10.0.0.1", [], [md5Of(8), md5Of(9)]);
    while (await runDurableObjectAlarm(gate())) {}
    const lookups = osu.apiCalls().filter((call) => call.url.pathname === "/api/v2/beatmaps/lookup");
    expect(lookups).toHaveLength(2);
    const again = await ask("10.0.0.1", [], [md5Of(8), md5Of(9)]);
    expect(idsOf(again.body)).toEqual([8]);
    expect(again.body.missing_md5s).toEqual([md5Of(9)]);
  });

  it("asks again about a week-old qualified map but never about a ranked one", async () => {
    osu = osuKnowing(() => true);
    await seed(11, "qualified", now() - 8 * DAY);
    await seed(12, "ranked", now() - 800 * DAY);
    await seed(13, "graveyard", now() - 2 * DAY);
    const { body } = await ask("10.0.0.1", [11, 12, 13]);
    expect(idsOf(body)).toEqual([12, 13]);
    expect(body.pending_ids).toEqual([11]);
  });

  it("keeps maps queued and backs off when osu! fails", async () => {
    osu = fakeOsu(() => new Response("down", { status: 502 }));
    await ask("10.0.0.1", [21]);
    await runDurableObjectAlarm(gate());
    const queued = await runInDurableObject(gate(), async (_: OsuGate, state) =>
      state.storage.sql.exec<{ tries: number; next_at: number }>("SELECT tries, next_at FROM queue").toArray(),
    );
    expect(queued).toHaveLength(1);
    expect(queued[0].tries).toBe(1);
    expect(queued[0].next_at).toBeGreaterThan(Date.now());
  });

  it("leaves room in the window for player lookups", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", [31]);
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      const at = Date.now();
      const mapsLimit = Number(env.OSU_RATE_PER_MINUTE) - 5;
      await state.storage.put("calls", Array.from({ length: mapsLimit + 1 }, (_, i) => at - 1000 + i));
      await state.storage.put("token", { value: "t1", expiresAt: at + 86_400_000 });
    });
    await runDurableObjectAlarm(gate());
    expect(batchSizes()).toEqual([]);
    const player = await SELF.fetch("https://api.test/v1/osu/users/7/osu?key=id");
    expect(player.status).toBe(200);
  });

  it("rejects bad bodies without queuing anything", async () => {
    osu = osuKnowing(() => true);
    const bad = [
      "not json",
      JSON.stringify({ ids: [1] }),
      JSON.stringify({ ids: ["1"], md5s: [] }),
      JSON.stringify({ ids: range(1, 501), md5s: [] }),
      JSON.stringify({ ids: [], md5s: ["XYZ"] }),
      JSON.stringify({ ids: [-1], md5s: [] }),
      "x".repeat(70_000),
    ];
    for (const body of bad) {
      const response = await SELF.fetch("https://api.test/v1/maps", { method: "POST", body });
      expect(response.status).toBe(400);
    }
    expect(await runDurableObjectAlarm(gate())).toBe(false);
    expect(osu.calls).toHaveLength(0);
  });

  it("treats two scans from one address as one turn", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", range(1, 50));
    await ask("10.0.0.1", range(51, 100));
    await ask("10.0.0.2", range(101, 110));
    await runDurableObjectAlarm(gate());
    await runDurableObjectAlarm(gate());
    const other = await ask("10.0.0.2", range(101, 110));
    expect(idsOf(other.body)).toEqual(range(101, 110));
  });

  it("lets one address queue at most 2000 maps", async () => {
    osu = osuKnowing(() => true);
    for (let start = 1; start <= 2500; start += 500) {
      await ask("10.0.0.1", range(start, start + 499));
    }
    const status = await (await SELF.fetch("https://api.test/v1/status")).json<{ queue: { maps: number } }>();
    expect(status.queue.maps).toBe(2000);
    const more = await ask("10.0.0.1", range(2001, 2010));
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
    const response = await SELF.fetch("https://api.test/v1/maps", { method: "POST", body, duplex: "half" } as RequestInit);
    expect(response.status).toBe(400);
    expect(osu.calls).toHaveLength(0);
  });

  it("counts the queue in the status", async () => {
    osu = osuKnowing(() => true);
    await ask("10.0.0.1", range(1, 60));
    await ask("10.0.0.2", [100]);
    const status = await (await SELF.fetch("https://api.test/v1/status")).json();
    expect(status).toEqual({ queue: { maps: 61, scans: 2 }, rate_per_minute: 60 });
  });
});
