import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth";
import { fakeOsu } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

const profile = { id: 7, username: "Synthetic", previous_usernames: ["Older"] };

function osuWithProfile() {
  return fakeOsu((url) => (url.pathname === "/api/v2/me" ? Response.json(profile) : undefined));
}

async function startWeb(): Promise<string> {
  const response = await SELF.fetch("https://api.test/api/auth/web-login", { redirect: "manual" });
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location") ?? "").searchParams.get("state") ?? "";
}

function callback(params: Record<string, string>): Promise<Response> {
  return SELF.fetch(`https://api.test/api/auth/callback?${new URLSearchParams(params)}`, { redirect: "manual" });
}

function back(response: Response): Record<string, string> {
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe("https://site.test/oauth/success");
  return Object.fromEntries(location.searchParams);
}

async function loggedIn(): Promise<string> {
  const response = await callback({ code: "good", state: await startWeb() });
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

describe("site login", () => {
  it("sends the player to osu! with a fresh state and the identify scope", async () => {
    const response = await SELF.fetch("https://api.test/api/auth/web-login", { redirect: "manual" });
    const target = new URL(response.headers.get("location") ?? "");
    expect(target.origin + target.pathname).toBe("https://osu.ppy.sh/oauth/authorize");
    expect(target.searchParams.get("client_id")).toBe("1");
    expect(target.searchParams.get("redirect_uri")).toBe("https://api.test/api/auth/callback");
    expect(target.searchParams.get("response_type")).toBe("code");
    expect(target.searchParams.get("scope")).toBe("identify");
    expect(target.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await startWeb()).not.toBe(target.searchParams.get("state"));
  });

  it("sets an http only cookie on the callback and never puts a token in the address", async () => {
    osu = osuWithProfile();
    const response = await callback({ code: "good", state: await startWeb() });
    expect(response.status).toBe(302);
    expect(back(response)).toEqual({ source: "web", username: "Synthetic", user_id: "7" });
    expect(response.headers.get("set-cookie")).toMatch(
      /^lost_scores_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=7776000$/,
    );
    const exchange = osu.calls.find((call) => call.url.pathname === "/oauth/token");
    expect(exchange?.body).toContain("grant_type=authorization_code");
    expect(exchange?.body).toContain("redirect_uri=https%3A%2F%2Fapi.test%2Fapi%2Fauth%2Fcallback");
    expect(osu.calls.find((call) => call.url.pathname === "/api/v2/me")?.authorization).toBe("Bearer user-good");
    const account = await env.DB.prepare("SELECT username, previous_names FROM accounts WHERE osu_id = 7").first();
    expect(account).toEqual({ username: "Synthetic", previous_names: '["Older"]' });
  });

  it("gives no session for an unknown, used or expired state", async () => {
    osu = osuWithProfile();
    const unknown = await callback({ code: "good", state: "unknown" });
    expect(back(unknown)).toEqual({ error: "login_expired" });
    expect(unknown.headers.get("set-cookie")).toBeNull();
    const state = await startWeb();
    await callback({ code: "good", state });
    expect(back(await callback({ code: "good", state }))).toEqual({ error: "login_expired" });
    const old = await startWeb();
    await env.DB.prepare("UPDATE logins SET created_at = created_at - 601 WHERE state = ?").bind(old).run();
    expect(back(await callback({ code: "good", state: old }))).toEqual({ error: "login_expired" });
  });

  it("returns to the site with access_denied when the player cancels on osu!", async () => {
    osu = osuWithProfile();
    const response = await callback({ error: "access_denied", state: await startWeb() });
    expect(back(response)).toEqual({ error: "access_denied" });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(osu.calls).toHaveLength(0);
  });

  it("returns to the site with osu_refused when osu! refuses the code", async () => {
    osu = osuWithProfile();
    const response = await callback({ code: "bad", state: await startWeb() });
    expect(back(response)).toEqual({ error: "osu_refused" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("answers me with the cookie and lets only the site read it", async () => {
    osu = osuWithProfile();
    const cookie = await loggedIn();
    const fromSite = await SELF.fetch("https://api.test/api/user/me", { headers: { cookie, origin: "https://site.test" } });
    expect(fromSite.status).toBe(200);
    expect(await fromSite.json()).toEqual({ id: 7, osu_user_id: 7, username: "Synthetic" });
    expect(fromSite.headers.get("access-control-allow-origin")).toBe("https://site.test");
    expect(fromSite.headers.get("access-control-allow-credentials")).toBe("true");
    const elsewhere = await SELF.fetch("https://api.test/api/user/me", { headers: { cookie, origin: "https://evil.test" } });
    expect(elsewhere.headers.get("access-control-allow-origin")).toBeNull();
    const preflight = await SELF.fetch("https://api.test/api/auth/logout", {
      method: "OPTIONS",
      headers: { origin: "https://site.test", "access-control-request-method": "POST" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://site.test");
    expect((await SELF.fetch("https://api.test/api/user/me")).status).toBe(401);
  });

  it("revokes the session on logout", async () => {
    osu = osuWithProfile();
    const cookie = await loggedIn();
    const response = await SELF.fetch("https://api.test/api/auth/logout", { method: "POST", headers: { cookie } });
    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBe("lost_scores_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
    expect((await SELF.fetch("https://api.test/api/user/me", { headers: { cookie } })).status).toBe(401);
  });

  it("cleans old pending logins when a new one starts", async () => {
    const old = await startWeb();
    await env.DB.prepare("UPDATE logins SET created_at = created_at - 601 WHERE state = ?").bind(old).run();
    await startWeb();
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM logins").first<{ count: number }>();
    expect(count?.count).toBe(1);
  });
});

const VERIFIER = "a".repeat(64);

async function startApp(verifier = VERIFIER): Promise<string> {
  const response = await SELF.fetch(`https://api.test/v1/auth/start?challenge=${await sha256Hex(verifier)}`, {
    redirect: "manual",
  });
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location") ?? "").searchParams.get("state") ?? "";
}

function poll(verifier: unknown): Promise<Response> {
  return SELF.fetch("https://api.test/v1/auth/poll", { method: "POST", body: JSON.stringify({ verifier }) });
}

describe("app login", () => {
  it("gives the app its session once after the callback", async () => {
    osu = osuWithProfile();
    const page = await callback({ code: "good", state: await startApp() });
    expect(back(page)).toEqual({ source: "desktop", username: "Synthetic", user_id: "7" });
    expect(page.headers.get("set-cookie")).toBeNull();
    const done = await poll(VERIFIER);
    expect(done.status).toBe(200);
    const body = await done.json<{ token: string; osu_id: number; username: string }>();
    expect(body).toEqual({ token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), osu_id: 7, username: "Synthetic" });
    const me = await SELF.fetch("https://api.test/api/user/me", { headers: { authorization: `Bearer ${body.token}` } });
    expect(me.status).toBe(200);
    expect((await poll(VERIFIER)).status).toBe(410);
  });

  it("gives nothing for a wrong verifier", async () => {
    osu = osuWithProfile();
    await callback({ code: "good", state: await startApp() });
    const wrong = await poll("b".repeat(64));
    expect(wrong.status).toBe(410);
    expect(await wrong.json()).toEqual({ error: "login_expired" });
    expect((await poll(VERIFIER)).status).toBe(200);
  });

  it("says pending with retry_after before the callback", async () => {
    await startApp();
    const pending = await poll(VERIFIER);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toEqual({ status: "pending", retry_after: 2 });
  });

  it("expires an app login after ten minutes", async () => {
    osu = osuWithProfile();
    const state = await startApp();
    await env.DB.prepare("UPDATE logins SET created_at = created_at - 601 WHERE state = ?").bind(state).run();
    expect(await (await poll(VERIFIER)).json()).toEqual({ error: "login_expired" });
    expect(back(await callback({ code: "good", state }))).toEqual({ error: "login_expired" });
  });

  it("rejects a bad challenge or poll body", async () => {
    for (const query of ["", "?challenge=xyz", `?challenge=${"A".repeat(64)}`]) {
      expect((await SELF.fetch(`https://api.test/v1/auth/start${query}`, { redirect: "manual" })).status).toBe(400);
    }
    for (const body of ["not json", "{}", JSON.stringify({ verifier: "short" }), JSON.stringify({ verifier: 5 })]) {
      expect((await SELF.fetch("https://api.test/v1/auth/poll", { method: "POST", body })).status).toBe(400);
    }
    expect((await SELF.fetch("https://api.test/v1/auth/poll")).status).toBe(405);
  });
});
