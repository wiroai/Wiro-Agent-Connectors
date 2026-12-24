// Office files made to keep their reader busy or to fill its memory: anyone can
// mail one. files.test.mjs runs this in a worker with little memory; it reads
// each file and posts what came of it and how much processor time it took (by
// the clock, a busy machine would make a file look slow).

import { parentPort } from 'node:worker_threads';
import { bytesResponse } from '../../../tests/helpers.mjs';
import { relations, setup, zip } from './testing.mjs';

/** A little under the most one part may hold. */
const PART = 24 * 1024 * 1024 - 1000;
const filled = (unit, before = '', after = '') => before + unit.repeat(Math.floor((PART - before.length - after.length) / unit.length)) + after;
/** Eight blocks of DEFLATE, each with codes of its own and nothing coded in them. */
const EMPTY_BLOCKS = Buffer.from('BOABgiRJkiRJIrGoeWT17N3/nwuAADxAkCRJkiRJJBY1j6yevfv/cwEQgAcIkiRJkiSJxKLmkdWzd/9/LgAC8ABBkiRJkiSRWNQ8snr27v/PBUAAHiBIkiRJkiQSi5pHVs/e/f+5AAjAAwRJkiRJkkRiUfPI6tm7/z8XAAF4gCBJkiRJkkgsah5ZPXv3/+cCIAAPECRJkiRJEolFzSOrZ+/+/1wA', 'base64');
const END = Buffer.from([1, 0, 0, 0xff, 0xff]);
const emptyBlocks = (count) => ({ deflated: Buffer.concat([Buffer.alloc((EMPTY_BLOCKS.length * count) / 8, EMPTY_BLOCKS), END]) });

const word = (body) => ['a.docx', { '_rels/.rels': relations({ rId1: ['officeDocument', 'word/document.xml'] }), 'word/document.xml': body }];
/** A workbook with `sheets` sheets that are all one part. */
const excel = (sheet, { sheets = 1, strings = '', styles = '' } = {}) => ['a.xlsx', {
  '_rels/.rels': relations({ rId1: ['officeDocument', 'xl/workbook.xml'] }),
  'xl/workbook.xml': `<workbook><sheets>${'<sheet name="S" r:id="rId1"/>'.repeat(sheets)}</sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': relations({ rId1: ['worksheet', 'worksheets/sheet1.xml'], rId2: ['sharedStrings', 'sharedStrings.xml'], rId3: ['styles', 'styles.xml'] }),
  'xl/worksheets/sheet1.xml': sheet,
  'xl/sharedStrings.xml': strings,
  'xl/styles.xml': styles,
}];
const slides = (count, slide) => ['a.pptx', {
  '_rels/.rels': relations({ rId1: ['officeDocument', 'ppt/presentation.xml'] }),
  'ppt/presentation.xml': '<p:sldId r:id="rId1"/>'.repeat(count),
  'ppt/_rels/presentation.xml.rels': relations({ rId1: ['slide', 'slides/slide1.xml'] }),
  'ppt/slides/slide1.xml': slide,
}];
const row = (cells) => `<row>${'<c t="s"><v>0</v></c>'.repeat(cells)}</row>`;

const FILES = {
  'words with a space after each': () => word(filled('a ', '<t>', '</t>')),
  'words with spaces after each': () => word(filled('a  ', '<t><![CDATA[', ']]></t>')),
  'entities alone': () => word(filled('&amp;', '<t>', '</t>')),
  'one long text in every cell': () => excel(row(256).repeat(500), { strings: `<si><t>${'x'.repeat(4_000_000)}</t></si>` }),
  'quotes in every cell': () => excel(row(256).repeat(500), { strings: `<si><t>${'"'.repeat(40_000)}</t></si>` }),
  'one full row that ends again and again': () => excel(`${row(256)}${'</row>'.repeat(5000)}`, { strings: `<si><t>${'x'.repeat(40_000)}</t></si>` }),
  'a number format of brackets': () => excel('<row><c s="0"><v>1</v></c></row>', { styles: `<numFmt numFmtId="200" formatCode="${'['.repeat(100_000)}"/><cellXfs><xf numFmtId="200"/></cellXfs>` }),
  'compressed data without content': () => excel(emptyBlocks(80_000)),
  'the same in many sheets': () => excel(emptyBlocks(4000), { sheets: 1000 }),
  'an empty part said to be large, in many sheets': () => excel({ deflated: END, size: PART }, { sheets: 1000 }),
  'one slide shown again and again': () => slides(1700, '<sld '.repeat(1000)),
};

const results = [];
for (const [what, make] of Object.entries(FILES)) {
  const [name, parts] = make();
  const file = zip(parts);
  const { call } = setup({
    'GET /me/messages/m1/attachments/a1': { '@odata.type': '#microsoft.graph.fileAttachment', id: 'a1', name, size: file.length },
    'GET /me/messages/m1/attachments/a1/$value': () => bytesResponse(200, file),
  });
  const before = process.cpuUsage();
  const { payload } = await call('get_mail_attachment', { message_id: 'm1', attachment_id: 'a1', format: 'text' });
  const { user, system } = process.cpuUsage(before);
  results.push({ what, bytes: file.length, work: Math.round((user + system) / 1000), answer: String(payload.error ?? payload.text).slice(0, 80) });
}
parentPort.postMessage(results);
