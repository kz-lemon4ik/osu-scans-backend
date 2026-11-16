import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { budgetOf, costOf, usageOf, warn } from "../src/budget";
import { saveAccount } from "../src/auth";
import type { Env } from "../src/env";
import { bearer, scanOf } from "./helpers";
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
  await env.DB.prepare("UPDATE submission_clock SET last_at = last_at - 7200 WHERE osu_id = ?").bind(osuId).run();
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

function relay(ok = true) {
  const texts: string[] = [];
  const fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.headers.get("x-notify-secret")).toBe(env.NOTIFY_SECRET);
      texts.push((await request.json<{ text: string }>()).text);
      return ok ? Response.json({ ok: true }) : Response.json({ ok: false }, { status: 502 });
    },
  } as unknown as Fetcher;
  return { texts, env: { ...env, TGBOT: fetcher } as Env };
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

  it("the author hears at 10 GB, at every new dollar and at 80% of the budget, once each", async () => {
    const run = relay();
    await warn(run.env, nowS());
    expect(run.texts).toEqual([]);
    await stored(10.5e9);
    await warn(run.env, nowS());
    await warn(run.env, nowS());
    expect(run.texts).toHaveLength(1);
    expect(run.texts[0]).toContain("10 ГБ");
    await stored(150e9);
    await warn(run.env, nowS());
    expect(run.texts).toHaveLength(2);
    expect(run.texts[1]).toContain("2 $");
    await stored(280e9);
    await warn(run.env, nowS());
    expect(run.texts).toHaveLength(3);
    expect(run.texts[2]).toContain("4 $");
    expect(run.texts[2]).toContain("80%");
    await warn(run.env, nowS());
    expect(run.texts).toHaveLength(3);
  });

  it("an alert the relay did not take is sent again later", async () => {
    await stored(10.5e9);
    const down = relay(false);
    await warn(down.env, nowS());
    expect(down.texts).toHaveLength(1);
    const up = relay();
    await warn(up.env, nowS());
    expect(up.texts).toHaveLength(1);
    await warn(up.env, nowS());
    expect(up.texts).toHaveLength(1);
  });
});
