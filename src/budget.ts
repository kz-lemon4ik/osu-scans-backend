import type { Env } from "./env";
import { notify } from "./notify";

const FREE_BYTES = 10e9;
const GB = 1e9;
const PER_GB_MONTH = 0.015;
const FREE_CLASS_A = 1_000_000;
const PER_MILLION_CLASS_A = 4.5;
const WARN_SHARE = 0.8;
const PAUSE_RETRY_S = 3600;
export const MONTHLY_WRITES = 1_000;

export interface Usage {
  bytes: number;
  classA: number;
  alerted: string[];
}

function monthOf(nowS: number): string {
  return new Date(nowS * 1000).toISOString().slice(0, 7);
}

export function costOf(bytes: number, classA: number): number {
  return (Math.max(0, bytes - FREE_BYTES) / GB) * PER_GB_MONTH + (Math.max(0, classA - FREE_CLASS_A) / 1e6) * PER_MILLION_CLASS_A;
}

export function budgetOf(env: Env): number {
  const budget = Number(env.REPLAY_BUDGET_USD);
  if (!env.REPLAY_BUDGET_USD || !Number.isFinite(budget) || budget <= 0) {
    throw new Error("REPLAY_BUDGET_USD must be a number above 0");
  }
  return budget;
}

export async function usageOf(env: Env, nowS: number): Promise<Usage> {
  const month = monthOf(nowS);
  const row = await env.DB.prepare(
    "SELECT (SELECT COALESCE(SUM(size), 0) FROM replays) + (SELECT COALESCE(SUM(size), 0) FROM submissions) AS bytes, (SELECT class_a FROM storage_usage WHERE month = ?) AS class_a, (SELECT alerted FROM storage_usage WHERE month = ?) AS alerted",
  )
    .bind(month, month)
    .first<{ bytes: number; class_a: number | null; alerted: string | null }>();
  return { bytes: row?.bytes ?? 0, classA: row?.class_a ?? 0, alerted: JSON.parse(row?.alerted ?? "[]") as string[] };
}

export async function countPut(env: Env, nowS: number): Promise<void> {
  await env.DB.prepare("INSERT INTO storage_usage (month, class_a) VALUES (?, 1) ON CONFLICT(month) DO UPDATE SET class_a = class_a + 1")
    .bind(monthOf(nowS))
    .run();
}

export async function takeWrite(env: Env, osuId: number, nowS: number): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    "INSERT INTO replay_writes (osu_id, month, puts) VALUES (?, ?, 1) ON CONFLICT(osu_id, month) DO UPDATE SET puts = puts + 1 WHERE puts < ?",
  )
    .bind(osuId, monthOf(nowS), MONTHLY_WRITES)
    .run();
  return meta.changes > 0;
}

export async function pausedFor(env: Env, nowS: number, bytes: number): Promise<number> {
  const usage = await usageOf(env, nowS);
  return costOf(usage.bytes + bytes, usage.classA + 1) >= budgetOf(env) ? PAUSE_RETRY_S : 0;
}

interface Claim {
  keys: string[];
  text: string;
}

export async function warn(env: Env, nowS: number, ctx: ExecutionContext, paused = false): Promise<void> {
  const claim = await claimAlerts(env, nowS, paused).catch(() => null);
  if (claim) {
    ctx.waitUntil(deliver(env, nowS, claim).catch(() => undefined));
  }
}

async function deliver(env: Env, nowS: number, claim: Claim): Promise<void> {
  if (await notify(env, claim.text)) {
    return;
  }
  const { alerted } = await usageOf(env, nowS);
  await env.DB.prepare("UPDATE storage_usage SET alerted = ? WHERE month = ?")
    .bind(JSON.stringify(alerted.filter((key) => !claim.keys.includes(key))), monthOf(nowS))
    .run();
}

async function claimAlerts(env: Env, nowS: number, paused: boolean): Promise<Claim | null> {
  const usage = await usageOf(env, nowS);
  const budget = budgetOf(env);
  const cost = costOf(usage.bytes, usage.classA);
  const dollars = Math.floor(cost);
  const due: [string, string][] = [];
  if (usage.bytes >= FREE_BYTES) {
    due.push(["10gb", `Lost Scores: в R2 уже ${(usage.bytes / GB).toFixed(1)} ГБ, бесплатные 10 ГБ кончились.`]);
  }
  if (dollars >= 1) {
    due.push(
      ...Array.from({ length: dollars }, (_, index): [string, string] => [`usd${index + 1}`, `Lost Scores: хранилище R2 стоит уже ${dollars} $ в месяц.`]),
    );
  }
  if (cost >= budget * WARN_SHARE) {
    due.push(["budget80", `Lost Scores: это 80% бюджета ${budget} $; на ${budget} $ загрузка реплеев встанет на паузу.`]);
  }
  if (paused) {
    due.push(["paused", `Lost Scores: реплеи упёрлись в бюджет ${budget} $ в месяц, новые загрузки на паузе; программа держит их в очереди.`]);
  }
  const fresh = due.filter(([key]) => !usage.alerted.includes(key));
  if (fresh.length === 0) {
    return null;
  }
  const keys = fresh.map(([key]) => key);
  const { meta } = await env.DB.prepare(
    "INSERT INTO storage_usage (month, alerted) VALUES (?, ?) ON CONFLICT(month) DO UPDATE SET alerted = excluded.alerted WHERE storage_usage.alerted = ?",
  )
    .bind(monthOf(nowS), JSON.stringify([...usage.alerted, ...keys]), JSON.stringify(usage.alerted))
    .run();
  return meta.changes > 0 ? { keys, text: [...new Set(fresh.map(([, line]) => line))].join("\n") } : null;
}
