import { vi } from "vitest";

export interface OsuCall {
  url: URL;
  method: string;
  authorization: string | null;
}

export type OsuRoute = (url: URL) => Response | undefined;

export function fakeOsu(route: OsuRoute) {
  const calls: OsuCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    calls.push({ url, method: request.method, authorization: request.headers.get("authorization") });
    if (url.pathname === "/oauth/token") {
      return Response.json({ access_token: "t1", expires_in: 86400, token_type: "Bearer" });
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
