import { lzmaAlone } from "./lzma";

const TICKS_AT_EPOCH = 621_355_968_000_000_000n;
const TICKS_PER_SECOND = 10_000_000n;
const LONG_ID_VERSION = 20_140_721;
const LEAST_ID_OF_OSU = 1_000_000_000;
const INT_ID_VERSION = 20_121_008;
const TARGET_PRACTICE = 1 << 23;
const OSU_MODE = 0;
const PRESENT = 0x0b;
const ABSENT = 0x00;
const ULEB_BYTES = 5;
const MAX_FRAMES_TEXT = 16 * 1024 * 1024;
const HASH = /^[0-9a-f]{32}$/;
const LIFE = /^(?:-?\d+\|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?,)*$/;
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;
const MINUS = 0x2d;
const PLUS = 0x2b;
const DOT = 0x2e;
const PIPE = 0x7c;
const COMMA = 0x2c;
const EXPONENT = 0x45;
const SMALL_EXPONENT = 0x65;

export interface ReplayFile {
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
  played_at_s: number;
  online_id: number;
}

function readerOf(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let pos = 0;
  const take = (size: number): number => {
    if (size < 0 || pos + size > bytes.length) {
      throw new RangeError("the file ends too early");
    }
    pos += size;
    return pos - size;
  };
  const uleb = (): number => {
    let value = 0;
    for (let shift = 0; shift < 7 * ULEB_BYTES; shift += 7) {
      const byte = view.getUint8(take(1));
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        return value;
      }
    }
    throw new RangeError("a string length is too long");
  };
  return {
    u8: () => view.getUint8(take(1)),
    u16: () => view.getUint16(take(2), true),
    i32: () => view.getInt32(take(4), true),
    u32: () => view.getUint32(take(4), true),
    i64: () => view.getBigInt64(take(8), true),
    skip: (size: number) => void take(size),
    bytes: (size: number) => bytes.subarray(take(size), pos),
    string: (): string => {
      const marker = view.getUint8(take(1));
      if (marker === ABSENT) {
        return "";
      }
      if (marker !== PRESENT) {
        throw new RangeError("a string has no marker");
      }
      const size = uleb();
      return text.decode(bytes.subarray(take(size), pos));
    },
    done: () => pos === bytes.length,
  };
}

function cursorFrames(text: Uint8Array): boolean {
  let i = 0;
  const digits = (): boolean => {
    const start = i;
    while (i < text.length && text[i] >= DIGIT_0 && text[i] <= DIGIT_9) {
      i++;
    }
    return i > start;
  };
  const whole = (): boolean => {
    if (text[i] === MINUS) {
      i++;
    }
    return digits();
  };
  const number = (): boolean => {
    if (!whole()) {
      return false;
    }
    if (text[i] === DOT) {
      i++;
      if (!digits()) {
        return false;
      }
    }
    if (text[i] === EXPONENT || text[i] === SMALL_EXPONENT) {
      i++;
      if (text[i] === PLUS || text[i] === MINUS) {
        i++;
      }
      return digits();
    }
    return true;
  };
  let frames = 0;
  while (i < text.length) {
    if (!(whole() && text[i++] === PIPE && number() && text[i++] === PIPE && number() && text[i++] === PIPE && whole())) {
      return false;
    }
    frames++;
    if (i < text.length && text[i++] !== COMMA) {
      return false;
    }
  }
  return frames > 0;
}

function framesOk(frames: Uint8Array): boolean {
  const text = lzmaAlone(frames, MAX_FRAMES_TEXT);
  return text !== null && cursorFrames(text);
}

export function fromAnotherServer(file: ReplayFile): boolean {
  return file.version >= LONG_ID_VERSION && file.online_id > 0 && file.online_id < LEAST_ID_OF_OSU;
}

export function parseReplay(bytes: Uint8Array): ReplayFile | null {
  try {
    const read = readerOf(bytes);
    const mode = read.u8();
    const version = read.i32();
    const beatmap_md5 = read.string();
    const player_name = read.string();
    const replay_md5 = read.string();
    const [n300, n100, n50, geki, katu, misses] = [read.u16(), read.u16(), read.u16(), read.u16(), read.u16(), read.u16()];
    const score = read.u32();
    const max_combo = read.u16();
    const perfect = read.u8() === 1;
    const mods = read.u32();
    const life = read.string();
    const ticks = read.i64();
    const frames = read.bytes(read.i32());
    const online_id = version >= LONG_ID_VERSION ? Number(read.i64()) : version >= INT_ID_VERSION ? read.i32() : 0;
    if ((mods & TARGET_PRACTICE) !== 0) {
      read.skip(8);
    }
    if (
      mode !== OSU_MODE ||
      !read.done() ||
      !HASH.test(beatmap_md5) ||
      !HASH.test(replay_md5) ||
      !LIFE.test(life) ||
      !framesOk(frames)
    ) {
      return null;
    }
    const played_at_s = ticks > TICKS_AT_EPOCH ? Number((ticks - TICKS_AT_EPOCH) / TICKS_PER_SECOND) : 0;
    return {
      mode,
      version,
      beatmap_md5,
      player_name,
      replay_md5,
      n300,
      n100,
      n50,
      geki,
      katu,
      misses,
      score,
      max_combo,
      perfect,
      mods,
      played_at_s,
      online_id,
    };
  } catch {
    return null;
  }
}
