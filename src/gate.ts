import { DurableObject } from "cloudflare:workers";
import { sha256Hex } from "./auth";
import type { Env } from "./env";
import { type Token, getApi, requestToken } from "./osu";
import { RestoreStats, type RestoreTotals } from "./restore-stats";
import { holdFor, RestoreTurns } from "./restore-turns";
import { LANE_FREE_SLOTS, PLAYER_HEADROOM, type Lane, type Reservations, RestoreWindow } from "./restore-window";
import { record } from "./window";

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

interface Item {
  kind: "id" | "md5";
  value: string;
  wanted: Map<string, number>;
  tries: number;
  nextAt: number;
}

interface Batch {
  source: string;
  keys: string[];
  byId: boolean;
}

type Step = { kind: "ran" } | { kind: "later"; at: number } | { kind: "empty" };

interface BeatmapJson {
  id: number;
  checksum: string | null;
  status: string;
}

export type CrawlAnswer = { kind: "ran" } | { kind: "busy" } | { kind: "idle" };

type Listed = "ranked" | "loved";

interface Crawl {
  status: Listed;
  from: string;
  cursor: string | null;
  newest: Record<Listed, string | null>;
  doneAt: number | null;
}

interface SearchPage {
  sets: Record<string, unknown>[];
  cursor: string | null;
}

const CACHE_MS = 5 * 60_000;
const TOKEN_MARGIN_MS = 5 * 60_000;
const BATCH = 50;
const IDLE_MS = 2 * 60_000;
const SERVED_MS = 60_000;
const BACKOFF_CAP_MS = 300_000;
const NEXT_RUN_MS = 1000;
const SOURCE_CAP = 2000;
const QUEUE_CAP = 50_000;
const MINUTE_MS = 60_000;
const LOGINS_PER_MINUTE = 10;
const LOGINS_PER_ADDRESS = 5;
const ADDRESS_WINDOW_MS = 10 * MINUTE_MS;
const PLAYER_CALLS_PER_MINUTE = 6;
const MIN_RATE = LANE_FREE_SLOTS + 2;
const MD5 = /^[0-9a-f]{32}$/;
const USER_PATH = /^\/users\/[^/]+\/osu\?key=(id|username)$/;
const CRAWL_FROM = "2007-01-01";
const CRAWL_PAGE = 50;
const CRAWL_AGAIN_MS = 24 * 3_600_000;
const CRAWL_FRESH_MS = 30 * 24 * 3_600_000;
const SET_FIELDS = ["id", "artist", "title", "creator", "status", "ranked_date", "user_id"];

export function limits(env: Env): { rate: number; ceiling: number; accountCeiling: number; inline: number } {
  const rate = Number(env.OSU_RATE_PER_MINUTE);
  const ceiling = Number(env.DAILY_CEILING);
  const accountCeiling = Number(env.ACCOUNT_CEILING);
  const inline = Number(env.INLINE_CALLS);
  if (!Number.isInteger(rate) || rate < MIN_RATE || rate > 60) {
    throw new Error(`OSU_RATE_PER_MINUTE must be a whole number from ${MIN_RATE} to 60`);
  }
  if (!Number.isInteger(ceiling) || ceiling < 1) {
    throw new Error("DAILY_CEILING must be a whole number above 0");
  }
  if (!Number.isInteger(accountCeiling) || accountCeiling < 1) {
    throw new Error("ACCOUNT_CEILING must be a whole number above 0");
  }
  if (!Number.isInteger(inline) || inline < 0) {
    throw new Error("INLINE_CALLS must be a whole number from 0");
  }
  return { rate, ceiling, accountCeiling, inline };
}

export const LANE = "checker";

export function gateOf(env: Env): DurableObjectStub<OsuGate> {
  return env.GATE.get(env.GATE.idFromName("osu"));
}

export function backoff(tries: number): number {
  return Math.min(BACKOFF_CAP_MS, 1000 * 4 ** Math.min(tries, 5));
}

export class OsuGate extends DurableObject<Env> {
  private items = new Map<string, Item>();
  private bySource = new Map<string, Set<string>>();
  private turns = new Map<string, number>();
  private turn = 0;
  private served = new Map<string, number>();
  private pausedUntil = 0;
  private calls: number[] = [];
  private day: Day = { date: "", count: 0 };
  private logins: number[] = [];
  private loginsByAddress = new Map<string, number[]>();
  private salt = crypto.randomUUID();
  private running = false;
  private restoreTurns = new RestoreTurns();
  private slots = new RestoreWindow();
  private progress = new RestoreStats();
  private restoring = new Set<string>();
  private playerCalls = new Map<string, number[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS cache (path TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)",
      );
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS cache_at ON cache (at)");
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS usage (source TEXT PRIMARY KEY, count INTEGER NOT NULL)");
      this.calls = (await ctx.storage.get<number[]>("calls")) ?? [];
      this.slots = new RestoreWindow(await ctx.storage.get<Reservations>("reservedCalls"));
      this.progress = new RestoreStats(await ctx.storage.get<RestoreTotals>("restoreTotals"));
      this.day = (await ctx.storage.get<Day>("day")) ?? { date: "", count: 0 };
    });
  }

  async stats(): Promise<QueueStats> {
    return { maps: this.items.size, scans: this.bySource.size };
  }

  async enqueue(source: string, ids: number[], md5s: string[]): Promise<EnqueueAnswer> {
    const { rate, ceiling, accountCeiling, inline } = limits(this.env);
    const now = Date.now();
    const keys = [...ids.map((id) => `id:${id}`), ...md5s.map((md5) => `md5:${md5}`)];
    if (this.overCeiling(ceiling) || (source !== LANE && this.usageOf(source) >= accountCeiling)) {
      return { kind: "busy_today" };
    }
    if (this.adds(source, keys, now)) {
      this.counted(source);
    }
    for (const id of ids) {
      this.want(source, "id", String(id), now);
    }
    for (const md5 of md5s) {
      this.want(source, "md5", md5, now);
    }
    if (this.bySource.has(source)) {
      if (!this.turns.has(source)) {
        this.turn += 1;
        this.turns.set(source, this.turn);
      }
      if (this.alone(source) && this.callsFor(source, now) <= inline) {
        let step: Step = { kind: "ran" };
        while (step.kind === "ran" && this.alone(source)) {
          step = await this.step(Date.now(), source);
        }
      }
      if (this.items.size > 0) {
        const at = Date.now();
        const alarm = await this.ctx.storage.getAlarm();
        if (alarm === null || alarm > at) {
          await this.ctx.storage.setAlarm(at);
        }
      }
    }
    return { kind: "queued", retryAfter: this.retryAfter(source, Date.now(), rate) };
  }

  async login(ip: string): Promise<boolean> {
    const { rate } = limits(this.env);
    const now = Date.now();
    const address = await sha256Hex(`${this.salt}|${ip}`);
    this.logins = this.logins.filter((at) => at > now - MINUTE_MS);
    const recent = this.recentLogins(address, now);
    if (
      recent.length >= LOGINS_PER_ADDRESS ||
      this.logins.length >= LOGINS_PER_MINUTE ||
      (await this.takeSlots(2, now, rate, "priority")) > 0
    ) {
      return false;
    }
    this.logins.push(now);
    this.loginsByAddress.set(address, [...recent, now]);
    return true;
  }

  private recentLogins(address: string, now: number): number[] {
    for (const [key, times] of this.loginsByAddress) {
      const kept = times.filter((at) => at > now - ADDRESS_WINDOW_MS);
      if (kept.length === 0) {
        this.loginsByAddress.delete(key);
      } else {
        this.loginsByAddress.set(key, kept);
      }
    }
    return this.loginsByAddress.get(address) ?? [];
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.purgeCache(now);
    this.forget(now);
    const step = await this.step(now);
    if (step.kind === "empty") {
      await this.scheduleCachePurge();
    } else {
      await this.ctx.storage.setAlarm(step.kind === "later" ? step.at : now + NEXT_RUN_MS);
    }
  }

  private alone(source: string): boolean {
    return this.bySource.has(source) && [...this.bySource.keys()].every((key) => key === source || key === LANE);
  }

  private playersDue(now: number): boolean {
    for (const [source, keys] of this.bySource) {
      if (source !== LANE && [...keys].some((key) => (this.items.get(key)?.nextAt ?? Number.POSITIVE_INFINITY) <= now)) {
        return true;
      }
    }
    return false;
  }

  private callsFor(source: string, now: number): number {
    let ids = 0;
    let md5s = 0;
    for (const key of this.bySource.get(source) ?? []) {
      const item = this.items.get(key);
      if (item && item.nextAt <= now) {
        if (item.kind === "id") {
          ids += 1;
        } else {
          md5s += 1;
        }
      }
    }
    return Math.ceil(ids / BATCH) + md5s;
  }

  private async step(now: number, only?: string): Promise<Step> {
    if (this.items.size === 0) {
      return { kind: "empty" };
    }
    if (this.running) {
      return { kind: "later", at: now + NEXT_RUN_MS };
    }
    if (this.pausedUntil > now) {
      return { kind: "later", at: this.pausedUntil };
    }
    if (this.overCeiling(limits(this.env).ceiling)) {
      return { kind: "later", at: now + MINUTE_MS };
    }
    const batch = this.nextBatch(now, only);
    if ("readyAt" in batch) {
      return { kind: "later", at: Math.max(batch.readyAt, now + NEXT_RUN_MS) };
    }
    this.running = true;
    try {
      return await this.run(batch, now);
    } finally {
      this.running = false;
    }
  }

  private async run(batch: Batch, now: number): Promise<Step> {
    const { rate } = limits(this.env);
    const token = await this.freshToken(now);
    const lane = batch.source === LANE;
    const wait = await this.takeSlots(token ? 1 : 2, now, rate, lane ? "background" : "maps");
    if (wait > 0) {
      return { kind: "later", at: now + wait };
    }
    this.turn += 1;
    this.turns.set(batch.source, this.turn);
    const values = batch.keys.map((key) => this.items.get(key)?.value ?? "");
    try {
      const value = token ? token.value : await this.renewToken(now);
      const path = batch.byId
        ? `/beatmaps?${values.map((id) => `ids[]=${id}`).join("&")}`
        : `/beatmaps/lookup?checksum=${values[0]}`;
      const response = await getApi(path, value);
      if (response.status === 401) {
        await this.ctx.storage.delete("token");
        throw new Error("osu! refused the token");
      }
      if (response.status === 429) {
        const after = Number(response.headers.get("retry-after"));
        this.pausedUntil = now + (Number.isFinite(after) && after > 0 ? after : 60) * 1000;
        return { kind: "later", at: this.pausedUntil };
      }
      if (batch.byId && response.status === 200) {
        const data = await response.json<{ beatmaps: BeatmapJson[] }>();
        await this.store(data.beatmaps, values.map(Number), [], now);
      } else if (!batch.byId && response.status === 200) {
        await this.store([await response.json<BeatmapJson>()], [], [], now);
      } else if (!batch.byId && response.status === 404) {
        await this.store([], [], [values[0]], now);
      } else {
        throw new Error(`osu! answered ${response.status}`);
      }
      for (const key of batch.keys) {
        this.done(key, now);
      }
    } catch {
      for (const key of batch.keys) {
        const item = this.items.get(key);
        if (item) {
          item.tries += 1;
          item.nextAt = now + backoff(item.tries);
        }
      }
    }
    return this.items.size > 0 ? { kind: "ran" } : { kind: "empty" };
  }

  async player(path: string, source: string): Promise<GateAnswer> {
    const { rate, ceiling, accountCeiling } = limits(this.env);
    if (this.usageOf(source) >= accountCeiling) {
      return { kind: "busy_today" };
    }
    this.counted(source);
    const now = Date.now();
    this.purgeCache(now);
    const cached = this.cached(path);
    if (cached) {
      return cached;
    }
    if (this.overCeiling(ceiling)) {
      return { kind: "busy_today" };
    }
    const recent = (this.playerCalls.get(source) ?? []).filter((at) => at > now - MINUTE_MS);
    if (recent.length >= PLAYER_CALLS_PER_MINUTE) {
      this.playerCalls.set(source, recent);
      return { kind: "busy", retryAfter: Math.max(1, Math.ceil((recent[0] + MINUTE_MS - now) / 1000)) };
    }
    const token = await this.freshToken(now);
    const wait = await this.takeSlots(token ? 1 : 2, now, rate, "priority");
    if (wait > 0) {
      return { kind: "busy", retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
    }
    recent.push(now);
    this.playerCalls.set(source, recent);
    return this.fetchCached(path, undefined, token, now);
  }

  async lane(path: string, version?: string): Promise<GateAnswer> {
    return this.lowPriority(path, version, LANE);
  }

  async verify(path: string, version?: string): Promise<GateAnswer> {
    return this.lowPriority(path, version, LANE, true);
  }

  private restoreRemaining(source: string, extraSlots = 0): number {
    const { ceiling, accountCeiling } = limits(this.env);
    const used = this.usageOf(source);
    return Math.max(0, Math.min(
      Math.floor(accountCeiling * 0.9) - used,
      ceiling - Math.floor(ceiling / 10) - this.day.count - extraSlots,
    ));
  }

  async restoreStats() {
    const now = Date.now();
    const { rate } = limits(this.env);
    const queued = this.playersDue(now);
    return {
      ...this.progress.read(now),
      per_minute: this.slots.capacity(rate, this.calls, now, queued),
      maps_queued: this.items.size,
      calls: this.calls.filter((at) => at > now - MINUTE_MS).length,
      rate,
      upstream_wait_s: Math.max(0, Math.ceil((this.pausedUntil - now) / 1000)),
    };
  }

  async restoreEvent(osuId: number, event: "finished" | "submitted"): Promise<void> {
    const source = `acct:${osuId}`;
    const totals = this.progress.record(source, event, Date.now());
    if (event === "finished") this.restoreTurns.leave(source);
    if (totals) await this.ctx.storage.put("restoreTotals", totals);
  }

  async restoreEstimate(osuId: number) {
    const source = `acct:${osuId}`;
    const now = Date.now();
    return {
      players: this.restoreTurns.sizeWith(source, now),
      per_minute: this.slots.capacity(limits(this.env).rate, this.calls, now, this.playersDue(now)),
      remaining_today: this.restoreRemaining(source),
    };
  }

  async restore(osuId: number, kind: "maps" | "scores", value: number): Promise<GateAnswer> {
    const path = kind === "maps"
      ? `/users/${osuId}/beatmapsets/most_played?limit=100&offset=${value}`
      : `/beatmaps/${value}/scores/users/${osuId}/all?ruleset=osu`;
    const source = `acct:${osuId}`;
    if (this.restoring.has(source)) return { kind: "busy", retryAfter: 1 };
    this.restoring.add(source);
    try {
      const result = await this.lowPriority(path, "20240529", source, false, Date.now());
      const totals = this.progress.observe(source, kind, value, result, Date.now());
      if (totals) await this.ctx.storage.put("restoreTotals", totals);
      return result;
    } finally {
      this.restoring.delete(source);
    }
  }

  private async lowPriority(
    path: string, version: string | undefined, source: string, verification = false, started?: number,
  ): Promise<GateAnswer> {
    const { rate, ceiling } = limits(this.env);
    const now = Date.now();
    this.purgeCache(now);
    const cached = this.cached(path);
    if (cached) {
      return cached;
    }
    if (this.pausedUntil > now) {
      return { kind: "busy", retryAfter: Math.ceil((this.pausedUntil - now) / 1000) };
    }
    const restoring = source !== LANE;
    if (!restoring && !verification && this.playersDue(now)) {
      return { kind: "busy", retryAfter: 1 };
    }
    const token = await this.freshToken(now);
    const cost = token ? 1 : 2;
    if (this.overCeiling(ceiling) || (restoring && this.restoreRemaining(source, cost - 1) === 0)) {
      if (restoring) this.restoreTurns.leave(source);
      return { kind: "busy_today" };
    }
    const lane = restoring ? "restore" : verification ? "verification" : "background";
    const wait = await this.takeSlots(cost, now, rate, lane, restoring ? source : undefined);
    if (wait > 0) {
      const hold = started === undefined ? 0 : holdFor(wait, Date.now() - started);
      if (hold) {
        await new Promise<void>((resolve) => setTimeout(resolve, hold));
        return this.lowPriority(path, version, source, verification, started);
      }
      return { kind: "busy", retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
    }
    this.counted(source);
    return this.fetchCached(path, version, token, now);
  }

  async crawl(): Promise<CrawlAnswer> {
    const { rate, ceiling } = limits(this.env);
    const now = Date.now();
    let crawl = (await this.ctx.storage.get<Crawl>("crawl")) ?? {
      status: "ranked",
      from: CRAWL_FROM,
      cursor: null,
      newest: { ranked: null, loved: null },
      doneAt: null,
    };
    if (crawl.doneAt !== null) {
      if (now - crawl.doneAt < CRAWL_AGAIN_MS) {
        return { kind: "idle" };
      }
      crawl = { ...crawl, status: "ranked", from: dayOf(crawl.newest.ranked), cursor: null, doneAt: null };
    }
    if (this.pausedUntil > now || this.playersDue(now) || this.overCeiling(ceiling)) {
      return { kind: "busy" };
    }
    const token = await this.freshToken(now);
    if ((await this.takeSlots(token ? 1 : 2, now, rate, "background")) > 0) {
      return { kind: "busy" };
    }
    this.counted(LANE);
    const page = await this.searchPage(crawl, token, now);
    if (page === null) {
      return { kind: "busy" };
    }
    await this.store(page.sets.flatMap(standardMapsOf), [], [], now);
    await this.ctx.storage.put("crawl", nextCrawl(crawl, page, now));
    return { kind: "ran" };
  }

  async peek(path: string): Promise<GateAnswer> {
    this.purgeCache(Date.now());
    return this.cached(path) ?? { kind: "unavailable" };
  }

  private cached(path: string): GateAnswer | undefined {
    const row = this.ctx.storage.sql
      .exec<{ status: number; body: string }>("SELECT status, body FROM cache WHERE path = ?", path)
      .toArray()[0];
    return row ? { kind: "ok", status: row.status, body: row.body } : undefined;
  }

  private async freshToken(now: number): Promise<Token | undefined> {
    const token = await this.ctx.storage.get<Token>("token");
    return token !== undefined && token.expiresAt - TOKEN_MARGIN_MS > now ? token : undefined;
  }

  private async fetchCached(path: string, version: string | undefined, token: Token | undefined, now: number): Promise<GateAnswer> {
    let response: Response;
    try {
      response = await getApi(path, token ? token.value : await this.renewToken(now), version);
    } catch {
      return { kind: "unavailable" };
    }
    if (response.status === 401) {
      await this.ctx.storage.delete("token");
      return { kind: "busy", retryAfter: 1 };
    }
    if (response.status === 429) {
      const after = Number(response.headers.get("retry-after"));
      const seconds = Number.isFinite(after) && after > 0 ? after : 60;
      this.pausedUntil = now + seconds * 1000;
      return { kind: "busy", retryAfter: seconds };
    }
    const body = await response.text();
    if (response.status === 200 || response.status === 404) {
      this.remember(path, response.status, body, now);
      const other = response.status === 200 ? otherUserPath(path, body) : null;
      if (other) {
        this.remember(other, 200, body, now);
      }
      await this.scheduleCachePurge();
    }
    return { kind: "ok", status: response.status, body };
  }

  private async searchPage(crawl: Crawl, token: Token | undefined, now: number): Promise<SearchPage | null> {
    const query = new URLSearchParams({ m: "0", s: crawl.status, sort: "ranked_asc", q: `ranked>=${crawl.from}` });
    if (crawl.cursor !== null) {
      query.set("cursor_string", crawl.cursor);
    }
    let response: Response;
    try {
      response = await getApi(`/beatmapsets/search?${query}`, token ? token.value : await this.renewToken(now));
    } catch {
      return null;
    }
    if (response.status === 401) {
      await this.ctx.storage.delete("token");
      return null;
    }
    if (response.status === 429) {
      const after = Number(response.headers.get("retry-after"));
      this.pausedUntil = now + (Number.isFinite(after) && after > 0 ? after : 60) * 1000;
      return null;
    }
    if (response.status !== 200) {
      return null;
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return null;
    }
    const page = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
    if (page.error !== undefined && page.error !== null) {
      return null;
    }
    const sets = Array.isArray(page.beatmapsets) ? page.beatmapsets.filter((set): set is Record<string, unknown> => typeof set === "object" && set !== null) : [];
    return { sets, cursor: typeof page.cursor_string === "string" ? page.cursor_string : null };
  }

  private remember(path: string, status: number, body: string, now: number): void {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO cache (path, status, body, at) VALUES (?, ?, ?, ?)", path, status, body, now);
  }

  private adds(source: string, keys: string[], now: number): boolean {
    if ((this.bySource.get(source)?.size ?? 0) >= SOURCE_CAP) {
      return false;
    }
    return keys.some((key) => (this.served.get(key) ?? -Infinity) <= now - SERVED_MS && !this.items.get(key)?.wanted.has(source));
  }

  private want(source: string, kind: "id" | "md5", value: string, now: number): void {
    const key = `${kind}:${value}`;
    if ((this.served.get(key) ?? -Infinity) > now - SERVED_MS) {
      return;
    }
    const keys = this.bySource.get(source) ?? new Set<string>();
    let item = this.items.get(key);
    if (!item?.wanted.has(source) && keys.size >= SOURCE_CAP) {
      return;
    }
    if (!item) {
      if (this.items.size >= QUEUE_CAP) {
        return;
      }
      item = { kind, value, wanted: new Map(), tries: 0, nextAt: 0 };
      this.items.set(key, item);
    }
    item.wanted.set(source, now);
    keys.add(key);
    this.bySource.set(source, keys);
  }

  private retryAfter(source: string, now: number, rate: number): number {
    const perCall = 60_000 / (rate - PLAYER_HEADROOM);
    let ready = Infinity;
    for (const key of this.bySource.get(source) ?? []) {
      ready = Math.min(ready, this.items.get(key)?.nextAt ?? Infinity);
    }
    const queued = Math.max(1, this.bySource.size) * perCall;
    const waiting = (Number.isFinite(ready) ? Math.max(ready, this.pausedUntil) : this.pausedUntil) - now;
    return Math.min(60, Math.max(2, Math.ceil(Math.max(queued, waiting) / 1000)));
  }

  private nextBatch(now: number, only?: string): Batch | { readyAt: number } {
    let best: string | null = null;
    let readyAt = Infinity;
    const yieldLane = this.playersDue(now);
    for (const [source, keys] of this.bySource) {
      if ((source === LANE && yieldLane) || (only !== undefined && source !== only)) {
        continue;
      }
      let ready = false;
      for (const key of keys) {
        const at = this.items.get(key)?.nextAt ?? Infinity;
        if (at <= now) {
          ready = true;
          break;
        }
        readyAt = Math.min(readyAt, at);
      }
      if (ready && (best === null || (this.turns.get(source) ?? 0) < (this.turns.get(best) ?? 0))) {
        best = source;
      }
    }
    if (best === null) {
      return { readyAt: Number.isFinite(readyAt) ? readyAt : now + NEXT_RUN_MS };
    }
    const ids: string[] = [];
    let md5: string | null = null;
    for (const key of this.bySource.get(best) ?? []) {
      const item = this.items.get(key);
      if (!item || item.nextAt > now) {
        continue;
      }
      if (item.kind === "id") {
        ids.push(key);
        if (ids.length === BATCH) {
          break;
        }
      } else if (md5 === null) {
        md5 = key;
      }
    }
    if (ids.length > 0) {
      return { source: best, keys: ids, byId: true };
    }
    return { source: best, keys: md5 === null ? [] : [md5], byId: false };
  }

  private forget(now: number): void {
    for (const [source, calls] of this.playerCalls) {
      if (calls.every((at) => at <= now - MINUTE_MS)) {
        this.playerCalls.delete(source);
      }
    }
    for (const [key, at] of this.served) {
      if (at <= now - SERVED_MS) {
        this.served.delete(key);
      }
    }
    for (const [key, item] of this.items) {
      for (const [source, at] of item.wanted) {
        if (at <= now - IDLE_MS) {
          item.wanted.delete(source);
          this.unlink(source, key);
        }
      }
      if (item.wanted.size === 0) {
        this.items.delete(key);
      }
    }
  }

  private unlink(source: string, key: string): void {
    const keys = this.bySource.get(source);
    if (!keys) {
      return;
    }
    keys.delete(key);
    if (keys.size === 0) {
      this.bySource.delete(source);
      this.turns.delete(source);
    }
  }

  private done(key: string, now: number): void {
    const item = this.items.get(key);
    if (item) {
      for (const source of item.wanted.keys()) {
        this.unlink(source, key);
      }
      this.items.delete(key);
    }
    this.served.set(key, now);
  }

  private purgeCache(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM cache WHERE at <= ?", now - CACHE_MS);
  }

  private async scheduleCachePurge(): Promise<void> {
    const oldest = this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM cache").one().at;
    if (oldest === null) {
      return;
    }
    const due = Math.max(oldest + CACHE_MS + NEXT_RUN_MS, Date.now() + MINUTE_MS);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > due) {
      await this.ctx.storage.setAlarm(due);
    }
  }

  private async store(found: BeatmapJson[], askedIds: number[], missingMd5s: string[], now: number): Promise<void> {
    const nowS = Math.floor(now / 1000);
    const db = this.env.DB;
    const seen = new Set<string>();
    const rows = found
      .filter((map) => Number.isInteger(map.id))
      .map((map) => {
        const checksum = typeof map.checksum === "string" && MD5.test(map.checksum) && !seen.has(map.checksum) ? map.checksum : null;
        if (checksum !== null) {
          seen.add(checksum);
        }
        return { map, checksum };
      });
    const checksums = [...seen];
    const foundIds = new Set(rows.map((row) => row.map.id));
    const missingIds = askedIds.filter((id) => !foundIds.has(id));
    const statements: D1PreparedStatement[] = [];
    const held = rows.flatMap((row) => (row.checksum === null ? [] : [[row.map.id, row.checksum]]));
    if (held.length > 0) {
      statements.push(
        db
          .prepare(
            "UPDATE maps SET md5 = NULL WHERE md5 IN (SELECT json_extract(value, '$[1]') FROM json_each(?1)) AND (beatmap_id, md5) NOT IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))",
          )
          .bind(JSON.stringify(held)),
      );
    }
    for (const chunk of chunked(rows, 20)) {
      statements.push(
        db
          .prepare(
            `INSERT INTO maps (beatmap_id, md5, status, body, checked_at) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?)").join(", ")} ON CONFLICT(beatmap_id) DO UPDATE SET md5 = excluded.md5, status = excluded.status, body = excluded.body, checked_at = excluded.checked_at`,
          )
          .bind(...chunk.flatMap(({ map, checksum }) => [map.id, checksum, String(map.status ?? "unknown"), JSON.stringify(map), nowS])),
      );
    }
    for (const ids of chunked([...foundIds], 100)) {
      statements.push(db.prepare(`DELETE FROM missing_ids WHERE beatmap_id IN (${ids.map(() => "?").join(", ")})`).bind(...ids));
    }
    for (const md5s of chunked(checksums, 100)) {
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

  private async renewToken(now: number): Promise<string> {
    const token = await requestToken(this.env.OSU_CLIENT_ID, this.env.OSU_CLIENT_SECRET, now);
    await this.ctx.storage.put("token", token);
    return token.value;
  }

  private async takeSlots(count: number, at: number, rate: number, lane: Lane, source?: string): Promise<number> {
    const now = Math.max(at, Date.now());
    this.today();
    if (this.day.count + count > limits(this.env).ceiling) return MINUTE_MS;
    const queued = lane === "restore" || lane === "verification" ? this.playersDue(now) : false;
    const active = this.restoreTurns.active(now) > 0;
    const delay = this.slots.delay(rate, this.calls, now, count, lane, active, queued);
    const wait = source
      ? this.restoreTurns.reserve(source, now, delay, this.slots.capacity(rate, this.calls, now, queued))
      : delay;
    if (wait > 0) return wait;
    for (let i = 0; i < count; i++) this.calls = record(this.calls, now, rate);
    this.slots.spend(rate, now, count, lane);
    this.day.count += count;
    await this.ctx.storage.put({ calls: this.calls, day: this.day, reservedCalls: this.slots.used });
    return 0;
  }

  private today(): void {
    const date = new Date().toISOString().slice(0, 10);
    if (this.day.date !== date) {
      this.day = { date, count: 0 };
      this.ctx.storage.sql.exec("DELETE FROM usage");
    }
  }

  private overCeiling(ceiling: number): boolean {
    this.today();
    return this.day.count >= ceiling;
  }

  private usageOf(source: string): number {
    this.today();
    return this.ctx.storage.sql.exec<{ count: number }>("SELECT count FROM usage WHERE source = ?", source).toArray()[0]?.count ?? 0;
  }

  private counted(source: string): void {
    this.ctx.storage.sql.exec("INSERT INTO usage (source, count) VALUES (?, 1) ON CONFLICT(source) DO UPDATE SET count = count + 1", source);
  }
}

function otherUserPath(path: string, body: string): string | null {
  const key = path.match(USER_PATH)?.[1];
  let user: unknown;
  try {
    user = JSON.parse(body);
  } catch {
    return null;
  }
  const fields = typeof user === "object" && user !== null ? (user as Record<string, unknown>) : {};
  if (key === "username" && Number.isInteger(fields.id) && (fields.id as number) > 0) {
    return `/users/${fields.id}/osu?key=id`;
  }
  if (key === "id" && typeof fields.username === "string" && fields.username !== "") {
    return `/users/${encodeURIComponent(fields.username)}/osu?key=username`;
  }
  return null;
}

function dayOf(date: string | null): string {
  return date === null ? CRAWL_FROM : date.slice(0, 10);
}

function standardMapsOf(set: Record<string, unknown>): BeatmapJson[] {
  const beatmapset = Object.fromEntries(SET_FIELDS.filter((field) => field in set).map((field) => [field, set[field]]));
  const maps = Array.isArray(set.beatmaps) ? set.beatmaps : [];
  return maps
    .filter((map): map is Record<string, unknown> => typeof map === "object" && map !== null && map.mode === "osu" && Number.isInteger(map.id))
    .map((map) => ({ ...map, beatmapset }) as unknown as BeatmapJson);
}

function nextCrawl(crawl: Crawl, page: SearchPage, now: number): Crawl {
  const last = page.sets.at(-1)?.ranked_date;
  const seen = crawl.newest[crawl.status];
  const newest = typeof last === "string" && (seen === null || last > seen) ? { ...crawl.newest, [crawl.status]: last } : crawl.newest;
  if (page.cursor !== null) {
    return { ...crawl, cursor: page.cursor, newest };
  }
  if (page.sets.length >= CRAWL_PAGE && typeof last === "string") {
    return { ...crawl, from: dayOf(last), cursor: null, newest };
  }
  if (crawl.status === "ranked") {
    return { ...crawl, status: "loved", from: dayOf(newest.loved), cursor: null, newest };
  }
  if (newest.ranked !== null && now - Date.parse(newest.ranked) > CRAWL_FRESH_MS) {
    return { ...crawl, status: "ranked", from: dayOf(newest.ranked), cursor: null, newest };
  }
  return { ...crawl, cursor: null, newest, doneAt: now };
}

export function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}
