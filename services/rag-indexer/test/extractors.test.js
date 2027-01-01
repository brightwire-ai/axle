// Extractors keep structure for the chunker: HTML/DOCX headings and tables, PDF pages, titles,
// and the skip taxonomy (pdf_empty_text for scanned PDFs).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { toDocument, frontMatterTitle } = require('../src/extractors/text');
const { htmlToMarkdown, htmlTitle } = require('../src/extractors/html');

const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f));

test('html keeps headings, lists and tables; drops scripts and nav', () => {
  const html =
    '<html><head><title>Pricing | Tenant A</title><style>x{}</style></head><body><nav>menu</nav><h1>Pricing</h1><p>Plans &amp; tiers.</p><h2>Tiers</h2><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Basic</td><td>$10</td></tr></table><ul><li>One</li><li>Two</li></ul><script>x()</script></body></html>';
  assert.strictEqual(htmlTitle(html), 'Pricing | Tenant A');
  assert.strictEqual(
    htmlToMarkdown(html),
    '# Pricing\n\nPlans & tiers.\n\n## Tiers\n\n| Plan | Price |\n| --- | --- |\n| Basic | $10 |\n\n- One\n- Two',
  );
});

test('docx: Title style is the title, headings and table survive', async () => {
  const d = await toDocument('agreement.docx', fixture('agreement.docx'));
  assert.strictEqual(d.title, 'Service Agreement');
  assert.match(d.text, /## Warranty\n\nThe SICHARGE D charger/);
  assert.match(d.text, /\| Model \| Years \|\n\| --- \| --- \|\n\| SICHARGE D \| 5 \|/);
});

test('docx: corrupt ZIP bytes are an explicit permanent extraction skip', async () => {
  await assert.rejects(
    () => toDocument('broken.docx', Buffer.from('not a zip'), { env: { PARSE_URL: '' } }),
    (e) => e.reason === 'invalid_document' && e.message === 'DOCX could not be extracted',
  );
});

function crc32(buf) {
  return require('node:zlib').crc32(buf) >>> 0;
}

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}

/** Minimal DOCX-like ZIP with one highly compressible deflated entry. */
function compressibleDocx(uncompressedBytes) {
  const name = Buffer.from('word/document.xml');
  const raw = Buffer.alloc(uncompressedBytes, 0x61);
  const deflated = require('node:zlib').deflateRawSync(raw);
  const crc = crc32(raw);
  const local = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(crc),
    u32(deflated.length),
    u32(raw.length),
    u16(name.length),
    u16(0),
    name,
    deflated,
  ]);
  const central = Buffer.concat([
    u32(0x02014b50),
    u16(20),
    u16(20),
    u16(0),
    u16(8),
    u16(0),
    u16(0),
    u32(crc),
    u32(deflated.length),
    u32(raw.length),
    u16(name.length),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(0),
    name,
  ]);
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
    u32(central.length),
    u32(local.length),
    u16(0),
  ]);
  return Buffer.concat([local, central, eocd]);
}

test('docx fallback skips a small highly compressible file over the declared size cap', async () => {
  const buf = compressibleDocx(256 * 1024);
  assert.ok(buf.length < 8 * 1024, `compressed size ${buf.length} should stay small`);
  await assert.rejects(
    () =>
      toDocument('bomb.docx', buf, {
        env: { PARSE_URL: '', RAG_DOCX_MAX_UNCOMPRESSED_BYTES: '65536' },
      }),
    (e) => e.reason === 'docx_over_limit' && /declared uncompressed bytes/.test(e.message),
  );
  const ok = await toDocument('agreement.docx', fixture('agreement.docx'), {
    env: { PARSE_URL: '' },
  });
  assert.match(ok.text, /SICHARGE D/);
});

test('pdf: text per page; a scanned page is pdf_empty_text', async () => {
  const d = await toDocument('manual.pdf', fixture('two-pages.pdf'));
  assert.deepStrictEqual(
    d.pages.map((p) => p.page),
    [1, 2],
  );
  assert.match(d.pages[1].text, /maintenance schedule/);
  assert.ok(!/-- \d+ of \d+ --/.test(d.text));
  await assert.rejects(
    () => toDocument('scan.pdf', fixture('scanned.pdf')),
    (e) => e.reason === 'pdf_empty_text',
  );
});

test('markdown title from front matter, then first heading, then file name', async () => {
  assert.strictEqual(frontMatterTitle('---\ntitle: "Hello"\n---\nx'), 'Hello');
  assert.strictEqual(
    (await toDocument('a/b.md', Buffer.from('# Heading\n\ntext'))).title,
    'Heading',
  );
  assert.strictEqual(
    (await toDocument('a/team-notes.md', Buffer.from('text only'))).title,
    'team notes',
  );
});
