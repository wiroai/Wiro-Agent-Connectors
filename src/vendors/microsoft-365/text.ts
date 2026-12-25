import { ToolFailure } from '../../core/index.js';

// Text in and out of Outlook and Teams: HTML made readable, plain text made
// HTML, and mail addresses. The HTML reader is a copy of the Gmail
// connector's, with Teams' own elements (emoji, pictures) added and the line
// breaks of the HTML itself read as the spaces they are.

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', euro: '€', bull: '•', middot: '·',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,8});/g, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const code = entity[1] === 'x' || entity[1] === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** The most HTML htmlToText reads; text after it is left out. */
export const MAX_HTML_CHARS = 1_000_000;
/** Elements whose content is not text. */
const HIDDEN = new Set(['script', 'style', 'head', 'title']);
/** Closing tags that end a line. */
const BLOCKS = new Set(['p', 'div', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'table', 'ul', 'ol', 'section', 'article', 'header', 'footer', 'pre', 'codeblock']);

function isLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isNameChar(code: number): boolean {
  return isLetter(code) || (code >= 0x30 && code <= 0x39);
}

/** The tag name at `from` (lower case), or '' when none starts there. */
function tagName(html: string, from: number, end: number): string {
  let at = from;
  while (at < end && isNameChar(html.charCodeAt(at))) at++;
  return at > from && isLetter(html.charCodeAt(from)) ? html.slice(from, at).toLowerCase() : '';
}

/** Where the text after `</name>` starts, searching from `from`; -1 when the element is never closed. */
function afterClosing(html: string, from: number, name: string): number {
  let at = from;
  for (;;) {
    const open = html.indexOf('</', at);
    if (open === -1) return -1;
    const end = open + 2 + name.length;
    if (html.slice(open + 2, end).toLowerCase() === name && !isNameChar(html.charCodeAt(end))) {
      const close = html.indexOf('>', end);
      return close === -1 ? -1 : close + 1;
    }
    at = open + 2;
  }
}

/** An attribute's value from a tag, or undefined. */
function attribute(tag: string, name: 'href' | 'alt'): string | undefined {
  const pattern = name === 'href' ? /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i : /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
  const match = pattern.exec(tag);
  const value = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return value || undefined;
}

/**
 * Readable text from an HTML body: paragraphs and line breaks kept, links as
 * "text (url)", an emoji as itself, a picture as "[picture: its words]". One
 * pass from start to end, so its time grows with the length of the HTML only
 * (a message is anyone's input); an element left open at the end (a comment,
 * a tag, a script) ends the text there. It reads at most MAX_HTML_CHARS
 * characters.
 */
export function htmlToText(html: string): string {
  const source = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const pieces: string[] = [];
  let link: { href: string; at: number } | undefined;
  /** Whether a <pre> is open: only there is a line break of the HTML one of the text (Teams writes one after each <br>). */
  let pre = false;
  const between = (from: number, to?: number): string => (pre ? source.slice(from, to) : source.slice(from, to).replace(/[\t\n\r ]+/g, ' '));
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf('<', index);
    if (open === -1) {
      pieces.push(between(index));
      break;
    }
    if (open > index) pieces.push(between(index, open));
    const next = source.charCodeAt(open + 1);
    // As in browsers, a "<" before anything but a letter, "/", "!" or "?" is text.
    if (!isLetter(next) && next !== 0x2f && next !== 0x21 && next !== 0x3f) {
      pieces.push('<');
      index = open + 1;
      continue;
    }
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open + 4);
      if (end === -1) break;
      index = end + 3;
      continue;
    }
    const close = source.indexOf('>', open + 1);
    if (close === -1) break;
    index = close + 1;
    const closing = next === 0x2f;
    const name = tagName(source, closing ? open + 2 : open + 1, close);
    if (!name) continue;
    if (name === 'pre') pre = !closing;
    if (closing) {
      if (name === 'a' && link) {
        const words = pieces.slice(link.at).join('').trim();
        const { href } = link;
        pieces.length = link.at;
        pieces.push(!words || words === href || /^mailto:/i.test(href) ? words || href : `${words} (${href})`);
        link = undefined;
      } else if (BLOCKS.has(name)) {
        pieces.push('\n');
      }
      continue;
    }
    if (HIDDEN.has(name)) {
      const after = afterClosing(source, index, name);
      if (after === -1) break;
      index = after;
      continue;
    }
    if (name === 'br') pieces.push('\n');
    else if (name === 'li') pieces.push('- ');
    else if (name === 'a' || name === 'emoji' || name === 'img') {
      const tag = source.slice(open, Math.min(close, open + 2000));
      if (name === 'a') {
        const href = attribute(tag, 'href');
        if (href) link = { href, at: pieces.length };
      } else {
        const alt = attribute(tag, 'alt');
        if (name === 'emoji') pieces.push(alt ?? '');
        else pieces.push(alt && alt !== 'image' ? `[picture: ${alt}]` : '[picture]');
      }
    }
  }
  return decodeEntities(pieces.join(''))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A text for comparing: lower case and without accents, so "ayse" finds "Ayşe" and "istanbul" finds "İSTANBUL". */
function plain(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/ı/g, 'i') : '';
}

/** true when each word of a query is somewhere in the texts. */
export function hasWords(query: string, texts: unknown[]): boolean {
  const all = texts.map(plain).join('\n');
  return plain(query).split(/\s+/).every((word) => all.includes(word));
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A web address in plain text, without the punctuation that ends its sentence. */
const LINK = /(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}])/;

/** Plain text as HTML that looks the same: line breaks kept, web addresses made links, nothing read as markup. */
export function textToHtml(value: string): string {
  return value.split(LINK)
    .map((piece, index) => (index % 2 === 1 ? `<a href="${escapeHtml(piece)}">${escapeHtml(piece)}</a>` : escapeHtml(piece).replace(/\r\n?|\n/g, '<br>').replace(/ {2}/g, ' &nbsp;')))
    .join('');
}

const BARE_ADDRESS = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+$/;
const NAMED_ADDRESS = /^([^<>]*?)\s*<([^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+)>$/;

export interface Recipient {
  emailAddress: { address: string; name?: string };
}

/** "Name <a@example.com>" or "a@example.com" as Graph's recipient, or undefined when it is neither. */
export function recipient(value: string): Recipient | undefined {
  const trimmed = value.trim();
  if (BARE_ADDRESS.test(trimmed)) return { emailAddress: { address: trimmed } };
  const match = NAMED_ADDRESS.exec(trimmed);
  if (!match) return undefined;
  const name = (match[1] ?? '').trim().replace(/^"(.*)"$/, '$1').trim();
  return { emailAddress: { address: match[2] as string, ...(name ? { name } : {}) } };
}

/** The recipients of a field, or undefined when it was not given. A ToolFailure names the field with an address that is not one. */
export function recipients(list: string[] | undefined, field: string): Recipient[] | undefined {
  return list?.map((value) => {
    const item = recipient(value);
    if (!item) throw new ToolFailure(`${field} has an address that is not one: give "name@example.com" or "Name <name@example.com>". Nothing was sent.`);
    return item;
  });
}

/** A person as Outlook gives one ({ emailAddress: { name, address } }): "Name <a@example.com>", the address, or the name. */
export function person(value: any): string | undefined {
  const address = typeof value?.emailAddress?.address === 'string' ? value.emailAddress.address.trim() : '';
  const name = typeof value?.emailAddress?.name === 'string' ? value.emailAddress.name.trim() : '';
  if (!address) return name || undefined;
  return name && name.toLowerCase() !== address.toLowerCase() ? `${name} <${address}>` : address;
}

/** The people of a recipient list, at most `max`, as text. */
export function people(list: unknown, max: number): string[] | undefined {
  const names = (Array.isArray(list) ? list : []).map(person).filter((name): name is string => name !== undefined);
  return names.length ? names.slice(0, max) : undefined;
}
