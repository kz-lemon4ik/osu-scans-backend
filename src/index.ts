import type { Env } from "./env";
import type { GateAnswer } from "./gate";

export { OsuGate } from "./gate";

const USERNAME = /^[A-Za-z0-9 _\-[\]]{1,32}$/;
const DIGITS = /^\d{1,10}$/;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

type Route = { kind: "player"; path: string } | { kind: "bad" } | { kind: "none" };

function playerRoute(url: URL): Route {
  const params = url.searchParams;
  const keys = [...params.keys()].sort().join(",");
  const user = url.pathname.match(/^\/v1\/osu\/users\/([^/]+)\/osu$/);
  if (user) {
    let value: string;
    try {
      value = decodeURIComponent(user[1]);
    } catch {
      return { kind: "bad" };
    }
    if (keys === "key" && params.get("key") === "id" && DIGITS.test(value)) {
      return { kind: "player", path: `/users/${value}/osu?key=id` };
    }
    if (keys === "key" && params.get("key") === "username" && USERNAME.test(value)) {
      return { kind: "player", path: `/users/${encodeURIComponent(value)}/osu?key=username` };
    }
    return { kind: "bad" };
  }
  const best = url.pathname.match(/^\/v1\/osu\/users\/([^/]+)\/scores\/best$/);
  if (best) {
    const offset = params.get("offset");
    if (
      DIGITS.test(best[1]) &&
      keys === "limit,mode,offset" &&
      params.get("mode") === "osu" &&
      params.get("limit") === "100" &&
      (offset === "0" || offset === "100")
    ) {
      return { kind: "player", path: `/users/${best[1]}/scores/best?mode=osu&limit=100&offset=${offset}` };
    }
    return { kind: "bad" };
  }
  return { kind: "none" };
}

function answer(result: GateAnswer): Response {
  switch (result.kind) {
    case "ok":
      return new Response(result.body, { status: result.status, headers: { "content-type": "application/json" } });
    case "busy":
      return json({ retry_after: result.retryAfter }, 429, { "retry-after": String(result.retryAfter) });
    case "busy_today":
      return json({ error: "busy_today" }, 503);
    case "unavailable":
      return json({ error: "osu_unavailable" }, 502);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const gate = env.GATE.get(env.GATE.idFromName("osu"));
    if (url.pathname === "/v1/status") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }
      return json({ queue: await gate.stats(), rate_per_minute: Number(env.OSU_RATE_PER_MINUTE) });
    }
    const route = playerRoute(url);
    if (route.kind === "none") {
      return json({ error: "not_found" }, 404);
    }
    if (request.method !== "GET") {
      return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    }
    if (route.kind === "bad") {
      return json({ error: "bad_request" }, 400);
    }
    return answer(await gate.player(route.path));
  },
} satisfies ExportedHandler<Env>;
