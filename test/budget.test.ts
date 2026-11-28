import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { budgetOf, costOf, usageOf, warn } from "../src/budget";
import { saveAccount } from "../src/auth";
import { attach } from "../src/replays";
import { keyOf } from "../src/scans";
import { submit } from "../src/submissions";
import type { Env } from "../src/env";
import { bearer, relay, scanOf } from "./helpers";
import { replayBytes, replayParts } from "./osr-builder";

interface Sent {
  id: string;
  headers: Record<string, string>;
}

const nowS = () => Math.floor(Date.now() / 1000);
const month = () => new Date().toISOString().slice(0, 7);
const file = replayBytes(replayParts());

async function submitted(osuId = 7, made_at = 1_790_000_000): Promise<Sent> {
  await saveAccount(env.DB, { id: osuId, username: "Synthetic", previous_usernames: [] }, nowS());
  await env.DB.prepare("UPDATE submission_log SET at = at - 7200 WHERE osu_id = ?").bind(osuId).run();
  const headers = await bearer(osuId);
  const response = await SELF.fetch("https://api.test/api/v1/submissions", {
    method: "POST",
    headers,
    body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(osuId, { made_at }) }),
  });
  return { id: (await response.json<{ id: string }>()).id, headers };
}

function put({ id, headers }: Sent, body: Uint8Array): Promise<Response> {
  return SELF.fetch(`https://api.test/api/v1/submissions/${id}/replays/0`, { method: "PUT", headers, body });
}

async function puts(count: number): Promise<void> {
  await env.DB.prepare("INSERT INTO storage_usage (month, class_a) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET class_a = excluded.class_a")
    .bind(month(), count)
    .run();
}

async function stored(bytes: number): Promise<void> {
  await env.DB.prepare("INSERT INTO replays (sha256, size, created_at) VALUES (?, ?, 1) ON CONFLICT(sha256) DO UPDATE SET size = excluded.size")
    .bind("b".repeat(64), bytes)
    .run();
}

async function warned(target: Env): Promise<void> {
  const ctx = createExecutionContext();
  await warn(target, nowS(), ctx);
  await waitOnExecutionContext(ctx);
}

function putRequest({ id, headers }: Sent, body: Uint8Array): Request {
  return new Request(`https://api.test/api/v1/submissions/${id}/replays/0`, { method: "PUT", headers, body });
}

function hanging(): Env {
  return { ...env, TGBOT: { fetch: () => new Promise<Response>(() => {}) } as unknown as Fetcher } as Env;
}


describe("the replay budget", () => {
  it("costs nothing within R2's free room and reads its budget", () => {
    expect(costOf(10e9, 1_000_000)).toBe(0);
    expect(costOf(110e9, 1_000_000)).toBeCloseTo(1.5);
    expect(costOf(0, 2_000_000)).toBeCloseTo(4.5);
    expect(budgetOf(env)).toBe(5);
    for (const value of [undefined, "", "0", "-1", "x"]) {
      expect(() => budgetOf({ ...env, REPLAY_BUDGET_USD: value } as unknown as Env), String(value)).toThrow();
    }
  });

  it("uploads pause at the budget and go on when it allows", async () => {
    const sent = await submitted();
    await puts(2_200_000);
    const paused = await put(sent, file);
    expect(paused.status).toBe(503);
    expect(await paused.json()).toEqual({ error: "replays_paused", retry_after: 3600 });
    expect((await env.SUBMISSIONS.list({ prefix: "replays/" })).objects).toHaveLength(0);
    await puts(0);
    expect((await put(sent, file)).status).toBe(200);
  });

  it("a file already stored is still linked at the budget", async () => {
    expect((await put(await submitted(7), file)).status).toBe(200);
    await puts(2_200_000);
    expect((await put(await submitted(7, 1_790_000_100), file)).status).toBe(200);
  });

  it("puts of scans and replays are counted for the month", async () => {
    const sent = await submitted();
    await put(sent, file);
    await put(sent, file);
    expect((await usageOf(env, nowS())).classA).toBe(2);
  });

  it("deleting files lowers the stored bytes", async () => {
    const sent = await submitted();
    const scan = (await usageOf(env, nowS())).bytes;
    await put(sent, file);
    expect((await usageOf(env, nowS())).bytes).toBe(scan + file.length);
    await SELF.fetch(`https://api.test/api/v1/submissions/${sent.id}`, { method: "DELETE", headers: sent.headers });
    expect((await usageOf(env, nowS())).bytes).toBe(0);
  });

  it("keeps the stored bytes as a running total that saves, uploads and deletes move", async () => {
    const totals = async () =>
      env.DB.prepare(
        "SELECT (SELECT bytes FROM storage_total) AS total, (SELECT COALESCE(SUM(size), 0) FROM replays) + (SELECT COALESCE(SUM(size), 0) FROM submissions) AS summed",
      ).first<{ total: number; summed: number }>();
    const sent = await submitted();
    const saved = await totals();
    expect(saved?.total).toBeGreaterThan(0);
    expect(saved?.total).toBe(saved?.summed);
    await put(sent, file);
    const uploaded = await totals();
    expect(uploaded?.total).toBe((saved?.total ?? 0) + file.length);
    await SELF.fetch(`https://api.test/api/v1/submissions/${sent.id}`, { method: "DELETE", headers: sent.headers });
    expect(await totals()).toEqual({ total: 0, summed: 0 });
  });

  it("pauses uploads by the running total, not by adding up the tables", async () => {
    const sent = await submitted();
    await env.DB.prepare("UPDATE storage_total SET bytes = ?").bind(1e13).run();
    expect((await put(sent, file)).status).toBe(503);
  });

  it("the author hears at 10 GB, at every new dollar and at 80% of the budget, once each", async () => {
    const run = relay();
    await warned(run.env);
    expect(run.texts).toEqual([]);
    await stored(10.5e9);
    await warned(run.env);
    await warned(run.env);
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("10 ГБ");
    await stored(150e9);
    await warned(run.env);
    expect(run.texts).toHaveLength(2);
    expect(run.texts[1]).toContain("2 $");
    await stored(280e9);
    await warned(run.env);
    expect(run.texts).toHaveLength(3);
    expect(run.texts[2]).toContain("4 $");
    expect(run.texts[2]).toContain("80%");
    await warned(run.env);
    expect(run.texts).toHaveLength(3);
  });

  it("the pause notice says both replay and picture uploads wait", async () => {
    const run = relay();
    await stored(400e9);
    const ctx = createExecutionContext();
    await warn(run.env, nowS(), ctx, true);
    await waitOnExecutionContext(ctx);
    const pause = run.texts.find((text) => text.includes("на паузе"));
    expect(pause).toBeDefined();
    expect(pause).toContain("картинок");
  });

  it("an alert the relay did not take is sent again later", async () => {
    await stored(10.5e9);
    const down = relay(false);
    await warned(down.env);
    expect(down.texts).toHaveLength(1);
    const up = relay();
    await warned(up.env);
    expect(up.texts).toHaveLength(1);
    await warned(up.env);
    expect(up.texts).toHaveLength(1);
  });

  it("the author hears once when replay uploads pause at the budget", async () => {
    const sent = await submitted();
    await stored(345e9);
    const run = relay();
    for (const _ of [1, 2]) {
      const ctx = createExecutionContext();
      const paused = await attach(putRequest(sent, file), run.env, nowS(), sent.id, 0, ctx);
      await waitOnExecutionContext(ctx);
      expect(paused.status).toBe(503);
    }
    expect(run.texts.filter((text) => text.includes("на паузе"))).toHaveLength(1);
  });

  it("an upload does not wait for the relay", async () => {
    const sent = await submitted();
    await stored(10.5e9);
    const uploaded = await attach(putRequest(sent, file), hanging(), nowS(), sent.id, 0, createExecutionContext());
    expect(uploaded.status).toBe(200);
  });

  it("a new scan does not wait for the relay", async () => {
    const sent = await submitted();
    await stored(10.5e9);
    await env.DB.prepare("UPDATE submission_log SET at = at - 7200 WHERE osu_id = 7").run();
    const request = new Request("https://api.test/api/v1/submissions", {
      method: "POST",
      headers: sent.headers,
      body: JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(7, { made_at: 1_790_000_500 }) }),
    });
    expect((await submit(request, hanging(), nowS(), createExecutionContext())).status).toBe(201);
  });

  it("a scan counts toward the budget at the size R2 keeps", async () => {
    const sent = await submitted();
    const row = await env.DB.prepare("SELECT size FROM submissions WHERE id = ?").bind(sent.id).first<{ size: number }>();
    expect(row?.size).toBe((await env.SUBMISSIONS.head(keyOf(sent.id)))?.size);
  });
});
