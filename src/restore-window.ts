import { record, slotDelay, WINDOW_MS } from "./window";

export type Lane = "restore" | "verification" | "maps" | "priority" | "background";

export interface Reservations {
  restore: number[];
  verification: number[];
}

export const PLAYER_HEADROOM = 5;
export const LANE_FREE_SLOTS = PLAYER_HEADROOM + 10;

export class RestoreWindow {
  private verifyUntil = 0;

  constructor(readonly used: Reservations = { restore: [], verification: [] }) {}

  private recent(now: number, lane: keyof Reservations): number[] {
    return this.used[lane].filter((at) => at > now - WINDOW_MS);
  }

  private floor(rate: number): number {
    return Math.min(12, rate - LANE_FREE_SLOTS);
  }

  private verificationHeadroom(now: number): number {
    return now < this.verifyUntil ? Math.max(0, 3 - this.recent(now, "verification").length) : 0;
  }

  capacity(rate: number, calls: number[], now: number, queued: boolean): number {
    const floor = this.floor(rate);
    if (queued) return floor;
    const other = calls.filter((at) => at > now - WINDOW_MS).length - this.recent(now, "restore").length;
    return Math.max(floor, rate - PLAYER_HEADROOM - this.verificationHeadroom(now) - Math.max(0, other));
  }

  delay(rate: number, calls: number[], now: number, cost: number, lane: Lane, active: boolean, queued: boolean): number {
    if (lane === "priority") return slotDelay(calls, now, rate - cost + 1);
    if (lane === "verification") this.verifyUntil = now + 65_000;
    const restore = this.recent(now, "restore");
    const verification = this.recent(now, "verification");
    const quota = this.floor(rate);
    const holdRestore = active && lane !== "restore" ? Math.max(0, quota - restore.length) : 0;
    const holdCheck = lane === "verification" ? 0 : this.verificationHeadroom(now);
    const room = rate - PLAYER_HEADROOM - holdRestore - holdCheck;
    const normal = rate - LANE_FREE_SLOTS;
    let limit = room;
    let laneWait = 0;
    if (lane === "restore" || lane === "verification") {
      const own = lane === "restore" ? restore : verification;
      const reserved = lane === "restore" ? quota : 3;
      if (own.length + cost > reserved) {
        const guaranteed = slotDelay(own, now, reserved - cost + 1);
        const spare = queued ? Infinity : slotDelay(calls, now, (lane === "restore" ? room : normal) - cost + 1);
        laneWait = Math.min(guaranteed, spare);
      }
    } else if (lane === "background") {
      limit = Math.min(room, normal);
    }
    return Math.max(laneWait, slotDelay(calls, now, limit - cost + 1));
  }

  spend(rate: number, now: number, cost: number, lane: Lane): void {
    if (lane !== "restore" && lane !== "verification") return;
    for (let i = 0; i < cost; i++) this.used[lane] = record(this.used[lane], now, rate);
  }
}
