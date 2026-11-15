import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createSession } from "../src/auth";
import { bearer, scanOf } from "./helpers";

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

  it("takes one new scan an hour per account", async () => {
    const headers = await bearer(7);
    expect((await submit(headers, sent(scanOf(7)))).status).toBe(201);
    const second = await submit(headers, sent(scanOf(7, { made_at: 1_800_000_100 })));
    expect(second.status).toBe(429);
    const body = await second.json<{ error: string; retry_after: number }>();
    expect(body.error).toBe("one_per_hour");
    expect(body.retry_after).toBeGreaterThan(3500);
    expect(body.retry_after).toBeLessThanOrEqual(3600);
    expect((await submit(await bearer(8), sent(scanOf(8)))).status).toBe(201);
    expect((await submit(headers, sent(scanOf(7)))).status).toBe(200);
    await env.DB.prepare("UPDATE submissions SET created_at = created_at - 3601 WHERE osu_id = 7").run();
    expect((await submit(headers, sent(scanOf(7, { made_at: 1_800_000_100 })))).status).toBe(201);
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
        for (let i = 0; i < 33; i++) {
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

  it("needs a bearer session", async () => {
    const web = await createSession(env.DB, 7, "web", nowS());
    const strangers: Record<string, string>[] = [{}, { authorization: "Bearer unknown" }, { cookie: `lost_scores_session=${web}` }];
    for (const headers of strangers) {
      const response = await submit(headers, sent(scanOf(7)));
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "login_required" });
    }
  });
});
