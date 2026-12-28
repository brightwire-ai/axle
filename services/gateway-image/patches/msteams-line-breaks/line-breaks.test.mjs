/**
 * Teams bot text: newlines become <br> outside code fences, table rows and quotes.
 * Runs the helper the patch wrote into the patched @openclaw/msteams messenger.
 * Run: OPENCLAW_DIST=<patched dist> node --test services/gateway-image/patches/msteams-line-breaks/line-breaks.test.mjs
 * AXLE_REQUIRE_FORMATTER=1 fails the run, instead of skipping, when the real formatter does not load.
 */
import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const dist = process.env.OPENCLAW_DIST;
assert.ok(dist, 'OPENCLAW_DIST is required');

const setup = path.join(dist, 'extensions/msteams/dist/.setup');
const file = readdirSync(setup)
  .map((f) => path.join(setup, f))
  .find(
    (f) =>
      f.endsWith('.cjs') &&
      readFileSync(f, 'utf8').includes('function axleMSTeamsLineBreaks(text)'),
  );
assert.ok(file, 'patched messenger not found');
const src = readFileSync(file, 'utf8');

const start = src.indexOf('function axleMSTeamsLineBreaks(text)');
const end = src.indexOf('function formatMSTeamsMarkdown(markdown, tableMode)', start);
const lineBreaks = new Function(`${src.slice(start, end)}\nreturn axleMSTeamsLineBreaks;`)();

// The pinned package ships without node_modules. The real formatter runs only
// where its Markdown dependencies resolve next to the dist directory. A standalone
// run skips the formatter test then. AXLE_REQUIRE_FORMATTER=1 makes that a failure.
async function loadFormatter() {
  const sdk = (name) => import(pathToFileURL(path.join(dist, 'plugin-sdk', `${name}.js`)).href);
  let chunking;
  let expect;
  try {
    chunking = await sdk('text-chunking');
    expect = await sdk('expect-runtime');
  } catch (err) {
    if (process.env.AXLE_REQUIRE_FORMATTER === '1') throw err;
    return { skip: `plugin SDK not importable: ${err.code ?? err.message}` };
  }
  const tableRuntime = await sdk('markdown-table-runtime').catch(() => ({
    getMarkdownTableSource: () => {
      throw new Error('markdown-table-runtime is not importable');
    },
  }));
  const from = src.indexOf('//#region extensions/msteams/src/format.ts');
  const to = src.indexOf('//#endregion', from);
  assert.ok(from >= 0 && to > from, 'format region not found');
  const format = new Function(
    'openclaw_plugin_sdk_text_chunking',
    'openclaw_plugin_sdk_markdown_table_runtime',
    'openclaw_plugin_sdk_expect_runtime',
    'node_crypto',
    `${src.slice(from, to)}\nreturn formatMSTeamsMarkdown;`,
  )(chunking, tableRuntime, expect, nodeCrypto);
  return { format };
}

const formatter = await loadFormatter();

test('formatMSTeamsMarkdown turns rendered newlines into <br> outside code fences and quotes', {
  skip: formatter.skip,
}, () => {
  for (const mode of ['code', 'off']) {
    assert.equal(
      formatter.format(
        'Short answer: partly.\n\n**What I can build**\n\n- **Booking embed** — easiest.\n- **Signup form** — needs a destination.\n\n**Next:** pick one.',
        mode,
      ),
      'Short answer: partly.<br><br>**What I can build**<br><br>• **Booking embed** — easiest.<br>• **Signup form** — needs a destination.<br><br>**Next:** pick one.',
      mode,
    );
    assert.equal(
      formatter.format('Run this:\n```\nline 1\n\nline 2\n```\nDone.', mode),
      'Run this:<br>\n```\nline 1\n\nline 2\n```\nDone.',
      mode,
    );
    assert.equal(
      formatter.format('Quote:\n> one\n> two\n\nEnd.', mode),
      'Quote:<br><br>> one\n> two<br><br>End.',
      mode,
    );
    assert.equal(formatter.format('one line', mode), 'one line', mode);
    assert.equal(formatter.format('', mode), '', mode);
  }
});

test("paragraphs and bullet lines become <br> (Casey's test B shape)", () => {
  const input =
    'Short answer: partly.\n\n**What I can build**\n\n• **Booking embed** — easiest.\n• **Signup form** — needs a destination.\n\n**Next:** pick one.';
  assert.equal(
    lineBreaks(input),
    'Short answer: partly.<br><br>**What I can build**<br><br>• **Booking embed** — easiest.<br>• **Signup form** — needs a destination.<br><br>**Next:** pick one.',
  );
});

test('text without newlines is unchanged', () => {
  assert.equal(lineBreaks('one line'), 'one line');
  assert.equal(lineBreaks(''), '');
});

test('CRLF is normalized', () => {
  assert.equal(lineBreaks('a\r\n\r\nb'), 'a<br><br>b');
});

test('code fences keep real newlines', () => {
  const input = 'Run this:\n```\nline 1\n\nline 2\n```\nDone.';
  assert.equal(lineBreaks(input), 'Run this:\n```\nline 1\n\nline 2\n```\nDone.');
});

test('pipe-table rows and blockquote runs keep newlines', () => {
  assert.equal(
    lineBreaks('Intro\n| a | b |\n|---|---|\n| 1 | 2 |\nAfter'),
    'Intro<br>| a | b |\n|---|---|\n| 1 | 2 |<br>After',
  );
  assert.equal(lineBreaks('Quote:\n> one\n> two\nEnd'), 'Quote:<br>> one\n> two<br>End');
});
