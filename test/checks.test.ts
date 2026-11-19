import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  createScheduledController,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { reportStalled, runChecks } from "../src/checks";
import type { Env } from "../src/env";
import { mapFacts, scoresOf, userFacts } from "../src/facts";
import { type OsuGate, gateOf } from "../src/gate";
import worker from "../src/index";
import { DAILY } from "../src/sweep";
import { CSPROJ_URL, FORMULA } from "../src/formula";
import { bearer, csproj, fakeOsu, relay, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);
const passed = { verdict: "passed", notes: [] };

interface Published {
  id: string;
  headers: Record<string, string>;
}

async function published(osuId = 7): Promise<Published> {
  const headers = await bearer(osuId);
  const response = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(osuId) }),
  });
  const { id } = await response.json<{ id: string }>();
  expect((await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers })).status).toBe(200);
  return { id, headers };
}

function checker(reply: (body: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  const fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = await new Request(input, init).json<Record<string, unknown>>();
      calls.push(body);
      const answer = await reply(body);
      return answer instanceof Response ? answer : Response.json(answer);
    },
  } as unknown as Fetcher;
  return { calls, env: { ...env, CHECKER: fetcher } as Env };
}

async function checkOf(id: string) {
  return env.DB.prepare("SELECT attempts, verdict, notes, checked_at FROM checks WHERE submission_id = ?")
    .bind(id)
    .first<{ attempts: number; verdict: string | null; notes: string | null; checked_at: number | null }>();
}

async function flagsOf(osuId: number): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS count FROM scan_flags WHERE osu_id = ?").bind(osuId).first<{ count: number }>())?.count ?? 0;
}

async function statusOf(id: string): Promise<string | undefined> {
  return (await env.DB.prepare("SELECT status FROM submissions WHERE id = ?").bind(id).first<{ status: string }>())?.status;
}

function md5Of(id: number): string {
  return id.toString(16).padStart(32, "0");
}

function mapBody(id: number, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    checksum: md5Of(id),
    status: "ranked",
    max_combo: 800,
    count_circles: 400,
    count_sliders: 100,
    count_spinners: 13,
    beatmapset: { ranked_date: "2015-01-01T00:00:00Z" },
    ...overrides,
  });
}

function allScores(osuId: number, scores: (map: number) => unknown[] | undefined) {
  return fakeOsu((url) => {
    const map = url.pathname.match(new RegExp(`^/api/v2/beatmaps/(\\d+)/scores/users/${osuId}/all$`))?.[1];
    const found = map === undefined ? undefined : scores(Number(map));
    return found === undefined ? undefined : Response.json({ scores: found });
  });
}

function scoresWanted(maps: number[]) {
  return (body: Record<string, unknown>) => {
    const known = ((body.facts ?? {}) as { scores?: Record<string, unknown> }).scores ?? {};
    const missing = maps.filter((map) => !Object.hasOwn(known, String(map)));
    return missing.length === 0 ? passed : { need: { user: false, beatmap_ids: [], best: false, scores: missing } };
  };
}

async function later(): Promise<void> {
  await runInDurableObject(gateOf(env), async (_: OsuGate, state) => {
    state.storage.sql.exec("DELETE FROM cache");
  });
  await abortAllDurableObjects();
}

async function cache(ids: number[]): Promise<void> {
  for (const id of ids) {
    await env.DB.prepare("INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES (?, ?, 'ranked', ?, ?)")
      .bind(id, md5Of(id), mapBody(id), nowS())
      .run();
  }
}

const facts = { status: "ranked", ranked_date: "2015-01-01T00:00:00Z", max_combo: 800, objects: 513 };

describe("checks", () => {
  it("reads the facts from osu!'s answers", () => {
    expect(mapFacts(mapBody(1))).toEqual({ ...facts, checksum: md5Of(1) });
    expect(mapFacts(mapBody(1, { beatmapset: null, max_combo: null, count_spinners: "13" }))).toEqual({
      status: "ranked",
      ranked_date: null,
      max_combo: null,
      checksum: md5Of(1),
      objects: null,
    });
    expect(mapFacts("not json")).toBeNull();
    expect(userFacts(JSON.stringify({ statistics: { pp: 1, global_rank: null, hit_accuracy: 99 } }))).toEqual({
      pp: 1,
      global_rank: null,
      hit_accuracy: 99,
    });
    expect(userFacts("{}")).toBeNull();
    expect(
      scoresOf(
        JSON.stringify({
          scores: [
            { id: 1, legacy_total_score: 5_000_000, total_score: 900_000, mods: [{ acronym: "HD" }, { acronym: "CL" }], pp: 250.5, ended_at: "2024-01-02T03:04:05Z" },
            { id: 2, total_score: 950_000, mods: [{ acronym: "DT", settings: { speed_change: 1.5 } }, { nope: 1 }], pp: null },
          ],
        }),
      ),
    ).toEqual([
      { legacy_total_score: 5_000_000, mods: ["HD", "CL"], pp: 250.5, ended_at: "2024-01-02T03:04:05Z" },
      { legacy_total_score: 0, mods: ["DT"], pp: null, ended_at: null },
    ]);
    for (const odd of ["not json", "[]", "{}", JSON.stringify({ scores: "none" })]) {
      expect(scoresOf(odd)).toBeNull();
    }
  });

  it("publishing queues one check and deleting removes it", async () => {
    const { id, headers } = await published();
    expect(await checkOf(id)).toMatchObject({ attempts: 0, verdict: null });
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/unpublish`, { method: "POST", headers });
    await SELF.fetch(`https://api.test/api/v1/submissions/${id}/publish`, { method: "POST", headers });
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM checks").first<{ count: number }>())?.count).toBe(1);
    expect((await SELF.fetch(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers })).status).toBe(204);
    expect(await checkOf(id)).toBeNull();
  });

  it("a passed check verifies the submission", async () => {
    const { id } = await published();
    await runChecks(checker(() => passed).env, nowS());
    expect(await statusOf(id)).toBe("verified");
    expect(await checkOf(id)).toMatchObject({ verdict: "passed", notes: "[]", checked_at: expect.any(Number) });
  });

  it("a flagged check keeps it unverified with its notes", async () => {
    const { id } = await published();
    const note = { code: "top_total", beatmap_id: null, flag: true, detail: "the scan says 1 pp; its rows give 2 pp" };
    await runChecks(checker(() => ({ verdict: "flagged", notes: [note] })).env, nowS());
    expect(await statusOf(id)).toBe("unverified");
    expect(JSON.parse((await checkOf(id))?.notes ?? "null")).toEqual([note]);
  });

  it("the checker gets the player and the maps it asks for", async () => {
    const { id } = await published();
    await cache([1, 2]);
    const user = { id: 7, username: "Synthetic", statistics: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 } };
    const osu = fakeOsu((url) => (url.pathname === "/api/v2/users/7/osu" ? Response.json(user) : undefined));
    try {
      const run = checker((body) => (body.facts ? passed : { need: { user: true, beatmap_ids: [1, 2] } }));
      await runChecks(run.env, nowS());
      expect(run.calls).toHaveLength(2);
      expect(run.calls[0]).toEqual({
        submission: { id, osu_id: 7, made_at: 1_790_000_000, app: "0.7.27", formula: "2026.1026.0", scan: scanOf(7), flagged: 0 },
      });
      expect(run.calls[1].facts).toEqual({
        user: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 },
        maps: { "1": { ...facts, checksum: md5Of(1) }, "2": { ...facts, checksum: md5Of(2) } },
      });
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("missing maps are fetched a batch at a time before the check goes on", async () => {
    const osu = fakeOsu((url) => (url.pathname === "/api/v2/beatmaps" ? Response.json({ beatmaps: [] }) : undefined));
    try {
      const { id } = await published();
      const ids = Array.from({ length: 60 }, (_, index) => 100 + index);
      const run = checker((body) => (body.facts ? passed : { need: { user: false, beatmap_ids: ids } }));
      await runChecks(run.env, nowS());
      expect(run.calls).toHaveLength(1);
      const asked = osu
        .apiCalls()
        .filter((call) => call.url.pathname === "/api/v2/beatmaps")
        .flatMap((call) => call.url.searchParams.getAll("ids[]").map(Number));
      expect(asked).toEqual(ids.slice(0, 50));
      expect(await checkOf(id)).toMatchObject({ verdict: null, attempts: 0 });
      await cache(ids);
      await runChecks(run.env, nowS());
      expect(run.calls).toHaveLength(3);
      expect(Object.keys((run.calls[2].facts as { maps: object }).maps)).toHaveLength(60);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a failing checker is tried again and ends failed after five attempts", async () => {
    const { id } = await published();
    const run = checker(() => new Response("oops", { status: 500 }));
    let at = nowS();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await runChecks(run.env, at);
      expect(await checkOf(id)).toMatchObject({ attempts: attempt, verdict: null });
      at += 3600;
    }
    await runChecks(run.env, at);
    const row = await checkOf(id);
    expect(row).toMatchObject({ attempts: 5, verdict: "failed" });
    expect(JSON.parse(row?.notes ?? "[]")).toEqual([expect.objectContaining({ code: "checker_failed", flag: true })]);
    expect(await statusOf(id)).toBe("unverified");
  });

  it("an odd answer from the checker counts as a failed attempt", async () => {
    const { id } = await published();
    const replies: ((body: Record<string, unknown>) => unknown)[] = [
      () => {
        throw new Error("down");
      },
      () => ({ verdict: "maybe", notes: [] }),
      () => new Response("not json"),
      () => ({ need: { user: false, beatmap_ids: [] } }),
    ];
    let at = nowS();
    for (const reply of replies) {
      await runChecks(checker(reply).env, at);
      at += 3600;
    }
    expect(await checkOf(id)).toMatchObject({ attempts: 4, verdict: null });
  });

  it("private, deleted and moderated submissions are not checked or overwritten", async () => {
    const quiet = await published(7);
    await SELF.fetch(`https://api.test/api/v1/submissions/${quiet.id}/unpublish`, { method: "POST", headers: quiet.headers });
    const hidden = await published(8);
    await env.DB.prepare("UPDATE submissions SET status = 'hidden' WHERE id = ?").bind(hidden.id).run();
    const run = checker(() => passed);
    await runChecks(run.env, nowS());
    expect(run.calls).toHaveLength(0);
    expect(await checkOf(quiet.id)).toMatchObject({ verdict: null });
    const raced = await published(9);
    const racing = checker(async () => {
      await env.DB.prepare("UPDATE submissions SET status = 'rejected' WHERE id = ?").bind(raced.id).run();
      return passed;
    });
    await runChecks(racing.env, nowS());
    expect(await statusOf(raced.id)).toBe("rejected");
    expect(await checkOf(raced.id)).toMatchObject({ verdict: "passed" });
  });

  it("a cron tick runs the waiting checks one after another", async () => {
    const first = await published(7);
    const second = await published(8);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: "* * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await statusOf(first.id)).toBe("verified");
    expect(await statusOf(second.id)).toBe("verified");
  });

  it("a failing progress job does not cut the checks of the same tick short", async () => {
    const first = await published(7);
    const second = await published(8);
    await env.DB.exec("ALTER TABLE fix_list RENAME TO fix_list_away");
    const jobs: Promise<unknown>[] = [];
    const ctx = { waitUntil: (job: Promise<unknown>) => void jobs.push(job), passThroughOnException: () => undefined } as unknown as ExecutionContext;
    await worker.scheduled(createScheduledController({ cron: "* * * * *" }), env, ctx);
    await expect(Promise.all(jobs)).rejects.toThrow();
    expect(await statusOf(first.id)).toBe("verified");
    expect(await statusOf(second.id)).toBe("verified");
  });

  it("oversized notes are stored short and the next check runs", async () => {
    const first = await published(7);
    const second = await published(8);
    await env.DB.prepare("UPDATE checks SET queued_at = queued_at - 10 WHERE submission_id = ?").bind(first.id).run();
    const flood = Array.from({ length: 3000 }, (_, index) => ({ code: "mods", beatmap_id: index, flag: true, detail: "x".repeat(1000) }));
    const run = checker((body) => ((body.submission as { id: string }).id === first.id ? { verdict: "flagged", notes: flood } : passed));
    await runChecks(run.env, nowS());
    const notes = JSON.parse((await checkOf(first.id))?.notes ?? "[]") as { detail: string }[];
    expect(notes.length).toBeLessThanOrEqual(100);
    expect(Math.max(...notes.map((note) => note.detail.length))).toBeLessThanOrEqual(200);
    await runChecks(run.env, nowS());
    expect(await statusOf(second.id)).toBe("verified");
  });

  it("a check waiting for facts goes to the back so the next one runs", async () => {
    const waiting = await published(7);
    const ready = await published(8);
    await env.DB.prepare("UPDATE checks SET queued_at = queued_at - 10 WHERE submission_id = ?").bind(waiting.id).run();
    const osu = fakeOsu((url) => (url.pathname === "/api/v2/users/7/osu" ? new Response("oops", { status: 500 }) : undefined));
    try {
      const run = checker((body) => {
        const id = (body.submission as { id: string }).id;
        return id === waiting.id && !body.facts ? { need: { user: true, beatmap_ids: [] } } : passed;
      });
      await runChecks(run.env, nowS() + 60);
      expect(await checkOf(waiting.id)).toMatchObject({ verdict: null, attempts: 0 });
      await runChecks(run.env, nowS() + 120);
      expect(await statusOf(ready.id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("maps the gate fetches in the same tick let the check finish at once", async () => {
    const { id } = await published();
    const osu = fakeOsu((url) =>
      url.pathname === "/api/v2/beatmaps" ? new Response(`{"beatmaps":[${mapBody(500)}]}`, { headers: { "content-type": "application/json" } }) : undefined,
    );
    try {
      const run = checker((body) => (body.facts ? passed : { need: { user: false, beatmap_ids: [500] } }));
      await runChecks(run.env, nowS());
      expect(run.calls).toHaveLength(2);
      expect((run.calls[1].facts as { maps: Record<string, unknown> }).maps["500"]).toEqual({ ...facts, checksum: md5Of(500) });
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("the checker gets the player's best scores when it asks", async () => {
    const page = (count: number, start: number) =>
      Array.from({ length: count }, (_, index) => ({ id: start + index, pp: 300 - (start + index) / 10, beatmap: { id: 5000 + start + index } }));
    for (const [osuId, first, second, offsets, total] of [
      [7, [...page(99, 0), { id: 99, pp: null, beatmap: { id: 5099 } }], page(30, 100), ["0", "100"], 129],
      [8, page(40, 0), [], ["0"], 40],
    ] as const) {
      const { id } = await published(osuId);
      const osu = fakeOsu((url) => {
        if (url.pathname !== `/api/v2/users/${osuId}/scores/best`) {
          return undefined;
        }
        return Response.json(url.searchParams.get("offset") === "0" ? first : second);
      });
      try {
        const run = checker((body) => (body.facts ? passed : { need: { user: false, beatmap_ids: [], best: true } }));
        await runChecks(run.env, nowS());
        const best = (run.calls.at(-1)?.facts as { best: { beatmap_id: number; pp: number }[] }).best;
        expect(best).toHaveLength(total);
        expect(best[0]).toEqual({ beatmap_id: 5000, pp: 300 });
        const asked = osu.apiCalls().filter((call) => call.url.pathname === `/api/v2/users/${osuId}/scores/best`);
        expect(asked.map((call) => call.url.searchParams.get("offset"))).toEqual(offsets);
        expect(await statusOf(id)).toBe("verified");
      } finally {
        osu.restore();
      }
    }
  });

  it("a check keeps the facts it has when the gate forgets them", async () => {
    const { id } = await published();
    const user = { id: 7, username: "Synthetic", statistics: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 } };
    const page = (count: number, start: number) =>
      Array.from({ length: count }, (_, index) => ({ id: start + index, pp: 300 - (start + index) / 10, beatmap: { id: 5000 + start + index } }));
    let down = true;
    const osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/7/osu") {
        return Response.json(user);
      }
      if (url.pathname === "/api/v2/users/7/scores/best") {
        if (url.searchParams.get("offset") === "100" && down) {
          return new Response("oops", { status: 500 });
        }
        return Response.json(url.searchParams.get("offset") === "0" ? page(100, 0) : page(20, 100));
      }
      return undefined;
    });
    try {
      const run = checker((body) => {
        const known = (body.facts ?? {}) as { user?: unknown; best?: unknown };
        return known.user && known.best ? passed : { need: { user: !known.user, beatmap_ids: [], best: !known.best } };
      });
      const asked = () => osu.apiCalls().map((call) => `${call.url.pathname}${call.url.searchParams.has("offset") ? `@${call.url.searchParams.get("offset")}` : ""}`);
      await runChecks(run.env, nowS());
      expect(asked()).toEqual(["/api/v2/users/7/osu", "/api/v2/users/7/scores/best@0", "/api/v2/users/7/scores/best@100"]);
      expect(await statusOf(id)).toBe("unverified");
      down = false;
      await later();
      await runChecks(run.env, nowS() + 60);
      expect(asked()).toEqual([
        "/api/v2/users/7/osu",
        "/api/v2/users/7/scores/best@0",
        "/api/v2/users/7/scores/best@100",
        "/api/v2/users/7/scores/best@100",
      ]);
      expect((run.calls.at(-1)?.facts as { best: unknown[] }).best).toHaveLength(120);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a player osu! does not know reaches the checker with no best scores", async () => {
    const { id } = await published();
    const osu = fakeOsu(() => undefined);
    try {
      const run = checker((body) => (body.facts ? passed : { need: { user: false, beatmap_ids: [], best: true } }));
      await runChecks(run.env, nowS());
      expect(run.calls.at(-1)?.facts).toEqual({ best: null });
      expect(osu.apiCalls().map((call) => call.url.searchParams.get("offset"))).toEqual(["0"]);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("the checker gets the scores on the maps it asks for", async () => {
    const { id } = await published();
    const stable = (total: number, mods: string[]) => ({
      id: total,
      legacy_total_score: total,
      total_score: 900_000,
      mods: mods.map((acronym) => ({ acronym })),
      pp: 250.5,
      ended_at: "2024-01-02T03:04:05Z",
    });
    const osu = allScores(7, (map) =>
      map === 11 ? [stable(5_000_000, ["HD", "CL"])] : map === 12 ? [stable(4_000_000, ["CL"]), { mods: [{ acronym: "HD" }], pp: 300 }] : undefined,
    );
    try {
      const run = checker(scoresWanted([11, 12]));
      await runChecks(run.env, nowS());
      expect(run.calls.at(-1)?.facts).toEqual({
        scores: {
          "11": [{ legacy_total_score: 5_000_000, mods: ["HD", "CL"], pp: 250.5, ended_at: "2024-01-02T03:04:05Z" }],
          "12": [
            { legacy_total_score: 4_000_000, mods: ["CL"], pp: 250.5, ended_at: "2024-01-02T03:04:05Z" },
            { legacy_total_score: 0, mods: ["HD"], pp: 300, ended_at: null },
          ],
        },
      });
      expect(
        osu.apiCalls().map((call) => [call.url.pathname, call.url.searchParams.get("legacy_only"), call.url.searchParams.get("ruleset"), call.version]),
      ).toEqual([
        ["/api/v2/beatmaps/11/scores/users/7/all", "1", "osu", "20240529"],
        ["/api/v2/beatmaps/12/scores/users/7/all", "1", "osu", "20240529"],
      ]);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("checks run back to back in a tick while osu! has room", async () => {
    const first = await published(7);
    const other = await published(8);
    await env.DB.prepare("UPDATE checks SET queued_at = queued_at - 10 WHERE submission_id = ?").bind(first.id).run();
    const maps = Array.from({ length: 10 }, (_, index) => 20 + index);
    const osu = allScores(7, () => []);
    try {
      const wanted = scoresWanted(maps);
      const run = checker((body) => ((body.submission as { id: string }).id === other.id ? passed : wanted(body)));
      await runChecks(run.env, nowS());
      expect(await statusOf(first.id)).toBe("verified");
      expect(await statusOf(other.id)).toBe("verified");
      expect(osu.apiCalls().map((call) => Number(call.url.pathname.split("/")[4]))).toEqual(maps);
    } finally {
      osu.restore();
    }
  });

  it("a map osu! answers 404 for reaches the checker as null", async () => {
    const { id } = await published();
    const osu = fakeOsu(() => undefined);
    try {
      const run = checker(scoresWanted([13]));
      await runChecks(run.env, nowS());
      expect(run.calls.at(-1)?.facts).toEqual({ scores: { "13": null } });
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a check that gathers a fact keeps its place at the head of the queue", async () => {
    const first = await published(7);
    const other = await published(8);
    await env.DB.prepare("UPDATE checks SET queued_at = queued_at - 10 WHERE submission_id = ?").bind(first.id).run();
    const user = { id: 7, username: "Synthetic", statistics: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 } };
    let down = true;
    const osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/7/osu") {
        return Response.json(user);
      }
      if (url.pathname === "/api/v2/users/7/scores/best") {
        return down ? new Response("oops", { status: 500 }) : Response.json([]);
      }
      return undefined;
    });
    try {
      const run = checker((body) => {
        if ((body.submission as { id: string }).id === other.id) {
          return passed;
        }
        const known = (body.facts ?? {}) as { user?: unknown; best?: unknown };
        return known.user && known.best ? passed : { need: { user: !known.user, beatmap_ids: [], best: !known.best } };
      });
      await runChecks(run.env, nowS() + 60);
      expect(await statusOf(first.id)).toBe("unverified");
      expect(await statusOf(other.id)).toBe("unverified");
      down = false;
      const before = run.calls.length;
      await runChecks(run.env, nowS() + 120);
      expect((run.calls[before].submission as { id: string }).id).toBe(first.id);
      expect(await statusOf(first.id)).toBe("verified");
      expect(await statusOf(other.id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a check starts from the answers the gate still holds from the player's scan", async () => {
    const user = { id: 7, username: "Synthetic", statistics: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 } };
    const page = (count: number, start: number) =>
      Array.from({ length: count }, (_, index) => ({ id: start + index, pp: 300 - (start + index) / 10, beatmap: { id: 5000 + start + index } }));
    const osu = fakeOsu((url) => {
      if (url.pathname === "/api/v2/users/7/osu") {
        return Response.json(user);
      }
      if (url.pathname === "/api/v2/users/7/scores/best") {
        return Response.json(url.searchParams.get("offset") === "0" ? page(100, 0) : page(20, 100));
      }
      return undefined;
    });
    try {
      const headers = await bearer(7);
      for (const path of [
        "/api/v1/osu/users/7/osu?key=id",
        "/api/v1/osu/users/7/scores/best?mode=osu&limit=100&offset=0",
        "/api/v1/osu/users/7/scores/best?mode=osu&limit=100&offset=100",
      ]) {
        expect((await SELF.fetch(`https://api.test${path}`, { headers })).status, path).toBe(200);
      }
      const { id } = await published();
      const scanned = osu.apiCalls().length;
      await later();
      const run = checker((body) => (body.facts ? passed : { need: { user: true, beatmap_ids: [], best: true } }));
      await runChecks(run.env, nowS());
      expect(run.calls).toHaveLength(1);
      expect(run.calls[0].facts).toMatchObject({ user: { pp: 1000, global_rank: 12345, hit_accuracy: 98.1 } });
      expect((run.calls[0].facts as { best: unknown[] }).best).toHaveLength(120);
      expect(osu.apiCalls()).toHaveLength(scanned);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a checker may ask for twenty maps' scores but not more", async () => {
    const { id } = await published();
    const osu = fakeOsu(() => undefined);
    try {
      const run = checker(scoresWanted(Array.from({ length: 21 }, (_, index) => 30 + index)));
      await runChecks(run.env, nowS());
      expect(await checkOf(id)).toMatchObject({ verdict: null, attempts: 1 });
      expect(osu.apiCalls()).toHaveLength(0);
      const twenty = checker(scoresWanted(Array.from({ length: 20 }, (_, index) => 30 + index)));
      await runChecks(twenty.env, nowS() + 3600);
      expect(osu.apiCalls()).toHaveLength(20);
      expect(await statusOf(id)).toBe("verified");
    } finally {
      osu.restore();
    }
  });

  it("a cron tick stops after three checks so it ends long before the next one", async () => {
    const ids = [];
    for (const osuId of [7, 8, 9, 10]) {
      ids.push((await published(osuId)).id);
    }
    await runChecks(env, nowS());
    const statuses = await Promise.all(ids.map((id) => statusOf(id)));
    expect(statuses.filter((status) => status === "verified")).toHaveLength(3);
  });

  it("a flagged verdict stays with the account after a delete and the next check hears of it", async () => {
    const first = await published(7);
    const note = { code: "no_overwrite", beatmap_id: 1, flag: true, detail: "x" };
    const flagging = checker(() => ({ verdict: "flagged", notes: [note] }));
    await runChecks(flagging.env, nowS());
    expect((await SELF.fetch(`https://api.test/api/v1/submissions/${first.id}`, { method: "DELETE", headers: first.headers })).status).toBe(204);
    expect(await flagsOf(7)).toBe(1);
    await env.DB.prepare("UPDATE submission_log SET at = at - 7200").run();
    const second = await published(7);
    const run = checker(() => passed);
    await runChecks(run.env, nowS() + 60);
    expect((run.calls[0].submission as { flagged: number }).flagged).toBe(1);
    expect(await statusOf(second.id)).toBe("verified");
    expect(await flagsOf(7)).toBe(1);
    const other = await published(8);
    const failing = checker(() => new Response("down", { status: 500 }));
    for (let attempt = 0; attempt < 5; attempt++) {
      await runChecks(failing.env, nowS() + 120 + attempt * 3600);
    }
    expect(await checkOf(other.id)).toMatchObject({ verdict: "failed" });
    expect(await flagsOf(8)).toBe(0);
  });

  it("counts a scan flagged twice once and leaves its own flag out of its recheck", async () => {
    const scan = await published(7);
    const note = { code: "no_overwrite", beatmap_id: 1, flag: true, detail: "x" };
    await runChecks(checker(() => ({ verdict: "flagged", notes: [note] })).env, nowS());
    await env.DB.prepare("UPDATE checks SET verdict = NULL, attempts = 0 WHERE submission_id = ?").bind(scan.id).run();
    const again = checker(() => ({ verdict: "flagged", notes: [note] }));
    await runChecks(again.env, nowS() + 60);
    expect((again.calls[0].submission as { flagged: number }).flagged).toBe(0);
    expect(await flagsOf(7)).toBe(1);
  });

  it("a profile or best page osu! answers in a form nobody can read counts as a failed attempt", async () => {
    const osu = fakeOsu((url) => (/^\/api\/v2\/users\/\d+\//.test(url.pathname) ? new Response("<html>", { status: 200 }) : undefined));
    try {
      for (const [osuId, need] of [
        [7, { user: true, best: false }],
        [8, { user: false, best: true }],
      ] as const) {
        const { id } = await published(osuId);
        const run = checker((body) => (body.facts ? passed : { need: { ...need, beatmap_ids: [] } }));
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          await runChecks(run.env, nowS() + osuId * 100_000 + attempt * 3600);
        }
        const row = await checkOf(id);
        expect(row, String(osuId)).toMatchObject({ attempts: 5, verdict: "failed" });
        expect(JSON.parse(row?.notes ?? "[]")[0].detail).toContain("osu!");
      }
    } finally {
      osu.restore();
    }
  });

  it("an /all answer of 500 waits without spending an attempt and the check goes on when osu! answers", async () => {
    const { id } = await published();
    let down = true;
    const osu = fakeOsu((url) =>
      /\/scores\/users\/7\/all$/.test(url.pathname) ? (down ? new Response("down", { status: 500 }) : Response.json({ scores: [] })) : undefined,
    );
    try {
      const run = checker(scoresWanted([1]));
      await runChecks(run.env, nowS());
      expect(await checkOf(id)).toMatchObject({ attempts: 0, verdict: null });
      down = false;
      await runChecks(run.env, nowS());
      expect(await checkOf(id)).toMatchObject({ verdict: "passed" });
    } finally {
      osu.restore();
    }
  });

  it("publishing again after an unpublish starts an unfinished check afresh", async () => {
    const { id, headers } = await published();
    await env.DB.prepare("UPDATE checks SET facts = ?, queued_at = 1, attempts = 3 WHERE submission_id = ?").bind(JSON.stringify({ best: [] }), id).run();
    for (const action of ["unpublish", "publish"]) {
      expect((await SELF.fetch(`https://api.test/api/v1/submissions/${id}/${action}`, { method: "POST", headers })).status).toBe(200);
    }
    const row = await env.DB.prepare("SELECT facts, queued_at, attempts FROM checks WHERE submission_id = ?")
      .bind(id)
      .first<{ facts: string | null; queued_at: number; attempts: number }>();
    expect(row).toMatchObject({ facts: null, attempts: 0 });
    expect(row?.queued_at).toBeGreaterThan(1);
  });

  it("a finished check is not run again when the scan is published again", async () => {
    const { id, headers } = await published();
    await runChecks(checker(() => passed).env, nowS());
    for (const action of ["unpublish", "publish"]) {
      await SELF.fetch(`https://api.test/api/v1/submissions/${id}/${action}`, { method: "POST", headers });
    }
    expect(await checkOf(id)).toMatchObject({ verdict: "passed" });
  });

  it("the author hears when a published scan has waited six hours for its check", async () => {
    const { id } = await published();
    const run = relay();
    await reportStalled(run.env, nowS());
    expect(run.texts).toEqual([]);
    await env.DB.prepare("UPDATE submissions SET published_at = ? WHERE id = ?").bind(nowS() - 7 * 3600, id).run();
    await reportStalled(run.env, nowS());
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("7 ч");
  });

  it("the daily cron reports stalled checks", async () => {
    const { id } = await published();
    await env.DB.prepare("UPDATE submissions SET published_at = ? WHERE id = ?").bind(nowS() - 7 * 3600, id).run();
    const github = fakeOsu((url) => (url.href === CSPROJ_URL ? new Response(csproj(FORMULA)) : undefined));
    const run = relay();
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ cron: DAILY }), run.env, ctx);
    await waitOnExecutionContext(ctx);
    github.restore();
    expect(run.texts).toHaveLength(1);
  });

  it("a failing checker waits longer before each new attempt", async () => {
    const { id } = await published();
    const run = checker(() => new Response("oops", { status: 500 }));
    const start = nowS();
    await runChecks(run.env, start);
    expect(await checkOf(id)).toMatchObject({ attempts: 1 });
    await runChecks(run.env, start + 60);
    expect(await checkOf(id)).toMatchObject({ attempts: 1 });
    await runChecks(run.env, start + 120);
    expect(await checkOf(id)).toMatchObject({ attempts: 2 });
    await runChecks(run.env, start + 120 + 180);
    expect(await checkOf(id)).toMatchObject({ attempts: 2 });
    await runChecks(run.env, start + 120 + 240);
    expect(await checkOf(id)).toMatchObject({ attempts: 3 });
  });

  it("a failed check on a submission already decided by hand stays out of the daily report", async () => {
    const { id } = await published();
    await env.DB.prepare("UPDATE checks SET verdict = 'failed' WHERE submission_id = ?").bind(id).run();
    await env.DB.prepare("UPDATE submissions SET status = 'hidden' WHERE id = ?").bind(id).run();
    const run = relay();
    await reportStalled(run.env, nowS());
    expect(run.texts).toEqual([]);
  });

  it("the daily report also names the checks that failed", async () => {
    const { id } = await published();
    await env.DB.prepare("UPDATE checks SET verdict = 'failed' WHERE submission_id = ?").bind(id).run();
    const run = relay();
    await reportStalled(run.env, nowS());
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("не удалась");
  });
});
