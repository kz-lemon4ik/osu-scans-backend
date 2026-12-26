const IDLE_MS = 12_000;

interface Turn {
  until: number;
  served: boolean;
}

export class RestoreTurns {
  private players = new Map<string, Turn>();

  private expire(now: number): void {
    for (const [source, turn] of this.players) {
      if (turn.until <= now) this.players.delete(source);
    }
  }

  sizeWith(source: string, now: number): number {
    this.expire(now);
    return this.players.size + (this.players.has(source) ? 0 : 1);
  }

  leave(source: string): void {
    this.players.delete(source);
  }

  reserve(source: string, now: number, waitMs: number): number {
    this.expire(now);
    const turn = this.players.get(source) ?? { served: false, until: 0 };
    turn.until = now + waitMs + IDLE_MS;
    this.players.set(source, turn);
    if (waitMs > 0) return waitMs;
    if (turn.served) {
      for (const other of this.players.values()) {
        if (!other.served) return 1000;
      }
      for (const other of this.players.values()) other.served = false;
    }
    turn.served = true;
    return 0;
  }
}
