import { describe, expect, it } from "vitest";
import { RestoreStats } from "../src/restore-stats";

describe("Restore observations", () => {
  it("counts returned pages and negative scores but never leaks identities or declares timeout a success", () => {
    const stats = new RestoreStats();
    const account = "acct:98765432";
    const now = Date.UTC(2026, 11, 26, 12);
    stats.observe(account, "maps", 0, { kind: "ok", status: 200, body: JSON.stringify(Array(100).fill({})) }, now);
    stats.observe(account, "maps", 100, { kind: "ok", status: 200, body: "[{}]" }, now + 500);
    stats.observe(account, "scores", 12345678, { kind: "ok", status: 404, body: "" }, now + 1000);
    stats.observe(account, "scores", 12345678, { kind: "ok", status: 404, body: "" }, now + 2000);
    stats.observe(account, "scores", 23456789, { kind: "busy", retryAfter: 35 }, now + 3000);
    const state = stats.read(now + 35_000);
    expect(state).toMatchObject({
      active: 1, waiting: 1, minute: { ok: 4, waits: 1 },
      searches: [{ phase: "scores", scores: 1, maps: 101, last_ok_s: 33 }],
    });
    expect(JSON.stringify(state)).not.toMatch(/98765432|12345678|23456789/);
    expect(stats.read(now + 70_000)).toMatchObject({
      active: 0, minute: { ok: 0, waits: 0 }, today: { finished: 0, lists: 1, submitted: 0 },
    });
    expect(stats.record(account, "submitted", now + 700_000)).toBeNull();
    expect(stats.read(now + 86_400_000).today).toMatchObject({ finished: 0, lists: 0, submitted: 0 });
  });
});
