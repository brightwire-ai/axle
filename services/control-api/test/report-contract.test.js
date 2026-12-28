// Card report contract `hub-card-report.v1` (PRD hub-admin-kit 6.11, HAK-PM PM2): the pure parser, the
// fast path carrying a `## REPORT`'s `### Learned` lines on its comment records and REPORT events (with the
// card and comment id, the memory sources route's source), and the sweep's REPORT_NO_LEARNED nudge — kit
// harness kinds only, once per report, never a stall or a turn, never on a `coding-agent` state report.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyComments, coalesceEvents, commentRecord } from '../src/fastpath.js';
import {
  hasLearned,
  isContractBlock,
  isHarnessReport,
  LEARNED_KINDS,
  learnedLines,
  REPORT_CONTRACT,
  REPORT_HARNESS_KINDS,
  reportKindOf,
} from '../src/report-contract.js';
import {
  DEFAULT_THRESHOLDS,
  evaluateBoard,
  renderSweepComment,
  SWEEP_RULES,
} from '../src/sweep.js';

const NOW = Date.parse('2026-11-01T12:00:00.000Z');
const h = (n) => new Date(NOW - n * 3600_000).toISOString();

const REPORT_TEXT = [
  'Migrated the manifest reader and pinned the columns.',
  '',
  '### Done',
  '- merged datasets/projects/manifest.json (#12)',
  '### Verified',
  '- node --test: 14 pass, 0 fail',
  '### Learned',
  '- the manifest reader needs a trailing newline (source: datasets/README.md)',
  '- rule: a card report ends with a `### Learned` section',
  '- decision: casey approved the column set on 2026-10-30',
  '- ```',
  '- a bullet inside a fence is not a learned line',
  '- ```',
  '### Next',
  '- none',
  'RESULT: PASS manifest migrated',
].join('\n');

test('learnedLines: fact, rule and decision in order; fenced lines skipped; section ends at ### Next', () => {
  assert.deepEqual(learnedLines(REPORT_TEXT), [
    {
      text: 'the manifest reader needs a trailing newline (source: datasets/README.md)',
      kind: 'fact',
    },
    { text: 'a card report ends with a `### Learned` section', kind: 'rule' },
    { text: 'casey approved the column set on 2026-10-30', kind: 'decision' },
  ]);
  assert.deepEqual(
    learnedLines('## REPORT cursor\nno sections\nRESULT: PASS'),
    [],
    'no Learned section: nothing',
  );
  assert.deepEqual(learnedLines(null), []);
  assert.deepEqual(
    learnedLines('### Learned\n- none'),
    [{ text: 'none', kind: 'fact' }],
    '`- none` is the explicit empty answer',
  );
  // a plain (unbulleted) line and an indented continuation are one item; CRLF tolerated
  assert.deepEqual(learnedLines('### Learned\r\nfirst line continued here\r\n- second'), [
    { text: 'first line continued here', kind: 'fact' },
    { text: 'second', kind: 'fact' },
  ]);
  assert.deepEqual([...LEARNED_KINDS], ['fact', 'rule', 'decision']);
});

test('hasLearned, isContractBlock, reportKindOf: the contract shape checks reporting.js and the sweep use', () => {
  assert.equal(REPORT_CONTRACT, 'hub-card-report.v1');
  assert.equal(hasLearned(REPORT_TEXT), true);
  assert.equal(hasLearned('## REPORT cursor\nRESULT: PASS'), false);
  assert.equal(isContractBlock(REPORT_TEXT), true);
  assert.equal(isContractBlock('### learned'), true, 'case-insensitive heading');
  assert.equal(
    isContractBlock('RESULT: FAIL late merge'),
    true,
    'a RESULT line alone is the contract',
  );
  assert.equal(isContractBlock('just a paragraph'), false);
  assert.equal(isContractBlock('#### Done'), false, 'four hashes is not the contract heading');
  assert.equal(reportKindOf('## REPORT coding-agent\nstate: **succeeded**'), 'coding-agent');
  assert.equal(reportKindOf(`## REPORT cursor\n${REPORT_TEXT}`), 'cursor');
  assert.equal(reportKindOf(REPORT_TEXT), null, 'no REPORT heading: no kind');
  assert.equal(reportKindOf('## REPORT\nno kind'), null);
});

test('isHarnessReport: kit harness kinds only; a coding-agent state report is never a harness report', () => {
  assert.deepEqual([...REPORT_HARNESS_KINDS], ['claude-code', 'cursor', 'codex', 'grok-bot']);
  const seen = (o) => isHarnessReport({ shape: 'REPORT', kind: null, text: '', ...o });
  for (const kind of ['claude-code', 'cursor', 'codex', 'grok-bot']) {
    assert.equal(seen({ kind }), true, kind);
    assert.equal(
      seen({ kind: null, text: `## REPORT ${kind}\nRESULT: PASS` }),
      true,
      `${kind} parsed from the heading`,
    );
  }
  assert.equal(seen({ kind: 'coding-agent' }), false, 'the runner state voice');
  assert.equal(
    seen({ kind: null, text: '## REPORT coding-agent\nstate: **succeeded**' }),
    false,
    'a state report parsed from the heading',
  );
  assert.equal(seen({ kind: 'progress' }), false, 'a persona progress report');
  assert.equal(seen({ kind: 'claude-code', shape: 'REVIEW' }), false, 'only REPORT');
  assert.equal(seen({ kind: 'claude-code', shape: null, text: 'no heading at all' }), false);
  assert.equal(isHarnessReport(null), false);
  assert.equal(seen({ kind: 'CLAUDE-CODE' }), true, 'kind is case-insensitive');
  assert.equal(
    isHarnessReport({ shape: 'REPORT', kind: 'claude-code' }, ['cursor']),
    false,
    'a narrowed kinds list',
  );
});

test('fastpath commentRecord: a REPORT comment record carries its Learned lines; classifyComments puts the card id and comment id on them', () => {
  const rec = commentRecord({
    id: 'k9',
    by: 'cursor_agent',
    createdAt: h(1),
    shape: 'REPORT',
    kind: 'cursor',
    text: REPORT_TEXT,
  });
  assert.deepEqual(rec.learned, learnedLines(REPORT_TEXT));
  assert.deepEqual(
    commentRecord({
      id: 'k8',
      by: 'cursor_agent',
      createdAt: h(1),
      shape: 'DISPATCH',
      kind: null,
      text: REPORT_TEXT,
    }).learned,
    undefined,
    'only REPORT records parse',
  );
  assert.deepEqual(
    commentRecord({
      id: 'k7',
      by: 'casey',
      createdAt: h(1),
      text: 'a human comment',
      shape: null,
      kind: null,
    }),
    { id: 'k7', by: 'casey', text: 'a human comment', at: h(1), shape: null, kind: null },
    'a non-report record is unchanged',
  );

  const c = {
    id: 'C01',
    name: 'C01 — unit',
    list: 'In Progress',
    lastComment: null,
    state: { card: 'C01' },
  };
  const events = classifyComments(c, [rec], {
    cursorAt: h(30),
    owner: 'owner-persona',
    agents: ['owner-persona', 'cursor-agent'],
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].rule, 'REPORT');
  assert.deepEqual(
    events[0].learned,
    learnedLines(REPORT_TEXT).map((l) => ({ ...l, cardId: 'C01', commentId: 'k9' })),
    'the memory feed: text, kind, card id, comment id',
  );
  const bare = classifyComments(
    c,
    [
      commentRecord({
        id: 'k6',
        by: 'cursor_agent',
        createdAt: h(1),
        shape: 'REPORT',
        kind: 'cursor',
        text: '## REPORT cursor\nRESULT: PASS',
      }),
    ],
    { cursorAt: h(30), owner: 'owner-persona', agents: ['owner-persona', 'cursor-agent'] },
  );
  assert.equal('learned' in bare[0], false, 'a report with nothing learned carries no learned key');

  const kept = coalesceEvents(events);
  assert.deepEqual(
    kept[0].learned,
    events[0].learned,
    'coalescing one report keeps the card id and comment id',
  );
  const mention = {
    rule: 'MENTION',
    cardId: 'C01',
    target: 'owner-persona',
    by: 'casey',
    at: h(0),
    commentId: 'm1',
    detail: 'mentioned',
    via: null,
    reason: null,
  };
  const dropped = coalesceEvents([...events, mention]);
  assert.equal(dropped[0].rule, 'MENTION');
  assert.equal(
    'learned' in dropped[0],
    false,
    "a stronger event does not keep another comment's learned lines",
  );
});

// ---------------------------------------------------------------------------
// REPORT_NO_LEARNED (sweep)

const LIST_NAMES = ['Backlog', 'In Progress', 'QA', 'Question', 'Blockers', 'Human Review', 'Done'];
function card(o) {
  return {
    id: o.id,
    name: `${o.id} — unit`,
    listId: `l-${LIST_NAMES.indexOf(o.list)}`,
    list: o.list,
    labels: [],
    assignees: ['owner-persona'],
    dueDate: null,
    isDueCompleted: false,
    overdue: false,
    createdAt: h(48),
    updatedAt: h(1),
    state: { card: o.id, status: 'backlog', owner_type: 'persona' },
    stateError: null,
    lastComment:
      o.lastComment === undefined
        ? { shape: 'REPORT', kind: o.lastCommentKind || 'cursor', by: 'cursor-agent', at: h(1) }
        : o.lastComment,
  };
}
const board = (cards) => ({
  board: { id: 'b1', name: 'Contract board', projectId: 'p1' },
  lists: LIST_NAMES.map((n, i) => ({ id: `l-${i}`, name: n, cards: 0 })),
  epic: null,
  cards,
  generatedAt: new Date(NOW).toISOString(),
});
const view = (o) => ({
  id: o.id ?? `c${Math.random().toString(36).slice(2, 8)}`,
  by: o.by ?? 'cursor-agent',
  text: o.text ?? '## REPORT cursor\nall done\nRESULT: PASS',
  at: o.at ?? h(1),
  shape: o.shape ?? 'REPORT',
  kind: o.kind ?? 'cursor',
  runnerId: o.runnerId ?? null,
});
const ctx = (o = {}) => ({
  now: NOW,
  thresholds: DEFAULT_THRESHOLDS,
  runners: [],
  comments: {},
  descriptions: {},
  priorFindings: {},
  ...o,
});
const nudgesOf = (r) => r.findings.filter((f) => f.rule === 'REPORT_NO_LEARNED');

test('REPORT_NO_LEARNED: one nudge per kit harness report without ### Learned; a report with Learned, a coding-agent state report and an old report are left alone', () => {
  assert.ok(SWEEP_RULES.includes('REPORT_NO_LEARNED'));
  const bare = view({ id: 'r1' });
  const learned = view({ id: 'r2', text: REPORT_TEXT });
  const stateReport = view({
    id: 'r3',
    by: 'coding-agent',
    kind: 'coding-agent',
    text: '## REPORT coding-agent\nstate: **succeeded**',
  });
  const old = view({ id: 'r4', at: h(30) });
  const b = board([card({ id: 'C01', list: 'Backlog' })]);
  const comments = { C01: [old, stateReport, learned, bare] };
  const r = evaluateBoard(b, ctx({ reportComments: comments }));
  assert.equal(nudgesOf(r).length, 1, 'only the bare kit harness report inside the lookback');
  const f = nudgesOf(r)[0];
  assert.equal(f.cardId, 'C01');
  assert.equal(f.action, 'nudge', 'a comment only');
  assert.equal(f.escalate, false, 'never a stall');
  assert.deepEqual(f.labels, []);
  assert.equal(f.commentId, 'r1');
  assert.equal(f.reportKind, 'cursor');
  assert.match(f.detail, /## REPORT cursor by cursor-agent .* has no ### Learned section/);
  assert.ok(
    !r.findings.some((x) => x.rule !== 'REPORT_NO_LEARNED'),
    'the fixture card fires nothing else',
  );
  assert.match(
    renderSweepComment(f, { mode: 'comment', runId: 'run-1' }),
    /^## SWEEP REPORT_NO_LEARNED\n[\s\S]*\nreport: r1\n[\s\S]*once per report\.\n/m,
  );
  assert.match(renderSweepComment(f, {}), /no model was called/);

  // once per report: the second sweep run knows the comment id and stays quiet
  const again = evaluateBoard(b, ctx({ reportComments: comments, nudgedReports: new Set(['r1']) }));
  assert.equal(nudgesOf(again).length, 0, 'a nudged report is not nudged again');
  // two bare reports on the card: one nudge each
  const two = evaluateBoard(
    b,
    ctx({
      reportComments: {
        C01: [
          bare,
          view({ id: 'r5', kind: 'claude-code', text: '## REPORT claude-code\nRESULT: PASS' }),
        ],
      },
    }),
  );
  assert.deepEqual(
    nudgesOf(two)
      .map((x) => x.commentId)
      .sort(),
    ['r1', 'r5'],
  );
  // a nudge already on the card for this report counts as sent
  const answered = evaluateBoard(
    b,
    ctx({
      reportComments: {
        C01: [
          bare,
          view({
            id: 'n1',
            by: 'control-api',
            shape: 'SWEEP',
            kind: 'REPORT_NO_LEARNED',
            text: '## SWEEP REPORT_NO_LEARNED\n...\nreport: r1\nsweep: comment; run run-0',
          }),
        ],
      },
    }),
  );
  assert.equal(nudgesOf(answered).length, 0);
  // a nudge naming another report does not silence this one
  const other = evaluateBoard(
    b,
    ctx({
      reportComments: {
        C01: [
          bare,
          view({
            id: 'n2',
            by: 'control-api',
            shape: 'SWEEP',
            kind: 'REPORT_NO_LEARNED',
            text: '## SWEEP REPORT_NO_LEARNED\n...\nreport: r9\nsweep: comment',
          }),
        ],
      },
    }),
  );
  assert.equal(nudgesOf(other).length, 1);
  // the rule is off with an empty kinds list
  assert.equal(
    nudgesOf(evaluateBoard(b, ctx({ reportComments: comments, reportKinds: [] }))).length,
    0,
  );
  // a narrowed kinds list only nudges those kinds
  const narrowed = evaluateBoard(
    b,
    ctx({
      reportComments: {
        C01: [view({ id: 'r6', kind: 'grok-bot', text: '## REPORT grok-bot\nRESULT: PASS' })],
      },
      reportKinds: ['claude-code', 'cursor', 'codex'],
    }),
  );
  assert.equal(nudgesOf(narrowed).length, 0);
});

test('REPORT_NO_LEARNED: already-fetched sweep comments are read without a second board pass', () => {
  const b = board([card({ id: 'C01', list: 'Backlog' })]);
  const r = evaluateBoard(
    b,
    ctx({
      comments: {
        C01: [view({ id: 'r1', kind: 'claude-code', text: '## REPORT claude-code\nRESULT: PASS' })],
      },
    }),
  );
  assert.equal(
    nudgesOf(r).length,
    1,
    'comments fetched for other rules are reused (no extra reads)',
  );
});
