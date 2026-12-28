/**
 * Teams bot text: Markdown pipe tables become header/value bullets before delivery.
 * Runs the helper the patch wrote into the patched @openclaw/msteams messenger.
 * Run: OPENCLAW_DIST=<patched dist> node --test services/gateway-image/patches/msteams-table-bullets/table-bullets.test.mjs
 * AXLE_REQUIRE_FORMATTER=1 fails the run, instead of skipping, when the real formatter does not load.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as nodeCrypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dist = process.env.OPENCLAW_DIST;
assert.ok(dist, 'OPENCLAW_DIST is required');

const HELPER_START = 'function axleMSTeamsTableBullets(markdown) {';
const SIGNATURE = 'function formatMSTeamsMarkdown(markdown, tableMode) {';
const FIRST_STATEMENT = '\tif (markdown === "") return markdown;';
const INPUT_CALL =
  '\tmarkdown = axleMSTeamsTableBullets(markdown); /* axle msteams-table-bullets: input */';
const LOG_LINE = /^\[msteams\] axle table rewrite count=\d+$/;

const setup = path.join(dist, 'extensions/msteams/dist/.setup');
const file = readdirSync(setup)
  .map((f) => path.join(setup, f))
  .find((f) => f.endsWith('.cjs') && readFileSync(f, 'utf8').includes(HELPER_START));
assert.ok(file, 'patched messenger not found');
const src = readFileSync(file, 'utf8');

const start = src.indexOf(HELPER_START);
const end = src.indexOf(SIGNATURE, start);

/** A fresh copy of the helper with a console that records log lines. */
function loadHelper() {
  const logs = [];
  const recorder = { log: (...parts) => logs.push(parts.join(' ')) };
  const run = new Function('console', `${src.slice(start, end)}\nreturn axleMSTeamsTableBullets;`)(
    recorder,
  );
  return { run, logs };
}

const bullets = loadHelper().run;

const STANDARD =
  '| Name | Role | Team |\n|---|---|---|\n| Ada | Engineer | Core |\n| Lin | Designer | Web |';
const STANDARD_BULLETS =
  '**Ada**\n- **Role** — Engineer\n- **Team** — Core\n\n**Lin**\n- **Role** — Designer\n- **Team** — Web';

test('the patch calls the helper before upstream table conversion', () => {
  assert.ok(src.includes('/* axle msteams-table-bullets */'));
  const fn = src.indexOf(SIGNATURE);
  assert.equal(src.indexOf(SIGNATURE, fn + 1), -1, 'one formatMSTeamsMarkdown');
  assert.ok(src.startsWith(`${FIRST_STATEMENT}\n${INPUT_CALL}\n`, fn + SIGNATURE.length + 1));
  const convert = src.indexOf('.convertMarkdownTables)(', fn);
  assert.ok(convert > src.indexOf(INPUT_CALL, fn), 'helper runs before convertMarkdownTables');
});

test('standard 3-column table becomes a bold first cell plus header/value bullets', () => {
  assert.equal(bullets(STANDARD), STANDARD_BULLETS);
});

test('surrounding text is kept and the table may start or end the message', () => {
  assert.equal(
    bullets(`Intro\n\n${STANDARD}\n\nOutro\n`),
    `Intro\n\n${STANDARD_BULLETS}\n\nOutro\n`,
  );
  assert.equal(bullets(`${STANDARD}\nAfter`), `${STANDARD_BULLETS}\nAfter`);
  assert.equal(bullets(`Before\n${STANDARD}\n`), `Before\n${STANDARD_BULLETS}\n`);
});

test('a prose line with a pipe after a table with outer pipes is not a row', () => {
  assert.equal(
    bullets(`${STANDARD}\nThen run \`ls | wc -l\`.`),
    `${STANDARD_BULLETS}\nThen run \`ls | wc -l\`.`,
  );
});

test('two tables separated by text are both rewritten and counted', () => {
  const helper = loadHelper();
  const one = '| K | V |\n|---|---|\n| a | 1 |';
  const two = '| K | V |\n|---|---|\n| b | 2 |';
  assert.equal(
    helper.run(`${one}\n\nbetween\n\n${two}`),
    '**a**\n- **V** — 1\n\nbetween\n\n**b**\n- **V** — 2',
  );
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=2']);
});

test('tables without outer pipes stay unchanged', () => {
  for (const input of [
    'Name | Role\n--- | ---\nAda | Engineer\nUse a | b',
    'Name | Role\n--- | ---\nAda | Engineer\nLin | Designer',
    'Name | Role\n--- | ---\nAda | Engineer\nSee docs: a | b',
    'Name | Role | Team\n--- | --- | ---\nAda | Engineer | Core\nLin | | Web',
    '| Name | Role\n|---|---\n| Ada | Engineer',
    'Name | Role |\n--- | --- |\nAda | Engineer |',
    '| Name | Role |\n--- | ---\n| Ada | Engineer |',
    'Name | Role\n|---|---|\n| Ada | Engineer |',
    '> Name | Role\n> --- | ---\n> Ada | Engineer\n> Use a | b',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
  const helper = loadHelper();
  assert.equal(
    helper.run('Name | Role\n--- | ---\nAda | Engineer\n| K | V |\n|---|---|\n| a | 1 |'),
    'Name | Role\n--- | ---\nAda | Engineer\n**a**\n- **V** — 1',
  );
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=1']);
});

test('outer-pipe tables preserve trailing prose and convert punctuated or short rows', () => {
  const twoCol = '| Name | Role |\n|---|---|\n| Ada | Engineer |';
  const twoColBullets = '**Ada**\n- **Role** — Engineer';
  for (const prose of [
    'Use a | b',
    'See docs: a | b',
    'Run `ls | wc -l`',
    '- Choose a | b',
    '1. Choose a | b',
    '# Heading | Sub',
  ]) {
    assert.equal(bullets(`${twoCol}\n${prose}`), `${twoColBullets}\n${prose}`, prose);
  }
  assert.equal(
    bullets('> | Name | Role |\n> |---|---|\n> | Ada | Engineer |\n> Use a | b'),
    '> **Ada**\n> - **Role** — Engineer\n> Use a | b',
  );
  assert.equal(bullets('| Name | Role |  \t\n|---|---|\t\n| Ada | Engineer |  '), twoColBullets);
  assert.equal(
    bullets('| Item | Cost |\n|---|---|\n| Apples | 3 |\n| Total: | 3 |'),
    '**Apples**\n- **Cost** — 3\n\n**Total:**\n- **Cost** — 3',
  );
  assert.equal(
    bullets('| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Dr. Smith | Lead |'),
    '**Ada**\n- **Role** — Engineer\n\n**Dr. Smith**\n- **Role** — Lead',
  );
  assert.equal(
    bullets('| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 |'),
    '**1**\n- **B** — 2\n- **C** — 3\n\n**4**\n- **B** — 5',
  );
});

test('outer-pipe tables followed by an unclosed leading-pipe line stay unchanged', () => {
  for (const input of [
    '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Lin | Designer',
    '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Lin | Designer \\|',
    '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| grep foo',
    '| Name | Role |\n|---|---|\n| Ada | Engineer |\n|',
    '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| 1 | `x|y`',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
  const helper = loadHelper();
  const broken = '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Lin | Designer';
  assert.equal(helper.run(`${broken}\n\n${STANDARD}`), `${broken}\n\n${STANDARD_BULLETS}`);
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=1']);
});

test('table cut short before any body row is accepted stays unchanged', () => {
  for (const input of [
    '| A | B |\n|---|---|\n1 | 2',
    '| Name | Role |\n|---|---|\nAfter',
    '| N | V |\n|---|---|\n1. one | a',
    '| Name | Role |\n|---|---|\nUse a | b',
    '> | Name | Role |\n> |---|---|\n> After',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
});

test('table with alignment markers', () => {
  assert.equal(
    bullets('| Name | Count | Note |\n|:---|:---:|---:|\n| Ada | 3 | ok |'),
    '**Ada**\n- **Count** — 3\n- **Note** — ok',
  );
});

test('empty cells are skipped, short rows are padded and empty headers get a column label', () => {
  assert.equal(
    bullets('| Name | | Team |\n|---|---|---|\n| Ada | x | |\n| | y | Web |\n| Lin |'),
    '**Ada**\n- **Column 2** — x\n\n**y**\n- **Team** — Web\n\n**Lin**',
  );
});

test('a row with empty leading cells promotes the first non-empty cell to bold', () => {
  assert.equal(
    bullets('| Name | Role | Team |\n|---|---|---|\n| | Engineer | Core |\n| | | Web |'),
    '**Engineer**\n- **Team** — Core\n\n**Web**',
  );
});

test('one-column table becomes plain bullets', () => {
  assert.equal(bullets('| Item |\n|---|\n| one |\n| two |'), '- one\n\n- two');
});

test('a table without body rows lists its headers', () => {
  assert.equal(bullets('| Name | Role |\n|---|---|\n\nText'), '- Name\n- Role\n\nText');
  assert.equal(bullets('| Name | |\n|---|---|'), '- Name');
  assert.equal(bullets('> | Name | Role |\n> |---|---|\nAfter'), '> - Name\n> - Role\nAfter');
  assert.equal(
    bullets('> | Name | Role |\n> |---|---|\n>\n> Text'),
    '> - Name\n> - Role\n>\n> Text',
  );
});

test('a table whose body rows are all empty stays unchanged', () => {
  for (const input of [
    '| Name | Role |\n|---|---|\n| | |',
    '| Name | Role |\n|---|---|\n| | |\n| | |',
    '| Name | Role |\n|---|---|\n| |',
    '| Item |\n|---|\n| |',
    '| | |\n|---|---|\n| | |',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
  const helper = loadHelper();
  const emptyBody = '| Name | Role |\n|---|---|\n| | |';
  assert.equal(helper.run(`${emptyBody}\n\n${STANDARD}`), `${emptyBody}\n\n${STANDARD_BULLETS}`);
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=1']);
  assert.equal(
    bullets('| Name | Role |\n|---|---|\n| | |\n| Ada | Engineer |'),
    '**Ada**\n- **Role** — Engineer',
  );
});

test('a table whose headers are all empty stays unchanged', () => {
  for (const input of [
    '| | |\n|---|---|\n| a | b |',
    '| | | |\n|---|---|---|\n| a | b | c |',
    '|   | \t |\n|---|---|\n| a | b |',
    '| |\n|---|\n| a |',
    '| |\n|---|\n| one |\n| two |',
    '| |\n|---|',
    '| | |\n|---|---|',
    ' |\n--- |\na |',
    ' | |\n--- | ---\na | b',
    '> | | |\n> |---|---|\n> | a | b |',
    '| | |\n|---|---|\n| Name | Role |\n|---|---|\n| Ada | Engineer |',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
  const helper = loadHelper();
  const emptyHeaders = '| | |\n|---|---|\n| a | b |';
  assert.equal(
    helper.run(`${emptyHeaders}\n\n${STANDARD}`),
    `${emptyHeaders}\n\n${STANDARD_BULLETS}`,
  );
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=1']);
  assert.equal(
    bullets('| | Role |\n|---|---|\n| Ada | Engineer |'),
    '**Ada**\n- **Role** — Engineer',
  );
});

test('cells that are already bold are not wrapped twice', () => {
  assert.equal(bullets('| **K** | **V** |\n|---|---|\n| **a** | 1 |'), '**a**\n- **V** — 1');
});

test('tables whose emitted cells would lose content or garble Markdown stay unchanged', () => {
  for (const input of [
    // Promoted cells made only of *, _, -, spaces/tabs.
    '| Expr | Meaning |\n|---|---|\n| * * * * * | every minute |',
    '| Expr | Meaning |\n|---|---|\n| * | star |',
    '| Expr | Meaning |\n|---|---|\n| ** | dbl |',
    '| Expr | Meaning |\n|---|---|\n| *** | trp |',
    '| Expr | Meaning |\n|---|---|\n| ***** | five |',
    '| Expr | Meaning |\n|---|---|\n| ** * ** | spaced |',
    '| Expr | Meaning |\n|---|---|\n| --- | rule |',
    '| Expr | Meaning |\n|---|---|\n| ___ | under |',
    // Promoted cells with leading/trailing *, unbalanced bold markers, or odd trailing backslashes.
    '| Pattern | Meaning |\n|---|---|\n| *.txt | text files |',
    '| Pattern | Meaning |\n|---|---|\n| **/*.js | scripts |',
    '| Expr | Meaning |\n|---|---|\n| *args | variadic |',
    '| Expr | Meaning |\n|---|---|\n| foo* | prefix |',
    '| Expr | Meaning |\n|---|---|\n| ***a** | unbalanced |',
    '| Expr | Meaning |\n|---|---|\n| **a*** | unbalanced |',
    '| Path | Meaning |\n|---|---|\n| C:\\ | drive |',
    '| Expr | Meaning |\n|---|---|\n| **foo\\** | escaped |',
    // Empty leading cell promoting an unsafe second cell.
    '| A | Expr | Meaning |\n|---|---|---|\n| | * * * * * | every minute |',
    // Unsafe emitted header cell.
    '| Name | * |\n|---|---|\n| Ada | val |',
    '| Name | *.txt |\n|---|---|\n| Ada | val |',
    // One-column cells with block markers, thematic breaks, fences, task lists, or link ref defs.
    '| Item |\n|---|\n| - |',
    '| Item |\n|---|\n| + |',
    '| Item |\n|---|\n| * |',
    '| Item |\n|---|\n| # |',
    '| Item |\n|---|\n| # heading |',
    '| Item |\n|---|\n| > |',
    '| Item |\n|---|\n| >quote |',
    '| Item |\n|---|\n| 1. |',
    '| Item |\n|---|\n| 1) |',
    '| Item |\n|---|\n| 1. foo |',
    '| Item |\n|---|\n| - foo |',
    '| Item |\n|---|\n| * * * * * |',
    '| Item |\n|---|\n| -- |',
    '| Item |\n|---|\n| --- |',
    '| Item |\n|---|\n| ___ |',
    '| Item |\n|---|\n| ~~~ |',
    '| Item |\n|---|\n| ~~~foo~~~ |',
    '| Item |\n|---|\n| ``` |',
    '| Item |\n|---|\n| [ ] task |',
    '| Item |\n|---|\n| [x] done |',
    '| Item |\n|---|\n| [foo]: https://example.com |',
    // Header-only tables with unsafe bullet headers.
    '| - | * |\n|---|---|',
    '| # | > |\n|---|---|',
    '| * * * * * | m |\n|---|---|',
    // Quoted and no-outer-pipe tables with unsafe cells.
    '> | Expr | Meaning |\n> |---|---|\n> | * * * * * | every minute |',
    '> | Item |\n> |---|\n> | - |',
    'Pattern | Meaning\n--- | ---\n*.txt | text files',
  ]) {
    const helper = loadHelper();
    assert.equal(helper.run(input), input, input);
    assert.deepEqual(helper.logs, [], input);
  }
  const helper = loadHelper();
  const unsafe = '| Expr | Meaning |\n|---|---|\n| * * * * * | every minute |';
  assert.equal(helper.run(`${unsafe}\n\n${STANDARD}`), `${unsafe}\n\n${STANDARD_BULLETS}`);
  assert.deepEqual(helper.logs, ['[msteams] axle table rewrite count=1']);
  // Safe cases still rewrite cleanly.
  assert.equal(
    bullets('| Expr | Meaning |\n|---|---|\n| `* * * * *` | cron |\n| `*.txt` | glob |'),
    '**`* * * * *`**\n- **Meaning** — cron\n\n**`*.txt`**\n- **Meaning** — glob',
  );
  assert.equal(bullets('| Item |\n|---|\n| `-` |'), '- `-`');
  assert.equal(
    bullets(
      '| Name | Value |\n|---|---|\n| cron | * * * * * |\n| dash | - |\n| glob | *.txt |\n| hash | # |\n| gt | > |',
    ),
    '**cron**\n- **Value** — * * * * *\n\n**dash**\n- **Value** — -\n\n**glob**\n- **Value** — *.txt\n\n**hash**\n- **Value** — #\n\n**gt**\n- **Value** — >',
  );
  assert.equal(
    bullets(
      '| Item |\n|---|\n| -5 |\n| +10% |\n| *.txt |\n| #tag |\n| 1.5 |\n| ```foo``` |\n| ~~strike~~ |',
    ),
    '- -5\n\n- +10%\n\n- *.txt\n\n- #tag\n\n- 1.5\n\n- ```foo```\n\n- ~~strike~~',
  );
  assert.equal(
    bullets('| Path | Note |\n|---|---|\n| a\\\\ | even |'),
    '**a\\\\**\n- **Note** — even',
  );
});

test('table inside a fenced code block is unchanged', () => {
  for (const fence of ['```', '~~~', '````']) {
    const input = `Look:\n${fence}text\n${STANDARD}\n${fence}\nDone.`;
    assert.equal(bullets(input), input);
  }
  const quoted = `> \`\`\`\n> ${STANDARD.replaceAll('\n', '\n> ')}\n> \`\`\`\n`;
  assert.equal(bullets(quoted), quoted);
});

test('a table after a closed fence is rewritten and the fence is byte for byte', () => {
  const fenced = '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```';
  assert.equal(bullets(`${fenced}\n\n${STANDARD}`), `${fenced}\n\n${STANDARD_BULLETS}`);
});

test('a quoted fence line inside a top-level fence does not close it', () => {
  const fenced = `\`\`\`md\n> \`\`\`\n${STANDARD}\n> \`\`\`\n${STANDARD}\n\`\`\``;
  assert.equal(bullets(fenced), fenced);
  assert.equal(bullets(`${fenced}\n\n${STANDARD}`), `${fenced}\n\n${STANDARD_BULLETS}`);
});

test('a fence line with trailing text does not close the fence', () => {
  for (const [open, inner] of [
    ['```', '```notclose'],
    ['```', '``` x'],
    ['~~~', '~~~ x'],
    ['~~~', '~~~notclose'],
    ['````', '```'],
    ['```', '~~~'],
  ]) {
    const fenced = `${open}\n${inner}\n${STANDARD}\n${open}`;
    assert.equal(bullets(fenced), fenced, inner);
    assert.equal(bullets(`${fenced}\n\n${STANDARD}`), `${fenced}\n\n${STANDARD_BULLETS}`, inner);
  }
  // Trailing spaces and tabs, a longer run and up to three spaces of indent still close.
  for (const close of ['``` \t', '````', '   ```']) {
    const fenced = `\`\`\`\n${STANDARD}\n${close}`;
    assert.equal(bullets(`${fenced}\n\n${STANDARD}`), `${fenced}\n\n${STANDARD_BULLETS}`, close);
  }
});

test('an indented code line that looks like a fence opens no fence', () => {
  for (const code of ['    ```', '\t~~~', '>     ```']) {
    const head = `Code:\n\n${code}\n\n`;
    assert.equal(bullets(`${head}${STANDARD}\n`), `${head}${STANDARD_BULLETS}\n`, code);
  }
  // Inside a fence an indented fence line is code content, not the closing fence.
  const fenced = `\`\`\`\n    \`\`\`\n${STANDARD}\n\`\`\``;
  assert.equal(bullets(fenced), fenced);
});

test('a line that starts with an inline code span opens no fence', () => {
  const head = '```foo``` bar\n\n';
  assert.equal(bullets(`${head}${STANDARD}`), `${head}${STANDARD_BULLETS}`);
});

test('a fence opened on a list-item marker line is tracked', () => {
  for (const [open, close] of [
    ['- ```', '  ```'],
    ['1. ```md', '   ```'],
    ['10. ```md', '    ```'],
    ['> - ```', '>   ```'],
  ]) {
    const prefix = open.startsWith('>') ? '> ' : '';
    const pad = ' '.repeat(close.replace(/^> /, '').replace(/`+$/, '').length);
    const inner = STANDARD.split('\n')
      .map((line) => `${prefix}${pad}${line}`)
      .join('\n');
    const fenced = `${open}\n${inner}\n${close}`;
    assert.equal(bullets(fenced), fenced, open);
    assert.equal(bullets(`${fenced}\n\n${STANDARD}`), `${fenced}\n\n${STANDARD_BULLETS}`, open);
  }
  // An over-indented closing fence inside a list item is code content and does not close early.
  const overIndented = `- \`\`\`\n      \`\`\`\n  ${STANDARD.replaceAll('\n', '\n  ')}\n  \`\`\``;
  assert.equal(bullets(overIndented), overIndented);
  // An unclosed fence on a list-item line ends when a non-blank line returns below its indent.
  const unclosed = `- \`\`\`\n  ${STANDARD.replaceAll('\n', '\n  ')}\n\nAfter.\n\n`;
  assert.equal(bullets(`${unclosed}${STANDARD}`), `${unclosed}${STANDARD_BULLETS}`);
  // A list-item line starting with an inline code span opens no fence.
  const inline = '- ```foo``` bar\n\n';
  assert.equal(bullets(`${inline}${STANDARD}`), `${inline}${STANDARD_BULLETS}`);
});

test('an unclosed fence inside a blockquote ends with the quote', () => {
  const quote = `> \`\`\`\n> ${STANDARD.replaceAll('\n', '\n> ')}\n`;
  for (const gap of ['\n', 'After the quote.\n\n', '']) {
    assert.equal(bullets(`${quote}${gap}${STANDARD}`), `${quote}${gap}${STANDARD_BULLETS}`);
  }
  // A deeper quote marker inside the fence is code content and keeps the fence open.
  const nested = `> \`\`\`\n> > \`\`\`\n> ${STANDARD.replaceAll('\n', '\n> ')}\n> \`\`\`\n`;
  assert.equal(bullets(nested), nested);
});

test('table inside an indented code block is unchanged', () => {
  const spaces = `Code:\n\n    ${STANDARD.replaceAll('\n', '\n    ')}\n`;
  assert.equal(bullets(spaces), spaces);
  const tabs = `Code:\n\n\t${STANDARD.replaceAll('\n', '\n\t')}\n`;
  assert.equal(bullets(tabs), tabs);
});

test('non-table text with pipes is unchanged', () => {
  for (const input of [
    'Use a | b in prose.',
    'Run `ls | wc -l` and then\n`cat x | sort` after it.',
    'a | b\n\n---\n\nc | d',
    'Title | Sub\n---\ntext',
    '- a | b\n- --- | ---\n- 1 | 2',
    '**Ada**\n- **Role** — Engineer\n- **Team** — Core',
    '• one\n• two\n\nNo table here.',
    '|',
    '',
  ]) {
    assert.equal(bullets(input), input);
  }
});

test('input without a table is returned as the same value', () => {
  const helper = loadHelper();
  assert.equal(helper.run('plain text\r\nwith lines\n'), 'plain text\r\nwith lines\n');
  assert.equal(helper.run(undefined), undefined);
  assert.deepEqual(helper.logs, []);
});

test('CRLF input keeps CRLF', () => {
  assert.equal(
    bullets(`Intro\r\n\r\n${STANDARD.replaceAll('\n', '\r\n')}\r\n\r\nOutro\r\n`),
    `Intro\r\n\r\n${STANDARD_BULLETS.replaceAll('\n', '\r\n')}\r\n\r\nOutro\r\n`,
  );
});

test('malformed tables are unchanged', () => {
  for (const input of [
    '| A | B | C |\n|---|---|\n| 1 | 2 | 3 |',
    '| A | B |\n|---|===|\n| 1 | 2 |',
    '| A | B |\n| 1 | 2 |',
    '| A | B |\n|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 |',
    '| A | B |\n|---|---|\n| `x|y` | 2 |',
    '| | |\n|---|---|',
  ]) {
    assert.equal(bullets(input), input);
  }
});

test('inline-code pipes make a table malformed even when column counts match', () => {
  for (const input of [
    '| A | B | C |\n|---|---|---|\n| 1 | `x|y` |',
    '| A | B | C |\n|---|---|---|\n| 0 | ok | fine |\n| 1 | `x|y` |\n| 2 | ok | fine |',
    '| A | `x|y` |\n|---|---|\n| 1 | 2 |',
    '| A | `x|y` |\n|---|---|\n| 1 | 2 | 3 |',
    '| A | B | C |\n|---|---|---|\n| 1 | ``x|y`` |',
    '| A | B | C |\n|---|---|---|\n| 1 | `x\\\\|y` |',
  ]) {
    assert.equal(bullets(input), input, input);
  }
  // Valid inline code without unescaped pipes, trailing backslashes, and unmatched backticks rewrite.
  assert.equal(
    bullets('| Cmd | Flag |\n|---|---|\n| `ls` | `-la` |'),
    '**`ls`**\n- **Flag** — `-la`',
  );
  assert.equal(
    bullets('| Op | Meaning |\n|---|---|\n| `a \\| b` | either |'),
    '**`a \\| b`**\n- **Meaning** — either',
  );
  assert.equal(
    bullets('| Op | Meaning |\n|---|---|\n| `a\\` | either |'),
    '**`a\\`**\n- **Meaning** — either',
  );
  assert.equal(
    bullets('| A | B |\n|---|---|\n| `unclosed | 2 |\n| ``unclosed | 3 |'),
    '**`unclosed**\n- **B** — 2\n\n**``unclosed**\n- **B** — 3',
  );
  assert.equal(
    bullets('| Name | Role |\n|---|---|\n| Ada | Engineer |\nRun `ls | wc -l`'),
    '**Ada**\n- **Role** — Engineer\nRun `ls | wc -l`',
  );
  assert.equal(
    bullets('Name | Role\n--- | ---\nAda | Engineer\nRun `ls | wc -l`'),
    'Name | Role\n--- | ---\nAda | Engineer\nRun `ls | wc -l`',
  );
});

test('escaped pipe inside a cell stays in the value', () => {
  assert.equal(
    bullets('| Op | Meaning |\n|---|---|\n| a \\| b | either |\n| or | x \\| y |'),
    '**a \\| b**\n- **Meaning** — either\n\n**or**\n- **Meaning** — x \\| y',
  );
});

test('quoted table keeps its blockquote prefix on every line', () => {
  assert.equal(
    bullets(
      '> Note\n> | Name | Role |\n> |---|---|\n> | Ada | Engineer |\n> | Lin | Designer |\nAfter',
    ),
    '> Note\n> **Ada**\n> - **Role** — Engineer\n>\n> **Lin**\n> - **Role** — Designer\nAfter',
  );
  assert.equal(bullets('> | K | V |\n> |---|---|\n> | a | 1 |'), '> **a**\n> - **V** — 1');
});

test('the helper is idempotent', () => {
  for (const input of [
    STANDARD,
    `Intro\r\n${STANDARD.replaceAll('\n', '\r\n')}\r\n`,
    `> ${STANDARD.replaceAll('\n', '\n> ')}`,
    '| Op | Meaning |\n|---|---|\n| a \\| b | either |',
    '| Item |\n|---|\n| one |',
  ]) {
    const once = bullets(input);
    assert.notEqual(once, input);
    assert.equal(bullets(once), once);
  }
});

test('the rewrite log line carries only a count', () => {
  const helper = loadHelper();
  helper.run('| Secret | Value |\n|---|---|\n| swordfish | hunter2 |');
  helper.run('no table');
  helper.run(STANDARD);
  assert.deepEqual(helper.logs, [
    '[msteams] axle table rewrite count=1',
    '[msteams] axle table rewrite count=1',
  ]);
  for (const line of helper.logs) assert.match(line, LOG_LINE);
});

// The pinned package ships without node_modules. The real formatter runs only
// where its Markdown dependencies resolve next to the dist directory. A standalone
// run skips the formatter tests then. AXLE_REQUIRE_FORMATTER=1 makes that a failure.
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
  // The standalone dist lacks @openclaw/fs-safe needed to import markdown-table-runtime;
  // fall back to openclaw's getMarkdownTableSource(table) => table.source so mode "off"
  // can exercise protectRawTables when a table is intentionally left unchanged.
  const tableRuntime = await sdk('markdown-table-runtime').catch(() => ({
    getMarkdownTableSource: (table) => table.source,
  }));
  const from = src.indexOf('//#region extensions/msteams/src/format.ts');
  const to = src.indexOf('//#endregion', from);
  assert.ok(from >= 0 && to > from, 'format region not found');
  const logs = [];
  const build = (region) =>
    new Function(
      'openclaw_plugin_sdk_text_chunking',
      'openclaw_plugin_sdk_markdown_table_runtime',
      'openclaw_plugin_sdk_expect_runtime',
      'node_crypto',
      'console',
      `${region}\nreturn formatMSTeamsMarkdown;`,
    )(chunking, tableRuntime, expect, nodeCrypto, {
      log: (...parts) => logs.push(parts.join(' ')),
    });
  const region = src.slice(from, to);
  assert.ok(region.includes(`${INPUT_CALL}\n`));
  // The same formatter without the input call is the baseline for this patch.
  return { format: build(region), baseline: build(region.replace(`${INPUT_CALL}\n`, '')), logs };
}

const formatter = await loadFormatter();

test('formatMSTeamsMarkdown delivers bullets for every table mode', {
  skip: formatter.skip,
}, () => {
  const fenced = '```\n| x | y |\n|---|---|\n| 1 | 2 |\n```';
  for (const mode of ['code', 'off', 'bullets']) {
    formatter.logs.length = 0;
    const out = formatter.format(`Team:\n\n${STANDARD}\n\n${fenced}\n\nDone.`, mode);
    const cut = out.indexOf('```');
    assert.ok(cut > 0, `the original fence is kept (${mode})`);
    const before = out.slice(0, cut);
    assert.doesNotMatch(before, /\|/, `no pipe row outside the fence (${mode})`);
    assert.match(before, /\*\*Ada\*\*/);
    assert.match(before, /\*\*Role\*\* — Engineer/);
    assert.match(before, /\*\*Team\*\* — Web/);
    assert.equal(out.split('```').length, 3, `no fence around the table (${mode})`);
    assert.ok(out.slice(cut).includes('| x | y |\n|---|---|\n| 1 | 2 |'), `fenced table (${mode})`);
    assert.deepEqual(formatter.logs, ['[msteams] axle table rewrite count=1']);
    for (const prose of ['Use a | b', 'See docs: a | b']) {
      formatter.logs.length = 0;
      const trailingOut = formatter.format(
        `| Name | Role |\n|---|---|\n| Ada | Engineer |\n${prose}`,
        mode,
      );
      assert.match(trailingOut, /\*\*Ada\*\*/);
      assert.match(trailingOut, /\*\*Role\*\* — Engineer/);
      assert.ok(trailingOut.includes(prose), `${mode}: ${prose}`);
      assert.deepEqual(formatter.logs, ['[msteams] axle table rewrite count=1']);
    }
    formatter.logs.length = 0;
    const totalOut = formatter.format(
      '| Item | Cost |\n|---|---|\n| Apples | 3 |\n| Total: | 3 |',
      mode,
    );
    assert.match(totalOut, /\*\*Apples\*\*/);
    assert.match(totalOut, /\*\*Total:\*\*/);
    assert.match(totalOut, /\*\*Cost\*\* — 3/);
    assert.doesNotMatch(totalOut, /\|/);
    assert.deepEqual(formatter.logs, ['[msteams] axle table rewrite count=1']);
    formatter.logs.length = 0;
    const drOut = formatter.format(
      '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Dr. Smith | Lead |',
      mode,
    );
    assert.match(drOut, /\*\*Ada\*\*/);
    assert.match(drOut, /\*\*Dr\. Smith\*\*/);
    assert.match(drOut, /\*\*Role\*\* — Lead/);
    assert.doesNotMatch(drOut, /\|/);
    assert.deepEqual(formatter.logs, ['[msteams] axle table rewrite count=1']);
    formatter.logs.length = 0;
    const shortLastOut = formatter.format(
      '| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 |',
      mode,
    );
    assert.match(shortLastOut, /\*\*1\*\*/);
    assert.match(shortLastOut, /\*\*4\*\*/);
    assert.match(shortLastOut, /\*\*B\*\* — 5/);
    assert.doesNotMatch(shortLastOut, /\|/);
    assert.deepEqual(formatter.logs, ['[msteams] axle table rewrite count=1']);
    for (const unchanged of [
      'Name | Role\n--- | ---\nAda | Engineer\nUse a | b',
      'Name | Role\n--- | ---\nAda | Engineer\nLin | Designer',
      '| Name | Role |\n|---|---|\n| Ada | Engineer |\n| Lin | Designer',
      '| Name | Role |\n|---|---|\nAfter',
      '| | |\n|---|---|\n| a | b |',
      '| |\n|---|\n| a |',
    ]) {
      formatter.logs.length = 0;
      assert.equal(
        formatter.format(unchanged, mode),
        formatter.baseline(unchanged, mode),
        unchanged,
      );
      assert.deepEqual(formatter.logs, [], unchanged);
    }
  }
});

test('formatMSTeamsMarkdown output for a message without a table does not change', {
  skip: formatter.skip,
}, () => {
  for (const input of [
    'Short answer: partly.\n\n**What I can build**\n\n- **Booking embed** — easiest.\n- **Signup form** — needs a destination.\n\n**Next:** pick one.',
    'Use a | b in prose and `x | y` in code.\n\n> quoted | text\n\nEnd.',
    'Run this:\n```\ncat a | sort\n```\nDone.',
    'one line',
    '',
  ]) {
    for (const mode of ['code', 'off', 'bullets']) {
      formatter.logs.length = 0;
      assert.equal(formatter.format(input, mode), formatter.baseline(input, mode));
      assert.deepEqual(formatter.logs, []);
    }
  }
});

test('formatMSTeamsMarkdown keeps tables with markup-sensitive cells intact', {
  skip: formatter.skip,
}, () => {
  const cases = [
    ['| Expr | Meaning |\n|---|---|\n| * * * * * | every minute |', '* * * * *'],
    ['| Expr | Meaning |\n|---|---|\n| * | star |', '| *'],
    ['| Expr | Meaning |\n|---|---|\n| ** | dbl |', '| **'],
    ['| Expr | Meaning |\n|---|---|\n| *** | trp |', '| ***'],
    ['| Pattern | Meaning |\n|---|---|\n| *.txt | text files |', '*.txt'],
    ['| Pattern | Meaning |\n|---|---|\n| **/*.js | scripts |', '**/*.js'],
    ['| Expr | Meaning |\n|---|---|\n| *args | variadic |', '*args'],
    ['| Path | Meaning |\n|---|---|\n| C:\\ | drive |', 'C:\\'],
    ['| Item |\n|---|\n| - |', '| -'],
    ['| Item |\n|---|\n| + |', '| +'],
    ['| Item |\n|---|\n| * |', '| *'],
    ['| Item |\n|---|\n| # |', '| #'],
    ['| Item |\n|---|\n| # not heading |', '# not heading'],
    ['| Item |\n|---|\n| > |', '| >'],
    ['| Item |\n|---|\n| 1. |', '| 1.'],
    ['| Item |\n|---|\n| * * * * * |', '* * * * *'],
    ['| - | * |\n|---|---|', '| -'],
    ['| # | > |\n|---|---|', '| #'],
    ['| * * * * * | m |\n|---|---|', '* * * * *'],
  ];
  for (const [input, needle] of cases) {
    for (const mode of ['code', 'off', 'bullets']) {
      formatter.logs.length = 0;
      const actual = formatter.format(input, mode);
      assert.equal(actual, formatter.baseline(input, mode), `${mode}: ${input}`);
      assert.deepEqual(formatter.logs, [], `${mode}: ${input}`);
    }
    const codeOut = formatter.format(input, 'code');
    assert.ok(!codeOut.includes('───'), `no horizontal rule in code mode: ${input}`);
    assert.ok(codeOut.includes(needle), `preserves literal cell in code mode: ${input}`);
  }
});

test('patch.py check, apply and second apply on a synthetic messenger', () => {
  const patch = path.join(path.dirname(fileURLToPath(import.meta.url)), 'patch.py');
  const root = mkdtempSync(path.join(os.tmpdir(), 'axle-table-bullets-'));
  try {
    const dir = path.join(root, 'dist/extensions/msteams/dist/.setup');
    mkdirSync(dir, { recursive: true });
    const messenger = path.join(dir, 'messenger-test.cjs');
    const pristine = `${SIGNATURE}\n${FIRST_STATEMENT}\n\treturn markdown;\n}\n`;
    const run = (mode) =>
      spawnSync(
        'python3',
        [patch, '--dist', path.join(root, 'dist'), '--root', root, '--mode', mode],
        { encoding: 'utf8' },
      );

    writeFileSync(messenger, pristine);
    assert.equal(run('check').status, 0);
    assert.equal(readFileSync(messenger, 'utf8'), pristine, 'check does not write');

    assert.equal(run('apply').status, 0);
    const applied = readFileSync(messenger, 'utf8');
    assert.ok(applied.includes('/* axle msteams-table-bullets */'));
    assert.ok(applied.includes(`${SIGNATURE}\n${FIRST_STATEMENT}\n${INPUT_CALL}\n`));
    assert.equal(applied.split(SIGNATURE).length, 2, 'signature stays unique');
    const format = new Function('console', `${applied}\nreturn formatMSTeamsMarkdown;`)({
      log() {},
    });
    assert.equal(format('| K | V |\n|---|---|\n| a | 1 |'), '**a**\n- **V** — 1');

    const second = run('apply');
    assert.equal(second.status, 0);
    assert.match(second.stdout, /already applied/);
    assert.equal(readFileSync(messenger, 'utf8'), applied, 'second apply is a no-op');
    assert.equal(run('check').status, 0);

    for (const broken of [
      `${SIGNATURE}\n\treturn markdown;\n}\n`,
      `${SIGNATURE}\n${FIRST_STATEMENT}\n${FIRST_STATEMENT}\n\treturn markdown;\n}\n`,
      `${pristine}${pristine}`,
      'function other() {}\n',
    ]) {
      writeFileSync(messenger, broken);
      for (const mode of ['check', 'apply']) {
        const res = run(mode);
        assert.notEqual(res.status, 0, `${mode} fails on a missing or duplicated anchor`);
        assert.match(res.stderr, /ERROR: /);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
