import { randomToken, settings, webSessionOf } from "./auth";
import type { Env } from "./env";
import { notify } from "./notify";
import { namesOf } from "./replays";
import { bundleKey, libraryReady, monthOf } from "./scanning";
import { json, waitOf } from "./submissions";
import { DAY_S } from "./values";

export const TERMS_VERSION = "2026-12-01";
export const MAX_BUNDLE = 40 * 1024 * 1024;
export const MAX_QUEUED = 30;
const ID_BYTES = 16;
const WARN_SHARE = 0.8;

type Limit = "daily_limit" | "daily_busy" | "budget" | "library";

interface Limits {
  budget: number;
  daily: number;
  perAccount: number;
}

function positive(value: string | undefined, name: string): number {
  const parsed = Number(value);
  if (!value || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a number above 0`);
  }
  return parsed;
}

export function limitsOf(env: Env): Limits {
  return {
    budget: positive(env.BROWSER_BUDGET_USD, "BROWSER_BUDGET_USD"),
    daily: positive(env.BROWSER_DAILY, "BROWSER_DAILY"),
    perAccount: positive(env.BROWSER_DAILY_ACCOUNT, "BROWSER_DAILY_ACCOUNT"),
  };
}

function nextMonthS(nowS: number): number {
  const now = new Date(nowS * 1000);
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
}

export const COUNTED = "(state <> 'failed' OR started_at IS NOT NULL)";

async function limitOf(env: Env, osuId: number, nowS: number): Promise<{ limit: Limit; retryAfter: number } | null> {
  if (!(await libraryReady(env.LIBRARY))) {
    return { limit: "library", retryAfter: 1800 };
  }
  const limits = limitsOf(env);
  const since = nowS - DAY_S;
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM browser_scans WHERE osu_id = ? AND created_at > ? AND ${COUNTED}) AS mine, (SELECT MIN(created_at) FROM browser_scans WHERE osu_id = ? AND created_at > ? AND ${COUNTED}) AS first_mine, (SELECT COUNT(*) FROM browser_scans WHERE created_at > ? AND ${COUNTED}) AS everyone, (SELECT usd FROM browser_spend WHERE month = ?) AS usd`,
  )
    .bind(osuId, since, osuId, since, since, monthOf(nowS))
    .first<{ mine: number; first_mine: number | null; everyone: number; usd: number | null }>();
  if ((row?.usd ?? 0) >= limits.budget) {
    return { limit: "budget", retryAfter: nextMonthS(nowS) - nowS };
  }
  if ((row?.everyone ?? 0) >= limits.daily) {
    return { limit: "daily_busy", retryAfter: 3600 };
  }
  if ((row?.mine ?? 0) >= limits.perAccount) {
    return { limit: "daily_limit", retryAfter: Math.max(1, (row?.first_mine ?? nowS) + DAY_S - nowS) };
  }
  return null;
}

async function claimAlert(env: Env, nowS: number, key: string, text: string): Promise<string | null> {
  const month = monthOf(nowS);
  await env.DB.prepare("INSERT INTO browser_spend (month) VALUES (?) ON CONFLICT(month) DO NOTHING").bind(month).run();
  const row = await env.DB.prepare("SELECT alerted FROM browser_spend WHERE month = ?").bind(month).first<{ alerted: string }>();
  const alerted = JSON.parse(row?.alerted ?? "[]") as string[];
  if (alerted.includes(key)) {
    return null;
  }
  const { meta } = await env.DB.prepare("UPDATE browser_spend SET alerted = ? WHERE month = ? AND alerted = ?")
    .bind(JSON.stringify([...alerted, key]), month, row?.alerted ?? "[]")
    .run();
  return meta.changes > 0 ? text : null;
}

async function alertSpend(env: Env, nowS: number, paused: boolean): Promise<void> {
  const { budget } = limitsOf(env);
  const spent = (await env.DB.prepare("SELECT usd FROM browser_spend WHERE month = ?").bind(monthOf(nowS)).first<{ usd: number }>())?.usd ?? 0;
  const lines = [
    spent >= budget * WARN_SHARE
      ? await claimAlert(env, nowS, "budget80", `osu!Scans: сканы на сайте потратили около ${spent.toFixed(2)} $ из ${budget} $ в этом месяце; на ${budget} $ они встанут на паузу до 1-го числа.`)
      : null,
    paused ? await claimAlert(env, nowS, "paused", `osu!Scans: сканы на сайте упёрлись в бюджет ${budget} $ и стоят на паузе до 1-го числа; программа работает.`) : null,
  ].filter((line): line is string => line !== null);
  if (lines.length > 0) {
    await notify(env, lines.join("\n"));
  }
}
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
  const blocked = await limitOf(env, osuId, nowS);
  return json({
    names: await namesOf(env.DB, osuId),
    terms: TERMS_VERSION,
    agreed: agreed !== null,
    wait: await waitOf(env.DB, osuId, nowS),
    limit: blocked?.limit ?? null,
    retry_after: blocked?.retryAfter ?? null,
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
  const blocked = await limitOf(env, osuId, nowS);
  if (blocked) {
    if (blocked.limit === "budget") {
      ctx.waitUntil(alertSpend(env, nowS, true).catch(() => undefined));
    }
    return json({ error: blocked.limit, retry_after: blocked.retryAfter }, blocked.limit === "daily_limit" ? 429 : 503);
  }
  const queued = await env.DB.prepare("SELECT COUNT(*) AS count FROM browser_scans WHERE state = 'queued'").first<{ count: number }>();
  if ((queued?.count ?? 0) >= MAX_QUEUED) {
    return json({ error: "busy" }, 503);
  }
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size < 18 || !request.body) {
    return json({ error: "bad_request" }, size > 0 ? 400 : 411);
  }
  if (size > MAX_BUNDLE) {
    return json({ error: "too_big", max_bytes: MAX_BUNDLE }, 413);
  }
  const id = randomToken(ID_BYTES);
  const fixed = new FixedLengthStream(size);
  const copied = request.body.pipeTo(fixed.writable).catch(() => undefined);
  try {
    await env.SUBMISSIONS.put(bundleKey(id), fixed.readable, { httpMetadata: { contentType: "application/gzip" } });
    await copied;
  } catch {
    await copied;
    await env.SUBMISSIONS.delete(bundleKey(id));
    return json({ error: "bad_request" }, 400);
  }
  const start = await env.SUBMISSIONS.get(bundleKey(id), { range: { offset: 0, length: 2 } });
  const magic = start ? new Uint8Array(await start.arrayBuffer()) : null;
  if (!magic || magic[0] !== 0x1f || magic[1] !== 0x8b) {
    await env.SUBMISSIONS.delete(bundleKey(id));
    return json({ error: "bad_request" }, 400);
  }
  const inserted = await env.DB.batch([
    env.DB.prepare("INSERT INTO terms (osu_id, version, agreed_at) VALUES (?, ?, ?) ON CONFLICT(osu_id, version) DO NOTHING").bind(osuId, TERMS_VERSION, nowS),
    env.DB.prepare(
      "INSERT INTO browser_scans (id, osu_id, created_at, terms, size, state) SELECT ?, ?, ?, ?, ?, 'queued' WHERE NOT EXISTS (SELECT 1 FROM browser_scans WHERE osu_id = ? AND state IN ('queued', 'running'))",
    ).bind(id, osuId, nowS, TERMS_VERSION, size, osuId),
  ])
    .then(([, row]) => row)
    .catch(async (error: unknown) => {
      await env.SUBMISSIONS.delete(bundleKey(id));
      throw error;
    });
  if (inserted.meta.changes === 0) {
    await env.SUBMISSIONS.delete(bundleKey(id));
    return json({ error: "scan_running" }, 409);
  }
  ctx.waitUntil(kick(env));
  ctx.waitUntil(alertSpend(env, nowS, false).catch(() => undefined));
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
