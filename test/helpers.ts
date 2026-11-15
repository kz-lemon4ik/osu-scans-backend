import { env } from "cloudflare:test";
import { vi } from "vitest";
import { createSession } from "../src/auth";

export interface OsuCall {
  url: URL;
  method: string;
  authorization: string | null;
  signal: AbortSignal | null;
  body: string;
}

export type OsuRoute = (url: URL) => Response | undefined;

export function fakeOsu(route: OsuRoute) {
  const calls: OsuCall[] = [];
  let tokens = 0;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? await request.text() : "";
    calls.push({
      url,
      method: request.method,
      authorization: request.headers.get("authorization"),
      signal: init?.signal ?? null,
      body,
    });
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const code = form.get("code") ?? "";
        return code === "bad"
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : Response.json({ access_token: `user-${code}`, expires_in: 86400, token_type: "Bearer" });
      }
      tokens += 1;
      return Response.json({ access_token: `t${tokens}`, expires_in: 86400, token_type: "Bearer" });
    }
    return route(url) ?? new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  });
  return {
    calls,
    apiCalls: () => calls.filter((call) => call.url.pathname.startsWith("/api/v2/")),
    tokenCalls: () => calls.filter((call) => call.url.pathname === "/oauth/token"),
    restore: () => spy.mockRestore(),
  };
}

export const user = { id: 7, username: "Synthetic", statistics: { pp: 1234.5 } };

export async function bearer(osuId: number): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await createSession(env.DB, osuId, "app", Math.floor(Date.now() / 1000))}` };
}
