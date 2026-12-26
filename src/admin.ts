import { settings, webSessionOf } from "./auth";
import { budgetOf, costOf, usageOf } from "./budget";
import { COUNTED, limitsOf } from "./browser";
import type { Env } from "./env";
import { gateOf } from "./gate";
import { removePictures } from "./images";
import { notify } from "./notify";
import { forgetUnused } from "./replays";
import { monthOf, scanCost } from "./scanning";
import { json } from "./submissions";

const FLAGGED_WAITING =
  "SELECT COUNT(*) AS count FROM checks c JOIN submissions s ON s.id = c.submission_id WHERE c.verdict IN ('flagged', 'failed') AND s.visibility = 'public' AND s.status = 'unverified'";
const PAGE = 50;
const DAY_S = 86_400;
const ID = "[A-Za-z0-9_-]{8,64}";
const STATUSES = new Set(["unverified", "verified", "hidden", "rejected"]);
const VIEWS: Record<string, string> = {
  all: "1 = 1",
  waiting: "s.status = 'unverified' AND s.visibility = 'public' AND c.verdict IS NULL",
  flagged: "c.verdict IN ('flagged', 'failed')",
  hidden: "s.status IN ('hidden', 'rejected')",
};

function admins(env: Env): Set<number> {
  return new Set(
    (env.ADMIN_IDS ?? "")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isInteger(value) && value > 0),
  );
}

async function adminOf(request: Request, env: Env, nowS: number): Promise<number | null> {
  const osuId = await webSessionOf(request, env.DB, nowS);
  return osuId !== null && admins(env).has(osuId) ? osuId : null;
}

function note(env: Env, nowS: number, osuId: number, action: string, id: string | null, detail: string | null): D1PreparedStatement {
  return env.DB.prepare("INSERT INTO admin_log (at, osu_id, action, submission_id, detail) VALUES (?, ?, ?, ?, ?)").bind(nowS, osuId, action, id, detail);
}

function requeue(env: Env, nowS: number, id: string): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO checks (submission_id, queued_at) VALUES (?, ?) ON CONFLICT(submission_id) DO UPDATE SET verdict = NULL, notes = NULL, attempts = 0, checked_at = NULL, queued_at = excluded.queued_at",
  ).bind(id, nowS);
}

async function list(env: Env, url: URL): Promise<Response> {
  const view = VIEWS[url.searchParams.get("view") ?? "all"] ?? VIEWS.all;
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.osu_id, a.username, s.created_at, s.made_at, s.published_at, s.visibility, s.status, s.lost_pp, s.global_rank, c.verdict, c.attempts, c.checked_at, COALESCE(json_array_length(c.notes), 0) AS notes, (SELECT COUNT(*) FROM submission_replays r WHERE r.submission_id = s.id) AS replays, COUNT(*) OVER () AS total FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id LEFT JOIN checks c ON c.submission_id = s.id WHERE (s.visibility = 'public' OR s.status IN ('hidden', 'rejected')) AND (${view}) ORDER BY COALESCE(s.published_at, s.created_at) DESC, s.id LIMIT ? OFFSET ?`,
  )
    .bind(PAGE, Number.isInteger(offset) && offset >= 0 ? offset : 0)
    .all<Record<string, unknown> & { total: number }>();
  const summary = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM submissions WHERE visibility = 'public') AS published, (SELECT COUNT(*) FROM checks c JOIN submissions s ON s.id = c.submission_id WHERE c.verdict IS NULL AND s.visibility = 'public' AND s.status = 'unverified') AS waiting, (SELECT COUNT(*) FROM checks WHERE verdict IN ('flagged', 'failed')) AS flagged, (${FLAGGED_WAITING}) AS flagged_waiting, (SELECT COUNT(*) FROM submissions WHERE status IN ('hidden', 'rejected')) AS hidden`,
  ).first();
  return json({ summary, total: results[0]?.total ?? 0, rows: results.map(({ total: _total, ...row }) => row) });
}

async function one(env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT s.id, s.osu_id, a.username, a.previous_names, s.created_at, s.made_at, s.published_at, s.visibility, s.status, s.current_pp, s.potential_pp, s.lost_pp, s.global_rank, s.lost_total, s.lost_ranked, s.app, s.formula, c.verdict, c.notes, c.attempts, c.queued_at, c.checked_at, (SELECT COUNT(*) FROM submission_replays r WHERE r.submission_id = s.id) AS replays FROM submissions s JOIN accounts a ON a.osu_id = s.osu_id LEFT JOIN checks c ON c.submission_id = s.id WHERE s.id = ?",
  )
    .bind(id)
    .first<Record<string, unknown>>();
  if (!row) {
    return json({ error: "not_found" }, 404);
  }
  const parse = (value: unknown) => {
    try {
      return typeof value === "string" ? JSON.parse(value) : null;
    } catch {
      return null;
    }
  };
  return json({ ...row, notes: parse(row.notes) ?? [], previous_names: parse(row.previous_names) ?? [] });
}

async function act(request: Request, env: Env, nowS: number, osuId: number, id: string, action: string): Promise<Response> {
  const exists = await env.DB.prepare("SELECT status FROM submissions WHERE id = ?").bind(id).first<{ status: string }>();
  if (!exists) {
    return json({ error: "not_found" }, 404);
  }
  if (action === "status") {
    let body: { status?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      return json({ error: "bad_request" }, 400);
    }
    const status = typeof body.status === "string" && STATUSES.has(body.status) ? body.status : null;
    if (!status) {
      return json({ error: "bad_status" }, 400);
    }
    const statements = [env.DB.prepare("UPDATE submissions SET status = ? WHERE id = ?").bind(status, id), note(env, nowS, osuId, "status", id, `${exists.status} -> ${status}`)];
    if (status === "unverified") {
      statements.push(requeue(env, nowS, id));
    }
    await env.DB.batch(statements);
    return json({ id, status });
  }
  if (action === "recheck") {
    await env.DB.batch([
      env.DB.prepare("UPDATE submissions SET status = 'unverified' WHERE id = ?").bind(id),
      requeue(env, nowS, id),
      note(env, nowS, osuId, "recheck", id, null),
    ]);
    return json({ id, status: "unverified" });
  }
  const [removed] = await env.DB.batch<{ sha256: string }>([
    env.DB.prepare("DELETE FROM submission_replays WHERE submission_id = ? RETURNING sha256").bind(id),
    note(env, nowS, osuId, "replays", id, null),
  ]);
  await forgetUnused(
    env,
    removed.results.map((result) => result.sha256),
  );
  return json({ id, removed: removed.results.length });
}

async function moderate(env: Env, nowS: number, osuId: number, player: number, action: string): Promise<Response> {
  if (action === "unblock") {
    await env.DB.batch([env.DB.prepare("DELETE FROM picture_blocks WHERE osu_id = ?").bind(player), note(env, nowS, osuId, "pictures_unblock", null, `player ${player}`)]);
    return json({ osu_id: player, blocked: false });
  }
  if (action === "block") {
    await env.DB.prepare("INSERT INTO picture_blocks (osu_id, at, by_id) VALUES (?, ?, ?) ON CONFLICT(osu_id) DO NOTHING").bind(player, nowS, osuId).run();
  }
  const removed = await removePictures(env, player);
  await note(env, nowS, osuId, `pictures_${action}`, null, `player ${player}, ${removed} removed`).run();
  return json(action === "block" ? { osu_id: player, blocked: true, removed } : { osu_id: player, removed });
}

async function accounts(env: Env, url: URL, nowS: number): Promise<Response> {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const { results } = await env.DB.prepare(
    "SELECT a.osu_id, a.username, a.created_at, a.seen_at, (SELECT COUNT(*) FROM submissions s WHERE s.osu_id = a.osu_id) AS scans, (SELECT COUNT(*) FROM submissions s WHERE s.osu_id = a.osu_id AND s.visibility = 'public') AS published, EXISTS (SELECT 1 FROM sessions t WHERE t.osu_id = a.osu_id AND t.kind = 'app' AND t.expires_at > ?) AS app, EXISTS (SELECT 1 FROM sessions t WHERE t.osu_id = a.osu_id AND t.kind = 'web' AND t.expires_at > ?) AS web, (SELECT COUNT(*) FROM images i WHERE i.osu_id = a.osu_id) AS pictures, EXISTS (SELECT 1 FROM picture_blocks b WHERE b.osu_id = a.osu_id) AS pictures_blocked, COUNT(*) OVER () AS total FROM accounts a ORDER BY a.seen_at DESC, a.osu_id LIMIT ? OFFSET ?",
  )
    .bind(nowS, nowS, PAGE, Number.isInteger(offset) && offset >= 0 ? offset : 0)
    .all<Record<string, unknown> & { total: number; app: number; web: number; pictures_blocked: number }>();
  const summary = await env.DB.prepare(
    "SELECT COUNT(*) AS accounts, COALESCE(SUM(created_at >= ?), 0) AS new_day, COALESCE(SUM(seen_at >= ?), 0) AS seen_day FROM accounts",
  )
    .bind(nowS - DAY_S, nowS - DAY_S)
    .first();
  return json({
    summary,
    total: results[0]?.total ?? 0,
    rows: results.map(({ total: _total, app, web, pictures_blocked, ...row }) => ({ ...row, app: app === 1, web: web === 1, pictures_blocked: pictures_blocked === 1 })),
  });
}

function offsetOf(url: URL): number {
  const offset = Number(url.searchParams.get("offset") ?? "0");
  return Number.isInteger(offset) && offset >= 0 ? offset : 0;
}

async function overview(env: Env, nowS: number): Promise<Response> {
  const limits = limitsOf(env);
  const month = monthOf(nowS);
  const day = nowS - DAY_S;
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM accounts WHERE created_at >= ?) AS new_day, (SELECT COUNT(*) FROM accounts WHERE seen_at >= ?) AS seen_day, (SELECT COUNT(*) FROM submissions) AS scans, (SELECT COUNT(*) FROM submissions WHERE created_at >= ?) AS scans_day, (SELECT COUNT(*) FROM submissions WHERE visibility = 'public') AS public, (SELECT COUNT(*) FROM browser_scans WHERE created_at > ? AND ${COUNTED}) AS site_day, (SELECT COUNT(*) FROM browser_scans WHERE created_at > ? AND state = 'failed') AS site_failed_day, (SELECT COUNT(*) FROM browser_scans WHERE state = 'queued') AS site_queued, (SELECT COUNT(*) FROM browser_scans WHERE state = 'running') AS site_running, (SELECT scans FROM browser_spend WHERE month = ?) AS site_month, (SELECT usd FROM browser_spend WHERE month = ?) AS site_usd, (SELECT COUNT(*) FROM images) AS pictures, (SELECT COUNT(*) FROM replays) AS replays`,
  )
    .bind(day, day, day, day, day, month, month)
    .first<Record<string, number | null>>();
  const value = (name: string) => row?.[name] ?? 0;
  const usage = await usageOf(env, nowS);
  return json({
    accounts: { total: value("accounts"), new_day: value("new_day"), seen_day: value("seen_day") },
    scans: { total: value("scans"), day: value("scans_day"), public: value("public") },
    site: {
      day: value("site_day"),
      failed_day: value("site_failed_day"),
      daily: limits.daily,
      per_account: limits.perAccount,
      queued: value("site_queued"),
      running: value("site_running"),
      month_scans: value("site_month"),
      month_usd: value("site_usd"),
      budget: limits.budget,
    },
    storage: {
      bytes: usage.bytes,
      class_a: usage.classA,
      usd: costOf(usage.bytes, usage.classA),
      budget: budgetOf(env),
      pictures: value("pictures"),
      replays: value("replays"),
    },
  });
}

async function siteScans(env: Env, url: URL): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT b.id, b.osu_id, a.username, b.created_at, b.state, b.stage, b.done, b.total, b.size, b.started_at, b.finished_at, b.error, b.submission_id, COUNT(*) OVER () AS rows_total FROM browser_scans b LEFT JOIN accounts a ON a.osu_id = b.osu_id ORDER BY b.created_at DESC, b.id LIMIT ? OFFSET ?",
  )
    .bind(PAGE, offsetOf(url))
    .all<Record<string, unknown> & { rows_total: number; started_at: number | null; finished_at: number | null }>();
  return json({
    total: results[0]?.rows_total ?? 0,
    rows: results.map(({ rows_total: _total, ...row }) => ({
      ...row,
      usd: row.started_at !== null && row.finished_at !== null ? scanCost(row.finished_at - row.started_at) : null,
    })),
  });
}

async function account(env: Env, osuId: number, nowS: number): Promise<Response> {
  const found = await env.DB.prepare("SELECT osu_id, username, previous_names, created_at, seen_at FROM accounts WHERE osu_id = ?").bind(osuId).first();
  if (!found) {
    return json({ error: "not_found" }, 404);
  }
  const owned = "SELECT r.sha256 FROM submission_replays r JOIN submissions s ON s.id = r.submission_id WHERE s.osu_id = ?";
  const [scans, site, sessions, files] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT s.id, s.created_at, s.made_at, s.published_at, s.visibility, s.status, s.current_pp, s.lost_pp, s.app, s.formula, (SELECT COUNT(*) FROM submission_replays r WHERE r.submission_id = s.id) AS replays FROM submissions s WHERE s.osu_id = ? ORDER BY s.created_at DESC LIMIT 50",
    ).bind(osuId),
    env.DB.prepare(
      "SELECT id, created_at, state, stage, started_at, finished_at, error, submission_id FROM browser_scans WHERE osu_id = ? ORDER BY created_at DESC LIMIT 50",
    ).bind(osuId),
    env.DB.prepare(
      "SELECT kind, COUNT(*) AS count, MAX(created_at) AS last_created, MAX(expires_at) AS expires FROM sessions WHERE osu_id = ? AND expires_at > ? GROUP BY kind ORDER BY kind",
    ).bind(osuId, nowS),
    env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM images WHERE osu_id = ?) AS pictures, EXISTS (SELECT 1 FROM picture_blocks WHERE osu_id = ?) AS pictures_blocked, (SELECT COUNT(DISTINCT sha256) FROM (${owned})) AS replay_files, (SELECT COALESCE(SUM(size), 0) FROM replays WHERE sha256 IN (${owned})) AS replay_bytes`,
    ).bind(osuId, osuId, osuId, osuId),
  ]);
  const totals = files.results[0] ?? {};
  return json({
    account: found,
    scans: scans.results,
    site_scans: site.results,
    sessions: sessions.results,
    files: { ...totals, pictures_blocked: totals.pictures_blocked === 1 },
  });
}

async function log(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT at, osu_id, username, action, submission_id, detail FROM (
      SELECT l.at, l.osu_id, a.username, l.action, l.submission_id, l.detail, l.id FROM admin_log l LEFT JOIN accounts a ON a.osu_id = l.osu_id
      UNION ALL SELECT at, NULL, NULL, 'scan_report', NULL, detail, id FROM scan_reports
    ) ORDER BY at DESC, id DESC LIMIT 100`,
  ).all();
  return json(results);
}

export async function admin(request: Request, env: Env, nowS: number, path: string, url: URL): Promise<Response> {
  const osuId = await adminOf(request, env, nowS);
  if (osuId === null) {
    return json({ error: "not_found" }, 404);
  }
  if (request.method === "POST") {
    if (request.headers.get("origin") !== settings(env).site) {
      return json({ error: "forbidden" }, 403);
    }
    if (path === "notify") {
      const sent = await notify(env, "osu!Scans: тестовая тревога из админки. Раз ты это читаешь, тревоги с сервера доходят.");
      await note(env, nowS, osuId, "notify", null, sent ? "sent" : "failed").run();
      return json({ sent });
    }
    const pictures = path.match(/^pictures\/(\d{1,10})\/(remove|block|unblock)$/);
    if (pictures) {
      return moderate(env, nowS, osuId, Number(pictures[1]), pictures[2]);
    }
    const action = path.match(new RegExp(`^scans/(${ID})/(status|recheck|replays)$`));
    return action ? act(request, env, nowS, osuId, action[1], action[2]) : json({ error: "not_found" }, 404);
  }
  if (request.method !== "GET") {
    return json({ error: "method_not_allowed" }, 405);
  }
  if (path === "me") {
    const waiting = await env.DB.prepare(FLAGGED_WAITING).first<{ count: number }>();
    return json({ admin: true, osu_id: osuId, flagged_waiting: waiting?.count ?? 0 });
  }
  if (path === "scans") {
    return list(env, url);
  }
  if (path === "log") {
    return log(env);
  }
  if (path === "accounts") {
    return accounts(env, url, nowS);
  }
  if (path === "restore") {
    return Response.json(await gateOf(env).restoreStats(), { headers: { "cache-control": "private, no-store" } });
  }
  if (path === "overview") {
    return overview(env, nowS);
  }
  if (path === "site-scans") {
    return siteScans(env, url);
  }
  const player = path.match(/^accounts\/(\d{1,10})$/);
  if (player) {
    return account(env, Number(player[1]), nowS);
  }
  const detail = path.match(new RegExp(`^scans/(${ID})$`));
  return detail ? one(env, detail[1]) : json({ error: "not_found" }, 404);
}
