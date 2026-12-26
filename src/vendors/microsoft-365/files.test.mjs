import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { bytesResponse, jsonResponse, textResponse } from '../../../tests/helpers.mjs';
import { docx, forgedCursor, fx, GRAPH, graphError, pptx, relations, setup, TOKEN, zip } from './testing.mjs';

// Files in OneDrive and SharePoint: finding them, reading them as text,
// handing them to the host, and saving new ones.

const DRIVE = 'b!t18F8ybsHUq1z3LTz8xvZqP8zaSWjkFNhsME-Fepo75dTf9vQKfeRblBZjoSQrd7';
const BOOK = `${DRIVE}/01NKDM7HMOJTVYMDOSXFDK2QJDXCDI3WUK`;
const ITEM = `GET /drives/${BOOK.replace('/', '/items/')}`;
const DOWNLOAD = 'GET https://example-my.sharepoint.com/personal/adele/_layouts/15/download.aspx';
const LINK = 'https://example.sharepoint.com/:x:/s/finance/EUs1?e=4%3aabc';
const SHARED = `/shares/u!${Buffer.from(LINK).toString('base64url')}/driveItem`;
const OWN = { files: 'own' };

/** A file in the stand-in: its details, and its bytes at the address they come from. Like Graph, it leaves that address out of an answer to $select. */
function stored(name, bytes, { mimeType = 'application/octet-stream', size = bytes.length, answer } = {}) {
  const item = { ...fx('drive-item.json'), name, size, file: { mimeType } };
  return {
    [ITEM]: (request) => (request.query.$select ? { ...item, '@microsoft.graph.downloadUrl': undefined } : item),
    [DOWNLOAD]: answer ?? (() => bytesResponse(200, bytes, { 'content-type': 'application/octet-stream' })),
  };
}

const read = (routes, args = {}, options) => setup(routes, options).ok('read_file', { file_id: BOOK, ...args });

/** What a search across SharePoint asks of every hit. */
const FOUND = ['id', 'name', 'size', 'webUrl', 'lastModifiedDateTime', 'lastModifiedBy', 'parentReference', 'file', 'isContainer'];

/**
 * Microsoft Search over `total` files, as the real one answered in December 2026. With a `from` above 0 it starts at the first file again,
 * holds the last one back and says that there is more, however far one asks. Asked for fewer files than there are, it does not give the
 * first of its whole list: here the last file moves up. The first `twice` files come a second time, and count twice.
 */
function searchOver(files, twice = 0) {
  const total = files + twice;
  const hits = Array.from({ length: total }, (_, index) => {
    const file = index < files ? index + 1 : index - files + 1;
    return { hitId: `f${file}`, rank: index + 1, summary: '', resource: { id: `f${file}`, name: `File ${file}.txt`, parentReference: { driveId: 'b!d' } } };
  });
  return ({ json }) => {
    const { from, size } = json.requests[0];
    if (size > 500) return graphError(400, 'BadRequest', 'Max page size should be <= 501.');
    const all = size >= total;
    const shown = all ? hits : from ? hits.slice(0, Math.min(from + size, total - 1)) : [...hits.slice(0, size - 1), hits[total - 1]];
    return { value: [{ hitsContainers: [{ total, moreResultsAvailable: !all, hits: shown }] }] };
  };
}

/** Everything in one's own OneDrive, and Microsoft's search of it. */
const LIST = 'GET /me/drive/root/delta';
const SEARCH = 'GET /me/drive/root/search(q=@q)';

/** An item of one's own OneDrive, last changed on a day of December 2026. */
const mine = (id, name, day, more = {}) => ({
  id, name, lastModifiedDateTime: `2026-12-${String(day).padStart(2, '0')}T08:00:00Z`, parentReference: { driveId: 'b!me' }, file: { mimeType: 'text/plain' }, ...more,
});

/** Both of them over `there`: Microsoft's search finds only what `finds` says, and gives at most 500 files in one answer. */
function ownDrive(there, finds) {
  return {
    [LIST]: { value: [{ id: 'top', name: 'root', root: {}, folder: {} }, ...there], '@odata.deltaLink': `${GRAPH}/v1.0/me/drive/root/delta?token=end` },
    [SEARCH]: ({ query }) => {
      const size = Math.min(Number(query.$top), 500);
      return { value: finds.slice(0, size), ...(size < finds.length ? { '@odata.nextLink': `${GRAPH}/v1.0/x?$skiptoken=${size}` } : {}) };
    },
  };
}

/** The names of every page of a search, and the last page. */
async function pagesOf({ ok }, args) {
  const names = [];
  let page = await ok('list_files', args);
  for (let pages = 1; ; pages++) {
    assert.ok(pages < 40, 'no end');
    names.push(...page.files.map((file) => file.name));
    if (!page.nextCursor) return { names, page };
    page = await ok('list_files', { cursor: page.nextCursor });
  }
}

// --- Finding -----------------------------------------------------------------------

test('list_files shows the top of the person\'s OneDrive, and pages on', async () => {
  const { fetch, ok } = setup({ 'GET /me/drive/root/children': (request) => (request.query.$skiptoken ? { value: [] } : fx('drive-children.json')) });
  const list = await ok('list_files');
  assert.equal(fetch.calls[0].query.$top, '25');
  assert.deepEqual(list.files, [
    {
      id: `${DRIVE}/01NKDM7HJ32RHMKQ7XVBGLUUAHBKTYPES1`, name: 'Finance & Sales', kind: 'folder', size: 481033, childCount: 12, modifiedTime: '2026-12-20T07:00:00Z', modifiedBy: 'Adele Vance',
      webUrl: 'https://example-my.sharepoint.com/personal/adele/Documents/Finance%20%26%20Sales',
    },
    {
      id: BOOK, name: 'Budget 2027.xlsx', kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 20314, modifiedTime: '2026-12-22T10:15:00Z', modifiedBy: 'Alex Wilber',
      webUrl: 'https://example-my.sharepoint.com/personal/adele/Documents/Budget%202027.xlsx',
    },
    { id: `${DRIVE}/01NKDM7HJ32RHMKQ7XVBGLUUAHBKNOTEB1`, name: 'Team notes', kind: 'notebook', size: 9120, childCount: 2, modifiedTime: '2026-12-19T07:00:00Z', webUrl: 'https://example-my.sharepoint.com/personal/adele/Documents/Team%20notes' },
    // A shortcut leads to the folder it stands for, in another drive.
    { id: 'b!brandsite/01AZJL5PN6Y2GOVW7725BZO354PWSELRRZ', name: 'Brand assets', kind: 'folder', size: 0, childCount: 40, modifiedTime: '2026-11-02T07:00:00Z', webUrl: 'https://example.sharepoint.com/sites/brand/Shared%20Documents/Assets' },
  ]);
  await ok('list_files', { cursor: list.nextCursor });
  assert.equal(fetch.calls[1].query.$skiptoken, 'UGFnZWQ9VFJVRSZwX0ZpbGVMZWFmUmVm');
});

test('list_files opens a folder by its id or its link', async () => {
  const folder = fx('drive-children.json').value[0];
  const children = `GET /drives/${DRIVE}/items/${folder.id}/children`;
  const { fetch, sent, ok } = setup({ [children]: { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/x?$skiptoken=2' }, [`GET ${SHARED}`]: folder });
  const page = await ok('list_files', { folder_id: `${DRIVE}/${folder.id}`, max_results: 5 });
  await ok('list_files', { cursor: page.nextCursor });
  await ok('list_files', { folder_id: LINK });
  assert.deepEqual(sent(), [children, children, `GET ${SHARED}`, children]);
  assert.deepEqual([fetch.calls[0].query.$top, fetch.calls[1].query], ['5', { $skiptoken: '2' }]);
  assert.equal(fetch.calls[2].headers.prefer, 'redeemSharingLinkIfNecessary');

  const file = setup({ [`GET ${SHARED}`]: fx('drive-item.json') });
  assert.match((await file.fails('list_files', { folder_id: LINK })).error, /^That link leads to a file, not to a folder/);
  assert.match((await file.fails('list_files', { folder_id: LINK, query: 'x' })).error, /^Give query or folder_id, not both/);
});

test('a search covers everything the person can open', async () => {
  const { fetch, ok } = setup({ 'POST /search/query': fx('file-search.json') });
  const found = await ok('list_files', { query: 'budget filetype:xlsx', max_results: 1 });
  assert.deepEqual(fetch.calls[0].json, { requests: [{ entityTypes: ['driveItem'], query: { queryString: 'budget filetype:xlsx' }, from: 0, size: 500, fields: FOUND }] });
  assert.deepEqual([found.total, found.nextCursor, found.note], [1, undefined, undefined]);
  assert.deepEqual(found.files, [{
    id: BOOK, name: 'Budget 2027.xlsx', kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 20314, modifiedTime: '2026-12-22T10:15:00Z', modifiedBy: 'Alex Wilber', webUrl: 'https://example.sharepoint.com/sites/finance/Shared%20Documents/Budget%202027.xlsx', summary: 'The budget for 2027 & the plan',
  }]);
});

test('the pages of a search give every file once, and end', async () => {
  for (const [files, max, twice] of [[7, 3], [6, 3], [5, 1], [3, 25], [100, 50], [250, 100], [430, 25], [2, 1, 1], [90, 40, 60], [490, 100, 10]]) {
    const one = setup({ 'POST /search/query': searchOver(files, twice) });
    const { names, page } = await pagesOf(one, { query: 'file', max_results: max });
    const label = `${files} files, ${twice ?? 0} of them twice, ${max} a page`;
    assert.deepEqual(names, Array.from({ length: files }, (_, index) => `File ${index + 1}.txt`), label);
    assert.deepEqual([page.total, page.note], [files, undefined], label);
    // Always the whole answer, and of one size: another size gives another order.
    const asked = { entityTypes: ['driveItem'], query: { queryString: 'file' }, from: 0, size: 500, fields: FOUND };
    for (const call of one.fetch.calls) assert.deepEqual(call.json.requests, [asked], label);
  }
});

test('a search ends at 500 files and says so', async () => {
  const one = setup({ 'POST /search/query': searchOver(1200) });
  const first = await one.ok('list_files', { query: 'file', max_results: 100 });
  assert.deepEqual([first.files.length, first.total, first.note], [100, 1200, undefined]);
  const { names, page } = await pagesOf(one, { cursor: first.nextCursor });
  assert.deepEqual([names.length, page.total], [400, 1200]);
  assert.match(page.note, /^A search shows its first 500 files: narrow it/);
  // A cursor past that end.
  const past = await one.ok('list_files', { cursor: forgedCursor('list_files', { w: 'file', n: 100, f: 900 }) });
  assert.deepEqual([past.files, past.nextCursor], [[], undefined]);
});

test('a folder that a search finds is shown as a folder', async () => {
  // Microsoft calls it a file of 0 bytes and an unknown type.
  const hit = (isContainer) => ({ value: [{ hitsContainers: [{ total: 1, moreResultsAvailable: false, hits: [{ rank: 1, resource: {
    id: 'i1', name: 'Offers', size: 0, file: { mimeType: 'application/octet-stream' }, parentReference: { driveId: 'b!d' }, listItem: { fields: { size: 0, isContainer } },
  } }] }] }] });
  assert.deepEqual((await setup({ 'POST /search/query': hit(true) }).ok('list_files', { query: 'offers' })).files, [{ id: 'b!d/i1', name: 'Offers', kind: 'folder' }]);
  assert.deepEqual((await setup({ 'POST /search/query': hit(false) }).ok('list_files', { query: 'offers' })).files, [{ id: 'b!d/i1', name: 'Offers', kind: 'file', mimeType: 'application/octet-stream', size: 0 }]);
});

test('a connection to one\'s own OneDrive searches and opens nothing else', async () => {
  const { fetch, sent, ok } = setup({ ...ownDrive([], []), 'GET /me/drive/items/i1/children': { value: [] } }, { parts: OWN });
  await ok('list_files', { query: 'O\'Neil offers/2027' });
  assert.deepEqual(sent(), [LIST, SEARCH]);
  assert.equal(fetch.calls[1].query['@q'], '\'O\'\'Neil offers/2027\'');
  // Whatever drive an id names, it is looked up in the person's own.
  await ok('list_files', { folder_id: 'b!someone-else/i1' });
  assert.equal(sent()[2], 'GET /me/drive/items/i1/children');

  // A link leads anywhere: the drive behind it must be their own.
  const other = setup({ [`GET ${SHARED}`]: fx('drive-item.json'), 'GET /me/drive': { id: 'b!mine' } }, { parts: OWN });
  for (const [tool, args] of [['read_file', { file_id: LINK }], ['list_files', { folder_id: LINK }], ['upload_file', { folder_id: LINK, name: 'a.txt', content: 'x' }]]) {
    assert.match((await other.fails(tool, args)).error, /^That link leads outside the person's own OneDrive/, tool);
  }
  assert.ok(other.sent().every((request) => request === `GET ${SHARED}` || request === 'GET /me/drive'), 'nothing was downloaded or saved');
  const mine = setup({ [`GET ${SHARED}`]: { ...fx('drive-item.json'), name: 'a.txt' }, 'GET /me/drive': { id: DRIVE }, [DOWNLOAD]: () => textResponse(200, 'Mine') }, { parts: OWN });
  assert.equal((await mine.ok('read_file', { file_id: LINK })).text, 'Mine');
});

test('the words of a search in one\'s own OneDrive go as they are typed, on every page', async () => {
  const { fetch, sent, ok } = setup(ownDrive([], [mine('i1', 'a.txt', 1), mine('i2', 'b.txt', 1), mine('i3', 'c.txt', 1)]), { parts: OWN });
  // In the path Microsoft takes these for an attack: * ? < > and more.
  const page = await ok('list_files', { query: 'R&D %20? bud* > 1 Ç', max_results: 2 });
  assert.deepEqual([page.files.length, page.total], [2, 3]);
  const last = await ok('list_files', { cursor: page.nextCursor });
  assert.deepEqual([last.files.map((file) => file.name), last.nextCursor], [['c.txt'], undefined]);
  assert.deepEqual(sent(), [LIST, SEARCH, LIST, SEARCH]);
  for (const call of [fetch.calls[1], fetch.calls[3]]) assert.deepEqual([call.query['@q'], call.query.$top], ['\'R&D %20? bud* > 1 Ç\'', '500']);
});

test('a search in one\'s own OneDrive refuses the terms it does not know', async () => {
  // Microsoft finds nothing with them there, and says nothing: "you have no Excel files" would be wrong.
  const { sent, ok, fails } = setup(ownDrive([], []), { parts: OWN });
  for (const query of ['budget filetype:xlsx', 'FileType:pdf', 'LastModifiedTime>2026-12-01', '(author:"Alex Wilber")', '-filename:draft', 'size>=100']) {
    assert.match((await fails('list_files', { query })).error, /^This connection covers the person's own OneDrive alone, and a search there takes plain words/, query);
  }
  assert.deepEqual(sent(), []);
  for (const query of ['budget xlsx', 'Re: budget', 'meeting 10:30', 'size: XL', 'coauthor:x', 'a>b']) await ok('list_files', { query });
  assert.equal(sent().filter((request) => request === SEARCH).length, 6);
  // Across SharePoint they are Microsoft's own language.
  await setup({ 'POST /search/query': fx('file-search.json') }).ok('list_files', { query: 'budget filetype:xlsx' });
});

test('an empty search says that a new file may be missing from it', async () => {
  const none = { value: [{ hitsContainers: [{ total: 0, moreResultsAvailable: false }] }] };
  const across = await setup({ 'POST /search/query': none }).ok('list_files', { query: 'offer' });
  assert.deepEqual([across.files, across.total], [[], 0]);
  assert.match(across.note, /^The search found nothing\. It can miss a file for a while/);
  const own = setup({ ...ownDrive([mine('i1', 'Budget.xlsx', 1)], []), 'GET /me/drive/root/children': { value: [] } }, { parts: OWN });
  assert.match((await own.ok('list_files', { query: 'offer' })).note, /^No file or folder in this OneDrive has these words in its name, and Microsoft's search found them inside none\./);
  assert.equal((await own.ok('list_files')).note, undefined, 'an empty folder is empty');
});

test('a search in one\'s own OneDrive finds every name, whatever Microsoft\'s search misses', async () => {
  // The real one gave 2 files of 12 for hours, and nothing at all of another person's.
  const there = [
    mine('i1', 'teklif.docx', 3), mine('i2', 'Teklifler', 9, { file: undefined, folder: { childCount: 4 } }), mine('i3', 'Bütçe 2027.xlsx', 5), mine('i4', 'IŞIL notu.txt', 7),
    mine('i5', 'gone.txt', 8), { id: 'i5', deleted: { state: 'deleted' } }, mine('i6', 'old name.txt', 1), mine('i6', 'new name.txt', 2),
  ];
  const { fetch, ok } = setup(ownDrive(there, []), { parts: OWN });
  const names = async (query) => (await ok('list_files', { query })).files.map((file) => file.name);
  assert.deepEqual(await names('teklif'), ['Teklifler', 'teklif.docx'], 'the last changed first');
  assert.deepEqual(await names('TEKLIF.DOCX'), ['teklif.docx']);
  assert.deepEqual(await names('xlsx butce'), ['Bütçe 2027.xlsx']);
  assert.deepEqual(await names('"ışıl notu"'), ['IŞIL notu.txt']);
  assert.deepEqual(await names('tek* AND docx'), ['teklif.docx']);
  assert.deepEqual(await names('budget OR notu OR bütçe-2027'), ['IŞIL notu.txt', 'Bütçe 2027.xlsx']);
  assert.deepEqual([await names('gone'), await names('old'), await names('new')], [[], [], ['new name.txt']], 'an item\'s last state counts');
  assert.deepEqual(await names('*'), ['Teklifler', 'IŞIL notu.txt', 'Bütçe 2027.xlsx', 'teklif.docx', 'new name.txt']);
  assert.deepEqual(await names('#!'), []);
  assert.deepEqual((await ok('list_files', { query: 'teklifler' })).files, [{ id: 'b!me/i2', name: 'Teklifler', kind: 'folder', childCount: 4, modifiedTime: '2026-12-09T08:00:00Z' }]);
  assert.deepEqual([fetch.calls[0].query.$top, fetch.calls[0].query.token], ['1000', undefined]);
});

test('names come first, then what Microsoft finds inside the files, each file once', async () => {
  for (const [named, inside, max] of [[0, 7, 3], [1, 0, 1], [2, 5, 3], [3, 3, 3], [3, 4, 1], [6, 2, 4], [40, 30, 25], [130, 260, 100]]) {
    const there = Array.from({ length: named + inside }, (_, index) => mine(`i${index}`, index < named ? `Offer ${index}.txt` : `Letter ${index}.txt`, 28 - (index % 28)));
    // Microsoft finds the files with the word inside, and between them some of the others, which came before.
    const finds = there.filter((_, index) => index >= named || index % 2 === 0).sort((a, b) => a.name.localeCompare(b.name));
    const { names, page } = await pagesOf(setup(ownDrive(there, finds), { parts: OWN }), { query: 'offer', max_results: max });
    const label = `${named} names, ${inside} inside, ${max} a page`;
    assert.deepEqual([...names].sort(), there.map((item) => item.name).sort(), label);
    assert.equal(page.total, there.length, label);
    assert.ok(names.slice(0, named).every((name) => name.startsWith('Offer')), label);
    assert.equal(page.note, undefined, label);
  }
});

test('of a large OneDrive, a search looks through the first names and the new ones, and says so', async () => {
  const listed = ({ query }) => {
    // Asked with a time, Microsoft lists what changed since then; without one, everything, the oldest first.
    if (query.token?.startsWith('2026-')) return { value: [mine('i8', 'Offer new.txt', 20), mine('i1', 'Offer 1 again.txt', 19)], '@odata.deltaLink': `${GRAPH}/v1.0/x?token=end` };
    const page = Number(query.token ?? 0);
    return { value: [mine(`i${page}`, `Offer ${page}.txt`, 2 + page)], '@odata.nextLink': `${GRAPH}/v1.0/me/drive/root/delta?$top=1000&token=${page + 1}` };
  };
  // A file whose name was not looked through is shown when Microsoft finds it.
  const finds = [mine('i1', 'Offer 1.txt', 3), mine('i7', 'Offer 7.txt', 9), mine('i9', 'Letter.txt', 1)];
  const { fetch, ok } = setup({ ...ownDrive([], finds), [LIST]: listed }, { parts: OWN, now: '2026-12-25T10:00:00Z' });
  const found = await ok('list_files', { query: 'offer' });
  assert.deepEqual(found.files.map((file) => file.name), ['Offer new.txt', 'Offer 1 again.txt', 'Offer 0.txt', 'Offer 7.txt', 'Letter.txt']);
  assert.match(found.note, /^Only the names of 3 files and folders in this OneDrive were looked through\./);
  const lists = fetch.calls.filter((call) => call.path.endsWith('/delta'));
  assert.deepEqual(lists.map((call) => call.query.token?.slice(0, 10)), [undefined, '1', '2026-11-25']);
});

test('when Microsoft lists slowly, a search in one\'s own OneDrive stops looking for names in time', async () => {
  const one = setup({
    ...ownDrive([], [mine('i9', 'Letter.txt', 1)]),
    [LIST]: () => {
      one.advance(13_000);
      return { value: [mine('i1', 'Offer.txt', 2)], '@odata.nextLink': `${GRAPH}/v1.0/me/drive/root/delta?token=1` };
    },
  }, { parts: OWN });
  const found = await one.ok('list_files', { query: 'offer' });
  assert.deepEqual(found.files.map((file) => file.name), ['Offer.txt', 'Letter.txt']);
  assert.match(found.note, /^Only the names of 1 files and folders/);
  assert.deepEqual(one.sent(), [LIST, SEARCH]);
});

test('a search in one\'s own OneDrive says when Microsoft finds more than it gives', async () => {
  const finds = Array.from({ length: 700 }, (_, index) => mine(`i${index}`, `Letter ${index}.txt`, 1));
  const { names, page } = await pagesOf(setup(ownDrive([mine('a', 'Offer.docx', 1), ...finds], finds), { parts: OWN }), { query: 'offer', max_results: 100 });
  assert.deepEqual([names.length, new Set(names).size, names[0], page.total], [501, 501, 'Offer.docx', undefined]);
  assert.match(page.note, /^Microsoft's search gives its first 500 files: narrow it with more words\.$/);
  // "*" is everything there is: nothing is left to narrow.
  const all = await pagesOf(setup(ownDrive(finds, finds), { parts: OWN }), { query: '*', max_results: 100 });
  assert.deepEqual([all.names.length, new Set(all.names).size, all.page.total, all.page.note], [700, 700, 700, undefined]);
});

test('a search in one\'s own OneDrive goes on when Microsoft fails at one half of it', async () => {
  const broken = graphError(500, 'generalException', 'General exception while processing');
  const there = [mine('i1', 'Offer.docx', 1)];
  // Microsoft's search answers a new company with this for its first hours.
  const names = await setup({ ...ownDrive(there, []), [SEARCH]: broken }, { parts: OWN }).ok('list_files', { query: 'offer' });
  assert.deepEqual(names.files.map((file) => file.name), ['Offer.docx']);
  assert.match(names.note, /^Microsoft's search did not answer/);
  const search = await setup({ ...ownDrive([], there), [LIST]: broken }, { parts: OWN }).ok('list_files', { query: 'offer' });
  assert.deepEqual(search.files.map((file) => file.name), ['Offer.docx']);
  assert.match(search.note, /^Only the names of 0 files and folders/);
  // Every page asks again, so any of them says what it had to leave out.
  for (const [half, note] of [[SEARCH, /^Microsoft's search did not answer/], [LIST, /^Only the names of 0 files and folders/]]) {
    const drive = ownDrive(['a', 'b', 'c'].map((id) => mine(id, `Offer ${id}.docx`, 1)), [mine('d', 'Letter.docx', 1)]);
    const answers = drive[half];
    let down = false;
    const { ok } = setup({ ...drive, [half]: (request) => (down ? broken : typeof answers === 'function' ? answers(request) : answers) }, { parts: OWN });
    const first = await ok('list_files', { query: 'offer', max_results: 2 });
    assert.deepEqual([first.total, first.note], [4, undefined]);
    down = true;
    assert.match((await ok('list_files', { cursor: first.nextCursor })).note, note);
  }
  assert.match((await setup({ [LIST]: broken, [SEARCH]: broken }, { parts: OWN }).fails('list_files', { query: 'offer' })).error, /HTTP 500/);
  assert.match((await setup({ ...ownDrive(there, []), [SEARCH]: broken }, { parts: OWN }).fails('list_files', { query: 'budget' })).error, /HTTP 500/);
});

// --- Reading ------------------------------------------------------------------------

test('read_file downloads from the address Microsoft signed, without the token', async () => {
  const { fetch, sent, ok } = setup(stored('Notes.txt', Buffer.from('Merhaba dünya'), { mimeType: 'text/plain' }));
  const file = await ok('read_file', { file_id: BOOK });
  assert.deepEqual(sent(), [ITEM, DOWNLOAD]);
  assert.deepEqual(fetch.calls[0].query, {}, 'the address comes with the whole answer only');
  assert.equal(fetch.calls[1].query.tempauth, 'example-signature');
  assert.deepEqual(Object.keys(fetch.calls[1].headers).sort(), ['accept', 'user-agent']);
  assert.ok(!JSON.stringify(fetch.calls[1]).includes(TOKEN));
  assert.deepEqual(file, {
    id: BOOK, name: 'Notes.txt', kind: 'file', mimeType: 'text/plain', size: 14, folder: 'Finance & Sales', modifiedTime: '2026-12-22T10:15:00Z', modifiedBy: 'Alex Wilber',
    webUrl: 'https://example-my.sharepoint.com/personal/adele/Documents/Budget%202027.xlsx', format: 'text', text: 'Merhaba dünya',
  });
  assert.ok(!JSON.stringify(file).includes('tempauth'), 'the signed address stays inside');
});

test('a Word file reads as people see it', async () => {
  const run = (text) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const cell = (text) => `<w:tc><w:p>${run(text)}</w:p></w:tc>`;
  const file = docx(
    `<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr>${run('Quarterly ')}${run('report')}</w:p><w:p/>`
    + `<w:tbl><w:tr>${cell('City')}${cell('Sales')}</w:tr><w:tr>${cell('İzmir')}${cell('1 &lt; 2 &amp; 3')}</w:tr></w:tbl>`
    + `<w:p>${run('Name:')}<w:r><w:tab/></w:r>${run('Ayşe')}<w:r><w:br/></w:r>${run('Bye')}</w:p>`
    + `<w:p>${run('One ')}${run(' space,&#160; not   three')}</w:p>`
    + '<w:p><w:r><mc:AlternateContent><mc:Choice><w:t>Box</w:t></mc:Choice><mc:Fallback><w:t>Box</w:t></mc:Fallback></mc:AlternateContent></w:r><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>',
  );
  const { format, text } = await read(stored('Report.docx', file));
  assert.deepEqual([format, text], ['Word', 'Quarterly report\n\nCity | Sales\nİzmir | 1 < 2 & 3\nName:\tAyşe\nBye\nOne space, not three\nBox']);
});

/** An Excel file with two sheets, a hidden one and a chart. */
function workbook() {
  const sheet = (rows) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
  return zip({
    '_rels/.rels': relations({ rId1: ['officeDocument', 'xl/workbook.xml'] }),
    'xl/workbook.xml': '<workbook><workbookPr/><sheets><sheet name="Costs &amp; plans" sheetId="1" r:id="rId1"/><sheet name="Lists" sheetId="2" state="hidden" r:id="rId2"/><sheet name="Chart" sheetId="3" r:id="rId3"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': relations({ rId1: ['worksheet', 'worksheets/sheet1.xml'], rId2: ['worksheet', '/xl/worksheets/sheet2.xml'], rId3: ['chartsheet', 'chartsheets/sheet1.xml'], rId4: ['sharedStrings', 'sharedStrings.xml'], rId5: ['styles', 'styles.xml'] }),
    'xl/sharedStrings.xml': '<sst><si><t>Item</t></si><si><r><t>Rent, </t></r><r><t>office</t></r></si><si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[$-41F]d\\ mmmm\\ yyyy"/><numFmt numFmtId="165" formatCode="[h]:mm"/><numFmt numFmtId="166" formatCode="#,##0.00\\ &quot;days&quot;"/></numFmts>'
      + '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/><xf numFmtId="20"/><xf numFmtId="22"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': sheet(
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Paid</t></is></c></row>'
      + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>1250.1000000000001</v></c><c r="C2" t="b"><v>1</v></c><c r="D2" s="1"><v>46384</v></c><c r="E2" s="2"><v>46384.5</v></c></row>'
      + '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="B3" s="3"><v>1.5</v></c><c r="C3" s="4"><v>12</v></c><c r="D3" s="5"><v>0.375</v></c><c r="E3" s="6"><v>46384.25</v></c><c r="F3" t="e"><v>#DIV/0!</v></c><c r="G3" t="str"><f>A1&amp;"x"</f><v>He said "hi"</v></c></row>'
      + '<row r="4"><c r="A4"/></row>',
    ),
    'xl/worksheets/sheet2.xml': sheet('<row><c t="inlineStr"><is><t>a</t></is></c><c><v>2</v></c></row>'),
  });
}

test('an Excel file reads sheet by sheet, with the values its cells show', async () => {
  const routes = stored('Budget 2027.xlsx', workbook());
  const whole = await read(routes);
  assert.deepEqual([whole.format, whole.sheets], ['Excel', ['Costs & plans', 'Lists']]);
  assert.equal(whole.text, [
    '# Sheet: Costs & plans',
    'Item,,Paid',
    '"Rent, office",1250.1,TRUE,2026-12-28,2026-12-28T12:00',
    '東京,36:00,12,09:00,2026-12-28T06:00,#DIV/0!,"He said ""hi"""',
    '',
    '# Sheet: Lists (hidden)',
    'a,2',
  ].join('\n'));
  assert.equal((await read(routes, { sheet: 'lists' })).text, '# Sheet: Lists (hidden)\na,2');
  assert.equal((await setup(routes).fails('read_file', { file_id: BOOK, sheet: 'Nope' })).error, 'The file has no sheet named "Nope". Its sheets: Costs & plans, Lists.');
});

test('a presentation reads slide by slide, in the order it is shown', async () => {
  const { format, text } = await read(stored('Pitch.pptx', pptx(['Welcome', 'Prices &amp; terms', 'hidden:Backup'])));
  assert.equal(format, 'PowerPoint');
  assert.equal(text, '# Slide 1 of 3\nWelcome\n\n# Slide 2 of 3\nPrices & terms\n\n# Slide 3 of 3 (hidden)\nBackup');
});

test('a text file is read in the letters it was written in', async () => {
  const words = 'Şirket;Tutar\nÇağrı ve Işık A.Ş.;4.200 €';
  const windows1254 = Buffer.from([...words].map((letter) => ({ Ş: 0xde, ş: 0xfe, Ç: 0xc7, ç: 0xe7, ğ: 0xf0, ı: 0xfd, '€': 0x80 })[letter] ?? letter.codePointAt(0)));
  for (const [what, bytes] of Object.entries({
    'UTF-8': Buffer.from(words),
    'UTF-8 with a mark': Buffer.from(`\ufeff${words}`),
    'UTF-16 as Excel saves it': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(words, 'utf16le')]),
    'UTF-16, the other way round': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(words, 'utf16le').swap16()]),
    'Turkish Windows': windows1254,
  })) assert.equal((await read(stored('list.csv', bytes, { mimeType: 'text/csv' }))).text, words, what);
});

test('a long text comes in parts that join up', async () => {
  const words = Array.from({ length: 4000 }, (_, index) => `${index},"Çay, simit",${index * 2}`).join('\n');
  const { ok } = setup(stored('list.csv', Buffer.from(words)));
  let whole = '';
  for (let offset = 0; offset !== undefined;) {
    const part = await ok('read_file', { file_id: BOOK, content_offset: offset });
    whole += part.text;
    offset = part.nextContentOffset;
  }
  assert.equal(whole, words);
  assert.match((await setup(stored('list.csv', Buffer.from('short'))).fails('read_file', { file_id: BOOK, content_offset: 99 })).error, /^content_offset is past the end of the text/);
});

test('what holds no words is said, and not downloaded to find out', async () => {
  for (const [name, mimeType, words] of [['Terms.pdf', 'application/pdf', /^A PDF is not read as text here: download_file hands it to the host as a file/], ['photo.jpg', 'image/jpeg', /^This kind of file is not read as text here/]]) {
    const { sent, ok } = setup(stored(name, Buffer.from('x'), { mimeType }));
    assert.match((await ok('read_file', { file_id: BOOK })).note, words);
    assert.deepEqual(sent(), [ITEM]);
  }
  // Of an unknown kind, its first bytes decide.
  assert.match((await read(stored('data.bin', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])))).note, /^This kind of file is not read as text here/);
  assert.match((await read(stored('archive.zip', zip({ '_rels/.rels': relations({}), 'a.txt': 'x' })))).note, /^This kind of file/);
  assert.equal((await read(stored('empty.txt', Buffer.alloc(0)))).note, 'The file is empty.');
  assert.equal((await read(stored('Scan.docx', docx('<w:p><w:r><w:drawing/></w:r></w:p>')))).note, 'No text was found in it: it may hold only pictures.');
});

test('a file that can not be read says why', async () => {
  const fails = async (routes, args = {}) => (await setup(routes).fails('read_file', { file_id: BOOK, ...args })).error;
  const word = docx('<w:p><w:r><w:t>Hi</w:t></w:r></w:p>');
  assert.match(await fails(stored('a.docx', word.subarray(0, word.length - 30))), /^The file could not be read as text: it is damaged, or protected with a password\.$/);
  assert.match(await fails(stored('a.docx', zip({ '_rels/.rels': 'x' }, { encrypted: true }))), /damaged, or protected with a password/);
  assert.match(await fails(stored('old.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))), /^The file is protected with a password, or in an Office format from before 2007/);
  // A small file that unpacks to more than one part of it may hold.
  assert.match(await fails(stored('bomb.docx', docx('0'.repeat(25 * 1024 * 1024)))), /^The file holds more text than can be read here/);
  assert.match(await fails(stored('big.csv', Buffer.from('x'), { size: 60 * 1024 * 1024 })), /^The file has 62,914,560 bytes, more than the 52,428,800 bytes read here/);
  assert.match(await fails({ [ITEM]: fx('drive-children.json').value[0] }), /^That is a folder: list what is in it with list_files\.$/);
  assert.match(await fails({ [ITEM]: fx('drive-children.json').value[2] }), /^That is no file that can be read here, but a notebook/);
  assert.match(await fails({ [ITEM]: { ...fx('drive-item.json'), '@microsoft.graph.downloadUrl': undefined } }), /^Microsoft 365 gave no address to download this file from/);
  assert.match(await fails({ [ITEM]: () => graphError(404, 'itemNotFound', 'The resource could not be found.') }), /^OneDrive and SharePoint have no such file or folder, or the connected account may not open it \(HTTP 404\)/);
  assert.match(await fails(stored('a.txt', Buffer.from('x'), { answer: () => textResponse(401, 'expired') })), /^The file URL answered HTTP 401\.$/);
});

test('a file made to keep its reader busy or fill its memory is read as far as its page, or refused', async () => {
  const worker = new Worker(new URL('./hostile-files.mjs', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 256 } });
  const results = await new Promise((resolve, reject) => {
    worker.once('message', resolve).once('error', reject);
  });
  const tooMuch = 'The file holds more text than can be read here: open it in Office.';
  const answers = {
    'words with a space after each': 'a a a',
    'words with spaces after each': 'a a a',
    'entities alone': '&&&',
    'one long text in every cell': '# Sheet: S\nxxx',
    'quotes in every cell': '# Sheet: S\n\"\"\"\"\"',
    'one full row that ends again and again': '# Sheet: S\nxxx',
    'a number format of brackets': '# Sheet: S\n1',
    'compressed data without content': tooMuch,
    'the same in many sheets': tooMuch,
    'an empty part said to be large, in many sheets': tooMuch,
    'one slide shown again and again': '# Slide 1 of 1700\n',
  };
  assert.deepEqual(results.map(({ what }) => what), Object.keys(answers));
  for (const { what, bytes, work, answer } of results) {
    assert.ok(answer.startsWith(answers[what]), `${what}: ${answer}`);
    assert.ok(bytes < 2_000_000 && work < 5000, `${what}: ${bytes} bytes took ${work} ms of processor time`);
  }
});

test('a page may start only so far into a file', async () => {
  const { fails } = setup(stored('list.csv', Buffer.from('short')));
  assert.equal((await fails('read_file', { file_id: BOOK, content_offset: 10_000_001 })).error, 'Text past 10,000,000 characters is not read here: open the file in Office.');
});

// --- Large files -----------------------------------------------------------------------

/** Answers ranges of a file, as SharePoint does, and notes how much of it was sent. */
function ranged(bytes) {
  const tally = { sent: 0, ranges: [] };
  const answer = (request) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    if (!range) throw new Error('the whole file was asked for');
    const [start, end] = [Number(range[1]), Number(range[2]) + 1];
    tally.sent += end - start;
    tally.ranges.push([start, end]);
    return bytesResponse(206, bytes.subarray(start, end), { 'content-range': `bytes ${start}-${end - 1}/${bytes.length}` });
  };
  return { tally, answer };
}

test('of a large presentation, only the parts with words are downloaded', async () => {
  const bytes = pptx(['Welcome', 'Thanks'], { padding: 12_000_000 });
  const { tally, answer } = ranged(bytes);
  const { fetch, ok } = setup(stored('Pitch.pptx', bytes, { answer }));
  assert.equal((await ok('read_file', { file_id: BOOK })).text, '# Slide 1 of 2\nWelcome\n\n# Slide 2 of 2\nThanks');
  assert.ok(bytes.length > 12_000_000 && tally.sent <= 3 * 1024 * 1024, `${tally.sent} of ${bytes.length} bytes`);
  assert.equal(new Set(tally.ranges.map(String)).size, tally.ranges.length, 'no part twice');
  assert.deepEqual(Object.keys(fetch.calls.at(-1).headers).sort(), ['accept', 'range', 'user-agent']);
});

test('a large file that can not be read in parts says so', async () => {
  const bytes = pptx(['Welcome'], { padding: 5_000_000 });
  const fails = async (answer) => (await setup(stored('Pitch.pptx', bytes, { answer })).fails('read_file', { file_id: BOOK })).error;
  assert.match(await fails(() => bytesResponse(200, bytes)), /^Part of the file could not be downloaded \(only whole downloads are allowed\)\. Try again, or open it with its webUrl\.$/);
  assert.match(await fails(() => textResponse(410, 'gone')), /\(HTTP 410\)/);
  assert.match(await fails(() => bytesResponse(206, bytes.subarray(0, 10))), /\(the file changed\)/);
  assert.match(await fails(() => {
    throw new TypeError(`fetch failed ${TOKEN}`);
  }), /^Part of the file could not be downloaded \(no answer\)/);
});

// --- Files out and in ---------------------------------------------------------------------

test('download_file hands the file to a host that takes files', async () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
  const routes = stored('Terms & prices.pdf', bytes, { mimeType: 'application/pdf' });
  const { payload, files } = await setup(routes, { files: { maxBytes: 100 } }).call('download_file', { file_id: BOOK });
  assert.deepEqual(payload.file, { name: 'Terms & prices.pdf', mimeType: 'application/pdf', size: 4 });
  assert.deepEqual(files, [{ name: 'Terms & prices.pdf', mimeType: 'application/pdf', bytes }]);

  const large = setup(stored('a.pdf', bytes, { size: 101 }), { files: { maxBytes: 100 } });
  assert.match((await large.fails('download_file', { file_id: BOOK })).error, /^The file has 101 bytes, more than the 100 bytes this host takes, so it was not downloaded/);
  assert.deepEqual(large.sent(), [ITEM]);
  const none = setup(routes);
  assert.match((await none.fails('download_file', { file_id: BOOK })).error, /^This host takes no files/);
  assert.equal(none.fetch.calls.length, 0);
});

test('upload_file saves a new file with one request and never replaces one', async () => {
  const made = () => jsonResponse(201, fx('drive-item.json'));
  const { fetch, ok } = setup({ 'PUT /me/drive/root:/satış 50%.csv:/content': made, [`PUT /drives/${DRIVE}/items/f1:/a.bin:/content`]: made, 'GET https://files.example.com/a.bin': () => bytesResponse(200, Buffer.from([1, 2]), { 'content-type': 'application/x-thing' }) });
  const file = await ok('upload_file', { name: 'satış 50%.csv', content: 'a,ş' });
  assert.equal(fetch.calls[0].url, 'https://graph.microsoft.com/v1.0/me/drive/root:/sat%C4%B1%C5%9F%2050%25.csv:/content?@microsoft.graph.conflictBehavior=fail');
  assert.equal(fetch.calls[0].headers['content-type'], 'text/csv');
  assert.equal(Buffer.from(fetch.calls[0].body).toString('utf8'), 'a,ş');
  assert.deepEqual([file.id, file.name, file.kind], [BOOK, 'Budget 2027.xlsx', 'file']);

  await ok('upload_file', { name: 'a.bin', folder_id: `${DRIVE}/f1`, url: 'https://files.example.com/a.bin', if_exists: 'rename' });
  assert.equal(fetch.calls[1].headers.authorization, undefined, 'the token stays with Microsoft Graph');
  assert.deepEqual([fetch.calls[2].query['@microsoft.graph.conflictBehavior'], fetch.calls[2].headers['content-type'], [...fetch.calls[2].body]], ['rename', 'application/x-thing', [1, 2]]);
});

test('an upload that can not be made says why, and changes nothing', async () => {
  const taken = setup({ 'PUT /me/drive/root:/a.txt:/content': () => graphError(409, 'nameAlreadyExists', 'An item with the same name already exists under the parent') });
  assert.match((await taken.fails('upload_file', { name: 'a.txt', content: 'x' })).error, /^The folder has a file of that name already: give another name, or if_exists rename \(HTTP 409\)\. .+Nothing was changed\.$/);

  const { fetch, fails } = setup();
  const refusals = [
    [{ name: 'a.txt' }, /^Give url \(a public https file\) or content \(text\), one of the two\. Nothing was changed\.$/],
    [{ name: 'a.txt', content: 'x', url: 'https://example.com/a' }, /one of the two/],
    [{ name: 'a/b.txt', content: 'x' }, /^Invalid arguments/],
    [{ name: '..', content: 'x' }, /^Invalid arguments/],
    [{ name: 'a.txt', url: 'http://example.com/a' }, /^Invalid arguments/],
  ];
  for (const [args, words] of refusals) assert.match((await fails('upload_file', args)).error, words, JSON.stringify(args));
  assert.equal(fetch.calls.length, 0);

  const link = setup({ [`GET ${SHARED}`]: fx('drive-item.json') });
  assert.match((await link.fails('upload_file', { name: 'a.txt', content: 'x', folder_id: LINK })).error, /^That link leads to a file, not to a folder\. Nothing was changed\.$/);
});
