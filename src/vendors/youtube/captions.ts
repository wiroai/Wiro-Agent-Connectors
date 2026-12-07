import { utf8Bytes, utf8Decode } from '../../core/index.js';

// Caption files for captions.insert
// (https://developers.google.com/youtube/v3/docs/captions/insert): the format
// told by the file's first lines (a server's Content-Type is not trusted), and
// the multipart/related body of Google's multipart upload, which carries the
// track's details and the file in one request.

export type CaptionFormat = 'srt' | 'vtt' | 'sbv' | 'ttml' | 'scc';

/** YouTube takes caption files up to 20 MiB (larger ones fail). */
export const MAX_CAPTION_BYTES = 20 * 1024 * 1024;

const TIME = '\\d{1,2}:\\d{2}:\\d{2}';
const SRT_CUE = new RegExp(`^\\d+[ \\t]*\\r?\\n[ \\t]*${TIME}[,.]\\d{1,3}[ \\t]*-->[ \\t]*${TIME}[,.]\\d{1,3}`);
const SBV_CUE = new RegExp(`^${TIME}\\.\\d{3},${TIME}\\.\\d{3}[ \\t]*\\r?\\n`);

/**
 * The caption format of a file, from its first lines: SubRip, WebVTT,
 * SubViewer, TTML (DFXP, or YouTube's own timed text) or SCC. undefined for
 * anything else: a binary file, a web page, text without timings.
 */
export function sniffCaption(bytes: Uint8Array): CaptionFormat | undefined {
  const head = bytes.subarray(0, 4096);
  // Text in UTF-8 has no NUL byte: a binary file, or UTF-16, which YouTube reads badly.
  if (head.includes(0)) return undefined;
  const text = utf8Decode(head).replace(/^\uFEFF/, '').trimStart();
  if (/^WEBVTT(?:[ \t\r\n]|$)/.test(text)) return 'vtt';
  if (/^Scenarist_SCC V1\.0/.test(text)) return 'scc';
  if (SRT_CUE.test(text)) return 'srt';
  if (SBV_CUE.test(text)) return 'sbv';
  if (/^(?:<\?xml[^>]*\?>\s*(?:<!--[\s\S]*?-->\s*)*)?<(?:tt|timedtext)[\s>]/i.test(text)) return 'ttml';
  return undefined;
}

/** A multipart/related body: the JSON details first, then the file, with a boundary the file does not contain. */
export function relatedBody(metadata: unknown, file: Uint8Array): { body: Uint8Array; contentType: string } {
  const text = utf8Decode(file);
  let boundary = '';
  do {
    const random = new Uint8Array(12);
    crypto.getRandomValues(random);
    boundary = `part_${Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  } while (text.includes(boundary));
  const chunks = [
    utf8Bytes(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
    utf8Bytes(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    file,
    utf8Bytes(`\r\n--${boundary}--\r\n`),
  ];
  const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}
