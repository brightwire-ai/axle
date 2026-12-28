/**
 * sharepoint_get_doc (EC 2026-09-30: Word files reached the assistant as base64): Word via mammoth,
 * PowerPoint and Excel via the OOXML text walk, plain text, truncation and unsupported bytes.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { crc32 } from '../archive.js';
import {
  capText,
  detectDocKind,
  extractDocumentText,
  renderPdfPages,
  UnsupportedDocumentError,
} from '../document.js';

/** Minimal deflated ZIP (same layout as archive.test.ts) so OOXML packages can be built in memory. */
function buildZip(members: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const data = Buffer.from(m.data, 'utf8');
    const body = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    cens.push(cen, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const A =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const X =
  'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function docx(paragraphs: string[]): Buffer {
  const body = paragraphs
    .map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`)
    .join('');
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
    },
  ]);
}

function pptx(): Buffer {
  const slide = (t: string[]) =>
    `<?xml version="1.0"?><p:sld ${A}><p:cSld><p:spTree>${t.map((x) => `<p:sp><p:txBody><a:p><a:r><a:t>${x}</a:t></a:r></a:p></p:txBody></p:sp>`).join('')}</p:spTree></p:cSld></p:sld>`;
  return buildZip([
    { name: 'ppt/presentation.xml', data: `<?xml version="1.0"?><p:presentation ${A}/>` },
    { name: 'ppt/slides/slide10.xml', data: slide(['Tenth']) },
    { name: 'ppt/slides/slide1.xml', data: slide(['Engagement letter', 'Fees &amp; costs']) },
    { name: 'ppt/slides/slide2.xml', data: slide(['Timeline']) },
    { name: 'ppt/notesSlides/notesSlide2.xml', data: slide(['Speaker note']) },
  ]);
}

function xlsx(): Buffer {
  return buildZip([
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0"?><workbook ${X}><sheets><sheet name="Matters" sheetId="1" r:id="rId2"/><sheet name="Fees" sheetId="2" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="x" Target="worksheets/sheet2.xml"/><Relationship Id="rId2" Type="x" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0"?><sst ${X}><si><t>Client</t></si><si><r><t>Smith </t></r><r><t>v. Jones</t></r></si></sst>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: `<?xml version="1.0"?><worksheet ${X}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Status</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c><c r="C2"/></row></sheetData></worksheet>`,
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: `<?xml version="1.0"?><worksheet ${X}><sheetData/></worksheet>`,
    },
  ]);
}

/** A minimal two-page PDF with a text layer, xref offsets computed so pdf-parse accepts it. */
function pdf(pages: string[]): Buffer {
  const objs: string[] = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out +=
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** A one-page PDF whose only content is a 2x2 RGB image (no text layer), like a scan or a screenshot saved as PDF. */
function imageOnlyPdf(pageHeight = 200): Buffer {
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]);
  const content = 'q 200 0 0 100 50 50 cm /Im1 Do Q';
  const objs: (string | Buffer)[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 ${pageHeight}] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    Buffer.concat([
      Buffer.from(
        `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>\nstream\n`,
        'latin1',
      ),
      rgb,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  ];
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets: number[] = [];
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  let len = parts[0]!.length;
  objs.forEach((o, i) => {
    const b = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1'),
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    offsets.push(len);
    parts.push(b);
    len += b.length;
  });
  const xref =
    `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

const OOXML_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('sharepoint_get_doc extraction', () => {
  it('reads Word text through mammoth', async () => {
    const out = await extractDocumentText(
      docx(['Engagement Letter', 'Dear Ms. Smith, thank you &amp; welcome.']),
      'letter.docx',
      OOXML_DOCX,
      1 << 20,
    );
    assert.equal(out.kind, 'docx');
    assert.match(out.text, /^Engagement Letter\n+Dear Ms\. Smith, thank you & welcome\.$/);
  });

  it('detects Word by the package members when name and type are unhelpful', async () => {
    assert.equal(await detectDocKind('download', 'application/octet-stream', docx(['x'])), 'docx');
    assert.equal(await detectDocKind('notes.txt', 'text/plain', Buffer.from('hello')), 'text');
    assert.equal(
      await detectDocKind('logo.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])),
      null,
    );
  });

  it('walks PowerPoint slides in numeric order, with notes', async () => {
    const out = await extractDocumentText(pptx(), 'deck.pptx', '', 1 << 20);
    assert.equal(out.kind, 'pptx');
    assert.deepEqual(out.text.split('\n'), [
      '--- slide 1 ---',
      'Engagement letter',
      'Fees & costs',
      '--- slide 2 ---',
      'Timeline',
      '(notes) Speaker note',
      '--- slide 10 ---',
      'Tenth',
    ]);
  });

  it('walks Excel sheets in workbook order with shared, inline and numeric cells', async () => {
    const out = await extractDocumentText(xlsx(), 'matters.xlsx', '', 1 << 20);
    assert.equal(out.kind, 'xlsx');
    assert.deepEqual(out.text.split('\n'), [
      '--- sheet Matters ---',
      'Client\tStatus',
      'Smith v. Jones\t42',
      '--- sheet Fees ---',
      '(empty)',
    ]);
  });

  it('reads the PDF text layer across pages and refuses a PDF without text', async () => {
    const out = await extractDocumentText(
      pdf(['Settlement Agreement', 'Page two: signatures.']),
      'deal.pdf',
      'application/pdf',
      1 << 20,
    );
    assert.equal(out.kind, 'pdf');
    assert.match(out.text, /Settlement Agreement/);
    assert.match(out.text, /Page two: signatures\./);
    assert.doesNotMatch(out.text, /-- \d+ of \d+ --/);
    await assert.rejects(
      () => extractDocumentText(pdf(['']), 'scan.pdf', 'application/pdf', 1 << 20),
      /no text layer/,
    );
  });

  it('flags a PDF without a text layer and renders its pages as PNG images', async () => {
    await assert.rejects(
      () => extractDocumentText(imageOnlyPdf(), 'scan.pdf', 'application/pdf', 1 << 20),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (e: any) => e instanceof UnsupportedDocumentError && e.reason === 'pdf_no_text',
    );
    const shots = await renderPdfPages(imageOnlyPdf(), {
      maxPages: 4,
      maxTotalBytes: 1 << 20,
      width: 300,
    });
    assert.equal(shots.pages, 1);
    assert.equal(shots.images.length, 1);
    assert.equal(shots.skipped, 0);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const im = shots.images[0]!;
    assert.deepEqual([im.page, im.strip, im.strips, im.width, im.height], [1, 1, 1, 300, 200]);
    assert.equal(im.png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG magic');
    // A tall page (a long screenshot saved as PDF) is cut into strips no taller than the gateway's image cap.
    const tall = await renderPdfPages(imageOnlyPdf(1000), {
      maxPages: 1,
      maxTotalBytes: 1 << 20,
      width: 300,
      maxStripHeight: 300,
    });
    assert.deepEqual(
      tall.images.map((i) => [i.page, i.strip, i.strips, i.width, i.height]),
      [
        [1, 1, 4, 300, 250],
        [1, 2, 4, 300, 250],
        [1, 3, 4, 300, 250],
        [1, 4, 4, 300, 250],
      ],
    );
    assert.equal(tall.skipped, 0);
    assert.ok(
      tall.images.every((i) => i.png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'),
    );
    const none = await renderPdfPages(pdf(['a', 'b', 'c']), {
      maxPages: 2,
      maxTotalBytes: 1 << 20,
      width: 200,
      maxStripHeight: 1000,
    });
    assert.deepEqual([none.pages, none.images.length, none.skipped], [3, 2, 1]);
    const tight = await renderPdfPages(pdf(['a', 'b']), {
      maxPages: 2,
      maxTotalBytes: 10,
      width: 200,
    });
    assert.equal(tight.images.length, 0);
  });

  it('returns plain text as-is and refuses other binaries', async () => {
    const t = await extractDocumentText(Buffer.from('a,b\n1,2\n'), 'x.csv', 'text/csv', 1 << 20);
    assert.equal(t.kind, 'text');
    assert.equal(t.text, 'a,b\n1,2\n');
    await assert.rejects(
      () =>
        extractDocumentText(
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]),
          'logo.png',
          'image/png',
          1 << 20,
        ),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (e: any) => e instanceof UnsupportedDocumentError && /logo\.png/.test(e.message),
    );
    await assert.rejects(
      () =>
        extractDocumentText(
          buildZip([{ name: 'a.txt', data: 'x' }]),
          'kit.zip',
          'application/zip',
          1 << 20,
        ),
      UnsupportedDocumentError,
    );
  });

  it('refuses a Word file without text', async () => {
    await assert.rejects(
      () => extractDocumentText(docx([]), 'blank.docx', OOXML_DOCX, 1 << 20),
      /no text/,
    );
  });

  it('caps text on a line boundary and flags it', () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const cut = capText(text, 60);
    assert.equal(cut.truncated, true);
    assert.ok(cut.text.length <= 60 && cut.text.endsWith('line 7'), cut.text);
    assert.deepEqual(capText('short', 60), { text: 'short', truncated: false });
  });
});
