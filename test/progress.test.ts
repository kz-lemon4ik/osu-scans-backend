import { describe, expect, it } from "vitest";
import { MEDALS, fixOf, fixScoresOf, lostOf, medalsOf, mergedFix, type Fix, type FixScore, type MedalId, type Row } from "../src/progress";
import type { SavedScan } from "../src/submissions";
import { lostRow, scanOf } from "./helpers";

function row(id: number, gap: number, fixedAt: number | null = null, flags: Partial<Fix> = {}): Row {
  return {
    beatmap_id: id,
    lost_pp: 100 + gap,
    kept_pp: 100,
    played_at: id,
    state: fixedAt === null ? "open" : "fixed",
    fixed_at: fixedAt,
    fix:
      fixedAt === null
        ? null
        : { pp: 100 + gap, ended_at: fixedAt, grade: "A", accuracy: 97, mods: [], fc: false, ss: false, harder: false, lazer: false, ...flags },
  };
}

function times(rows: Row[], earned = new Map<MedalId, number>()): Record<string, number | null> {
  return Object.fromEntries(medalsOf(rows, earned).map((medal) => [medal.id, medal.at]));
}

const score: FixScore = { pp: 400, ended_at: 999, grade: "A", accuracy: 97, mods: ["HD"], fc: false, lazer: false };

describe("lost plays of a scan", () => {
  it("keeps one ranked lost play per map and skips loved and kept-better rows", () => {
    const scan = scanOf(7, {
      lost: [{ ...lostRow(1), pp: 300 }, { ...lostRow(1), pp: 310 }, { ...lostRow(2), status: "loved" }, { ...lostRow(3), pp: 140 }, { ...lostRow(4), status: "approved" }],
    }) as unknown as SavedScan;
    const lost = lostOf(scan);
    expect(lost.map((entry) => [entry.beatmap_id, entry.lost_pp])).toEqual([
      [1, 310],
      [4, 204],
    ]);
    expect(lost[0]).toMatchObject({ kept_pp: 150, played_at: 1_700_000_001, mods: ["HD", "DT"] });
    expect(lost[0].play).toMatchObject({ title: "Title 1", artist: "Artist", version: "Insane", creator: "Mapper", beatmapset_id: 10, status: "ranked", grade: "A" });
  });
});

describe("online scores on a map", () => {
  it("reads lazer and stable scores and skips scores without pp", () => {
    const body = JSON.stringify({
      scores: [
        { pp: 320.5, ended_at: "2026-11-20T10:00:00Z", rank: "S", accuracy: 0.9812, mods: [{ acronym: "HD" }, { acronym: "DT" }], legacy_score_id: 5, legacy_perfect: true, is_perfect_combo: false },
        { pp: 330, ended_at: "2026-11-21T10:00:00Z", rank: "XH", accuracy: 1, mods: [{ acronym: "HD" }], legacy_score_id: null, is_perfect_combo: true },
        { pp: null, ended_at: "2026-11-22T10:00:00Z", rank: "A", accuracy: 0.9, mods: [], legacy_score_id: null },
      ],
    });
    expect(fixScoresOf(body)).toEqual([
      { pp: 320.5, ended_at: 1_795_168_800, grade: "S", accuracy: 98.12, mods: ["HD", "DT"], fc: true, lazer: false },
      { pp: 330, ended_at: 1_795_255_200, grade: "XH", accuracy: 100, mods: ["HD"], fc: true, lazer: true },
    ]);
    expect(fixScoresOf("{}")).toBeNull();
    expect(fixScoresOf("<html>")).toBeNull();
  });
});

describe("a fix", () => {
  it("ignores scores set before the first scan", () => {
    const lost = { lost_pp: 300, first_at: 1000, mods: ["HD"] };
    expect(fixOf(lost, [score])).toBeNull();
    expect(fixOf(lost, [{ ...score, ended_at: 1000 }])).toBeNull();
    expect(fixOf(lost, [{ ...score, ended_at: 1001 }])).toMatchObject({ pp: 400, ended_at: 1001 });
  });

  it("accepts a score within 0.05 pp and takes SS, full combo and harder mods from any qualifying score", () => {
    const lost = { lost_pp: 300, first_at: 1000, mods: ["HD"] };
    const scores: FixScore[] = [
      { pp: 299.96, ended_at: 1100, grade: "A", accuracy: 97, mods: ["HD"], fc: false, lazer: true },
      { pp: 310, ended_at: 1200, grade: "XH", accuracy: 100, mods: ["HD", "HR"], fc: true, lazer: false },
      { pp: 299.9, ended_at: 1050, grade: "X", accuracy: 100, mods: ["HD"], fc: true, lazer: false },
    ];
    expect(fixOf(lost, scores)).toEqual({
      pp: 299.96,
      ended_at: 1100,
      grade: "A",
      accuracy: 97,
      mods: ["HD"],
      fc: true,
      ss: true,
      harder: true,
      lazer: true,
      fc_at: 1200,
      ss_at: 1200,
      harder_at: 1200,
    });
  });

  it("dates FC, SS and Harder by the score that earned them", () => {
    const fix = fixOf({ lost_pp: 300, first_at: 1000, mods: ["HD"] }, [
      { pp: 305, ended_at: 1100, grade: "A", accuracy: 97, mods: ["HD"], fc: false, lazer: false },
      { pp: 301, ended_at: 1300, grade: "S", accuracy: 99, mods: ["HD", "HR"], fc: true, lazer: false },
      { pp: 302, ended_at: 1200, grade: "X", accuracy: 100, mods: ["HD"], fc: true, lazer: true },
    ]);
    expect(fix).toMatchObject({ ended_at: 1100, fc: true, fc_at: 1200, ss: true, ss_at: 1200, harder: true, harder_at: 1300 });
  });

  it("keeps the first fix and adds only the flags a later score earns", () => {
    const lost = { lost_pp: 300, first_at: 1000, mods: ["HD"] };
    const first: FixScore = { pp: 305, ended_at: 1100, grade: "A", accuracy: 97, mods: ["HD"], fc: false, lazer: false };
    const stored = fixOf(lost, [first]) as Fix;
    const fresh = fixOf(lost, [first, { ...first, pp: 301, ended_at: 1300, fc: true }]);
    expect(mergedFix(stored, 1100, fresh)).toEqual({ ...stored, fc: true, fc_at: 1300 });
    expect(mergedFix(stored, 1100, null)).toEqual(stored);
    const legacy = { pp: 305, ended_at: 1100, grade: "S", accuracy: 99, mods: ["HD"], fc: true, ss: false, harder: false, lazer: false } as Fix;
    expect(mergedFix(legacy, 1100, fresh)).toEqual({ ...legacy, fc: true, fc_at: 1100, ss_at: null, harder_at: null });
  });

  it("does not call a fix harder when it also adds an easing mod", () => {
    const fix = fixOf({ lost_pp: 300, first_at: 0, mods: ["HD"] }, [{ ...score, pp: 300, ended_at: 1, mods: ["HD", "DT", "NF"] }]);
    expect(fix?.harder).toBe(false);
  });
});

describe("harder mods and stable scores", () => {
  it("counts nightcore as double time and does not call a fix that drops a hard mod harder", () => {
    const harderOf = (before: string[], after: string[]) => fixOf({ lost_pp: 300, first_at: 0, mods: before }, [{ ...score, pp: 300, ended_at: 1, mods: after }])?.harder;
    expect(harderOf(["HD", "DT"], ["HD", "NC"])).toBe(false);
    expect(harderOf(["NC"], ["DT"])).toBe(false);
    expect(harderOf(["DT"], ["HD"])).toBe(false);
    expect(harderOf(["HD", "DT"], ["HD", "NC", "HR"])).toBe(true);
  });

  it("treats daycore as half time, an easier mod", () => {
    const harderOf = (before: string[], after: string[]) => fixOf({ lost_pp: 300, first_at: 0, mods: before }, [{ ...score, pp: 300, ended_at: 1, mods: after }])?.harder;
    expect(harderOf(["HD"], ["HD", "DC", "HR"])).toBe(false);
  });

  it("drops the classic mod osu! adds to stable scores", () => {
    const body = JSON.stringify({ scores: [{ pp: 320, ended_at: "2026-11-20T10:00:00Z", rank: "S", accuracy: 0.98, mods: [{ acronym: "HD" }, { acronym: "CL" }], legacy_score_id: 5 }] });
    expect(fixScoresOf(body)?.[0].mods).toEqual(["HD"]);
  });
});

describe("medals", () => {
  it("awards the share milestones at the n-th fix and shows progress to the next", () => {
    const medals = medalsOf([row(1, 10, 10), row(2, 10, 20), row(3, 10), row(4, 10)], new Map());
    const byId = Object.fromEntries(medals.map((medal) => [medal.id, medal]));
    expect(byId.first.at).toBe(10);
    expect(byId.quarter.at).toBe(10);
    expect(byId.half.at).toBe(20);
    expect(byId.threeQuarters).toEqual({ id: "threeQuarters", at: null, have: 2, need: 3 });
    expect(byId.all).toEqual({ id: "all", at: null, have: 2, need: 4 });
  });

  it("never takes back a stored medal", () => {
    const rows = [row(1, 10, 10), ...[2, 3, 4, 5, 6, 7, 8].map((id) => row(id, 10))];
    expect(times(rows).quarter).toBeNull();
    expect(times(rows, new Map([["quarter", 10]])).quarter).toBe(10);
  });

  it("returns all fourteen medals locked and without progress when there is nothing to fix", () => {
    expect(medalsOf([], new Map())).toEqual(MEDALS.map((id) => ({ id, at: null })));
  });

  it("earns all fourteen when every play is fixed and a fix has a full combo, an SS and harder mods", () => {
    const rows = [row(1, 50, 1), row(2, 40, 2), row(3, 30, 3, { fc: true, ss: true, harder: true }), row(4, 20, 4), row(5, 10, 5)];
    expect(times(rows)).toEqual({
      first: 1,
      quarter: 2,
      half: 3,
      threeQuarters: 4,
      all: 5,
      ppQuarter: 1,
      ppHalf: 2,
      ppThreeQuarters: 3,
      biggest: 1,
      five: 5,
      oldest: 1,
      fc: 3,
      ss: 3,
      harder: 3,
    });
  });

  it("measures pp milestones in percent and the big five by count", () => {
    const medals = medalsOf([row(1, 10, 10), row(2, 90), row(3, 50, 30), row(4, 60), row(5, 40), row(6, 30)], new Map());
    const byId = Object.fromEntries(medals.map((medal) => [medal.id, medal]));
    expect(byId.ppQuarter).toEqual({ id: "ppQuarter", at: null, have: 21, need: 25, percent: true });
    expect(byId.five).toEqual({ id: "five", at: null, have: 1, need: 5 });
    expect(byId.biggest.at).toBeNull();
    expect(byId.oldest.at).toBe(10);
  });

  it("awards three quarters of the pp at 75 %", () => {
    const rows = [row(1, 30, 10), row(2, 30, 20), row(3, 30, 30), row(4, 10)];
    expect(times(rows).ppThreeQuarters).toBe(30);
    const byId = Object.fromEntries(medalsOf(rows.slice(0, 2).concat(row(3, 30), row(4, 10)), new Map()).map((medal) => [medal.id, medal]));
    expect(byId.ppThreeQuarters).toEqual({ id: "ppThreeQuarters", at: null, have: 60, need: 75, percent: true });
  });

  it("dates the FC, SS and Harder medals by the earliest score that has them", () => {
    expect(times([row(1, 10, 10, { fc: true, fc_at: 50 }), row(2, 10, 20, { fc: true, fc_at: 20 })]).fc).toBe(20);
  });

  it("dates medals of fixes stored before the dates existed by the fix", () => {
    expect(times([row(1, 10, 10, { fc: true }), row(2, 10, 20, { fc: true, fc_at: 15 })]).fc).toBe(10);
    expect(times([row(1, 10, 30, { ss: true }), row(2, 10, 20, { ss: true, ss_at: 25 })]).ss).toBe(25);
  });

  it("leaves gone plays out of the totals", () => {
    expect(times([row(1, 10, 10), { ...row(2, 10), state: "gone" }]).all).toBe(10);
  });
});
