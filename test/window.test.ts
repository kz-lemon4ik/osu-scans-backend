import { describe, expect, it } from "vitest";
import { WINDOW_MS, record, slotDelay } from "../src/window";

describe("rate window", () => {
  it("never allows more than 40 calls in any 60 seconds", () => {
    let calls: number[] = [];
    const made: number[] = [];
    let now = 1_000_000;
    let seed = 7;
    for (let attempt = 0; attempt < 2000; attempt++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      now += seed % 900;
      const delay = slotDelay(calls, now, 40);
      if (delay > 0) {
        now += delay;
      }
      expect(slotDelay(calls, now, 40)).toBe(0);
      calls = record(calls, now, 40);
      made.push(now);
    }
    for (let i = 0; i < made.length; i++) {
      const inWindow = made.filter((at) => at >= made[i] && at < made[i] + WINDOW_MS).length;
      expect(inWindow).toBeLessThanOrEqual(40);
    }
  });

  it("frees a slot exactly when the oldest of the last 40 calls leaves the window", () => {
    const calls = Array.from({ length: 40 }, (_, i) => 10_000 + i * 100);
    expect(slotDelay(calls, 20_000, 40)).toBe(10_000 + WINDOW_MS - 20_000);
    expect(slotDelay(calls, 10_000 + WINDOW_MS, 40)).toBe(0);
  });

  it("keeps only the calls that can still matter", () => {
    const calls = record([1, 2, 3], 100_000, 40);
    expect(calls).toEqual([100_000]);
  });
});
