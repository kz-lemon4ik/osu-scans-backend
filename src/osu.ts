import type { Env } from "./env";

export const OSU_ORIGIN = "https://osu.ppy.sh";
const USER_AGENT = "lost-scores-server";
const TIMEOUT_MS = 10_000;

export interface OsuUser {
  id: number;
  username: string;
  previous_usernames?: string[];
}

export interface Token {
  value: string;
  expiresAt: number;
}

export async function requestToken(clientId: string, clientSecret: string, now: number): Promise<Token> {
  const response = await fetch(`${OSU_ORIGIN}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
      scope: "public",
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`the osu! token request answered ${response.status}`);
  }
  const data = await response.json<{ access_token: string; expires_in: number }>();
  return { value: data.access_token, expiresAt: now + data.expires_in * 1000 };
}

export function getApi(path: string, token: string, version?: string): Promise<Response> {
  return fetch(`${OSU_ORIGIN}/api/v2${path}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": USER_AGENT,
      ...(version === undefined ? {} : { "x-api-version": version }),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export async function exchangeCode(code: string, env: Env): Promise<string> {
  const response = await fetch(`${OSU_ORIGIN}/oauth/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
    },
    body: new URLSearchParams({
      client_id: env.OSU_CLIENT_ID,
      client_secret: env.OSU_CLIENT_SECRET,
      code,
      grant_type: "authorization_code",
      redirect_uri: env.OSU_REDIRECT_URI,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`the osu! code exchange answered ${response.status}`);
  }
  return (await response.json<{ access_token: string }>()).access_token;
}

export async function me(accessToken: string): Promise<OsuUser> {
  const response = await fetch(`${OSU_ORIGIN}/api/v2/me`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`osu! answered ${response.status} for the profile`);
  }
  const user = await response.json<OsuUser>();
  if (!Number.isInteger(user.id) || typeof user.username !== "string") {
    throw new Error("osu! sent an unexpected profile");
  }
  return user;
}
