import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { type Token, getApi, requestToken } from "./osu";
import { record, slotDelay } from "./window";

export interface QueueStats {
  maps: number;
  scans: number;
}

export type EnqueueAnswer = { kind: "queued"; retryAfter: number } | { kind: "busy_today" };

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
const PLAYER_HEADROOM = 5;
const BATCH = 50;
const ITEM_TTL_MS = 24 * 3_600_000;
const BACKOFF_CAP_MS = 300_000;
const NEXT_RUN_MS = 1000;
const SOURCE_CAP = 2000;
const QUEUE_CAP = 50_000;

interface BeatmapJson {
  id: number;
  checksum: string;
  status: string;
}

export class OsuGate extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS cache (path TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)",
      );
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS queue (item TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, added INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0)",
      );
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS sources (source TEXT PRIMARY KEY, served INTEGER NOT NULL)");
    });
  }

  async stats(): Promise<QueueStats> {
    const row = this.ctx.storage.sql
      .exec<{ maps: number; scans: number }>("SELECT COUNT(*) AS maps, COUNT(DISTINCT source) AS scans FROM queue")
      .one();
    return { maps: row.maps, scans: row.scans };
  }

  async enqueue(source: string, ids: number[], md5s: string[]): Promise<EnqueueAnswer> {
    if (!(await this.admit())) {
      return { kind: "busy_today" };
    }
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const total = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM queue").one().count;
    const mine = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM queue WHERE source = ?", source).one().count;
    let room = Math.max(0, Math.min(SOURCE_CAP - mine, QUEUE_CAP - total));
    const items = [
      ...ids.map((id) => ({ item: `id:${id}`, kind: "id", value: String(id) })),
      ...md5s.map((md5) => ({ item: `md5:${md5}`, kind: "md5", value: md5 })),
    ];
    for (const entry of items) {
      if (room === 0) {
        break;
      }
      const inserted = sql.exec(
        "INSERT OR IGNORE INTO queue (item, source, kind, value, added) VALUES (?, ?, ?, ?, ?)",
        entry.item,
        source,
        entry.kind,
        entry.value,
        now,
      ).rowsWritten;
      room -= inserted > 0 ? 1 : 0;
    }
    sql.exec("INSERT OR IGNORE INTO sources (source, served) VALUES (?, ?)", source, await this.nextTurn());
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(now);
    }
    const active = sql.exec<{ scans: number }>("SELECT COUNT(DISTINCT source) AS scans FROM queue").one().scans;
    const perMinute = Number(this.env.OSU_RATE_PER_MINUTE) - PLAYER_HEADROOM;
    return { kind: "queued", retryAfter: Math.min(60, Math.max(2, Math.ceil((Math.max(1, active) * 60) / perMinute))) };
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM queue WHERE added < ?", now - ITEM_TTL_MS);
    sql.exec("DELETE FROM sources WHERE source NOT IN (SELECT DISTINCT source FROM queue)");
    const ready = sql
      .exec<{ source: string }>(
        "SELECT s.source FROM sources s WHERE EXISTS (SELECT 1 FROM queue q WHERE q.source = s.source AND q.next_at <= ?) ORDER BY s.served ASC, s.source ASC LIMIT 1",
        now,
      )
      .toArray()[0];
    if (!ready) {
      const next = sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM queue").one().at;
      if (next !== null) {
        await this.ctx.storage.setAlarm(Math.max(next, now + NEXT_RUN_MS));
      }
      return;
    }
    const token = await this.ctx.storage.get<Token>("token");
    const fresh = token !== undefined && token.expiresAt - TOKEN_MARGIN_MS > now;
    const limit = Number(this.env.OSU_RATE_PER_MINUTE) - PLAYER_HEADROOM;
    const wait = await this.takeSlots(fresh ? 1 : 2, now, limit);
    if (wait > 0) {
      await this.ctx.storage.setAlarm(now + wait);
      return;
    }
    let items = sql
      .exec<{ item: string; value: string }>(
        "SELECT item, value FROM queue WHERE source = ? AND kind = 'id' AND next_at <= ? ORDER BY rowid LIMIT ?",
        ready.source,
        now,
        BATCH,
      )
      .toArray();
    const byId = items.length > 0;
    if (!byId) {
      items = sql
        .exec<{ item: string; value: string }>(
          "SELECT item, value FROM queue WHERE source = ? AND kind = 'md5' AND next_at <= ? ORDER BY rowid LIMIT 1",
          ready.source,
          now,
        )
        .toArray();
    }
    sql.exec("UPDATE sources SET served = ? WHERE source = ?", await this.nextTurn(), ready.source);
    try {
      const value = fresh ? token.value : await this.renewToken(now);
      const path = byId
        ? `/beatmaps?${items.map((item) => `ids[]=${item.value}`).join("&")}`
        : `/beatmaps/lookup?checksum=${items[0].value}`;
      const response = await getApi(path, value);
      if (response.status === 429) {
        const after = Number(response.headers.get("retry-after"));
        await this.ctx.storage.setAlarm(now + (Number.isFinite(after) && after > 0 ? after : 60) * 1000);
        return;
      }
      if (byId && response.status === 200) {
        const data = await response.json<{ beatmaps: BeatmapJson[] }>();
        await this.store(data.beatmaps, items.map((item) => Number(item.value)), [], now);
      } else if (!byId && response.status === 200) {
        await this.store([await response.json<BeatmapJson>()], [], [], now);
      } else if (!byId && response.status === 404) {
        await this.store([], [], [items[0].value], now);
      } else {
        throw new Error(`osu! answered ${response.status}`);
      }
      for (const item of items) {
        sql.exec("DELETE FROM queue WHERE item = ?", item.item);
      }
    } catch {
      for (const item of items) {
        sql.exec(
          "UPDATE queue SET tries = tries + 1, next_at = ? + MIN(?, 1000 * (1 << (2 * (tries + 1)))) WHERE item = ?",
          now,
          BACKOFF_CAP_MS,
          item.item,
        );
      }
    }
    const left = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM queue").one().count;
    if (left > 0) {
      await this.ctx.storage.setAlarm(now + NEXT_RUN_MS);
    }
  }

  private async store(found: BeatmapJson[], askedIds: number[], missingMd5s: string[], now: number): Promise<void> {
    const nowS = Math.floor(now / 1000);
    const db = this.env.DB;
    const foundIds = new Set(found.map((map) => map.id));
    const missingIds = askedIds.filter((id) => !foundIds.has(id));
    const statements: D1PreparedStatement[] = [];
    for (const rows of chunked(found, 20)) {
      statements.push(
        db
          .prepare(
            `INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES ${rows.map(() => "(?, ?, ?, ?, ?)").join(", ")} ON CONFLICT(beatmap_id) DO UPDATE SET md5 = excluded.md5, status = excluded.status, body = excluded.body, checked_at = excluded.checked_at`,
          )
          .bind(...rows.flatMap((map) => [map.id, map.checksum, map.status, JSON.stringify(map), nowS])),
      );
    }
    for (const ids of chunked([...foundIds], 100)) {
      statements.push(db.prepare(`DELETE FROM missing_ids WHERE beatmap_id IN (${ids.map(() => "?").join(", ")})`).bind(...ids));
    }
    for (const md5s of chunked(found.map((map) => map.checksum), 100)) {
      statements.push(db.prepare(`DELETE FROM missing_md5s WHERE md5 IN (${md5s.map(() => "?").join(", ")})`).bind(...md5s));
    }
    for (const ids of chunked(missingIds, 50)) {
      statements.push(
        db
          .prepare(
            `INSERT INTO missing_ids (beatmap_id, checked_at) VALUES ${ids.map(() => "(?, ?)").join(", ")} ON CONFLICT(beatmap_id) DO UPDATE SET checked_at = excluded.checked_at`,
          )
          .bind(...ids.flatMap((id) => [id, nowS])),
      );
    }
    for (const md5s of chunked(missingMd5s, 50)) {
      statements.push(
        db
          .prepare(
            `INSERT INTO missing_md5s (md5, checked_at) VALUES ${md5s.map(() => "(?, ?)").join(", ")} ON CONFLICT(md5) DO UPDATE SET checked_at = excluded.checked_at`,
          )
          .bind(...md5s.flatMap((md5) => [md5, nowS])),
      );
    }
    if (statements.length > 0) {
      await db.batch(statements);
    }
  }

  async player(path: string): Promise<GateAnswer> {
    if (!(await this.admit())) {
      return { kind: "busy_today" };
    }
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM cache WHERE at <= ?", now - CACHE_MS);
    const cached = this.ctx.storage.sql
      .exec<{ status: number; body: string }>("SELECT status, body FROM cache WHERE path = ?", path)
      .toArray()[0];
    if (cached) {
      return { kind: "ok", status: cached.status, body: cached.body };
    }
    const token = await this.ctx.storage.get<Token>("token");
    const fresh = token !== undefined && token.expiresAt - TOKEN_MARGIN_MS > now;
    const wait = await this.takeSlots(fresh ? 1 : 2, now, Number(this.env.OSU_RATE_PER_MINUTE));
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

  private async nextTurn(): Promise<number> {
    const turn = ((await this.ctx.storage.get<number>("turn")) ?? 0) + 1;
    await this.ctx.storage.put("turn", turn);
    return turn;
  }

  private async renewToken(now: number): Promise<string> {
    const token = await requestToken(this.env.OSU_CLIENT_ID, this.env.OSU_CLIENT_SECRET, now);
    await this.ctx.storage.put("token", token);
    return token.value;
  }

  private async takeSlots(count: number, now: number, limit: number): Promise<number> {
    const keep = Number(this.env.OSU_RATE_PER_MINUTE);
    let calls = (await this.ctx.storage.get<number[]>("calls")) ?? [];
    const wait = slotDelay(calls, now, limit - count + 1);
    if (wait > 0) {
      return wait;
    }
    for (let i = 0; i < count; i++) {
      calls = record(calls, now, keep);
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

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
