import { ToolFailure, type ToolDefinition, type ToolHelpers } from '../../core/index.js';
import { compact, cursorNumber, cursorText, graph, graphPath, listPage, queryText, requirePart, searchPage, text } from './graph.js';
import { hasWords, htmlToText, textToHtml } from './text.js';

// Microsoft Teams: the person's chats, the channels of their teams, and the
// messages in both.

type Schema = ToolDefinition['inputSchema'];

/** A chat or channel id, such as 19:abc@thread.v2. Nothing in it can change a path. */
const THREAD = '^\\d{1,4}:[A-Za-z0-9@._=+-]{1,400}$';
const TEAM = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
const MESSAGE = '^[A-Za-z0-9_=-]{1,200}$';
/** Teams gives at most 25 chats with their members at once. */
const CHAT_PAGE = 25;
/** How many pages of chats are looked through for a name. */
const CHAT_PAGES = 6;
const MAX_TEXT_CHARS = 4000;
const NO_CHAT = { 404: 'Teams found no such chat: take chat_id from list_chats' };
const NO_CHANNEL = { 404: 'Teams found no such team, channel or message: take the ids from list_channels and list_channel_messages' };

const CHAT_ID: Schema = { type: 'string', pattern: THREAD, description: 'The chat id, from list_chats, such as 19:...@thread.v2.' };
const TEAM_ID: Schema = { type: 'string', pattern: TEAM, description: 'The team id, from list_channels.' };
const CHANNEL_ID: Schema = { type: 'string', pattern: THREAD, description: 'The channel id, from list_channels with team_id.' };
const TEXT: Schema = { type: 'string', minLength: 1, maxLength: 20_000, pattern: '\\S', description: 'The message as plain text; line breaks are kept and links work.' };
const CURSOR: Schema = { type: 'string', description: 'nextCursor from the previous result.' };

/** A channel's id as Teams makes it. */
const CHANNEL_THREAD = /@thread\.tacv2$/i;
/** An id from Teams' first years: a channel's, or a group chat's. */
const OLD_THREAD = /@thread\.skype$/i;

/**
 * The messages of a chat. Microsoft takes a channel's id here too, even to
 * post in the channel, but a channel is not a chat: a connection may leave the
 * channels out, and the channel tools have permissions of their own.
 */
async function chatMessages(h: ToolHelpers, id: string): Promise<string> {
  const isChannel = 'This is the id of a Teams channel, not of a chat: '
    + (requirePart(h, 'teams') === 'all'
      ? 'list_channel_messages and send_channel_message take it, with the team_id of its team'
      : 'connect again with chats and channels to read and write in it');
  if (CHANNEL_THREAD.test(id)) throw new ToolFailure(`${isChannel}. Nothing was sent to Microsoft 365.`);
  // Only Teams knows which of the two an old id is: it answers 400 for a channel.
  if (OLD_THREAD.test(id)) await graph(h, { path: `${graphPath('chats', id)}?${queryText({ $select: 'id' })}`, errors: { ...NO_CHAT, 400: isChannel } });
  return graphPath('chats', id, 'messages');
}

/** The channels part, which chats alone do not cover. */
function requireChannels(h: ToolHelpers): void {
  if (requirePart(h, 'teams') !== 'all') {
    throw new ToolFailure('This Microsoft 365 connection covers Teams chats, not channels: connect it again with chats and channels. Nothing was sent to Microsoft 365.');
  }
}

/** Who wrote a message: a person, or an app. */
function sender(from: any): string | undefined {
  return text(from?.user?.displayName ?? from?.application?.displayName ?? from?.device?.displayName ?? from?.emailAddress?.name ?? from?.emailAddress?.address, 200);
}

/** The team a message was found in, when it is in a channel and not in a chat. */
function teamOf(message: any): string | undefined {
  return message?.channelIdentity?.teamId || undefined;
}

function words(body: any): string {
  const content = typeof body?.content === 'string' ? body.content : '';
  return body?.contentType === 'text' ? content.trim() : htmlToText(content);
}

/** The files of a message, and the message it quotes. */
function attached(message: any): { files?: Array<Record<string, unknown>>; quotes?: Record<string, unknown> } {
  const all: any[] = Array.isArray(message?.attachments) ? message.attachments : [];
  const files = all
    .filter((one) => typeof one?.contentUrl === 'string' && one.contentUrl)
    .slice(0, 20)
    .map((one) => compact({ name: text(one?.name, 300), url: one.contentUrl }));
  let quotes: Record<string, unknown> | undefined;
  const quoted = all.find((one) => one?.contentType === 'messageReference' && typeof one?.content === 'string');
  if (quoted) {
    try {
      const reference = JSON.parse(quoted.content);
      quotes = compact({ messageId: reference?.messageId, from: sender(reference?.messageSender), text: text(reference?.messagePreview, 300) });
    } catch {
      // The quote is a convenience: a message still reads without it.
    }
  }
  return { ...(files.length ? { files } : {}), ...(quotes && Object.keys(quotes).length ? { quotes } : {}) };
}

/** A message people wrote, or undefined for a notice of Teams itself (someone joined, a call ended). */
function trimMessage(message: any, max = MAX_TEXT_CHARS): Record<string, unknown> | undefined {
  if (message?.messageType !== undefined && message.messageType !== 'message') return undefined;
  const head = { id: message?.id, createdDateTime: message?.createdDateTime, from: sender(message?.from) };
  if (message?.deletedDateTime) return compact({ ...head, deleted: true });
  return compact({
    ...head,
    subject: text(message?.subject, 300),
    text: text(words(message?.body), max),
    edited: message?.lastEditedDateTime ? true : undefined,
    importance: message?.importance !== 'normal' ? message?.importance : undefined,
    ...attached(message),
    webUrl: message?.webUrl,
  });
}

/** A post in a channel with its newest answers. */
function trimPost(message: any): Record<string, unknown> | undefined {
  const post = trimMessage(message);
  if (!post) return undefined;
  const replies = (Array.isArray(message?.replies) ? message.replies : [])
    .map((reply: any) => trimMessage(reply, 500))
    .filter((reply: Record<string, unknown> | undefined): reply is Record<string, unknown> => reply !== undefined)
    .sort((a: Record<string, unknown>, b: Record<string, unknown>) => String(a['createdDateTime']).localeCompare(String(b['createdDateTime'])));
  if (!replies.length) return post;
  return {
    ...post,
    replyCount: replies.length,
    // Oldest first, as people read them.
    [replies.length > 5 ? 'newestReplies' : 'replies']: replies.slice(-5).map(({ webUrl: _webUrl, ...reply }: Record<string, unknown>) => reply),
  };
}

function trimChat(chat: any): Record<string, unknown> {
  const members: any[] = Array.isArray(chat?.members) ? chat.members : [];
  const last = chat?.lastMessagePreview;
  return compact({
    id: chat?.id,
    chatType: chat?.chatType,
    topic: text(chat?.topic, 300),
    members: members.length ? members.slice(0, 12).map((member) => text(member?.displayName ?? member?.email, 100) ?? 'someone') : undefined,
    memberCount: members.length > 12 ? members.length : undefined,
    lastMessage: last
      ? compact({ createdDateTime: last.createdDateTime, from: sender(last.from), text: last.isDeleted ? undefined : text(words(last.body), 300), deleted: last.isDeleted ? true : undefined })
      : undefined,
    webUrl: chat?.webUrl,
  });
}

function messageBody(value: string): Record<string, unknown> {
  // Teams drops the line breaks of a message sent as text, so it goes as HTML that looks the same.
  return { contentType: 'html', content: textToHtml(value) };
}

export const teamsTools: ToolDefinition[] = [
  {
    name: 'list_chats',
    kind: 'read',
    title: 'List Teams chats',
    description:
      'Lists the person\'s Teams chats, the newest first: one-to-one, group and meeting chats, each with its id, topic, members and last message. query '
      + 'finds the chats with someone by name or mail address, or with those words in the topic, among the newest 150. Pass nextCursor back as '
      + 'cursor for more.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S', description: 'Only chats whose topic or members have all of these words, e.g. a colleague\'s name.' },
        cursor: CURSOR,
      },
      additionalProperties: false,
    },
    async run(args: { query?: string; cursor?: string }, h) {
      requirePart(h, 'teams');
      const state = h.cursor(args.cursor);
      const query = state ? cursorText(state, 'w', '^[^]{1,200}$') : args.query;
      const list = (first: string): Promise<Record<string, unknown>> => listPage(h, {
        path: graphPath('me', 'chats'),
        query: first,
        state,
        ...(query !== undefined ? { keep: { w: query } } : {}),
        key: 'chats',
        // A search ends with the first page that has a match.
        pages: query !== undefined ? CHAT_PAGES : 1,
        row: (chat) => {
          const members: any[] = Array.isArray(chat?.members) ? chat.members : [];
          const names = members.flatMap((member) => [member?.displayName, member?.email]);
          return query !== undefined && !hasWords(query, [chat?.topic, ...names]) ? undefined : trimChat(chat);
        },
      });
      try {
        return await list(queryText({ $expand: 'members,lastMessagePreview', $orderby: 'lastMessagePreview/createdDateTime desc', $top: CHAT_PAGE }));
      } catch (error) {
        // Microsoft documents each of these options, but not the three together: a refusal still gives the chats.
        if (state || !(error instanceof ToolFailure) || error.details.status !== 400) throw error;
        return list(queryText({ $expand: 'members', $top: CHAT_PAGE }));
      }
    },
  },
  {
    name: 'list_chat_messages',
    kind: 'read',
    title: 'Read a Teams chat',
    description:
      'Returns the messages of one Teams chat, the newest first: who wrote each, when, its text, its files and what it quotes. Pass nextCursor back as '
      + 'cursor for older ones.',
    inputSchema: {
      type: 'object',
      properties: {
        chat_id: CHAT_ID,
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Messages per page, 1 to 50 (default 20).' },
        cursor: CURSOR,
      },
      required: ['chat_id'],
      additionalProperties: false,
    },
    async run(args: { chat_id: string; max_results: number; cursor?: string }, h) {
      return listPage(h, {
        path: await chatMessages(h, args.chat_id),
        // Teams' own order is by the last change, so a reaction would put an old message first.
        query: queryText({ $top: args.max_results, $orderby: 'createdDateTime desc' }),
        state: h.cursor(args.cursor),
        errors: NO_CHAT,
        key: 'messages',
        pages: 3,
        row: (message) => trimMessage(message),
      });
    },
  },
  {
    name: 'search_messages',
    kind: 'read',
    title: 'Search Teams messages',
    description:
      'Searches the Teams messages the person can see, in chats and channels, best match first: who wrote each, when, a piece of its text, its link, and '
      + 'the chat or channel it is in. Microsoft may refuse the search to a connection for chats alone: list_chats and list_chat_messages read them '
      + 'without it. Pass nextCursor back as cursor for more.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 500,
          pattern: '\\S',
          description: 'Words, or terms such as from:alex, to:megan or sent>2026-12-01, e.g. budget from:alex sent>2026-12-01.',
        },
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 25, description: 'Messages per page, 1 to 50 (default 25).' },
        cursor: CURSOR,
      },
      required: ['query'],
      additionalProperties: false,
    },
    async run(args: { query: string; max_results: number; cursor?: string }, h) {
      const part = requirePart(h, 'teams');
      return searchPage(h, {
        entityType: 'chatMessage',
        words: args.query,
        max: args.max_results,
        state: h.cursor(args.cursor),
        // Microsoft searches messages for a token that may read chats and channels, and for no other. A company's approval
        // gives such a token to people who left the channels out too: what is in a channel stays out for them.
        ...(part === 'all' ? {} : {
          errors: {
            403: 'Microsoft 365 searches Teams messages only for a connection that covers channels too, and this one covers chats: connect it again with '
              + 'chats and channels to search. Without the search, list_chats finds a chat by a person\'s name and list_chat_messages reads it',
          },
          keep: (hit) => !teamOf(hit?.resource),
        }),
        key: 'messages',
        row: (hit) => {
          const message = hit?.resource;
          const team = teamOf(message);
          return compact({
            id: message?.id,
            // Microsoft gives both ids for both: a chat's as its channel too, a channel's as its chat.
            chatId: team ? undefined : message?.chatId,
            teamId: team,
            channelId: team ? message?.channelIdentity?.channelId : undefined,
            createdDateTime: message?.createdDateTime,
            from: sender(message?.from),
            subject: text(message?.subject, 300),
            text: typeof hit?.summary === 'string' ? text(htmlToText(hit.summary), 500) : undefined,
            webUrl: message?.webLink ?? message?.webUrl,
          });
        },
      });
    },
  },
  {
    name: 'send_chat_message',
    kind: 'create',
    check: 'list_chat_messages',
    title: 'Send a Teams chat message',
    description:
      'Sends a message to a Teams chat as the person, to everyone in it: send only what was approved. Files are not attached: put a link in the text. '
      + 'Sent once; when the outcome is unclear, read the chat before sending again.',
    inputSchema: { type: 'object', properties: { chat_id: CHAT_ID, text: TEXT }, required: ['chat_id', 'text'], additionalProperties: false },
    async run(args: { chat_id: string; text: string }, h) {
      const { data } = await graph(h, {
        method: 'POST',
        path: await chatMessages(h, args.chat_id),
        json: { body: messageBody(args.text) },
        write: true,
        errors: NO_CHAT,
      });
      return compact({ sent: true, chatId: args.chat_id, messageId: data?.id, createdDateTime: data?.createdDateTime, webUrl: data?.webUrl });
    },
  },
  {
    name: 'list_channels',
    kind: 'read',
    title: 'List Teams teams and channels',
    description: 'Lists the teams the person is in or, with team_id, the channels of one of them: id, name and description. Pass nextCursor back as cursor for more.',
    inputSchema: {
      type: 'object',
      properties: { team_id: { ...TEAM_ID, description: 'List the channels of this team; without it, the teams.' }, cursor: CURSOR },
      additionalProperties: false,
    },
    async run(args: { team_id?: string; cursor?: string }, h) {
      requireChannels(h);
      const state = h.cursor(args.cursor);
      const team = state ? cursorText(state, 't', TEAM) : args.team_id;
      return listPage(h, {
        path: team ? graphPath('teams', team, 'channels') : graphPath('me', 'joinedTeams'),
        // The list of teams takes no options.
        query: team ? queryText({ $select: 'id,displayName,description,membershipType,webUrl' }) : '',
        state,
        ...(team ? { keep: { t: team } } : {}),
        errors: NO_CHANNEL,
        key: team ? 'channels' : 'teams',
        row: (item) => compact({
          id: item?.id,
          displayName: text(item?.displayName, 200),
          description: text(item?.description, 300),
          membershipType: item?.membershipType !== 'standard' ? item?.membershipType : undefined,
          isArchived: item?.isArchived === true ? true : undefined,
          webUrl: item?.webUrl,
        }),
      });
    },
  },
  {
    name: 'list_channel_messages',
    kind: 'read',
    title: 'Read a Teams channel',
    description:
      'Returns the posts of a Teams channel, those with the latest activity first, each with its newest replies; with message_id, the replies of '
      + 'that one post. Pass nextCursor back as cursor for older ones.',
    inputSchema: {
      type: 'object',
      properties: {
        team_id: TEAM_ID,
        channel_id: CHANNEL_ID,
        message_id: { type: 'string', pattern: MESSAGE, description: 'A post\'s id: returns its replies.' },
        max_results: { type: 'integer', minimum: 1, maximum: 20, default: 10, description: 'Posts per page, 1 to 20 (default 10).' },
        cursor: CURSOR,
      },
      required: ['team_id', 'channel_id'],
      additionalProperties: false,
    },
    async run(args: { team_id: string; channel_id: string; message_id?: string; max_results: number; cursor?: string }, h) {
      requireChannels(h);
      const state = h.cursor(args.cursor);
      const post = state ? cursorText(state, 'm', MESSAGE) : args.message_id;
      const max = cursorNumber(state, 'n', args.max_results, 1, 20);
      const channel = ['teams', args.team_id, 'channels', args.channel_id, 'messages'];
      return listPage(h, {
        path: post ? graphPath(...channel, post, 'replies') : graphPath(...channel),
        query: post ? queryText({ $top: max }) : queryText({ $top: max, $expand: 'replies' }),
        state,
        keep: { n: max, ...(post ? { m: post } : {}) },
        errors: NO_CHANNEL,
        key: post ? 'replies' : 'messages',
        pages: 3,
        row: post ? (message) => trimMessage(message) : trimPost,
      });
    },
  },
  {
    name: 'send_channel_message',
    kind: 'create',
    check: 'list_channel_messages',
    title: 'Post in a Teams channel',
    description:
      'Posts a message in a Teams channel as the person or, with reply_to_message_id, answers a post there. Everyone in the channel sees it: send only '
      + 'what was approved. Files are not attached: put a link in the text. Sent once; when the outcome is unclear, read the channel first.',
    inputSchema: {
      type: 'object',
      properties: {
        team_id: TEAM_ID,
        channel_id: CHANNEL_ID,
        text: TEXT,
        subject: { type: 'string', minLength: 1, maxLength: 255, description: 'A headline for a new post.' },
        reply_to_message_id: { type: 'string', pattern: MESSAGE, description: 'Answer this post (its id from list_channel_messages).' },
      },
      required: ['team_id', 'channel_id', 'text'],
      additionalProperties: false,
    },
    async run(args: { team_id: string; channel_id: string; text: string; subject?: string; reply_to_message_id?: string }, h) {
      requireChannels(h);
      if (args.subject !== undefined && args.reply_to_message_id !== undefined) throw new ToolFailure('A reply has no subject of its own: leave subject out. Nothing was sent.');
      const channel = ['teams', args.team_id, 'channels', args.channel_id, 'messages'];
      const { data } = await graph(h, {
        method: 'POST',
        path: args.reply_to_message_id !== undefined ? graphPath(...channel, args.reply_to_message_id, 'replies') : graphPath(...channel),
        json: { ...(args.subject !== undefined ? { subject: args.subject } : {}), body: messageBody(args.text) },
        write: true,
        errors: NO_CHANNEL,
      });
      return compact({ sent: true, messageId: data?.id, replyToId: data?.replyToId, createdDateTime: data?.createdDateTime, webUrl: data?.webUrl });
    },
  },
];
