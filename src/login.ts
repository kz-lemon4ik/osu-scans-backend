import {
  clearedCookie,
  cookieOf,
  createSession,
  randomToken,
  revokeSession,
  saveAccount,
  sessionCookie,
  sessionOf,
  settings,
  sha256Hex,
} from "./auth";
import type { Env } from "./env";
import { gateOf } from "./gate";
import { readLimited } from "./maps";
import { OSU_ORIGIN, type OsuUser, exchangeCode, me } from "./osu";

export const LOGIN_TTL_S = 600;
const LOGIN_COOKIE = "lost_scores_login";
const HEX_64 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PORT = /^\d{4,5}$/;
const TOKEN_BODY = 1024;
const MAX_CODE = 4096;

interface Pending {
  kind: "web" | "app";
  port: number | null;
  challenge: string | null;
  code: string | null;
  created_at: number;
}

function loginCookie(nonce: string, maxAge: number): string {
  return `${LOGIN_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/callback; Max-Age=${maxAge}`;
}

export async function startLogin(env: Env, nowS: number, app?: { challenge: string; port: number }): Promise<Response> {
  const { redirect } = settings(env);
  await env.DB.prepare("DELETE FROM logins WHERE created_at <= ?").bind(nowS - LOGIN_TTL_S).run();
  const state = randomToken();
  const nonce = randomToken();
  await env.DB.prepare("INSERT INTO logins (state, kind, browser, challenge, port, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(state, app ? "app" : "web", await sha256Hex(nonce), app?.challenge ?? null, app?.port ?? null, nowS)
    .run();
  const params = new URLSearchParams({
    client_id: env.OSU_CLIENT_ID,
    redirect_uri: redirect,
    response_type: "code",
    scope: "identify",
    state,
  });
  return new Response(null, {
    status: 302,
    headers: { location: `${OSU_ORIGIN}/oauth/authorize?${params}`, "set-cookie": loginCookie(nonce, LOGIN_TTL_S) },
  });
}

function expired(site: string): Response {
  return new Response(null, { status: 302, headers: { location: `${site}/oauth/success?error=login_expired` } });
}

function finish(site: string, pending: Pending, params: Record<string, string>, session?: string): Response {
  const location =
    pending.kind === "app"
      ? `http://127.0.0.1:${pending.port}/?${new URLSearchParams({ ...params, challenge: pending.challenge ?? "" })}`
      : `${site}/oauth/success?${new URLSearchParams(params)}`;
  const response = new Response(null, { status: 302, headers: { location } });
  response.headers.append("set-cookie", loginCookie("", 0));
  if (session) {
    response.headers.append("set-cookie", sessionCookie(session));
  }
  return response;
}

async function forget(env: Env, state: string): Promise<void> {
  await env.DB.prepare("DELETE FROM logins WHERE state = ?").bind(state).run();
}

export async function callback(request: Request, env: Env, nowS: number): Promise<Response> {
  const { site } = settings(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const nonce = cookieOf(request, LOGIN_COOKIE);
  const pending =
    state && nonce
      ? await env.DB.prepare("SELECT kind, port, challenge, code, created_at FROM logins WHERE state = ? AND browser = ?")
          .bind(state, await sha256Hex(nonce))
          .first<Pending>()
      : null;
  if (!pending || pending.code !== null || pending.created_at <= nowS - LOGIN_TTL_S) {
    return expired(site);
  }
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || !code) {
    await forget(env, state);
    return finish(site, pending, { error: url.searchParams.has("error") ? "access_denied" : "login_expired" });
  }
  if (code.length > MAX_CODE) {
    await forget(env, state);
    return finish(site, pending, { error: "osu_refused" });
  }
  if (!(await gateOf(env).login(await sha256Hex(request.headers.get("cf-connecting-ip") ?? "unknown")))) {
    await forget(env, state);
    return finish(site, pending, { error: "busy" });
  }
  let user: OsuUser;
  try {
    user = await me(await exchangeCode(code, env));
  } catch {
    await forget(env, state);
    return finish(site, pending, { error: "osu_refused" });
  }
  await saveAccount(env.DB, user, nowS);
  if (pending.kind === "app") {
    const key = randomToken();
    await env.DB.prepare("UPDATE logins SET code = ?, osu_id = ?, username = ? WHERE state = ?")
      .bind(await sha256Hex(key), user.id, user.username, state)
      .run();
    return finish(site, pending, { code: key });
  }
  await forget(env, state);
  const session = await createSession(env.DB, user.id, "web", nowS);
  return finish(site, pending, { source: "web", username: user.username, user_id: String(user.id) }, session);
}

function siteHeaders(request: Request, env: Env): Record<string, string> {
  const { site } = settings(env);
  if (request.headers.get("origin") !== site) {
    return {};
  }
  return { "access-control-allow-origin": site, "access-control-allow-credentials": "true", vary: "Origin" };
}

export function preflight(request: Request, env: Env): Response {
  return new Response(null, {
    status: 204,
    headers: { ...siteHeaders(request, env), "access-control-allow-methods": "GET, POST", "access-control-max-age": "600" },
  });
}

export async function whoAmI(request: Request, env: Env, nowS: number): Promise<Response> {
  const headers = { "content-type": "application/json", ...siteHeaders(request, env) };
  const osuId = await sessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return new Response(JSON.stringify({ error: "login_required" }), { status: 401, headers });
  }
  const account = await env.DB.prepare("SELECT username FROM accounts WHERE osu_id = ?").bind(osuId).first<{ username: string }>();
  return new Response(JSON.stringify({ id: osuId, osu_user_id: osuId, username: account?.username ?? "" }), { headers });
}

export async function logout(request: Request, env: Env): Promise<Response> {
  await revokeSession(request, env.DB);
  return new Response(null, { status: 204, headers: { "set-cookie": clearedCookie(), ...siteHeaders(request, env) } });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function startAppLogin(request: Request, env: Env, nowS: number): Promise<Response> | Response {
  const params = new URL(request.url).searchParams;
  const challenge = params.get("challenge") ?? "";
  const port = params.get("port") ?? "";
  if (!HEX_64.test(challenge) || !PORT.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    return json({ error: "bad_request" }, 400);
  }
  return startLogin(env, nowS, { challenge, port: Number(port) });
}

async function askedFor(request: Request): Promise<{ code: string; verifier: string } | null> {
  const text = await readLimited(request, TOKEN_BODY);
  if (text === null) {
    return null;
  }
  let data: { code?: unknown; verifier?: unknown } | null;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const code = data?.code;
  const verifier = data?.verifier;
  if (typeof code !== "string" || !TOKEN.test(code) || typeof verifier !== "string" || !HEX_64.test(verifier)) {
    return null;
  }
  return { code, verifier };
}

export async function redeem(request: Request, env: Env, nowS: number): Promise<Response> {
  const asked = await askedFor(request);
  if (!asked) {
    return json({ error: "bad_request" }, 400);
  }
  const pending = await env.DB.prepare(
    "DELETE FROM logins WHERE code = ? AND kind = 'app' RETURNING challenge, osu_id, username, created_at",
  )
    .bind(await sha256Hex(asked.code))
    .first<{ challenge: string; osu_id: number; username: string; created_at: number }>();
  if (!pending || pending.created_at <= nowS - LOGIN_TTL_S || pending.challenge !== (await sha256Hex(asked.verifier))) {
    return json({ error: "login_expired" }, 410);
  }
  const token = await createSession(env.DB, pending.osu_id, "app", nowS);
  return json({ token, osu_id: pending.osu_id, username: pending.username });
}
