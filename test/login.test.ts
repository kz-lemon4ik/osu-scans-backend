import { SELF, abortAllDurableObjects, env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/auth";
import type { OsuGate } from "../src/gate";
import { fakeOsu } from "./helpers";

let osu: ReturnType<typeof fakeOsu>;

afterEach(() => osu?.restore());

const profile = { id: 7, username: "Synthetic", previous_usernames: ["Older"] };

function osuWithProfile() {
  return fakeOsu((url) => (url.pathname === "/api/v2/me" ? Response.json(profile) : undefined));
}

const browser = new Map<string, string>();

function remember(response: Response): string {
  const state = new URL(response.headers.get("location") ?? "").searchParams.get("state") ?? "";
  browser.set(state, (response.headers.get("set-cookie") ?? "").split(";")[0]);
  return state;
}

async function startWeb(): Promise<string> {
  const response = await SELF.fetch("https://api.test/api/auth/web-login", { redirect: "manual" });
  expect(response.status).toBe(302);
  return remember(response);
}

function callback(params: Record<string, string>, cookie = browser.get(params.state ?? "") ?? "", address?: string): Promise<Response> {
  return SELF.fetch(`https://api.test/api/auth/callback?${new URLSearchParams(params)}`, {
    redirect: "manual",
    headers: { ...(cookie ? { cookie } : {}), ...(address ? { "cf-connecting-ip": address } : {}) },
  });
}

function back(response: Response): Record<string, string> {
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe("https://site.test/oauth/success");
  return Object.fromEntries(location.searchParams);
}

async function loggedIn(): Promise<string> {
  const response = await callback({ code: "good", state: await startWeb() });
  const session = (response.headers.get("set-cookie") ?? "").split(", ").find((cookie) => cookie.startsWith("__Host-lost_scores_session="));
  return (session ?? "").split(";")[0];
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
      /__Host-lost_scores_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=7776000/,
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
    expect(unknown.headers.get("set-cookie") ?? "").not.toContain("__Host-lost_scores_session=");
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
    expect(response.headers.get("set-cookie") ?? "").not.toContain("__Host-lost_scores_session=");
    expect(osu.calls).toHaveLength(0);
  });

  it("returns to the site with osu_refused when osu! refuses the code", async () => {
    osu = osuWithProfile();
    const response = await callback({ code: "bad", state: await startWeb() });
    expect(back(response)).toEqual({ error: "osu_refused" });
    expect(response.headers.get("set-cookie") ?? "").not.toContain("__Host-lost_scores_session=");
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

  it("reads its own session when the old site's cookie for the whole domain comes first", async () => {
    osu = osuWithProfile();
    const cookie = await loggedIn();
    const response = await SELF.fetch("https://api.test/api/user/me", {
      headers: { cookie: `lost_scores_session=old-site-token; ${cookie}`, origin: "https://site.test" },
    });
    expect(response.status).toBe(200);
    expect(cookie.startsWith("__Host-")).toBe(true);
  });

  it("revokes the session on logout", async () => {
    osu = osuWithProfile();
    const cookie = await loggedIn();
    const response = await SELF.fetch("https://api.test/api/auth/logout", { method: "POST", headers: { cookie } });
    expect(response.status).toBe(204);
    expect(response.headers.get("set-cookie")).toBe("__Host-lost_scores_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
    expect((await SELF.fetch("https://api.test/api/user/me", { headers: { cookie } })).status).toBe(401);
  });

  it("binds the login to the browser that started it", async () => {
    osu = osuWithProfile();
    const start = await SELF.fetch("https://api.test/api/auth/web-login", { redirect: "manual" });
    expect(start.headers.get("set-cookie")).toMatch(
      /^lost_scores_login=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/api\/auth\/callback; Max-Age=600$/,
    );
    const state = remember(start);
    const stranger = await callback({ code: "good", state }, "");
    expect(back(stranger)).toEqual({ error: "login_expired" });
    expect(stranger.headers.get("set-cookie") ?? "").not.toContain("__Host-lost_scores_session=");
    const other = await callback({ code: "good", state }, `lost_scores_login=${"x".repeat(43)}`);
    expect(back(other)).toEqual({ error: "login_expired" });
    const own = await callback({ code: "good", state });
    expect(back(own)).toEqual({ source: "web", username: "Synthetic", user_id: "7" });
    expect(own.headers.get("set-cookie")).toContain("lost_scores_login=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/callback; Max-Age=0");
  });

  it("takes the login's osu! calls from the shared window", async () => {
    osu = osuWithProfile();
    await runInDurableObject(env.GATE.get(env.GATE.idFromName("osu")), async (_: OsuGate, state) => {
      const now = Date.now();
      await state.storage.put(
        "calls",
        Array.from({ length: Number(env.OSU_RATE_PER_MINUTE) - 1 }, (_, i) => now - 1000 + i),
      );
    });
    await abortAllDurableObjects();
    const response = await callback({ code: "good", state: await startWeb() });
    expect(back(response)).toEqual({ error: "busy" });
    expect(osu.calls).toHaveLength(0);
  });

  it("lets at most ten logins a minute reach osu!", async () => {
    osu = osuWithProfile();
    const states: string[] = [];
    for (let i = 0; i < 11; i++) {
      states.push(await startWeb());
    }
    const answers: Record<string, string>[] = [];
    for (const [i, state] of states.entries()) {
      answers.push(back(await callback({ code: `good${i}`, state }, undefined, `198.51.100.${i}`)));
    }
    expect(answers.filter((answer) => answer.source === "web")).toHaveLength(10);
    expect(answers[10]).toEqual({ error: "busy" });
    expect(osu.calls.filter((call) => call.url.pathname === "/oauth/token")).toHaveLength(10);
  });

  it("lets one address reach osu! at most five times in ten minutes", async () => {
    osu = osuWithProfile();
    const answers: Record<string, string>[] = [];
    for (let i = 0; i < 6; i++) {
      answers.push(back(await callback({ code: `good${i}`, state: await startWeb() }, undefined, "203.0.113.7")));
    }
    expect(answers.slice(0, 5).every((answer) => answer.source === "web")).toBe(true);
    expect(answers[5]).toEqual({ error: "busy" });
    const other = back(await callback({ code: "good-other", state: await startWeb() }, undefined, "203.0.113.8"));
    expect(other.source).toBe("web");
    expect(osu.calls.filter((call) => call.url.pathname === "/oauth/token")).toHaveLength(6);
  });

  it("never sends osu! a code too long to be one", async () => {
    osu = osuWithProfile();
    const response = await callback({ code: "x".repeat(5000), state: await startWeb() });
    expect(back(response)).toEqual({ error: "osu_refused" });
    expect(osu.calls).toHaveLength(0);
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
const PORT = 53682;

async function startApp(verifier = VERIFIER, port = PORT): Promise<string> {
  const response = await SELF.fetch(`https://api.test/api/v1/auth/start?challenge=${await sha256Hex(verifier)}&port=${port}`, {
    redirect: "manual",
  });
  expect(response.status).toBe(302);
  return remember(response);
}

function toApp(response: Response): Record<string, string> {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(`http://127.0.0.1:${PORT}/`);
  return Object.fromEntries(location.searchParams);
}

function redeem(body: unknown): Promise<Response> {
  return SELF.fetch("https://api.test/api/v1/auth/token", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
}

describe("app login", () => {
  it("hands the app a one-time code on its own computer and the session for code and verifier", async () => {
    osu = osuWithProfile();
    const state = await startApp();
    const page = await callback({ code: "good", state });
    expect(page.headers.get("set-cookie") ?? "").not.toContain("__Host-lost_scores_session=");
    const { code, challenge } = toApp(page);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(await sha256Hex(VERIFIER));
    expect(back(await callback({ code: "good", state }))).toEqual({ error: "login_expired" });
    const done = await redeem({ code, verifier: VERIFIER });
    expect(done.status).toBe(200);
    const body = await done.json<{ token: string; osu_id: number; username: string }>();
    expect(body).toEqual({ token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), osu_id: 7, username: "Synthetic" });
    const me = await SELF.fetch("https://api.test/api/user/me", { headers: { authorization: `Bearer ${body.token}` } });
    expect(me.status).toBe(200);
    expect((await redeem({ code, verifier: VERIFIER })).status).toBe(410);
  });

  it("gives nothing for the right code with another verifier", async () => {
    osu = osuWithProfile();
    const { code } = toApp(await callback({ code: "good", state: await startApp() }));
    const wrong = await redeem({ code, verifier: "b".repeat(64) });
    expect(wrong.status).toBe(410);
    expect(await wrong.json()).toEqual({ error: "login_expired" });
    expect((await redeem({ code, verifier: VERIFIER })).status).toBe(410);
  });

  it("gives the app nothing when someone else's browser finishes its login", async () => {
    osu = osuWithProfile();
    const state = await startApp();
    const stranger = await callback({ code: "good", state }, "");
    expect(back(stranger)).toEqual({ error: "login_expired" });
    expect(osu.calls).toHaveLength(0);
  });

  it("tells the waiting app when the login fails on osu!", async () => {
    osu = osuWithProfile();
    const challenge = await sha256Hex(VERIFIER);
    expect(toApp(await callback({ error: "access_denied", state: await startApp() }))).toEqual({ error: "access_denied", challenge });
    expect(toApp(await callback({ code: "bad", state: await startApp() }))).toEqual({ error: "osu_refused", challenge });
  });

  it("expires an app login after ten minutes", async () => {
    osu = osuWithProfile();
    const state = await startApp();
    const { code } = toApp(await callback({ code: "good", state }));
    await env.DB.prepare("UPDATE logins SET created_at = created_at - 601").run();
    expect(await (await redeem({ code, verifier: VERIFIER })).json()).toEqual({ error: "login_expired" });
  });

  it("rejects a bad start or token request", async () => {
    const challenge = await sha256Hex(VERIFIER);
    for (const query of [
      "",
      `?challenge=${challenge}`,
      `?challenge=xyz&port=${PORT}`,
      `?challenge=${"A".repeat(64)}&port=${PORT}`,
      `?challenge=${challenge}&port=80`,
      `?challenge=${challenge}&port=70000`,
      `?challenge=${challenge}&port=1e4`,
    ]) {
      expect((await SELF.fetch(`https://api.test/api/v1/auth/start${query}`, { redirect: "manual" })).status, query).toBe(400);
    }
    for (const body of [
      "not json",
      "{}",
      { code: "x".repeat(43), verifier: "short" },
      { code: 5, verifier: VERIFIER },
      `${JSON.stringify({ code: "x".repeat(43), verifier: VERIFIER })}${" ".repeat(2000)}`,
    ]) {
      expect((await redeem(body)).status).toBe(400);
    }
    expect((await SELF.fetch("https://api.test/api/v1/auth/token")).status).toBe(405);
  });
});
