// Raw DEFLATE (RFC 1951), for the parts inside Word, Excel and PowerPoint
// files, which are zip files. The connector runs on web-standard globals only
// and not every host gives DecompressionStream, so the format is read here.
// The output never grows past the limit given: a small file can hold a huge one,
// or keep its reader busy with blocks that hold nothing.

/** The data is not DEFLATE, is cut short, or holds more than the limit. */
export class InflateError extends Error {
  constructor(readonly tooLarge: boolean) {
    super(tooLarge ? 'larger than the limit' : 'damaged');
    this.name = 'InflateError';
  }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DISTANCE_BITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** What a block with codes of its own counts for at least, in bytes: building their tables takes that long, however little it holds. */
const BLOCK_COST = 4096;
/** The order the code length code's own lengths come in. */
const LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A Huffman code as a lookup table: the next `bits` bits give symbol * 16 + the code's length (0: no such code). */
interface Codes {
  table: Uint16Array;
  bits: number;
}

function codesOf(lengths: Uint8Array): Codes {
  const counts = new Uint16Array(16);
  let bits = 0;
  for (const length of lengths) {
    if (!length) continue;
    counts[length] += 1;
    if (length > bits) bits = length;
  }
  const next = new Uint16Array(16);
  let code = 0;
  let free = 1;
  for (let length = 1; length <= 15; length++) {
    code = (code + counts[length - 1]) << 1;
    next[length] = code;
    free = free * 2 - counts[length];
    // More codes than their lengths leave room for.
    if (free < 0) throw new InflateError(false);
  }
  const table = new Uint16Array(1 << bits);
  lengths.forEach((length, symbol) => {
    if (!length) return;
    // DEFLATE packs a code from its first bit on, so the table is looked up by the code reversed.
    let value = next[length];
    next[length] += 1;
    let reversed = 0;
    for (let bit = 0; bit < length; bit++) {
      reversed = (reversed << 1) | (value & 1);
      value >>= 1;
    }
    for (let at = reversed; at < table.length; at += 1 << length) table[at] = symbol * 16 + length;
  });
  return { table, bits };
}

let fixed: { literals: Codes; distances: Codes } | undefined;

function fixedCodes(): { literals: Codes; distances: Codes } {
  if (!fixed) {
    const lengths = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
    fixed = { literals: codesOf(lengths), distances: codesOf(new Uint8Array(30).fill(5)) };
  }
  return fixed;
}

/**
 * The bytes a DEFLATE stream holds: at most `limit`, otherwise an
 * InflateError. `expected` is the size to start with. `cost` is what reading
 * it took, in bytes: the room made for them, or more when there was more to
 * read than came out.
 */
export function inflate(input: Uint8Array, limit: number, expected = 0): { bytes: Uint8Array; cost: number } {
  let output = new Uint8Array(Math.min(limit, Math.max(1024, expected)));
  let size = 0;
  let blocks = 0;
  /** The position in the input, in bits. */
  let at = 0;
  const end = input.length * 8;

  const peek = (): number => {
    const byte = at >> 3;
    return ((input[byte] ?? 0) | ((input[byte + 1] ?? 0) << 8) | ((input[byte + 2] ?? 0) << 16)) >> (at & 7);
  };
  const take = (count: number): number => {
    const value = peek() & ((1 << count) - 1);
    at += count;
    if (at > end) throw new InflateError(false);
    return value;
  };
  const symbol = (codes: Codes): number => {
    const entry = codes.table[peek() & ((1 << codes.bits) - 1)] ?? 0;
    const length = entry & 15;
    if (!length) throw new InflateError(false);
    at += length;
    if (at > end) throw new InflateError(false);
    return entry >> 4;
  };
  const room = (more: number): void => {
    if (size + more <= output.length) return;
    if (size + more > limit) throw new InflateError(true);
    const larger = new Uint8Array(Math.min(limit, Math.max(output.length * 2, size + more)));
    larger.set(output.subarray(0, size));
    output = larger;
  };

  for (let last = 0; !last;) {
    last = take(1);
    const type = take(2);
    if (type === 0) {
      // Stored: on to the next whole byte, the length twice (the second time inverted), the bytes.
      at = (at + 7) & ~7;
      const length = take(16);
      if ((take(16) ^ 0xffff) !== length || at + length * 8 > end) throw new InflateError(false);
      room(length);
      output.set(input.subarray(at >> 3, (at >> 3) + length), size);
      size += length;
      at += length * 8;
      continue;
    }
    if (type === 3) throw new InflateError(false);
    let codes = type === 1 ? fixedCodes() : undefined;
    if (!codes) {
      blocks += 1;
      if (blocks * BLOCK_COST > limit) throw new InflateError(true);
      const literalCount = take(5) + 257;
      const distanceCount = take(5) + 1;
      const lengthCount = take(4) + 4;
      const own = new Uint8Array(19);
      for (let index = 0; index < lengthCount; index++) own[LENGTH_ORDER[index]] = take(3);
      const lengthCodes = codesOf(own);
      const lengths = new Uint8Array(literalCount + distanceCount);
      for (let index = 0; index < lengths.length;) {
        const value = symbol(lengthCodes);
        if (value < 16) {
          lengths[index++] = value;
          continue;
        }
        if (value === 16 && index === 0) throw new InflateError(false);
        const repeated = value === 16 ? lengths[index - 1] : 0;
        const times = value === 16 ? 3 + take(2) : value === 17 ? 3 + take(3) : 11 + take(7);
        if (index + times > lengths.length) throw new InflateError(false);
        lengths.fill(repeated, index, index + times);
        index += times;
      }
      codes = { literals: codesOf(lengths.subarray(0, literalCount)), distances: codesOf(lengths.subarray(literalCount)) };
    }
    for (;;) {
      const value = symbol(codes.literals);
      if (value < 256) {
        room(1);
        output[size++] = value;
        continue;
      }
      if (value === 256) break;
      const lengthBase = LENGTH_BASE[value - 257];
      if (lengthBase === undefined) throw new InflateError(false);
      const length = lengthBase + take(LENGTH_BITS[value - 257]);
      const place = symbol(codes.distances);
      const distanceBase = DISTANCE_BASE[place];
      if (distanceBase === undefined) throw new InflateError(false);
      const distance = distanceBase + take(DISTANCE_BITS[place]);
      if (distance > size) throw new InflateError(false);
      room(length);
      // The copy may overlap itself: byte by byte, it repeats what it just wrote.
      for (let index = 0; index < length; index++, size++) output[size] = output[size - distance];
    }
  }
  return { bytes: output.subarray(0, size), cost: Math.max(output.length, input.length, blocks * BLOCK_COST) };
}
