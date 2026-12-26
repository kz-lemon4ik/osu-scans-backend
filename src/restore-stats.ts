import type { GateAnswer } from "./gate";

const MINUTE = 60_000;
const LIVE = 20_000;
const FOLLOW_UP = 10 * MINUTE;

type Step = "maps" | "scores";
type Activity = {
  number: number;
  phase: Step;
  seen: number;
  until: number;
  lastOk: number;
  maps: number;
  scores: number;
  listRead: boolean;
  finished: boolean;
  submitted: boolean;
  lastMap: number;
  waiting: boolean;
};

export interface RestoreTotals {
  date: string;
  lists: number;
  finished: number;
  submitted: number;
}

export class RestoreStats {
  private participants = new Map<string, Activity>();
  private sequence = 0;
  private minute = new Map<number, { ok: number; waits: number }>();

  constructor(private totals: RestoreTotals = { date: "", lists: 0, finished: 0, submitted: 0 }) {}

  private expire(now: number): void {
    const date = new Date(now).toISOString().slice(0, 10);
    if (date !== this.totals.date) this.totals = { date, lists: 0, finished: 0, submitted: 0 };
    for (const [key, activity] of this.participants) {
      if (now - activity.seen >= FOLLOW_UP) this.participants.delete(key);
    }
    for (const second of this.minute.keys()) {
      if (second <= Math.floor((now - MINUTE) / 1000)) this.minute.delete(second);
    }
  }

  observe(source: string, phase: Step, value: number, reply: GateAnswer, now: number): RestoreTotals | null {
    this.expire(now);
    let activity = this.participants.get(source);
    if (!activity || activity.finished || activity.submitted || activity.until <= now ||
        (phase === "maps" && value === 0 && activity.listRead)) {
      activity = {
        number: ++this.sequence, phase, seen: now, until: now + LIVE, lastOk: 0,
        maps: 0, scores: 0, listRead: false, finished: false, submitted: false,
        lastMap: -1, waiting: false,
      };
      this.participants.set(source, activity);
    }
    const second = Math.floor(now / 1000);
    const bin = this.minute.get(second) ?? { ok: 0, waits: 0 };
    this.minute.set(second, bin);
    activity.seen = now;
    activity.phase = phase;
    activity.waiting = reply.kind === "busy";
    if (reply.kind === "busy") {
      activity.until = now + Math.min(FOLLOW_UP - LIVE, 1000 * reply.retryAfter) + LIVE;
      bin.waits++;
      return null;
    }
    if (reply.kind !== "ok" || (reply.status !== 200 && !(phase === "scores" && reply.status === 404))) {
      activity.until = now;
      return null;
    }
    activity.lastOk = now;
    activity.until = now + LIVE;
    bin.ok++;
    if (phase === "scores") {
      if (value !== activity.lastMap) activity.scores++;
      activity.lastMap = value;
    } else {
      let page: unknown;
      try {
        page = JSON.parse(reply.body);
      } catch {
        return null;
      }
      if (!Array.isArray(page) || page.length > 100) return null;
      activity.maps = Math.max(activity.maps, value + page.length);
      if (page.length < 100 && !activity.listRead) {
        activity.listRead = true;
        this.totals.lists++;
        return { ...this.totals };
      }
    }
    return null;
  }

  record(source: string, event: "finished" | "submitted", now: number): RestoreTotals | null {
    this.expire(now);
    const activity = this.participants.get(source);
    if (!activity || activity[event] || !activity.lastOk || now - activity.lastOk >= FOLLOW_UP) return null;
    if (!activity.listRead && activity.scores === 0) return null;
    activity[event] = true;
    if (event === "finished") activity.until = now;
    this.totals[event]++;
    return { ...this.totals };
  }

  read(now: number) {
    this.expire(now);
    const active = [...this.participants.values()].filter((row) => row.until > now && !row.finished);
    const count = { ok: 0, waits: 0 };
    for (const row of this.minute.values()) {
      count.ok += row.ok;
      count.waits += row.waits;
    }
    return {
      active: active.length,
      waiting: active.filter((row) => row.waiting).length,
      minute: count,
      today: { ...this.totals },
      searches: active.map(({ number, phase, maps, scores, lastOk, waiting }) => ({
        number, phase, maps, scores, waiting,
        last_ok_s: lastOk ? Math.floor((now - lastOk) / 1000) : null,
      })),
    };
  }
}
