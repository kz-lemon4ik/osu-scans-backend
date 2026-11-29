import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { saveAccount } from "../src/auth";
import type { Env } from "../src/env";
import { bearer } from "./helpers";

const db = (env as unknown as Env).DB;
const URL = "https://api.test/api/v1/terms";

async function login(osuId: number): Promise<Record<string, string>> {
  await saveAccount(db, { id: osuId, username: `Synthetic${osuId}`, previous_usernames: [] }, Math.floor(Date.now() / 1000));
  return bearer(osuId);
}

function agree(headers: Record<string, string>, body: unknown): Promise<Response> {
  return SELF.fetch(URL, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

const rows = (osuId: number) =>
  db.prepare("SELECT version, agreed_at FROM terms WHERE osu_id = ?").bind(osuId).all<{ version: string; agreed_at: number }>().then((found) => found.results);

describe("agreement to the terms", () => {
  it("keeps which version a player agreed to and when", async () => {
    const headers = await login(901);
    const before = Math.floor(Date.now() / 1000);
    expect((await agree(headers, { version: "2026-11-01" })).status).toBe(204);
    const [row] = await rows(901);
    expect(row.version).toBe("2026-11-01");
    expect(row.agreed_at).toBeGreaterThanOrEqual(before);
  });

  it("keeps the first moment when the same version comes again", async () => {
    const headers = await login(902);
    await db.prepare("INSERT INTO terms (osu_id, version, agreed_at) VALUES (902, '2026-11-01', 5)").run();
    expect((await agree(headers, { version: "2026-11-01" })).status).toBe(204);
    expect(await rows(902)).toEqual([{ version: "2026-11-01", agreed_at: 5 }]);
    expect((await agree(headers, { version: "2026-11-02" })).status).toBe(204);
    expect(await rows(902)).toHaveLength(2);
  });

  it("needs a login and a version that can exist", async () => {
    expect((await agree({}, { version: "2026-11-01" })).status).toBe(401);
    const headers = await login(903);
    for (const body of ["{", {}, { version: 5 }, { version: "latest" }, { version: "2026-13-01" }, { version: "2099-01-01" }, { version: "2026-11-01", extra: "x".repeat(2000) }]) {
      expect((await agree(headers, body)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect((await SELF.fetch(URL, { headers })).status).toBe(405);
    expect(await rows(903)).toEqual([]);
  });
});
