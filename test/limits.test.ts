import { describe, expect, it } from "vitest";
import { backoff, limits } from "../src/gate";
import type { Env } from "../src/env";

function env(rate: string | undefined, ceiling: string | undefined): Env {
  return { OSU_RATE_PER_MINUTE: rate, DAILY_CEILING: ceiling } as unknown as Env;
}

describe("limits", () => {
  it("reads the rate and the daily ceiling", () => {
    expect(limits(env("60", "60000"))).toEqual({ rate: 60, ceiling: 60000 });
  });

  it("refuses to run without valid limits", () => {
    for (const [rate, ceiling] of [
      [undefined, "60000"],
      ["60", undefined],
      ["abc", "60000"],
      ["61", "60000"],
      ["5", "60000"],
      ["60", "0"],
    ]) {
      expect(() => limits(env(rate, ceiling)), `${rate} ${ceiling}`).toThrow();
    }
  });
});

describe("backoff", () => {
  it("grows and stays capped at five minutes however many failures there are", () => {
    expect(backoff(1)).toBe(4_000);
    expect(backoff(2)).toBe(16_000);
    expect(backoff(4)).toBe(256_000);
    for (const tries of [5, 31, 32, 64, 1000]) {
      expect(backoff(tries)).toBe(300_000);
    }
  });
});
