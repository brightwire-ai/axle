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
