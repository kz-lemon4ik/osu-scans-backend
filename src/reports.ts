import { accountOf, bearerOf, settings, webSessionOf } from "./auth";
import type { Env } from "./env";
import { parsed } from "./facts";
import { readLimited } from "./maps";
import { json } from "./submissions";

const STAGES = new Set(["start", "songs", "replays", "missing", "pp", "catalog", "refresh", "top", "potential", "milestones", "covers", "images", "upload", "server", "maps", "scan", "pictures"]);
const ERRORS = new Set(["timeout", "access", "disk", "network", "missing", "invalid", "failed"]);
const SYSTEMS = new Set(["windows", "linux", "macos", "other"]);

export async function scanReport(request: Request, env: Env, now: number): Promise<Response> {
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }
  const web = !request.headers.has("authorization");
  if (web && request.headers.get("origin") !== settings(env).site) {
    return json({ error: "forbidden" }, 403);
  }
  const account = web ? await webSessionOf(request, env.DB, now) : await accountOf(bearerOf(request), env.DB, now);
  if (account === null) {
    return json({ error: "login_required" }, 401);
  }
  const body = parsed((await readLimited(request, 512)) ?? "");
  if (!body || Object.keys(body).length !== 4 ||
      typeof body.system !== "string" || !SYSTEMS.has(body.system) ||
      typeof body.version !== "string" || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(body.version) ||
      typeof body.error !== "string" || !ERRORS.has(body.error) ||
      !Array.isArray(body.stages) || !body.stages.length || body.stages.length > 4 ||
      !body.stages.every((s) => typeof s === "string" && STAGES.has(s))) {
    return json({ error: "invalid_report" }, 400);
  }
  const detail = [web ? "Web" : "Desktop", body.version, body.system, body.stages.join(" → "), body.error].join(" · ");
  const saved = await env.DB.prepare(
    "INSERT INTO scan_reports(at, account, detail) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM scan_reports WHERE account = ? AND at > ?)",
  ).bind(now, account, detail, account, now - 60).run();
  return saved.meta.changes ? json({ sent: true }) : json({ error: "too_soon" }, 429);
}
