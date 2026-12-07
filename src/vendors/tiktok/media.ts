// Video files for TikTok: the type told by the first bytes (a server's
// Content-Type is not trusted), the chunk plan TikTok's media transfer rules
// ask for, and the video's length.

export type VideoType = 'video/mp4' | 'video/quicktime' | 'video/webm';
export const VIDEO_TYPES: readonly VideoType[] = ['video/mp4', 'video/quicktime', 'video/webm'];

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** MP4 and MOV (an ISO base media "ftyp" box), or WebM (an EBML header). */
export function sniffVideo(bytes: Uint8Array): VideoType | undefined {
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') return ascii(bytes, 8, 4) === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  return undefined;
}

const MB = 1024 * 1024;
/** TikTok: each chunk 5 to 64 MB, the last one may hold the rest (up to 128 MB); a file under 5 MB goes whole. */
export const MIN_CHUNK_BYTES = 5 * MB;
/**
 * The chunk size this connector uses. The last chunk holds the rest, so it
 * stays under twice this: within the smallest common host download limit
 * (25 MiB), as each chunk is read with one byte-range request.
 */
export const CHUNK_BYTES = 10 * MB;
/** TikTok takes video files up to 4 GB. */
export const MAX_VIDEO_BYTES = 4 * 1024 * MB;
/** TikTok takes at most 1,000 chunks. */
export const MAX_CHUNKS = 1000;

export interface ChunkPlan {
  chunkSize: number;
  count: number;
  /** [first byte, last byte] of each chunk, inclusive. */
  ranges: Array<[number, number]>;
}

/**
 * The chunks of a file of `size` bytes in chunks of `chunkSize`, as TikTok
 * counts them: total_chunk_count = floor(size / chunk_size), the last chunk
 * holding the rest.
 */
export function planFor(size: number, chunkSize: number): ChunkPlan {
  const count = Math.max(1, Math.floor(size / chunkSize));
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < count; index++) {
    const first = index * chunkSize;
    const last = index === count - 1 ? size - 1 : first + chunkSize - 1;
    ranges.push([first, last]);
  }
  return { chunkSize, count, ranges };
}

/** The plan this connector uses for a file of `size` bytes: one chunk up to 10 MB, otherwise 10 MB chunks with the remainder added to the last one. */
export function chunkPlan(size: number): ChunkPlan {
  return planFor(size, size <= CHUNK_BYTES ? size : CHUNK_BYTES);
}

/** The index of the chunk that starts at byte `offset`, or -1 when no chunk starts there. */
export function chunkAt(plan: ChunkPlan, offset: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % plan.chunkSize !== 0) return -1;
  const index = offset / plan.chunkSize;
  return index < plan.count ? index : -1;
}

// A video's length, which TikTok asks apps to check against the creator's
// max_video_post_duration_sec before a post. MP4 and MOV keep it in the movie
// header (moov > mvhd, or mvex > mehd for a fragmented file), which is either
// near the start of the file or after the media data; WebM keeps it in the
// segment's Info element, near the start.

/** What a part of a video told about its length. */
export type DurationProbe =
  | { seconds: number }
  /** The movie header is further on: read the file from this byte, and probe that part. */
  | { readAt: number }
  | { unknown: string };

/** How many bytes to read where the movie header starts, when it is not in the part read first. */
export const HEADER_READ_BYTES = 256 * 1024;

const NO_HEADER = 'the file has no movie header with its length';

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at]! << 24) >>> 0) + (bytes[at + 1]! << 16) + (bytes[at + 2]! << 8) + bytes[at + 3]!;
}

function u64(bytes: Uint8Array, at: number): number {
  return u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);
}

interface Box {
  type: string;
  /** Where the box's content starts, after its header. */
  body: number;
  /** Where the box ends (exclusive); may be past the bytes in hand. */
  end: number;
}

/** The ISO box at `at`, within `limit` (the end of the box around it); undefined when its header is not all in hand, null when it is broken. */
function boxAt(bytes: Uint8Array, at: number, limit: number): Box | undefined | null {
  if (at + 8 > bytes.length) return undefined;
  let size = u32(bytes, at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > bytes.length) return undefined;
    size = u64(bytes, at + 8);
    header = 16;
  } else if (size === 0) {
    size = limit - at;
  }
  if (size < header || at + size > limit) return null;
  return { type: ascii(bytes, at + 4, 4), body: at + header, end: at + size };
}

/** Seconds from a duration and its timescale; undefined for an unknown (0 or all ones) or broken one. */
function secondsOf(duration: number, timescale: number, allOnes: number): number | undefined {
  if (!timescale || !duration || duration === allOnes) return undefined;
  const seconds = duration / timescale;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/** The length a movie header (moov) gives, from its mvhd, or its mehd for a fragmented file. */
function moovSeconds(bytes: Uint8Array, moov: Box): number | undefined {
  let timescale = 0;
  let movie: number | undefined;
  let fragments: number | undefined;
  const walk = (start: number, end: number, inMvex: boolean): void => {
    for (let at = start; at < end;) {
      const box = boxAt(bytes, at, end);
      if (!box || box.end > bytes.length) return;
      const version = bytes[box.body];
      if (box.type === 'mvhd') {
        const wide = version === 1;
        if (box.body + (wide ? 32 : 20) <= box.end) {
          timescale = u32(bytes, box.body + (wide ? 20 : 12));
          movie = secondsOf(wide ? u64(bytes, box.body + 24) : u32(bytes, box.body + 16), timescale, wide ? 2 ** 64 - 1 : 2 ** 32 - 1);
        }
      } else if (box.type === 'mvex' && !inMvex) {
        walk(box.body, box.end, true);
      } else if (box.type === 'mehd' && inMvex && timescale) {
        const wide = version === 1;
        if (box.body + (wide ? 12 : 8) <= box.end) {
          fragments = secondsOf(wide ? u64(bytes, box.body + 4) : u32(bytes, box.body + 4), timescale, wide ? 2 ** 64 - 1 : 2 ** 32 - 1);
        }
      }
      at = box.end;
    }
  };
  walk(moov.body, Math.min(moov.end, bytes.length), false);
  return movie ?? fragments;
}

/** The length of an MP4 or MOV from a part of it that starts at byte `start` of a file of `total` bytes, where a top-level box starts. */
function isoSeconds(bytes: Uint8Array, start: number, total: number): DurationProbe {
  const limit = total - start;
  for (let at = 0; at < limit;) {
    const box = boxAt(bytes, at, limit);
    if (box === undefined) return { readAt: start + at };
    if (box === null) return { unknown: 'the file\'s boxes are broken' };
    if (box.type === 'moov') {
      // Its mvhd comes first, so a part that ends inside a large moov usually holds it already.
      const seconds = moovSeconds(bytes, box);
      if (seconds !== undefined) return { seconds };
      if (box.end > bytes.length && at > 0) return { readAt: start + at };
      return { unknown: 'its movie header gives no length' };
    }
    // A box that runs past the part (the media data, often): the movie header may follow it.
    if (box.end > bytes.length) return box.end < limit ? { readAt: start + box.end } : { unknown: NO_HEADER };
    at = box.end;
  }
  return { unknown: NO_HEADER };
}

/** An EBML variable-size integer at `at`: its length in bytes and value (null when every value bit is set: unknown). */
function vint(bytes: Uint8Array, at: number, keepMarker: boolean): { length: number; value: number | null } | undefined {
  const first = bytes[at];
  if (first === undefined || first === 0) return undefined;
  const length = Math.clz32(first) - 23;
  if (length > 8 || at + length > bytes.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let index = 1; index < length; index++) {
    value = value * 256 + bytes[at + index]!;
    if (bytes[at + index] !== 0xff) allOnes = false;
  }
  return { length, value: !keepMarker && allOnes ? null : value };
}

const EBML_SEGMENT = 0x18538067;
const EBML_INFO = 0x1549a966;
const EBML_CLUSTER = 0x1f43b675;
const EBML_TIMESCALE = 0x2ad7b1;
const EBML_DURATION = 0x4489;

/** The length of a WebM from its start: the segment's Info element, which comes before the first cluster. */
function webmSeconds(bytes: Uint8Array): DurationProbe {
  let scale = 1_000_000;
  let duration: number | undefined;
  const walk = (start: number, end: number, depth: number): 'done' | 'stop' | 'more' => {
    for (let at = start; at < end;) {
      const id = vint(bytes, at, true);
      const size = id && vint(bytes, at + id.length, false);
      if (!id || !size) return 'more';
      const body = at + id.length + size.length;
      const stop = size.value === null ? end : Math.min(end, body + size.value);
      if (id.value === EBML_SEGMENT && depth === 0) return walk(body, stop, 1);
      if (id.value === EBML_CLUSTER) return 'stop';
      if (id.value === EBML_INFO && depth === 1) {
        if (size.value !== null && body + size.value > bytes.length) return 'more';
        walk(body, stop, 2);
        return 'done';
      }
      if (depth === 2 && size.value !== null && body + size.value <= bytes.length) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + body, size.value);
        if (id.value === EBML_TIMESCALE && size.value >= 1 && size.value <= 8) {
          let value = 0;
          for (let index = 0; index < size.value; index++) value = value * 256 + bytes[body + index]!;
          if (value > 0) scale = value;
        } else if (id.value === EBML_DURATION && (size.value === 4 || size.value === 8)) {
          duration = size.value === 4 ? view.getFloat32(0) : view.getFloat64(0);
        }
      }
      if (size.value === null) return 'more';
      at = body + size.value;
    }
    return 'more';
  };
  const outcome = walk(0, bytes.length, 0);
  if (outcome === 'done' && duration !== undefined && Number.isFinite(duration) && duration > 0) return { seconds: (duration * scale) / 1e9 };
  if (outcome === 'done') return { unknown: 'its Info element gives no duration' };
  return { unknown: outcome === 'stop' ? 'its media starts before any duration' : 'its duration is not near the start of the file' };
}

/**
 * The length of the video from a part of it read from byte `start` (the
 * whole file, its start, or where an earlier probe said to read), in seconds;
 * or where to read next; or why it cannot be told.
 */
export function probeDuration(bytes: Uint8Array, start: number, total: number): DurationProbe {
  if (start === 0 && sniffVideo(bytes) === 'video/webm') return webmSeconds(bytes);
  return isoSeconds(bytes, start, total);
}
