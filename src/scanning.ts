import { randomToken, sha256Hex } from "./auth";

export interface ScanStore {
  DB: D1Database;
  SUBMISSIONS: R2Bucket;
}

export interface Job {
  id: string;
  osu_id: number;
  username: string;
  terms: string;
  token: string;
  slot: string;
}

export interface WaitingReplay {
  row: number;
  file: string;
}

export type Outcome = { state: "done"; submission_id: string; replays: WaitingReplay[]; warning?: string } | { state: "failed"; error: string };

export const BOX_VCPU = 2;
export const BOX_MEMORY_GIB = 6;
export const BOX_DISK_GB = 6;
const PER_VCPU_S = 0.00002;
const PER_GIB_S = 0.0000025;
const PER_GB_DISK_S = 0.00000007;
export const PER_SCAN_USD = 0.003;
export const SCAN_SESSION_S = 3600;
export const STALE_S = 20 * 60;
export const KEEP_S = 7 * 86_400;
export const STAGES = ["starting", "replays", "maps", "scan", "pictures"] as const;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_WAITING = 200;
const MAX_TEXT = 300;

export function monthOf(nowS: number): string {
  return new Date(nowS * 1000).toISOString().slice(0, 7);
}

export function scanCost(seconds: number): number {
  const perSecond = BOX_VCPU * PER_VCPU_S + BOX_MEMORY_GIB * PER_GIB_S + BOX_DISK_GB * PER_GB_DISK_S;
  return Math.max(0, seconds) * perSecond + PER_SCAN_USD;
}

export const LIBRARY_META = "library/meta.json";

export async function libraryReady(library: R2Bucket): Promise<boolean> {
  return (await library.head(LIBRARY_META)) !== null;
}

export function bundleKey(id: string): string {
  return `browser/${id}`;
}

export async function claim(store: ScanStore, slot: string, nowS: number): Promise<Job | null> {
  const next = await store.DB.prepare(
    "SELECT b.id, b.osu_id, b.terms, a.username FROM browser_scans b JOIN accounts a ON a.osu_id = b.osu_id WHERE b.state = 'queued' ORDER BY b.created_at, b.id LIMIT 1",
  ).first<{ id: string; osu_id: number; terms: string; username: string }>();
  if (!next) {
    return null;
  }
  const token = randomToken();
  const hash = await sha256Hex(token);
  const [taken] = await store.DB.batch([
    store.DB.prepare(
      "UPDATE browser_scans SET state = 'running', slot = ?, started_at = ?, session_hash = ?, stage = 'starting', done = NULL, total = NULL WHERE id = ? AND state = 'queued' AND NOT EXISTS (SELECT 1 FROM browser_scans WHERE slot = ? AND state = 'running')",
    ).bind(slot, nowS, hash, next.id, slot),
    store.DB.prepare(
      "INSERT INTO sessions (token_hash, osu_id, kind, created_at, expires_at) SELECT ?, ?, 'scan', ?, ? WHERE EXISTS (SELECT 1 FROM browser_scans WHERE id = ? AND session_hash = ? AND state = 'running')",
    ).bind(hash, next.osu_id, nowS, nowS + SCAN_SESSION_S, next.id, hash),
  ]);
  if (taken.meta.changes === 0) {
    return null;
  }
  return { id: next.id, osu_id: next.osu_id, username: next.username, terms: next.terms, token, slot };
}

export async function giveBack(store: ScanStore, id: string): Promise<void> {
  await store.DB.batch([
    store.DB.prepare("DELETE FROM sessions WHERE token_hash = (SELECT session_hash FROM browser_scans WHERE id = ? AND state = 'running')").bind(id),
    store.DB.prepare(
      "UPDATE browser_scans SET state = 'queued', slot = NULL, started_at = NULL, session_hash = NULL, stage = NULL WHERE id = ? AND state = 'running'",
    ).bind(id),
  ]);
}

export async function busySlots(store: ScanStore): Promise<Set<string>> {
  const { results } = await store.DB.prepare("SELECT slot FROM browser_scans WHERE state = 'running' AND slot IS NOT NULL").all<{ slot: string }>();
  return new Set(results.map((row) => row.slot));
}

export async function report(store: ScanStore, id: string, stage: string, done: number | null, total: number | null): Promise<boolean> {
  if (!(STAGES as readonly string[]).includes(stage)) {
    return false;
  }
  const count = (value: number | null) => (value !== null && Number.isSafeInteger(value) && value >= 0 ? value : null);
  const updated = await store.DB.prepare("UPDATE browser_scans SET stage = ?, done = ?, total = ? WHERE id = ? AND state = 'running'")
    .bind(stage, count(done), count(total), id)
    .run();
  return updated.meta.changes > 0;
}

function shortText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, MAX_TEXT) : null;
}

export function outcomeOf(value: unknown): Outcome | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const sent = value as Record<string, unknown>;
  if (sent.state === "failed") {
    return { state: "failed", error: shortText(sent.error) ?? "The scan stopped" };
  }
  if (sent.state !== "done" || typeof sent.submission_id !== "string" || !SUBMISSION_ID.test(sent.submission_id) || !Array.isArray(sent.replays)) {
    return null;
  }
  const replays: WaitingReplay[] = [];
  for (const entry of sent.replays.slice(0, MAX_WAITING)) {
    const row = (entry as Record<string, unknown> | null)?.row;
    const file = (entry as Record<string, unknown> | null)?.file;
    if (typeof row !== "number" || !Number.isSafeInteger(row) || row < 0 || row > 99_999) {
      return null;
    }
    if (typeof file !== "string" || file.length > MAX_TEXT || !file.toLowerCase().endsWith(".osr") || /[\\/\0]/.test(file)) {
      return null;
    }
    replays.push({ row, file });
  }
  const warning = shortText(sent.warning);
  return { state: "done", submission_id: sent.submission_id, replays, ...(warning ? { warning } : {}) };
}

export async function finish(store: ScanStore, id: string, outcome: Outcome, nowS: number): Promise<boolean> {
  const job = await store.DB.prepare("SELECT osu_id, session_hash, started_at FROM browser_scans WHERE id = ? AND state = 'running'")
    .bind(id)
    .first<{ osu_id: number; session_hash: string | null; started_at: number | null }>();
  if (!job) {
    return false;
  }
  let ending = outcome;
  if (ending.state === "done") {
    const owned = await store.DB.prepare("SELECT 1 FROM submissions WHERE id = ? AND osu_id = ?").bind(ending.submission_id, job.osu_id).first();
    if (!owned) {
      ending = { state: "failed", error: "The scan was not saved" };
    }
  }
  const done = ending.state === "done" ? ending : null;
  const [finished] = await store.DB.batch([
    store.DB.prepare(
      "UPDATE browser_scans SET state = ?, finished_at = ?, slot = NULL, session_hash = NULL, error = ?, submission_id = ?, replays = ? WHERE id = ? AND state = 'running'",
    ).bind(
      ending.state,
      nowS,
      ending.state === "failed" ? ending.error : (done?.warning ?? null),
      done?.submission_id ?? null,
      done ? JSON.stringify(done.replays) : null,
      id,
    ),
    store.DB.prepare("DELETE FROM sessions WHERE token_hash = ? AND kind = 'scan'").bind(job.session_hash ?? ""),
  ]);
  if (finished.meta.changes > 0) {
    await store.DB.prepare("INSERT INTO browser_spend (month, scans, usd) VALUES (?, 1, ?) ON CONFLICT(month) DO UPDATE SET scans = scans + 1, usd = usd + excluded.usd")
      .bind(monthOf(nowS), scanCost(nowS - (job.started_at ?? nowS)))
      .run();
  }
  await store.SUBMISSIONS.delete(bundleKey(id));
  return true;
}

export const START_WITHIN_S = 30 * 60;

export async function expire(store: ScanStore, nowS: number): Promise<void> {
  const { results: unstarted } = await store.DB.prepare("UPDATE browser_scans SET state = 'failed', finished_at = ?, error = 'The scan did not start in time' WHERE state = 'queued' AND created_at < ? RETURNING id")
    .bind(nowS, nowS - START_WITHIN_S)
    .all<{ id: string }>();
  if (unstarted.length > 0) {
    await store.SUBMISSIONS.delete(unstarted.map(({ id }) => bundleKey(id)));
  }
  const { results } = await store.DB.prepare("SELECT id FROM browser_scans WHERE state = 'running' AND started_at < ?")
    .bind(nowS - STALE_S)
    .all<{ id: string }>();
  for (const { id } of results) {
    await finish(store, id, { state: "failed", error: "The scan took too long" }, nowS);
  }
  const { results: old } = await store.DB.prepare("SELECT id FROM browser_scans WHERE created_at < ?").bind(nowS - KEEP_S).all<{ id: string }>();
  if (old.length > 0) {
    await store.SUBMISSIONS.delete(old.map(({ id }) => bundleKey(id)));
    await store.DB.prepare("DELETE FROM browser_scans WHERE created_at < ? AND state IN ('done', 'failed')").bind(nowS - KEEP_S).run();
  }
  await store.DB.prepare("DELETE FROM sessions WHERE kind = 'scan' AND expires_at <= ?").bind(nowS).run();
}
