// Structure-aware chunker (RG03): headings become section paths, tables stay whole, chunks are
// token-bounded with a context header, prose overlaps by one sentence, tiny sections merge.
const test = require('node:test');
const assert = require('node:assert');
const { chunkDocument, estimateTokens, toBlocks } = require('../src/chunk');

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const para = (s, n) => (s + ' ').repeat(n).trim();

test('headings become section paths and the header prefixes every chunk', () => {
  const md = `# Handbook\n\n## Warranty\n\n${para('The charger warranty lasts five years.', 12)}\n\n### Claims\n\n${para('Claims need the invoice and the serial number.', 12)}`;
  const chunks = chunkDocument(md, { title: 'Handbook' });
  assert.deepStrictEqual(
    chunks.map((c) => c.sectionPath),
    ['Warranty', 'Warranty > Claims'],
  );
  assert.ok(chunks[1].text.startsWith('Handbook > Warranty > Claims\n\n'));
  for (const c of chunks) assert.strictEqual(c.tokenCount, estimateTokens(c.text));
});

test('a markdown table is never split below the hard cap and keeps its header', () => {
  const table =
    '| Model | Years |\n|---|---|\n' +
    Array.from({ length: 40 }, (_, i) => `| M${i} | ${i} |`).join('\n');
  const md = `## Models\n\n${para('Intro to the model table.', 3)}\n\n${table}`;
  const chunks = chunkDocument(md, { title: 'T', maxTokens: 120 });
  const withTable = chunks.filter((c) => c.text.includes('| M0 |'));
  assert.strictEqual(withTable.length, 1);
  assert.ok(withTable[0].text.includes('| M39 |'), 'whole table in one chunk');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const big = '| a | b |\n|---|---|\n' + '| row | value |\n'.repeat(400);
  const parts = chunkDocument(`## Big\n\n${big}`, { title: 'T', maxTokens: 100 });
  assert.ok(parts.length > 1);
  for (const p of parts)
    assert.ok(p.text.includes('| a | b |\n|---|---|'), 'header repeated in every table piece');
});

test('fenced code stays whole and headings inside it are not headings', () => {
  const md = `## Setup\n\n${para('Run the installer first.', 8)}\n\n\`\`\`bash\n# not a heading\necho hi\n\`\`\``;
  const blocks = toBlocks(md);
  assert.deepStrictEqual(
    blocks.map((b) => b.kind),
    ['heading', 'para', 'code'],
  );
  const chunks = chunkDocument(md, { title: 'T' });
  assert.ok(chunks.some((c) => c.text.includes('# not a heading\necho hi')));
});

test('long prose is token-bounded with a one-sentence overlap', () => {
  const sentences = Array.from(
    { length: 80 },
    (_, i) => `Sentence number ${i} talks about depot charging.`,
  );
  const chunks = chunkDocument(
    `## Long\n\n${sentences.slice(0, 40).join(' ')}\n\n${sentences.slice(40).join(' ')}`,
    { title: 'T', maxTokens: 200 },
  );
  assert.ok(chunks.length >= 3);
  for (const c of chunks) assert.ok(c.tokenCount <= 200 + 30, `chunk too big: ${c.tokenCount}`);
  const lastOfFirst = /Sentence number \d+ talks about depot charging\.\s*$/
    .exec(chunks[0].text)[0]
    .trim();
  assert.ok(chunks[1].text.includes(lastOfFirst), 'next chunk repeats the last sentence');
});

test('tiny sections merge into the next one under their common parent', () => {
  const md = `## A\n\nshort a.\n\n## B\n\nshort b.\n\n## C\n\n${para('Section C has enough text to stand on its own.', 10)}`;
  const chunks = chunkDocument(md, { title: 'Doc' });
  assert.strictEqual(chunks.length, 1);
  assert.strictEqual(chunks[0].sectionPath, null);
  assert.ok(/A\n\nshort a\.[\s\S]*B[\s\S]*short b\.[\s\S]*C\n\nSection C/.test(chunks[0].text));
});

test('pages are carried into chunks', () => {
  const pages = [
    { page: 1, text: para('Installation guide for the depot site.', 30) },
    { page: 2, text: para('Maintenance every six months for the filters.', 30) },
  ];
  const chunks = chunkDocument({ pages }, { title: 'Manual', maxTokens: 120 });
  assert.strictEqual(chunks[0].page, 1);
  assert.strictEqual(chunks[chunks.length - 1].page, 2);
});

test('short documents yield nothing; multibyte text survives', () => {
  assert.deepStrictEqual(chunkDocument('tiny'), []);
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const chunks = chunkDocument('## 日本語\n\n' + '日本語の文章です。'.repeat(300), {
    title: 'Doc',
    maxTokens: 200,
  });
  for (const c of chunks) assert.ok(!c.text.includes('�'));
  assert.strictEqual(chunks[0].sectionPath, '日本語');
});
