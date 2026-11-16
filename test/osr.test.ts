import { describe, expect, it } from "vitest";
import { parseReplay } from "../src/osr";
import { BAD_NUMBER, BOMB, EMPTY, FRAMES, HTML, LAST_WITHOUT_COMMA } from "./lzma-fixtures";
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

  it("the frames are a whole LZMA stream of cursor frames", () => {
    const known = new Uint8Array(FRAMES);
    new DataView(known.buffer).setUint32(5, 72, true);
    new DataView(known.buffer).setUint32(9, 0, true);
    for (const frames of [FRAMES, LAST_WITHOUT_COMMA, known]) {
      expect(parseReplay(replayBytes(replayParts({ frames: [...frames] })))).not.toBeNull();
    }
  });

  it("frames that are not LZMA, or LZMA of anything but cursor frames, are refused", () => {
    const zip = [0x50, 0x4b, 0x03, 0x04, ...new Array(40).fill(0)];
    for (const [name, frames] of [
      ["zip", zip],
      ["html", [...HTML]],
      ["bad number", [...BAD_NUMBER]],
      ["empty", [...EMPTY]],
    ] as const) {
      expect(parseReplay(replayBytes(replayParts({ frames: [...frames] }))), name).toBeNull();
    }
  });

  it("a stream that would unpack past the limit is refused", () => {
    const huge = new Uint8Array(FRAMES);
    new DataView(huge.buffer).setUint32(5, 0, true);
    new DataView(huge.buffer).setUint32(9, 1, true);
    for (const frames of [BOMB, huge]) {
      expect(parseReplay(replayBytes(replayParts({ frames: [...frames] })))).toBeNull();
    }
  });

  it("anything after the stream, a cut stream or bad properties are refused", () => {
    const badProperties = [...FRAMES];
    badProperties[0] = 225;
    for (const frames of [[...FRAMES, 0x50, 0x4b, 0x05, 0x06], [...FRAMES].slice(0, -3), badProperties]) {
      expect(parseReplay(replayBytes(replayParts({ frames })))).toBeNull();
    }
  });

  it("the life bar holds only time and life pairs", () => {
    expect(parseReplay(replayBytes(replayParts({ life: "-120|1,0|0.98,4000|1E-05," })))).not.toBeNull();
    expect(parseReplay(replayBytes(replayParts({ life: "" })))).not.toBeNull();
    for (const life of ["%PDF-1.4 %\u00e2\u00e3 1 0 obj", "0|1,abc|0.5,", "0|1"]) {
      expect(parseReplay(replayBytes(replayParts({ life }))), life).toBeNull();
    }
  });

  it("both hashes are 32 lowercase hex digits", () => {
    for (const parts of [
      { replay_md5: "%PDF-1.4".padEnd(32, " ") },
      { replay_md5: "F".repeat(32) },
      { beatmap_md5: "0".repeat(31) },
    ]) {
      expect(parseReplay(replayBytes(replayParts(parts))), JSON.stringify(parts)).toBeNull();
    }
  });
});
