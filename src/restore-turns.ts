const IDLE_MS = 12_000;
const MAX_ROUND_MS = 30_000;
export const HOLD_MS = 3_500;

export function holdFor(delay: number, elapsed: number): number {
  return delay > 0 && delay + elapsed <= HOLD_MS ? delay : 0;
}

interface Turn {
  until: number;
  served: boolean;
  last: number | null;
}

export class RestoreTurns {
  private players = new Map<string, Turn>();

  active(now: number): number {
    for (const [source, turn] of this.players) {
      if (turn.until <= now) this.players.delete(source);
    }
    return this.players.size;
  }

  sizeWith(source: string, now: number): number {
    return this.active(now) + (this.players.has(source) ? 0 : 1);
  }

  leave(source: string): void {
    this.players.delete(source);
  }

  reserve(source: string, now: number, waitMs: number, perMinute = 45): number {
    this.active(now);
    const turn = this.players.get(source) ?? { served: false, until: 0, last: null };
    this.players.set(source, turn);
    const waiting = turn.served && [...this.players.values()].some((other) => !other.served);
    if (waitMs > 0 || waiting) {
      const round = Math.min(MAX_ROUND_MS, (this.players.size - 1) * 60_000 / perMinute);
      const shortWait = waitMs <= HOLD_MS && round < MAX_ROUND_MS;
      const fair = turn.last === null || shortWait ? 0 : turn.last + round - now;
      const delay = !waitMs ? 500 : Math.min(60_000, Math.max(1000, waitMs, fair));
      turn.until = now + delay + IDLE_MS;
      return delay;
    }
    if (turn.served) {
      for (const other of this.players.values()) other.served = false;
    }
    turn.until = now + IDLE_MS;
    turn.last = now;
    turn.served = true;
    return 0;
  }
}
