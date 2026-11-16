import { describe, expect, it } from "vitest";
import { parseReplay } from "../src/osr";
import { replayBytes, replayParts } from "./osr-builder";

const TARGET_PRACTICE = 1 << 23;

describe("replay files", () => {
  it("a well-formed replay is read field by field", () => {
    expect(parseReplay(replayBytes(replayParts()))).toEqual({
      mode: 0,
      version: 20_210_520,
      beatmap_md5: "0".repeat(31) + "1",
      player_name: "Synthetic",
      replay_md5: "f".repeat(32),
      n300: 500,
      n100: 10,
      n50: 1,
      geki: 70,
      katu: 5,
      misses: 2,
      score: 900_000,
      max_combo: 700,
      perfect: false,
      mods: 72,
      played_at_s: 1_700_000_001,
      online_id: 3_456_789_012,
    });
  });

  it("a file with anything after the online id is refused", () => {
    for (const tail of [[0], [1, 2, 3, 4, 5, 6, 7, 8]]) {
      expect(parseReplay(replayBytes(replayParts({ tail }))), String(tail.length)).toBeNull();
    }
  });

  it("a truncated file or a data length past the end is refused", () => {
    const whole = replayBytes(replayParts());
    for (const cut of [0, 1, 10, 40, whole.length - 9, whole.length - 1]) {
      expect(parseReplay(whole.slice(0, cut)), String(cut)).toBeNull();
    }
    for (const frames_length of [9, 100_000, -1]) {
      expect(parseReplay(replayBytes(replayParts({ frames_length }))), String(frames_length)).toBeNull();
    }
    const backwards = replayBytes(replayParts({ frames: [], frames_length: -8 }));
    expect(parseReplay(backwards.slice(0, backwards.length - 8))).toBeNull();
  });

  it("a string without the 0x0b or 0x00 marker or with broken text is refused", () => {
    expect(parseReplay(replayBytes(replayParts({ marker: 0x0c })))).toBeNull();
    const bytes = replayBytes(replayParts({ player_name: "ab" }));
    const at = bytes.indexOf(0x61);
    bytes[at] = 0xff;
    expect(parseReplay(bytes)).toBeNull();
  });

  it("a replay of another mode is refused", () => {
    for (const mode of [1, 2, 3]) {
      expect(parseReplay(replayBytes(replayParts({ mode }))), String(mode)).toBeNull();
    }
  });

  it("older replays and Target Practice replays keep their own endings", () => {
    expect(parseReplay(replayBytes(replayParts({ version: 20_130_101, online_id: 123_456 })))).toMatchObject({ online_id: 123_456 });
    expect(parseReplay(replayBytes(replayParts({ version: 20_110_101 })))).toMatchObject({ online_id: 0 });
    expect(parseReplay(replayBytes(replayParts({ mods: TARGET_PRACTICE, accuracy: 0.98 })))).toMatchObject({ mods: TARGET_PRACTICE });
    expect(parseReplay(replayBytes(replayParts({ mods: TARGET_PRACTICE })))).toBeNull();
  });
});
