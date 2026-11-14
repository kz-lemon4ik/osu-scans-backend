import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { type Token, getApi, requestToken } from "./osu";
import { record, slotDelay } from "./window";

export interface QueueStats {
  maps: number;
  scans: number;
}

export type GateAnswer =
  | { kind: "ok"; status: number; body: string }
  | { kind: "busy"; retryAfter: number }
  | { kind: "busy_today" }
  | { kind: "unavailable" };

interface Day {
  date: string;
  count: number;
}

const CACHE_MS = 5 * 60_000;
const TOKEN_MARGIN_MS = 5 * 60_000;

export class OsuGate extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS cache (path TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)",
      );
    });
  }

  async stats(): Promise<QueueStats> {
    return { maps: 0, scans: 0 };
  }

  async player(path: string): Promise<GateAnswer> {
    if (!(await this.admit())) {
      return { kind: "busy_today" };
    }
    const now = Date.now();
    const cached = this.ctx.storage.sql
      .exec<{ status: number; body: string; at: number }>("SELECT status, body, at FROM cache WHERE path = ?", path)
      .toArray()[0];
    if (cached && now - cached.at < CACHE_MS) {
      return { kind: "ok", status: cached.status, body: cached.body };
    }
    const token = await this.ctx.storage.get<Token>("token");
    const fresh = token !== undefined && token.expiresAt - TOKEN_MARGIN_MS > now;
    const wait = await this.takeSlots(fresh ? 1 : 2, now);
    if (wait > 0) {
      return { kind: "busy", retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
    }
    let value: string;
    try {
      value = fresh ? token.value : await this.renewToken(now);
    } catch {
      return { kind: "unavailable" };
    }
    const response = await getApi(path, value);
    if (response.status === 429) {
      const after = Number(response.headers.get("retry-after"));
      return { kind: "busy", retryAfter: Number.isFinite(after) && after > 0 ? after : 60 };
    }
    const body = await response.text();
    if (response.status === 200 || response.status === 404) {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO cache (path, status, body, at) VALUES (?, ?, ?, ?)",
        path,
        response.status,
        body,
        now,
      );
    }
    return { kind: "ok", status: response.status, body };
  }

  private async renewToken(now: number): Promise<string> {
    const token = await requestToken(this.env.OSU_CLIENT_ID, this.env.OSU_CLIENT_SECRET, now);
    await this.ctx.storage.put("token", token);
    return token.value;
  }

  private async takeSlots(count: number, now: number): Promise<number> {
    const limit = Number(this.env.OSU_RATE_PER_MINUTE);
    let calls = (await this.ctx.storage.get<number[]>("calls")) ?? [];
    const wait = slotDelay(calls, now, limit - count + 1);
    if (wait > 0) {
      return wait;
    }
    for (let i = 0; i < count; i++) {
      calls = record(calls, now, limit);
    }
    await this.ctx.storage.put("calls", calls);
    return 0;
  }

  private async admit(): Promise<boolean> {
    const date = new Date().toISOString().slice(0, 10);
    const day = await this.ctx.storage.get<Day>("day");
    const count = day?.date === date ? day.count : 0;
    if (count >= Number(this.env.DAILY_CEILING)) {
      return false;
    }
    await this.ctx.storage.put("day", { date, count: count + 1 });
    return true;
  }
}
