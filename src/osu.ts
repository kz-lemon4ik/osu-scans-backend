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

export function getApi(path: string, token: string): Promise<Response> {
  return fetch(`${OSU_ORIGIN}/api/v2${path}`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}
