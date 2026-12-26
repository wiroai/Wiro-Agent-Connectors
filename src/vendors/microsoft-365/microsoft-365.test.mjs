import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonResponse, refusal, textResponse } from '../../../tests/helpers.mjs';
import { EVERYTHING, forgedCursor, fx, graphError, plain, setup, TOKEN } from './testing.mjs';

// The connection: who it is, which parts it covers, how Microsoft Graph's
// errors read, and what every changing tool does when its outcome is unclear.

const CHAT = '19:1c5b01696d2e4a179c292bc9cf04e63b@thread.v2';
const CHANNEL = '19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2';
const TEAM = 'fbe2bf47-16c8-47cf-b4a5-4b9b187c508b';
const POST = `/teams/${TEAM}/channels/${CHANNEL}/messages`;

/** Every tool with a call that is valid, by the part it belongs to. */
const CALLS = {
  mail: {
    list_mail_messages: {},
    get_mail_message: { message_id: 'm1' },
    get_mail_attachment: { message_id: 'm1', attachment_id: 'a1' },
    list_mail_folders: {},
    create_mail_draft: { subject: 'Hi' },
    send_mail_draft: { message_id: 'm1' },
    send_mail: { to: ['alex@example.com'], subject: 'Hi', body: 'Hello' },
    mark_mail_as_read: { message_ids: ['m1'] },
    move_mail_messages: { message_ids: ['m1'], folder: 'archive' },
  },
  calendar: {
    find_free_slots: { time_zone: 'UTC' },
    list_events: { time_zone: 'UTC' },
    get_event: { event_id: 'e1', time_zone: 'UTC' },
    create_event: { subject: 'Hi', start: '2026-12-28T09:00:00Z', time_zone: 'UTC' },
    update_event: { event_id: 'e1', subject: 'Hi', time_zone: 'UTC' },
    delete_event: { event_id: 'e1' },
  },
  files: {
    list_files: {},
    read_file: { file_id: 'd1/i1' },
    download_file: { file_id: 'd1/i1' },
    upload_file: { name: 'a.txt', content: 'x' },
  },
  teams: {
    list_chats: {},
    list_chat_messages: { chat_id: CHAT },
    search_messages: { query: 'budget' },
    send_chat_message: { chat_id: CHAT, text: 'Hi' },
    list_channels: {},
    list_channel_messages: { team_id: TEAM, channel_id: CHANNEL },
    send_channel_message: { team_id: TEAM, channel_id: CHANNEL, text: 'Hi' },
  },
};
const CHANNEL_TOOLS = ['list_channels', 'list_channel_messages', 'send_channel_message'];

test('get_profile names the account and what the connection covers', async () => {
  const { module, fetch, ok } = setup({ 'GET /me': () => jsonResponse(200, fx('profile.json')) });
  assert.deepEqual(await ok('get_profile'), {
    id: '11111111-2222-4333-8444-555555555555',
    displayName: 'Adele Vance',
    mail: 'adele@example.com',
    jobTitle: 'Retail Manager',
    covers: ['Outlook mail', 'Outlook calendar', 'OneDrive and SharePoint files', 'Teams chats and channels'],
  });
  const [call] = fetch.calls;
  assert.equal(call.url, 'https://graph.microsoft.com/v1.0/me?$select=id%2CdisplayName%2Cmail%2CuserPrincipalName%2CjobTitle');
  assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(plain(module.origins), ['https://graph.microsoft.com']);
  assert.deepEqual(plain(module.credentials), ['access_token', 'mail', 'calendar', 'files', 'teams']);
  assert.deepEqual(plain(module.requiredCredentials), [['access_token']]);
});

test('covers follows the parts chosen, and a token given by hand covers whatever its permissions do', async () => {
  const covers = async (parts) => (await setup({ 'GET /me': fx('profile.json') }, { parts }).ok('get_profile')).covers;
  assert.deepEqual(await covers({ mail: 'on' }), ['Outlook mail']);
  assert.deepEqual(await covers({ files: 'own', teams: 'chats' }), ['files in the person\'s own OneDrive', 'Teams chats']);
  assert.deepEqual(await covers({ mail: 'on', calendar: 'none', files: 'none', teams: 'none' }), ['Outlook mail']);
  assert.deepEqual(await covers({}), ['Outlook mail', 'Outlook calendar', 'OneDrive and SharePoint files', 'Teams chats and channels']);
});

test('every tool belongs to one part, and a part left out sends nothing', async () => {
  const { module } = setup();
  const listed = Object.values(CALLS).flatMap((calls) => Object.keys(calls));
  assert.deepEqual(listed.sort(), plain(module.tools).map((tool) => tool.name).filter((name) => name !== 'get_profile').sort());

  for (const [part, calls] of Object.entries(CALLS)) {
    const others = Object.fromEntries(Object.entries(EVERYTHING).filter(([name]) => name !== part));
    for (const left of [others, { ...others, [part]: 'none' }, { ...others, [part]: 'everything' }]) {
      for (const [tool, args] of Object.entries(calls)) {
        const { fetch, fails } = setup({}, { parts: left, files: { maxBytes: 1000 } });
        const { error } = await fails(tool, args);
        assert.match(error, /^This Microsoft 365 connection does not cover (mail|the calendar|files|Teams): connect it again with .+ included\. Nothing was sent to Microsoft 365\.$/, tool);
        assert.equal(fetch.calls.length, 0, `${tool} sent nothing`);
      }
    }
  }
});

test('a connection to chats alone reaches no channel', async () => {
  for (const tool of CHANNEL_TOOLS) {
    const { fetch, fails } = setup({}, { parts: { teams: 'chats' } });
    assert.match((await fails(tool, CALLS.teams[tool])).error, /covers Teams chats, not channels: connect it again with chats and channels/);
    assert.equal(fetch.calls.length, 0);
  }
  const { ok } = setup({ 'GET /me/chats': { value: [] } }, { parts: { teams: 'chats' } });
  assert.deepEqual(await ok('list_chats'), { chats: [] });
});

test('Graph\'s errors keep their code, and say what to do', async () => {
  const profile = async (answer) => setup({ 'GET /me': () => answer }).fails('get_profile');
  const expired = await profile(graphError(401, 'InvalidAuthenticationToken', 'Lifetime validation failed, the token is expired.'));
  assert.equal(expired.status, 401);
  assert.match(expired.error, /rejected the credentials \(HTTP 401\): Lifetime validation failed, the token is expired\. Error code: InvalidAuthenticationToken\. Check that the Microsoft 365 access token is correct/);

  const denied = await setup({ 'GET /me/messages': () => graphError(403, 'ErrorAccessDenied', 'Access is denied. Check credentials and try again.') }).fails('list_mail_messages');
  assert.equal(denied.status, 403);
  assert.match(denied.error, /^Microsoft 365 did not allow it: the connected account may have no access to this item, or the sign-in did not include the permission it needs \(HTTP 403\)\./);
  assert.match(denied.error, /Error code: ErrorAccessDenied\./);

  const throttled = await profile(graphError(429, 'TooManyRequests', 'Too many requests', { 'retry-after': '17' }));
  assert.deepEqual([throttled.status, throttled.retryAfter], [429, 17]);
  assert.match(throttled.error, /rate limit reached \(HTTP 429\)\. Error code: TooManyRequests\. Retry after 17 seconds\./);

  const down = await profile(textResponse(503, '<html>Service unavailable</html>', { 'content-type': 'text/html' }));
  assert.equal(down.status, 503);
  assert.match(down.error, /server error \(HTTP 503\)/);

  const missing = await setup({ 'GET /me/messages/m1': () => graphError(404, 'ErrorItemNotFound', 'The specified object was not found in the store.') }).fails('get_mail_message', { message_id: 'm1' });
  assert.match(missing.error, /^Outlook found no message with that id \(HTTP 404\)\./);
});

// --- Changes ---------------------------------------------------------------------

const DRAFT = { id: 'r1', conversationId: 'c1', subject: 'Re: Offer', toRecipients: [{ emailAddress: { address: 'alex@example.com' } }], body: { contentType: 'html', content: '<html><body>old</body></html>' }, isDraft: true };
const EVENT = { ...fx('event.json'), id: 'e1' };

/** Every changing tool: the reads it does first, and the one request that makes its change. */
const CHANGES = [
  { tool: 'create_mail_draft', change: 'POST /me/messages' },
  { tool: 'create_mail_draft', args: { reply_to_message_id: 'm1', body: 'Hi' }, change: 'POST /me/messages/m1/createReply' },
  { tool: 'send_mail_draft', before: { 'GET /me/messages/m1': DRAFT }, change: 'POST /me/messages/m1/send' },
  { tool: 'send_mail', change: 'POST /me/sendMail' },
  { tool: 'send_mail', args: { reply_to_message_id: 'm1', body: 'Hi' }, before: { 'POST /me/messages/m1/createReply': DRAFT, 'PATCH /me/messages/r1': DRAFT }, change: 'POST /me/messages/r1/send' },
  { tool: 'mark_mail_as_read', change: 'POST /$batch' },
  { tool: 'move_mail_messages', change: 'POST /$batch' },
  { tool: 'create_event', change: 'POST /me/events' },
  { tool: 'update_event', before: { 'GET /me/events/e1': EVENT }, change: 'PATCH /me/events/e1' },
  { tool: 'delete_event', before: { 'GET /me/events/e1': EVENT }, change: 'DELETE /me/events/e1' },
  { tool: 'delete_event', args: { event_id: 'e1', message: 'Sorry' }, before: { 'GET /me/events/e1': EVENT }, change: 'POST /me/events/e1/cancel' },
  { tool: 'upload_file', change: 'PUT /me/drive/root:/a.txt:/content' },
  { tool: 'send_chat_message', change: `POST /chats/${CHAT}/messages` },
  { tool: 'send_channel_message', change: `POST ${POST}` },
  { tool: 'send_channel_message', args: { team_id: TEAM, channel_id: CHANNEL, text: 'Hi', reply_to_message_id: '1766500000001' }, change: `POST ${POST}/1766500000001/replies` },
];
const argsOf = (change) => change.args ?? Object.values(CALLS).find((calls) => change.tool in calls)[change.tool];

test('a change without a clear answer is reported as unknown, names what to check, and is sent once', async () => {
  const { module } = setup();
  const tools = plain(module.tools);
  const reads = new Set(tools.filter((tool) => tool.annotations.readOnlyHint).map((tool) => tool.name));
  const changing = tools.map((tool) => tool.name).filter((name) => !reads.has(name));
  assert.deepEqual([...new Set(CHANGES.map((change) => change.tool))].sort(), changing.sort(), 'every changing tool is in the list');

  const unclear = {
    'no answer': () => {
      throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    },
    'a gateway error': () => graphError(502, 'UnknownError', 'Bad gateway'),
    'a reply cut off': () => new Response(new ReadableStream({ start: (stream) => stream.error(new Error('connection reset')) }), { status: 200 }),
  };
  for (const change of CHANGES) {
    for (const [why, answer] of Object.entries(unclear)) {
      const { sent, fails } = setup({ ...change.before, [change.change]: answer });
      const payload = await fails(change.tool, argsOf(change));
      const label = `${change.tool} (${change.change}) with ${why}`;
      assert.equal(payload.outcome, 'unknown', `${label}: ${payload.error}`);
      assert.ok(reads.has(payload.check), `${label}: ${payload.check} is a read tool`);
      assert.ok(payload.error.includes(`Call ${payload.check} to see whether it was, before trying again.`), label);
      assert.equal(sent().filter((request) => request === change.change).length, 1, `${label}: sent once`);
      assert.equal(sent().at(-1), change.change, `${label}: nothing after it`);
    }
  }
});

test('a change refused before it was made says that nothing changed', async () => {
  const refused = {
    'a rate limit': [() => graphError(429, 'TooManyRequests', 'Too many requests', { 'retry-after': '5' }), 429],
    'a refusal': [() => graphError(403, 'ErrorAccessDenied', 'Access is denied.'), 403],
    'a host that lets nothing out': [() => {
      throw refusal();
    }, undefined],
  };
  for (const change of CHANGES) {
    for (const [why, [answer, status]] of Object.entries(refused)) {
      const { sent, fails } = setup({ ...change.before, [change.change]: answer });
      const payload = await fails(change.tool, argsOf(change));
      const label = `${change.tool} (${change.change}) with ${why}: ${payload.error}`;
      assert.equal(payload.outcome, undefined, label);
      assert.equal(payload.status, status, label);
      // A reply that was to be sent stays behind as a draft, and the error says so.
      assert.match(payload.error, change.change === 'POST /me/messages/r1/send' ? /The reply is saved with the id r1/ : /Nothing was changed\./, label);
      if (status === 429) assert.equal(payload.retryAfter, 5, label);
      assert.equal(sent().filter((request) => request === change.change).length, 1, label);
    }
  }
});

// --- What a caller can not do ------------------------------------------------------

test('an id is data: it can not leave its place in the path', async () => {
  const bad = {
    get_mail_message: { message_id: '../../users/other/messages/1?x=1' },
    list_mail_messages: { folder: 'inbox/messages?$top=1#' },
    get_event: { event_id: 'a%2Fb' },
    read_file: { file_id: 'drive/../../me' },
    list_files: { folder_id: 'http://example.com/x' },
    list_chat_messages: { chat_id: '19:abc/../../me' },
    list_channels: { team_id: 'fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/members' },
    list_channel_messages: { team_id: TEAM, channel_id: CHANNEL, message_id: '1/../2' },
  };
  for (const [tool, args] of Object.entries(bad)) {
    const { fetch, fails } = setup();
    assert.match((await fails(tool, args)).error, /^Invalid arguments for .+Nothing was sent to Microsoft 365\.$/, tool);
    assert.equal(fetch.calls.length, 0, tool);
  }
  // A slash is part of some of Outlook's ids: it goes along encoded, as one segment.
  const { fetch, ok } = setup({ 'GET /me/messages/AAk/ALg+x=': fx('message.json'), 'GET /me/messages/AAk/ALg+x=/attachments': fx('attachments.json') });
  await ok('get_mail_message', { message_id: 'AAk/ALg+x=' });
  assert.equal(fetch.calls[0].path, '/v1.0/me/messages/AAk%2FALg%2Bx%3D');
});

test('a cursor reads nothing but its tool\'s own list', async () => {
  const { fetch, ok, fails } = setup({
    'GET /me/messages': { value: [] },
    'GET /me/calendarView': { value: [] },
    'GET /me/drive/root/children': { value: [] },
    'POST /search/query': { value: [] },
  });
  // Only the query of its own list comes from it.
  await ok('list_mail_messages', { cursor: forgedCursor('list_mail_messages', { q: '$top=1#/../../../users/other/messages', o: 0 }) });
  assert.equal(fetch.calls.at(-1).url.split('#')[0], 'https://graph.microsoft.com/v1.0/me/messages?$top=1');
  await ok('list_mail_messages', { cursor: forgedCursor('list_mail_messages', { f: '../../users/other/mailFolders/inbox', q: '$top=1', o: -5, n: 1e9 }) });
  assert.equal(fetch.calls.at(-1).path, '/v1.0/me/messages');
  await ok('list_events', { cursor: forgedCursor('list_events', { z: 'UTC', q: '&x=1', a: 1, b: 2 }) });
  assert.equal(fetch.calls.at(-1).path, '/v1.0/me/calendarView');
  await ok('list_files', { cursor: forgedCursor('list_files', { f: 'd1/../../x', n: 'many' }) });
  assert.equal(fetch.calls.at(-1).path, '/v1.0/me/drive/root/children');
  assert.equal(fetch.calls.at(-1).query.$top, '25');
  await ok('list_files', { cursor: forgedCursor('list_files', { w: 'budget', n: 5000, f: -1 }) });
  // The least a file search asks for: a page of 5000 would ask for more.
  assert.deepEqual(fetch.calls.at(-1).json.requests[0].size, 100);
  assert.deepEqual(fetch.calls.at(-1).json.requests[0].from, 0);

  // One of another tool, or none at all, is refused.
  const before = fetch.calls.length;
  for (const cursor of [forgedCursor('list_events', { q: 'x' }), 'not a cursor', Buffer.from('[1]').toString('base64url')]) {
    assert.match((await fails('list_mail_messages', { cursor })).error, /^The cursor is not valid for this tool\./);
  }
  assert.equal(fetch.calls.length, before);
});

test('log lines and errors carry no token, no words and no address', async () => {
  const secret = 'the merger is on Friday';
  const { ctx, logs, call } = setup({
    'POST /me/sendMail': () => graphError(400, 'ErrorInvalidRecipients', 'At least one recipient is not valid.'),
    'GET /me/messages': () => {
      throw new TypeError(`fetch failed for ${TOKEN}`);
    },
    [`POST /chats/${CHAT}/messages`]: { id: '1' },
  });
  await call('send_mail', { to: ['alex@example.com'], subject: secret, body: secret });
  await call('send_chat_message', { chat_id: CHAT, text: secret });
  await call('list_mail_messages', { query: secret });
  assert.equal(ctx.credentials.access_token, TOKEN);
  assert.deepEqual(logs.map((line) => line.replace(/\d+ms/, '0ms')), [
    'microsoft-365 send_mail POST 400 0ms',
    'microsoft-365 send_chat_message POST 200 0ms',
    'microsoft-365 list_mail_messages GET failed 0ms',
  ]);
});
