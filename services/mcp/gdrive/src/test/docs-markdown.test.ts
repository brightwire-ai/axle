/**
 * Golden tests for the markdown -> Docs renderer (GW05): each construct produces the exact request list,
 * and whole bodies applied to the strict structural fake (fake-docs.ts) land as the expected document.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BULLET_PRESET,
  CODE_FONT,
  docTables,
  NUMBERED_PRESET,
  parseInline,
  renderMarkdown,
  tableFillRequests,
} from '../docs-markdown.js';
import { FakeDoc } from './fake-docs.js';

const ins = (index: number, text: string) => ({ insertText: { location: { index }, text } });
const named = (s: number, e: number, t: string) => ({
  updateParagraphStyle: {
    range: { startIndex: s, endIndex: e },
    paragraphStyle: { namedStyleType: t },
    fields: 'namedStyleType',
  },
});
const ts = (s: number, e: number, textStyle: Record<string, unknown>, fields: string) => ({
  updateTextStyle: { range: { startIndex: s, endIndex: e }, textStyle, fields },
});
const bold = (s: number, e: number) => ts(s, e, { bold: true }, 'bold');

/** Render into a fresh document (create path), apply phase 1 and phase 2 to the fake, return it. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function build(md: string): { doc: FakeDoc; warnings: string[]; fill: any[] } {
  const doc = FakeDoc.empty('d1', 't');
  const r = renderMarkdown(md, { insertAt: 1 });
  for (const q of r.requests) doc.apply(q);
  const warnings = [...r.warnings];
  const fill = r.tables.length
    ? tableFillRequests(r.tables, docTables(doc.toJson(), 1), (w) => warnings.push(w))
    : [];
  for (const q of fill) doc.apply(q);
  return { doc, warnings, fill };
}

describe('renderMarkdown: golden request lists', () => {
  it('empty and whitespace-only bodies render to nothing', () => {
    for (const md of ['', '\n\n', '   \n\t\n'])
      assert.deepEqual(renderMarkdown(md, { insertAt: 1 }).requests, [], JSON.stringify(md));
  });

  it('a plain-text body degrades to exactly one insertText (a new document is NORMAL_TEXT already)', () => {
    const r = renderMarkdown('Hello world\n', { insertAt: 1 });
    assert.deepEqual(r.requests, [ins(1, 'Hello world\n')]);
    assert.equal(r.insertedChars, 12);
    assert.equal(r.blocks, 1);
    assert.deepEqual(r.warnings, []);
  });

  it('headings use the legacy GFM-aligned map: # TITLE, ## HEADING_1, ### HEADING_2, #### and deeper HEADING_3', () => {
    const r = renderMarkdown('# T\n## A\n### B\n#### C\n##### D ##', { insertAt: 1 });
    assert.deepEqual(r.requests, [
      ins(1, 'T\nA\nB\nC\nD\n'),
      named(1, 3, 'TITLE'),
      named(3, 5, 'HEADING_1'),
      named(5, 7, 'HEADING_2'),
      named(7, 11, 'HEADING_3'),
    ]);
  });

  it('inline bold, italic, code, link, strikethrough and escapes become text-style spans on the stripped text', () => {
    const r = renderMarkdown('a **b** *c* `d` [e](https://x.test) ~~f~~ \\*g _h_', { insertAt: 1 });
    assert.deepEqual(r.requests, [
      ins(1, 'a b c d e f *g h\n'),
      bold(3, 4),
      ts(5, 6, { italic: true }, 'italic'),
      ts(7, 8, { weightedFontFamily: { fontFamily: CODE_FONT } }, 'weightedFontFamily'),
      ts(9, 10, { link: { url: 'https://x.test' } }, 'link'),
      ts(11, 12, { strikethrough: true }, 'strikethrough'),
      ts(16, 17, { italic: true }, 'italic'),
    ]);
    assert.deepEqual(r.warnings, []);
  });

  it('snake_case and arithmetic stars are not italic; unsafe link targets stay text with a warning', () => {
    const a = parseInline('a_b_c and 2 * 3 * 4', () => {});
    assert.deepEqual(a, { plain: 'a_b_c and 2 * 3 * 4', spans: [] });
    const w: string[] = [];
    const b = parseInline('[x](javascript:alert(1))', (m) => w.push(m));
    assert.equal(b.spans.length, 0);
    assert.match(w.join(' '), /not http\(s\) or mailto/);
  });

  it('nested bullets and a numbered list: tabs encode the level, one createParagraphBullets per list, highest first', () => {
    const r = renderMarkdown('- a\n  - b\n    - c\n- d\n\n1. one\n2. two', { insertAt: 1 });
    assert.deepEqual(r.requests, [
      ins(1, 'a\n\tb\n\t\tc\nd\none\ntwo\n'),
      {
        createParagraphBullets: {
          range: { startIndex: 12, endIndex: 20 },
          bulletPreset: NUMBERED_PRESET,
        },
      },
      {
        createParagraphBullets: {
          range: { startIndex: 1, endIndex: 12 },
          bulletPreset: BULLET_PRESET,
        },
      },
    ]);
  });

  it('inline spans inside nested list items are offset by the nesting tabs', () => {
    const r = renderMarkdown('- top\n    - **deep**', { insertAt: 1 });
    // "top\n" = [1,5); "\tdeep\n" starts at 5, the tab at 5, "deep" at [6,10).
    assert.deepEqual(r.requests[1], bold(6, 10));
  });

  it('rule, quote and fenced code: border paragraph, indented italic quote, monospace code without inline parsing', () => {
    const r = renderMarkdown('> q\n---\n```\nx  **y**\n```', { insertAt: 1 });
    assert.deepEqual(r.requests, [
      ins(1, 'q\n\nx  **y**\n'),
      {
        updateParagraphStyle: {
          range: { startIndex: 1, endIndex: 3 },
          paragraphStyle: {
            indentStart: { magnitude: 18, unit: 'PT' },
            indentFirstLine: { magnitude: 18, unit: 'PT' },
          },
          fields: 'indentStart,indentFirstLine',
        },
      },
      ts(1, 2, { italic: true }, 'italic'),
      {
        updateParagraphStyle: {
          range: { startIndex: 3, endIndex: 4 },
          paragraphStyle: {
            borderBottom: {
              width: { magnitude: 1, unit: 'PT' },
              padding: { magnitude: 6, unit: 'PT' },
              dashStyle: 'SOLID',
              color: { color: { rgbColor: { red: 0.7, green: 0.7, blue: 0.72 } } },
            },
            spaceAbove: { magnitude: 12, unit: 'PT' },
            spaceBelow: { magnitude: 12, unit: 'PT' },
          },
          fields: 'borderBottom,spaceAbove,spaceBelow',
        },
      },
      ts(4, 12, { weightedFontFamily: { fontFamily: CODE_FONT } }, 'weightedFontFamily'),
    ]);
  });

  it('blank lines: one kept between body paragraphs, dropped next to headings, rules and lists, runs collapse', () => {
    const r = renderMarkdown('\n# H\n\nP1\n\n\n\nP2\n\n- a\n\nP3\n\n', { insertAt: 1 });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal((r.requests[0] as any).insertText.text, 'H\nP1\n\nP2\na\nP3\n');
  });

  it('a pipe table: placeholder paragraph, insertTable at it; cells filled last-first from the indices Docs reports', () => {
    const r = renderMarkdown('Intro\n| h1 | h2 |\n|---|:--:|\n| a | **b** |\nAfter', {
      insertAt: 1,
    });
    assert.deepEqual(r.requests, [
      ins(1, 'Intro\n\nAfter\n'),
      { insertTable: { rows: 2, columns: 2, location: { index: 7 } } },
    ]);
    assert.deepEqual(r.tables, [
      {
        index: 7,
        rows: 2,
        columns: 2,
        cells: [
          ['h1', 'h2'],
          ['a', '**b**'],
        ],
      },
    ]);
    const found = [
      {
        startIndex: 8,
        cellStarts: [
          [11, 13],
          [16, 18],
        ],
      },
    ];
    assert.deepEqual(tableFillRequests(r.tables, found), [
      ins(18, 'b'),
      bold(18, 19),
      ins(16, 'a'),
      ins(13, 'h2'),
      bold(13, 15),
      ins(11, 'h1'),
      bold(11, 13),
    ]);
  });

  it('ragged and escaped table rows: padded to the widest row, \\| is a literal pipe', () => {
    const r = renderMarkdown('| a | b | c |\n| x \\| y |', { insertAt: 1 });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(r.tables[0]!.cells, [
      ['a', 'b', 'c'],
      ['x | y', '', ''],
    ]);
    assert.match(r.warnings.join(' '), /padded/);
  });

  it('append mode: leading newline, inherited text style and bullets reset, NORMAL_TEXT set explicitly', () => {
    const r = renderMarkdown('x', { insertAt: 17, leadingNewline: true, append: true });
    assert.deepEqual(r.requests, [
      ins(17, '\nx\n'),
      ts(
        18,
        20,
        {},
        'bold,italic,underline,strikethrough,link,weightedFontFamily,fontSize,foregroundColor,backgroundColor',
      ),
      { deleteParagraphBullets: { range: { startIndex: 18, endIndex: 20 } } },
      named(18, 20, 'NORMAL_TEXT'),
    ]);
    assert.equal(r.insertedChars, 3);
  });

  it('unsupported constructs degrade with warnings: images become links, HTML stays text, unclosed fences run to the end', () => {
    const r = renderMarkdown(
      '![chart](https://x.test/c.png)\n![local](gs://b/c.png)\n<div>hi</div>\n```\ncode',
      { insertAt: 1 },
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal((r.requests[0] as any).insertText.text, 'chart\nlocal\n<div>hi</div>\ncode\n');
    assert.deepEqual(r.requests[1], ts(1, 6, { link: { url: 'https://x.test/c.png' } }, 'link'));
    assert.equal(r.warnings.length, 3, r.warnings.join(' | '));
  });
});

describe('renderMarkdown applied to the structural fake', () => {
  it('nested lists land with the right nesting levels and presets; the tabs are gone', () => {
    const { doc } = build('- a\n  - b\n    - c\n- d\n\n1. one\n2. two');
    assert.deepEqual(doc.outline(), [
      'NORMAL_TEXT•0|a',
      'NORMAL_TEXT•1|b',
      'NORMAL_TEXT•2|c',
      'NORMAL_TEXT•0|d',
      'NORMAL_TEXT•0#|one',
      'NORMAL_TEXT•0#|two',
      'NORMAL_TEXT|',
    ]);
  });

  it('two tables and lists around them: every table is filled in the right place, no heading is split', () => {
    const { doc, warnings } = build(
      '## One\n- a\n- b\n| k | v |\n|---|---|\n| x | 1 |\n## Two\n1. n\n| p | q |\n| r | s |\nEnd',
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(doc.outline(), [
      'HEADING_1|One',
      'NORMAL_TEXT•0|a',
      'NORMAL_TEXT•0|b',
      'NORMAL_TEXT|',
      'table 2x2',
      '  [0,0] NORMAL_TEXT|k',
      '  [0,1] NORMAL_TEXT|v',
      '  [1,0] NORMAL_TEXT|x',
      '  [1,1] NORMAL_TEXT|1',
      'NORMAL_TEXT|',
      'HEADING_1|Two',
      'NORMAL_TEXT•0#|n',
      'NORMAL_TEXT|',
      'table 2x2',
      '  [0,0] NORMAL_TEXT|p',
      '  [0,1] NORMAL_TEXT|q',
      '  [1,0] NORMAL_TEXT|r',
      '  [1,1] NORMAL_TEXT|s',
      'NORMAL_TEXT|',
      'NORMAL_TEXT|End',
      'NORMAL_TEXT|',
    ]);
    assert.deepEqual(doc.styleOf('k'), { bold: true }, 'header cells are bold');
    assert.deepEqual(doc.styleOf('x'), {}, 'body cells are not');
  });

  it("the legacy skill's worked example keeps its structure", () => {
    const { doc, warnings } = build(
      [
        '# Q2 Performance Review',
        '> Prepared for Acme Corp — 2026-07-13',
        '## Highlights',
        'Revenue grew **24%** quarter-over-quarter, driven by enterprise expansion.',
        '## Metrics',
        '| Metric        | Q1     | Q2     |',
        '|---------------|--------|--------|',
        '| Revenue       | $1.2M  | $1.5M  |',
        '| New customers | 34     | 41     |',
        '## Growth Trend',
        '![Revenue growth chart](gs://acme-pageforge/charts/growth.png)',
        '## Notes',
        '- All figures are unaudited.',
        '- Enterprise segment now **62%** of ARR.',
      ].join('\n'),
    );
    assert.deepEqual(doc.outline(), [
      'TITLE|Q2 Performance Review',
      'NORMAL_TEXT|Prepared for Acme Corp — 2026-07-13',
      'HEADING_1|Highlights',
      'NORMAL_TEXT|Revenue grew 24% quarter-over-quarter, driven by enterprise expansion.',
      'HEADING_1|Metrics',
      'NORMAL_TEXT|',
      'table 3x3',
      '  [0,0] NORMAL_TEXT|Metric',
      '  [0,1] NORMAL_TEXT|Q1',
      '  [0,2] NORMAL_TEXT|Q2',
      '  [1,0] NORMAL_TEXT|Revenue',
      '  [1,1] NORMAL_TEXT|$1.2M',
      '  [1,2] NORMAL_TEXT|$1.5M',
      '  [2,0] NORMAL_TEXT|New customers',
      '  [2,1] NORMAL_TEXT|34',
      '  [2,2] NORMAL_TEXT|41',
      'NORMAL_TEXT|',
      'HEADING_1|Growth Trend',
      'NORMAL_TEXT|Revenue growth chart',
      'HEADING_1|Notes',
      'NORMAL_TEXT•0|All figures are unaudited.',
      'NORMAL_TEXT•0|Enterprise segment now 62% of ARR.',
      'NORMAL_TEXT|',
    ]);
    assert.deepEqual(doc.styleOf('24%'), { bold: true });
    assert.deepEqual(doc.styleOf('Prepared'), { italic: true });
    assert.deepEqual(warnings, ['images are not rendered yet; the image became a link']);
  });

  it('appending after a heading: the new paragraphs do not inherit the heading style; a second append reuses the trailing empty paragraph', () => {
    const doc = FakeDoc.fromJson({
      documentId: 'd2',
      body: {
        content: [
          {
            paragraph: {
              elements: [{ textRun: { content: 'Title\n' } }],
              paragraphStyle: { namedStyleType: 'HEADING_1' },
            },
          },
        ],
      },
    });
    const r1 = renderMarkdown('Body **one**', {
      insertAt: doc.endIndex - 1,
      leadingNewline: true,
      append: true,
    });
    for (const q of r1.requests) doc.apply(q);
    assert.deepEqual(doc.outline(), ['HEADING_1|Title', 'NORMAL_TEXT|Body one', 'HEADING_1|']);
    const lastStart = doc.toJson().body.content.at(-1).startIndex;
    const r2 = renderMarkdown('- item', { insertAt: lastStart, append: true });
    for (const q of r2.requests) doc.apply(q);
    assert.deepEqual(doc.outline(), [
      'HEADING_1|Title',
      'NORMAL_TEXT|Body one',
      'NORMAL_TEXT•0|item',
      'HEADING_1|',
    ]);
  });

  it('the fake is strict: an insert past the final newline and an empty range are refused', () => {
    const doc = FakeDoc.empty('d3', 't');
    assert.throws(() => doc.apply(ins(2, 'x')), /must be less than the end index/);
    assert.throws(() => doc.apply(bold(1, 1)), /should not be empty/);
  });
});
