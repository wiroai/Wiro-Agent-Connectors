import { formatNumber, ToolFailure, utf8Decode, type ToolDefinition } from '../../core/index.js';
import { compact, fitTextPart } from './graph.js';
import { inflate, InflateError } from './inflate.js';
import { decodeEntities } from './text.js';

// Files as text: Word, Excel and PowerPoint files (zip files of XML parts) and
// plain text files. A file is read through a ByteSource, so of a large
// presentation full of pictures only the parts with words are downloaded.

type Schema = ToolDefinition['inputSchema'];

export const SHEET: Schema = { type: 'string', minLength: 1, maxLength: 100, description: 'For an Excel file: only this sheet (the result names them all).' };
/** The largest file read as text. */
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
/** The most of a plain text file that is read. */
const MAX_TEXT_BYTES = 4_000_000;
/** The most one part of an Office file may hold, unpacked, and all the parts read together (a part read twice counts twice). */
const MAX_PART_BYTES = 24 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
/** The largest list of parts at the end of a zip file. */
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;
/** More text than one result carries: reading stops once the page asked for is certain to be full. */
const PAGE_CHARS = 40_000;
/** The furthest into a file's text a page may start: some three hundred pages on. */
const MAX_OFFSET = 10_000_000;
const MAX_COLUMNS = 256;
/** The most Excel itself lets a cell hold. */
const MAX_CELL_CHARS = 32_767;
/** The most of an attribute that is read: no name or number format is longer. */
const MAX_ATTRIBUTE_CHARS = 1000;
/** The most text looked at in one go: a replace() keeps all it finds in memory until its end. */
const TEXT_PIECE_CHARS = 100_000;

/** The bytes of a file, read by range. */
export interface ByteSource {
  readonly size: number;
  /** The bytes from `start` up to, not including, `end`. */
  read(start: number, end: number): Promise<Uint8Array>;
}

export function memorySource(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
}

export interface DocumentText {
  format: 'Word' | 'Excel' | 'PowerPoint' | 'text';
  /** The text, at least up to the end of the page asked for. */
  text: string;
  /** An Excel file's sheets. */
  sheets?: string[];
  note?: string;
}

const DAMAGED = 'The file could not be read as text: it is damaged, or protected with a password.';
const TOO_MUCH = 'The file holds more text than can be read here: open it in Office.';

// --- Zip ---------------------------------------------------------------------

interface ZipEntry {
  method: number;
  encrypted: boolean;
  compressed: number;
  size: number;
  offset: number;
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return u16(bytes, at) + u16(bytes, at + 2) * 0x10000;
}

/** The parts of a zip file, by name, from the directory at its end. */
async function zipEntries(source: ByteSource): Promise<Map<string, ZipEntry>> {
  const tailStart = Math.max(0, source.size - 0xffff - 22);
  const tail = await source.read(tailStart, source.size);
  let end = tail.length - 22;
  while (end >= 0 && u32(tail, end) !== 0x06054b50) end--;
  if (end < 0) throw new ToolFailure(DAMAGED);
  const length = u32(tail, end + 12);
  const start = u32(tail, end + 16);
  if (start + length > source.size || length > MAX_DIRECTORY_BYTES) throw new ToolFailure(DAMAGED);
  const directory = start >= tailStart ? tail.subarray(start - tailStart, start - tailStart + length) : await source.read(start, start + length);
  const entries = new Map<string, ZipEntry>();
  for (let at = 0; at + 46 <= directory.length && u32(directory, at) === 0x02014b50;) {
    const nameEnd = at + 46 + u16(directory, at + 28);
    entries.set(utf8Decode(directory.subarray(at + 46, nameEnd)), {
      method: u16(directory, at + 10),
      encrypted: (u16(directory, at + 8) & 1) === 1,
      compressed: u32(directory, at + 20),
      size: u32(directory, at + 24),
      offset: u32(directory, at + 42),
    });
    at = nameEnd + u16(directory, at + 30) + u16(directory, at + 32);
  }
  return entries;
}

/** An Office file's parts. */
class Package {
  /** What reading the parts has cost so far, in bytes. */
  private spent = 0;

  private constructor(private readonly source: ByteSource, private readonly entries: Map<string, ZipEntry>) {}

  static async open(source: ByteSource): Promise<Package> {
    return new Package(source, await zipEntries(source));
  }

  /** A part's text, or undefined when the file has no such part. */
  async part(name: string): Promise<string | undefined> {
    const entry = this.entries.get(name);
    if (!entry) return undefined;
    const header = await this.source.read(entry.offset, Math.min(this.source.size, entry.offset + 30));
    // The part's own header repeats its name, before the data.
    const start = entry.offset + 30 + u16(header, 26) + u16(header, 28);
    if (u32(header, 0) !== 0x04034b50 || entry.encrypted || start + entry.compressed > this.source.size) throw new ToolFailure(DAMAGED);
    // The size a file states is only its word for it: inflate() stops at the limit whatever comes out.
    const limit = Math.min(MAX_PART_BYTES, MAX_UNPACKED_BYTES - this.spent);
    if (entry.size > limit) throw new ToolFailure(TOO_MUCH);
    const data = await this.source.read(start, start + entry.compressed);
    if (entry.method !== 0 && entry.method !== 8) throw new ToolFailure(DAMAGED);
    try {
      const { bytes, cost } = entry.method === 0 ? { bytes: data, cost: data.length } : inflate(data, limit, entry.size);
      this.spent += cost;
      return utf8Decode(bytes);
    } catch (error) {
      if (!(error instanceof InflateError)) throw error;
      throw new ToolFailure(error.tooLarge ? TOO_MUCH : DAMAGED);
    }
  }

  /** What a part refers to, by relationship id: the other part's name and the relationship's type. */
  async relations(name: string): Promise<Map<string, { target: string; type: string }>> {
    const slash = name.lastIndexOf('/') + 1;
    const xml = await this.part(`${name.slice(0, slash)}_rels/${name.slice(slash)}.rels`);
    const found = new Map<string, { target: string; type: string }>();
    scan(xml ?? '', {
      open: (element, tag) => {
        const target = attribute(tag, 'Target');
        if (element !== 'Relationship' || !target) return;
        found.set(attribute(tag, 'Id') ?? '', { target: resolvePart(name.slice(0, slash), target), type: attribute(tag, 'Type') ?? '' });
      },
    });
    return found;
  }
}

/** "../slides/slide1.xml" seen from "ppt/notes/" is "ppt/slides/slide1.xml"; "/xl/a.xml" is "xl/a.xml". */
function resolvePart(folder: string, target: string): string {
  const path = target.startsWith('/') ? [] : folder.split('/').filter(Boolean);
  for (const step of target.split('/')) {
    if (step === '..') path.pop();
    else if (step && step !== '.') path.push(step);
  }
  return path.join('/');
}

// --- XML ---------------------------------------------------------------------

interface XmlEvents {
  /** A tag opens: its name without the prefix, and the tag's own text. */
  open?(name: string, tag: string): void;
  /** It closes (an empty element right after it opened). */
  close?(name: string): void;
  /** Words between two tags: long ones come in pieces. */
  text?(value: string): void;
  /** true once nothing more is needed: the reading ends there. */
  done?(): boolean;
}

/** Reads XML in one pass from start to end, so its time grows with the length only. */
function scan(xml: string, on: XmlEvents): void {
  const say = (from: number, to: number, read: (words: string) => string): void => {
    for (let at = from; on.text && at < to;) {
      let end = Math.min(to, at + TEXT_PIECE_CHARS);
      // An entity (10 characters at most) is not cut in two: the piece ends before it.
      const entity = end < to ? xml.slice(end - 9, end).lastIndexOf('&') : -1;
      if (entity !== -1) end += entity - 9;
      on.text(read(xml.slice(at, end)));
      at = end;
    }
  };
  let index = 0;
  while (index < xml.length && !on.done?.()) {
    const open = xml.indexOf('<', index);
    if (open === -1) return;
    say(index, open, decodeEntities);
    const mark = xml.charCodeAt(open + 1);
    if (mark === 0x21) {
      const data = xml.startsWith('<![CDATA[', open);
      const end = data ? xml.indexOf(']]>', open) : xml.startsWith('<!--', open) ? xml.indexOf('-->', open) : xml.indexOf('>', open) - 2;
      if (end < open) return;
      if (data) say(open + 9, end, (words) => words);
      index = end + 3;
      continue;
    }
    const close = xml.indexOf('>', open);
    if (close === -1) return;
    index = close + 1;
    if (mark === 0x3f) continue;
    const closing = mark === 0x2f;
    const tag = xml.slice(open + (closing ? 2 : 1), close);
    const name = /^(?:[^\s:/]*:)?([^\s:/]*)/.exec(tag)?.[1] ?? '';
    if (!closing) on.open?.(name, tag);
    if (closing || tag.endsWith('/')) on.close?.(name);
  }
}

const ATTRIBUTES = new Map<string, RegExp>();

/** An attribute of a tag, by its full name; "*:id" is the one with a prefix. */
function attribute(tag: string, name: string): string | undefined {
  let pattern = ATTRIBUTES.get(name);
  if (!pattern) {
    pattern = new RegExp(`\\s${name.replace('*', '[A-Za-z0-9]+')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    ATTRIBUTES.set(name, pattern);
  }
  const match = pattern.exec(tag);
  const value = match?.[1] ?? match?.[2];
  return value === undefined ? undefined : decodeEntities(value.slice(0, MAX_ATTRIBUTE_CHARS));
}

// --- Word and PowerPoint -----------------------------------------------------

/** Spaces in a row as one. The function makes replace() build one flat string: given ' ', V8 chains up an object for every match. */
function oneSpace(words: string): string {
  return words.replace(/[ \u00a0]{2,}|\u00a0/g, () => ' ');
}

/** The words of a Word document or a slide: a line per paragraph and table row, "|" between cells. */
function wordsOf(xml: string): string {
  const pieces: string[] = [];
  /** How deep the reading is inside text, table cells, tab stop lists, and the copies kept for older programs. */
  let words = 0;
  let cells = 0;
  let stops = 0;
  let copies = 0;
  scan(xml, {
    open(name) {
      if (name === 'Fallback') copies++;
      if (copies) return;
      if (name === 't') words++;
      else if (name === 'tc') cells++;
      else if (name === 'tabs' || name === 'tabLst') stops++;
      else if (name === 'tab' && !stops) pieces.push('\t');
      else if (name === 'br' || name === 'cr') pieces.push(cells ? ' ' : '\n');
      else if (name === 'noBreakHyphen') pieces.push('-');
    },
    close(name) {
      if (name === 'Fallback') copies--;
      if (copies || name === 'Fallback') return;
      if (name === 't') words--;
      else if (name === 'tabs' || name === 'tabLst') stops--;
      else if (name === 'p') pieces.push(cells ? ' ' : '\n');
      else if (name === 'tc') {
        cells--;
        pieces.push(' | ');
      } else if (name === 'tr') {
        if (pieces[pieces.length - 1] === ' | ') pieces.pop();
        pieces.push(cells ? ' ' : '\n');
      }
    },
    text(value) {
      if (words > 0 && !copies) pieces.push(oneSpace(value));
    },
  });
  // Once more, for a space that ends one piece and one that starts the next.
  const lines = oneSpace(pieces.join('')).split('\n');
  return lines.map((line) => line.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function presentationText(file: Package, main: string, upTo: number): Promise<DocumentText> {
  const relations = await file.relations(main);
  const slides: string[] = [];
  scan(await file.part(main) ?? '', {
    open(name, tag) {
      const target = name === 'sldId' ? relations.get(attribute(tag, '*:id') ?? '')?.target : undefined;
      if (target) slides.push(target);
    },
  });
  let text = '';
  for (const [index, slide] of slides.entries()) {
    const xml = await file.part(slide) ?? '';
    const hidden = /<[A-Za-z0-9:]*sld\s[^<>]*\sshow="(?:0|false)"/.test(xml.slice(0, 5000)) ? ' (hidden)' : '';
    text += `${text ? '\n\n' : ''}# Slide ${index + 1} of ${slides.length}${hidden}\n${wordsOf(xml)}`;
    if (text.length > upTo) break;
  }
  return { format: 'PowerPoint', text };
}

// --- Excel -------------------------------------------------------------------

/** How a number is shown: as itself, as a date (with its time), as a time of day, or as hours and minutes that may pass 24. */
type NumberKind = 'date' | 'time' | 'duration' | undefined;

/** What Excel's own number formats, which a file names by number only, show. */
function builtInKind(id: number): NumberKind {
  if ((id >= 14 && id <= 17) || id === 22 || (id >= 27 && id <= 31) || id === 36 || (id >= 50 && id <= 58)) return 'date';
  if (id === 46) return 'duration';
  return (id >= 18 && id <= 21) || (id >= 32 && id <= 35) || id === 45 || id === 47 ? 'time' : undefined;
}

/** What a file's own format shows: its letters, without quoted words, escaped characters and [colors]. */
function formatKind(code: string): NumberKind {
  const letters = (code.split(';')[0] ?? '').replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(?![hms]+\])[^[\]]*\]/gi, '').toLowerCase();
  if (/general/.test(letters)) return undefined;
  if (/\[[hms]+\]/.test(letters)) return 'duration';
  if (/[yd]|mmm/.test(letters)) return 'date';
  return /[hs]/.test(letters) ? 'time' : undefined;
}

interface Workbook {
  strings: string[];
  /** By a cell's style number. */
  kinds: NumberKind[];
  date1904: boolean;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** A cell's number as Excel means it: 46384 with a date format is 2026-12-28. */
function numberText(raw: string, kind: NumberKind, date1904: boolean): string {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  // Excel keeps 15 digits; the rest is noise of binary fractions.
  if (!kind || value < 0 || value > 2_958_466) return String(Number(value.toPrecision(15)));
  if (kind !== 'date') {
    const seconds = Math.round((kind === 'time' ? value % 1 : value) * 86_400);
    const rest = seconds % 60;
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}${rest ? `:${pad(rest)}` : ''}`;
  }
  // Day 1 is 1 January 1900, and Excel counts a 29 February 1900 that never was; or 1904's calendar.
  const day = date1904 ? value + 1462 : value < 60 ? value + 1 : value;
  const time = new Date(Math.round((day - 25_569) * 86_400) * 1000).toISOString();
  const clock = time.slice(11, 19);
  return clock === '00:00:00' ? time.slice(0, 10) : `${time.slice(0, 10)}T${clock.endsWith(':00') ? clock.slice(0, 5) : clock}`;
}

/** "C5" is column 2 (counted from 0). */
function columnOf(reference: string): number {
  let column = 0;
  for (let index = 0; index < reference.length; index++) {
    const code = reference.charCodeAt(index) - 64;
    if (code < 1 || code > 26) break;
    column = column * 26 + code;
  }
  return column - 1;
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.split('"').join('""')}"` : value;
}

/** A sheet as CSV, a line per row that holds something: all of it, or its rows up to the one that passes `most` characters. */
function sheetText(xml: string, book: Workbook, most: number): string {
  let sheet = '';
  let row: string[] = [];
  let column = 0;
  let type = '';
  let kind: NumberKind;
  let value = '';
  let reading = false;
  scan(xml, {
    open(name, tag) {
      if (name === 'c') {
        const reference = attribute(tag, 'r');
        column = reference ? columnOf(reference) : row.length;
        type = attribute(tag, 't') ?? 'n';
        kind = book.kinds[Number(attribute(tag, 's') ?? 0)];
        value = '';
      } else if (name === 'v' || name === 't') reading = true;
    },
    close(name) {
      if (name === 'v' || name === 't') reading = false;
      else if (name === 'c' && value !== '' && column >= 0 && column < MAX_COLUMNS) {
        while (row.length < column) row.push('');
        const words = type === 's' ? book.strings[Number(value)] ?? ''
          : type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE')
            : type === 'n' ? numberText(value, kind, book.date1904) : value;
        row[column] = words.slice(0, MAX_CELL_CHARS);
      } else if (name === 'row') {
        if (row.some((cell) => cell !== '')) sheet += `${sheet ? '\n' : ''}${row.map(csvCell).join(',')}`;
        row = [];
      }
    },
    text(words) {
      if (reading) value += words;
    },
    done: () => sheet.length > most,
  });
  return sheet;
}

function sharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let value = '';
  let reading = false;
  /** Inside the reading aids (furigana) kept beside a text. */
  let aids = 0;
  scan(xml, {
    open(name) {
      if (name === 'rPh') aids++;
      else if (name === 't') reading = !aids;
    },
    close(name) {
      if (name === 'si') {
        strings.push(value);
        value = '';
      } else if (name === 'rPh') aids--;
      else if (name === 't') reading = false;
    },
    text(words) {
      if (reading) value += words;
    },
  });
  return strings;
}

function cellKinds(xml: string): NumberKind[] {
  const formats = new Map<number, NumberKind>();
  const kinds: NumberKind[] = [];
  let cells = false;
  scan(xml, {
    open(name, tag) {
      if (name === 'numFmt') formats.set(Number(attribute(tag, 'numFmtId')), formatKind(attribute(tag, 'formatCode') ?? ''));
      else if (name === 'cellXfs') cells = true;
      else if (name === 'xf' && cells) {
        const id = Number(attribute(tag, 'numFmtId') ?? 0);
        kinds.push(formats.has(id) ? formats.get(id) : builtInKind(id));
      }
    },
    close(name) {
      if (name === 'cellXfs') cells = false;
    },
  });
  return kinds;
}

async function workbookText(file: Package, main: string, upTo: number, only: string | undefined): Promise<DocumentText> {
  const relations = await file.relations(main);
  const partOf = (type: string): string | undefined => [...relations.values()].find((relation) => relation.type.endsWith(type))?.target;
  const sheets: Array<{ name: string; part: string; hidden: boolean }> = [];
  let date1904 = false;
  scan(await file.part(main) ?? '', {
    open(name, tag) {
      if (name === 'workbookPr') date1904 = /^(1|true)$/.test(attribute(tag, 'date1904') ?? '');
      const relation = name === 'sheet' ? relations.get(attribute(tag, '*:id') ?? '') : undefined;
      // A chart sheet holds no cells.
      if (relation?.type.endsWith('/worksheet')) {
        sheets.push({ name: attribute(tag, 'name') ?? '', part: relation.target, hidden: /hidden/i.test(attribute(tag, 'state') ?? '') });
      }
    },
  });
  const names = sheets.map((sheet) => sheet.name);
  const wanted = only === undefined ? sheets : sheets.filter((sheet) => sheet.name.toLowerCase() === only.toLowerCase());
  if (only !== undefined && !wanted.length) throw new ToolFailure(`The file has no sheet named "${only}". Its sheets: ${names.slice(0, 50).join(', ')}.`);
  const book: Workbook = {
    strings: sharedStrings(await file.part(partOf('/sharedStrings') ?? '') ?? ''),
    kinds: cellKinds(await file.part(partOf('/styles') ?? '') ?? ''),
    date1904,
  };
  let text = '';
  for (const sheet of wanted) {
    text += `${text ? '\n\n' : ''}# Sheet: ${sheet.name}${sheet.hidden ? ' (hidden)' : ''}\n${sheetText(await file.part(sheet.part) ?? '', book, upTo - text.length)}`;
    if (text.length > upTo) break;
  }
  return { format: 'Excel', text, sheets: names };
}

// --- Any file ----------------------------------------------------------------

const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-javascript|x-yaml|yaml|x-ndjson|ld\+json|sql|csv)\b|message\/rfc822)|\+(json|xml)$/i;
const TEXT_NAMES = /\.(txt|csv|tsv|md|markdown|json|jsonl|xml|html?|ya?ml|log|ini|conf|sql|js|ts|css|py|sh|ics|vcf|eml|srt|vtt|tex)$/i;

/**
 * Bytes as text: by their byte order mark, as UTF-8, or in the Windows
 * letters of Western Europe and Turkey. `cut`: the last character may be
 * incomplete.
 */
function decodeText(bytes: Uint8Array, cut: boolean): string {
  const mark = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  if (mark) return new TextDecoder(mark).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return new TextDecoder('windows-1254').decode(bytes);
  }
}

/** true for a file whose type or name says it holds no text to read here, so it need not be downloaded to find out. */
export function holdsNoText(file: { name: string; mimeType?: string }): boolean {
  return /^((image|audio|video|font)\/|application\/pdf\b)/i.test(file.mimeType ?? '') || /\.pdf$/i.test(file.name);
}

/**
 * A file's text, or undefined for a kind that is not read as text (a PDF, a
 * picture). `offset` is where the page asked for starts: a workbook or a
 * presentation is read no further than that page needs.
 */
export async function readDocument(
  source: ByteSource,
  file: { name: string; mimeType?: string },
  page: { offset: number; sheet?: string },
): Promise<DocumentText | undefined> {
  if (page.offset > MAX_OFFSET) throw new ToolFailure(`Text past ${formatNumber(MAX_OFFSET)} characters is not read here: open the file in Office.`);
  if (!source.size) return { format: 'text', text: '', note: 'The file is empty.' };
  const start = await source.read(0, Math.min(8, source.size));
  if (u32(start, 0) === 0x04034b50) {
    const parts = await Package.open(source);
    const main = [...(await parts.relations('')).values()].find((relation) => relation.type.endsWith('/officeDocument'))?.target ?? '';
    const needed = page.offset + PAGE_CHARS;
    if (main.startsWith('word/')) return { format: 'Word', text: wordsOf(await parts.part(main) ?? '') };
    if (main.startsWith('xl/')) return workbookText(parts, main, needed, page.sheet);
    if (main.startsWith('ppt/')) return presentationText(parts, main, needed);
    return undefined;
  }
  // The container of Office's formats before 2007, and of any Office file with a password.
  if (u32(start, 0) === 0xe011cfd0) {
    throw new ToolFailure('The file is protected with a password, or in an Office format from before 2007 (.doc, .xls, .ppt): neither is read here. Open it in Office, or save it as .docx, .xlsx or .pptx.');
  }
  if (!TEXT_TYPES.test(file.mimeType ?? '') && !TEXT_NAMES.test(file.name)) return undefined;
  const cut = source.size > MAX_TEXT_BYTES;
  return {
    format: 'text',
    text: decodeText(await source.read(0, Math.min(source.size, MAX_TEXT_BYTES)), cut),
    ...(cut ? { note: `The file is longer than ${formatNumber(MAX_TEXT_BYTES)} bytes: only its start is read.` } : {}),
  };
}

/** Why a file has no text here, and what else there is. */
export function notText(name: string, instead: string): string {
  const pdf = /\.pdf$/i.test(name);
  return `${pdf ? 'A PDF' : 'This kind of file'} is not read as text here: ${instead}.`;
}

/** The part of a document's text from `offset` on that fits a result, after the file's own details. */
export function fitDocument(document: DocumentText, offset: number, details: Record<string, unknown>): Record<string, unknown> {
  if (offset > document.text.length) throw new ToolFailure('content_offset is past the end of the text: the file changed. Start again without it.');
  return fitTextPart(document.text, offset, (part, next) => compact({
    ...details,
    format: document.format,
    sheets: document.sheets?.slice(0, 100),
    note: document.note ?? (document.text ? undefined : 'No text was found in it: it may hold only pictures.'),
    text: part,
    nextContentOffset: next,
  }));
}
