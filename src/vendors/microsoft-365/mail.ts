import { formatNumber, jsonSize, OutcomeUnknown, ToolFailure, truncate, type ToolDefinition, type ToolHelpers } from '../../core/index.js';
import { fitDocument, holdsNoText, MAX_DOCUMENT_BYTES, memorySource, notText, readDocument, SHEET } from './documents.js';
import {
  compact,
  cursorText,
  errorDetails,
  fitTextPart,
  graph,
  graphPath,
  listPage,
  queryText,
  requirePart,
  text,
} from './graph.js';
import { htmlToText, people, person, recipients, textToHtml, type Recipient } from './text.js';
import { formatUtc, parseTime, TIME_PATTERN, toInstant } from './time.js';

// Outlook mail: finding and reading messages and their attachments, drafts,
// sending and replying, folders and the read mark.

type Schema = ToolDefinition['inputSchema'];

/** Outlook's ids, and the well-known folder names. Nothing in them can change a path. */
const ID = '^[A-Za-z0-9_=+/-]{1,1024}$';
/** Ids that stay the same when a message moves to another folder or a draft is sent. */
const LASTING_IDS = 'IdType="ImmutableId"';
const AS_TEXT = `${LASTING_IDS}, outlook.body-content-type="text"`;
const AS_HTML = `${LASTING_IDS}, outlook.body-content-type="html"`;
const ROW = 'id,conversationId,subject,from,toRecipients,receivedDateTime,isRead,isDraft,hasAttachments,importance,bodyPreview';
const MESSAGE = 'id,conversationId,subject,from,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,isRead,isDraft,'
  + 'hasAttachments,importance,categories,flag,parentFolderId,webLink';
/** The matches of a search read at once when more than the search decides which are shown. */
const FILTERED_PAGE = 100;
const MAX_LISTED_ATTACHMENTS = 25;
/** The most room the fields besides the body take in a message's result. */
const REST_BYTES = 16 * 1024;
/** Graph takes at most 20 requests in one batch. */
const MAX_BATCH = 20;
const NO_MESSAGE = { 404: 'Outlook found no message with that id' };

const MESSAGE_ID: Schema = { type: 'string', pattern: ID, description: 'The message id, from list_mail_messages.' };
const MESSAGE_IDS: Schema = {
  type: 'array',
  items: { type: 'string', pattern: ID },
  minItems: 1,
  maxItems: MAX_BATCH,
  uniqueItems: true,
  description: `Message ids, from list_mail_messages (1 to ${MAX_BATCH}).`,
};
const FOLDER: Schema = {
  type: 'string',
  pattern: ID,
  description: 'inbox, sentitems, drafts, archive, deleteditems, junkemail, or a folder id from list_mail_folders.',
};
const ADDRESSES: Schema = {
  type: 'array',
  items: { type: 'string', minLength: 3, maxLength: 320, pattern: '^[^\\r\\n]*@[^\\r\\n]*$' },
  maxItems: 100,
  uniqueItems: true,
};
const MAIL_FIELDS: Record<string, Schema> = {
  to: { ...ADDRESSES, description: 'Recipients, as "name@example.com" or "Name <name@example.com>". A reply goes to the sender when left out.' },
  cc: { ...ADDRESSES, description: 'Copy recipients.' },
  bcc: { ...ADDRESSES, description: 'Blind copy recipients.' },
  subject: { type: 'string', maxLength: 255, pattern: '^[^\\r\\n]*$', description: 'The subject. A reply keeps the original one when left out.' },
  body: { type: 'string', maxLength: 500_000, description: 'The message as plain text; line breaks are kept.' },
  html_body: { type: 'string', maxLength: 1_000_000, description: 'The message as HTML, instead of body.' },
  reply_to_message_id: { type: 'string', pattern: ID, description: 'Answer this message: the mail joins its conversation, with the original quoted below.' },
  reply_all: { type: 'boolean', default: false, description: 'With reply_to_message_id: answer everyone on the message, not only the sender (default false). to, cc and bcc then add people.' },
};

interface MailArgs {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  html_body?: string;
  reply_to_message_id?: string;
  reply_all: boolean;
}

/** An instant for a filter, from a date (its start in UTC) or a time. */
function instant(value: string | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = parseTime(value);
  if (!parsed) throw new ToolFailure(`${field} is not a date or a time such as 2026-12-01 or 2026-12-01T09:00:00Z. Nothing was sent.`);
  return toInstant(parsed, 'UTC');
}

/**
 * A page of a search with the ids that last. Outlook ignores LASTING_IDS in a search: the ids it gives there are others than the same messages have in a
 * list, and stop working once a message moves. Where it does not translate them, the page keeps them.
 */
async function withLastingIds(h: ToolHelpers, page: Record<string, unknown>): Promise<Record<string, unknown>> {
  const messages = page['messages'] as Array<Record<string, unknown>>;
  if (!messages.length) return page;
  try {
    const { data } = await graph(h, {
      method: 'POST',
      path: graphPath('me', 'translateExchangeIds'),
      json: { inputIds: messages.map((message) => message['id']), sourceIdType: 'restId', targetIdType: 'restImmutableEntryId' },
      // A question sent by POST: it changes nothing.
      safe: true,
    });
    const lasting = new Map<unknown, unknown>((Array.isArray(data?.value) ? data.value : []).map((one: any) => [one?.sourceId, one?.targetId]));
    return { ...page, messages: messages.map((message) => ({ ...message, id: lasting.get(message['id']) || message['id'] })) };
  } catch (error) {
    if (error instanceof ToolFailure) return page;
    throw error;
  }
}

function trimRow(message: any): Record<string, unknown> {
  const to: unknown[] = Array.isArray(message?.toRecipients) ? message.toRecipients : [];
  return compact({
    id: message?.id,
    conversationId: message?.conversationId,
    subject: text(message?.subject, 300),
    from: text(person(message?.from), 300),
    to: people(to, 5),
    toCount: to.length > 5 ? to.length : undefined,
    receivedDateTime: message?.receivedDateTime,
    isRead: message?.isRead,
    isDraft: message?.isDraft === true ? true : undefined,
    hasAttachments: message?.hasAttachments === true ? true : undefined,
    importance: message?.importance !== 'normal' ? message?.importance : undefined,
    preview: text(message?.bodyPreview, 255),
  });
}

/** file (bytes), message (a mail, event or contact attached whole) or link (a file in OneDrive or SharePoint). */
function attachmentKind(attachment: any): string {
  const type = String(attachment?.['@odata.type'] ?? '');
  return type.endsWith('itemAttachment') ? 'message' : type.endsWith('referenceAttachment') ? 'link' : 'file';
}

function trimAttachment(attachment: any): Record<string, unknown> {
  return compact({
    id: attachment?.id,
    name: text(attachment?.name, 300),
    kind: attachmentKind(attachment),
    contentType: attachment?.contentType,
    size: attachment?.size,
    isInline: attachment?.isInline === true ? true : undefined,
  });
}

/** A message's body as the text or HTML asked for: Outlook converts it, and HTML that still comes is made readable here. */
function bodyOf(body: any, wanted: 'text' | 'html'): { body: string; bodyType: string } {
  const content = typeof body?.content === 'string' ? body.content : '';
  if (wanted === 'html') return { body: content, bodyType: body?.contentType === 'text' ? 'text' : 'html' };
  return { body: (body?.contentType === 'html' ? htmlToText(content) : content.replace(/\r\n?/g, '\n')).trim(), bodyType: 'text' };
}

/** The attachments of a message, or a note when they could not be read: the message itself still comes back. */
async function attachmentsOf(h: ToolHelpers, messageId: string): Promise<{ list: Array<Record<string, unknown>>; note?: string }> {
  try {
    const { data } = await graph(h, {
      path: `${graphPath('me', 'messages', messageId, 'attachments')}?${queryText({ $select: 'id,name,contentType,size,isInline' })}`,
      headers: { prefer: LASTING_IDS },
    });
    return { list: (Array.isArray(data?.value) ? data.value : []).map(trimAttachment) };
  } catch (error) {
    if (error instanceof ToolFailure) return { list: [], note: `The attachments could not be listed. ${error.message}` };
    throw error;
  }
}

function checkContent(args: MailArgs): void {
  if (args.body !== undefined && args.html_body !== undefined) throw new ToolFailure('Give body or html_body, not both. Nothing was sent.');
  if (args.reply_all && !args.reply_to_message_id) throw new ToolFailure('reply_all goes with reply_to_message_id: the message to answer. Nothing was sent.');
}

const PEOPLE_FIELDS = ['toRecipients', 'ccRecipients', 'bccRecipients'] as const;
type People = Partial<Record<(typeof PEOPLE_FIELDS)[number], Recipient[]>>;

/** The addresses given, as Graph's fields; only those given, so a reply keeps the others Outlook set. */
function addressed(args: MailArgs): People {
  const to = recipients(args.to, 'to');
  const cc = recipients(args.cc, 'cc');
  const bcc = recipients(args.bcc, 'bcc');
  return { ...(to ? { toRecipients: to } : {}), ...(cc ? { ccRecipients: cc } : {}), ...(bcc ? { bccRecipients: bcc } : {}) };
}

/** The people given beside those Outlook put on a reply to everyone: a list sent replaces the whole list, so it goes with everyone on it. */
function besideEveryone(given: People, draft: any): People {
  const listed = (field: (typeof PEOPLE_FIELDS)[number]): any[] => (Array.isArray(draft?.[field]) ? draft[field] : []);
  const key = (one: any): string => String(one?.emailAddress?.address).toLowerCase();
  const there = new Set(PEOPLE_FIELDS.flatMap(listed).map(key));
  const joined: People = {};
  for (const field of PEOPLE_FIELDS) {
    const more = given[field]?.filter((one) => !there.has(key(one)));
    if (more?.length) joined[field] = [...listed(field), ...more];
  }
  return joined;
}

/** A new mail as Graph's message. */
function newMessage(args: MailArgs): Record<string, unknown> {
  return {
    subject: args.subject ?? '',
    body: args.html_body !== undefined ? { contentType: 'html', content: args.html_body } : { contentType: 'text', content: args.body ?? '' },
    ...addressed(args),
  };
}

/**
 * The text of a reply above the original that Outlook quoted in its draft.
 * Graph's own `comment` parameter would do this in one step, but its
 * documentation does not say what becomes of line breaks and "<" in it.
 */
function aboveQuote(args: MailArgs, draft: any): { contentType: string; content: string } {
  const quoted = typeof draft?.content === 'string' ? draft.content : '';
  if (draft?.contentType === 'text' && args.html_body === undefined) return { contentType: 'text', content: `${args.body ?? ''}\n\n${quoted}` };
  const inner = args.html_body === undefined ? undefined : /<body[^>]*>([\s\S]*)<\/body>/i.exec(args.html_body)?.[1] ?? args.html_body;
  const reply = `<div>${inner ?? textToHtml(args.body ?? '')}</div><br>`;
  const history = draft?.contentType === 'text' ? `<div>${textToHtml(quoted)}</div>` : quoted;
  const start = /<body[^>]*>/i.exec(history);
  const at = start ? start.index + start[0].length : 0;
  return { contentType: 'html', content: `${history.slice(0, at)}${reply}${history.slice(at)}` };
}

/** A failure of one step of a reply, ending with what the steps before it left in the mailbox. */
function leftBehind(error: unknown, left: string): unknown {
  // The general sentence stands at the end, or before the one that says when to try again.
  const words = (message: string): string => `${message.replace(/ Nothing was changed\.(?=$| Retry after | Wait a while )/, '')} ${left}`;
  if (error instanceof ToolFailure) return new ToolFailure(words(error.message), error.details);
  if (error instanceof OutcomeUnknown) return new OutcomeUnknown(words(error.message));
  return error;
}

/**
 * A reply saved as a draft: Outlook makes it (recipients, subject, the
 * original quoted), then the text goes above the quote. `sending` words the
 * failures for a reply that was meant to go out.
 */
async function replyDraft(h: ToolHelpers, args: MailArgs, sending: boolean): Promise<any> {
  const fields = addressed(args);
  const headers = { prefer: AS_HTML };
  const failed = sending ? 'Nothing was sent. ' : '';
  let draft: any;
  try {
    ({ data: draft } = await graph(h, {
      method: 'POST',
      path: graphPath('me', 'messages', args.reply_to_message_id as string, args.reply_all ? 'createReplyAll' : 'createReply'),
      headers,
      json: {},
      write: !sending,
      errors: { 404: 'Outlook found no message with that id to reply to' },
    }));
  } catch (error) {
    throw sending ? leftBehind(error, 'Nothing was sent.') : error;
  }
  if (typeof draft?.id !== 'string') throw new ToolFailure(`${failed}Outlook answered without the reply it made: look in the folder "drafts".`);
  try {
    const { data } = await graph(h, {
      method: 'PATCH',
      path: graphPath('me', 'messages', draft.id),
      headers,
      json: { ...(args.reply_all ? besideEveryone(fields, draft) : fields), ...(args.subject !== undefined ? { subject: args.subject } : {}), body: aboveQuote(args, draft.body) },
    });
    return { ...draft, ...data, id: draft.id };
  } catch (error) {
    throw leftBehind(error, `${failed}The reply is in Drafts with the id ${draft.id}, perhaps without its text.`);
  }
}

function sentTo(message: any): Record<string, unknown> {
  return compact({
    to: people(message?.toRecipients, 50),
    cc: people(message?.ccRecipients, 50),
    bcc: people(message?.bccRecipients, 50),
    subject: text(message?.subject, 300),
  });
}

/** One change to several messages in one request, and what Outlook answered for each. */
async function changeEach(h: ToolHelpers, ids: string[], change: (id: string) => { method: string; path: string; body: unknown }): Promise<{ done: string[]; failed: Array<Record<string, unknown>> }> {
  const { data } = await graph(h, {
    method: 'POST',
    path: '/v1.0/$batch',
    headers: { prefer: LASTING_IDS },
    json: {
      requests: ids.map((id, index) => {
        const { method, path, body } = change(id);
        return { id: String(index), method, url: path, headers: { 'Content-Type': 'application/json', Prefer: LASTING_IDS }, body };
      }),
    },
    write: true,
  });
  const answers = new Map<string, any>((Array.isArray(data?.responses) ? data.responses : []).map((answer: any) => [String(answer?.id), answer]));
  const done: string[] = [];
  const failed: Array<Record<string, unknown>> = [];
  ids.forEach((id, index) => {
    const answer = answers.get(String(index));
    const status = Number(answer?.status);
    if (status >= 200 && status < 300) {
      done.push(typeof answer?.body?.id === 'string' ? answer.body.id : id);
      return;
    }
    const wait = Number(answer?.headers?.['Retry-After'] ?? answer?.headers?.['retry-after']);
    failed.push(compact({
      id,
      status: Number.isFinite(status) ? status : undefined,
      error: text(answer?.body?.error?.message, 300) ?? errorDetails(answer?.body) ?? 'Outlook gave no answer for it',
      retryAfter: Number.isFinite(wait) ? wait : undefined,
    }));
  });
  if (!done.length) {
    const first = failed[0];
    throw new ToolFailure(
      `Outlook changed none of the messages: ${String(first?.['error'] ?? 'no answer').replace(/\.$/, '')}. Nothing was changed.`,
      compact({ status: first?.['status'], retryAfter: first?.['retryAfter'] }),
    );
  }
  return { done, failed };
}

export const mailTools: ToolDefinition[] = [
  {
    name: 'list_mail_messages',
    kind: 'read',
    title: 'List Outlook mail',
    description:
      'Lists messages of the mailbox, newest first: id, conversation, sender, recipients, subject, time, a preview, and whether each is read. '
      + 'Give folder "inbox" with unread_only for new mail, conversation_id for one conversation, or query to search. '
      + 'Without folder it covers the whole mailbox, Sent Items, Drafts and Deleted Items included. Pass nextCursor back as cursor for more; it keeps the filters.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: FOLDER,
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description: 'An Outlook search: words, or terms such as from:alice, to:bob, subject:"quarterly report", body:invoice, hasAttachments:true, '
            + 'joined with AND, OR and NOT in capitals.',
        },
        unread_only: { type: 'boolean', default: false, description: 'Only unread messages (default false).' },
        received_after: { type: 'string', pattern: TIME_PATTERN, description: 'Only messages received at or after this time, e.g. 2026-12-01T09:00:00+03:00 (UTC without an offset).' },
        received_before: { type: 'string', pattern: TIME_PATTERN, description: 'Only messages received before this time.' },
        conversation_id: { type: 'string', pattern: ID, description: 'Only the messages of this conversation (conversationId of a message).' },
        max_results: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Messages per page, 1 to 50 (default 20).' },
        cursor: { type: 'string', description: 'nextCursor from the previous result.' },
      },
      additionalProperties: false,
    },
    async run(args: {
      folder?: string; query?: string; unread_only: boolean; received_after?: string; received_before?: string;
      conversation_id?: string; max_results: number; cursor?: string;
    }, h) {
      requirePart(h, 'mail');
      const state = h.cursor(args.cursor);
      const folder = state ? cursorText(state, 'f', ID) : args.folder;
      // A search takes no filter: what else was asked is checked here, on each of its pages. The cursor keeps it.
      const checks = state
        ? { unread: state['u'] === 1, after: state['a'], before: state['b'], conversation: state['c'], max: state['n'] }
        : {
          unread: args.unread_only,
          after: instant(args.received_after, 'received_after'),
          before: instant(args.received_before, 'received_before'),
          conversation: args.conversation_id,
          max: args.max_results,
        };
      const after = typeof checks.after === 'number' ? checks.after : undefined;
      const before = typeof checks.before === 'number' ? checks.before : undefined;
      const conversation = typeof checks.conversation === 'string' ? checks.conversation : undefined;
      const checked = checks.unread || after !== undefined || before !== undefined || conversation !== undefined;
      const searched = state ? state['s'] === 1 : args.query !== undefined;
      let query: string;
      if (args.query !== undefined) {
        const search = `"${args.query.replace(/[\r\n]+/g, ' ').replace(/(["\\])/g, '\\$1')}"`;
        query = queryText({ $search: search, $top: checked ? FILTERED_PAGE : args.max_results, $select: ROW });
      } else {
        const filters = [
          // Outlook sorts a filtered list only by what its filter starts with.
          `receivedDateTime ge ${formatUtc(after ?? Date.UTC(1900, 0, 1))}`,
          ...(before !== undefined ? [`receivedDateTime lt ${formatUtc(before)}`] : []),
          ...(checks.unread ? ['isRead eq false'] : []),
          ...(conversation !== undefined ? [`conversationId eq '${conversation}'`] : []),
        ];
        query = queryText({
          $filter: checked ? filters.join(' and ') : undefined,
          $orderby: 'receivedDateTime desc',
          $top: args.max_results,
          $select: ROW,
        });
      }
      const timeOf = (message: any): number => Date.parse(message?.receivedDateTime);
      const page = await listPage(h, {
        path: folder ? graphPath('me', 'mailFolders', folder, 'messages') : graphPath('me', 'messages'),
        query,
        state,
        keep: {
          ...(folder ? { f: folder } : {}),
          ...(checks.unread ? { u: 1 } : {}),
          ...(after !== undefined ? { a: after } : {}),
          ...(before !== undefined ? { b: before } : {}),
          ...(conversation !== undefined ? { c: conversation } : {}),
          ...(typeof checks.max === 'number' ? { n: checks.max } : {}),
          ...(searched ? { s: 1 } : {}),
        },
        headers: { prefer: LASTING_IDS },
        errors: folder ? { 404: 'Outlook found no such folder: use a well-known name such as inbox, or an id from list_mail_folders' } : {},
        key: 'messages',
        max: typeof checks.max === 'number' ? checks.max : 50,
        // A search whose matches are checked here may find few on a page.
        pages: 3,
        row: (message) => {
          if (checks.unread && message?.isRead !== false) return undefined;
          if (conversation !== undefined && message?.conversationId !== conversation) return undefined;
          if (after !== undefined && !(timeOf(message) >= after)) return undefined;
          if (before !== undefined && !(timeOf(message) < before)) return undefined;
          return trimRow(message);
        },
        // Both lists come newest first, so nothing after an older message can match.
        last: (message) => after !== undefined && timeOf(message) < after,
      });
      return searched ? withLastingIds(h, page) : page;
    },
  },
  {
    name: 'get_mail_message',
    kind: 'read',
    title: 'Read an Outlook message',
    description:
      'Reads one message: sender, recipients, subject, times, the body as text and its attachments with their ids. unique_body leaves out the '
      + 'earlier mail quoted below a reply. A long body comes in parts: when nextContentOffset is set, call again with content_offset set to '
      + 'it. Reading a message does not mark it read; mark_mail_as_read does.',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: MESSAGE_ID,
        body_format: { type: 'string', enum: ['text', 'html'], default: 'text', description: 'text (default) or html.' },
        unique_body: { type: 'boolean', default: false, description: 'Only what this message adds to its conversation, without the quoted mail (default false).' },
        content_offset: { type: 'integer', minimum: 0, default: 0, description: 'Where to start reading the body: 0, or nextContentOffset from the previous result.' },
      },
      required: ['message_id'],
      additionalProperties: false,
    },
    async run(args: { message_id: string; body_format: 'text' | 'html'; unique_body: boolean; content_offset: number }, h) {
      requirePart(h, 'mail');
      const field = args.unique_body ? 'uniqueBody' : 'body';
      const { data } = await graph(h, {
        path: `${graphPath('me', 'messages', args.message_id)}?${queryText({ $select: `${MESSAGE},${field}` })}`,
        headers: { prefer: args.body_format === 'html' ? AS_HTML : AS_TEXT },
        errors: NO_MESSAGE,
      });
      const { body, bodyType } = bodyOf(data?.[field], args.body_format);
      // Pictures inside the body are no "attachments" to Outlook, but the body names them (cid:).
      const attachments = args.content_offset === 0 && (data?.hasAttachments === true || body.includes('cid:'))
        ? await attachmentsOf(h, args.message_id)
        : { list: [] };
      const count = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
      const build = (most: number) => (part: string, next: number | undefined): Record<string, unknown> => compact({
        ...trimRow({ ...data, bodyPreview: undefined, toRecipients: undefined }),
        to: people(data?.toRecipients, most)?.map((name) => truncate(name, 150)),
        toCount: count(data?.toRecipients) > most ? count(data?.toRecipients) : undefined,
        cc: people(data?.ccRecipients, most)?.map((name) => truncate(name, 150)),
        ccCount: count(data?.ccRecipients) > most ? count(data?.ccRecipients) : undefined,
        bcc: people(data?.bccRecipients, most)?.map((name) => truncate(name, 150)),
        replyTo: people(data?.replyTo, 3)?.map((name) => truncate(name, 150)),
        sentDateTime: data?.sentDateTime,
        categories: Array.isArray(data?.categories) && data.categories.length ? data.categories.slice(0, 10).map((name: unknown) => truncate(String(name), 60)) : undefined,
        flag: data?.flag?.flagStatus !== 'notFlagged' ? data?.flag?.flagStatus : undefined,
        parentFolderId: data?.parentFolderId,
        webLink: data?.webLink,
        attachments: attachments.list.length ? attachments.list.slice(0, most > 3 ? MAX_LISTED_ATTACHMENTS : 5) : undefined,
        attachmentCount: attachments.list.length || undefined,
        attachmentsNote: attachments.note,
        bodyType,
        bodyLength: body.length,
        body: part,
        nextContentOffset: next,
      });
      // A mail to hundreds of people still leaves the body its room.
      const most = [40, 10, 3].find((size) => jsonSize(build(size)('', body.length)) <= REST_BYTES) ?? 3;
      return fitTextPart(body, args.content_offset, build(most));
    },
  },
  {
    name: 'get_mail_attachment',
    kind: 'read',
    title: 'Read an Outlook attachment',
    description:
      'Reads one attachment of a message. format text (default) gives the text of a Word, Excel or PowerPoint file, a text file or an attached '
      + 'message; format file hands the file itself to the host, for a PDF or a picture. A long text comes in parts, with nextContentOffset.',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: MESSAGE_ID,
        attachment_id: { type: 'string', pattern: ID, description: 'The attachment id, from get_mail_message.' },
        format: { type: 'string', enum: ['text', 'file'], default: 'text', description: 'text (default), or file for the file itself.' },
        sheet: SHEET,
        content_offset: { type: 'integer', minimum: 0, default: 0, description: 'Where to start reading the text: 0, or nextContentOffset from the previous result.' },
      },
      required: ['message_id', 'attachment_id'],
      additionalProperties: false,
    },
    async run(args: { message_id: string; attachment_id: string; format: 'text' | 'file'; sheet?: string; content_offset: number }, h) {
      requirePart(h, 'mail');
      const limit = h.fileLimit();
      if (args.format === 'file' && limit === null) {
        throw new ToolFailure('This host takes no files, so the attachment cannot be handed over: read it with format text, or open the message in Outlook with its webLink.');
      }
      const path = graphPath('me', 'messages', args.message_id, 'attachments', args.attachment_id);
      const errors = { 404: 'Outlook found no such attachment: take both ids from get_mail_message' };
      const { data: attachment } = await graph(h, {
        path: `${path}?${queryText({ $select: 'id,name,contentType,size,isInline' })}`,
        headers: { prefer: LASTING_IDS },
        errors,
      });
      const kind = attachmentKind(attachment);
      const details = trimAttachment(attachment);
      if (kind === 'link') {
        return { ...details, note: 'This attachment is a link to a file in OneDrive or SharePoint, not a copy of it: its address is in the message body (body_format html).' };
      }
      if (kind === 'message' && args.format === 'text') {
        const { data } = await graph(h, {
          path: `${path}?${queryText({ $expand: 'microsoft.graph.itemattachment/item' })}`,
          headers: { prefer: AS_TEXT },
          errors,
        });
        const item = data?.item;
        const { body } = bodyOf(item?.body, 'text');
        return fitTextPart(body, args.content_offset, (part, next) => compact({
          ...details,
          subject: text(item?.subject, 300),
          from: text(person(item?.from ?? item?.organizer), 300),
          to: people(item?.toRecipients, 20),
          receivedDateTime: item?.receivedDateTime,
          text: part,
          nextContentOffset: next,
        }));
      }
      const name = typeof attachment?.name === 'string' && attachment.name ? attachment.name : 'attachment';
      const mimeType = typeof attachment?.contentType === 'string' ? attachment.contentType : undefined;
      const noText = { ...details, note: notText(name, 'format file hands it to the host as a file, where the host takes files') };
      if (args.format === 'text' && holdsNoText({ name, ...(mimeType ? { mimeType } : {}) })) return noText;
      const most = args.format === 'file' ? limit as number : MAX_DOCUMENT_BYTES;
      const size = Number(attachment?.size);
      if (size > most) {
        throw new ToolFailure(`The attachment has ${formatNumber(size)} bytes, more than the ${formatNumber(most)} bytes read here: open the message in Outlook with its webLink.`);
      }
      const { data: bytes } = await graph(h, { path: `${path}/$value`, headers: { accept: '*/*' }, binary: true, maxBytes: most, errors });
      if (args.format === 'file') {
        const fileName = kind === 'message' && !/\.[A-Za-z0-9]{2,5}$/.test(name) ? `${name}.eml` : name;
        return { ...details, file: h.file({ name: fileName, mimeType: kind === 'message' ? 'message/rfc822' : mimeType ?? 'application/octet-stream', bytes }) };
      }
      const document = await readDocument(memorySource(bytes), { name, ...(mimeType ? { mimeType } : {}) }, { offset: args.content_offset, ...(args.sheet ? { sheet: args.sheet } : {}) });
      return document ? fitDocument(document, args.content_offset, details) : noText;
    },
  },
  {
    name: 'list_mail_folders',
    kind: 'read',
    title: 'List Outlook mail folders',
    description:
      'Lists the mail folders with their ids and their numbers of messages and unread ones: the top level, or the folders inside one given as '
      + 'folder. Pass nextCursor back as cursor for more.',
    inputSchema: {
      type: 'object',
      properties: { folder: { ...FOLDER, description: `List the folders inside this one: ${FOLDER.description}` }, cursor: { type: 'string', description: 'nextCursor from the previous result.' } },
      additionalProperties: false,
    },
    async run(args: { folder?: string; cursor?: string }, h) {
      requirePart(h, 'mail');
      const state = h.cursor(args.cursor);
      const folder = state ? cursorText(state, 'f', ID) : args.folder;
      return listPage(h, {
        path: folder ? graphPath('me', 'mailFolders', folder, 'childFolders') : graphPath('me', 'mailFolders'),
        query: queryText({ $top: 100, $select: 'id,displayName,childFolderCount,unreadItemCount,totalItemCount' }),
        state,
        ...(folder ? { keep: { f: folder } } : {}),
        headers: { prefer: LASTING_IDS },
        errors: { 404: 'Outlook found no such folder' },
        key: 'folders',
        row: (item) => compact({
          id: item?.id,
          displayName: text(item?.displayName, 200),
          totalItemCount: item?.totalItemCount,
          unreadItemCount: item?.unreadItemCount,
          childFolderCount: item?.childFolderCount || undefined,
        }),
      });
    },
  },
  {
    name: 'create_mail_draft',
    kind: 'create',
    check: 'list_mail_messages',
    title: 'Save an Outlook draft',
    description:
      'Saves a mail as a draft in the mailbox without sending it: a new one, or with reply_to_message_id a reply that quotes the original. '
      + 'Send it later with send_mail_draft. Returns the draft\'s message id.',
    inputSchema: { type: 'object', properties: { ...MAIL_FIELDS }, additionalProperties: false },
    async run(args: MailArgs, h) {
      requirePart(h, 'mail');
      checkContent(args);
      let draft: any;
      if (args.reply_to_message_id) {
        draft = await replyDraft(h, args, false);
      } else {
        ({ data: draft } = await graph(h, { method: 'POST', path: graphPath('me', 'messages'), headers: { prefer: LASTING_IDS }, json: newMessage(args), write: true }));
      }
      return compact({ messageId: draft?.id, isDraft: true, conversationId: draft?.conversationId, ...sentTo(draft), webLink: draft?.webLink });
    },
  },
  {
    name: 'send_mail_draft',
    kind: 'create',
    check: 'list_mail_messages',
    title: 'Send an Outlook draft',
    description: 'Sends a saved draft as it is, from the mailbox. It cannot be called back: send only what was approved. Returns who it went to and its subject.',
    inputSchema: {
      type: 'object',
      properties: { message_id: { type: 'string', pattern: ID, description: 'The draft\'s message id, from create_mail_draft, or list_mail_messages with folder "drafts".' } },
      required: ['message_id'],
      additionalProperties: false,
    },
    async run(args: { message_id: string }, h) {
      requirePart(h, 'mail');
      const path = graphPath('me', 'messages', args.message_id);
      const { data: draft } = await graph(h, {
        path: `${path}?${queryText({ $select: 'id,conversationId,subject,toRecipients,ccRecipients,bccRecipients,isDraft' })}`,
        headers: { prefer: LASTING_IDS },
        errors: { 404: 'Outlook found no draft with that id' },
      });
      if (draft?.isDraft !== true) throw new ToolFailure('That message is not a draft: it was sent or received already. Nothing was sent.');
      if (![draft.toRecipients, draft.ccRecipients, draft.bccRecipients].some((list) => Array.isArray(list) && list.length)) {
        throw new ToolFailure('The draft has no recipient yet: save it again with to. Nothing was sent.');
      }
      await graph(h, { method: 'POST', path: `${path}/send`, headers: { prefer: LASTING_IDS }, write: true });
      return compact({ sent: true, messageId: args.message_id, conversationId: draft.conversationId, ...sentTo(draft) });
    },
  },
  {
    name: 'send_mail',
    kind: 'create',
    check: 'list_mail_messages',
    title: 'Send an Outlook mail',
    description:
      'Sends a mail from the mailbox right away and keeps it in Sent Items. With reply_to_message_id it answers that message, the original quoted '
      + 'below; reply_all answers everyone on it. It cannot be called back: send only what was approved (create_mail_draft saves one for review). '
      + 'Files are not attached: put a link in the text. Sent once; when the outcome is unclear, look in the folder "sentitems" before sending again.',
    inputSchema: { type: 'object', properties: { ...MAIL_FIELDS }, additionalProperties: false },
    async run(args: MailArgs, h) {
      requirePart(h, 'mail');
      checkContent(args);
      if (args.body === undefined && args.html_body === undefined) throw new ToolFailure('Give body or html_body: the message is empty. Nothing was sent.');
      if (!args.reply_to_message_id) {
        const message = newMessage(args);
        if (!args.to?.length && !args.cc?.length && !args.bcc?.length) throw new ToolFailure('Give at least one recipient in to, cc or bcc. Nothing was sent.');
        await graph(h, { method: 'POST', path: graphPath('me', 'sendMail'), json: { message, saveToSentItems: true }, write: true });
        return { sent: true, ...sentTo(message), note: 'Outlook gives no id for a mail it sent: it is in the folder "sentitems".' };
      }
      const draft = await replyDraft(h, args, true);
      try {
        await graph(h, { method: 'POST', path: graphPath('me', 'messages', draft.id, 'send'), headers: { prefer: LASTING_IDS }, write: true });
      } catch (error) {
        throw leftBehind(error, `The reply is saved with the id ${draft.id}: while it is still in Drafts, it was not sent.`);
      }
      return compact({ sent: true, messageId: draft.id, conversationId: draft.conversationId, ...sentTo(draft) });
    },
  },
  {
    name: 'mark_mail_as_read',
    kind: 'update',
    check: 'get_mail_message',
    title: 'Mark Outlook mail read or unread',
    description: 'Marks messages as read (default) or, with read: false, as unread. Returns how many were changed, and which were not.',
    inputSchema: {
      type: 'object',
      properties: {
        message_ids: MESSAGE_IDS,
        read: { type: 'boolean', default: true, description: 'true (default) marks them read, false unread.' },
      },
      required: ['message_ids'],
      additionalProperties: false,
    },
    async run(args: { message_ids: string[]; read: boolean }, h) {
      requirePart(h, 'mail');
      const { done, failed } = await changeEach(h, args.message_ids, (id) => ({ method: 'PATCH', path: `/me/messages/${encodeURIComponent(id)}`, body: { isRead: args.read } }));
      return compact({ updated: done.length, read: args.read, failed: failed.length ? failed : undefined });
    },
  },
  {
    name: 'move_mail_messages',
    kind: 'update',
    check: 'get_mail_message',
    title: 'Move Outlook mail to a folder',
    description:
      'Moves messages to another folder: archive, one of the person\'s own folders, or deleteditems, which deletes them the way Outlook does '
      + '(they can be taken back from Deleted Items). Returns their ids there, and which were not moved.',
    inputSchema: {
      type: 'object',
      properties: { message_ids: MESSAGE_IDS, folder: { ...FOLDER, description: `Where to: ${FOLDER.description}` } },
      required: ['message_ids', 'folder'],
      additionalProperties: false,
    },
    async run(args: { message_ids: string[]; folder: string }, h) {
      requirePart(h, 'mail');
      const { done, failed } = await changeEach(h, args.message_ids, (id) => ({ method: 'POST', path: `/me/messages/${encodeURIComponent(id)}/move`, body: { destinationId: args.folder } }));
      return compact({ moved: done.length, folder: args.folder, messageIds: done, failed: failed.length ? failed : undefined });
    },
  },
];
