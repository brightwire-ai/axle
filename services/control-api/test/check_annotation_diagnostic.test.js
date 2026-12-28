import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ANNOTATION_TEXT_LIMIT,
  buildCheckFailureDiagnostic,
  sanitizeDiagnosticText,
} from '../src/check-annotation-diagnostic.js';

// Assembled from pieces so no secret-shaped literal sits in the source.
const FAKE_TOKEN = ['gh', 'p_', 'A1b2C3d4E5'.repeat(4)].join('');
const MARKER = '[redacted:github-token]';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function failedCheck(extra = {}) {
  return { name: 'build', kind: 'check', state: 'failure', id: '101', ...extra };
}

function failing(outcomes, extra = {}) {
  return { failed: outcomes.length, pending: 0, total: outcomes.length, outcomes, ...extra };
}

test('a pre-run failure with no title or summary reports its annotation', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([failedCheck({ title: '', summary: '' })]),
    annotations: {
      101: [
        {
          annotation_level: 'failure',
          title: null,
          message: 'The job was not started because the account is locked.',
          path: '.github',
          start_line: 1,
        },
      ],
    },
  });
  assert.equal(out.blocksMerge, true);
  assert.equal(out.blockReason, 'checks-failed');
  assert.equal(out.accessError, null);
  assert.deepEqual(out.failures, [
    {
      name: 'build',
      id: '101',
      state: 'failure',
      source: 'annotation',
      text: 'The job was not started because the account is locked.',
      truncated: false,
      redactions: 0,
      path: '.github',
      line: 1,
    },
  ]);
});

test('the first failure-level annotation wins over an earlier warning', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([failedCheck()]),
    annotations: {
      101: [
        { annotation_level: 'warning', title: 'Deprecation', message: 'old runtime' },
        { annotation_level: 'failure', title: 'Startup', message: 'runner lost', start_line: 7 },
        { annotation_level: 'failure', message: 'later failure' },
      ],
    },
  });
  assert.equal(out.failures[0].source, 'annotation');
  assert.equal(out.failures[0].text, 'Startup: runner lost');
  assert.equal(out.failures[0].path, null);
  assert.equal(out.failures[0].line, 7);
});

test('the first annotation is used when none has the failure level', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([failedCheck()]),
    annotations: {
      101: [
        { annotation_level: 'warning', title: 'First', message: null },
        { annotation_level: 'notice', message: 'second' },
      ],
    },
  });
  assert.equal(out.failures[0].text, 'First');
  assert.equal(out.failures[0].line, null);
});

test('an annotation is preferred over the summary, then summary, then title', () => {
  const outcome = failedCheck({ title: 'Build failed', summary: 'Two steps failed' });
  const annotations = { 101: [{ annotation_level: 'failure', message: 'exit code 1' }] };

  const withAnnotation = buildCheckFailureDiagnostic({ checks: failing([outcome]), annotations });
  assert.equal(withAnnotation.failures[0].source, 'annotation');
  assert.equal(withAnnotation.failures[0].text, 'exit code 1');

  const withSummary = buildCheckFailureDiagnostic({ checks: failing([outcome]) });
  assert.equal(withSummary.failures[0].source, 'summary');
  assert.equal(withSummary.failures[0].text, 'Two steps failed');

  const emptyList = buildCheckFailureDiagnostic({
    checks: failing([outcome]),
    annotations: { 101: [] },
  });
  assert.equal(emptyList.failures[0].source, 'summary');

  const withTitle = buildCheckFailureDiagnostic({
    checks: failing([failedCheck({ title: 'Build failed', summary: '  ' })]),
  });
  assert.equal(withTitle.failures[0].source, 'title');
  assert.equal(withTitle.failures[0].text, 'Build failed');
});

test('an annotation with empty title and message counts as no annotation text', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([failedCheck({ summary: 'from summary' })]),
    annotations: { 101: [{ annotation_level: 'failure', title: '', message: ' \n ' }] },
  });
  assert.equal(out.failures[0].source, 'summary');

  const none = buildCheckFailureDiagnostic({
    checks: failing([failedCheck()]),
    annotations: { 101: [{ annotation_level: 'failure', title: null, message: null }] },
  });
  assert.equal(none.failures[0].source, 'none');
  assert.equal(none.failures[0].text, '');
});

test('an unreadable annotation is reported as unavailable, never as no failure', () => {
  const checks = failing([failedCheck()]);
  const cases = [
    { checks, annotationReadErrors: { 101: { status: 403 } } },
    { checks, annotations: { 101: null } },
    { checks, annotations: { 101: 'not a list' } },
  ];
  for (const input of cases) {
    const out = buildCheckFailureDiagnostic(input);
    assert.equal(out.failures[0].source, 'annotation-unavailable');
    assert.match(out.failures[0].text, /could not be read/);
    assert.equal(out.blocksMerge, true);
  }

  const withSummary = buildCheckFailureDiagnostic({
    checks: failing([failedCheck({ summary: 'known reason' })]),
    annotations: { 101: null },
    annotationReadErrors: { 101: { status: 500 } },
  });
  assert.equal(withSummary.failures[0].source, 'summary');

  const notFetched = buildCheckFailureDiagnostic({ checks });
  assert.equal(notFetched.failures[0].source, 'none');
});

test('a failed commit status reports its description', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([
      { name: 'ci/external', kind: 'status', state: 'error', description: 'Deploy failed' },
      { name: 'ci/quiet', kind: 'status', state: 'failure', description: '' },
    ]),
    annotations: { undefined: [{ message: 'must not attach to a status' }] },
  });
  assert.deepEqual(
    out.failures.map((f) => [f.name, f.id, f.state, f.source, f.text]),
    [
      ['ci/external', null, 'error', 'description', 'Deploy failed'],
      ['ci/quiet', null, 'failure', 'none', ''],
    ],
  );
});

test('an outcome with no kind is treated as a check run', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([{ name: 'lint', state: 'timed_out', id: 55 }]),
    annotations: { 55: [{ annotation_level: 'failure', message: 'timed out' }] },
  });
  assert.equal(out.failures[0].source, 'annotation');
  assert.equal(out.failures[0].id, '55');
  assert.equal(out.failures[0].state, 'timed_out');
});

test('annotation maps are read by own property only', () => {
  const outcomes = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'].map((id) =>
    failedCheck({ id }),
  );
  const out = buildCheckFailureDiagnostic({
    checks: failing(outcomes),
    annotations: {},
    annotationReadErrors: {},
  });
  assert.deepEqual(
    out.failures.map((f) => f.source),
    ['none', 'none', 'none', 'none'],
  );
});

test('a refused read names the missing read grants and blocks the merge', () => {
  const out = buildCheckFailureDiagnostic({
    checks: {
      failed: 0,
      pending: 0,
      total: 0,
      unavailable: 'permission',
      missing: ['checks', 'statuses'],
      missingPermissions: ['Checks: Read-only', 'Commit statuses: Read-only'],
      outcomes: [],
    },
  });
  assert.equal(out.blocksMerge, true);
  assert.equal(out.blockReason, 'ci-unavailable');
  assert.equal(out.accessError.code, 'checks-permission');
  assert.deepEqual(out.accessError.missing, ['checks', 'statuses']);
  assert.deepEqual(out.accessError.missingPermissions, [
    'Checks: Read-only',
    'Commit statuses: Read-only',
  ]);
  assert.match(out.accessError.message, /refused/);
  assert.match(out.accessError.message, /App installation/);
  assert.match(out.accessError.message, /Checks: Read-only, Commit statuses: Read-only/);
  assert.doesNotMatch(out.accessError.message, /scope|token/i);
  assert.deepEqual(out.failures, []);
});

test('a refused read falls back to the missing names, then to a generic grant hint', () => {
  const named = buildCheckFailureDiagnostic({
    checks: { unavailable: 'permission', missing: ['checks'] },
  });
  assert.deepEqual(named.accessError.missingPermissions, []);
  assert.match(named.accessError.message, /read grants on the App installation: checks\./);

  const bare = buildCheckFailureDiagnostic({ checks: { unavailable: 'permission' } });
  assert.deepEqual(bare.accessError.missing, []);
  assert.match(bare.accessError.message, /checks and commit statuses/);
  assert.equal(bare.blocksMerge, true);
});

test('a failed lookup is a checks-error and blocks the merge', () => {
  for (const unavailable of ['error', 'rate-limit']) {
    const out = buildCheckFailureDiagnostic({
      checks: { failed: 0, pending: 0, total: 0, unavailable, outcomes: [] },
    });
    assert.equal(out.blocksMerge, true);
    assert.equal(out.blockReason, 'ci-unavailable');
    assert.equal(out.accessError.code, 'checks-error');
    assert.deepEqual(out.accessError.missing, []);
    assert.deepEqual(out.accessError.missingPermissions, []);
    assert.match(out.accessError.message, /lookup failed/);
    assert.match(out.accessError.message, /unknown/);
  }
});

test('malformed or falsy unavailable values fail closed as checks-error', () => {
  for (const unavailable of [false, null, '', 0, Number.NaN, true, {}, []]) {
    const out = buildCheckFailureDiagnostic({
      checks: { failed: 0, pending: 0, total: 1, unavailable, outcomes: [] },
    });
    assert.equal(out.blocksMerge, true);
    assert.equal(out.blockReason, 'ci-unavailable');
    assert.equal(out.accessError.code, 'checks-error');
    assert.deepEqual(out.accessError.missing, []);
    assert.deepEqual(out.accessError.missingPermissions, []);
    assert.match(out.accessError.message, /lookup failed/);
  }

  const failedFirst = buildCheckFailureDiagnostic({
    checks: { failed: 1, pending: 0, total: 1, unavailable: false, outcomes: [] },
  });
  assert.equal(failedFirst.blocksMerge, true);
  assert.equal(failedFirst.blockReason, 'checks-failed');
  assert.equal(failedFirst.accessError.code, 'checks-error');

  const absent = buildCheckFailureDiagnostic({
    checks: { failed: 0, pending: 0, total: 1, unavailable: undefined, outcomes: [] },
  });
  assert.equal(absent.blocksMerge, false);
  assert.equal(absent.blockReason, null);
  assert.equal(absent.accessError, null);
});

test('the block reason mirrors the merge gate, first match wins', () => {
  const reason = (checks) => {
    const out = buildCheckFailureDiagnostic({ checks });
    assert.equal(out.blocksMerge, out.blockReason !== null);
    return out.blockReason;
  };
  assert.equal(reason({ failed: 1, pending: 2, total: 3, unavailable: 'error' }), 'checks-failed');
  assert.equal(reason({ failed: 0, pending: 2, total: 3, unavailable: 'error' }), 'ci-unavailable');
  assert.equal(reason({ failed: 0, pending: 2, total: 3 }), 'checks-pending');
  assert.equal(reason({ failed: 0, pending: 0, total: 0 }), 'no-completed-checks');
  assert.equal(reason({ failed: 0, pending: 0 }), 'no-completed-checks');
  assert.equal(reason({ total: 4 }), 'no-completed-checks');
  assert.equal(reason({ failed: Number.NaN, pending: 0, total: 4 }), 'no-completed-checks');
  assert.equal(reason({ failed: '0', pending: 0, total: 4 }), 'no-completed-checks');
  assert.equal(reason({}), 'no-completed-checks');
  assert.equal(reason({ failed: 0, pending: 0, total: 4 }), null);
});

test('fractional or non-integer check counts fail closed', () => {
  for (const checks of [
    { failed: 0, pending: 0, total: 1.5 },
    { failed: 0, pending: 0, total: 0.5 },
    { failed: -0.5, pending: 0, total: 1 },
    { failed: 0, pending: -0.5, total: 1 },
    { failed: 0, pending: 0, total: -1 },
    { failed: 0, pending: 0, total: Number.POSITIVE_INFINITY },
  ]) {
    const out = buildCheckFailureDiagnostic({ checks });
    assert.equal(out.blocksMerge, true);
    assert.equal(out.blockReason, 'no-completed-checks');
    assert.equal(out.accessError, null);
  }

  const fractionalFailed = buildCheckFailureDiagnostic({
    checks: { failed: 0.5, pending: 0, total: 1 },
  });
  assert.equal(fractionalFailed.blocksMerge, true);
  assert.equal(fractionalFailed.blockReason, 'checks-failed');

  const fractionalPending = buildCheckFailureDiagnostic({
    checks: { failed: 0, pending: 0.5, total: 1 },
  });
  assert.equal(fractionalPending.blocksMerge, true);
  assert.equal(fractionalPending.blockReason, 'checks-pending');

  const valid = buildCheckFailureDiagnostic({ checks: { failed: 0, pending: 0, total: 1 } });
  assert.equal(valid.blocksMerge, false);
  assert.equal(valid.blockReason, null);
  assert.equal(valid.accessError, null);
});

test('a missing or malformed input fails closed', () => {
  for (const input of [undefined, null, 'x', 7, [], {}, { checks: null }, { checks: [] }]) {
    const out = buildCheckFailureDiagnostic(input);
    assert.deepEqual(out, {
      blocksMerge: true,
      blockReason: 'checks-failed',
      accessError: null,
      failures: [],
    });
  }
  const odd = buildCheckFailureDiagnostic({
    checks: { failed: 1, total: 1, outcomes: [null, 'x', { state: 'failure' }, { name: 'n' }] },
    annotations: 'nope',
    annotationReadErrors: null,
  });
  assert.deepEqual(
    odd.failures.map((f) => [f.name, f.id, f.state, f.source]),
    [
      ['', null, 'failure', 'none'],
      ['n', null, 'unknown', 'none'],
    ],
  );
});

test('all successful checks do not block and list no failure', () => {
  const out = buildCheckFailureDiagnostic({
    checks: {
      failed: 0,
      pending: 0,
      total: 3,
      outcomes: [
        { name: 'a', kind: 'check', state: 'success', id: '1', summary: 'ok' },
        { name: 'b', kind: 'check', state: 'neutral', id: '2' },
        { name: 'c', kind: 'status', state: 'success', description: 'fine' },
      ],
    },
    annotations: { 1: [{ annotation_level: 'warning', message: 'slow' }] },
  });
  assert.deepEqual(out, { blocksMerge: false, blockReason: null, accessError: null, failures: [] });
});

test('passed, neutral, skipped and pending outcomes are not listed as failures', () => {
  const outcomes = [
    { name: 'ok', kind: 'check', state: 'success', id: '1' },
    { name: 'neutral', kind: 'check', state: 'neutral', id: '2' },
    { name: 'skipped', kind: 'check', state: 'skipped', id: '3' },
    { name: 'running', kind: 'check', state: 'pending', id: '4' },
    { name: 'waiting', kind: 'status', state: 'pending', description: 'queued' },
    { name: 'cancelled', kind: 'check', state: 'cancelled', id: '5', title: 'Cancelled' },
    { name: 'red', kind: 'status', state: 'failure', description: 'broken' },
  ];
  const out = buildCheckFailureDiagnostic({
    checks: { failed: 2, pending: 2, total: 5, outcomes },
  });
  assert.equal(out.blockReason, 'checks-failed');
  assert.deepEqual(
    out.failures.map((f) => f.name),
    ['cancelled', 'red'],
  );
});

test('sanitizing drops control characters and collapses whitespace', () => {
  const raw = '  line\u0000 one\r\n\tline\u001b[31m   two\u007f​ ‮end  ';
  assert.deepEqual(sanitizeDiagnosticText(raw), {
    text: 'line one line[31m two end',
    truncated: false,
    redactions: 0,
  });
});

test('sanitizing returns empty for a non-string or empty input', () => {
  const empty = { text: '', truncated: false, redactions: 0 };
  for (const value of [undefined, null, '', ' \n\t ', 42, {}, ['a'], true]) {
    assert.deepEqual(sanitizeDiagnosticText(value), empty);
  }
});

test('sanitizing truncates long text and ends it with an ellipsis', () => {
  assert.equal(ANNOTATION_TEXT_LIMIT, 500);
  const exact = sanitizeDiagnosticText('a'.repeat(500));
  assert.equal(exact.truncated, false);
  assert.equal(exact.text.length, 500);

  const long = sanitizeDiagnosticText('a'.repeat(501));
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 500);
  assert.ok(long.text.endsWith('…'));

  const short = sanitizeDiagnosticText('one two three four', 8);
  assert.deepEqual(short, { text: 'one two…', truncated: true, redactions: 0 });
  assert.equal(sanitizeDiagnosticText('abc', 0).text, 'abc');

  // A surrogate pair at the cut is dropped whole.
  const pair = sanitizeDiagnosticText(`${'a'.repeat(498)}\u{1F600}tail`);
  assert.equal(pair.text, `${'a'.repeat(498)}…`);
});

test('sanitizing redacts secret-shaped values', () => {
  const out = sanitizeDiagnosticText(`push failed for ${FAKE_TOKEN} on retry`);
  assert.deepEqual(out, {
    text: `push failed for ${MARKER} on retry`,
    truncated: false,
    redactions: 1,
  });
  // A control character inside a value does not hide it from redaction.
  const split = sanitizeDiagnosticText(`${FAKE_TOKEN.slice(0, 20)}\u0000${FAKE_TOKEN.slice(20)}`);
  assert.equal(split.text, MARKER);
});

test('truncation never splits a redaction marker', () => {
  const head = 'x'.repeat(490);
  const cutInside = sanitizeDiagnosticText(`${head} ${FAKE_TOKEN} and a long tail`);
  assert.equal(cutInside.text, `${head}…`);
  assert.equal(cutInside.truncated, true);
  assert.equal(cutInside.redactions, 1);
  assert.ok(!cutInside.text.includes(FAKE_TOKEN.slice(0, 8)));

  const fits = sanitizeDiagnosticText(`${'x'.repeat(400)} ${FAKE_TOKEN} ${'y'.repeat(200)}`);
  assert.equal(fits.text.length, 500);
  assert.ok(fits.text.includes(`${MARKER} y`));
  assert.ok(fits.text.endsWith('…'));

  for (let pad = 470; pad <= 500; pad++) {
    const { text } = sanitizeDiagnosticText(`${'x'.repeat(pad)} ${FAKE_TOKEN} tail tail tail`);
    assert.ok(text.length <= ANNOTATION_TEXT_LIMIT);
    assert.doesNotMatch(text.replaceAll(MARKER, ''), /\[|redacted|ghp_/);
  }
});

test('every reported text is sanitized and bounded', () => {
  const out = buildCheckFailureDiagnostic({
    checks: failing([
      failedCheck({ name: `build\u0000 ${FAKE_TOKEN}`, state: 'failure' }),
      { name: 'ci/status', kind: 'status', state: 'failure', description: `d ${FAKE_TOKEN}` },
      failedCheck({ id: '102', summary: `s\n\n${'z'.repeat(600)}` }),
    ]),
    annotations: {
      101: [
        {
          annotation_level: 'failure',
          title: `Leaked ${FAKE_TOKEN}`,
          message: `again\u0007 ${FAKE_TOKEN}\n${'m'.repeat(600)}`,
          path: `src/\u0000${'p'.repeat(400)}`,
          start_line: 2.5,
        },
      ],
    },
  });
  const [check, status, summary] = out.failures;
  assert.equal(check.name, `build ${MARKER}`);
  assert.ok(check.text.startsWith(`Leaked ${MARKER}: again ${MARKER} mmm`));
  assert.equal(check.redactions, 2);
  assert.equal(check.truncated, true);
  assert.equal(check.path.length, 300);
  assert.ok(check.path.startsWith('src/ppp'));
  assert.equal(check.line, null);
  assert.deepEqual(
    [status.source, status.text, status.redactions],
    ['description', `d ${MARKER}`, 1],
  );
  assert.equal(summary.source, 'summary');
  assert.equal(summary.truncated, true);
  for (const failure of out.failures) {
    assert.ok(failure.text.length <= ANNOTATION_TEXT_LIMIT);
    assert.ok(!JSON.stringify(failure).includes(FAKE_TOKEN));
  }
});

function fullInput() {
  return {
    checks: {
      failed: 2,
      pending: 1,
      total: 4,
      unavailable: 'permission',
      missing: ['checks', 'statuses'],
      missingPermissions: ['Checks: Read-only', 'Commit statuses: Read-only'],
      outcomes: [
        failedCheck({ title: '', summary: '' }),
        failedCheck({ id: '102', name: 'test' }),
        { name: 'ci/status', kind: 'status', state: 'failure', description: `d ${FAKE_TOKEN}` },
        { name: 'ok', kind: 'check', state: 'success', id: '103' },
      ],
    },
    annotations: {
      101: [
        { annotation_level: 'warning', title: 'w', message: 'm', path: 'a.js', start_line: 3 },
        { annotation_level: 'failure', title: 'f', message: `  ${'q'.repeat(700)}`, path: null },
      ],
      102: null,
    },
    annotationReadErrors: { 102: { status: 404 } },
  };
}

test('inputs are not mutated', () => {
  const input = deepFreeze(fullInput());
  const out = buildCheckFailureDiagnostic(input);
  assert.deepEqual(input, fullInput());
  assert.equal(out.failures.length, 3);
  assert.equal(out.failures[1].source, 'annotation-unavailable');
  // The result shares no array with the input.
  out.accessError.missing.push('extra');
  assert.deepEqual(input.checks.missing, ['checks', 'statuses']);
});

test('the same input gives the same output', () => {
  const input = fullInput();
  const first = buildCheckFailureDiagnostic(input);
  const second = buildCheckFailureDiagnostic(input);
  assert.deepEqual(first, second);
  assert.deepEqual(buildCheckFailureDiagnostic(fullInput()), first);
  for (const failure of first.failures) {
    assert.deepEqual(sanitizeDiagnosticText(failure.text), {
      text: failure.text,
      truncated: false,
      redactions: 0,
    });
  }
});
