import { describe, expect, it } from "vitest";
import { RestoreTurns } from "../src/restore-turns";
import { record, slotDelay } from "../src/window";

function simulate(players: number, fair: boolean) {
  const turns = new RestoreTurns();
  const clients = Array.from({ length: players }, (_, id) => ({
    id: String(id),
    rtt: 300 + 150 * id,
    due: 130 * id,
    started: 130 * id,
    done: 0,
  }));
  let calls: number[] = [];
  for (;;) {
    const next = clients.reduce((a, b) => a.due <= b.due ? a : b);
    const now = next.due;
    if (now >= 30 * 60_000) break;
    const delay = slotDelay(calls, now, 45);
    const wait = fair ? turns.reserve(next.id, now, delay) : delay;
    next.due = now + next.rtt;
    if (wait) {
      next.due += Math.max(2, Math.ceil(wait / 1000)) * 1000;
    } else {
      calls = record(calls, now, 60);
      next.done++;
      next.due += 100 * Math.max(0, Math.ceil((next.started + 1500 - next.due) / 100));
      next.started = next.due;
    }
  }
  return clients.map((c) => c.done);
}

describe("restore turns", () => {
  it("allows one slot per player in each round even with repeated attempts", () => {
    const turns = new RestoreTurns();
    expect(turns.reserve("a", 0, 0)).toBe(0);
    expect(turns.reserve("b", 100, 0)).toBe(0);
    expect(turns.reserve("a", 1500, 0)).toBe(0);
    expect(turns.reserve("a", 3000, 0)).toBeGreaterThan(0);
    expect(turns.reserve("a", 3100, 0)).toBeGreaterThan(0);
    expect(turns.reserve("b", 3200, 0)).toBe(0);
    expect(turns.reserve("a", 3300, 0)).toBe(0);
  });

  it("keeps a place through a rate-limit wait but drops a disconnected client", () => {
    const turns = new RestoreTurns();
    turns.reserve("a", 0, 0);
    turns.reserve("b", 100, 30_000);
    expect(turns.sizeWith("a", 30_000)).toBe(2);
    expect(turns.reserve("a", 30_100, 0)).toBe(0);
    expect(turns.reserve("a", 32_000, 0)).toBeGreaterThan(0);
    expect(turns.reserve("a", 43_000, 0)).toBe(0);
    expect(turns.sizeWith("a", 43_001)).toBe(1);
  });

  it("keeps a lone client at full speed", () => {
    expect(simulate(1, true)).toEqual([1200]);
  });

  it("keeps slow clients in the rotation when a round spans multiple windows", () => {
    const after = simulate(50, true);
    expect(Math.min(...after)).toBeGreaterThanOrEqual(24);
    expect(Math.max(...after) - Math.min(...after)).toBeLessThanOrEqual(4);
  });

  it("prevents faster clients monopolizing the shared budget", () => {
    const before = simulate(10, false);
    const after = simulate(10, true);
    expect(Math.max(...before) - Math.min(...before)).toBeGreaterThan(40);
    expect(Math.max(...after) - Math.min(...after)).toBeLessThanOrEqual(1);
    expect(after.reduce((sum, n) => sum + n, 0)).toBeGreaterThan(1250);
  });
});
