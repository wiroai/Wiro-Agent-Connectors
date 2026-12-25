import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonResponse } from '../../../tests/helpers.mjs';
import { fx, graphError, setup } from './testing.mjs';

// Teams: chats, channels, and the messages in both.

const CHAT = '19:1c5b01696d2e4a179c292bc9cf04e63b@thread.v2';
const TEAM = 'fbe2bf47-16c8-47cf-b4a5-4b9b187c508b';
const CHANNEL = '19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2';
const MESSAGES = `/chats/${CHAT}/messages`;
const POSTS = `/teams/${TEAM}/channels/${CHANNEL}/messages`;
const inChannel = { team_id: TEAM, channel_id: CHANNEL };

test('list_chats lists the chats with their people and last message', async () => {
  const { fetch, ok } = setup({ 'GET /me/chats': fx('chats.json') });
  const { chats, nextCursor } = await ok('list_chats');
  assert.deepEqual(fetch.calls[0].query, { $expand: 'members,lastMessagePreview', $orderby: 'lastMessagePreview/createdDateTime desc', $top: '25' });
  assert.equal(nextCursor, undefined);
  assert.deepEqual(chats, [
    {
      id: CHAT, chatType: 'group', topic: 'Spring campaign', members: ['Adele Vance', 'Alex Wilber', 'Ayşe Yılmaz'],
      lastMessage: { createdDateTime: '2026-12-24T07:55:49Z', from: 'Alex Wilber', text: 'See you at two then' }, webUrl: 'https://teams.microsoft.com/l/chat/19%3A1c5b/0',
    },
    {
      id: '19:11111111-2222-4333-8444-555555555555_73761f06-2ac9-469c-9f10-279a8cc267f9@unq.gbl.spaces', chatType: 'oneOnOne', members: ['Adele Vance', 'Megan Bowen'],
      lastMessage: { createdDateTime: '2026-12-22T10:40:00Z', from: 'Megan Bowen', deleted: true }, webUrl: 'https://teams.microsoft.com/l/chat/19%3A1111/0',
    },
  ]);
});

test('list_chats finds a chat by a person\'s name, page after page', async () => {
  const others = Array.from({ length: 25 }, (_, index) => ({ id: `19:other${index}@thread.v2`, topic: null, chatType: 'oneOnOne', members: [{ displayName: 'Someone Else', email: `person${index}@example.com` }] }));
  const pages = (last) => (request) => {
    const page = Number(request.query.$skiptoken ?? 1);
    return { value: page === last ? fx('chats.json').value : others, '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/chats?$top=25&$skiptoken=${page + 1}` };
  };
  const third = setup({ 'GET /me/chats': pages(3) });
  const found = await third.ok('list_chats', { query: 'ayse yilmaz' });
  assert.deepEqual([found.chats.map((chat) => chat.id), third.fetch.calls.length], [[CHAT], 3], 'without accents, on the third page');

  const far = setup({ 'GET /me/chats': pages(8) });
  const first = await far.ok('list_chats', { query: 'megan' });
  assert.deepEqual([first.chats, far.fetch.calls.length], [[], 6]);
  const next = await far.ok('list_chats', { cursor: first.nextCursor });
  assert.deepEqual([next.chats.length, far.fetch.calls.length], [1, 8], 'the cursor keeps the words and goes on');
});

test('list_chats does without the last messages when Teams refuses them', async () => {
  const { fetch, ok } = setup({ 'GET /me/chats': (request) => (request.query.$orderby ? graphError(400, 'BadRequest', 'Query option \'OrderBy\' is not allowed.') : { value: [{ id: CHAT, chatType: 'group' }] }) });
  assert.deepEqual(await ok('list_chats'), { chats: [{ id: CHAT, chatType: 'group' }] });
  assert.deepEqual(fetch.calls[1].query, { $expand: 'members', $top: '25' });

  // Any other refusal is one.
  const denied = setup({ 'GET /me/chats': () => graphError(403, 'Forbidden', 'Missing scope permissions') });
  assert.equal((await denied.fails('list_chats')).status, 403);
  assert.equal(denied.fetch.calls.length, 1);
});

test('list_chat_messages reads what people wrote, and leaves Teams\' own notices out', async () => {
  const { fetch, ok } = setup({ [`GET ${MESSAGES}`]: (request) => (request.query.$skiptoken ? { value: [] } : fx('chat-messages.json')) });
  const { messages, nextCursor } = await ok('list_chat_messages', { chat_id: CHAT, max_results: 4 });
  assert.equal(fetch.calls[0].path, `/v1.0/chats/${encodeURIComponent(CHAT)}/messages`);
  // Without the order, Teams puts the message changed last first.
  assert.deepEqual(fetch.calls[0].query, { $top: '4', $orderby: 'createdDateTime desc' });
  assert.deepEqual(messages, [
    { id: '1766562949616', createdDateTime: '2026-12-24T07:55:49.616Z', from: 'Alex Wilber', text: 'See you at two 🙂', quotes: { messageId: '1766562900000', from: 'Adele Vance', text: 'Can we meet today?' } },
    {
      id: '1766562900000', createdDateTime: '2026-12-24T07:55:00.000Z', from: 'Adele Vance', text: 'Can we meet today?\nThe plan is attached.', edited: true,
      files: [{ name: 'Plan.docx', url: 'https://example.sharepoint.com/sites/marketing/Shared%20Documents/Plan.docx' }],
    },
    { id: '1766562800000', createdDateTime: '2026-12-24T07:53:20.000Z', from: 'Alex Wilber', deleted: true },
    { id: '1766562600000', createdDateTime: '2026-12-24T07:50:00.000Z', from: 'Build bot', text: 'Build 42 passed', importance: 'high' },
  ]);
  assert.deepEqual(await ok('list_chat_messages', { chat_id: CHAT, cursor: nextCursor }), { messages: [] });
  assert.equal(fetch.calls[1].query.$skiptoken, '1.kv3xeqyzmmrjy3dhpbr3fxzxqwm3r');
});

test('a line of a Teams message is one line, though Teams writes a line break after each <br> too', async () => {
  const written = { id: '1', createdDateTime: '2026-12-25T16:51:22.217Z', from: { user: { displayName: 'Adele Vance' } }, body: { contentType: 'html', content: 'One<br>\nTwo &lt;b&gt;<br>\n<br>\n<a href="https://example.com">https://example.com</a> link' } };
  const { messages } = await setup({ [`GET ${MESSAGES}`]: { value: [written] } }).ok('list_chat_messages', { chat_id: CHAT });
  assert.equal(messages[0].text, 'One\nTwo <b>\n\nhttps://example.com link');
});

test('search_messages finds messages in chats and channels, with where each is', async () => {
  const { fetch, ok } = setup({ 'POST /search/query': fx('message-search.json') });
  // No total: Microsoft counts only the messages on the page.
  assert.deepEqual(await ok('search_messages', { query: 'budget from:alex' }), {
    messages: [
      { id: '1766562949616', chatId: CHAT, createdDateTime: '2026-12-24T07:55:49Z', from: 'Alex Wilber', text: 'the budget is ready', webUrl: 'https://teams.microsoft.com/l/message/19%3A1c5b/1766562949616' },
      { id: '1766400000001', teamId: TEAM, channelId: CHANNEL, createdDateTime: '2026-12-22T10:40:00Z', from: 'Megan Bowen', subject: 'Trade fair', text: 'Budget for the fair', webUrl: 'https://teams.microsoft.com/l/message/19%3A4a95/1766400000001' },
    ],
  });
  assert.deepEqual(fetch.calls[0].json, { requests: [{ entityTypes: ['chatMessage'], query: { queryString: 'budget from:alex' }, from: 0, size: 25 }] });

  // Microsoft's own words to a token without the permission for channels.
  const denied = { 'POST /search/query': () => graphError(403, 'Forbidden', 'Access to ChatMessage in Graph API requires the following permissions: Chat.Read or Chat.ReadWrite, ChannelMessage.Read.All.') };
  assert.match(
    (await setup(denied, { parts: { teams: 'chats' } }).fails('search_messages', { query: 'x' })).error,
    /^Microsoft 365 searches Teams messages only for a connection that covers channels too, and this one covers chats: connect it again with chats and channels to search\. .*list_chat_messages reads it \(HTTP 403\)/,
  );
  assert.match((await setup(denied).fails('search_messages', { query: 'x' })).error, /^Microsoft 365 did not allow it/);
});

test('a connection for chats alone never shows a channel\'s message, though the company\'s approval lets its token search them', async () => {
  const hit = (id, team) => ({ resource: { id, chatId: team ? CHANNEL : CHAT, channelIdentity: team ? { teamId: TEAM, channelId: CHANNEL } : { channelId: CHAT } }, summary: id });
  const search = (all) => ({
    'POST /search/query': (request) => {
      const { from, size } = request.json.requests[0];
      const hits = all.slice(from, from + size);
      return { value: [{ hitsContainers: [{ hits, total: hits.length, moreResultsAvailable: from + size < all.length }] }] };
    },
  });
  const chats = { parts: { teams: 'chats' } };
  const asked = (fetch) => fetch.calls.map((call) => call.json.requests[0].from);

  const mixed = [hit('c1', true), hit('1'), hit('c2', true), hit('2'), hit('3')];
  const one = setup(search(mixed), chats);
  const first = await one.ok('search_messages', { query: 'x', max_results: 3 });
  assert.deepEqual(first.messages, [{ id: '1', chatId: CHAT, text: '1' }], 'nothing of the channel, not its ids either');
  const second = await one.ok('search_messages', { query: 'x', cursor: first.nextCursor });
  assert.deepEqual([second.messages.map((message) => message.id), second.nextCursor, asked(one.fetch)], [['2', '3'], undefined, [0, 3]]);
  assert.equal((await setup(search(mixed)).ok('search_messages', { query: 'x' })).messages.length, 5, 'with the channels, all of them');

  // Pages with channels only are passed over, a few at a time.
  const far = setup(search([...Array.from({ length: 4 }, (_, index) => hit('c' + index, true)), hit('9')]), chats);
  assert.deepEqual([(await far.ok('search_messages', { query: 'x', max_results: 2 })).messages.map((message) => message.id), asked(far.fetch)], [['9'], [0, 2, 4]]);
  const farther = setup(search([...Array.from({ length: 5 }, (_, index) => hit('c' + index, true)), hit('9')]), chats);
  const none = await farther.ok('search_messages', { query: 'x', max_results: 1 });
  assert.deepEqual([none.messages, asked(farther.fetch)], [[], [0, 1, 2, 3]]);
  assert.deepEqual((await farther.ok('search_messages', { query: 'x', cursor: none.nextCursor })).messages.map((message) => message.id), ['9']);
});

test('a page of a search that is cut short goes on at the right message, the channels\' ones between them left out', async () => {
  const long = 'ü'.repeat(500);
  const all = Array.from({ length: 50 }, (_, index) => ({
    resource: { id: String(index), chatId: CHAT, subject: long, webLink: 'https://teams.microsoft.com/l/message/' + 'x'.repeat(1500), channelIdentity: index % 2 ? { teamId: TEAM, channelId: CHANNEL } : { channelId: CHAT } }, summary: long,
  }));
  const { ok } = setup({ 'POST /search/query': (request) => { const { from, size } = request.json.requests[0]; return { value: [{ hitsContainers: [{ hits: all.slice(from, from + size), moreResultsAvailable: from + size < all.length }] }] }; } }, { parts: { teams: 'chats' } });
  const seen = [];
  let cursor;
  let cut = 0;
  do {
    const page = await ok('search_messages', { query: 'x', max_results: 50, ...(cursor ? { cursor } : {}) });
    seen.push(...page.messages.map((message) => message.id));
    if (page.truncated) cut += 1;
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(seen, all.filter((_, index) => index % 2 === 0).map((one) => one.resource.id), 'each once, in order');
  assert.ok(cut > 0, 'a page was cut');
});

test('send_chat_message sends the text as people wrote it, once', async () => {
  const { fetch, sent, ok } = setup({ [`POST ${MESSAGES}`]: () => jsonResponse(201, { id: '1766600000000', createdDateTime: '2026-12-24T09:00:00Z', webUrl: null }) });
  assert.deepEqual(await ok('send_chat_message', { chat_id: CHAT, text: 'Hi all,\nthe plan: https://example.com/a?b=1&c=2, <3' }), { sent: true, chatId: CHAT, messageId: '1766600000000', createdDateTime: '2026-12-24T09:00:00Z' });
  assert.deepEqual(sent(), [`POST ${MESSAGES}`]);
  assert.deepEqual(fetch.calls[0].json, { body: { contentType: 'html', content: 'Hi all,<br>the plan: <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>, &lt;3' } });
});

test('the chat tools take the id of a chat, never of a channel', async () => {
  const old = '19:09fc54a3141a45d0bc769cf506d2e079@thread.skype';
  const notAChat = () => graphError(400, 'BadRequest', 'Call made for a thread which is not a ChatThread.');
  const calls = (id) => [['list_chat_messages', { chat_id: id }], ['send_chat_message', { chat_id: id, text: 'Hello' }]];

  // Graph would answer both, and post in the channel, for a token the company has approved for channels.
  for (const [parts, way] of [[{ teams: 'all' }, 'list_channel_messages and send_channel_message take it, with the team_id of its team'], [{ teams: 'chats' }, 'connect again with chats and channels to read and write in it']]) {
    const { fails, sent } = setup({ [`GET /chats/${old}`]: notAChat }, { parts });
    for (const [tool, args] of [...calls(CHANNEL), ...calls(CHANNEL.replace('tacv2', 'TacV2'))]) {
      assert.equal((await fails(tool, args)).error, `This is the id of a Teams channel, not of a chat: ${way}. Nothing was sent to Microsoft 365.`);
    }
    assert.deepEqual(sent(), []);
    for (const [tool, args] of calls(old)) {
      assert.ok((await fails(tool, args)).error.startsWith(`This is the id of a Teams channel, not of a chat: ${way} (HTTP 400)`));
    }
    assert.deepEqual(sent(), [`GET /chats/${old}`, `GET /chats/${old}`], 'Teams is asked which of the two an old id is, and nothing else');
  }

  // A group chat from Teams' first years has such an id too.
  const chat = setup({ [`GET /chats/${old}`]: { id: old }, [`GET /chats/${old}/messages`]: { value: [] }, [`POST /chats/${old}/messages`]: () => jsonResponse(201, { id: '1766600000003' }) }, { parts: { teams: 'chats' } });
  const [[list, one], [send, message]] = calls(old);
  assert.deepEqual([await chat.ok(list, one), (await chat.ok(send, message)).sent], [{ messages: [] }, true]);
  assert.deepEqual(chat.sent(), [`GET /chats/${old}`, `GET /chats/${old}/messages`, `GET /chats/${old}`, `POST /chats/${old}/messages`]);
  assert.deepEqual(chat.fetch.calls[0].query, { $select: 'id' });
});

test('list_channels lists the teams, then the channels of one', async () => {
  const { fetch, ok } = setup({ 'GET /me/joinedTeams': fx('teams.json'), [`GET /teams/${TEAM}/channels`]: fx('channels.json') });
  assert.deepEqual(await ok('list_channels'), {
    teams: [{ id: TEAM, displayName: 'Marketing', description: 'Campaigns and events' }, { id: '13be6971-79db-4f33-9d41-b25589ca25af', displayName: 'Summer fair 2024', isArchived: true }],
  });
  assert.equal(fetch.calls[0].url, 'https://graph.microsoft.com/v1.0/me/joinedTeams', 'Teams takes no options here');
  assert.deepEqual(await ok('list_channels', { team_id: TEAM }), {
    channels: [
      { id: CHANNEL, displayName: 'General', description: 'Everything', webUrl: 'https://teams.microsoft.com/l/channel/19%3A4a95/General' },
      { id: '19:09fc54a3141a45d0bc769cf506d2e079@thread.skype', displayName: 'Budget', membershipType: 'private', webUrl: 'https://teams.microsoft.com/l/channel/19%3A09fc/Budget' },
    ],
  });
});

test('list_channel_messages reads the posts with their replies, or one post\'s replies', async () => {
  const reply = fx('channel-messages.json').value[0].replies[0];
  const { fetch, ok } = setup({ [`GET ${POSTS}`]: fx('channel-messages.json'), [`GET ${POSTS}/1766500000001/replies`]: { value: [reply], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/x?$skiptoken=2' } });
  assert.deepEqual((await ok('list_channel_messages', inChannel)).messages, [
    {
      id: '1766500000001', createdDateTime: '2026-12-23T09:00:00.000Z', from: 'Megan Bowen', subject: 'Trade fair', text: 'Who can take the stand on Saturday?', importance: 'urgent', webUrl: 'https://teams.microsoft.com/l/message/19%3A4a95/1766500000001',
      replyCount: 2,
      replies: [{ id: '1766500000005', createdDateTime: '2026-12-23T09:00:00.000Z', from: 'Adele Vance', text: 'Not me, sorry' }, { id: '1766500000009', createdDateTime: '2026-12-24T09:00:00.000Z', from: 'Alex Wilber', text: 'I can' }],
    },
    { id: '1766400000000', createdDateTime: '2026-12-22T09:00:00.000Z', from: 'Alex Wilber', text: 'New prices are in the folder', webUrl: 'https://teams.microsoft.com/l/message/19%3A4a95/1766400000000' },
  ]);
  assert.deepEqual(fetch.calls[0].query, { $top: '10', $expand: 'replies' });

  const page = await ok('list_channel_messages', { ...inChannel, message_id: '1766500000001', max_results: 1 });
  assert.deepEqual(page.replies.map((one) => one.text), ['I can']);
  await ok('list_channel_messages', { ...inChannel, cursor: page.nextCursor });
  assert.deepEqual([fetch.calls.at(-1).path.split('/').at(-1), fetch.calls.at(-1).query], ['replies', { $skiptoken: '2' }], 'the cursor stays with the post');
});

test('of a long thread the newest replies are shown', async () => {
  const [post] = fx('channel-messages.json').value;
  const replies = Array.from({ length: 12 }, (_, index) => ({ ...post.replies[0], id: `r${index}`, createdDateTime: `2026-12-24T09:${String(index).padStart(2, '0')}:00Z` })).reverse();
  const { ok } = setup({ [`GET ${POSTS}`]: { value: [{ ...post, replies }] } });
  const [shown] = (await ok('list_channel_messages', inChannel)).messages;
  assert.deepEqual([shown.replyCount, shown.replies, shown.newestReplies.map((one) => one.id)], [12, undefined, ['r7', 'r8', 'r9', 'r10', 'r11']]);
});

test('send_channel_message posts, or answers a post', async () => {
  const { fetch, ok, fails } = setup({
    [`POST ${POSTS}`]: () => jsonResponse(201, { id: '1766600000001', createdDateTime: '2026-12-24T09:00:00Z', webUrl: 'https://teams.microsoft.com/l/message/1' }),
    [`POST ${POSTS}/1766500000001/replies`]: () => jsonResponse(201, { id: '1766600000002', replyToId: '1766500000001', createdDateTime: '2026-12-24T09:00:00Z' }),
  });
  assert.deepEqual(await ok('send_channel_message', { ...inChannel, subject: 'Fair', text: 'We go' }), { sent: true, messageId: '1766600000001', createdDateTime: '2026-12-24T09:00:00Z', webUrl: 'https://teams.microsoft.com/l/message/1' });
  assert.deepEqual(fetch.calls[0].json, { subject: 'Fair', body: { contentType: 'html', content: 'We go' } });
  assert.equal((await ok('send_channel_message', { ...inChannel, text: 'Fine', reply_to_message_id: '1766500000001' })).replyToId, '1766500000001');
  assert.deepEqual(fetch.calls[1].json, { body: { contentType: 'html', content: 'Fine' } });

  assert.equal((await fails('send_channel_message', { ...inChannel, text: 'x', subject: 'y', reply_to_message_id: '1' })).error, 'A reply has no subject of its own: leave subject out. Nothing was sent.');
  assert.match((await fails('send_channel_message', { ...inChannel, text: ' \n ' })).error, /^Invalid arguments/);
  assert.equal(fetch.calls.length, 2);
});

test('a chat or channel that is not there says where its id comes from', async () => {
  const gone = () => graphError(404, 'NotFound', 'NotFound');
  const { fails } = setup({ [`GET ${MESSAGES}`]: gone, [`GET ${POSTS}`]: gone });
  assert.match((await fails('list_chat_messages', { chat_id: CHAT })).error, /^Teams found no such chat: take chat_id from list_chats \(HTTP 404\)/);
  assert.match((await fails('list_channel_messages', inChannel)).error, /^Teams found no such team, channel or message: take the ids from list_channels and list_channel_messages/);
});
