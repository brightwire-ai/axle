import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCardOnlyDispatch } from '../src/card-dispatch.js';
import {
  auditDispatchDocs,
  checkBriefLimitMentions,
  classifyDispatchExample,
  DISPATCH_ROUTES,
  extractDispatchExamples,
} from '../src/runner-dispatch-example-audit.js';

const CARD_URL = 'https://boards.example.test/cards/123';
const FENCE = '```';

const verdictOf = (value, options) => classifyDispatchExample({ value }, options).verdict;

const previewBody = () => ({
  pullRequest: false,
  branch: 'site-preview/example',
  task: { kind: 'edit', ops: [{ op: 'write', path: 'site/index.html', content: '<p>hello</p>' }] },
});

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

test('DISPATCH_ROUTES names the three dispatch routes and is frozen', () => {
  assert.deepEqual(DISPATCH_ROUTES, ['operator', 'hub', 'tenant']);
  assert.ok(Object.isFrozen(DISPATCH_ROUTES));
});

test('a cardId or a card URL alone is card-only', () => {
  const byId = classifyDispatchExample({ value: { cardId: '123' } });
  assert.deepEqual(byId, {
    verdict: 'card-only',
    reason: 'the live parser accepts the body',
    parserMessage: null,
    extraKeys: [],
  });
  assert.equal(verdictOf({ card: CARD_URL }), 'card-only');
  assert.equal(verdictOf({ card: CARD_URL, cardId: '123' }), 'card-only');
  for (const route of DISPATCH_ROUTES)
    assert.equal(verdictOf({ cardId: '123' }, { route }), 'card-only');
});

test('path prefix, trailing slash, query and bare decimal id forms are card-only', () => {
  assert.equal(verdictOf({ card: 'https://boards.example.test/boards/cards/123' }), 'card-only');
  assert.equal(verdictOf({ card: `${CARD_URL}/` }), 'card-only');
  assert.equal(verdictOf({ card: `${CARD_URL}?view=list` }), 'card-only');
  assert.equal(verdictOf({ card: '123' }), 'card-only');
});

test('a JSON number or a non-decimal cardId is invalid-card-ref', () => {
  const number = classifyDispatchExample({ value: { cardId: 123 } });
  assert.equal(number.verdict, 'invalid-card-ref');
  assert.equal(number.parserMessage, 'cardId must be a decimal string');
  assert.equal(verdictOf({ cardId: '12a' }), 'invalid-card-ref');
  assert.equal(verdictOf({ cardId: '1'.repeat(33) }), 'invalid-card-ref');
  assert.equal(verdictOf({ card: 'http://boards.example.test/cards/123' }), 'invalid-card-ref');
  // An empty or null card key is refused by the live parser and is reported, not dropped.
  const empty = classifyDispatchExample({ value: { cardId: '' } });
  assert.equal(empty.verdict, 'invalid-card-ref');
  assert.equal(empty.parserMessage, 'dispatch requires a card');
  assert.equal(verdictOf({ card: null }), 'invalid-card-ref');
  assert.equal(verdictOf({ card: '', repo: 'example-org/example-repo' }), 'obsolete-inline');
  // An invalid reference outranks the extra keys.
  assert.equal(verdictOf({ cardId: '12a', budget_usd: 2 }), 'invalid-card-ref');
});

test('mismatched card and cardId is invalid-card-ref', () => {
  const result = classifyDispatchExample({
    value: { card: 'https://boards.example.test/cards/1', cardId: '2' },
  });
  assert.equal(result.verdict, 'invalid-card-ref');
  assert.equal(result.parserMessage, 'card and cardId do not match');
});

test('a placeholder card reference is not reported as card-only', () => {
  const result = classifyDispatchExample({ value: { cardId: '<id>' } });
  assert.equal(result.verdict, 'invalid-card-ref');
  assert.match(result.reason, /placeholder/);
});

test('the legacy inline body is obsolete-inline and lists its keys', () => {
  const value = {
    repo: 'example-org/example-repo',
    title: 'Fix the footer',
    body: 'Change the footer link to the new address.',
    reason: 'requested by the site owner',
    ticket: 'T-1',
    review: true,
    task: { kind: 'llm' },
  };
  const result = classifyDispatchExample({ value });
  assert.equal(result.verdict, 'obsolete-inline');
  assert.deepEqual(result.extraKeys, [
    'repo',
    'title',
    'body',
    'reason',
    'ticket',
    'review',
    'task',
  ]);
  assert.equal(result.parserMessage, 'dispatch requires a card');
  for (const route of DISPATCH_ROUTES) assert.equal(verdictOf(value, { route }), 'obsolete-inline');
});

test('a card with another key is card-with-extras', () => {
  const result = classifyDispatchExample({ value: { cardId: '1', budget_usd: 2 } });
  assert.equal(result.verdict, 'card-with-extras');
  assert.deepEqual(result.extraKeys, ['budget_usd']);
  assert.equal(result.parserMessage, 'dispatch carries only a card; budget_usd is not accepted');
});

test('the tenant preview push is site-preview-push only on the tenant route', () => {
  assert.equal(verdictOf(previewBody(), { route: 'tenant' }), 'site-preview-push');
  assert.equal(verdictOf(previewBody(), { route: 'operator' }), 'preview-on-wrong-route');
  assert.equal(verdictOf(previewBody(), { route: 'hub' }), 'preview-on-wrong-route');
  // The inferred route counts when no route is passed; an explicit route wins.
  assert.equal(
    classifyDispatchExample({ value: previewBody(), route: 'tenant' }).verdict,
    'site-preview-push',
  );
  assert.equal(
    classifyDispatchExample({ value: previewBody(), route: 'tenant' }, { route: 'hub' }).verdict,
    'preview-on-wrong-route',
  );
  // An unknown route is the operator route, never the tenant exception.
  assert.equal(verdictOf(previewBody()), 'preview-on-wrong-route');
  assert.equal(
    classifyDispatchExample({ value: previewBody(), route: null }).verdict,
    'preview-on-wrong-route',
  );
  assert.equal(verdictOf(previewBody(), { route: 'elsewhere' }), 'preview-on-wrong-route');
});

test('a preview push the live parser refuses is not site-preview-push', () => {
  const otherSlug = { ...previewBody(), branch: 'site-preview/another' };
  const refused = classifyDispatchExample({ value: otherSlug }, { route: 'tenant' });
  assert.equal(refused.verdict, 'obsolete-inline');
  assert.match(refused.parserMessage, /site-preview\/example/);
  assert.equal(verdictOf(otherSlug, { route: 'tenant', slug: 'another' }), 'site-preview-push');

  const outsideSite = previewBody();
  outsideSite.task.ops[0].path = 'wiki/index.md';
  assert.equal(verdictOf(outsideSite, { route: 'tenant' }), 'obsolete-inline');

  const wrongRepo = { ...previewBody(), repo: 'example-org/other' };
  assert.equal(
    verdictOf(wrongRepo, { route: 'tenant', contentRepo: 'example-org/example-content' }),
    'obsolete-inline',
  );
});

test('a preview push body that also names a card is not site-preview-push', () => {
  for (const route of DISPATCH_ROUTES) {
    const result = classifyDispatchExample({ value: { ...previewBody(), cardId: '7' } }, { route });
    assert.equal(result.verdict, 'card-with-extras');
  }
});

test('unparseable, empty and malformed input never throws', () => {
  assert.equal(
    classifyDispatchExample({ value: null, parseError: 'Unexpected token' }).verdict,
    'unparseable',
  );
  assert.equal(verdictOf({}), 'not-dispatch');
  assert.equal(verdictOf({ state: 'running' }), 'not-dispatch');
  assert.equal(verdictOf([]), 'not-dispatch');
  assert.equal(verdictOf('cardId'), 'not-dispatch');
  for (const bad of [null, undefined, 7, 'text', []]) {
    assert.equal(classifyDispatchExample(bad).verdict, 'not-dispatch');
    assert.equal(classifyDispatchExample(bad, null).verdict, 'not-dispatch');
  }
});

test('the legacy inline shape is extracted on the operator route and is obsolete-inline', () => {
  const text =
    '- `POST /api/runners {repo, title, body?, base?, branch?, reason, ticket?, review?, task}` starts a run.';
  const examples = extractDispatchExamples(text, { source: 'guide.md' });
  assert.equal(examples.length, 1);
  const [example] = examples;
  assert.equal(example.source, 'guide.md');
  assert.equal(example.line, 1);
  assert.equal(example.kind, 'inline');
  assert.equal(example.route, 'operator');
  assert.equal(example.parseError, null);
  assert.equal(example.raw, '{repo, title, body?, base?, branch?, reason, ticket?, review?, task}');
  assert.deepEqual(example.value, {
    repo: '<repo>',
    title: '<title>',
    body: '<body?>',
    base: '<base?>',
    branch: '<branch?>',
    reason: '<reason>',
    ticket: '<ticket?>',
    review: '<review?>',
    task: '<task>',
  });
  const result = classifyDispatchExample(example);
  assert.equal(result.verdict, 'obsolete-inline');
  assert.deepEqual(result.extraKeys, Object.keys(example.value));
});

test('an inline JSON literal keeps its literal and a nested task becomes a nested object', () => {
  const literal = extractDispatchExamples('`POST /api/hub/runners {"cardId": "<id>"}`');
  assert.equal(literal.length, 1);
  assert.equal(literal[0].kind, 'inline');
  assert.equal(literal[0].route, 'hub');
  assert.deepEqual(literal[0].value, { cardId: '<id>' });

  const nested = extractDispatchExamples(
    'POST /api/tenants/{slug}/runners {pullRequest: false, branch, task: {kind: edit, ops: [...]}, ...}',
  );
  assert.equal(nested.length, 1);
  assert.equal(nested[0].route, 'tenant');
  assert.deepEqual(nested[0].value, {
    pullRequest: false,
    branch: '<branch>',
    task: { kind: 'edit', ops: '<ops>' },
  });
});

test('run status and ready routes are not extracted', () => {
  const text = [
    'GET /api/runners/<id> returns {id, state, title}.',
    'POST /api/runners/<id>/ready {cardId} marks the run ready.',
    'GET /api/runners {state, repo} lists runs.',
    'GET /api/runners?state=running {repo} filters the list.',
    'POST /api/tenants/example/runners/<id>/ready {cardId}',
    'Unrelated prose with {braces, inside} and no route.',
  ].join('\n');
  assert.deepEqual(extractDispatchExamples(text), []);

  // A shape that follows another API path is not attributed to a dispatch route named above it.
  const table = [
    '| `POST /api/runners {"cardId": "1"}` | start a run |',
    '| `POST /api/reviews/{id}/decision {event, body}` | record a decision |',
    '| `POST /api/runners/<id>/ready {cardId}` | mark the run ready |',
  ].join('\n');
  assert.deepEqual(
    extractDispatchExamples(table).map(({ line, route }) => ({ line, route })),
    [{ line: 1, route: 'operator' }],
  );
});

test('the route is inferred from the preceding lines', () => {
  const text = [
    'A tenant session posts to `POST /api/tenants/<slug>/runners`:',
    '',
    `${FENCE}json`,
    '{',
    '  "cardId": "123"',
    '}',
    FENCE,
    '',
    'The hub posts to `/api/hub/runners` instead.',
    '',
    'The body is the same.',
    '',
    FENCE,
    `{"card": "${CARD_URL}"}`,
    FENCE,
  ].join('\n');
  const examples = extractDispatchExamples(text, { source: 'runbook.md' });
  assert.deepEqual(
    examples.map(({ line, kind, route }) => ({ line, kind, route })),
    [
      { line: 4, kind: 'json', route: 'tenant' },
      { line: 14, kind: 'json', route: 'hub' },
    ],
  );
  assert.deepEqual(examples[0].value, { cardId: '123' });
  assert.equal(examples[0].raw, '{\n  "cardId": "123"\n}');
  assert.equal(classifyDispatchExample(examples[0]).verdict, 'card-only');
});

test('a route more than three non-empty lines above is not used', () => {
  const text = [
    'POST /api/tenants/<slug>/runners',
    'one',
    'two',
    'three',
    `${FENCE}json`,
    JSON.stringify(previewBody()),
    FENCE,
  ].join('\n');
  const [example] = extractDispatchExamples(text);
  assert.equal(example.route, null);
  // Unknown route defaults to operator, so the preview push is not accepted.
  assert.equal(classifyDispatchExample(example).verdict, 'preview-on-wrong-route');
  assert.equal(classifyDispatchExample(example, { route: 'tenant' }).verdict, 'site-preview-push');
});

test('a wrapped command and a route line inside a fence are extracted', () => {
  const curl = [
    `${FENCE}bash`,
    'curl -X POST https://hub.example.test/api/runners \\',
    `  -d '{"cardId": "123"}'`,
    FENCE,
  ].join('\n');
  const [wrapped] = extractDispatchExamples(curl);
  assert.equal(wrapped.kind, 'inline');
  assert.equal(wrapped.route, 'operator');
  assert.equal(wrapped.line, 3);
  assert.deepEqual(wrapped.value, { cardId: '123' });

  const http = [FENCE, 'POST /api/hub/runners', '{', '  "cardId": "9"', '}', FENCE].join('\n');
  const [body] = extractDispatchExamples(http);
  assert.equal(body.kind, 'json');
  assert.equal(body.route, 'hub');
  assert.equal(body.line, 3);
  assert.deepEqual(body.value, { cardId: '9' });
});

test('broken JSON in a json fence that names a dispatch route is unparseable', () => {
  const text = ['`POST /api/runners` takes:', '', `${FENCE}json`, '{"cardId": "123",}', FENCE].join(
    '\n',
  );
  const examples = extractDispatchExamples(text, { source: 'guide.md' });
  assert.equal(examples.length, 1);
  assert.equal(examples[0].kind, 'json');
  assert.equal(examples[0].route, 'operator');
  assert.equal(examples[0].line, 4);
  assert.equal(examples[0].value, null);
  assert.equal(typeof examples[0].parseError, 'string');
  assert.ok(examples[0].parseError.length > 0);
  assert.equal(classifyDispatchExample(examples[0]).verdict, 'unparseable');

  // Broken JSON with no dispatch route nearby is not a dispatch example.
  const elsewhere = [`${FENCE}json`, '{"cardId": "123",}', FENCE].join('\n');
  assert.deepEqual(extractDispatchExamples(elsewhere), []);
});

test('empty and non-string text yields no examples', () => {
  assert.deepEqual(extractDispatchExamples(''), []);
  assert.deepEqual(extractDispatchExamples(undefined), []);
  assert.deepEqual(extractDispatchExamples(null), []);
  assert.deepEqual(extractDispatchExamples(`${FENCE}json\n{"cardId": "1"`), []);
});

test('brief limit lines are classified against the live limit', () => {
  const text = [
    'BRIEF is at most 7500 UTF-8 bytes.',
    'The BRIEF section is limited to 8 KiB.',
    '| `body` | string | at most 8 KiB |',
    '| `body` | string | the brief, at most 8 KiB |',
    'A task file holds up to 64 KiB of content in the request body.',
    'The brief is at most 7,500 bytes; the request body is at most 8 KiB.',
    'A page is 4096 bytes.',
  ].join('\n');
  assert.deepEqual(checkBriefLimitMentions(text, { source: 'guide.md' }), [
    {
      source: 'guide.md',
      line: 1,
      text: 'BRIEF is at most 7500 UTF-8 bytes.',
      limitBytes: 7500,
      verdict: 'matches-brief-limit',
    },
    {
      source: 'guide.md',
      line: 2,
      text: 'The BRIEF section is limited to 8 KiB.',
      limitBytes: 8192,
      verdict: 'body-limit-stated-as-brief',
    },
    {
      source: 'guide.md',
      line: 3,
      text: '| `body` | string | at most 8 KiB |',
      limitBytes: 8192,
      verdict: 'other-limit',
    },
    {
      source: 'guide.md',
      line: 4,
      text: '| `body` | string | the brief, at most 8 KiB |',
      limitBytes: 8192,
      verdict: 'body-limit-stated-as-brief',
    },
    {
      source: 'guide.md',
      line: 5,
      text: 'A task file holds up to 64 KiB of content in the request body.',
      limitBytes: 65536,
      verdict: 'other-limit',
    },
    {
      source: 'guide.md',
      line: 6,
      text: 'The brief is at most 7,500 bytes; the request body is at most 8 KiB.',
      limitBytes: 7500,
      verdict: 'matches-brief-limit',
    },
    {
      source: 'guide.md',
      line: 6,
      text: 'The brief is at most 7,500 bytes; the request body is at most 8 KiB.',
      limitBytes: 8192,
      verdict: 'other-limit',
    },
  ]);
  assert.deepEqual(checkBriefLimitMentions(''), []);
});

test('auditDispatchDocs sorts, counts, truncates excerpts and replaces hosts', () => {
  const longQuery = 'a'.repeat(300);
  const files = [
    {
      path: 'docs/b.md',
      text: [
        'POST /api/runners {repo, title, body?, reason, task}',
        '',
        'BRIEF is at most 8 KiB.',
        '',
        `POST /api/hub/runners {"card": "${CARD_URL}"}`,
        'POST /api/runners returns {id, state}',
      ].join('\n'),
    },
    {
      path: 'docs/a.md',
      text: [
        'Dispatch with `POST /api/runners`:',
        '',
        `${FENCE}json`,
        `{"card": "${CARD_URL}?q=${longQuery}"}`,
        FENCE,
        '',
        `POST /api/runners {"cardId": "1", "budget_usd": 2}`,
      ].join('\n'),
    },
  ];
  const { findings, summary } = auditDispatchDocs(files);
  assert.deepEqual(
    findings.map(({ path, line, kind, route, verdict }) => ({ path, line, kind, route, verdict })),
    [
      { path: 'docs/a.md', line: 4, kind: 'json', route: 'operator', verdict: 'card-only' },
      {
        path: 'docs/a.md',
        line: 7,
        kind: 'inline',
        route: 'operator',
        verdict: 'card-with-extras',
      },
      { path: 'docs/b.md', line: 1, kind: 'inline', route: 'operator', verdict: 'obsolete-inline' },
      {
        path: 'docs/b.md',
        line: 3,
        kind: 'brief-limit',
        route: null,
        verdict: 'body-limit-stated-as-brief',
      },
      { path: 'docs/b.md', line: 5, kind: 'inline', route: 'hub', verdict: 'card-only' },
    ],
  );
  assert.deepEqual(summary, {
    'card-only': 2,
    'card-with-extras': 1,
    'obsolete-inline': 1,
    'body-limit-stated-as-brief': 1,
  });
  for (const finding of findings) {
    assert.deepEqual(Object.keys(finding), [
      'path',
      'line',
      'kind',
      'route',
      'verdict',
      'reason',
      'excerpt',
    ]);
    assert.ok(finding.excerpt.length <= 160);
    assert.ok(!finding.excerpt.includes('boards.example.test'));
    assert.equal(typeof finding.reason, 'string');
  }
  assert.equal(findings[0].excerpt.length, 160);
  assert.ok(findings[0].excerpt.startsWith('{"card": "https://<host>/cards/123?q=aaa'));
  assert.equal(findings[4].excerpt, '{"card": "https://<host>/cards/123"}');

  const withAll = auditDispatchDocs(files, { includeNotDispatch: true });
  assert.equal(withAll.summary['not-dispatch'], 1);
  assert.deepEqual(auditDispatchDocs([]), { findings: [], summary: {} });
  assert.deepEqual(auditDispatchDocs(null), { findings: [], summary: {} });
});

test('card-only agrees exactly with the live parser for 20 generated bodies', () => {
  const cardRefs = [
    '5',
    CARD_URL,
    `${CARD_URL}/`,
    'https://boards.example.test/x/cards/5?a=b',
    'http://boards.example.test/cards/5',
    'boards.example.test/cards/5',
    '12a',
    '',
    5,
    null,
  ];
  const extras = [{}, { budget_usd: 2 }, { title: undefined }, { cardId: '5' }];
  const bodies = [];
  for (let i = 0; bodies.length < 20; i += 1) {
    const body = { card: cardRefs[i % cardRefs.length], ...extras[i % extras.length] };
    if (i % 7 === 3) delete body.card;
    bodies.push(body);
  }
  assert.equal(bodies.length, 20);
  let accepted = 0;
  for (const body of bodies) {
    let parserAccepts = true;
    try {
      assertCardOnlyDispatch(body);
    } catch {
      parserAccepts = false;
    }
    if (parserAccepts) accepted += 1;
    for (const route of DISPATCH_ROUTES) {
      const { verdict } = classifyDispatchExample({ value: body }, { route });
      assert.equal(verdict === 'card-only', parserAccepts, JSON.stringify(body));
    }
  }
  // The generated set exercises both outcomes.
  assert.ok(accepted > 0 && accepted < bodies.length);
});

test('inputs are not mutated', () => {
  const example = deepFreeze({
    source: 'guide.md',
    line: 1,
    kind: 'json',
    route: 'tenant',
    raw: '{}',
    value: { ...previewBody(), owns: ['site/index.html'] },
    parseError: null,
  });
  const options = deepFreeze({ route: 'tenant', slug: 'example', contentRepo: null });
  assert.equal(classifyDispatchExample(example, options).verdict, 'site-preview-push');
  assert.equal(
    classifyDispatchExample(deepFreeze({ value: { cardId: '1', budget_usd: 2 } })).verdict,
    'card-with-extras',
  );

  const files = deepFreeze([
    {
      path: 'docs/a.md',
      text: `POST /api/runners {repo, title}\nBRIEF is at most 7500 bytes.\nPOST /api/runners {"card": "${CARD_URL}"}`,
    },
  ]);
  const snapshot = JSON.stringify(files);
  const auditOptions = deepFreeze({ slug: 'example' });
  const { findings } = auditDispatchDocs(files, auditOptions);
  assert.equal(findings.length, 3);
  assert.equal(JSON.stringify(files), snapshot);

  const extractOptions = deepFreeze({ source: 'docs/a.md' });
  assert.equal(extractDispatchExamples(files[0].text, extractOptions).length, 2);
  assert.equal(checkBriefLimitMentions(files[0].text, extractOptions).length, 1);
});

test('an explicit route that is not a dispatch route reads as operator, not the example route', () => {
  const example = { route: 'tenant', value: previewBody(), parseError: null };
  assert.equal(classifyDispatchExample(example).verdict, 'site-preview-push');
  assert.equal(classifyDispatchExample(example, { route: null }).verdict, 'site-preview-push');
  assert.equal(classifyDispatchExample(example, { route: undefined }).verdict, 'site-preview-push');
  for (const route of ['unknown', '', 'TENANT', 0, false, {}, ['tenant']])
    assert.equal(
      classifyDispatchExample(example, { route }).verdict,
      'preview-on-wrong-route',
      `route ${JSON.stringify(route)}`,
    );

  const files = [
    { path: 'a.md', text: `POST /api/tenants/example/runners ${JSON.stringify(previewBody())}` },
  ];
  const inferred = auditDispatchDocs(files).findings[0];
  assert.equal(inferred.route, 'tenant');
  assert.equal(inferred.verdict, 'site-preview-push');
  const unknown = auditDispatchDocs(files, { route: 'unknown' }).findings[0];
  assert.equal(unknown.route, 'operator');
  assert.equal(unknown.verdict, 'preview-on-wrong-route');
  const hub = auditDispatchDocs(files, { route: 'hub' }).findings[0];
  assert.equal(hub.route, 'hub');
  assert.equal(hub.verdict, 'preview-on-wrong-route');
});

test('a fenced block whose nearest route is not a dispatch route is skipped', () => {
  for (const routeLine of [
    '`GET /api/runners/<id>` returns:',
    '`POST /api/runners/<id>/ready` takes:',
    '`GET /api/runners` returns:',
    '`GET /api/runners?state=running` returns:',
    '`POST /api/tenants/example/runners/<id>/ready` takes:',
  ]) {
    // Directly after the route: not extracted, not even with a null route.
    const direct = [routeLine, '', `${FENCE}json`, '{"cardId": "123"}', FENCE].join('\n');
    assert.deepEqual(extractDispatchExamples(direct), [], routeLine);

    // An older dispatch route is not reached past the nearer non-dispatch route.
    const older = [
      '`POST /api/runners` starts a run.',
      '',
      routeLine,
      '',
      FENCE,
      '{',
      '  "title": "x"',
      '}',
      FENCE,
    ];
    assert.deepEqual(extractDispatchExamples(older.join('\n')), [], routeLine);

    // Broken JSON is not reported either.
    const broken = ['POST /api/hub/runners', routeLine, `${FENCE}json`, '{"cardId": "1",}', FENCE];
    assert.deepEqual(extractDispatchExamples(broken.join('\n')), [], routeLine);

    // A wrapped inline shape under the route is skipped as well.
    const wrapped = ['POST /api/runners', routeLine, '  {cardId, title}'].join('\n');
    assert.deepEqual(extractDispatchExamples(wrapped), [], routeLine);
  }

  // A route header inside the fence is the nearest route.
  const header = ['POST /api/runners', FENCE, 'GET /api/runners/abc', '{"title": "x"}', FENCE];
  assert.deepEqual(extractDispatchExamples(header.join('\n')), []);
  const dispatchHeader = [
    'GET /api/runners/abc',
    FENCE,
    'POST /api/hub/runners',
    '{"cardId": "9"}',
    FENCE,
  ];
  assert.deepEqual(
    extractDispatchExamples(dispatchHeader.join('\n')).map(({ line, route }) => ({ line, route })),
    [{ line: 4, route: 'hub' }],
  );

  // A dispatch route nearer than the non-dispatch route still counts.
  const nearer = [
    'GET /api/runners/<id> reads a run.',
    'POST /api/runners starts one:',
    FENCE,
    '{"cardId": "1"}',
    FENCE,
  ];
  assert.deepEqual(
    extractDispatchExamples(nearer.join('\n')).map(({ line, route }) => ({ line, route })),
    [{ line: 4, route: 'operator' }],
  );

  // A wrapped curl to a run status URL is not a dispatch.
  const curl = [
    `${FENCE}bash`,
    'curl https://hub.example.test/api/runners/abc \\',
    `  -d '{"cardId": "1"}'`,
    FENCE,
  ];
  assert.deepEqual(extractDispatchExamples(curl.join('\n')), []);
});

test('a shape whose nearest route on its line is not a dispatch route is skipped', () => {
  for (const line of [
    'GET /api/runners/<id> returns {id, state, title}; POST /api/runners starts a run.',
    'POST /api/runners/<id>/ready {cardId} follows POST /api/runners.',
    'POST /api/runners starts a run; GET /api/runners/<id> returns {id, title}.',
    'POST /api/runners starts a run; POST /api/reviews/<id>/decision {event, body} decides.',
    'POST /api/reviews/<id>/decision {event, body} comes before POST /api/runners.',
    '{cardId} is echoed by GET /api/runners/<id>, not by POST /api/runners.',
  ])
    assert.deepEqual(extractDispatchExamples(line), [], line);

  // The nearest route before the shape wins, and a later mention is used only with none before.
  const both = extractDispatchExamples(
    'GET /api/runners/<id> reads {id}; POST /api/hub/runners {cardId} starts.',
  );
  assert.deepEqual(
    both.map(({ route, raw }) => ({ route, raw })),
    [{ route: 'hub', raw: '{cardId}' }],
  );
  const after = extractDispatchExamples('Send {cardId} to POST /api/tenants/example/runners.');
  assert.deepEqual(
    after.map(({ route }) => route),
    ['tenant'],
  );
});

test('an inline code span that starts with three backticks does not open a fence', () => {
  const text = [
    `${FENCE}POST /api/runners {repo, title}${FENCE} is the old shape.`,
    'POST /api/hub/runners {"cardId": "1"}',
    `${FENCE}json extra`,
    '{"cardId": "2"}',
    FENCE,
    '~~~json `quoted`',
    '{"cardId": "3"}',
    '~~~',
  ].join('\n');
  assert.deepEqual(
    extractDispatchExamples(text).map(({ line, kind, route }) => ({ line, kind, route })),
    [
      { line: 1, kind: 'inline', route: 'operator' },
      { line: 2, kind: 'inline', route: 'hub' },
      { line: 4, kind: 'json', route: 'hub' },
      { line: 7, kind: 'json', route: null },
    ],
  );
});

test('a plural briefs line is about the brief and briefly is not', () => {
  const [plural] = checkBriefLimitMentions('Runner briefs are capped at 8 KiB.');
  assert.equal(plural.verdict, 'body-limit-stated-as-brief');
  assert.deepEqual(checkBriefLimitMentions('Briefly, the cap is 8 KiB.'), []);
  const [body] = checkBriefLimitMentions('Briefly, the body cap is 8 KiB.');
  assert.equal(body.verdict, 'other-limit');
});

test('an excerpt replaces a host whatever the case of the scheme', () => {
  const { findings } = auditDispatchDocs([
    {
      path: 'a.md',
      text: 'POST /api/runners {"card": "HTTPS://boards.example.test/cards/1", "title": "Http://other.example.test/x"}',
    },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(
    findings[0].excerpt,
    '{"card": "HTTPS://<host>/cards/1", "title": "Http://<host>/x"}',
  );
});

test('a route header then a body reports the body line and raw whether or not it parses', () => {
  const block = (body) => [FENCE, '', 'POST /api/hub/runners', '', ...body, FENCE].join('\n');
  const [valid] = extractDispatchExamples(block(['{', '  "cardId": "9"', '}']));
  const [broken] = extractDispatchExamples(block(['{', '  "cardId": "9",', '}']));
  assert.equal(valid.line, 5);
  assert.equal(valid.raw, '{\n  "cardId": "9"\n}');
  assert.equal(valid.parseError, null);
  assert.equal(broken.line, 5);
  assert.equal(broken.raw, '{\n  "cardId": "9",\n}');
  assert.equal(broken.kind, 'json');
  assert.equal(broken.route, 'hub');
  assert.equal(broken.value, null);
  assert.equal(classifyDispatchExample(broken).verdict, 'unparseable');

  const [labeled] = extractDispatchExamples(
    [`${FENCE}json`, 'POST /api/runners', '{"cardId": "9",}', FENCE].join('\n'),
  );
  assert.equal(labeled.line, 3);
  assert.equal(labeled.raw, '{"cardId": "9",}');
  assert.equal(labeled.route, 'operator');
});

test('the lookback stops at a nearer path that is not a runner dispatch route', () => {
  const body = '{"event": "approve", "body": "ok"}';
  const fenced = (...between) =>
    ['POST /api/runners', '', ...between, '', `${FENCE}json`, body, FENCE].join('\n');
  assert.deepEqual(extractDispatchExamples(fenced('POST /api/reviews/{id}/decision')), []);
  assert.deepEqual(extractDispatchExamples(fenced('POST /api/requests/{id}/cancel')), []);
  // A line that names no path does not stop the lookback.
  const [kept] = extractDispatchExamples(fenced('Send this body:'));
  assert.equal(kept.kind, 'json');
  assert.equal(kept.route, 'operator');
  // The nearest path wins in the other order too.
  const [nearer] = extractDispatchExamples(
    [
      'POST /api/reviews/{id}/decision',
      '',
      'POST /api/hub/runners',
      `${FENCE}json`,
      body,
      FENCE,
    ].join('\n'),
  );
  assert.equal(nearer.route, 'hub');

  // Broken JSON after a nearer path that is not a dispatch route is not reported either.
  assert.deepEqual(
    extractDispatchExamples(
      [
        'POST /api/runners',
        'POST /api/reviews/{id}/decision',
        `${FENCE}json`,
        '{"body": "ok",}',
        FENCE,
      ].join('\n'),
    ),
    [],
  );

  // Wrapped inline shapes follow the same rule.
  const wrapped = (...between) =>
    ['POST /api/runners', ...between, '{"reason": "stop"}'].join('\n');
  assert.deepEqual(extractDispatchExamples(wrapped('POST /api/requests/{id}/cancel')), []);
  assert.deepEqual(extractDispatchExamples(wrapped('', 'POST /api/reviews/{id}/decision', '')), []);
  const [inline] = extractDispatchExamples(wrapped('with the body'));
  assert.equal(inline.kind, 'inline');
  assert.equal(inline.route, 'operator');

  const { findings } = auditDispatchDocs([
    { path: 'a.md', text: fenced('POST /api/reviews/{id}/decision') },
  ]);
  assert.deepEqual(findings, []);
});

test('a route header inside a fence stops at a nearer path that is not a dispatch route', () => {
  const block = (lang, ...head) =>
    [`${FENCE}${lang}`, ...head, '{', '  "event": "approve",', '  "body": "ok"', '}', FENCE].join(
      '\n',
    );
  for (const lang of ['', 'json']) {
    assert.deepEqual(
      extractDispatchExamples(block(lang, 'POST /api/runners', 'POST /api/reviews/{id}/decision')),
      [],
    );
    const [kept] = extractDispatchExamples(
      block(lang, 'POST /api/reviews/{id}/decision', 'POST /api/runners'),
    );
    assert.equal(kept.kind, 'json');
    assert.equal(kept.route, 'operator');
    assert.equal(kept.line, 4);
  }
});

test('a fence that is valid JSON but not an object holds no example', () => {
  const fence = (lang, content) =>
    ['POST /api/runners', '', `${FENCE}${lang}`, ...content, FENCE].join('\n');
  const array = ['[{"repo": "o/r", "title": "t"}]'];
  assert.deepEqual(extractDispatchExamples(fence('json', array)), []);
  assert.deepEqual(extractDispatchExamples(fence('', array)), []);
  assert.deepEqual(
    extractDispatchExamples(fence('json', ['[', '  {"cardId": "1", "title": "t"}', ']'])),
    [],
  );
  assert.deepEqual(extractDispatchExamples(fence('json', ['"{repo, title}"'])), []);
  // Text after the fence is still scanned, and an object fence is still an example.
  const [after] = extractDispatchExamples(
    `${fence('json', array)}\nPOST /api/hub/runners {"cardId": "1"}`,
  );
  assert.equal(after.kind, 'inline');
  assert.equal(after.route, 'hub');
  assert.equal(after.line, 6);
  const [object] = extractDispatchExamples(fence('json', ['{"repo": "o/r", "title": "t"}']));
  assert.equal(object.kind, 'json');
  assert.equal(object.route, 'operator');
});

test('a shape before the paths on its line takes the nearest path after it', () => {
  assert.deepEqual(
    extractDispatchExamples(
      '{"cardId": "1"} goes to /api/reviews/1/decision, not POST /api/runners',
    ),
    [],
  );
  const [nearest] = extractDispatchExamples(
    '{"cardId": "1"} goes to POST /api/hub/runners, not /api/reviews/1/decision',
  );
  assert.equal(nearest.kind, 'inline');
  assert.equal(nearest.route, 'hub');
});

test('an excerpt host stops at a query or a fragment', () => {
  const { findings } = auditDispatchDocs([
    {
      path: 'a.md',
      text: 'POST /api/runners {"card": "https://boards.example.test?id=1", "title": "http://other.example.test#frag"}',
    },
  ]);
  assert.equal(findings.length, 1);
  assert.equal(
    findings[0].excerpt,
    '{"card": "https://<host>?id=1", "title": "http://<host>#frag"}',
  );
});

const routesOf = (text) => extractDispatchExamples(text).map((example) => example.route);

test('GET /api/runners {state, repo} is skipped inline, above a body and above a fence', () => {
  for (const text of [
    'GET /api/runners {state, repo}',
    'GET /api/runners {state, repo} lists runs.',
    'GET /api/hub/runners {state, repo}',
    'GET /api/tenants/<slug>/runners {state, repo}',
    'GET /api/runners {state, repo}\n{"cardId": "9"}',
    'GET /api/runners\n{cardId, repo}',
    `GET /api/runners {state, repo}\n\n${FENCE}json\n{"cardId": "9"}\n${FENCE}`,
    `GET /api/runners\n\n${FENCE}\n{"cardId": "9"}\n${FENCE}`,
    `${FENCE}\nGET /api/runners\n{"cardId": "9"}\n${FENCE}`,
    `${FENCE}json\nGET /api/runners\n{"cardId": "9",}\n${FENCE}`,
  ])
    assert.deepEqual(extractDispatchExamples(text), [], text);
});

test('a read-only method in another written form before a runner list route is skipped', () => {
  for (const head of [
    'get /api/runners',
    'Get /api/runners',
    '`GET` /api/runners',
    '`get` /api/runners',
    '**GET** /api/runners',
    '_GET_ /api/runners',
    '[GET] /api/runners',
    'GET: /api/runners',
    '`GET` `/api/runners`',
    '- get /api/runners',
    '1. get /api/runners',
    '> Get /api/runners',
    '| GET | /api/runners |',
    '| List runs | get | `/api/runners` |',
    'OPTIONS /api/runners',
    'TRACE /api/runners',
    'HEAD /api/hub/runners',
    'options /api/tenants/<slug>/runners',
    'curl -X GET https://hub.example.test/api/runners',
    'curl -XGET https://hub.example.test/api/runners',
    'curl -X get https://hub.example.test/api/runners',
    'curl --request GET "https://hub.example.test/api/runners"',
    'To list runs, send a GET\n/api/runners',
    'GET\n`/api/runners`',
  ]) {
    assert.deepEqual(extractDispatchExamples(`${head} {state, repo}`), [], head);
    assert.deepEqual(extractDispatchExamples(`${head}\n{"cardId": "9"}`), [], head);
    assert.deepEqual(
      extractDispatchExamples(`${head}\n\n${FENCE}json\n{"cardId": "9"}\n${FENCE}`),
      [],
      head,
    );
  }
  assert.deepEqual(
    extractDispatchExamples(`${FENCE}\nget /api/runners\n{"cardId": "9"}\n${FENCE}`),
    [],
  );
});

test('a dispatch example is still extracted next to a read-only method', () => {
  for (const [text, route] of [
    ['POST /api/runners {cardId}', 'operator'],
    ['post /api/runners {cardId}', 'operator'],
    ['`POST` /api/runners {cardId}', 'operator'],
    ['POST /api/hub/runners {cardId}', 'hub'],
    ['POST /api/tenants/<slug>/runners {cardId}', 'tenant'],
    ['POST /api/runners\n{cardId}', 'operator'],
    [`POST /api/hub/runners\n\n${FENCE}json\n{"cardId": "9"}\n${FENCE}`, 'hub'],
    [`${FENCE}\nPOST /api/tenants/<slug>/runners\n{"cardId": "9"}\n${FENCE}`, 'tenant'],
    [`curl -X POST https://hub.example.test/api/runners -d '{"cardId": "9"}'`, 'operator'],
    [`curl -XPOST https://hub.example.test/api/hub/runners -d '{"cardId": "9"}'`, 'hub'],
    ['GET /api/runners returns {runs}; POST /api/runners {cardId} starts.', 'operator'],
    ['POST /api/runners {cardId} starts; GET /api/runners returns {runs}.', 'operator'],
    ['get /api/runners returns {runs}; POST /api/hub/runners {cardId} starts.', 'hub'],
    // A method that does not directly precede the path does not decide.
    ['Do not GET; POST /api/runners {cardId}', 'operator'],
    ['Unlike GET, POST /api/runners {cardId}', 'operator'],
    ['GET or POST /api/runners {cardId}', 'operator'],
    ['POST or GET /api/runners {cardId}', 'operator'],
    ['POST/GET /api/runners {cardId}', 'operator'],
    ['To list runs, send a GET\nPOST /api/runners {cardId}', 'operator'],
    // The word in prose is not a method.
    ['To get /api/runners working, send {cardId}.', 'operator'],
    ['You can get /api/runners {cardId} examples here.', 'operator'],
    ['First, get /api/runners working, then send {cardId}.', 'operator'],
    ['We forget\n/api/runners {cardId}', 'operator'],
    ['TARGET /api/runners {cardId}', 'operator'],
  ]) {
    const found = extractDispatchExamples(text);
    assert.deepEqual(routesOf(text), [route], text);
    assert.ok(found[0].raw.includes('cardId'), text);
  }
});

test('a body broken only by a trailing comma under a route header in an unlabeled fence is unparseable', () => {
  const [single] = extractDispatchExamples(
    `${FENCE}\nPOST /api/hub/runners\n{"cardId": "9",}\n${FENCE}`,
  );
  assert.equal(single.kind, 'json');
  assert.equal(single.route, 'hub');
  assert.equal(single.line, 3);
  assert.equal(single.raw, '{"cardId": "9",}');
  assert.equal(classifyDispatchExample(single).verdict, 'unparseable');
  // A key list under the same header is still an inline shape.
  for (const shape of ['{repo, title, body?}', '{"cardId": "<id>", ...}']) {
    const [loose] = extractDispatchExamples(`${FENCE}\nPOST /api/runners\n${shape}\n${FENCE}`);
    assert.equal(loose.kind, 'inline');
    assert.equal(loose.raw, shape);
    assert.equal(loose.parseError, null);
  }
});

test('a decimal KiB amount rounds down to whole bytes', () => {
  const limitsOf = (text) =>
    checkBriefLimitMentions(text).map((mention) => [mention.limitBytes, mention.verdict]);
  assert.deepEqual(limitsOf('The brief is at most 7.3 KiB.'), [[7475, 'other-limit']]);
  assert.deepEqual(limitsOf('The brief is at most 0.5 KB.'), [[512, 'other-limit']]);
  assert.deepEqual(limitsOf('The brief is at most 8 KiB.'), [[8192, 'body-limit-stated-as-brief']]);
});

// Synthetic credential shapes, built at run time so that no token-shaped literal is in this file.
const FAKE_GITHUB_TOKEN = `ghp_${'A1b2'.repeat(9)}`;
const FAKE_GITHUB_PAT = `github_pat_${'A1b2_'.repeat(6)}`;
const FAKE_SK_KEY = `sk-${'example0'.repeat(3)}`;
const FAKE_SLACK_TOKEN = `xoxb-${'0000-example'}`;
const FAKE_AWS_KEY_ID = `AKIA${'EXAMPLE0'.repeat(2)}`;
const FAKE_GOOGLE_KEY = `AIza${'Ex4mple_'.repeat(4)}`;
const FAKE_JWT = [{ alg: 'none' }, { sub: 'example' }]
  .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
  .concat('c2lnbmF0dXJl')
  .join('.');

// Fixture parts, joined at run time so that no credential-shaped literal is in this file: a header
// line, URL user information, a command name and a private key block.
const header = (name, value) => [name, value].join(': ');
const userinfo = (user, password) => `${[user, password].join(':')}@`;
const CURL = ['cu', 'rl'].join('');
const DASHES = '-'.repeat(5);
const keyBlock = (label) =>
  `${DASHES}BEGIN ${label}${DASHES} AAAA BBBB ${DASHES}END ${label}${DASHES}`;

const excerptsOf = (text) =>
  auditDispatchDocs([{ path: 'a.md', text }], { includeNotDispatch: true }).findings.map(
    (finding) => finding.excerpt,
  );
const exampleExcerpt = (body) => {
  const excerpts = excerptsOf(`POST /api/runners ${body}`);
  assert.equal(excerpts.length, 1, body);
  return excerpts[0];
};
const limitExcerpt = (rest) => {
  const excerpts = excerptsOf(`The brief is at most 8 KiB. ${rest}`);
  assert.equal(excerpts.length, 1, rest);
  return excerpts[0];
};

test('an excerpt redacts sensitive URL query and fragment parameters', () => {
  assert.equal(
    exampleExcerpt(
      '{"card": "https://boards.example.test/cards/1?token=SECRET&api_key=SECRET2&q=ok#access_token=SECRET3"}',
    ),
    '{"card": "https://<host>/cards/1?token=<redacted>&api_key=<redacted>&q=ok#access_token=<redacted>"}',
  );
  assert.equal(
    exampleExcerpt(
      '{"card": "https://files.example.test/f?X-Amz-Credential=EXAMPLE/2026/s3&X-Amz-Security-Token=SECRET&X-Amz-Signature=abcdef0123&X-Goog-Signature=ff00&id=1"}',
    ),
    '{"card": "https://<host>/f?X-Amz-Credential=<redacted>&X-Amz-Security-Token=<redacted>&X-Amz-Signature=<redacted>&X-Goog-Signature=<redacted>&id=1"}',
  );
  assert.equal(
    limitExcerpt('See https://boards.example.test/x?Token=SECRET&sig=SECRET2&page=2).'),
    'The brief is at most 8 KiB. See https://<host>/x?Token=<redacted>&sig=<redacted>&page=2).',
  );
  for (const name of [
    'token',
    'access_token',
    'id_token',
    'refresh_token',
    'auth',
    'authorization',
    'key',
    'api_key',
    'apikey',
    'api-key',
    'secret',
    'client_secret',
    'password',
    'passwd',
    'pwd',
    'sig',
    'signature',
    'credential',
    'credentials',
    'code',
    'session',
    'jwt',
    'API_KEY',
    'accessToken',
  ]) {
    const url = `https://boards.example.test/cards/1?a=1&${name}=SECRET`;
    assert.equal(
      exampleExcerpt(`{"card": "${url}"}`),
      `{"card": "https://<host>/cards/1?a=1&${name}=<redacted>"}`,
      name,
    );
    assert.ok(!limitExcerpt(`See ${url}#${name}=SECRET`).includes('SECRET'), name);
  }
});

test('an excerpt redacts Authorization, Bearer and API key header values', () => {
  assert.equal(
    limitExcerpt(
      `${CURL} -H "${header('Authorization', 'Bearer SECRET.value')}" -H 'X-Api-Key: SECRET2' -H "api-key: SECRET3"`,
    ),
    `The brief is at most 8 KiB. ${CURL} -H "Authorization: Bearer <redacted>" -H 'X-Api-Key: <redacted>' -H "api-key: <redacted>"`,
  );
  // The value of an Authorization header goes as a whole: to the quote that closes the text
  // around the header, else to the end of the line.
  assert.equal(
    limitExcerpt('Send authorization: basic dXNlcjpwYXNz or Bearer abc123DEF as the bearer of it.'),
    'The brief is at most 8 KiB. Send authorization: basic <redacted>',
  );
  assert.equal(
    exampleExcerpt(
      '{"cardId": "1", "body": "Authorization: Bearer SECRET-value, then Bearer SECRET2"}',
    ),
    '{"cardId": "1", "body": "Authorization: Bearer <redacted>"}',
  );
  // A bare Bearer value outside a header. The word after `bearer` goes whatever it looks like.
  assert.equal(
    limitExcerpt('Send basic auth or Bearer abc123DEF as the bearer of it.'),
    'The brief is at most 8 KiB. Send basic auth or Bearer <redacted> as the bearer <redacted> it.',
  );
  assert.equal(
    exampleExcerpt(
      '{"cardId": "1", "body": "First Bearer SECRET-value, then Bearer \\"SECRET2\\""}',
    ),
    '{"cardId": "1", "body": "First Bearer <redacted>, then Bearer \\"<redacted>\\""}',
  );
  assert.equal(
    exampleExcerpt('{"cardId": "1", "Authorization": "Bearer SECRET"}'),
    '{"cardId": "1", "Authorization": "Bearer <redacted>"}',
  );
});

test('an excerpt redacts sensitive JSON and loose-object fields', () => {
  assert.equal(
    exampleExcerpt(
      '{"cardId": "1", "token": "SECRET", password: hunter2, \'client_secret\': \'SECRET3\', "apiKey": "SECRET4", "code": 123456, "repo": "r"}',
    ),
    '{"cardId": "1", "token": "<redacted>", password: <redacted>, \'client_secret\': \'<redacted>\', "apiKey": "<redacted>", "code": <redacted>, "repo": "r"}',
  );
  // An object or an array under a sensitive key goes as a whole, nested values included.
  assert.equal(
    exampleExcerpt(
      '{"cardId": "1", "credentials": {"user": "a", "deep": {"p": "SECRET"}}, "secret": ["SECRET2"], "title": "keep"}',
    ),
    '{"cardId": "1", "credentials": <redacted>, "secret": <redacted>, "title": "keep"}',
  );
  // JSON inside a string, with escaped quotes.
  assert.equal(
    exampleExcerpt('{"cardId": "1", "body": "{\\"token\\": \\"SECRET\\", \\"x\\": 1}"}'),
    '{"cardId": "1", "body": "{\\"token\\": \\"<redacted>\\", \\"x\\": 1}"}',
  );
  assert.equal(
    limitExcerpt('Set api_key: SECRET, secret="SECRET2" and PASSWORD=SECRET3.'),
    'The brief is at most 8 KiB. Set api_key: <redacted>, secret="<redacted>" and PASSWORD=<redacted>.',
  );
  // An unterminated value fails closed: the rest of the line goes.
  assert.equal(
    limitExcerpt('{"token": "SECRET and more'),
    'The brief is at most 8 KiB. {"token": "<redacted>',
  );
  assert.equal(
    limitExcerpt('{"auth": {"a": "SECRET", "b": ["SECRET2"'),
    'The brief is at most 8 KiB. {"auth": <redacted>',
  );
});

test('an excerpt redacts well-known credential shapes anywhere', () => {
  const shapes = [
    FAKE_GITHUB_TOKEN,
    FAKE_GITHUB_TOKEN.replace('ghp_', 'gho_'),
    FAKE_GITHUB_TOKEN.replace('ghp_', 'ghu_'),
    FAKE_GITHUB_TOKEN.replace('ghp_', 'ghs_'),
    FAKE_GITHUB_TOKEN.replace('ghp_', 'ghr_'),
    FAKE_GITHUB_PAT,
    FAKE_SK_KEY,
    FAKE_SLACK_TOKEN,
    FAKE_AWS_KEY_ID,
    FAKE_GOOGLE_KEY,
    FAKE_JWT,
    // The generic scrubber: a long hexadecimal digest and a long mixed-case run.
    '0123456789abcdef'.repeat(2),
    'abcDEF0123'.repeat(4),
  ];
  for (const shape of shapes) {
    assert.equal(
      exampleExcerpt(`{"cardId": "1", "title": "use ${shape} here"}`),
      '{"cardId": "1", "title": "use <redacted> here"}',
      shape,
    );
    assert.equal(
      exampleExcerpt(`{"card": "https://boards.example.test/cards/${shape}/view"}`),
      '{"card": "https://<host>/cards/<redacted>/view"}',
      shape,
    );
    assert.equal(
      limitExcerpt(`Use ${shape} here.`),
      'The brief is at most 8 KiB. Use <redacted> here.',
      shape,
    );
  }
  assert.equal(
    limitExcerpt(`${keyBlock('PRIVATE KEY')} done`),
    'The brief is at most 8 KiB. <redacted> done',
  );
  for (const label of ['RSA PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']) {
    assert.equal(
      limitExcerpt(`${keyBlock(label)} done`),
      'The brief is at most 8 KiB. <redacted> done',
      label,
    );
  }
});

// A shell-style braced placeholder, `$` then `{NAME}`.
const BRACED = (name) => ['$', '{', name, '}'].join('');

test('an excerpt keeps benign values and placeholders', () => {
  for (const body of [
    '{"card": "https://<host>/cards/123?q=search&id=1&page=2&state=open#frag"}',
    `{"cardId": "<id>", "token": "<token>", "auth": "$TOKEN", "key": "${BRACED('KEY')}", "secret": "{{secret}}"}`,
    '{"cardId": "1", "title": "a title", "repo": "example/repo", "max_tokens": 5, "keyboard": "x"}',
    `{"card": "https://<host>/cards/1?token=<token>&api_key=$API_KEY&sig=${BRACED('SIG')}"}`,
    '{"cardId": "1", "token": null, "password": "", "session": true}',
    '{repo, title, body?, token, password}',
    '{"cardId": "1", "branch": "site-preview/a-long-lower-case-branch-name-with-2-digits-in-it"}',
  ]) {
    assert.equal(exampleExcerpt(body), body);
  }
  for (const rest of [
    'Send Authorization: Bearer <token> or Authorization: Bearer $TOKEN.',
    `${CURL} -H "Authorization: Bearer ..." -H "Cookie: <cookie>" -u "$USER:$PASSWORD" --token $TOKEN`,
    'Use Bearer ... or Bearer <token>; git push -u origin main; if (token == other) and a == b.',
    'See postgres://<host>/app, https://<board-host>/cards/1 and file:///srv/x for max_tokens: 5.',
    'Each bearer, and bearer-style authentication, uses the card id.',
    'See https://<host>/cards/123?q=1#frag and the cardId, title and repo keys.',
  ]) {
    assert.equal(limitExcerpt(rest), `The brief is at most 8 KiB. ${rest}`);
  }
});

test('an excerpt redacts a secret that straddles the 160 character cut', () => {
  const secret = `S3cret${'x'.repeat(60)}TAIL`;
  for (const [make, kept] of [
    [(pad) => `{"cardId": "1", "title": "${pad}", "token": "${secret}"}`, '"token": "'],
    [(pad) => `{"card": "https://boards.example.test/${pad}?token=${secret}"}`, '?token='],
    [(pad) => `{"cardId": "1", "title": "${pad} Bearer ${secret}"}`, ' Bearer '],
    [(pad) => `{"cardId": "1", "title": "${pad} ${FAKE_GITHUB_TOKEN}${FAKE_GITHUB_TOKEN}"}`, ' '],
  ]) {
    // Every offset puts the 160 character cut at a different place in or around the secret.
    for (let pad = 60; pad <= 160; pad += 1) {
      const body = make('p'.repeat(pad));
      for (const excerpt of [exampleExcerpt(body), limitExcerpt(body)]) {
        assert.ok(excerpt.length <= 160, body);
        assert.ok(!/S3cret|xxx|TAIL|ghp_/.test(excerpt), excerpt);
        // What follows the last kept name is a prefix of the placeholder, never of the secret.
        const at = excerpt.lastIndexOf(kept);
        if (at >= 0 && kept !== ' ') {
          assert.ok('<redacted>'.startsWith(excerpt.slice(at + kept.length).slice(0, 10)), excerpt);
        }
      }
    }
  }
  const long = exampleExcerpt(
    `{"card": "https://boards.example.test/c?token=${'Z9'.repeat(400)}"}`,
  );
  assert.equal(long, '{"card": "https://<host>/c?token=<redacted>"}');
});

test('an excerpt replaces a host before it redacts, so a credential in a URL does not expose the host', () => {
  const hex = '0123456789abcdef'.repeat(2);
  const service = FAKE_GITHUB_TOKEN.replace('ghp_', 'ghs_');
  const masked = '{"card": "https://<host>/cards/1"}';
  for (const authority of [
    `${FAKE_GITHUB_TOKEN}@private.example.test`,
    `${userinfo('x-access-token', service)}private.example.test`,
    `${hex}.private.example.test`,
    `${userinfo('token', 'SECRET')}private.example.test`,
    `${userinfo('token', 'SECRET')}private.example.test:8443`,
    // A password with characters that end a host.
    `${userinfo('user', 'SE/CR,ET(9')}private.example.test`,
    `${userinfo('user', 'SE?CR#ET')}${hex}.private.example.test:8443`,
    '<token>@private.example.test',
    `${userinfo('<user>', 'SECRET')}private.example.test`,
    '[2001:db8::1]:8443',
  ]) {
    const url = `https://${authority}/cards/1`;
    assert.equal(exampleExcerpt(`{"card": "${url}"}`), masked, authority);
    const line = limitExcerpt(`See ${url} for it.`);
    assert.equal(line, 'The brief is at most 8 KiB. See https://<host>/cards/1 for it.', authority);
  }
  // The path, the query and the fragment are still redacted after the host is replaced.
  assert.equal(
    exampleExcerpt(
      `{"card": "https://${userinfo('token', 'SECRET')}private.example.test/cards/${FAKE_GITHUB_TOKEN}?token=SECRET2&q=ok&id=1#sig=SECRET3"}`,
    ),
    '{"card": "https://<host>/cards/<redacted>?token=<redacted>&q=ok&id=1#sig=<redacted>"}',
  );
  // An `@` in a path or a query is not user information.
  assert.equal(
    exampleExcerpt('{"card": "https://private.example.test:8443/@user/cards/1?mail=a@b.example"}'),
    '{"card": "https://<host>/@user/cards/1?mail=a@b.example"}',
  );
  // Any scheme: user information goes with the host.
  assert.equal(
    exampleExcerpt(
      `{"cardId": "1", "db": "postgres://${userinfo('admin', 'SECRET')}db.example.test:5432/app", "git": "ssh://git@code.example.test/x"}`,
    ),
    '{"cardId": "1", "db": "postgres://<host>/app", "git": "ssh://<host>/x"}',
  );
  // No output of the redaction holds a host name, a secret, or a broken placeholder.
  for (const excerpt of [
    exampleExcerpt(
      `{"card": "https://${userinfo(hex, FAKE_JWT)}${FAKE_SK_KEY}.private.example.test/c"}`,
    ),
    limitExcerpt(`https://${userinfo('a', 'SECRET')}b:SECRET@private.example.test/x`),
    limitExcerpt(`See https://${userinfo('user', 'SECRET')}`),
  ]) {
    assert.ok(!/private|example\.test|SECRET|<redacted>@|<host><|>\./.test(excerpt), excerpt);
  }
});

test('an excerpt redacts the whole value of an Authorization header', () => {
  for (const [value, kept] of [
    ['ApiKey SECRET123', 'ApiKey <redacted>'],
    ['Bot SECRET123', 'Bot <redacted>'],
    ['SSWS SECRET123', 'SSWS <redacted>'],
    ['AWS KEYID:SECRET123', 'AWS <redacted>'],
    [
      'AWS4-HMAC-SHA256 Credential=KEYID/2026/s3, SignedHeaders=host, Signature=SECRET9',
      'AWS4-HMAC-SHA256 <redacted>',
    ],
    ['Custom SECRET123 SECRET456', '<redacted>'],
    ['SECRET123', '<redacted>'],
    ['Bearer SECRET123 SECRET456', 'Bearer <redacted>'],
    ['Bearer \\"SECRET123\\"', 'Bearer <redacted>'],
    ['Digest username=\\"u\\", nonce=\\"SECRET1\\", response=\\"SECRET2\\"', 'Digest <redacted>'],
  ]) {
    for (const name of ['Authorization', 'authorization', 'Proxy-Authorization']) {
      assert.equal(
        exampleExcerpt(`{"cardId": "1", "h": "${header(name, value)}", "repo": "r"}`),
        `{"cardId": "1", "h": "${name}: ${kept}", "repo": "r"}`,
        value,
      );
      // No quote opens the header: the value runs to the end of the line.
      const line = limitExcerpt(`Send ${header(name, value)} to it, then more.`);
      assert.equal(line, `The brief is at most 8 KiB. Send ${name}: ${kept}`, value);
    }
    // A field of the body: the string is the value.
    assert.equal(
      exampleExcerpt(`{"cardId": "1", "Authorization": "${value}", "repo": "r"}`),
      `{"cardId": "1", "Authorization": "${kept}", "repo": "r"}`,
      value,
    );
  }
  // Single quotes around the header, double quotes inside it.
  assert.equal(
    limitExcerpt(
      `${CURL} -H '${header('Authorization', 'Digest username="u", response="SECRET2"')}' -H 'Accept: text/plain'`,
    ),
    `The brief is at most 8 KiB. ${CURL} -H 'Authorization: Digest <redacted>' -H 'Accept: text/plain'`,
  );
  assert.equal(
    limitExcerpt(`Send \`${header('Authorization', 'Hawk id="a", mac="SECRET"')}\` with it.`),
    'The brief is at most 8 KiB. Send `Authorization: Hawk <redacted>` with it.',
  );
  // An escaped closing quote stays whole, in a header and after any other value.
  assert.equal(
    exampleExcerpt(
      `{"cardId": "1", "cmd": "${CURL} -H \\"${header('Authorization', 'Bearer SECRET123')}\\" -H \\"X-Api-Key: SECRET4\\" -d token=SECRET5\\" x"}`,
    ),
    `{"cardId": "1", "cmd": "${CURL} -H \\"Authorization: Bearer <redacted>\\" -H \\"X-Api-Key: <redacted>\\" -d token=<redacted>\\" x"}`,
  );
  // An unterminated header fails closed.
  assert.equal(
    limitExcerpt(`"${header('Authorization', 'Basic SEC\\"RET tail')}`),
    'The brief is at most 8 KiB. "Authorization: Basic <redacted>',
  );
  assert.equal(
    exampleExcerpt('{"cardId": "1", "h": "Authorization: ", "repo": "r"}'),
    '{"cardId": "1", "h": "Authorization: ", "repo": "r"}',
  );
});

test('an excerpt redacts Cookie and Set-Cookie header values', () => {
  for (const name of ['Cookie', 'cookie', 'Set-Cookie']) {
    assert.equal(
      exampleExcerpt(`{"cardId": "1", "h": "${name}: sid=SECRET77; theme=dark", "repo": "r"}`),
      `{"cardId": "1", "h": "${name}: <redacted>", "repo": "r"}`,
    );
    assert.equal(
      limitExcerpt(`Send ${name}: sid=SECRET77; Path=/ with it.`),
      `The brief is at most 8 KiB. Send ${name}: <redacted>`,
    );
  }
  assert.equal(
    exampleExcerpt('{"cardId": "1", "cookie": "sid=SECRET77", "cookies": ["SECRET78"]}'),
    '{"cardId": "1", "cookie": "<redacted>", "cookies": <redacted>}',
  );
});

test('an excerpt redacts acronym, underscore and plural names, and spaced assignments', () => {
  for (const name of [
    'APIToken',
    'APISecret',
    'APIKey',
    'IDToken',
    'DBPassword',
    'CSRFToken',
    'AWSAccessKeyId',
    'OAuth2Token',
    '_token',
    '__secret',
    '_api_key',
    '_key',
    'bearer',
    'secrets',
    'passwords',
    'tokens',
    'accessTokens',
  ]) {
    assert.equal(
      exampleExcerpt(`{"cardId": "1", "${name}": "SECRET123", "repo": "r"}`),
      `{"cardId": "1", "${name}": "<redacted>", "repo": "r"}`,
      name,
    );
    assert.equal(
      exampleExcerpt(`{"card": "https://boards.example.test/c?a=1&${name}=SECRET123&id=1"}`),
      `{"card": "https://<host>/c?a=1&${name}=<redacted>&id=1"}`,
      name,
    );
  }
  assert.equal(
    exampleExcerpt(
      '{"cardId": "1", "secrets": ["SECRET1"], "tokens": {"a": "SECRET2"}, "max_tokens": 5, "outputTokens": 9}',
    ),
    '{"cardId": "1", "secrets": <redacted>, "tokens": <redacted>, "max_tokens": 5, "outputTokens": 9}',
  );
  assert.equal(
    limitExcerpt('const token = "SECRET123"; let password= \'SECRET2\'; api_key =SECRET3 done'),
    'The brief is at most 8 KiB. const token = "<redacted>"; let password= \'<redacted>\'; api_key =<redacted> done',
  );
  assert.equal(
    limitExcerpt('cfg[\'password\'] => \'SECRET1\', token := "SECRET2", "secret" = "SECRET3"'),
    'The brief is at most 8 KiB. cfg[\'password\'] => \'<redacted>\', token := "<redacted>", "secret" = "<redacted>"',
  );
});

test('an excerpt redacts command-line credentials', () => {
  assert.equal(
    limitExcerpt(
      `${CURL} -u ${userinfo('admin', 'SECRET3').slice(0, -1)} --user "${userinfo('admin', 'SECRET4').slice(0, -1)}" https://boards.example.test/x`,
    ),
    `The brief is at most 8 KiB. ${CURL} -u <redacted> --user "<redacted>" https://<host>/x`,
  );
  assert.equal(
    limitExcerpt(
      'run it --token SECRET1 --password "SECRET 2" --api-key=SECRET3 --verbose --name x',
    ),
    'The brief is at most 8 KiB. run it --token <redacted> --password "<redacted>" --api-key=<redacted> --verbose --name x',
  );
});

test('an excerpt redacts an object under a sensitive name whatever the quotes inside it', () => {
  assert.equal(
    limitExcerpt(`{"auth": {'a': '}', "b": "SECRET"}, "x": 1}`),
    'The brief is at most 8 KiB. {"auth": <redacted>, "x": 1}',
  );
  assert.equal(
    limitExcerpt(`{credentials: ['SECRET1]', "SECRET2"], x: 1}`),
    'The brief is at most 8 KiB. {credentials: <redacted>, x: 1}',
  );
  // An unterminated single-quoted string fails closed.
  assert.equal(
    limitExcerpt(`{"auth": {'a': 'SECRET}, "x": 1}`),
    'The brief is at most 8 KiB. {"auth": <redacted>',
  );
});

test('an excerpt redacts a URL or header credential that straddles the 160 character cut', () => {
  const secret = `S3cret${'x'.repeat(60)}TAIL`;
  for (const make of [
    (pad) => `{"card": "https://${userinfo('user', secret)}private.example.test/${pad}"}`,
    (pad) =>
      `{"card": "https://boards.example.test/${pad}", "db": "postgres://${userinfo('user', secret)}private.example.test/app"}`,
    (pad) =>
      `{"cardId": "1", "title": "${pad}", "h": "${header('Authorization', `Custom ${secret} ${secret}`)}"}`,
    (pad) => `{"cardId": "1", "title": "${pad}", "h": "Cookie: sid=${secret}; b=${secret}"}`,
    (pad) => `{"cardId": "1", "title": "${pad}", "APIToken": "${secret}"}`,
  ]) {
    for (let pad = 40; pad <= 160; pad += 1) {
      const body = make('p'.repeat(pad));
      for (const excerpt of [exampleExcerpt(body), limitExcerpt(body)]) {
        assert.ok(excerpt.length <= 160, body);
        assert.ok(!/S3cret|xxx|TAIL|private|example\.test/.test(excerpt), excerpt);
      }
    }
  }
});

test('excerpt redaction never throws and reads only its input', () => {
  const files = deepFreeze([
    { path: 'a.md', text: 'POST /api/runners {"cardId": "1", "token": "SECRET"}' },
    { path: 'b.md', text: 'The brief is at most 8 KiB. token: {"a": [' },
    { path: 'c.md', text: 'The brief is at most 8 KiB. password="\\' },
    { path: 'd.md', text: `The brief is at most 8 KiB. key=${'a'.repeat(50000)}=:=:"'\\` },
    { path: 'e.md', text: `The brief is at most 8 KiB. ${'token: '.repeat(5000)}` },
  ]);
  const { findings } = auditDispatchDocs(files);
  assert.equal(findings.length, 5);
  for (const finding of findings) {
    assert.ok(finding.excerpt.length <= 160);
    assert.ok(!finding.excerpt.includes('SECRET'));
  }
  assert.equal(findings[0].excerpt, '{"cardId": "1", "token": "<redacted>"}');
  assert.equal(findings[1].excerpt, 'The brief is at most 8 KiB. token: <redacted>');
  assert.ok(findings[3].excerpt.startsWith('The brief is at most 8 KiB. key=<redacted>'));
  assert.ok(!findings[3].excerpt.includes('aaa'));
});

test('a bare integer assigned or compared to a byte-valued constant is a stated limit', () => {
  const limitsOf = (text) =>
    checkBriefLimitMentions(text).map((mention) => [mention.limitBytes, mention.verdict]);
  for (const line of [
    'RUNNER_BRIEF_MAX_BYTES = 7500',
    'RUNNER_BRIEF_MAX_BYTES=7500',
    'RUNNER_BRIEF_MAX_BYTES: 7500',
    'export const RUNNER_BRIEF_MAX_BYTES = 7_500;',
    '"RUNNER_BRIEF_MAX_BYTES": "7500",',
    'assert(RUNNER_BRIEF_MAX_BYTES == 7500)',
    'if (RUNNER_BRIEF_MAX_BYTES === 7500) return;',
    'if (7500 === RUNNER_BRIEF_MAX_BYTES) return;',
    'RUNNER_BRIEF_MAX_BYTES = 7500 // the brief limit',
    'RUNNER_BRIEF_MAX_BYTES is 7500 bytes, so RUNNER_BRIEF_MAX_BYTES = 7500.',
  ]) {
    const expected = line.includes('is 7500 bytes') ? 2 : 1;
    assert.deepEqual(limitsOf(line), Array(expected).fill([7500, 'matches-brief-limit']), line);
  }
  // The body constant alone is not about the brief; next to the brief it is the wrong limit.
  assert.deepEqual(limitsOf('MAX_BODY: 8192'), [[8192, 'other-limit']]);
  assert.deepEqual(limitsOf('MAX_BODY = 8192'), [[8192, 'other-limit']]);
  assert.deepEqual(limitsOf('The brief is capped by MAX_BODY = 8192.'), [
    [8192, 'body-limit-stated-as-brief'],
  ]);
  assert.deepEqual(limitsOf('RUNNER_BRIEF_MAX_BYTES = 8192'), [
    [8192, 'body-limit-stated-as-brief'],
  ]);
  assert.deepEqual(limitsOf('RUNNER_BRIEF_MAX_BYTES = 7500; MAX_BODY = 8192'), [
    [7500, 'matches-brief-limit'],
    [8192, 'other-limit'],
  ]);
  assert.deepEqual(limitsOf('RUNNER_BRIEF_MAX_BYTES = 4096'), [[4096, 'other-limit']]);
  assert.deepEqual(limitsOf('MAX_BODY: 65536'), [[65536, 'other-limit']]);
  // A number with a unit, or a product, is reported once.
  assert.deepEqual(limitsOf('RUNNER_BRIEF_MAX_BYTES = 7500 bytes'), [
    [7500, 'matches-brief-limit'],
  ]);
  assert.deepEqual(limitsOf('MAX_BODY = 8 * 1024'), [[8192, 'other-limit']]);
  assert.deepEqual(limitsOf('MAX_BODY: 8 KiB'), [[8192, 'other-limit']]);
  const [mention] = checkBriefLimitMentions('a\n  MAX_BODY: 8192  ', { source: 'limits.md' });
  assert.deepEqual(mention, {
    source: 'limits.md',
    line: 2,
    text: 'MAX_BODY: 8192',
    limitBytes: 8192,
    verdict: 'other-limit',
  });
});

test('a bare number without a byte-valued constant is not a stated limit', () => {
  for (const line of [
    'The brief is at most 7500.',
    'The body holds 8192 at most; brief = 7500.',
    'brief: 7500',
    'body = 8192',
    'RUNNER_BRIEF_MAX_BYTES is 7500',
    'RUNNER_BRIEF_MAX_BYTES and 7500 === other',
    'RUNNER_BRIEF_MAX_BYTES <= 7500',
    'RUNNER_BRIEF_MAX_BYTES = 0',
    'RUNNER_BRIEF_MAX_BYTES = 7500.5',
    'RUNNER_BRIEF_MAX_BYTES = 7500px',
    'RUNNER_BRIEF_MAX_BYTES = 2 * 4096',
    'MAX_BODY_BYTES = 8192',
    'OLD_MAX_BODY = 8192',
    'MAX_BODY = limit',
  ]) {
    assert.deepEqual(checkBriefLimitMentions(line), [], line);
  }
});

test('an excerpt redacts any value after a standalone Bearer except an explicit placeholder', () => {
  for (const [rest, expected] of [
    ['Send Bearer secret to the API.', 'Send Bearer <redacted> to the API.'],
    ['Send Bearer abc to the API.', 'Send Bearer <redacted> to the API.'],
    ['Send bearer hunter to the API.', 'Send bearer <redacted> to the API.'],
    ['Send BEARER SECRET123 to the API.', 'Send BEARER <redacted> to the API.'],
    ['Send "Bearer secret" to the API.', 'Send "Bearer <redacted>" to the API.'],
    ['Send Bearer null or Bearer true.', 'Send Bearer <redacted> or Bearer <redacted>'],
    // Short lower-case prose after the word is replaced too.
    ['The Bearer of the card sends it.', 'The Bearer <redacted> the card sends it.'],
  ]) {
    assert.equal(limitExcerpt(rest), `The brief is at most 8 KiB. ${expected}`, rest);
  }
  assert.equal(
    exampleExcerpt('{"cardId": "1", "body": "Send Bearer secret"}'),
    '{"cardId": "1", "body": "Send Bearer <redacted>"}',
  );
  for (const rest of [
    'Send Bearer <token> to the API.',
    'Send Bearer $TOKEN to the API.',
    `Send Bearer ${BRACED('TOKEN')} to the API.`,
    'Send Bearer {{token}} to the API.',
    'Send Bearer ... to the API.',
    'Send "Bearer <token>" to the API, or Bearer ...',
  ]) {
    assert.equal(limitExcerpt(rest), `The brief is at most 8 KiB. ${rest}`, rest);
  }
});

test('an excerpt redacts a quoted header value that only starts with a placeholder', () => {
  for (const [value, expected] of [
    [header('Authorization', '<scheme> SECRET123'), 'Authorization: <redacted>'],
    [header('Cookie', '<name>; sid=SECRET123'), 'Cookie: <redacted>'],
    [header('Authorization', '<scheme> <token>'), 'Authorization: <scheme>'],
    [header('Authorization', 'Bearer <token>'), 'Authorization: Bearer <token>'],
  ]) {
    const excerpt = limitExcerpt(`${CURL} -H "${value}" -v`);
    assert.ok(excerpt.startsWith(`The brief is at most 8 KiB. ${CURL} -H "${expected}`), value);
    assert.ok(!excerpt.includes('SECRET'), value);
  }
});

test('an excerpt redacts a quoted user option password that holds spaces', () => {
  assert.equal(
    limitExcerpt(`${CURL} -u "${['admin', 'my SECRET pass'].join(':')}" -v`),
    `The brief is at most 8 KiB. ${CURL} -u "<redacted>" -v`,
  );
  assert.equal(
    limitExcerpt(`${CURL} --user '${['admin', 'my SECRET pass'].join(':')}' -v`),
    `The brief is at most 8 KiB. ${CURL} --user '<redacted>' -v`,
  );
});

test('an excerpt replaces an upper-case IPv6 host after user information', () => {
  const excerpt = limitExcerpt(
    `See https://${userinfo('user', 'pa/ss')}[2001:DB8::1]:8443/cards/1 for it.`,
  );
  assert.equal(excerpt, 'The brief is at most 8 KiB. See https://<host>/cards/1 for it.');
});
