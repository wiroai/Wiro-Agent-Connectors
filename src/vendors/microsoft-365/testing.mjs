// What this connector's tests share: a stand-in for Microsoft Graph that
// answers by method and path, and small Office files made on the spot.

import assert from 'node:assert/strict';
import { crc32, deflateRawSync } from 'node:zlib';
import { callTool, controlClock, fakeFetch, fixture, jsonResponse, loadModuleFor, makeContext } from '../../../tests/helpers.mjs';

export const GRAPH = 'https://graph.microsoft.com';
export const TOKEN = 'example-graph-access-token-0123456789';
/** A connection with every part. */
export const EVERYTHING = { mail: 'on', calendar: 'on', files: 'all', teams: 'all' };

export const fx = (name) => fixture(import.meta.url, name);

/** A value of the sandboxed module as one of this file's own. */
export const plain = (value) => JSON.parse(JSON.stringify(value));

/** Graph's error reply. */
export function graphError(status, code, message, headers = {}) {
  return jsonResponse(status, { error: { code, message, innerError: { date: '2026-12-24T09:00:00', 'request-id': '00000000-0000-4000-8000-000000000000' } } }, headers);
}

/**
 * The module with a stand-in for Graph. `routes` maps "GET /me/messages" (the
 * path below /v1.0, decoded) or "GET https://..." for another host to a JSON
 * value, a Response or a function of the request that returns one. `now` sets
 * the module's clock.
 */
export function setup(routes = {}, { parts = EVERYTHING, files, now, signal } = {}) {
  const { module, context } = loadModuleFor(import.meta.url);
  const advance = controlClock(context);
  if (now) advance(Date.parse(now) - Date.now());
  const fetch = fakeFetch((request) => {
    const inGraph = request.origin === GRAPH && request.path.startsWith('/v1.0/');
    const key = `${request.method} ${inGraph ? decodeURIComponent(request.path.slice('/v1.0'.length)) : request.origin + request.path}`;
    const route = routes[key];
    if (route === undefined) throw new Error(`the stand-in has no answer for ${key}`);
    const answer = typeof route === 'function' ? route(request) : route;
    return answer instanceof Response ? answer : jsonResponse(200, answer);
  });
  const { ctx, logs } = makeContext({ credentials: { access_token: TOKEN, ...parts }, accounts: null, fetch, ...(files ? { files } : {}), ...(signal ? { signal } : {}) });
  return {
    module,
    fetch,
    ctx,
    logs,
    /** Moves the module's clock on by so many milliseconds. */
    advance,
    /** Calls a tool and returns its payload with isError and the files handed back. */
    async call(name, args = {}) {
      const { payload, isError, text, files: handed } = await callTool(module, name, args, ctx);
      return { payload, isError, text, files: handed };
    },
    /** Calls a tool that must succeed and returns its payload. */
    async ok(name, args = {}) {
      const { payload, isError } = await callTool(module, name, args, ctx);
      assert.equal(isError, false, payload.error);
      return payload;
    },
    /** Calls a tool that must fail and returns its payload. */
    async fails(name, args = {}) {
      const { payload, isError } = await callTool(module, name, args, ctx);
      assert.equal(isError, true, `${name} should have failed: ${JSON.stringify(payload).slice(0, 300)}`);
      return payload;
    },
    /** The requests sent so far, as "GET /me/messages". */
    sent: () => fetch.calls.map((call) => `${call.method} ${call.origin === GRAPH ? decodeURIComponent(call.path.replace('/v1.0', '')) : call.origin + call.path}`),
  };
}

/** A cursor as anyone could write one. */
export function forgedCursor(tool, state) {
  return Buffer.from(JSON.stringify({ t: tool, ...state })).toString('base64url');
}

// --- Office files --------------------------------------------------------------

/**
 * A zip file of { name: text or bytes }, deflated unless `store` names the part.
 * { deflated, size } is compressed data as it stands, and the size it claims.
 */
export function zip(parts, { store = [], encrypted = false } = {}) {
  const local = [];
  const directory = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const { deflated, size = 0 } = content;
    const bytes = Buffer.from(deflated ? '' : content);
    const stored = store.includes(name);
    const data = deflated ?? (stored ? bytes : deflateRawSync(bytes));
    const path = Buffer.from(name);
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(encrypted ? 1 : 0, 2);
    fields.writeUInt16LE(stored ? 0 : 8, 4);
    fields.writeUInt32LE(crc32(bytes), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(deflated ? size : bytes.length, 18);
    fields.writeUInt16LE(path.length, 22);
    local.push(Buffer.from('PK\x03\x04', 'latin1'), fields, path, data);
    const place = Buffer.alloc(16);
    place.writeUInt32LE(offset, 12);
    directory.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), fields, place.subarray(2), path);
    offset += 30 + path.length + data.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, list, end]));
}

const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** A relationships part: { rId1: ["worksheet", "worksheets/sheet1.xml"] }. */
export function relations(entries) {
  const list = Object.entries(entries).map(([id, [type, target]]) => `<Relationship Id="${id}" Type="${RELATIONS}/${type}" Target="${target}"/>`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.join('')}</Relationships>`;
}

/** A Word file with this inside its body. */
export function docx(body) {
  return zip({
    '[Content_Types].xml': '<Types/>',
    '_rels/.rels': relations({ rId1: ['officeDocument', 'word/document.xml'] }),
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="w"><w:body>${body}</w:body></w:document>`,
  });
}

/** A PowerPoint file with a line of text per slide, listed in this order but stored in another, and a picture of `padding` bytes. */
export function pptx(slides, { padding = 0 } = {}) {
  const parts = {
    '_rels/.rels': relations({ rId1: ['officeDocument', 'ppt/presentation.xml'] }),
    'ppt/presentation.xml': `<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': relations(Object.fromEntries(slides.map((_, index) => [`rId${index + 2}`, ['slide', `slides/slide${slides.length - index}.xml`]]))),
  };
  if (padding) parts['ppt/media/image1.png'] = Buffer.alloc(padding, 'picture bytes ');
  slides.forEach((words, index) => {
    const hidden = words.startsWith('hidden:');
    parts[`ppt/slides/slide${slides.length - index}.xml`] = `<p:sld xmlns:a="a" xmlns:p="p"${hidden ? ' show="0"' : ''}><p:cSld><p:spTree><p:sp><p:txBody>`
      + `<a:p><a:r><a:t>${words.replace('hidden:', '')}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  });
  return zip(parts, { store: ['ppt/media/image1.png'] });
}
