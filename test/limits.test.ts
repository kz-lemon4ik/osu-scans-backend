import { describe, expect, it } from "vitest";
import { backoff, limits } from "../src/gate";
import type { Env } from "../src/env";

function env(
  rate: string | undefined,
  ceiling: string | undefined,
  account: string | undefined,
  inline: string | undefined,
): Env {
  return { OSU_RATE_PER_MINUTE: rate, DAILY_CEILING: ceiling, ACCOUNT_CEILING: account, INLINE_CALLS: inline } as unknown as Env;
}

describe("limits", () => {
  it("reads the rate and the daily ceilings", () => {
    expect(limits(env("60", "60000", "5000", "10"))).toEqual({ rate: 60, ceiling: 60000, accountCeiling: 5000, inline: 10 });
    expect(limits(env("60", "60000", "5000", "0")).inline).toBe(0);
    expect(limits(env("17", "60000", "5000", "10")).rate).toBe(17);
  });

  it("refuses to run without valid limits", () => {
    for (const [rate, ceiling, account] of [
      [undefined, "60000", "5000"],
      ["60", undefined, "5000"],
      ["abc", "60000", "5000"],
      ["61", "60000", "5000"],
      ["5", "60000", "5000"],
      ["16", "60000", "5000"],
      ["60", "0", "5000"],
      ["60", "60000", undefined],
      ["60", "60000", "0"],
      ["60", "60000", "1.5"],
    ]) {
      expect(() => limits(env(rate, ceiling, account, "10")), `${rate} ${ceiling} ${account}`).toThrow();
    }
    for (const inline of [undefined, "-1", "1.5", "x"]) {
      expect(() => limits(env("60", "60000", "5000", inline)), `${inline}`).toThrow();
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
