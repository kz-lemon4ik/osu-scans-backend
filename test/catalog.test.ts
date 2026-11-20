import { abortAllDurableObjects, env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { crawlCatalog } from "../src/catalog";
import { type OsuGate, gateOf } from "../src/gate";
import { fakeOsu } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;
afterEach(() => osu?.restore());
function gate() {
  return gateOf(env);
}

function md5(id: number): string {
  return id.toString(16).padStart(32, "0");
}

function beatmapset(id: number, ranked: string, maps: { id: number; mode: string; status?: string }[]) {
  return {
    id,
    artist: "Artist",
    title: `Set ${id}`,
    creator: "Mapper",
    status: maps[0]?.status ?? "ranked",
    ranked_date: ranked,
    user_id: 1,
    covers: { cover: "https://assets.ppy.sh/cover.jpg" },
    beatmaps: maps.map((map) => ({
      id: map.id,
      beatmapset_id: id,
      checksum: md5(map.id),
      mode: map.mode,
      status: map.status ?? "ranked",
      version: "Insane",
      max_combo: 500,
      count_circles: 300,
      count_sliders: 100,
      count_spinners: 1,
    })),
  };
}

type Page = { beatmapsets: unknown[]; cursor_string: string | null; error?: string };

const RECENT = new Date(Date.now() - 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const RECENT_DAY = RECENT.slice(0, 10);

function search(pages: Record<string, Page>) {
  return (url: URL): Response | undefined => {
    if (url.pathname !== "/api/v2/beatmapsets/search") {
      return undefined;
    }
    const key = `${url.searchParams.get("s")}|${url.searchParams.get("q")}|${url.searchParams.get("cursor_string") ?? ""}`;
    return pages[key] ? Response.json(pages[key]) : new Response("{}", { status: 404 });
  };
}

function asked(): string[] {
  return osu
    .apiCalls()
    .filter((call) => call.url.pathname === "/api/v2/beatmapsets/search")
    .map((call) => `${call.url.searchParams.get("s")}|${call.url.searchParams.get("q")}|${call.url.searchParams.get("cursor_string") ?? ""}`);
}

async function used(calls: number): Promise<void> {
  await runInDurableObject(gate(), async (_: OsuGate, state) => {
    await state.storage.put("calls", Array.from({ length: calls }, () => Date.now()));
  });
  await abortAllDurableObjects();
}

const FIRST: Record<string, Page> = {
  "ranked|ranked>=2007-01-01|": {
    beatmapsets: [
      beatmapset(1, "2007-10-06T17:46:31Z", [
        { id: 11, mode: "osu" },
        { id: 12, mode: "taiko" },
      ]),
    ],
    cursor_string: "c1",
  },
  "ranked|ranked>=2007-01-01|c1": { beatmapsets: [beatmapset(2, RECENT, [{ id: 21, mode: "osu", status: "approved" }])], cursor_string: null },
  "loved|ranked>=2007-01-01|": { beatmapsets: [beatmapset(3, "2009-05-27T14:55:27Z", [{ id: 31, mode: "osu", status: "loved" }])], cursor_string: null },
};

describe("the map catalog crawl", () => {
  it("stores the osu!standard maps of ranked sets page by page, then of loved sets", async () => {
    osu = fakeOsu(search(FIRST));
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("idle");
    expect(asked()).toEqual(["ranked|ranked>=2007-01-01|", "ranked|ranked>=2007-01-01|c1", "loved|ranked>=2007-01-01|"]);
    const { results } = await env.DB.prepare("SELECT beatmap_id, md5, status, body FROM maps ORDER BY beatmap_id").all<{
      beatmap_id: number;
      md5: string;
      status: string;
      body: string;
    }>();
    expect(results.map((row) => [row.beatmap_id, row.md5, row.status])).toEqual([
      [11, md5(11), "ranked"],
      [21, md5(21), "approved"],
      [31, md5(31), "loved"],
    ]);
    const body = JSON.parse(results[0].body);
    expect(body).toMatchObject({ id: 11, max_combo: 500, count_circles: 300, beatmapset: { status: "ranked", ranked_date: "2007-10-06T17:46:31Z" } });
    expect(body.beatmapset.beatmaps).toBeUndefined();
    expect(body.beatmapset.covers).toBeUndefined();
  });

  it("starts again from the last ranked date when a full page comes without a cursor", async () => {
    const full = Array.from({ length: 50 }, (_, index) => beatmapset(100 + index, `2016-03-${String(1 + Math.floor(index / 3)).padStart(2, "0")}T12:00:00Z`, [{ id: 1000 + index, mode: "osu" }]));
    osu = fakeOsu(
      search({
        "ranked|ranked>=2007-01-01|": { beatmapsets: full, cursor_string: null },
        "ranked|ranked>=2016-03-17|": { beatmapsets: [beatmapset(200, "2016-03-20T00:00:00Z", [{ id: 2000, mode: "osu" }])], cursor_string: null },
      }),
    );
    await gate().crawl();
    await gate().crawl();
    expect(asked()).toEqual(["ranked|ranked>=2007-01-01|", "ranked|ranked>=2016-03-17|"]);
  });

  it("waits while the minute's requests are taken", async () => {
    osu = fakeOsu(search(FIRST));
    await used(45);
    expect((await gate().crawl()).kind).toBe("busy");
    expect(asked()).toEqual([]);
  });

  it("asks only for sets ranked or loved since the last pass a day after it finished", async () => {
    osu = fakeOsu(
      search({
        ...FIRST,
        [`ranked|ranked>=${RECENT_DAY}|`]: { beatmapsets: [beatmapset(4, RECENT, [{ id: 41, mode: "osu" }])], cursor_string: null },
        "loved|ranked>=2009-05-27|": { beatmapsets: [], cursor_string: null },
      }),
    );
    for (let step = 0; step < 3; step++) {
      await gate().crawl();
    }
    expect((await gate().crawl()).kind).toBe("idle");
    await runInDurableObject(gate(), async (_: OsuGate, state) => {
      const crawl = await state.storage.get<{ doneAt: number }>("crawl");
      await state.storage.put("crawl", { ...crawl, doneAt: Date.now() - 25 * 3_600_000 });
    });
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("idle");
    expect(asked().slice(3)).toEqual([`ranked|ranked>=${RECENT_DAY}|`, "loved|ranked>=2009-05-27|"]);
    expect(await env.DB.prepare("SELECT status FROM maps WHERE beatmap_id = 41").first("status")).toBe("ranked");
  });

  it("asks the same page again when osu! answers it with a search error", async () => {
    osu = fakeOsu(
      search({
        "ranked|ranked>=2007-01-01|": FIRST["ranked|ranked>=2007-01-01|"],
        "ranked|ranked>=2007-01-01|c1": { beatmapsets: [], cursor_string: null, error: "search failed" },
      }),
    );
    expect((await gate().crawl()).kind).toBe("ran");
    expect((await gate().crawl()).kind).toBe("busy");
    await gate().crawl();
    expect(asked()).toEqual(["ranked|ranked>=2007-01-01|", "ranked|ranked>=2007-01-01|c1", "ranked|ranked>=2007-01-01|c1"]);
  });

  it("goes back to ranked maps when the ranked pass stopped long before today", async () => {
    osu = fakeOsu(
      search({
        "ranked|ranked>=2007-01-01|": { beatmapsets: [beatmapset(1, "2009-12-11T05:47:37Z", [{ id: 11, mode: "osu" }])], cursor_string: null },
        "loved|ranked>=2007-01-01|": { beatmapsets: [beatmapset(3, RECENT, [{ id: 31, mode: "osu", status: "loved" }])], cursor_string: null },
      }),
    );
    for (let step = 0; step < 3; step++) {
      await gate().crawl();
    }
    expect(asked()).toEqual(["ranked|ranked>=2007-01-01|", "loved|ranked>=2007-01-01|", "ranked|ranked>=2009-12-11|"]);
  });

  it("runs a few pages a minute from the cron and stops when the lane is busy", async () => {
    osu = fakeOsu(search(FIRST));
    await crawlCatalog(env);
    expect(asked()).toEqual(["ranked|ranked>=2007-01-01|", "ranked|ranked>=2007-01-01|c1", "loved|ranked>=2007-01-01|"]);
  });
});
