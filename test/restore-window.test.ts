import { describe, expect, it } from "vitest";
import { holdFor, RestoreTurns } from "../src/restore-turns";
import { type Lane, RestoreWindow } from "../src/restore-window";
import { record, slotDelay } from "../src/window";

function simulate(players: number, scans: boolean, original = false) {
  const turns = new RestoreTurns();
  const window = new RestoreWindow();
  let calls: number[] = [];
  const clients = Array.from({ length: players }, (_, id) => ({ id: String(id), next: id * 130, rtt: 300 + 150 * id, last: 0, served: 0, held: 0 }));
  let retry = 0;
  let maps = 0;
  let max = 0;
  let gap = 0;
  let tick = scans ? 0 : Infinity;
  for (;;) {
    const client = clients.reduce((a, b) => a.next <= b.next ? a : b);
    const now = Math.min(tick, client.next);
    if (now >= 900_000) break;
    const lane = tick === now ? "maps" : "restore";
    const delay = original
      ? lane === "restore" && scans ? 1000 : slotDelay(calls, now, lane === "restore" ? 45 : 55)
      : window.delay(60, calls, now, 1, lane, turns.active(now) > 0, scans);
    const wait = lane === "restore"
      ? turns.reserve(client.id, now, delay, original ? Infinity : window.capacity(60, calls, now, scans))
      : delay;
    if (wait === 0) {
      calls = record(calls, now, 61);
      max = Math.max(max, calls.length);
      window.spend(60, now, 1, lane);
    }
    if (lane === "maps") {
      if (!wait) maps++;
      tick += wait || 1000;
    } else if (wait) {
      const hold = original ? 0 : holdFor(wait, client.held);
      if (hold) {
        client.held += hold;
        client.next = now + hold;
      } else {
        retry++;
        client.held = 0;
        client.next = now + Math.max(2, Math.ceil(wait / 1000)) * 1000 + client.rtt;
      }
    } else {
      const sent = now - client.held;
      client.held = 0;
      client.served++;
      gap = Math.max(gap, now - client.last);
      client.last = now;
      client.next = Math.max(sent + 1500, now + client.rtt);
    }
  }
  return { served: clients.map(c => c.served), total: clients.reduce((sum,c) => sum + c.served, 0), retry, maps, max, gap };
}

describe("shared request budget", () => {
  it("keeps the rolling limit even across different kinds of calls and restarts", () => {
    for (const rate of [17, 40, 60]) {
      let slots = new RestoreWindow();
      let recent: number[] = [];
      const lanes: Lane[] = ["maps", "verification", "restore", "background", "priority"];
      for (let i = 0; i < 4000; i++) {
        const now = i * 147;
        const kind = lanes[i % lanes.length];
        const cost = i % 7 === 0 ? 2 : 1;
        if (i % 31 === 0) slots = new RestoreWindow(structuredClone(slots.used));
        const wait = slots.delay(rate, recent, now, cost, kind, i % 3 !== 2, i % 8 < 6);
        expect(wait).toBeGreaterThanOrEqual(0);
        if (wait > 0) continue;
        slots.spend(rate, now, cost, kind);
        for (let unit = 0; unit < cost; unit++) recent = record(recent, now, rate + 1);
        expect(recent.length).toBeLessThanOrEqual(rate);
      }
    }
  });

  it("leaves room for checks and restore while maps are queued and gives it back when idle", () => {
    const slots = new RestoreWindow();
    const calls = Array<number>(40).fill(0);
    expect(slots.delay(60, calls, 0, 1, "verification", true, true)).toBe(0);
    expect(slots.delay(60, calls, 0, 1, "maps", true, true)).toBeGreaterThan(0);
    for (const lane of ["restore","verification"] as const) {
      for (let i = 0; i < (lane === "restore" ? 12 : 3); i++) {
        expect(slots.delay(60, calls, 0, 1, lane, true, true)).toBe(0);
        slots.spend(60, 0, 1, lane);
        calls.push(0);
      }
    }
    expect(slots.delay(60, calls, 0, 1, "maps", true, true)).toBeGreaterThan(0);
    expect(slots.delay(60, calls, 0, 2, "priority", true, true)).toBe(0);
    expect(slots.delay(60, Array<number>(54).fill(70_000), 70_000, 1, "maps", false, true)).toBe(0);
  });

  it("serves six restores through fifteen minutes of uninterrupted map work", () => {
    const mixed = simulate(6, true);
    expect(mixed.max).toBeLessThanOrEqual(55);
    expect(mixed.total, JSON.stringify(mixed)).toBeGreaterThanOrEqual(165);
    expect(mixed.maps, JSON.stringify(mixed)).toBeGreaterThanOrEqual(590);
    expect(Math.max(...mixed.served) - Math.min(...mixed.served)).toBeLessThanOrEqual(2);
    expect(mixed.gap).toBeLessThan(75_000);
    expect(mixed.retry).toBeLessThan(simulate(6, true, true).retry / 3);
  });

  it("lends ten idle slots to Restore but keeps priority and verification capacity", () => {
    const slots = new RestoreWindow();
    const calls: number[] = [];
    expect(slots.capacity(60, calls, 0, false)).toBe(55);
    for (let i = 0; i < 55; i++) {
      expect(slots.delay(60, calls, i, 1, "restore", true, false)).toBe(0);
      slots.spend(60, i, 1, "restore");
      calls.push(i);
    }
    expect(slots.delay(60, calls, 55, 1, "restore", true, false)).toBeGreaterThan(0);
    expect(slots.delay(60, calls, 55, 2, "priority", true, false)).toBe(0);
    expect(slots.delay(60, calls, 55, 1, "verification", true, false)).toBeGreaterThan(0);
    expect(slots.capacity(60, calls, 55, false)).toBe(52);
    expect(slots.capacity(60, calls, 55, true)).toBe(12);
    expect(slots.capacity(60, [], 66_000, false)).toBe(55);
    expect(slots.delay(60, Array<number>(45).fill(0), 55, 1, "background", true, false)).toBeGreaterThan(0);
  });

  it("increases throughput and reduces retries when the whole shared lane is available", () => {
    const after = simulate(6, false);
    const before = simulate(6, false, true);
    expect(after.max).toBeLessThanOrEqual(55);
    expect(after.total, JSON.stringify({before,after})).toBeGreaterThanOrEqual(before.total * 1.15);
    expect(after.retry, JSON.stringify({before,after})).toBeLessThan(before.retry * 0.72);
  });

  it.each([8, 15])("keeps short waits inside the same request for %i concurrent searches", (players) => {
    const result = simulate(players, false);
    expect(result.max).toBeLessThanOrEqual(55);
    expect(result.total).toBeGreaterThanOrEqual(810);
    expect(result.retry).toBeLessThanOrEqual(players * 16);
    expect(Math.max(...result.served) - Math.min(...result.served)).toBeLessThanOrEqual(2);
  });
});
