import { clearedCookie, createSession, randomToken, revokeSession, saveAccount, sessionCookie, sessionOf, settings } from "./auth";
import type { Env } from "./env";
import { OSU_ORIGIN, type OsuUser, exchangeCode, me } from "./osu";

const LOGIN_TTL_S = 600;

interface Pending {
  kind: "web" | "app";
  osu_id: number | null;
  created_at: number;
}

export async function startLogin(env: Env, kind: "web" | "app", challenge: string | null, nowS: number): Promise<Response> {
  const { redirect } = settings(env);
  await env.DB.prepare("DELETE FROM logins WHERE created_at <= ?").bind(nowS - LOGIN_TTL_S).run();
  const state = randomToken();
  await env.DB.prepare("INSERT INTO logins (state, kind, challenge, created_at) VALUES (?, ?, ?, ?)")
    .bind(state, kind, challenge, nowS)
    .run();
  const params = new URLSearchParams({
    client_id: env.OSU_CLIENT_ID,
    redirect_uri: redirect,
    response_type: "code",
    scope: "identify",
    state,
  });
  return new Response(null, { status: 302, headers: { location: `${OSU_ORIGIN}/oauth/authorize?${params}` } });
}

function backToSite(site: string, params: Record<string, string>): Response {
  return new Response(null, { status: 302, headers: { location: `${site}/oauth/success?${new URLSearchParams(params)}` } });
}

export async function callback(request: Request, env: Env, nowS: number): Promise<Response> {
  const { site } = settings(env);
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const pending = state
    ? await env.DB.prepare("SELECT kind, osu_id, created_at FROM logins WHERE state = ?").bind(state).first<Pending>()
    : null;
  if (url.searchParams.has("error")) {
    if (pending) {
      await env.DB.prepare("DELETE FROM logins WHERE state = ?").bind(state).run();
    }
    return backToSite(site, { error: "access_denied" });
  }
  const code = url.searchParams.get("code");
  if (!pending || pending.osu_id !== null || pending.created_at <= nowS - LOGIN_TTL_S || !code) {
    return backToSite(site, { error: "login_expired" });
  }
  let user: OsuUser;
  try {
    user = await me(await exchangeCode(code, env));
  } catch {
    return backToSite(site, { error: "osu_refused" });
  }
  await saveAccount(env.DB, user, nowS);
  const params = { source: pending.kind === "app" ? "desktop" : "web", username: user.username, user_id: String(user.id) };
  if (pending.kind === "app") {
    await env.DB.prepare("UPDATE logins SET osu_id = ?, username = ? WHERE state = ?").bind(user.id, user.username, state).run();
    return backToSite(site, params);
  }
  await env.DB.prepare("DELETE FROM logins WHERE state = ?").bind(state).run();
  const response = backToSite(site, params);
  response.headers.append("set-cookie", sessionCookie(await createSession(env.DB, user.id, "web", nowS)));
  return response;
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
