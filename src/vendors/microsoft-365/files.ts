import { base64UrlEncode, formatNumber, readCapped, ToolFailure, utf8Bytes, type ToolDefinition, type ToolHelpers } from '../../core/index.js';
import { fitDocument, holdsNoText, MAX_DOCUMENT_BYTES, memorySource, notText, readDocument, SHEET, type ByteSource } from './documents.js';
import { compact, cursorNumber, cursorText, graph, graphPath, listPage, nextQuery, odataText, queryText, requirePart, searchHits, text } from './graph.js';
import { hasWords, htmlToText } from './text.js';

// Files in OneDrive and SharePoint: finding them, reading them as text,
// handing them to the host, and saving new ones.

type Schema = ToolDefinition['inputSchema'];

/** Drive and item ids. Nothing in them can change a path. */
const PART = '[A-Za-z0-9!_-]{1,200}';
const ITEM = `^(${PART}/${PART}|https://\\S{5,2000})$`;
const ROW = 'id,name,size,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference,file,folder,package,remoteItem';
/** What a search across SharePoint tells of each hit. By itself it calls a folder a file of 0 bytes: isContainer says which it is. */
const FOUND = ['id', 'name', 'size', 'webUrl', 'lastModifiedDateTime', 'lastModifiedBy', 'parentReference', 'file', 'isContainer'];
/** A term of that search, such as filetype:xlsx or LastModifiedTime>2026-12-01. The search of one drive knows none, and finds nothing with it. */
const TERM = /(?:^|[\s(+-])(?:filetype|fileextension|filename|title|author|createdby|created|modifiedby|lastmodifiedtime|size|path|isdocument)(?::|=|[<>]=?)\S/i;
/**
 * The address a file's bytes come from: Microsoft signs it for this one file and a short time, and it takes no sign-in. Graph gives it with an
 * item's whole answer only: named in $select it is left out without a word.
 */
const DOWNLOAD_URL = '@microsoft.graph.downloadUrl';
/** The most files Microsoft's searches give in one answer. */
const MAX_FOUND = 500;
/**
 * How much of the person's own OneDrive a search looks through for names: all of a drive of two thousand items (Microsoft lists a thousand at a
 * time, in about 2 seconds), of a larger one also what changed in the last days. No further list is asked for after NAME_MS.
 */
const NAMES_A_PAGE = 1000;
const NAME_PAGES = 2;
const NEW_DAYS = 30;
const NAME_MS = 12_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Files up to this size are read whole; larger ones in blocks, and only where their words are. */
const WHOLE_BYTES = 4_000_000;
const BLOCK_BYTES = 1024 * 1024;
const MAX_BLOCKS = 24;
const NO_ITEM = { 404: 'OneDrive and SharePoint have no such file or folder, or the connected account may not open it' };

const FILE_ID: Schema = {
  type: 'string',
  pattern: ITEM,
  description: 'The file: its id from list_files, or its https link (a SharePoint or OneDrive address, or a sharing link).',
};
const FOLDER_ID: Schema = {
  type: 'string',
  pattern: ITEM,
  description: 'The folder: its id from list_files, or its https link.',
};

/** 'own': the person's OneDrive alone. 'all': every file they can open. */
type Reach = 'own' | 'all';

/** The types of files made from text, by extension. */
const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', html: 'text/html', htm: 'text/html',
  xml: 'application/xml', ics: 'text/calendar', vcf: 'text/vcard', yaml: 'application/yaml', yml: 'application/yaml',
};

/** The id of an item as this connector gives it: its drive and the item, or its address when Microsoft left one of them out. */
function idOf(item: any): string | undefined {
  const drive = item?.parentReference?.driveId;
  return typeof drive === 'string' && typeof item?.id === 'string' ? `${drive}/${item.id}` : typeof item?.webUrl === 'string' ? item.webUrl : undefined;
}

/** folder, file or notebook; undefined where Microsoft does not say. */
function kindOf(item: any): string | undefined {
  // A OneNote notebook is a folder with a package of its own kind.
  if (item?.package) return 'notebook';
  return item?.folder ? 'folder' : item?.file ? 'file' : undefined;
}

/** "Reports/2026" of an item in "/drives/b!x/root:/Reports/2026", or undefined at the top. */
function folderPath(item: any): string | undefined {
  const path = item?.parentReference?.path;
  const at = typeof path === 'string' ? path.indexOf('root:/') : -1;
  if (at === -1) return undefined;
  try {
    return text(decodeURIComponent(path.slice(at + 6)), 400);
  } catch {
    return text(path.slice(at + 6), 400);
  }
}

function trimItem(item: any): Record<string, unknown> {
  // A shortcut to a shared folder, or a file shared with the person, stands for an item in another drive.
  const target = item?.remoteItem ? { ...item, ...item.remoteItem, name: item.name ?? item.remoteItem.name } : item;
  return compact({
    id: idOf(target),
    name: text(target?.name, 300),
    kind: kindOf(target),
    mimeType: target?.file?.mimeType,
    size: target?.size,
    childCount: target?.folder?.childCount,
    folder: folderPath(target),
    modifiedTime: target?.lastModifiedDateTime,
    modifiedBy: text(target?.lastModifiedBy?.user?.displayName, 100),
    webUrl: target?.webUrl,
  });
}

/** A hit of a search as the item it is. */
function foundItem(item: any): any {
  return item?.listItem?.fields?.isContainer === true ? { ...item, folder: {}, file: undefined, size: undefined } : item;
}

/** What is searched for, and which of the files found the page shows. */
interface FileSearch {
  words: string;
  from: number;
  max: number;
}

/**
 * A page cut out of all that a search found. Microsoft's own pages of its searches repeat files and leave others out, or never end, so each page
 * asks for everything again.
 */
function pageOf(h: ToolHelpers, { words, from, max }: FileSearch, found: any[], row: (item: any) => Record<string, unknown>, extra: { total: number | undefined; notes: Array<string | false | undefined> }): Record<string, unknown> {
  const cursorAt = (index: number): string => h.makeCursor({ w: words, n: max, f: index });
  return h.page({
    key: 'files',
    items: found.slice(from, from + max).map(row),
    extra: compact({ total: extra.total, note: extra.notes.filter(Boolean).join(' ') }),
    resumeAt: (index) => cursorAt(from + index),
    ...(from + max < found.length ? { nextPage: cursorAt(from + max) } : {}),
  });
}

/** A search across everything the person can open, by relevance. */
async function searchAll(h: ToolHelpers, search: FileSearch): Promise<Record<string, unknown>> {
  // Always of one size: another size gives another order.
  const { hits, total, more } = await searchHits(h, { entityType: 'driveItem', words: search.words, from: 0, size: MAX_FOUND, fields: FOUND });
  // One answer can give a file twice, and counts it twice.
  const found = new Map<string, any>();
  for (const hit of hits) {
    const id = idOf(hit?.resource) ?? hit?.hitId;
    if (!found.has(id)) found.set(id, hit);
  }
  return pageOf(h, search, [...found.values()], (hit) => compact({ ...trimItem(foundItem(hit?.resource)), summary: typeof hit?.summary === 'string' ? text(htmlToText(hit.summary), 300) : undefined }), {
    total: total === undefined ? undefined : total - (hits.length - found.size),
    notes: [
      more && search.from + search.max >= found.size && `A search shows its first ${found.size} files: narrow it with more words, or with a term such as filetype:xlsx.`,
      !found.size && 'The search found nothing. It can miss a file for a while after it was added or changed: without query, or with folder_id, list_files shows what is there now.',
    ],
  });
}

/** Whether the name of an item holds the words of a search: all of them, or all on one side of an OR. "*" alone is every name. */
function nameTest(words: string): (item: any) => boolean {
  if (/^[\s*]+$/.test(words)) return () => true;
  const sides = words.split(/\s+OR\s+/)
    .map((side) => side.replace(/\bAND\b/g, ' ').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim())
    .filter(Boolean);
  return (item) => sides.some((side) => hasWords(side, [item?.name]));
}

/** The files and folders of the person's own OneDrive, and whether that is all of them: not of a large one, or when Microsoft is slow or fails. */
async function ownItems(h: ToolHelpers): Promise<{ items: any[]; all: boolean }> {
  const items = new Map<string, any>();
  const started = Date.now();
  /** Reads some pages of the drive's list; true when nothing comes after them. */
  const read = async (since: string | undefined, pages: number): Promise<boolean> => {
    let query: string | undefined = queryText({ token: since, $top: NAMES_A_PAGE, $select: `${ROW},root,deleted` });
    for (let page = 1; query && page <= pages; page++) {
      if (Date.now() - started > NAME_MS) return false;
      let data: any;
      try {
        ({ data } = await graph(h, { path: `${graphPath('me', 'drive', 'root', 'delta')}?${query}`, errors: NO_ITEM }));
      } catch (error) {
        if (!(error instanceof ToolFailure)) throw error;
        return false;
      }
      for (const item of Array.isArray(data?.value) ? data.value : []) {
        // An item can come twice: its last state counts.
        if (item?.deleted) items.delete(item.id);
        else if (typeof item?.id === 'string' && !item.root) items.set(item.id, item);
      }
      query = nextQuery(data);
    }
    return !query;
  };
  const all = await read(undefined, NAME_PAGES);
  if (!all) await read(new Date(started - NEW_DAYS * 86_400_000).toISOString(), 1);
  return { items: [...items.values()], all };
}

/** What Microsoft's search of the person's own OneDrive finds in one answer, whether there is more, and its failure when it does not answer. */
async function ownHits(h: ToolHelpers, words: string): Promise<{ hits: any[]; more?: boolean; failure?: ToolFailure }> {
  // The words travel in the query string: in the path Microsoft refuses many characters, such as * and ?.
  const query = queryText({ '@q': `'${odataText(words)}'`, $top: MAX_FOUND, $select: ROW });
  try {
    const { data } = await graph(h, { path: `${graphPath('me', 'drive', 'root')}/search(q=@q)?${query}`, errors: NO_ITEM });
    return { hits: Array.isArray(data?.value) ? data.value : [], more: nextQuery(data) !== undefined };
  } catch (error) {
    if (!(error instanceof ToolFailure)) throw error;
    return { hits: [], failure: error };
  }
}

/**
 * A search in the person's own OneDrive: first what has the words in its name, the last changed first, then what else Microsoft's search of one
 * drive finds, by the words inside. That search alone is not enough, and Microsoft no longer works on it: for hours it did not find what lay in
 * a new company's drives before search was switched on there, and it finds a new file minutes later. The drive's own list has every name at once.
 */
async function searchOwn(h: ToolHelpers, search: FileSearch): Promise<Record<string, unknown>> {
  if (TERM.test(search.words)) {
    throw new ToolFailure(
      'This connection covers the person\'s own OneDrive alone, and a search there takes plain words: leave out terms such as filetype: or '
      + 'LastModifiedTime>. A file\'s ending works as a word (budget xlsx), and every result has its last change.',
    );
  }
  const [{ items, all }, { hits, more, failure }] = await Promise.all([ownItems(h), ownHits(h, search.words)]);
  const named = items.filter(nameTest(search.words))
    .sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)) || String(a.id).localeCompare(String(b.id)));
  if (failure && !named.length) throw failure;
  const found = new Map<string, any>();
  for (const item of [...named, ...hits]) if (!found.has(item?.id)) found.set(item?.id, item);
  // Whether Microsoft finds files that are missing here: not when the whole drive is, as with "*".
  const cut = more && !(all && found.size >= items.length);
  const first = search.from === 0;
  return pageOf(h, search, [...found.values()], trimItem, {
    total: cut ? undefined : found.size,
    notes: [
      first && failure && 'Microsoft\'s search did not answer: these have the words in their names, and files with the words only inside them are missing.',
      first && !all && `Only the names of ${formatNumber(items.length)} files and folders in this OneDrive were looked through. Of the others, this shows what Microsoft's search finds, and it can miss some: a folder shows all that is in it.`,
      !found.size && all && 'No file or folder in this OneDrive has these words in its name, and Microsoft\'s search found them inside none. It can miss what is inside a file for a while after the file was added or changed.',
      cut && search.from + search.max >= found.size && `Microsoft's search gives its first ${MAX_FOUND} files: narrow it with more words.`,
    ],
  });
}

/**
 * The path of an item. With the person's own OneDrive alone, an id is looked
 * up in that drive whatever drive it names, so nothing else is reached.
 */
function itemPath(reach: Reach, id: string, ...rest: string[]): string {
  if (id.startsWith('https://')) return graphPath('shares', `u!${base64UrlEncode(utf8Bytes(id))}`, 'driveItem', ...rest);
  const [drive, item] = id.split('/') as [string, string];
  return reach === 'own' ? graphPath('me', 'drive', 'items', item, ...rest) : graphPath('drives', drive, 'items', item, ...rest);
}

/** An item's details, after checking that the connection may reach it: the fields of `select`, or all of them. */
async function itemOf(h: ToolHelpers, reach: Reach, id: string, select?: string): Promise<any> {
  const link = id.startsWith('https://');
  const { data: item } = await graph(h, {
    path: select ? `${itemPath(reach, id)}?${queryText({ $select: select })}` : itemPath(reach, id),
    // A sharing link the person has not opened yet still opens, for this request alone.
    ...(link ? { headers: { prefer: 'redeemSharingLinkIfNecessary' } } : {}),
    errors: NO_ITEM,
  });
  if (reach === 'own' && link) {
    // A link may lead to any drive the person can open: only their own is part of this connection.
    const { data: drive } = await graph(h, { path: `${graphPath('me', 'drive')}?${queryText({ $select: 'id' })}` });
    if (typeof drive?.id !== 'string' || item?.parentReference?.driveId !== drive.id) {
      throw new ToolFailure('That link leads outside the person\'s own OneDrive, and this Microsoft 365 connection covers only that: connect it again with OneDrive and SharePoint.');
    }
  }
  return item;
}

/** A file's details with the address its bytes come from; a ToolFailure for a folder or a notebook. */
async function fileOf(h: ToolHelpers, reach: Reach, id: string): Promise<{ details: Record<string, unknown>; name: string; mimeType?: string; size: number; url: string }> {
  const item = await itemOf(h, reach, id);
  const details = trimItem(item);
  if (details['kind'] === 'folder') throw new ToolFailure('That is a folder: list what is in it with list_files.');
  if (details['kind'] !== 'file') throw new ToolFailure('That is no file that can be read here, but a notebook or something else: open it with its webUrl.');
  const url = item?.[DOWNLOAD_URL];
  if (typeof url !== 'string' || !url.startsWith('https://')) {
    throw new ToolFailure('Microsoft 365 gave no address to download this file from: its owner may have turned downloads off. Open it with its webUrl.');
  }
  const name = typeof item?.name === 'string' && item.name ? item.name : 'file';
  return { details, name, size: Number(item?.size) || 0, url, ...(typeof item?.file?.mimeType === 'string' ? { mimeType: item.file.mimeType } : {}) };
}

/** A large file, read in blocks from its download address: a presentation's words are a small part of its bytes. */
function remoteSource(h: ToolHelpers, url: string, size: number): ByteSource {
  const blocks = new Map<number, Promise<Uint8Array>>();
  const load = async (index: number): Promise<Uint8Array> => {
    const start = index * BLOCK_BYTES;
    const end = Math.min(size, start + BLOCK_BYTES);
    const failed = (why: string): ToolFailure => new ToolFailure(`Part of the file could not be downloaded (${why}). Try again, or open it with its webUrl.`);
    let response: Response;
    try {
      response = await h.ctx.fetch(url, {
        method: 'GET',
        headers: { accept: '*/*', 'user-agent': 'agent-connectors', range: `bytes=${start}-${end - 1}` },
        ...(h.ctx.signal ? { signal: h.ctx.signal } : {}),
      });
    } catch {
      throw failed('no answer');
    }
    if (response.status !== 206) {
      await response.body?.cancel().catch(() => {});
      throw failed(response.ok ? 'only whole downloads are allowed' : `HTTP ${response.status}`);
    }
    let bytes: Uint8Array;
    try {
      bytes = await readCapped(response, BLOCK_BYTES);
    } catch {
      throw failed('the answer broke off');
    }
    if (bytes.length !== end - start) throw failed('the file changed');
    return bytes;
  };
  return {
    size,
    async read(start, end) {
      const out = new Uint8Array(Math.max(0, end - start));
      for (let index = Math.floor(start / BLOCK_BYTES); index * BLOCK_BYTES < end; index++) {
        if (!blocks.has(index)) {
          if (blocks.size >= MAX_BLOCKS) throw new ToolFailure('The words of this file are spread over too much of it to be read here: open it with its webUrl.');
          blocks.set(index, load(index));
        }
        const block = await (blocks.get(index) as Promise<Uint8Array>);
        const at = index * BLOCK_BYTES;
        const piece = block.subarray(Math.max(0, start - at), Math.min(block.length, end - at));
        out.set(piece, Math.max(0, at - start));
      }
      return out;
    },
  };
}

/** The bytes to upload: a public https file, or the text given in the call. */
async function sourceOf(h: ToolHelpers, args: { name: string; url?: string; content?: string; mime_type?: string }): Promise<{ bytes: Uint8Array; mimeType: string }> {
  if ((args.url === undefined) === (args.content === undefined)) throw new ToolFailure('Give url (a public https file) or content (text), one of the two. Nothing was changed.');
  const byName = TEXT_TYPES[/\.([A-Za-z0-9]+)$/.exec(args.name)?.[1]?.toLowerCase() ?? ''];
  if (args.content !== undefined) return { bytes: utf8Bytes(args.content), mimeType: args.mime_type ?? byName ?? 'text/plain' };
  const { bytes, contentType } = await h.media(args.url as string, { what: 'file', maxBytes: MAX_UPLOAD_BYTES });
  return { bytes, mimeType: args.mime_type ?? contentType ?? byName ?? 'application/octet-stream' };
}

export const fileTools: ToolDefinition[] = [
  {
    name: 'list_files',
    kind: 'read',
    title: 'Find OneDrive and SharePoint files',
    description:
      'Finds files and folders. With query: by name and content, across everything the person can open in OneDrive and SharePoint (a connection to '
      + 'their own OneDrive alone searches only there). With folder_id: what is in that folder. With neither: the top of their own OneDrive. '
      + 'Returns id, name, size, last change and webUrl of each. Pass nextCursor back as cursor for more.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          pattern: '\\S',
          description:
            'Words to find, e.g. budget 2026. Across SharePoint also terms such as filetype:xlsx, author:"Alex Wilber" or LastModifiedTime>2026-12-01, '
            + 'e.g. budget filetype:xlsx. A connection to their own OneDrive alone takes plain words, e.g. budget xlsx, and shows what has them in its name first.',
        },
        folder_id: { ...FOLDER_ID, description: `List this folder instead. ${FOLDER_ID.description}` },
        max_results: { type: 'integer', minimum: 1, maximum: 100, default: 25, description: 'Items per page, 1 to 100 (default 25).' },
        cursor: { type: 'string', description: 'nextCursor from the previous result.' },
      },
      additionalProperties: false,
    },
    async run(args: { query?: string; folder_id?: string; max_results: number; cursor?: string }, h) {
      const reach = requirePart(h, 'files') as Reach;
      if (args.query !== undefined && args.folder_id !== undefined) throw new ToolFailure('Give query or folder_id, not both: a search covers every folder.');
      const state = h.cursor(args.cursor);
      const words = state ? cursorText(state, 'w', '^[^]{1,1000}$') : args.query;
      const max = cursorNumber(state, 'n', args.max_results, 1, 100);
      if (words !== undefined) {
        const search = { words, from: cursorNumber(state, 'f', 0, 0, 100_000), max };
        return reach === 'all' ? searchAll(h, search) : searchOwn(h, search);
      }
      let folder = state ? cursorText(state, 'f', ITEM) : args.folder_id;
      if (folder?.startsWith('https://')) {
        const item = await itemOf(h, reach, folder, ROW);
        const details = trimItem(item);
        if (details['kind'] !== 'folder') throw new ToolFailure('That link leads to a file, not to a folder: read it with read_file.');
        folder = String(details['id']);
      }
      return listPage(h, {
        path: folder ? itemPath(reach, folder, 'children') : graphPath('me', 'drive', 'root', 'children'),
        query: queryText({ $top: max, $select: ROW }),
        state,
        keep: { n: max, ...(folder ? { f: folder } : {}) },
        errors: NO_ITEM,
        key: 'files',
        max,
        row: trimItem,
      });
    },
  },
  {
    name: 'read_file',
    kind: 'read',
    title: 'Read a OneDrive or SharePoint file as text',
    description:
      'Returns the text of a Word, Excel or PowerPoint file or of a text file (TXT, CSV, JSON, HTML and similar), found by its id or its link. An '
      + 'Excel file comes sheet by sheet, with the values its cells show; sheet picks one. A PDF or a picture is not read as text: '
      + 'download_file hands it to the host. A long text comes in parts: when nextContentOffset is set, call again with content_offset set to it.',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: FILE_ID,
        sheet: SHEET,
        content_offset: { type: 'integer', minimum: 0, default: 0, description: 'Where to start reading the text: 0, or nextContentOffset from the previous result.' },
      },
      required: ['file_id'],
      additionalProperties: false,
    },
    async run(args: { file_id: string; sheet?: string; content_offset: number }, h) {
      const reach = requirePart(h, 'files') as Reach;
      const { details, name, mimeType, size, url } = await fileOf(h, reach, args.file_id);
      const file = { name, ...(mimeType ? { mimeType } : {}) };
      const noText = { ...details, note: notText(name, 'download_file hands it to the host as a file, where the host takes files, or open it with webUrl') };
      if (holdsNoText(file)) return noText;
      if (size > MAX_DOCUMENT_BYTES) throw new ToolFailure(`The file has ${formatNumber(size)} bytes, more than the ${formatNumber(MAX_DOCUMENT_BYTES)} bytes read here: open it with its webUrl.`);
      const source = size > WHOLE_BYTES ? remoteSource(h, url, size) : memorySource((await h.media(url, { what: 'file', maxBytes: WHOLE_BYTES })).bytes);
      const document = await readDocument(source, file, { offset: args.content_offset, ...(args.sheet !== undefined ? { sheet: args.sheet } : {}) });
      return document ? fitDocument(document, args.content_offset, details) : noText;
    },
  },
  {
    name: 'download_file',
    kind: 'read',
    title: 'Download a OneDrive or SharePoint file',
    description:
      'Hands a file (a PDF, a picture, an Office file or any other) to the host as a file, with its details, for the host to save or pass on. Its '
      + 'size is checked against the most the host takes before anything is downloaded. A host that takes no files gets a refusal; read_file '
      + 'then reads the text of an Office or text file.',
    inputSchema: { type: 'object', properties: { file_id: FILE_ID }, required: ['file_id'], additionalProperties: false },
    async run(args: { file_id: string }, h) {
      const reach = requirePart(h, 'files') as Reach;
      const limit = h.fileLimit();
      if (limit === null) throw new ToolFailure('This host takes no files, so download_file cannot hand one back: read its text with read_file, or open it with the webUrl from list_files.');
      const { details, name, mimeType, size, url } = await fileOf(h, reach, args.file_id);
      if (size > limit) throw new ToolFailure(`The file has ${formatNumber(size)} bytes, more than the ${formatNumber(limit)} bytes this host takes, so it was not downloaded: open it with its webUrl.`);
      const { bytes } = await h.media(url, { what: 'file', maxBytes: limit });
      return { ...details, file: h.file({ name, mimeType: mimeType ?? 'application/octet-stream', bytes }) };
    },
  },
  {
    name: 'upload_file',
    kind: 'create',
    check: 'list_files',
    title: 'Upload a file to OneDrive or SharePoint',
    description:
      'Saves a new file in a folder (without folder_id, at the top of the person\'s own OneDrive): from a public https URL, up to 50 MB, or from text '
      + 'given here, such as CSV, Markdown, HTML or plain text. A file on a computer or in a workspace must first be reachable at a public https '
      + 'URL. It never replaces a file that is there: if_exists decides what happens then. Returns the new file with its id and webUrl.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 250,
          pattern: '^(?![.\\s]+$)[^"*:<>?/\\\\|\\r\\n]+$',
          description: 'The file name with its extension, e.g. sales-2026.csv (without " * : < > ? / \\ |).',
        },
        folder_id: FOLDER_ID,
        url: { type: 'string', format: 'uri', pattern: '^https://', maxLength: 2000, description: 'A public https URL of the file.' },
        content: { type: 'string', maxLength: 1_000_000, description: 'The file\'s text, instead of url.' },
        mime_type: { type: 'string', maxLength: 200, pattern: '^[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+$', description: 'The file type, e.g. text/csv. Default: from the file.' },
        if_exists: { type: 'string', enum: ['fail', 'rename'], default: 'fail', description: 'When the folder has a file of that name: fail (default) saves nothing, rename saves it as "name 1".' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run(args: { name: string; folder_id?: string; url?: string; content?: string; mime_type?: string; if_exists: 'fail' | 'rename' }, h) {
      const reach = requirePart(h, 'files') as Reach;
      let folder = args.folder_id;
      if (folder?.startsWith('https://')) {
        const details = trimItem(await itemOf(h, reach, folder, ROW));
        if (details['kind'] !== 'folder') throw new ToolFailure('That link leads to a file, not to a folder. Nothing was changed.');
        folder = String(details['id']);
      }
      const { bytes, mimeType } = await sourceOf(h, args);
      const { data } = await graph(h, {
        method: 'PUT',
        path: `${folder ? itemPath(reach, folder) : graphPath('me', 'drive', 'root')}:/${encodeURIComponent(args.name)}:/content?@microsoft.graph.conflictBehavior=${args.if_exists}`,
        body: bytes,
        contentType: mimeType,
        write: true,
        errors: { ...NO_ITEM, 409: 'The folder has a file of that name already: give another name, or if_exists rename' },
      });
      return trimItem(data);
    },
  },
];
