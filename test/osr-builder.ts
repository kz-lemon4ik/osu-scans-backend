import { FRAMES } from "./lzma-fixtures";

export interface ReplayParts {
  mode: number;
  version: number;
  beatmap_md5: string;
  player_name: string;
  replay_md5: string;
  n300: number;
  n100: number;
  n50: number;
  geki: number;
  katu: number;
  misses: number;
  score: number;
  max_combo: number;
  perfect: boolean;
  mods: number;
  life: string;
  played_at_s: number;
  frames: number[];
  online_id: number;
  accuracy?: number;
  frames_length?: number;
  marker?: number;
  tail?: number[];
}

const TICKS_AT_EPOCH = 621_355_968_000_000_000n;
const TICKS_PER_SECOND = 10_000_000n;

export function replayParts(overrides: Partial<ReplayParts> = {}): ReplayParts {
  return {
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
    life: "0|1,1000|0.9,",
    played_at_s: 1_700_000_001,
    frames: [...FRAMES],
    online_id: 3_456_789_012,
    ...overrides,
  };
}

export function replayBytes(parts: ReplayParts): Uint8Array {
  const out: number[] = [];
  const u8 = (value: number) => out.push(value & 0xff);
  const little = (value: bigint, size: number) => {
    for (let i = 0; i < size; i++) {
      u8(Number((value >> BigInt(8 * i)) & 0xffn));
    }
  };
  const uleb = (value: number) => {
    let rest = value;
    do {
      const byte = rest & 0x7f;
      rest >>>= 7;
      u8(rest === 0 ? byte : byte | 0x80);
    } while (rest !== 0);
  };
  const text = (value: string, marker = 0x0b) => {
    if (value === "" && marker === 0x0b) {
      u8(0);
      return;
    }
    u8(marker);
    const bytes = new TextEncoder().encode(value);
    uleb(bytes.length);
    out.push(...bytes);
  };
  u8(parts.mode);
  little(BigInt(parts.version), 4);
  text(parts.beatmap_md5, parts.marker);
  text(parts.player_name);
  text(parts.replay_md5);
  for (const count of [parts.n300, parts.n100, parts.n50, parts.geki, parts.katu, parts.misses]) {
    little(BigInt(count), 2);
  }
  little(BigInt(parts.score), 4);
  little(BigInt(parts.max_combo), 2);
  u8(parts.perfect ? 1 : 0);
  little(BigInt(parts.mods), 4);
  text(parts.life);
  little(BigInt(parts.played_at_s) * TICKS_PER_SECOND + TICKS_AT_EPOCH, 8);
  little(BigInt(parts.frames_length ?? parts.frames.length), 4);
  out.push(...parts.frames);
  if (parts.version >= 20_140_721) {
    little(BigInt(parts.online_id), 8);
  } else if (parts.version >= 20_121_008) {
    little(BigInt(parts.online_id), 4);
  }
  if (parts.accuracy !== undefined) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, parts.accuracy, true);
    out.push(...new Uint8Array(view.buffer));
  }
  out.push(...(parts.tail ?? []));
  return new Uint8Array(out);
}
