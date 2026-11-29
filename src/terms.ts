import { accountOf, bearerOf } from "./auth";
import type { Env } from "./env";
import { readLimited } from "./maps";
import { json } from "./submissions";
import { DAY_S, objectOf } from "./values";

const MAX_BODY = 256;
const VERSION = /^\d{4}-\d{2}-\d{2}$/;

function versionIn(body: string | null, nowS: number): string | null {
  if (body === null) {
    return null;
  }
  let sent: Record<string, unknown> | null;
  try {
    sent = objectOf(JSON.parse(body));
  } catch {
    return null;
  }
  const version = sent?.version;
  if (typeof version !== "string" || !VERSION.test(version)) {
    return null;
  }
  const at = Date.parse(`${version}T00:00:00Z`);
  const real = Number.isFinite(at) && new Date(at).toISOString().startsWith(version);
  return real && at / 1000 <= nowS + DAY_S ? version : null;
}

export async function agree(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await accountOf(bearerOf(request), env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const version = versionIn(await readLimited(request, MAX_BODY), nowS);
  if (version === null) {
    return json({ error: "bad_request" }, 400);
  }
  await env.DB.prepare("INSERT INTO terms (osu_id, version, agreed_at) VALUES (?, ?, ?) ON CONFLICT(osu_id, version) DO NOTHING").bind(osuId, version, nowS).run();
  return new Response(null, { status: 204 });
}
