import { randomToken, settings, webSessionOf } from "./auth";
import type { Env } from "./env";
import { readBytes } from "./maps";
import { namesOf } from "./replays";
import { bundleKey } from "./scanning";
import { json, waitOf } from "./submissions";

export const TERMS_VERSION = "2026-12-01";
export const MAX_BUNDLE = 40 * 1024 * 1024;
export const MAX_QUEUED = 30;
const ID_BYTES = 16;
const FIELDS = "id, osu_id, created_at, state, stage, done, total, error, submission_id, replays";

interface Row {
  id: string;
  osu_id: number;
  created_at: number;
  state: string;
  stage: string | null;
  done: number | null;
  total: number | null;
  error: string | null;
  submission_id: string | null;
  replays: string | null;
}

async function view(env: Env, row: Row): Promise<Record<string, unknown>> {
  const place =
    row.state === "queued"
      ? ((
          await env.DB.prepare("SELECT COUNT(*) AS ahead FROM browser_scans WHERE state = 'queued' AND (created_at < ? OR (created_at = ? AND id < ?))")
            .bind(row.created_at, row.created_at, row.id)
            .first<{ ahead: number }>()
        )?.ahead ?? 0) + 1
      : null;
  const sent =
    row.submission_id && row.replays
      ? (await env.DB.prepare("SELECT row FROM submission_replays WHERE submission_id = ? ORDER BY row").bind(row.submission_id).all<{ row: number }>()).results.map(
          (link) => link.row,
        )
      : [];
  return {
    id: row.id,
    state: row.state,
    stage: row.stage,
    done: row.done,
    total: row.total,
    place,
    error: row.state === "failed" ? row.error : null,
    warning: row.state === "done" ? row.error : null,
    submission_id: row.submission_id,
    replays: row.replays ? JSON.parse(row.replays) : [],
    sent,
    created_at: row.created_at,
  };
}

function fromSite(request: Request, env: Env): boolean {
  return request.headers.get("origin") === settings(env).site && !request.headers.has("authorization");
}

export async function scanState(request: Request, env: Env, nowS: number): Promise<Response> {
  const osuId = await webSessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const agreed = await env.DB.prepare("SELECT 1 FROM terms WHERE osu_id = ? AND version = ?").bind(osuId, TERMS_VERSION).first();
  const latest = await env.DB.prepare(`SELECT ${FIELDS} FROM browser_scans WHERE osu_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(osuId)
    .first<Row>();
  return json({
    names: await namesOf(env.DB, osuId),
    terms: TERMS_VERSION,
    agreed: agreed !== null,
    wait: await waitOf(env.DB, osuId, nowS),
    max_bytes: MAX_BUNDLE,
    scan: latest ? await view(env, latest) : null,
  });
}

export async function oneScan(request: Request, env: Env, nowS: number, id: string): Promise<Response> {
  const osuId = await webSessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  const row = await env.DB.prepare(`SELECT ${FIELDS} FROM browser_scans WHERE id = ? AND osu_id = ?`).bind(id, osuId).first<Row>();
  return row ? json(await view(env, row)) : json({ error: "not_found" }, 404);
}

export async function startScan(request: Request, env: Env, nowS: number, ctx: ExecutionContext): Promise<Response> {
  if (!fromSite(request, env)) {
    return json({ error: "forbidden" }, 403);
  }
  const osuId = await webSessionOf(request, env.DB, nowS);
  if (osuId === null) {
    return json({ error: "login_required" }, 401);
  }
  if (new URL(request.url).searchParams.get("terms") !== TERMS_VERSION) {
    return json({ error: "terms_required", terms: TERMS_VERSION }, 400);
  }
  const running = await env.DB.prepare(`SELECT ${FIELDS} FROM browser_scans WHERE osu_id = ? AND state IN ('queued', 'running')`).bind(osuId).first<Row>();
  if (running) {
    return json({ error: "scan_running", scan: await view(env, running) }, 409);
  }
  const wait = await waitOf(env.DB, osuId, nowS);
  if (wait > 0) {
    return json({ error: "hourly_limit", retry_after: wait }, 429);
  }
  const queued = await env.DB.prepare("SELECT COUNT(*) AS count FROM browser_scans WHERE state = 'queued'").first<{ count: number }>();
  if ((queued?.count ?? 0) >= MAX_QUEUED) {
    return json({ error: "busy" }, 503);
  }
  const bytes = await readBytes(request, MAX_BUNDLE);
  if (bytes === null) {
    return json({ error: "too_big", max_bytes: MAX_BUNDLE }, 413);
  }
  if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return json({ error: "bad_request" }, 400);
  }
  const id = randomToken(ID_BYTES);
  await env.SUBMISSIONS.put(bundleKey(id), bytes, { httpMetadata: { contentType: "application/gzip" } });
  const [, inserted] = await env.DB.batch([
    env.DB.prepare("INSERT INTO terms (osu_id, version, agreed_at) VALUES (?, ?, ?) ON CONFLICT(osu_id, version) DO NOTHING").bind(osuId, TERMS_VERSION, nowS),
    env.DB.prepare(
      "INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) SELECT ?, ?, ?, ?, ?, 'queued' WHERE NOT EXISTS (SELECT 1 FROM browser_scans WHERE osu_id = ? AND state IN ('queued', 'running'))",
    ).bind(id, osuId, nowS, TERMS_VERSION, bytes.length, osuId),
  ]);
  if (inserted.meta.changes === 0) {
    await env.SUBMISSIONS.delete(bundleKey(id));
    return json({ error: "scan_running" }, 409);
  }
  ctx.waitUntil(kick(env));
  const row = await env.DB.prepare(`SELECT ${FIELDS} FROM browser_scans WHERE id = ?`).bind(id).first<Row>();
  return json(row ? await view(env, row) : { id }, 202);
}

export async function kick(env: Env): Promise<void> {
  try {
    await env.SCANNER.fetch("https://scanner/kick", { method: "POST" });
  } catch {
    return;
  }
}
