import { SELF, createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSession } from "../src/auth";
import type { Env } from "../src/env";
import { removeOwn, submit as handle } from "../src/submissions";
import { bearer, lostRow, scanOf } from "./helpers";

const nowS = () => Math.floor(Date.now() / 1000);

function submit(headers: Record<string, string>, body: unknown): Promise<Response> {
  return SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function sent(scan: unknown) {
  return { app: "0.7.27", formula: "2026.1026.0", scan };
}

async function rows(): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS count FROM submissions").first<{ count: number }>())?.count ?? 0;
}

async function stored(): Promise<number> {
  return (await env.SUBMISSIONS.list({ prefix: "submissions/" })).objects.length;
}

async function gunzip(object: R2ObjectBody): Promise<unknown> {
  return JSON.parse(await new Response(object.body.pipeThrough(new DecompressionStream("gzip"))).text());
}

describe("submissions", () => {
  it("stores a scan privately with its summary", async () => {
    const scan = scanOf(7);
    const response = await submit(await bearer(7), sent(scan));
    expect(response.status).toBe(201);
    const answer = await response.json<{ id: string }>();
    expect(answer).toEqual({ id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), visibility: "private", status: "unverified" });
    const row = await env.DB.prepare("SELECT * FROM submissions WHERE id = ?").bind(answer.id).first();
    expect(row).toMatchObject({
      osu_id: 7,
      made_at: scan.made_at,
      visibility: "private",
      status: "unverified",
      published_at: null,
      current_pp: 1000,
      potential_pp: 1054.5,
      lost_pp: 54.5,
      global_rank: 12345,
      lost_total: 2,
      lost_ranked: 2,
      app: "0.7.27",
      formula: "2026.1026.0",
    });
    const object = await env.SUBMISSIONS.get(`submissions/${answer.id}.json.gz`);
    expect(object).not.toBeNull();
    expect(await gunzip(object as R2ObjectBody)).toEqual(scan);
  });

  it("returns the same submission for the same scan", async () => {
    const headers = await bearer(7);
    const first = await (await submit(headers, sent(scanOf(7)))).json<{ id: string }>();
    const again = await submit(headers, sent(scanOf(7)));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id: first.id, visibility: "private", status: "unverified" });
    expect(await rows()).toBe(1);
    expect(await stored()).toBe(1);
  });

  it("refuses a scan of another player", async () => {
    const response = await submit(await bearer(7), sent(scanOf(8)));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "not_your_scan" });
    expect(await rows()).toBe(0);
    expect(await stored()).toBe(0);
  });

  it("takes up to five new scans an hour per account", async () => {
    const headers = await bearer(7);
    for (let made = 0; made < 5; made++) {
      expect((await submit(headers, sent(scanOf(7, { made_at: 1_790_000_000 + made })))).status).toBe(201);
    }
    const sixth = await submit(headers, sent(scanOf(7, { made_at: 1_790_000_100 })));
    expect(sixth.status).toBe(429);
    const body = await sixth.json<{ error: string; retry_after: number }>();
    expect(body.error).toBe("hourly_limit");
    expect(body.retry_after).toBeGreaterThan(3500);
    expect(body.retry_after).toBeLessThanOrEqual(3600);
    expect((await submit(await bearer(8), sent(scanOf(8)))).status).toBe(201);
    expect((await submit(headers, sent(scanOf(7, { made_at: 1_790_000_000 })))).status).toBe(200);
    await env.DB.prepare("UPDATE submission_log SET at = at - 3601 WHERE rowid = (SELECT MIN(rowid) FROM submission_log WHERE osu_id = 7)").run();
    expect((await submit(headers, sent(scanOf(7, { made_at: 1_790_000_100 })))).status).toBe(201);
    expect((await submit(headers, sent(scanOf(7, { made_at: 1_790_000_200 })))).status).toBe(429);
  });

  it("a deleted scan keeps its place in the hourly limit", async () => {
    const headers = await bearer(7);
    const ids: string[] = [];
    for (let made = 0; made < 5; made++) {
      const answer = await submit(headers, sent(scanOf(7, { made_at: 1_790_000_000 + made })));
      ids.push((await answer.json<{ id: string }>()).id);
    }
    expect((await remove(headers, ids[0])).status).toBe(204);
    expect((await submit(headers, sent(scanOf(7, { made_at: 1_790_000_100 })))).status).toBe(429);
  });

  it("lets only five of several scans sent at once through", async () => {
    const headers = await bearer(7);
    const answers = await Promise.all(
      [0, 1, 2, 3, 4, 5, 6].map((made) => submit(headers, sent(scanOf(7, { made_at: 1_790_000_000 + made * 100 })))),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 201, 201, 201, 201, 429, 429]);
    expect(await rows()).toBe(5);
    expect(await stored()).toBe(5);
  });

  it("rejects bad or huge bodies", async () => {
    const headers = await bearer(7);
    const bad: unknown[] = [
      "not json",
      { app: "0.7.27", formula: "2026.1026.0" },
      sent(scanOf(7, { version: 2 })),
      sent(scanOf(7, { lost: "rows" })),
      sent(scanOf(7, { lost_total: -1 })),
      sent(scanOf(7, { made_at: "today" })),
      sent(scanOf(7, { potential: { current_pp: "1000", potential_pp: 1054.5 } })),
      { app: 5, formula: "2026.1026.0", scan: scanOf(7) },
    ];
    for (const body of bad) {
      expect((await submit(headers, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 65; i++) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const huge = await SELF.fetch("https://api.test/api/v1/submissions", {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(huge.status).toBe(400);
    expect(await rows()).toBe(0);
  });

  it("takes a scan of up to 4 MiB, such as one with thousands of uncounted plays", async () => {
    const headers = await bearer(7);
    const extra = { ...lostRow(1), place: 1, weight: 0, weighted: 0, lost: false, kept_pp: null, status: "graveyard", extra: "unranked" };
    const extras = Array.from({ length: 6500 }, (_, index) => ({ ...extra, place: index + 1, beatmap_id: index + 1 }));
    const body = sent(scanOf(7, { potential: { ...scanOf(7).potential, extras } }));
    const size = new TextEncoder().encode(JSON.stringify(body)).length;
    expect(size).toBeGreaterThan(2 * 1024 * 1024);
    expect(size).toBeLessThan(4 * 1024 * 1024);
    expect((await submit(headers, body)).status).toBe(201);
  });

  it("refuses online top rows with broken fields", async () => {
    const headers = await bearer(7);
    const row = { place: 1, pp: 190, weight: 1, weighted: 190, beatmap_id: 1 };
    for (const online of [[{ ...row, place: 0 }], [{ ...row, pp: "190" }], [{ ...row, title: "x".repeat(5000) }], [{ ...row, mods: "hdhr" }], ["row"]]) {
      const body = sent(scanOf(7, { potential: { ...scanOf(7).potential, online } }));
      expect((await submit(headers, body)).status, JSON.stringify(online).slice(0, 60)).toBe(400);
    }
  });

  it("needs a bearer session", async () => {
    const web = await createSession(env.DB, 7, "web", nowS());
    const strangers: Record<string, string>[] = [{}, { authorization: "Bearer unknown" }, { cookie: `__Host-lost_scores_session=${web}` }];
    for (const headers of strangers) {
      const response = await submit(headers, sent(scanOf(7)));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "login_required" });
    }
  });
});

function act(headers: Record<string, string>, id: string, action: "publish" | "unpublish"): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/submissions/${id}/${action}`, { method: "POST", headers });
}

function remove(headers: Record<string, string>, id: string): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers });
}

async function created(headers: Record<string, string>, scan: unknown): Promise<string> {
  const response = await submit(headers, sent(scan));
  expect(response.status).toBe(201);
  return (await response.json<{ id: string }>()).id;
}

describe("owner actions", () => {
  it("publishing and unpublishing change only the owner's submission", async () => {
    const owner = await bearer(7);
    const id = await created(owner, scanOf(7));
    expect((await act({}, id, "publish")).status).toBe(401);
    const stranger = await act(await bearer(8), id, "publish");
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "not_found" });
    const published = await act(owner, id, "publish");
    expect(published.status).toBe(200);
    expect(await published.json()).toEqual({ id, visibility: "public", status: "unverified" });
    const row = await env.DB.prepare("SELECT published_at FROM submissions WHERE id = ?").bind(id).first<{ published_at: number }>();
    expect(row?.published_at).toBeGreaterThan(0);
    expect(await (await act(owner, id, "unpublish")).json()).toEqual({ id, visibility: "private", status: "unverified" });
  });

  it("publishing keeps a status set by moderation", async () => {
    const owner = await bearer(7);
    const id = await created(owner, scanOf(7));
    await env.DB.prepare("UPDATE submissions SET status = 'hidden' WHERE id = ?").bind(id).run();
    expect(await (await act(owner, id, "publish")).json()).toEqual({ id, visibility: "public", status: "hidden" });
  });

  it("publishing needs a Potential Top", async () => {
    const owner = await bearer(7);
    const id = await created(owner, scanOf(7, { potential: null }));
    const response = await act(owner, id, "publish");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "no_potential_top" });
  });

  it("delete removes the row and the stored scan", async () => {
    const owner = await bearer(7);
    const id = await created(owner, scanOf(7));
    expect((await remove(await bearer(8), id)).status).toBe(404);
    expect((await remove(owner, id)).status).toBe(204);
    expect(await rows()).toBe(0);
    expect(await stored()).toBe(0);
    expect((await remove(owner, id)).status).toBe(404);
  });

  it("the own list shows private and public scans newest first", async () => {
    const owner = await bearer(7);
    const older = await created(owner, scanOf(7));
    await env.DB.prepare("UPDATE submissions SET created_at = created_at - 7200").run();
    await env.DB.prepare("UPDATE submission_log SET at = at - 7200").run();
    const newer = await created(owner, scanOf(7, { made_at: 1_790_000_100, potential: null }));
    await act(owner, older, "publish");
    const response = await SELF.fetch("https://api.test/api/v1/submissions", { headers: owner });
    expect(response.status).toBe(200);
    const list = await response.json<Record<string, unknown>[]>();
    expect(list.map((item) => item.id)).toEqual([newer, older]);
    expect(list[1]).toEqual({
      id: older,
      made_at: 1_790_000_000,
      created_at: expect.any(Number),
      visibility: "public",
      status: "unverified",
      current_pp: 1000,
      potential_pp: 1054.5,
      lost_pp: 54.5,
      lost_total: 2,
      lost_ranked: 2,
    });
    expect(list[0]).toMatchObject({ visibility: "private", lost_pp: null });
    expect(await (await SELF.fetch("https://api.test/api/v1/submissions", { headers: await bearer(8) })).json()).toEqual([]);
    expect((await SELF.fetch("https://api.test/api/v1/submissions")).status).toBe(401);
  });
});

function bucketWith(changes: Partial<Record<"put" | "delete", (...args: never[]) => Promise<unknown>>>): R2Bucket {
  return {
    put: (...args: Parameters<R2Bucket["put"]>) => env.SUBMISSIONS.put(...args),
    get: (...args: Parameters<R2Bucket["get"]>) => env.SUBMISSIONS.get(...args),
    delete: (...args: Parameters<R2Bucket["delete"]>) => env.SUBMISSIONS.delete(...args),
    list: (...args: Parameters<R2Bucket["list"]>) => env.SUBMISSIONS.list(...args),
    ...changes,
  } as unknown as R2Bucket;
}

describe("submission safety", () => {
  it("rejects scans with broken rows or numbers", async () => {
    const headers = await bearer(7);
    const row = lostRow(1);
    const broken: Record<string, unknown>[] = [
      { made_at: 9_000_000_000_000 },
      { made_at: nowS() + 2 * 86_400 },
      { made_at: 1_000_000_000 },
      { player_id: 2 ** 40 },
      { lost: [null] },
      { lost: ["row"] },
      { lost: [{ ...row, unix_time: 1e14 }] },
      { lost: [{ ...row, hits: null }] },
      { lost: [{ ...row, title: 5 }] },
      { lost: [{ ...row, pp: -1 }] },
      { lost: [{ ...row, beatmap_id: 1.5 }] },
      { lost_total: 1e300 },
      { lost_ranked: 1e300 },
      { potential: { current_pp: 1000, potential_pp: 1054.5, global_rank: 1e19 } },
      { potential: { current_pp: 1000, potential_pp: 900, global_rank: 1 } },
      { potential: { current_pp: 1e300, potential_pp: 1e300, global_rank: 1 } },
    ];
    for (const overrides of broken) {
      const response = await submit(headers, sent(scanOf(7, overrides)));
      expect(response.status, JSON.stringify(overrides)).toBe(400);
    }
    expect(await rows()).toBe(0);
    expect(await stored()).toBe(0);
  });

  it("rejects plays without whole scores, combo and hits or with a malformed map hash", async () => {
    const headers = await bearer(7);
    const row = lostRow(1);
    const broken: Record<string, unknown>[] = [
      { ...row, score: "900000" },
      { ...row, score: 1.5 },
      { ...row, kept_score: null },
      { ...row, max_combo: -1 },
      { ...row, hits: { n100: 10, n50: 1, misses: 2 } },
      { ...row, beatmap_md5: "XYZ" },
      { ...row, beatmap_md5: "0".repeat(31) },
      { ...row, kept_pp: -100_000 },
      { ...row, kept_pp: "150" },
      { ...row, kept_pp: 2e6 },
      { ...row, counted_pp: -100_000 },
      { ...row, counted_pp: "181" },
      { ...row, counted_pp: 2e6 },
    ];
    for (const bad of broken) {
      const response = await submit(headers, sent(scanOf(7, { lost: [bad] })));
      expect(response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await rows()).toBe(0);
  });

  it("rejects plays whose grade, map status or mods are not osu! values", async () => {
    const headers = await bearer(7);
    const row = lostRow(1);
    const broken: Record<string, unknown>[] = [
      { ...row, grade: "<img src=x onerror=alert(1)>" },
      { ...row, grade: "SS" },
      { ...row, status: "<b>ranked</b>" },
      { ...row, mods: "HD<script>" },
      { ...row, mods: "HDD" },
    ];
    for (const bad of broken) {
      const response = await submit(headers, sent(scanOf(7, { lost: [bad] })));
      expect(response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(await rows()).toBe(0);
  });

  it("accepts plays whose kept and counted pp are missing, empty or plain amounts", async () => {
    const lost = [{ ...lostRow(1), counted_pp: 181 }, { ...lostRow(2), kept_pp: null, counted_pp: null }, (({ kept_pp: _kept, ...row }) => row)(lostRow(3))];
    const response = await submit(await bearer(7), sent(scanOf(7, { lost, lost_total: lost.length, lost_ranked: lost.length })));
    expect(response.status).toBe(201);
  });

  it("accepts every osu! grade, map status and a play without mods", async () => {
    const grades = ["XH", "X", "SH", "S", "A", "B", "C", "D"];
    const statuses = ["ranked", "approved", "qualified", "loved", "pending", "wip", "graveyard", "unknown"];
    const lost = grades.map((grade, index) => ({ ...lostRow(index + 1), grade, status: statuses[index], mods: index === 0 ? "" : "HDV2" }));
    const response = await submit(await bearer(7), sent(scanOf(7, { lost, lost_total: lost.length, lost_ranked: 2 })));
    expect(response.status).toBe(201);
  });

  it("rejects a Potential Top that is too long or holds rows it cannot show", async () => {
    const headers = await bearer(7);
    const good = { ...lostRow(1), place: 1, weight: 1, weighted: 201, lost: true, kept_pp: 150 };
    const base = scanOf(7).potential;
    const broken: Record<string, unknown>[] = [
      { ...base, rows: Array.from({ length: 201 }, (_, index) => ({ ...good, place: Math.min(index + 1, 200) })) },
      { ...base, rows: [{ ...good, grade: "<b>" }] },
      { ...base, rows: [{ ...good, title: "x".repeat(600) }] },
      { ...base, rows: [{ ...good, place: 0 }] },
      { ...base, rows: [{ ...good, weight: 2 }] },
      { ...base, rows: [{ ...good, lost: "yes" }] },
      { ...base, rows: "many" },
      { ...base, online: Array.from({ length: 201 }, () => ({})) },
      { ...base, current_accuracy: 101 },
      { ...base, lost_in_top: -1 },
    ];
    for (const potential of broken) {
      const response = await submit(headers, sent(scanOf(7, { potential })));
      expect(response.status, JSON.stringify(potential).slice(0, 120)).toBe(400);
    }
    expect(await rows()).toBe(0);
  });

  it("accepts a full Potential Top of two hundred plays", async () => {
    const top = Array.from({ length: 200 }, (_, index) => ({
      ...lostRow(index + 1),
      place: index + 1,
      weight: 0.95 ** index,
      weighted: (200 + index) * 0.95 ** index,
      lost: index % 3 === 0,
      kept_pp: index % 3 === 0 ? 150 : null,
    }));
    const response = await submit(await bearer(7), sent(scanOf(7, { potential: { ...scanOf(7).potential, rows: top } })));
    expect(response.status).toBe(201);
  });

  it("keeps no row for a scan that is not stored yet", async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bucket = bucketWith({
      put: async (...args: never[]) => {
        await released;
        return env.SUBMISSIONS.put(...(args as unknown as Parameters<R2Bucket["put"]>));
      },
    });
    const request = new Request("https://api.test/api/v1/submissions", {
      method: "POST",
      headers: await bearer(7),
      body: JSON.stringify(sent(scanOf(7))),
    });
    const pending = handle(request, { ...env, SUBMISSIONS: bucket } as Env, nowS(), createExecutionContext());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await rows()).toBe(0);
    release();
    expect((await pending).status).toBe(201);
    expect(await rows()).toBe(1);
    expect(await stored()).toBe(1);
  });

  it("a delete that cannot remove the stored scan keeps the submission, private", async () => {
    const owner = await bearer(7);
    const id = await created(owner, scanOf(7));
    expect((await act(owner, id, "publish")).status).toBe(200);
    const bucket = bucketWith({
      delete: async () => {
        throw new Error("storage down");
      },
    });
    const request = new Request(`https://api.test/api/v1/submissions/${id}`, { method: "DELETE", headers: owner });
    await expect(removeOwn(request, { ...env, SUBMISSIONS: bucket } as Env, nowS(), id)).rejects.toThrow("storage down");
    expect(await rows()).toBe(1);
    expect(await stored()).toBe(1);
    const row = await env.DB.prepare("SELECT visibility FROM submissions WHERE id = ?").bind(id).first<{ visibility: string }>();
    expect(row?.visibility).toBe("private");
    expect((await remove(owner, id)).status).toBe(204);
    expect(await rows()).toBe(0);
    expect(await stored()).toBe(0);
  });
});
