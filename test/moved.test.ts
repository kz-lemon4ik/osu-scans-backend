import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bearer, scanOf } from "./helpers";

interface Answer {
  status: number;
  location: string | null;
  body: unknown;
}

async function ask(url: string, method = "GET", headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  const response = await SELF.fetch(url, { method, redirect: "manual", headers, body });
  const text = await response.text();
  return { status: response.status, location: response.headers.get("location"), body: text.startsWith("{") ? JSON.parse(text) : text };
}

describe("the earlier addresses", () => {
  it("lead a visitor to the same path at the new one", async () => {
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

  it("answer a program that is logged in as they did, since a redirect would lose its login", async () => {
    const headers = await bearer(7);
    const at = (host: string, path: string, method: string, body?: string) => ask(`https://${host}${path}`, method, { ...headers, "content-type": "application/json" }, body);
    const sent = await at("moved.test", "/api/v1/submissions", "POST", JSON.stringify({ app: "0.7.27", formula: "2026.1026.0", scan: scanOf(7) }));
    expect(sent.status).toBe(201);
    for (const [path, method, body] of [
      ["/api/v1/maps", "POST", JSON.stringify({ ids: [], md5s: [] })],
      ["/api/v1/submissions", "GET", undefined],
      ["/api/v1/terms", "POST", JSON.stringify({ version: "2026-01-01" })],
    ] as const) {
      const here = await at("moved.test", path, method, body);
      const there = await at("site.test", path, method, body);
      expect(here, `${method} ${path}`).toEqual(there);
      expect(here.status, `${method} ${path}`).toBeLessThan(300);
    }
  });

  it("let a program without a login send what a redirect would turn into an empty request", async () => {
    expect(await ask("https://moved.test/api/v1/auth/token", "POST", { "content-type": "application/json" }, "{}")).toEqual(await ask("https://site.test/api/v1/auth/token", "POST", { "content-type": "application/json" }, "{}"));
    expect((await ask("https://moved.test/api/v1/submissions", "POST", {}, "x")).status).toBe(401);
  });

  it("keep the address of pictures and replays apart from the API", async () => {
    const picture = "https://moved-replays.test/i/7/badge-0123456789ab.webp";
    expect(await ask(picture, "GET", await bearer(7))).toMatchObject({ status: 301, location: "https://replays.test/i/7/badge-0123456789ab.webp" });
    for (const [url, method] of [
      [picture, "POST"],
      ["https://moved-replays.test/api/v1/submissions", "POST"],
      ["https://moved-replays.test/api/v1/images", "DELETE"],
    ]) {
      expect(await ask(url, method, await bearer(7), method === "POST" ? "{}" : undefined), `${method} ${url}`).toMatchObject({ status: 404, location: null, body: { error: "not_found" } });
    }
  });

  it("are nothing to the hosts in use", async () => {
    expect((await ask("https://api.test/api/submissions/list")).status).toBe(200);
    expect((await ask("https://site.test/api/submissions/list")).status).toBe(200);
    expect((await ask("https://moved.test.evil.test/api/submissions/list")).status).toBe(200);
  });
});
