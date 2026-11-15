import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("status", () => {
  it("reports an empty queue and the rate", async () => {
    const response = await SELF.fetch("https://api.test/api/v1/status");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queue: { maps: 0, scans: 0 }, rate_per_minute: 60 });
  });

  it("answers 404 for an unknown path", async () => {
    const response = await SELF.fetch("https://api.test/api/v1/nothing");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("answers 405 for a POST to the status", async () => {
    const response = await SELF.fetch("https://api.test/api/v1/status", { method: "POST" });
    expect(response.status).toBe(405);
  });
});
