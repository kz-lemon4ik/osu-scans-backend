import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function ask(url: string, method = "GET"): Promise<{ status: number; location: string | null; body: unknown }> {
  const response = await SELF.fetch(url, { method, redirect: "manual", ...(method === "POST" || method === "PUT" ? { body: "x" } : {}) });
  const text = await response.text();
  return { status: response.status, location: response.headers.get("location"), body: text.startsWith("{") ? JSON.parse(text) : text };
}

describe("the earlier addresses", () => {
  it("lead to the same path at the new one", async () => {
    for (const [from, to] of [
      ["https://moved.test/api/submissions/list?limit=5", "https://site.test/api/submissions/list?limit=5"],
      ["https://moved.test/dl/latest.json", "https://site.test/dl/latest.json"],
      ["https://moved.test/api/v1/auth/start?challenge=abc&port=1", "https://site.test/api/v1/auth/start?challenge=abc&port=1"],
      ["https://moved-replays.test/i/7/badge-0123456789ab.webp?download", "https://replays.test/i/7/badge-0123456789ab.webp?download"],
      ["https://moved-replays.test/api/v1/replays/" + "a".repeat(64), "https://replays.test/api/v1/replays/" + "a".repeat(64)],
    ]) {
      for (const method of ["GET", "HEAD"]) {
        expect(await ask(from, method), `${method} ${from}`).toMatchObject({ status: 301, location: to });
      }
    }
  });

  it("tell a program that sends something that the server has moved", async () => {
    for (const [url, method] of [
      ["https://moved.test/api/v1/submissions", "POST"],
      ["https://moved.test/api/v1/images/badge", "PUT"],
      ["https://moved.test/api/v1/images", "DELETE"],
      ["https://moved-replays.test/i/7/badge-0123456789ab.webp", "POST"],
    ]) {
      expect(await ask(url, method), `${method} ${url}`).toMatchObject({ status: 410, location: null, body: { error: "moved", to: url.includes("replays") ? "https://replays.test" : "https://site.test" } });
    }
  });

  it("are nothing to the hosts in use", async () => {
    expect((await ask("https://api.test/api/submissions/list")).status).toBe(200);
    expect((await ask("https://site.test/api/submissions/list")).status).toBe(200);
    expect((await ask("https://moved.test.evil.test/api/submissions/list")).status).toBe(200);
  });
});
