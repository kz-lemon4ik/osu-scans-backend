import type { Env } from "./env";

export { OsuGate } from "./gate";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/v1/status") {
      if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
      }
      const gate = env.GATE.get(env.GATE.idFromName("osu"));
      const queue = await gate.stats();
      return json({ queue, rate_per_minute: Number(env.OSU_RATE_PER_MINUTE) });
    }
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
