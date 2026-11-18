import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  COOKIE,
  clearedCookie,
  createSession,
  revokeSession,
  saveAccount,
  sessionCookie,
  sessionOf,
  settings,
  sha256Hex,
} from "../src/auth";
import type { Env } from "../src/env";

const NOW = 1_800_000_000;
const DAY = 86_400;
const SESSION = 90 * DAY;

function bearer(token: string): Request {
  return new Request("https://api.test/x", { headers: { authorization: `Bearer ${token}` } });
}

function cookie(token: string): Request {
  return new Request("https://api.test/x", { headers: { cookie: `other=1; ${COOKIE}=${token}` } });
}

async function expiry(token: string): Promise<number | null> {
  const row = await env.DB.prepare("SELECT expires_at FROM sessions WHERE token_hash = ?")
    .bind(await sha256Hex(token))
    .first<{ expires_at: number }>();
  return row?.expires_at ?? null;
}

describe("sessions", () => {
  it("stores a session only as a hash", async () => {
    const token = await createSession(env.DB, 7, "app", NOW);
    const rows = await env.DB.prepare("SELECT * FROM sessions").all();
    expect(rows.results).toHaveLength(1);
    expect(JSON.stringify(rows.results)).not.toContain(token);
    expect(await expiry(token)).toBe(NOW + SESSION);
  });

  it("names the account of a bearer or cookie session", async () => {
    const token = await createSession(env.DB, 7, "web", NOW);
    expect(await sessionOf(bearer(token), env.DB, NOW)).toBe(7);
    expect(await sessionOf(cookie(token), env.DB, NOW)).toBe(7);
  });

  it("names nobody for an unknown or expired session", async () => {
    const token = await createSession(env.DB, 7, "app", NOW);
    expect(await sessionOf(bearer("unknown"), env.DB, NOW)).toBeNull();
    expect(await sessionOf(new Request("https://api.test/x"), env.DB, NOW)).toBeNull();
    expect(await sessionOf(bearer(token), env.DB, NOW + SESSION + 1)).toBeNull();
  });

  it("extends a used session at most once a day", async () => {
    const token = await createSession(env.DB, 7, "app", NOW);
    await sessionOf(bearer(token), env.DB, NOW + 3600);
    expect(await expiry(token)).toBe(NOW + SESSION);
    await sessionOf(bearer(token), env.DB, NOW + 2 * DAY);
    expect(await expiry(token)).toBe(NOW + 2 * DAY + SESSION);
  });

  it("ends a revoked session", async () => {
    const token = await createSession(env.DB, 7, "web", NOW);
    await revokeSession(cookie(token), env.DB);
    expect(await sessionOf(bearer(token), env.DB, NOW)).toBeNull();
  });

  it("sets the cookie http only, secure and lax", () => {
    expect(sessionCookie("abc")).toBe("__Host-lost_scores_session=abc; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=7776000");
    expect(clearedCookie()).toBe("__Host-lost_scores_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  });
});

describe("accounts", () => {
  it("keeps the current name and the previous ones", async () => {
    await saveAccount(env.DB, { id: 7, username: "Old", previous_usernames: [] }, NOW);
    await saveAccount(env.DB, { id: 7, username: "New", previous_usernames: ["Old"] }, NOW + DAY);
    const row = await env.DB.prepare("SELECT username, previous_names, created_at, seen_at FROM accounts WHERE osu_id = 7").first();
    expect(row).toEqual({ username: "New", previous_names: '["Old"]', created_at: NOW, seen_at: NOW + DAY });
  });
});

describe("settings", () => {
  it("stops the request without the site or the redirect address", () => {
    const of = (site: string | undefined, redirect: string | undefined) =>
      ({ SITE_URL: site, OSU_REDIRECT_URI: redirect }) as unknown as Env;
    expect(() => settings(of("", "https://api.test/cb"))).toThrow();
    expect(() => settings(of("https://site.test", undefined))).toThrow();
    expect(settings(of("https://site.test/", "https://api.test/cb"))).toEqual({
      site: "https://site.test",
      redirect: "https://api.test/cb",
    });
  });
});
