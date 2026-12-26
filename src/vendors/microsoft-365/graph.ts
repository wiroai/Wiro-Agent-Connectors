import {
  jsonSize,
  OUTPUT_LIMIT_BYTES,
  ToolFailure,
  truncate,
  type ApiRequest,
  type ApiResponse,
  type ToolHelpers,
} from '../../core/index.js';

// What every part of the connector shares: requests to Microsoft Graph, the
// parts a connection covers, ids in paths, cursors that carry Graph's own next
// page, and results cut to the output limit.

export const LABEL = 'Microsoft 365';
export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
const BASE = '/v1.0';

/** The parts a connection may cover, with the value of its credential for each, from the least to the most. */
export const PARTS = {
  mail: ['on'],
  calendar: ['on'],
  /** own: the person's OneDrive. all: every file they can open, SharePoint and shared ones included. */
  files: ['own', 'all'],
  /** chats: one-to-one, group and meeting chats. all: those and the channels of their teams. */
  teams: ['chats', 'all'],
} as const;
export type Part = keyof typeof PARTS;

const PART_NAMES: Record<Part, string> = { mail: 'mail', calendar: 'the calendar', files: 'files', teams: 'Teams' };

/**
 * What the connection covers, by part ('' for a part left out). The sign-in
 * asks permission only for the parts chosen, so a tool of another part stops
 * before anything is sent, even when an earlier sign-in gave the token more.
 * With no part named (a token given by hand) every part is on, and Microsoft
 * Graph refuses what the token does not cover.
 */
export function partsOf(credentials: Readonly<Record<string, string>>): Record<Part, string> {
  const names = Object.keys(PARTS) as Part[];
  const chosen = names.some((part) => credentials[part]);
  return Object.fromEntries(names.map((part) => {
    const values: readonly string[] = PARTS[part];
    const value = credentials[part] ?? '';
    return [part, chosen ? (values.includes(value) ? value : '') : values[values.length - 1]];
  })) as Record<Part, string>;
}

/** The value a part has on this connection; a ToolFailure when the connection leaves it out. */
export function requirePart(h: ToolHelpers, part: Part): string {
  const value = partsOf(h.credentials)[part];
  if (!value) {
    throw new ToolFailure(`This ${LABEL} connection does not cover ${PART_NAMES[part]}: connect it again with ${PART_NAMES[part]} included. Nothing was sent to ${LABEL}.`);
  }
  return value;
}

export function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ''));
}

/** A text of at most `max` characters, without the space around it, or undefined. */
export function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? truncate(value.trim(), max) : undefined;
}

/** How many pages of a search are looked through for a hit the connection covers. */
const SEARCH_PAGES = 4;
/**
 * How many files a search asks for: the least of these that reaches the end of the page. Only answers of one size have the files in one
 * order, and Microsoft refuses more than the last.
 */
const FILES_ASKED = [100, 500] as const;
const MAX_FOUND_FILES = FILES_ASKED[1];
const NO_ACCESS = 'Microsoft 365 did not allow it: the connected account may have no access to this item, or the sign-in did not include the permission it needs';

/** One request to Microsoft Graph. Never retried. */
export async function graph(h: ToolHelpers, request: ApiRequest): Promise<ApiResponse> {
  return h.api({ ...request, errors: { 403: NO_ACCESS, ...request.errors } });
}

/** Graph's error codes, which its message leaves out: { error: { code, message, innerError: { code } } }. */
export function errorDetails(data: unknown): string | undefined {
  const error = (data as { error?: any } | null)?.error;
  const codes = [error?.code, error?.innerError?.code, error?.innererror?.code]
    .filter((code): code is string => typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{1,80}$/.test(code));
  return codes.length ? `Error code: ${[...new Set(codes)].join(', ')}.` : undefined;
}

/** A path below /v1.0, each segment encoded: an id never adds a segment or a query. */
export function graphPath(...segments: string[]): string {
  return `${BASE}/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
}

/** A query string with OData names kept as they are and values encoded, spaces as %20. */
export function queryText(values: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`)
    .join('&');
}

/** A text inside an OData string literal: O'Neil becomes O''Neil. */
export function odataText(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * A whole number a cursor carries, within min and max; anything else (a
 * cursor is plain base64 JSON anyone can write) gives the fallback.
 */
export function cursorNumber(state: Record<string, unknown> | null, key: string, fallback: number, min: number, max: number): number {
  const value = state?.[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/** A text a cursor carries, when it has the shape it must have. */
export function cursorText(state: Record<string, unknown> | null, key: string, pattern: string): string | undefined {
  const value = state?.[key];
  return typeof value === 'string' && new RegExp(pattern, 'u').test(value) ? value : undefined;
}

export interface ListRequest {
  /** The collection's path, made by the tool: a cursor never changes it. */
  path: string;
  /** The first page's query. */
  query: string;
  /** The state inside the cursor given, or null for the first page. */
  state: Record<string, unknown> | null;
  /** What a later page needs besides Graph's query, such as the folder the path names. */
  keep?: Record<string, string | number>;
  headers?: Record<string, string>;
  errors?: ApiRequest['errors'];
  /** The result field that holds the list. */
  key: string;
  extra?: Record<string, unknown>;
  /** An item's row, or undefined to leave the item out. */
  row(item: any): Record<string, unknown> | undefined;
  /** The most rows a result shows, when Graph's pages can hold more than were asked for. */
  max?: number;
  /** How many of Graph's pages one call reads, at most, while row() leaves so much out that fewer than max are found (default 1). */
  pages?: number;
  /** true when nothing after this item can match: asked of a page's last item, and the list then ends there. */
  last?(item: any): boolean;
}

/**
 * A page of a Graph collection. Its cursor holds the query of Graph's own
 * next link (Graph's paging parameters are its own business) and how many of
 * that page's items came before; the path comes from the tool alone, so a
 * cursor reads nothing but the tool's own collection.
 */
export async function listPage(h: ToolHelpers, list: ListRequest): Promise<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  /** Where each row stands: the query of its page, and its place on it. */
  const places: Array<{ q: string; o: number }> = [];
  let query = typeof list.state?.['q'] === 'string' ? list.state['q'] : list.query;
  let skip = cursorNumber(list.state, 'o', 0, 0, 1000);
  let next: string | undefined;
  for (let page = 1; ; page++) {
    const { data } = await graph(h, {
      path: query ? `${list.path}?${query}` : list.path,
      ...(list.headers ? { headers: list.headers } : {}),
      ...(list.errors ? { errors: list.errors } : {}),
    });
    const values: unknown[] = Array.isArray(data?.value) ? data.value : [];
    for (let place = skip; place < values.length; place++) {
      const row = list.row(values[place]);
      if (!row) continue;
      items.push(row);
      places.push({ q: query, o: place });
    }
    next = values.length > 0 && list.last?.(values[values.length - 1]) === true ? undefined : nextQuery(data);
    if (!next || page >= (list.pages ?? 1) || items.length >= (list.max ?? 1)) break;
    query = next;
    skip = 0;
  }
  const resumeAt = (index: number): string => h.makeCursor({ ...list.keep, ...(places[index] as { q: string; o: number }) });
  const shown = list.max !== undefined && items.length > list.max ? list.max : items.length;
  const nextPage = shown < items.length ? resumeAt(shown) : next ? h.makeCursor({ ...list.keep, q: next, o: 0 }) : undefined;
  return h.page({
    key: list.key,
    items: items.slice(0, shown),
    ...(list.extra ? { extra: list.extra } : {}),
    resumeAt,
    ...(nextPage ? { nextPage } : {}),
  });
}

/**
 * A page of Microsoft Search: files or messages, across everything the person
 * can open, by relevance. `max` hits a page; the cursor keeps the words.
 */
export async function searchPage(h: ToolHelpers, search: {
  entityType: 'driveItem' | 'chatMessage';
  words: string;
  max: number;
  state: Record<string, unknown> | null;
  /** What to ask of each hit, where Microsoft's own choice leaves something out. */
  fields?: string[];
  errors?: ApiRequest['errors'];
  key: string;
  /** Which hits the connection covers, when its token sees more than that: the others are left out. */
  keep?(hit: any): boolean;
  row(hit: any): Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const words = cursorText(search.state, 'w', '^[^]{1,1000}$') ?? search.words;
  const size = cursorNumber(search.state, 'n', search.max, 1, 100);
  let from = cursorNumber(search.state, 'f', 0, 0, 100_000);
  const files = search.entityType === 'driveItem';
  for (let asked = 1; ; asked++) {
    // Messages come page after page. Files do not: with a `from` above 0 Microsoft starts at the first file again, and never says that a
    // page is the last. So files are always asked for from the first one on, and the page is cut out of the answer.
    const { data } = await graph(h, {
      method: 'POST',
      path: graphPath('search', 'query'),
      json: {
        requests: [{
          entityTypes: [search.entityType],
          query: { queryString: words },
          from: files ? 0 : from,
          size: files ? FILES_ASKED.find((asks) => asks >= from + size) ?? MAX_FOUND_FILES : size,
          ...(search.fields ? { fields: search.fields } : {}),
        }],
      },
      // A question sent by POST: it changes nothing.
      safe: true,
      ...(search.errors ? { errors: search.errors } : {}),
    });
    const found = data?.value?.[0]?.hitsContainers?.[0];
    const all: unknown[] = Array.isArray(found?.hits) ? found.hits : [];
    const hits = files ? all.slice(from, from + size) : all;
    const end = from + hits.length;
    const kept = hits.map((hit, index) => ({ hit, at: from + index })).filter(({ hit }) => !search.keep || search.keep(hit));
    const more = found?.moreResultsAvailable === true || (files && all.length > end);
    const next = more && hits.length && !(files && end >= MAX_FOUND_FILES) ? end : undefined;
    if (!kept.length && next !== undefined && asked < SEARCH_PAGES) {
      from = next;
      continue;
    }
    const cursorAt = (at: number): string => h.makeCursor({ w: words, n: size, f: at });
    return h.page({
      key: search.key,
      items: kept.map(({ hit }) => search.row(hit)),
      extra: compact({
        // Of messages, Microsoft may count only those on the page.
        total: files ? found?.total : undefined,
        note: files && more && next === undefined ? `A search shows its first ${MAX_FOUND_FILES} files: narrow it with more words, or with a term such as filetype:xlsx.` : undefined,
      }),
      resumeAt: (index) => cursorAt(kept[index]!.at),
      ...(next !== undefined ? { nextPage: cursorAt(next) } : {}),
    });
  }
}

/** The query string of the next page Graph names, or undefined at the end. */
function nextQuery(data: any): string | undefined {
  const link = data?.['@odata.nextLink'];
  const at = typeof link === 'string' ? link.indexOf('?') : -1;
  return at === -1 ? undefined : (link as string).slice(at + 1).split('#')[0] || undefined;
}

/** The bytes a UTF-16 code unit takes inside a JSON string, or 0 for the high half of a pair (its low half counts 4). */
function jsonBytes(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = value.charCodeAt(index + 1);
    return next >= 0xdc00 && next <= 0xdfff ? 0 : 6;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const previous = value.charCodeAt(index - 1);
    return previous >= 0xd800 && previous <= 0xdbff ? 4 : 6;
  }
  return 3;
}

/**
 * At most `maxBytes` of a text as it stands inside a JSON string (UTF-8, with
 * quotes, backslashes and control characters escaped), starting at `start` (a
 * string index) and never splitting a character: the slice, and where the
 * next one starts when the text goes on.
 */
function sliceJsonText(value: string, start: number, maxBytes: number): { text: string; next?: number } {
  let index = Math.max(0, Math.min(Math.trunc(start), value.length));
  // Never start inside a surrogate pair.
  if (index > 0 && index < value.length && jsonBytes(value, index) === 4) index -= 1;
  const from = index;
  let bytes = 0;
  while (index < value.length) {
    const unit = jsonBytes(value, index);
    const size = unit === 0 ? 4 : unit;
    if (bytes + size > maxBytes) break;
    bytes += size;
    index += unit === 0 ? 2 : 1;
  }
  return { text: value.slice(from, index), ...(index < value.length ? { next: index } : {}) };
}

/**
 * A result carrying one part of a long text, as large as the output limit
 * allows: build(part, next) makes the result, and the part gets the room the
 * rest of it leaves, counted as JSON. `next` is where the following part
 * starts (undefined at the end), so parts read in turn join up to the whole
 * text. The rest must leave room for some text.
 */
export function fitTextPart(
  value: string,
  start: number,
  build: (part: string, next: number | undefined) => Record<string, unknown>,
): Record<string, unknown> {
  // The rest of the result, with the largest offset it can carry.
  let room = OUTPUT_LIMIT_BYTES - jsonSize(build('', value.length)) - 16;
  for (let round = 0; round < 5 && room > 0; round++) {
    const part = sliceJsonText(value, start, room);
    const result = build(part.text, part.next);
    const over = jsonSize(result) - OUTPUT_LIMIT_BYTES;
    if (over <= 0) return result;
    room -= over;
  }
  throw new ToolFailure('The result is too large to return.');
}
