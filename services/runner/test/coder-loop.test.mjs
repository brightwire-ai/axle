import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COMPLETION_MARKER,
  decideNextPass,
  decideReviewRetry,
  freshPassContext,
  hasCompletionMarker,
  LOOP_DEFAULTS,
  parseTypedReview,
  REVIEW_SCORE_MAX,
  REVIEW_SCORE_MIN,
  reviewBlocksPullRequest,
} from '../src/coder-loop.mjs';

const SECRET = 'sk-do-not-echo-12345';
const validReview = { summary: 'Looks right.', score: 8, blockingFindings: [] };
const json = (value) => JSON.stringify(value);

test('constants', () => {
  assert.equal(COMPLETION_MARKER, 'AXLE_RUN_COMPLETE');
  assert.deepEqual(LOOP_DEFAULTS, { maxPasses: 3, hangGraceMs: 60_000 });
  assert.ok(Object.isFrozen(LOOP_DEFAULTS));
  assert.equal(REVIEW_SCORE_MIN, 0);
  assert.equal(REVIEW_SCORE_MAX, 10);
});

test('marker counts only as a whole trimmed line', () => {
  assert.equal(hasCompletionMarker('AXLE_RUN_COMPLETE'), true);
  assert.equal(hasCompletionMarker('done\n  AXLE_RUN_COMPLETE \t\nbye'), true);
  assert.equal(hasCompletionMarker('done\r\nAXLE_RUN_COMPLETE\r\n'), true);
  assert.equal(hasCompletionMarker('I will print AXLE_RUN_COMPLETE when done'), false);
  assert.equal(hasCompletionMarker('AXLE_RUN_COMPLETE.'), false);
  assert.equal(hasCompletionMarker('`AXLE_RUN_COMPLETE`'), false);
  assert.equal(hasCompletionMarker('axle_run_complete'), false);
  assert.equal(hasCompletionMarker(''), false);
  for (const value of [
    undefined,
    null,
    7,
    ['AXLE_RUN_COMPLETE'],
    { output: 'AXLE_RUN_COMPLETE' },
  ]) {
    assert.equal(hasCompletionMarker(value), false);
  }
});

test('marker stops the loop', () => {
  const done = { action: 'complete', reason: 'marker', nextPass: null };
  assert.deepEqual(
    decideNextPass({ pass: 1, output: 'ok\nAXLE_RUN_COMPLETE\n', exit: 'exited' }),
    done,
  );
  assert.deepEqual(
    decideNextPass({ pass: 3, maxPasses: 3, output: 'AXLE_RUN_COMPLETE', exit: 'exited' }),
    done,
  );
  assert.deepEqual(decideNextPass({ pass: 1, output: 'AXLE_RUN_COMPLETE', exit: 'timeout' }), done);
});

test('no marker with output continues until maxPasses, then pass-cap', () => {
  assert.deepEqual(decideNextPass({ pass: 1, output: 'working', exit: 'exited' }), {
    action: 'continue',
    reason: 'no-marker',
    nextPass: 2,
  });
  assert.deepEqual(decideNextPass({ pass: 2, output: 'working', exit: 'exited' }), {
    action: 'continue',
    reason: 'no-marker',
    nextPass: 3,
  });
  assert.deepEqual(decideNextPass({ pass: 3, output: 'working', exit: 'exited' }), {
    action: 'fail',
    reason: 'pass-cap',
    nextPass: null,
  });
  assert.deepEqual(decideNextPass({ pass: 1, maxPasses: 1, output: 'working', exit: 'exited' }), {
    action: 'fail',
    reason: 'pass-cap',
    nextPass: null,
  });
  // The marker inside a sentence is not a marker.
  assert.equal(
    decideNextPass({ pass: 1, output: 'not yet AXLE_RUN_COMPLETE', exit: 'exited' }).action,
    'continue',
  );
});

test('silence before the marker fails', () => {
  const silent = { action: 'fail', reason: 'silence-before-marker', nextPass: null };
  for (const output of ['', '  \n\t\r\n', undefined, null, 42]) {
    assert.deepEqual(decideNextPass({ pass: 1, output, exit: 'exited' }), silent);
  }
});

test('timeout or hang without the marker continues under the cap, then pass-cap', () => {
  for (const exit of ['timeout', 'hang']) {
    for (const output of ['', 'partial']) {
      assert.deepEqual(decideNextPass({ pass: 1, output, exit }), {
        action: 'continue',
        reason: exit,
        nextPass: 2,
      });
      assert.deepEqual(decideNextPass({ pass: 3, output, exit }), {
        action: 'fail',
        reason: 'pass-cap',
        nextPass: null,
      });
    }
  }
});

test('hang after the marker counts as success', () => {
  assert.deepEqual(decideNextPass({ pass: 2, output: 'AXLE_RUN_COMPLETE\n', exit: 'hang' }), {
    action: 'complete',
    reason: 'marker',
    nextPass: null,
  });
  assert.deepEqual(decideNextPass({ pass: 2, output: '', exit: 'hang', markerSeenBefore: true }), {
    action: 'complete',
    reason: 'marker',
    nextPass: null,
  });
});

test('coder error fails, with or without the marker', () => {
  assert.deepEqual(decideNextPass({ pass: 1, output: 'AXLE_RUN_COMPLETE', exit: 'error' }), {
    action: 'fail',
    reason: 'coder-error-after-marker',
    nextPass: null,
  });
  assert.deepEqual(
    decideNextPass({ pass: 1, output: 'x', exit: 'error', markerSeenBefore: true }),
    {
      action: 'fail',
      reason: 'coder-error-after-marker',
      nextPass: null,
    },
  );
  for (const output of ['boom', '']) {
    assert.deepEqual(decideNextPass({ pass: 1, output, exit: 'error' }), {
      action: 'fail',
      reason: 'coder-error',
      nextPass: null,
    });
  }
});

test('markerSeenBefore is honored only when exactly true', () => {
  assert.equal(
    decideNextPass({ pass: 1, output: 'more', exit: 'exited', markerSeenBefore: true }).action,
    'complete',
  );
  for (const markerSeenBefore of ['true', 1, {}, false, null]) {
    assert.equal(
      decideNextPass({ pass: 1, output: 'more', exit: 'exited', markerSeenBefore }).action,
      'continue',
    );
  }
});

test('invalid maxPasses fails closed', () => {
  for (const maxPasses of [0, -1, 11, 2.5, '3', null, NaN, Infinity, {}]) {
    assert.deepEqual(
      decideNextPass({ pass: 1, maxPasses, output: 'AXLE_RUN_COMPLETE', exit: 'exited' }),
      { action: 'fail', reason: 'invalid-max-passes', nextPass: null },
    );
  }
  assert.equal(
    decideNextPass({ pass: 10, maxPasses: 10, output: 'AXLE_RUN_COMPLETE', exit: 'exited' }).action,
    'complete',
  );
});

test('invalid pass, exit, or argument fails closed', () => {
  for (const pass of [0, -1, 1.5, '1', null, undefined, NaN, 4]) {
    assert.deepEqual(decideNextPass({ pass, output: 'AXLE_RUN_COMPLETE', exit: 'exited' }), {
      action: 'fail',
      reason: 'invalid-pass',
      nextPass: null,
    });
  }
  for (const exit of ['done', 'EXITED', '', undefined, null, 0, ['exited'], 'toString']) {
    assert.deepEqual(decideNextPass({ pass: 1, output: 'AXLE_RUN_COMPLETE', exit }), {
      action: 'fail',
      reason: 'invalid-exit',
      nextPass: null,
    });
  }
  for (const input of [undefined, null, 'exited', 3, []]) {
    assert.deepEqual(decideNextPass(input), {
      action: 'fail',
      reason: 'invalid-input',
      nextPass: null,
    });
  }
});

test('the result has only action, reason, and nextPass, and never echoes output', () => {
  const outputs = [`${SECRET}\nAXLE_RUN_COMPLETE`, SECRET, ''];
  for (const output of outputs) {
    for (const exit of ['exited', 'timeout', 'hang', 'error', SECRET]) {
      for (const pass of [1, 3]) {
        const result = decideNextPass({ pass, output, exit, transcript: SECRET });
        assert.deepEqual(Object.keys(result).sort(), ['action', 'nextPass', 'reason']);
        assert.ok(!json(result).includes(SECRET));
        assert.equal(result.nextPass, result.action === 'continue' ? pass + 1 : null);
      }
    }
  }
});

test('freshPassContext copies only durable card fields', () => {
  const cardState = {
    checklist: ['add test', 'fix bug'],
    brief: 'Fix the thing.',
    verify: ['cmd: npm test'],
    owns: ['services/runner/**'],
    transcript: SECRET,
    messages: [{ role: 'assistant', content: SECRET }],
    history: [SECRET],
    output: SECRET,
  };
  const context = freshPassContext({ pass: 2, cardState, transcript: SECRET, messages: [SECRET] });
  assert.deepEqual(context, {
    pass: 2,
    state: {
      checklist: ['add test', 'fix bug'],
      brief: 'Fix the thing.',
      verify: ['cmd: npm test'],
      owns: ['services/runner/**'],
    },
  });
  assert.ok(!json(context).includes(SECRET));

  // No shared references with the caller.
  assert.notEqual(context.state.checklist, cardState.checklist);
  assert.notEqual(context.state.verify, cardState.verify);
  assert.notEqual(context.state.owns, cardState.owns);
  context.state.checklist.push('mutated');
  context.state.owns.length = 0;
  assert.deepEqual(cardState.checklist, ['add test', 'fix bug']);
  assert.deepEqual(cardState.owns, ['services/runner/**']);
});

test('freshPassContext applies caps and drops non-string entries', () => {
  const context = freshPassContext({
    pass: 1,
    cardState: {
      checklist: [1, null, { text: 'x' }, ...Array.from({ length: 300 }, (_, i) => `item ${i}`)],
      brief: 'é'.repeat(5_000),
      verify: Array.from({ length: 150 }, (_, i) => `v${i}`),
      owns: ['a/**', 7, ['b'], '😀'.repeat(400)],
    },
  });
  assert.equal(context.state.checklist.length, 200);
  assert.equal(context.state.checklist[0], 'item 0');
  assert.equal(context.state.verify.length, 100);
  // 'é' is two bytes: 7,500 bytes hold 3,750 of them.
  assert.equal(context.state.brief, 'é'.repeat(3_750));
  assert.equal(Buffer.byteLength(context.state.brief), 7_500);
  // A four-byte character is never split.
  assert.deepEqual(context.state.owns, ['a/**', '😀'.repeat(250)]);

  // An odd byte budget drops the character that would not fit.
  const odd = freshPassContext({ pass: 1, cardState: { brief: `a${'é'.repeat(5_000)}` } });
  assert.equal(odd.state.brief, `a${'é'.repeat(3_749)}`);
  assert.equal(Buffer.byteLength(odd.state.brief), 7_499);
});

test('freshPassContext yields empty defaults and never throws', () => {
  const empty = { checklist: [], brief: '', verify: [], owns: [] };
  assert.deepEqual(freshPassContext({ pass: 1 }), { pass: 1, state: empty });
  for (const input of [undefined, null, 'x', 3, []]) {
    assert.deepEqual(freshPassContext(input), { pass: 1, state: empty });
  }
  for (const pass of [0, -2, 1.5, '2', null, NaN]) {
    assert.equal(freshPassContext({ pass, cardState: {} }).pass, 1);
  }
  for (const cardState of [null, 'brief', 3, ['a']]) {
    assert.deepEqual(freshPassContext({ pass: 2, cardState }), { pass: 2, state: empty });
  }
  assert.deepEqual(
    freshPassContext({ pass: 1, cardState: { checklist: 'a', brief: ['b'], verify: {}, owns: 1 } }),
    { pass: 1, state: empty },
  );
  const hostile = {
    get checklist() {
      throw new Error(SECRET);
    },
  };
  assert.deepEqual(freshPassContext({ pass: 2, cardState: hostile }), { pass: 1, state: empty });
});

test('typed review: a valid object is accepted, bare or fenced', () => {
  const blocking = { summary: 'Needs work.', score: 3, blockingFindings: ['No test.'] };
  assert.deepEqual(parseTypedReview(json(validReview)), { ok: true, review: validReview });
  assert.deepEqual(parseTypedReview(`  ${json(blocking)}\n`), { ok: true, review: blocking });
  assert.deepEqual(
    parseTypedReview(`Here it is:\n\`\`\`json\n${json(blocking)}\n\`\`\`\nThanks.`),
    {
      ok: true,
      review: blocking,
    },
  );
  assert.deepEqual(parseTypedReview(`\`\`\`\r\n${json(validReview)}\r\n\`\`\``), {
    ok: true,
    review: validReview,
  });
  for (const score of [0, 10]) {
    assert.equal(parseTypedReview(json({ ...validReview, score })).ok, true);
  }
  const edge = {
    summary: 's'.repeat(2_000),
    score: 5,
    blockingFindings: Array.from({ length: 50 }, () => 'f'.repeat(500)),
  };
  assert.deepEqual(parseTypedReview(json(edge)), { ok: true, review: edge });
});

test('typed review: the last fenced block wins', () => {
  const first = { summary: 'first', score: 1, blockingFindings: [] };
  const last = { summary: 'last', score: 9, blockingFindings: [] };
  const fenced = (value) => `\`\`\`json\n${value}\n\`\`\``;
  assert.deepEqual(parseTypedReview(`${fenced(json(first))}\ntext\n${fenced(json(last))}`), {
    ok: true,
    review: last,
  });
  // A bad last block is not rescued by an earlier good one.
  assert.deepEqual(parseTypedReview(`${fenced(json(validReview))}\n${fenced('{ nope')}`), {
    ok: false,
    error: 'not-json',
  });
});

test('typed review: invalid objects are rejected without echoing the payload', () => {
  const cases = [
    [{ score: 5, blockingFindings: [] }, 'missing-key'],
    [{ summary: 'ok', blockingFindings: [] }, 'missing-key'],
    [{ summary: 'ok', score: 5 }, 'missing-key'],
    [{ ...validReview, summary: 7 }, 'invalid-summary'],
    [{ ...validReview, summary: '' }, 'invalid-summary'],
    [{ ...validReview, summary: '   ' }, 'invalid-summary'],
    [{ ...validReview, summary: 's'.repeat(2_001) }, 'invalid-summary'],
    [{ ...validReview, score: '8' }, 'invalid-score'],
    [{ ...validReview, score: null }, 'invalid-score'],
    [{ ...validReview, score: -1 }, 'invalid-score'],
    [{ ...validReview, score: 11 }, 'invalid-score'],
    [{ ...validReview, score: 7.5 }, 'invalid-score'],
    [{ ...validReview, blockingFindings: 'none' }, 'invalid-blocking-findings'],
    [{ ...validReview, blockingFindings: [1] }, 'invalid-blocking-findings'],
    [{ ...validReview, blockingFindings: [''] }, 'invalid-blocking-findings'],
    [{ ...validReview, blockingFindings: ['ok', ' '] }, 'invalid-blocking-findings'],
    [{ ...validReview, blockingFindings: ['f'.repeat(501)] }, 'invalid-blocking-findings'],
    [
      { ...validReview, blockingFindings: Array.from({ length: 51 }, () => 'f') },
      'invalid-blocking-findings',
    ],
    [{ ...validReview, verdict: 'approve' }, 'unknown-key'],
    [[validReview], 'not-an-object'],
    [null, 'not-an-object'],
    ['a string', 'not-an-object'],
    [8, 'not-an-object'],
  ];
  for (const [value, error] of cases) {
    assert.deepEqual(parseTypedReview(json(value)), { ok: false, error }, json(value).slice(0, 80));
  }
  assert.deepEqual(parseTypedReview(`{"__proto__": {}, ${json(validReview).slice(1)}`), {
    ok: false,
    error: 'unknown-key',
  });

  const notJson = [
    'The change looks good to me.',
    '',
    `{ "summary": "x", "score": 5, "blockingFindings": [], }`,
    `// note\n${json(validReview)}`,
    `${json(validReview)} trailing`,
  ];
  for (const text of notJson) {
    assert.deepEqual(parseTypedReview(text), { ok: false, error: 'not-json' });
  }
  for (const value of [undefined, null, 5, validReview, [json(validReview)]]) {
    assert.deepEqual(parseTypedReview(value), { ok: false, error: 'not-a-string' });
  }
  assert.deepEqual(parseTypedReview(' '.repeat(200_001)), { ok: false, error: 'too-large' });

  const leaky = [
    `not json ${SECRET}`,
    json({ ...validReview, [SECRET]: 1 }),
    json({ ...validReview, summary: 5, score: SECRET }),
    json({ ...validReview, blockingFindings: [SECRET, 3] }),
  ];
  for (const text of leaky) {
    const result = parseTypedReview(text);
    assert.equal(result.ok, false);
    assert.deepEqual(Object.keys(result), ['ok', 'error']);
    assert.ok(!json(result).includes(SECRET));
  }
});

test('typed review: the accepted review is a copy with only the known keys', () => {
  const result = parseTypedReview(json({ ...validReview, blockingFindings: ['a', 'b'] }));
  assert.deepEqual(Object.keys(result.review), ['summary', 'score', 'blockingFindings']);
  assert.deepEqual(result.review.blockingFindings, ['a', 'b']);
});

test('review retry: once on a bad object, then fail closed', () => {
  const bad = parseTypedReview(`nope ${SECRET}`);
  assert.deepEqual(decideReviewRetry({ attempt: 1, parsed: bad }), {
    action: 'retry',
    reason: 'review-schema',
  });
  assert.deepEqual(decideReviewRetry({ attempt: 2, parsed: bad }), {
    action: 'fail',
    reason: 'review-schema',
  });
  assert.deepEqual(decideReviewRetry({ attempt: 5, parsed: bad }), {
    action: 'fail',
    reason: 'review-schema',
  });
});

test('review retry: a valid review is accepted, with blocking reported', () => {
  const clean = parseTypedReview(json(validReview));
  const blocking = parseTypedReview(
    json({ ...validReview, score: 2, blockingFindings: ['No test.'] }),
  );
  assert.deepEqual(decideReviewRetry({ attempt: 1, parsed: clean }), {
    action: 'accept',
    blocking: false,
  });
  assert.deepEqual(decideReviewRetry({ attempt: 1, parsed: blocking }), {
    action: 'accept',
    blocking: true,
  });
  assert.deepEqual(decideReviewRetry({ attempt: 2, parsed: blocking }), {
    action: 'accept',
    blocking: true,
  });
});

test('review retry: an invalid attempt or malformed parsed fails closed', () => {
  const clean = parseTypedReview(json(validReview));
  for (const attempt of [0, -1, 1.5, '1', null, undefined, NaN]) {
    assert.deepEqual(decideReviewRetry({ attempt, parsed: clean }), {
      action: 'fail',
      reason: 'invalid-attempt',
    });
  }
  const malformed = [
    undefined,
    null,
    'ok',
    [],
    {},
    { ok: 'true', review: validReview },
    { ok: true },
    { ok: true, review: null },
    { ok: true, review: { ...validReview, score: 99 } },
    { ok: true, review: { ...validReview, extra: SECRET } },
  ];
  for (const parsed of malformed) {
    assert.deepEqual(decideReviewRetry({ attempt: 1, parsed }), {
      action: 'fail',
      reason: 'invalid-parsed',
    });
  }
  for (const input of [undefined, null, 'x', []]) {
    assert.deepEqual(decideReviewRetry(input), { action: 'fail', reason: 'invalid-input' });
  }
});

test('reviewBlocksPullRequest: failed VERIFY or blocking findings block', () => {
  const blocking = { ...validReview, blockingFindings: ['No test.'] };
  assert.equal(reviewBlocksPullRequest({ verifyFailed: false, review: validReview }), false);
  assert.equal(reviewBlocksPullRequest({ verifyFailed: true, review: validReview }), true);
  assert.equal(reviewBlocksPullRequest({ verifyFailed: false, review: blocking }), true);
  assert.equal(reviewBlocksPullRequest({ verifyFailed: true, review: blocking }), true);
});

test('reviewBlocksPullRequest fails closed on unknown verify state or review', () => {
  for (const verifyFailed of [undefined, null, 'false', 0, 1, 'yes', {}]) {
    assert.equal(reviewBlocksPullRequest({ verifyFailed, review: validReview }), true);
  }
  const reviews = [
    undefined,
    null,
    'fine',
    [],
    {},
    { summary: 'ok', score: 5 },
    { ...validReview, blockingFindings: 'none' },
    { ...validReview, score: 99 },
    { ok: true, review: validReview },
  ];
  for (const review of reviews) {
    assert.equal(reviewBlocksPullRequest({ verifyFailed: false, review }), true);
  }
  for (const input of [undefined, null, 'x', []]) {
    assert.equal(reviewBlocksPullRequest(input), true);
  }
});

test('typed review: an earlier non-JSON fenced block does not hide the json block', () => {
  const review = { summary: 'Needs work.', score: 3, blockingFindings: ['No test.'] };
  const final = `\`\`\`json\n${json(review)}\n\`\`\``;
  const js = '```js\nconst a = { b: 1 };\n```';
  const diff = '```diff\n- old\n+ new\n```';
  for (const text of [
    `Quoted:\n${js}\nReview:\n${final}`,
    `${diff}\n\n${final}\n`,
    `${js}\n${diff}\n${final}`,
    `${js.replaceAll('\n', '\r\n')}\r\n${final.replaceAll('\n', '\r\n')}`,
    `  ${js}\n  \`\`\`JSON  \n${json(review)}\n  \`\`\`  \nDone.`,
  ]) {
    assert.deepEqual(parseTypedReview(text), { ok: true, review }, text.slice(0, 40));
  }
  // A non-JSON block after the review is not the candidate either.
  assert.deepEqual(parseTypedReview(`${final}\n${js}`), { ok: true, review });
});

test('typed review: triple backticks inside a JSON string do not close the fence', () => {
  const review = {
    summary: 'Use ```js fences``` in the docs.',
    score: 4,
    blockingFindings: ['The ``` in README.md is unbalanced.', '```'],
  };
  assert.deepEqual(parseTypedReview(`\`\`\`json\n${json(review)}\n\`\`\``), { ok: true, review });
  assert.deepEqual(parseTypedReview(`\`\`\`\n${json(review, null, 2)}\n\`\`\`\n`), {
    ok: true,
    review,
  });
  assert.deepEqual(parseTypedReview(json(review)), { ok: true, review });
});

test('typed review: the last json fence wins among mixed blocks, unclosed fences are ignored', () => {
  const first = { summary: 'first', score: 1, blockingFindings: [] };
  const last = { summary: 'last', score: 9, blockingFindings: [] };
  const fenced = (value, tag = 'json') => `\`\`\`${tag}\n${value}\n\`\`\``;
  assert.deepEqual(
    parseTypedReview(
      `${fenced(json(first))}\n${fenced('x = 1', 'sh')}\n${fenced(json(last), '')}\n${fenced('y', 'diff')}`,
    ),
    { ok: true, review: last },
  );
  // A fence that never closes is not a candidate, and does not rescue or replace anything.
  assert.deepEqual(parseTypedReview(`\`\`\`json\n${json(last)}`), { ok: false, error: 'not-json' });
  assert.deepEqual(parseTypedReview(`${fenced(json(first))}\n\`\`\`json\n${json(last)}`), {
    ok: true,
    review: first,
  });
  // An inline span that starts a line is not a fence.
  assert.deepEqual(parseTypedReview(`\`\`\`x\`\`\` is inline\n${fenced(json(last))}`), {
    ok: true,
    review: last,
  });
});

test('typed review: a score of -0 is normalized to 0', () => {
  const result = parseTypedReview('{"summary":"ok","score":-0,"blockingFindings":[]}');
  assert.equal(result.ok, true);
  assert.ok(Object.is(result.review.score, 0));
});

const throwing = (key, base = {}) =>
  Object.defineProperty({ ...base }, key, {
    enumerable: true,
    get() {
      throw new Error(SECRET);
    },
  });
const revoked = () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
};

test('hostile getters: decideNextPass fails closed', () => {
  const invalid = { action: 'fail', reason: 'invalid-input', nextPass: null };
  const base = { pass: 1, maxPasses: 3, output: 'AXLE_RUN_COMPLETE', exit: 'exited' };
  for (const key of ['pass', 'maxPasses', 'output', 'exit', 'markerSeenBefore']) {
    assert.deepEqual(decideNextPass(throwing(key, base)), invalid, key);
  }
  assert.deepEqual(decideNextPass(revoked()), invalid);
});

test('hostile getters: decideReviewRetry fails closed and reads each property once', () => {
  const invalid = { action: 'fail', reason: 'invalid-input' };
  const parsed = { ok: true, review: validReview };
  for (const key of ['attempt', 'parsed']) {
    assert.deepEqual(decideReviewRetry(throwing(key, { attempt: 1, parsed })), invalid, key);
  }
  assert.deepEqual(decideReviewRetry(revoked()), invalid);
  for (const hostile of [
    throwing('ok', parsed),
    throwing('review', parsed),
    revoked(),
    { ok: true, review: revoked() },
    ...['summary', 'score', 'blockingFindings'].map((key) => ({
      ok: true,
      review: throwing(key, validReview),
    })),
  ]) {
    const result = decideReviewRetry({ attempt: 1, parsed: hostile });
    assert.equal(result.action, 'fail');
    assert.ok(!json(result).includes(SECRET));
  }

  // Stateful getters: what was validated is what is reported.
  let reads = 0;
  const flipping = {
    ...validReview,
    get blockingFindings() {
      reads += 1;
      return reads === 1 ? ['Blocking.'] : [];
    },
  };
  assert.deepEqual(decideReviewRetry({ attempt: 1, parsed: { ok: true, review: flipping } }), {
    action: 'accept',
    blocking: true,
  });
  assert.equal(reads, 1);

  let okReads = 0;
  const flippingOk = {
    get ok() {
      okReads += 1;
      return okReads !== 1;
    },
    review: validReview,
  };
  assert.deepEqual(decideReviewRetry({ attempt: 2, parsed: flippingOk }), {
    action: 'fail',
    reason: 'review-schema',
  });
  assert.equal(okReads, 1);
});

test('hostile getters: reviewBlocksPullRequest blocks and reads each property once', () => {
  const input = { verifyFailed: false, review: validReview };
  for (const key of ['verifyFailed', 'review']) {
    assert.equal(reviewBlocksPullRequest(throwing(key, input)), true, key);
  }
  assert.equal(reviewBlocksPullRequest(revoked()), true);
  assert.equal(reviewBlocksPullRequest({ verifyFailed: false, review: revoked() }), true);
  for (const key of ['summary', 'score', 'blockingFindings']) {
    assert.equal(
      reviewBlocksPullRequest({ verifyFailed: false, review: throwing(key, validReview) }),
      true,
      key,
    );
  }

  let reads = 0;
  const flipping = {
    ...validReview,
    get blockingFindings() {
      reads += 1;
      return reads === 1 ? ['Blocking.'] : [];
    },
  };
  assert.equal(reviewBlocksPullRequest({ verifyFailed: false, review: flipping }), true);
  assert.equal(reads, 1);

  // An array whose length changes between reads can not slip findings past the check.
  let lengthReads = 0;
  const shifty = new Proxy(['Blocking.'], {
    get(target, key, receiver) {
      if (key === 'length') {
        lengthReads += 1;
        return lengthReads === 1 ? 1 : 0;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  assert.equal(
    reviewBlocksPullRequest({
      verifyFailed: false,
      review: { ...validReview, blockingFindings: shifty },
    }),
    true,
  );
  assert.equal(lengthReads, 1);
});

test('hostile input: freshPassContext reads once, never throws, and bounds sparse lists', () => {
  const empty = { checklist: [], brief: '', verify: [], owns: [] };
  for (const key of ['pass', 'cardState']) {
    assert.deepEqual(freshPassContext(throwing(key, { pass: 2, cardState: {} })), {
      pass: 1,
      state: empty,
    });
  }
  assert.deepEqual(freshPassContext(revoked()), { pass: 1, state: empty });
  // A revoked proxy is not a usable card: the same as any other non-object cardState.
  assert.deepEqual(freshPassContext({ pass: 2, cardState: revoked() }), { pass: 2, state: empty });

  let passReads = 0;
  let briefReads = 0;
  const context = freshPassContext({
    get pass() {
      passReads += 1;
      return passReads === 1 ? 2 : SECRET;
    },
    cardState: {
      get brief() {
        briefReads += 1;
        return briefReads === 1 ? 'Fix it.' : { secret: SECRET };
      },
    },
  });
  assert.deepEqual(context, { pass: 2, state: { ...empty, brief: 'Fix it.' } });
  assert.equal(passReads, 1);
  assert.equal(briefReads, 1);

  // A huge sparse array is scanned for a bounded number of indices only.
  const sparse = ['a'];
  sparse[5] = 'b';
  sparse.length = 2 ** 32 - 1;
  const started = Date.now();
  const bounded = freshPassContext({
    pass: 1,
    cardState: { checklist: sparse, verify: sparse, owns: sparse },
  });
  assert.deepEqual(bounded.state.checklist, ['a', 'b']);
  assert.deepEqual(bounded.state.owns, ['a', 'b']);
  assert.ok(Date.now() - started < 2_000);
});

test('hostile input: parseTypedReview never throws', () => {
  for (const value of [revoked(), throwing('length'), { toString: () => SECRET }]) {
    assert.deepEqual(parseTypedReview(value), { ok: false, error: 'not-a-string' });
  }
  const ticks = '```\n'.repeat(40_000);
  assert.deepEqual(parseTypedReview(ticks), { ok: false, error: 'not-json' });
});
