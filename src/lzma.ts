const PROB_BITS = 11;
const PROB_INIT = 1 << (PROB_BITS - 1);
const MOVE_BITS = 5;
const TOP = 1 << 24;
const HEADER_BYTES = 13;
const MIN_DICTIONARY = 1 << 12;
const STATES = 12;
const POS_STATES_MAX = 1 << 4;
const LEN_TO_POS_STATES = 4;
const END_POS_MODEL = 14;
const FULL_DISTANCES = 1 << (END_POS_MODEL >> 1);
const ALIGN_BITS = 4;
const MATCH_MIN = 2;
const END_MARKER = 0xffffffff;

class Corrupt extends Error {}

class Ranges {
  range = 0xffffffff;
  code = 0;
  pos: number;

  constructor(
    private readonly input: Uint8Array,
    start: number,
  ) {
    this.pos = start;
    if (this.byte() !== 0) {
      throw new Corrupt();
    }
    for (let i = 0; i < 4; i++) {
      this.code = this.code * 256 + this.byte();
    }
    if (this.code === this.range) {
      throw new Corrupt();
    }
  }

  byte(): number {
    if (this.pos >= this.input.length) {
      throw new Corrupt();
    }
    return this.input[this.pos++];
  }

  normalize(): void {
    if (this.range < TOP) {
      this.range *= 256;
      this.code = this.code * 256 + this.byte();
    }
  }

  bit(probs: Uint16Array, index: number): number {
    const prob = probs[index];
    const bound = (this.range >>> PROB_BITS) * prob;
    let bit: number;
    if (this.code < bound) {
      probs[index] = prob + (((1 << PROB_BITS) - prob) >>> MOVE_BITS);
      this.range = bound;
      bit = 0;
    } else {
      probs[index] = prob - (prob >>> MOVE_BITS);
      this.code -= bound;
      this.range -= bound;
      bit = 1;
    }
    this.normalize();
    return bit;
  }

  direct(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i++) {
      this.range = this.range >>> 1;
      let bit = 0;
      if (this.code >= this.range) {
        this.code -= this.range;
        bit = 1;
      }
      if (this.code === this.range) {
        throw new Corrupt();
      }
      this.normalize();
      value = value * 2 + bit;
    }
    return value;
  }

  tree(probs: Uint16Array, base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) {
      m = m * 2 + this.bit(probs, base + m);
    }
    return m - (1 << bits);
  }

  reverse(probs: Uint16Array, base: number, bits: number): number {
    let m = 1;
    let symbol = 0;
    for (let i = 0; i < bits; i++) {
      const bit = this.bit(probs, base + m);
      m = m * 2 + bit;
      symbol |= bit << i;
    }
    return symbol;
  }
}

function probs(size: number): Uint16Array {
  return new Uint16Array(size).fill(PROB_INIT);
}

class Lengths {
  private readonly choice = probs(2);
  private readonly low = probs(POS_STATES_MAX << 3);
  private readonly mid = probs(POS_STATES_MAX << 3);
  private readonly high = probs(1 << 8);

  decode(rc: Ranges, posState: number): number {
    if (rc.bit(this.choice, 0) === 0) {
      return rc.tree(this.low, posState << 3, 3);
    }
    if (rc.bit(this.choice, 1) === 0) {
      return 8 + rc.tree(this.mid, posState << 3, 3);
    }
    return 16 + rc.tree(this.high, 0, 8);
  }
}

function afterLiteral(state: number): number {
  return state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
}

export function lzmaAlone(input: Uint8Array, limit: number): Uint8Array | null {
  try {
    return decode(input, limit);
  } catch (error) {
    if (error instanceof Corrupt) {
      return null;
    }
    throw error;
  }
}

function decode(input: Uint8Array, limit: number): Uint8Array {
  if (input.length < HEADER_BYTES) {
    throw new Corrupt();
  }
  let properties = input[0];
  if (properties >= 9 * 5 * 5) {
    throw new Corrupt();
  }
  const lc = properties % 9;
  properties = Math.floor(properties / 9);
  const lp = properties % 5;
  const pb = Math.floor(properties / 5);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const dictionary = Math.max(MIN_DICTIONARY, view.getUint32(1, true));
  const sizeLow = view.getUint32(5, true);
  const sizeHigh = view.getUint32(9, true);
  const known = !(sizeLow === 0xffffffff && sizeHigh === 0xffffffff);
  const size = sizeHigh * 2 ** 32 + sizeLow;
  if (known && size > limit) {
    throw new Corrupt();
  }
  const out = new Uint8Array(known ? size : limit);
  let pos = 0;
  const rc = new Ranges(input, HEADER_BYTES);
  const literals = probs(0x300 << (lc + lp));
  const isMatch = probs(STATES << 4);
  const isRep = probs(STATES);
  const isRepG0 = probs(STATES);
  const isRepG1 = probs(STATES);
  const isRepG2 = probs(STATES);
  const isRep0Long = probs(STATES << 4);
  const posSlots = probs(LEN_TO_POS_STATES << 6);
  const posProbs = probs(1 + FULL_DISTANCES - END_POS_MODEL);
  const align = probs(1 << ALIGN_BITS);
  const lengths = new Lengths();
  const repLengths = new Lengths();
  const posMask = (1 << pb) - 1;
  const litMask = (1 << lp) - 1;
  let state = 0;
  let [rep0, rep1, rep2, rep3] = [0, 0, 0, 0];
  const put = (byte: number) => {
    if (pos >= out.length) {
      throw new Corrupt();
    }
    out[pos++] = byte;
  };
  const back = (distance: number) => out[pos - distance];
  let marker = false;
  for (;;) {
    if (known && pos === size && rc.code === 0) {
      break;
    }
    const posState = pos & posMask;
    if (rc.bit(isMatch, (state << 4) + posState) === 0) {
      const previous = pos > 0 ? out[pos - 1] : 0;
      const base = 0x300 * (((pos & litMask) << lc) + (previous >>> (8 - lc)));
      let symbol = 1;
      if (state >= 7) {
        let matchByte = back(rep0 + 1);
        do {
          const matchBit = (matchByte >>> 7) & 1;
          matchByte = (matchByte << 1) & 0xff;
          const bit = rc.bit(literals, base + ((1 + matchBit) << 8) + symbol);
          symbol = (symbol << 1) | bit;
          if (matchBit !== bit) {
            break;
          }
        } while (symbol < 0x100);
      }
      while (symbol < 0x100) {
        symbol = (symbol << 1) | rc.bit(literals, base + symbol);
      }
      put(symbol - 0x100);
      state = afterLiteral(state);
      continue;
    }
    let length: number;
    if (rc.bit(isRep, state) !== 0) {
      if (pos === 0) {
        throw new Corrupt();
      }
      if (rc.bit(isRepG0, state) === 0) {
        if (rc.bit(isRep0Long, (state << 4) + posState) === 0) {
          state = state < 7 ? 9 : 11;
          put(back(rep0 + 1));
          continue;
        }
      } else {
        let distance: number;
        if (rc.bit(isRepG1, state) === 0) {
          distance = rep1;
        } else {
          if (rc.bit(isRepG2, state) === 0) {
            distance = rep2;
          } else {
            distance = rep3;
            rep3 = rep2;
          }
          rep2 = rep1;
        }
        rep1 = rep0;
        rep0 = distance;
      }
      length = repLengths.decode(rc, posState);
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      length = lengths.decode(rc, posState);
      state = state < 7 ? 7 : 10;
      const slot = rc.tree(posSlots, Math.min(length, LEN_TO_POS_STATES - 1) << 6, 6);
      if (slot < 4) {
        rep0 = slot;
      } else {
        const bits = (slot >>> 1) - 1;
        rep0 = (2 | (slot & 1)) * 2 ** bits;
        if (slot < END_POS_MODEL) {
          rep0 += rc.reverse(posProbs, rep0 - slot, bits);
        } else {
          rep0 += rc.direct(bits - ALIGN_BITS) * 2 ** ALIGN_BITS;
          rep0 += rc.reverse(align, 0, ALIGN_BITS);
        }
      }
      if (rep0 === END_MARKER) {
        marker = true;
        break;
      }
      if (rep0 >= dictionary || rep0 >= pos) {
        throw new Corrupt();
      }
    }
    for (let left = length + MATCH_MIN; left > 0; left--) {
      put(back(rep0 + 1));
    }
  }
  if (rc.code !== 0 || rc.pos !== input.length || (known && pos !== size) || (!known && !marker)) {
    throw new Corrupt();
  }
  return known ? out : out.slice(0, pos);
}
