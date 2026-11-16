const TICKS_AT_EPOCH = 621_355_968_000_000_000n;
const TICKS_PER_SECOND = 10_000_000n;
const LONG_ID_VERSION = 20_140_721;
const INT_ID_VERSION = 20_121_008;
const TARGET_PRACTICE = 1 << 23;
const OSU_MODE = 0;
const PRESENT = 0x0b;
const ABSENT = 0x00;
const ULEB_BYTES = 5;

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
    read.string();
    const ticks = read.i64();
    read.skip(read.i32());
    const online_id = version >= LONG_ID_VERSION ? Number(read.i64()) : version >= INT_ID_VERSION ? read.i32() : 0;
    if ((mods & TARGET_PRACTICE) !== 0) {
      read.skip(8);
    }
    if (mode !== OSU_MODE || !read.done()) {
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
