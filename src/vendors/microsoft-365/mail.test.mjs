import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesResponse, jsonResponse, textBytes } from '../../../tests/helpers.mjs';
import { docx, fx, graphError, setup } from './testing.mjs';

// Outlook mail: finding, reading, drafting, sending and answering.

const FIRST = 'AAkALgAAAAAAHYQDEapmEc2byACqAC-EWg0AAA=';
const SECOND = 'AAkALgAAAAAAHYQDEapmEc2byACqAC-EWg0AAB=';
const IMMUTABLE = 'IdType="ImmutableId"';

/** What Outlook answers when it is asked for the lasting ids of a search's messages. */
const LASTING = { 'POST /me/translateExchangeIds': (request) => ({ value: request.json.inputIds.map((sourceId) => ({ sourceId, targetId: `lasting-${sourceId}` })) }) };

/** A message as a list gives it. */
function row(id, receivedDateTime, more = {}) {
  return { id, conversationId: 'c1', subject: `Mail ${id}`, receivedDateTime, isRead: false, isDraft: false, hasAttachments: false, importance: 'normal', from: { emailAddress: { name: 'Alex Wilber', address: 'alex@example.com' } }, toRecipients: [], bodyPreview: '', ...more };
}

test('list_mail_messages lists the mailbox, newest first, and pages on with Graph\'s own next link', async () => {
  const { fetch, ok } = setup({ 'GET /me/messages': (request) => (request.query.$skip ? { value: [] } : fx('messages.json')) });
  const first = await ok('list_mail_messages', { max_results: 2 });
  const [call] = fetch.calls;
  assert.equal(call.headers.prefer, IMMUTABLE);
  assert.deepEqual({ ...call.query, $select: undefined }, { $orderby: 'receivedDateTime desc', $top: '2', $select: undefined });
  assert.deepEqual(first.messages, [
    {
      id: FIRST,
      conversationId: 'AAQkAGVmMDEzMTM4LTZmYWUtNDdkNAA=',
      subject: 'Offer for the spring campaign',
      from: 'Alex Wilber <alex@example.com>',
      to: ['Adele Vance <adele@example.com>'],
      receivedDateTime: '2026-12-24T08:14:03Z',
      isRead: false,
      hasAttachments: true,
      importance: 'high',
      preview: 'Hi Adele,\r\n\r\nThe offer is attached. Could you check the numbers on page 2?',
    },
    {
      id: SECOND,
      conversationId: 'AAQkAGVmMDEzMTM4LTZmYWUtNDdkNBB=',
      subject: 'Lunch on Friday?',
      from: 'Megan Bowen <megan@example.com>',
      to: ['Adele Vance <adele@example.com>', 'Alex Wilber <alex@example.com>'],
      receivedDateTime: '2026-12-23T16:02:41Z',
      isRead: true,
    },
  ]);
  assert.deepEqual(await ok('list_mail_messages', { cursor: first.nextCursor }), { messages: [] });
  assert.deepEqual(fetch.calls[1].query, { $orderby: 'receivedDateTime desc', $top: '2', $select: 'id,subject', $skip: '2' });
  assert.equal(fetch.calls[1].headers.prefer, IMMUTABLE);
});

test('without a search, the filters go to Outlook', async () => {
  const { fetch, ok } = setup({ 'GET /me/mailFolders/inbox/messages': { value: [] } });
  await ok('list_mail_messages', { folder: 'inbox', unread_only: true });
  assert.equal(fetch.calls[0].query.$filter, 'receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false');
  await ok('list_mail_messages', { folder: 'inbox', received_after: '2026-12-01T09:00:00+03:00', received_before: '2026-12-24', conversation_id: 'AAQk=' });
  assert.equal(fetch.calls[1].query.$filter, 'receivedDateTime ge 2026-12-01T06:00:00Z and receivedDateTime lt 2026-12-24T00:00:00Z and conversationId eq \'AAQk=\'');
  assert.equal(fetch.calls[1].query.$orderby, 'receivedDateTime desc');
});

test('a search goes as one quoted clause', async () => {
  const { fetch, ok } = setup({ 'GET /me/messages': { value: [] } });
  await ok('list_mail_messages', { query: 'from:alex AND subject:"spring campaign" c:\\x\nend' });
  const { query } = fetch.calls[0];
  assert.equal(query.$search, '"from:alex AND subject:\\"spring campaign\\" c:\\\\x end"');
  assert.deepEqual([query.$filter, query.$orderby, query.$top], [undefined, undefined, '20'], 'Outlook takes neither with a search');
});

test('a search gives the ids a list gives, which Outlook has to be asked for', async () => {
  const value = [row('m1', '2026-12-24T08:00:00Z'), row('m2', '2026-12-23T08:00:00Z')];
  const next = 'https://graph.microsoft.com/v1.0/me/messages?$search=x&$skiptoken=next';
  const { fetch, sent, ok } = setup({ 'GET /me/messages': (request) => ({ value, ...(request.query.$skiptoken ? {} : { '@odata.nextLink': next }) }), ...LASTING });
  const found = await ok('list_mail_messages', { query: 'offer', max_results: 2 });
  assert.deepEqual(fetch.calls[1].json, { inputIds: ['m1', 'm2'], sourceIdType: 'restId', targetIdType: 'restImmutableEntryId' });
  const more = await ok('list_mail_messages', { cursor: found.nextCursor });
  for (const page of [found, more]) assert.deepEqual(page.messages.map((message) => message.id), ['lasting-m1', 'lasting-m2']);
  assert.equal(sent().length, 4);

  // A list has them already, and a page without a message has none.
  const list = setup({ 'GET /me/messages': (request) => ({ value: request.query.$search ? [] : value }) });
  assert.equal((await list.ok('list_mail_messages', {})).messages[0].id, 'm1');
  await list.ok('list_mail_messages', { query: 'nothing' });
  assert.deepEqual(list.sent(), ['GET /me/messages', 'GET /me/messages']);

  // The ids a search gives work too, until the message moves: a page is not lost for want of better ones.
  for (const answer of [() => graphError(500, 'InternalServerError', 'x'), { value: [{ sourceId: 'm1', targetId: 'lasting-m1' }, { sourceId: 'm2', errorDetails: { code: 'x' } }] }]) {
    const { messages } = await setup({ 'GET /me/messages': { value }, 'POST /me/translateExchangeIds': answer }).ok('list_mail_messages', { query: 'offer' });
    assert.deepEqual(messages.map((message) => message.id), typeof answer === 'function' ? ['m1', 'm2'] : ['lasting-m1', 'm2']);
  }
});

test('what else is asked of a search is checked on what it finds', async () => {
  const { fetch, sent, ok } = setup({
    ...LASTING,
    'GET /me/messages': {
      value: [
        row('m1', '2026-12-24T08:00:00Z'),
        row('m2', '2026-12-23T08:00:00Z', { isRead: true }),
        row('m3', '2026-12-22T08:00:00Z', { conversationId: 'c2' }),
        row('m4', '2026-12-21T08:00:00Z'),
        row('m5', '2026-12-20T08:00:00Z'),
        row('m6', '2026-12-01T08:00:00Z'),
      ],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$search=x&$skiptoken=next',
    },
  });
  const args = { query: 'offer', unread_only: true, conversation_id: 'c1', received_after: '2026-12-10', received_before: '2026-12-24T08:00:00Z' };
  const found = await ok('list_mail_messages', args);
  assert.deepEqual(found.messages.map((message) => message.id), ['lasting-m4', 'lasting-m5']);
  assert.equal(fetch.calls[0].query.$top, '100');
  assert.equal(found.nextCursor, undefined, 'the page ends with a message from before received_after: nothing older can match');
  assert.deepEqual(sent(), ['GET /me/messages', 'POST /me/translateExchangeIds']);

  // One at a time: the cursor goes on where the result stopped, and keeps the filters.
  const one = await ok('list_mail_messages', { ...args, max_results: 1 });
  const two = await ok('list_mail_messages', { cursor: one.nextCursor });
  assert.deepEqual([one, two].map((page) => page.messages.map((message) => message.id)), [['lasting-m4'], ['lasting-m5']]);
  assert.equal(two.nextCursor, undefined);
});

test('a search with few matches reads on for three pages at most', async () => {
  const page = (number) => ({
    value: [row(`m${number}`, '2026-12-24T08:00:00Z', { isRead: number !== 5 })],
    '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?$search=x&$skiptoken=${number + 1}`,
  });
  const { fetch, ok } = setup({ 'GET /me/messages': (request) => page(Number(request.query.$skiptoken ?? 1)), ...LASTING });
  const first = await ok('list_mail_messages', { query: 'x', unread_only: true });
  assert.deepEqual([first.messages, fetch.calls.length], [[], 3]);
  const second = await ok('list_mail_messages', { cursor: first.nextCursor });
  assert.deepEqual(second.messages.map((message) => message.id), ['lasting-m5']);
  assert.equal(fetch.calls[3].query.$skiptoken, '4');
});

test('a page cut by the size limit goes on right after the last message shown', async () => {
  const all = Array.from({ length: 50 }, (_, index) => row(`m${index}`, '2026-12-24T08:00:00Z', { subject: 'ş'.repeat(290), bodyPreview: '"'.repeat(255) }));
  const { ok } = setup({ 'GET /me/messages': { value: all } });
  const seen = [];
  for (let args = { max_results: 50 }; args;) {
    const page = await ok('list_mail_messages', args);
    seen.push(...page.messages.map((message) => message.id));
    args = page.nextCursor ? { cursor: page.nextCursor } : undefined;
  }
  assert.deepEqual(seen, all.map((message) => message.id));
});

test('times that are none are refused before anything is sent', async () => {
  const { fetch, fails } = setup();
  assert.match((await fails('list_mail_messages', { received_after: '2026-02-30' })).error, /^received_after is not a date or a time such as 2026-12-01 or 2026-12-01T09:00:00Z\. Nothing was sent\.$/);
  assert.match((await fails('list_mail_messages', { received_before: 'yesterday' })).error, /^Invalid arguments/);
  assert.equal(fetch.calls.length, 0);
});

// --- Reading -----------------------------------------------------------------------

test('get_mail_message reads the text with its people and attachments', async () => {
  const { fetch, ok } = setup({ [`GET /me/messages/${FIRST}`]: fx('message.json'), [`GET /me/messages/${FIRST}/attachments`]: fx('attachments.json') });
  const message = await ok('get_mail_message', { message_id: FIRST });
  assert.equal(fetch.calls[0].headers.prefer, `${IMMUTABLE}, outlook.body-content-type="text"`);
  assert.ok(fetch.calls[0].query.$select.endsWith(',webLink,body'));
  assert.deepEqual(message, {
    id: FIRST,
    conversationId: 'AAQkAGVmMDEzMTM4LTZmYWUtNDdkNAA=',
    subject: 'Offer for the spring campaign',
    from: 'Alex Wilber <alex@example.com>',
    to: ['Adele Vance <adele@example.com>'],
    receivedDateTime: '2026-12-24T08:14:03Z',
    isRead: false,
    hasAttachments: true,
    importance: 'high',
    cc: ['Megan Bowen <megan@example.com>'],
    replyTo: ['Offers <offers@example.com>'],
    sentDateTime: '2026-12-24T08:14:01Z',
    categories: ['Blue category'],
    flag: 'flagged',
    parentFolderId: 'AAMkAGVmMDEzAAA-inbox=',
    webLink: 'https://outlook.office365.com/owa/?ItemID=AAkALgAAAAAA&exvsurl=1&viewmodel=ReadMessageItem',
    attachments: [
      { id: 'AAkALg-docx=', name: 'Offer.docx', kind: 'file', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 24511 },
      { id: 'AAkALg-pdf=', name: 'Terms.pdf', kind: 'file', contentType: 'application/pdf', size: 181034 },
      { id: 'AAkALg-item=', name: 'Last year\'s offer', kind: 'message', size: 9120 },
      { id: 'AAkALg-link=', name: 'Prices.xlsx', kind: 'link', size: 0 },
      { id: 'AAkALg-logo=', name: 'logo.png', kind: 'file', contentType: 'image/png', size: 4210, isInline: true },
    ],
    attachmentCount: 5,
    bodyType: 'text',
    bodyLength: 78,
    body: 'Hi Adele,\n\nThe offer is attached. Could you check the numbers on page 2?\n\nAlex',
  });
});

test('HTML that still comes is made readable, or kept when it is asked for', async () => {
  const html = '<html><head><style>p{color:red}</style></head><body><p>Hi &amp; hello</p><p>See <a href="https://example.com/x">the plan</a><br>Bye</p></body></html>';
  const { fetch, ok } = setup({ 'GET /me/messages/m1': (request) => ({ id: 'm1', [request.query.$select.endsWith('uniqueBody') ? 'uniqueBody' : 'body']: { contentType: 'html', content: html } }) });
  assert.equal((await ok('get_mail_message', { message_id: 'm1', unique_body: true })).body, 'Hi & hello\nSee the plan (https://example.com/x)\nBye');
  const kept = await ok('get_mail_message', { message_id: 'm1', body_format: 'html' });
  assert.deepEqual([kept.body, kept.bodyType], [html, 'html']);
  assert.equal(fetch.calls[1].headers.prefer, `${IMMUTABLE}, outlook.body-content-type="html"`);

  // HTML breaks its own lines wherever it likes: they are spaces, but in a <pre>.
  const wrapped = '<div>\r\n<p>One line, written\r\nover two</p>\r\n<p>Two<br>\r\nThree</p>\r\n<pre>a\n b</pre>\n<p>c\nd</p></div>';
  const { body } = await setup({ 'GET /me/messages/m1': { id: 'm1', body: { contentType: 'html', content: wrapped } } }).ok('get_mail_message', { message_id: 'm1' });
  assert.equal(body, 'One line, written over two\nTwo\nThree\na\nb\nc d');
});

test('HTML that never closes its tags is made readable in time that grows with its length only', async () => {
  for (const [unit, starts] of [['<', 'Start <<<'], ['<!--', 'Start'], ['<a x', 'Start'], ['<script>', 'Start'], ['<img alt="x', 'Start'], ['<a href="https://example.com/x">x', 'Start xxx'], ['x &amp; \n ', 'Start x & x & x'], ['<pre>x \n', 'Start x\nx\n']]) {
    const content = `Start ${unit.repeat(Math.ceil(1_000_000 / unit.length))}`.slice(0, 1_000_000);
    const { ok } = setup({ 'GET /me/messages/m1': { id: 'm1', body: { contentType: 'html', content } } });
    const started = performance.now();
    const { body } = await ok('get_mail_message', { message_id: 'm1' });
    const elapsed = performance.now() - started;
    assert.ok(body.startsWith(starts), `${unit}: ${body.slice(0, 20)}`);
    assert.ok(elapsed < 5000, `${unit}: ${Math.round(elapsed)} ms`);
  }
});

test('a long body comes in parts that join up, within the size limit', async () => {
  const body = Array.from({ length: 3000 }, (_, index) => `Line ${index} "çğıöşü" 🙂\\`).join('\n');
  const { fetch, module, ctx, ok } = setup({ 'GET /me/messages/m1': { id: 'm1', hasAttachments: true, body: { contentType: 'text', content: body } }, 'GET /me/messages/m1/attachments': { value: [] } });
  let whole = '';
  for (let offset = 0; offset !== undefined;) {
    const page = await ok('get_mail_message', { message_id: 'm1', content_offset: offset });
    whole += page.body;
    offset = page.nextContentOffset;
  }
  assert.equal(whole, body);
  assert.equal(fetch.calls.filter((call) => call.path.endsWith('/attachments')).length, 1, 'the attachments are listed once, with the first part');
  const result = await module.call('get_mail_message', { message_id: 'm1' }, ctx);
  assert.ok(textBytes(result) <= 32 * 1024);
});

test('a mail to hundreds of people still shows its text', async () => {
  const crowd = Array.from({ length: 400 }, (_, index) => ({ emailAddress: { name: `Person number ${index} of the whole company`, address: `person.${index}@example.com` } }));
  const { ok } = setup({ 'GET /me/messages/m1': { id: 'm1', toRecipients: crowd, ccRecipients: crowd, body: { contentType: 'text', content: 'The office is closed on Friday.' } } });
  const message = await ok('get_mail_message', { message_id: 'm1' });
  assert.equal(message.body, 'The office is closed on Friday.');
  assert.deepEqual([message.to.length, message.toCount, message.cc.length, message.ccCount], [40, 400, 40, 400]);
});

test('a message whose attachments can not be listed is still read', async () => {
  const { ok } = setup({ [`GET /me/messages/${FIRST}`]: fx('message.json'), [`GET /me/messages/${FIRST}/attachments`]: () => graphError(503, 'ServiceUnavailable', 'Try again') });
  const message = await ok('get_mail_message', { message_id: FIRST });
  assert.match(message.attachmentsNote, /^The attachments could not be listed\. Microsoft 365 had a server error \(HTTP 503\)/);
  assert.match(message.body, /^Hi Adele/);
});

// --- Attachments --------------------------------------------------------------------

const attachment = (id) => fx('attachments.json').value.find((one) => one.id === id);

test('get_mail_attachment gives the text of an Office file', async () => {
  const path = 'GET /me/messages/m1/attachments/AAkALg-docx=';
  const { fetch, ok } = setup({
    [path]: attachment('AAkALg-docx='),
    [`${path}/$value`]: () => bytesResponse(200, docx('<w:p><w:r><w:t>Total: 4,200 EUR</w:t></w:r></w:p>'), { 'content-type': 'application/octet-stream' }),
  });
  assert.deepEqual(await ok('get_mail_attachment', { message_id: 'm1', attachment_id: 'AAkALg-docx=' }), {
    id: 'AAkALg-docx=',
    name: 'Offer.docx',
    kind: 'file',
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    size: 24511,
    format: 'Word',
    text: 'Total: 4,200 EUR',
  });
  assert.equal(fetch.calls[1].headers.accept, '*/*');
});

test('a PDF or a picture is handed over as a file, and not downloaded to find no text', async () => {
  const path = 'GET /me/messages/m1/attachments/AAkALg-pdf=';
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
  const routes = { [path]: { ...attachment('AAkALg-pdf='), size: 5 }, [`${path}/$value`]: () => bytesResponse(200, bytes, { 'content-type': 'application/pdf' }) };
  const args = { message_id: 'm1', attachment_id: 'AAkALg-pdf=' };

  const text = setup(routes);
  assert.equal((await text.ok('get_mail_attachment', args)).note, 'A PDF is not read as text here: format file hands it to the host as a file, where the host takes files.');
  assert.deepEqual(text.sent(), [path]);

  const { call } = setup(routes, { files: { maxBytes: 100 } });
  const { payload, files } = await call('get_mail_attachment', { ...args, format: 'file' });
  assert.deepEqual(payload.file, { name: 'Terms.pdf', mimeType: 'application/pdf', size: 5 });
  assert.deepEqual(files, [{ name: 'Terms.pdf', mimeType: 'application/pdf', bytes }]);

  const none = setup(routes);
  assert.match((await none.fails('get_mail_attachment', { ...args, format: 'file' })).error, /^This host takes no files, so the attachment cannot be handed over: read it with format text/);
  assert.equal(none.fetch.calls.length, 0);

  const small = setup({ [path]: attachment('AAkALg-pdf=') }, { files: { maxBytes: 100 } });
  assert.match((await small.fails('get_mail_attachment', { ...args, format: 'file' })).error, /^The attachment has 181,034 bytes, more than the 100 bytes read here/);
  assert.equal(small.fetch.calls.length, 1, 'nothing was downloaded');
});

test('an attached message is read as text, and a link says what it is', async () => {
  const item = 'GET /me/messages/m1/attachments/AAkALg-item=';
  const { fetch, ok } = setup({
    [item]: (request) => (request.query.$expand
      ? { ...attachment('AAkALg-item='), item: { '@odata.type': '#microsoft.graph.message', subject: 'Offer 2025', receivedDateTime: '2025-12-20T10:00:00Z', from: { emailAddress: { name: 'Alex Wilber', address: 'alex@example.com' } }, toRecipients: [], body: { contentType: 'html', content: '<p>Total: 3,900 EUR</p>' } } }
      : attachment('AAkALg-item=')),
    'GET /me/messages/m1/attachments/AAkALg-link=': attachment('AAkALg-link='),
  });
  assert.deepEqual(await ok('get_mail_attachment', { message_id: 'm1', attachment_id: 'AAkALg-item=' }), {
    id: 'AAkALg-item=', name: 'Last year\'s offer', kind: 'message', size: 9120, subject: 'Offer 2025', from: 'Alex Wilber <alex@example.com>', receivedDateTime: '2025-12-20T10:00:00Z', text: 'Total: 3,900 EUR',
  });
  assert.equal(fetch.calls[1].query.$expand, 'microsoft.graph.itemattachment/item');
  assert.match((await ok('get_mail_attachment', { message_id: 'm1', attachment_id: 'AAkALg-link=' })).note, /^This attachment is a link to a file in OneDrive or SharePoint/);
});

test('list_mail_folders lists the top level, or what is inside a folder', async () => {
  const { fetch, ok } = setup({ 'GET /me/mailFolders': fx('mail-folders.json'), 'GET /me/mailFolders/inbox/childFolders': { value: [] } });
  assert.deepEqual(await ok('list_mail_folders'), {
    folders: [
      { id: 'AAMkAGVmMDEzAAA-inbox=', displayName: 'Inbox', totalItemCount: 412, unreadItemCount: 7, childFolderCount: 2 },
      { id: 'AAMkAGVmMDEzAAA-archive=', displayName: 'Archive', totalItemCount: 1905, unreadItemCount: 0 },
    ],
  });
  await ok('list_mail_folders', { folder: 'inbox' });
  assert.equal(fetch.calls[1].path, '/v1.0/me/mailFolders/inbox/childFolders');
});

// --- Drafts and sending ----------------------------------------------------------------

test('create_mail_draft saves a new mail and sends nothing', async () => {
  const { fetch, sent, ok } = setup({ 'POST /me/messages': () => jsonResponse(201, fx('draft.json')) });
  const draft = await ok('create_mail_draft', { to: ['Alex Wilber <alex@example.com>'], cc: ['"Bowen, Megan" <megan@example.com>'], subject: 'Minutes of the Monday meeting', body: 'Hi both\n<b>not markup</b>' });
  assert.deepEqual(sent(), ['POST /me/messages']);
  assert.deepEqual(fetch.calls[0].json, {
    subject: 'Minutes of the Monday meeting',
    body: { contentType: 'text', content: 'Hi both\n<b>not markup</b>' },
    toRecipients: [{ emailAddress: { address: 'alex@example.com', name: 'Alex Wilber' } }],
    ccRecipients: [{ emailAddress: { address: 'megan@example.com', name: 'Bowen, Megan' } }],
  });
  assert.deepEqual(draft, {
    messageId: 'AAkALgAAAAAA-draft=',
    isDraft: true,
    conversationId: 'AAQkAGVmMDEzMTM4LTZmYWUtNDdkNCC=',
    to: ['Alex Wilber <alex@example.com>'],
    cc: ['Megan Bowen <megan@example.com>'],
    subject: 'Minutes of the Monday meeting',
    webLink: 'https://outlook.office365.com/owa/?ItemID=AAkALgAAAAAA-draft&exvsurl=1&viewmodel=ReadMessageItem',
  });
});

test('send_mail sends a new mail once and keeps it in Sent Items', async () => {
  const { fetch, ok } = setup({ 'POST /me/sendMail': () => new Response(null, { status: 202 }) });
  const result = await ok('send_mail', { to: ['alex@example.com'], bcc: ['megan@example.com'], subject: 'Hello', html_body: '<p>Hi</p>' });
  assert.deepEqual(fetch.calls.map((call) => call.json), [{
    message: {
      subject: 'Hello',
      body: { contentType: 'html', content: '<p>Hi</p>' },
      toRecipients: [{ emailAddress: { address: 'alex@example.com' } }],
      bccRecipients: [{ emailAddress: { address: 'megan@example.com' } }],
    },
    saveToSentItems: true,
  }]);
  assert.deepEqual(result, { sent: true, to: ['alex@example.com'], bcc: ['megan@example.com'], subject: 'Hello', note: 'Outlook gives no id for a mail it sent: it is in the folder "sentitems".' });
});

test('a reply lets Outlook quote the original, puts the text above it, then goes out', async () => {
  const made = fx('reply-draft.json');
  const id = made.id;
  const { fetch, sent, ok } = setup({
    [`POST /me/messages/${FIRST}/createReply`]: () => jsonResponse(201, made),
    [`PATCH /me/messages/${id}`]: (request) => ({ ...made, ...request.json }),
    [`POST /me/messages/${id}/send`]: () => new Response(null, { status: 202 }),
  });
  const result = await ok('send_mail', { reply_to_message_id: FIRST, body: 'Thanks <Alex>,\nthe numbers fit.\n\nhttps://example.com/plan?a=1&b=2.' });
  assert.deepEqual(sent(), [`POST /me/messages/${FIRST}/createReply`, `PATCH /me/messages/${id}`, `POST /me/messages/${id}/send`]);
  assert.deepEqual(fetch.calls[0].json, {});
  const { body, ...others } = fetch.calls[1].json;
  assert.deepEqual(others, {}, 'recipients and subject stay as Outlook set them');
  assert.equal(body.contentType, 'html');
  assert.ok(body.content.includes('<body dir="ltr"><div>Thanks &lt;Alex&gt;,<br>the numbers fit.<br><br><a href="https://example.com/plan?a=1&amp;b=2">https://example.com/plan?a=1&amp;b=2</a>.</div><br><hr tabindex="-1">'), body.content);
  assert.ok(body.content.endsWith('<div>Hi Adele,</div></body></html>'));
  assert.equal(fetch.calls[2].body, undefined);
  assert.deepEqual(result, { sent: true, messageId: id, conversationId: made.conversationId, to: ['Offers <offers@example.com>'], subject: 'Re: Offer for the spring campaign' });
});

test('a reply to everyone, with a subject, more people and HTML of its own', async () => {
  const adele = { emailAddress: { name: 'Adele Vance', address: 'adele@example.com' } };
  const made = { ...fx('reply-draft.json'), ccRecipients: [adele] };
  const { fetch, ok } = setup({
    'POST /me/messages/m1/createReplyAll': made,
    'PATCH /me/messages/AAkALgAAAAAA-reply=': (request) => ({ ...made, ...request.json }),
  });
  const draft = await ok('create_mail_draft', { reply_to_message_id: 'm1', reply_all: true, to: ['OFFERS@example.com'], cc: ['megan@example.com', 'Adele@Example.com'], subject: 'New subject', html_body: '<html><body bgcolor="white"><p>Yes</p></body></html>' });
  // A list sent takes the place of the one there: it goes with everyone on it, nobody twice.
  const { body, ...others } = fetch.calls[1].json;
  assert.deepEqual(others, { ccRecipients: [adele, { emailAddress: { address: 'megan@example.com' } }], subject: 'New subject' });
  assert.ok(body.content.includes('<body dir="ltr"><div><p>Yes</p></div><br><hr'));
  assert.deepEqual(
    [draft.messageId, draft.isDraft, draft.subject, draft.to, draft.cc],
    ['AAkALgAAAAAA-reply=', true, 'New subject', ['Offers <offers@example.com>'], ['Adele Vance <adele@example.com>', 'megan@example.com']],
  );
  await ok('create_mail_draft', { reply_to_message_id: 'm1', reply_all: true, to: ['alex@example.com'], body: 'Yes' });
  assert.deepEqual(fetch.calls[3].json.toRecipients.map((one) => one.emailAddress.address), ['offers@example.com', 'alex@example.com']);
});

test('a reply to other people than the sender goes to them alone', async () => {
  const made = fx('reply-draft.json');
  const { fetch, ok } = setup({ 'POST /me/messages/m1/createReply': made, [`PATCH /me/messages/${made.id}`]: (request) => ({ ...made, ...request.json }) });
  assert.deepEqual((await ok('create_mail_draft', { reply_to_message_id: 'm1', to: ['megan@example.com'], body: 'Yes' })).to, ['megan@example.com']);
  assert.deepEqual(fetch.calls[1].json.toRecipients, [{ emailAddress: { address: 'megan@example.com' } }]);
});

test('a reply in a plain text mailbox stays plain text', async () => {
  const made = { ...fx('reply-draft.json'), id: 'r1', body: { contentType: 'text', content: '\r\n________________\r\nFrom: Alex\r\n' } };
  const { fetch, ok } = setup({ 'POST /me/messages/m1/createReply': made, 'PATCH /me/messages/r1': made });
  await ok('create_mail_draft', { reply_to_message_id: 'm1', body: 'Fine <3' });
  assert.deepEqual(fetch.calls[1].json.body, { contentType: 'text', content: 'Fine <3\n\n\r\n________________\r\nFrom: Alex\r\n' });
});

test('a reply that stops half way says what is left where', async () => {
  const made = fx('reply-draft.json');
  const start = { 'POST /me/messages/m1/createReply': made };
  const args = { reply_to_message_id: 'm1', body: 'Hi' };
  const busy = () => graphError(429, 'TooManyRequests', 'Too many requests', { 'retry-after': '9' });

  const missing = setup({ 'POST /me/messages/m1/createReply': () => graphError(404, 'ErrorItemNotFound', 'Not found.') });
  assert.match((await missing.fails('send_mail', args)).error, /^Outlook found no message with that id to reply to \(HTTP 404\)\. .+Nothing was sent\.$/);

  const patch = setup({ ...start, [`PATCH /me/messages/${made.id}`]: busy });
  const halfway = await patch.fails('send_mail', args);
  assert.match(halfway.error, /Nothing was sent\. The reply is in Drafts with the id AAkALgAAAAAA-reply=, perhaps without its text\.$/);
  assert.doesNotMatch(halfway.error, /Nothing was changed/);
  assert.equal(halfway.retryAfter, 9);
  assert.equal(patch.fetch.calls.length, 2, 'the draft was not sent');

  const send = setup({ ...start, [`PATCH /me/messages/${made.id}`]: made, [`POST /me/messages/${made.id}/send`]: busy });
  assert.match((await send.fails('send_mail', args)).error, /The reply is saved with the id AAkALgAAAAAA-reply=: while it is still in Drafts, it was not sent\.$/);
});

test('a mail without people, words or a real address is refused before anything is sent', async () => {
  const { fetch, fails } = setup();
  const cases = [
    [{ subject: 'Hi', body: 'x' }, /^Give at least one recipient in to, cc or bcc\. Nothing was sent\.$/],
    [{ to: ['alex@example.com'] }, /^Give body or html_body: the message is empty\. Nothing was sent\.$/],
    [{ to: ['alex@example.com'], body: 'x', html_body: 'x' }, /^Give body or html_body, not both\. Nothing was sent\.$/],
    [{ to: ['alex@example.com'], body: 'x', reply_all: true }, /^reply_all goes with reply_to_message_id/],
    [{ to: ['Alex <alex@example.com'], body: 'x' }, /^to has an address that is not one/],
    [{ to: ['a@example.com; b@example.com'], body: 'x' }, /^to has an address that is not one/],
    [{ to: ['alex@example.com'], subject: 'a\r\nBcc: x@example.com', body: 'x' }, /^Invalid arguments/],
  ];
  for (const [args, words] of cases) assert.match((await fails('send_mail', args)).error, words);
  assert.equal(fetch.calls.length, 0);
});

test('send_mail_draft sends a draft as it is, and nothing else', async () => {
  const path = 'GET /me/messages/d1';
  const { sent, fetch, ok } = setup({ [path]: fx('draft.json'), 'POST /me/messages/d1/send': () => new Response(null, { status: 202 }) });
  assert.deepEqual(await ok('send_mail_draft', { message_id: 'd1' }), {
    sent: true, messageId: 'd1', conversationId: 'AAQkAGVmMDEzMTM4LTZmYWUtNDdkNCC=', to: ['Alex Wilber <alex@example.com>'], cc: ['Megan Bowen <megan@example.com>'], subject: 'Minutes of the Monday meeting',
  });
  assert.deepEqual(sent(), [path, 'POST /me/messages/d1/send']);
  assert.equal(fetch.calls[1].body, undefined);

  const received = setup({ [path]: { ...fx('draft.json'), isDraft: false } });
  assert.match((await received.fails('send_mail_draft', { message_id: 'd1' })).error, /^That message is not a draft/);
  const alone = setup({ [path]: { ...fx('draft.json'), toRecipients: [], ccRecipients: [] } });
  assert.match((await alone.fails('send_mail_draft', { message_id: 'd1' })).error, /^The draft has no recipient yet/);
  assert.deepEqual([received.sent(), alone.sent()], [[path], [path]]);
});

// --- Several at once ----------------------------------------------------------------------

test('mark_mail_as_read changes several messages in one request and tells which were not changed', async () => {
  const { fetch, ok } = setup({
    'POST /$batch': {
      responses: [
        { id: '2', status: 429, headers: { 'Retry-After': '12' }, body: { error: { code: 'ApplicationThrottled', message: 'Application is over its MailboxConcurrency limit.' } } },
        { id: '0', status: 200, headers: {}, body: { id: 'm1' } },
        { id: '1', status: 404, headers: {}, body: { error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } } },
      ],
    },
  });
  const result = await ok('mark_mail_as_read', { message_ids: ['m1', 'm/2', 'm3', 'm4'], read: false });
  assert.deepEqual(fetch.calls[0].json.requests.slice(0, 2), [
    { id: '0', method: 'PATCH', url: '/me/messages/m1', headers: { 'Content-Type': 'application/json', Prefer: IMMUTABLE }, body: { isRead: false } },
    { id: '1', method: 'PATCH', url: '/me/messages/m%2F2', headers: { 'Content-Type': 'application/json', Prefer: IMMUTABLE }, body: { isRead: false } },
  ]);
  assert.deepEqual(result, {
    updated: 1,
    read: false,
    failed: [
      { id: 'm/2', status: 404, error: 'The specified object was not found in the store.' },
      { id: 'm3', status: 429, error: 'Application is over its MailboxConcurrency limit.', retryAfter: 12 },
      { id: 'm4', error: 'Outlook gave no answer for it' },
    ],
  });
});

test('move_mail_messages gives the ids in the new folder, and fails when none moved', async () => {
  const { fetch, ok } = setup({ 'POST /$batch': { responses: [{ id: '0', status: 201, body: { id: 'moved' } }] } });
  assert.deepEqual(await ok('move_mail_messages', { message_ids: ['m1'], folder: 'archive' }), { moved: 1, folder: 'archive', messageIds: ['moved'] });
  assert.deepEqual([fetch.calls[0].json.requests[0].url, fetch.calls[0].json.requests[0].body], ['/me/messages/m1/move', { destinationId: 'archive' }]);

  const none = setup({ 'POST /$batch': { responses: [{ id: '0', status: 404, body: { error: { code: 'ErrorItemNotFound', message: 'The folder was not found.' } } }] } });
  const failed = await none.fails('move_mail_messages', { message_ids: ['m1'], folder: 'nowhere' });
  assert.deepEqual([failed.error, failed.status], ['Outlook changed none of the messages: The folder was not found. Nothing was changed.', 404]);
});
