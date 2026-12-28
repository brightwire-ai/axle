'use strict';
/**
 * Budget control plane PRD phase 1: attribution tags (agent:<persona>, tenant:<slug> in
 * litellm_metadata.tags) and the budget-exhausted notice (LiteLLM 429 budget_exceeded noted by the
 * fetch wrapper; OpenClaw's rate-limit reply rewritten in message_sending).
 * Run: node --test plugins/litellm-end-user/test/budget-notice.test.js
 */
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const os = require('os');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const path = require('path');
// biome-ignore lint/style/useNodejsImportProtocol: import specifier is left unchanged
const fs = require('fs');

const mod = require('../dist/index.js');
const I = mod._internal;

const PREV_SLUG = process.env.AXLE_TENANT_SLUG;
afterEach(() => {
  if (PREV_SLUG === undefined) delete process.env.AXLE_TENANT_SLUG;
  else process.env.AXLE_TENANT_SLUG = PREV_SLUG;
  I.setBudgetState(null);
});

// LiteLLM 1.102.0 auth_exception_handler: BudgetExceededError -> ProxyException(type budget_exceeded, code 429).
const KEY_BODY = JSON.stringify({
  error: {
    message: 'Budget has been exceeded! Key=hub-agents Current cost: 500.48, Max budget: 500.0',
    type: 'budget_exceeded',
    param: null,
    code: '429',
  },
});
const TEAM_BODY = JSON.stringify({
  error: {
    message:
      'Budget has been exceeded! Team=axle-tenant-tenant-a-energy Current cost: 500.2, Max budget: 500.0',
    type: 'budget_exceeded',
    param: null,
    code: '429',
  },
});
const WINDOW_BODY = JSON.stringify({
  error: {
    message: 'ExceededBudget: Key over 1d budget. Spend=$10.0100, Limit=$10.00',
    type: 'auth_error',
    code: '429',
  },
});
const RATE_BODY = JSON.stringify({
  error: {
    message: 'Rate limit reached for model gemini-3-flash. Try again in 20s',
    type: 'rate_limit_error',
    code: '429',
  },
});

// OpenClaw 2026.9.5 user-copy strings for 429s (dist/user-copy-*.mjs).
const OPENCLAW_COPY = [
  '⚠️ The model request was rate-limited. Please try again in a few minutes.',
  '⚠️ API rate limit reached. Please try again later.',
  '⚠️ All attempted models were rate-limited or overloaded. Please try again in a few minutes.',
  '⚠️ Rate-limited — ready in ~3 min. Please try again shortly.',
  '⚠️ The model provider returned HTTP 429 before replying. This can mean rate limiting, exhausted quota, or an account balance/billing issue. Check the selected provider/model, API key, and provider billing/quota dashboard, then try again.',
];

test('parseBudgetExceeded: key, team and window refusals; a real rate limit and other statuses are not budget', () => {
  assert.deepEqual(I.parseBudgetExceeded(429, KEY_BODY), { entity: 'key' });
  assert.deepEqual(I.parseBudgetExceeded(429, TEAM_BODY), { entity: 'team' });
  assert.deepEqual(I.parseBudgetExceeded(429, WINDOW_BODY), { entity: 'key' });
  assert.deepEqual(
    I.parseBudgetExceeded(400, JSON.stringify({ detail: 'ExceededBudget: User=u1 over budget.' })),
    { entity: 'user' },
  );
  assert.equal(I.parseBudgetExceeded(429, RATE_BODY), null);
  assert.equal(I.parseBudgetExceeded(500, KEY_BODY), null);
  assert.deepEqual(
    I.parseBudgetExceeded(429, 'Budget has been exceeded! plain text body'),
    { entity: 'unknown' },
    'a non-JSON body is read as text',
  );
  assert.equal(I.parseBudgetExceeded(429, ''), null);
});

test('nextBudgetReset: first of the next UTC month, across the year end', () => {
  assert.equal(I.nextBudgetReset(Date.parse('2026-09-26T12:00:00Z')), '1 October 2026');
  assert.equal(I.nextBudgetReset(Date.parse('2026-12-31T23:59:59Z')), '1 January 2027');
  assert.equal(I.nextBudgetReset(Date.parse('2026-10-01T00:00:00Z')), '1 November 2026');
});

test('budgetNoticeFor: every OpenClaw rate-limit copy becomes the budget message while the refusal is fresh; nothing else changes', () => {
  const now = Date.parse('2026-09-26T12:00:00Z');
  const state = { at: now - 60_000, entity: 'team' };
  for (const copy of OPENCLAW_COPY) {
    assert.equal(
      I.budgetNoticeFor(copy, state, { now }),
      '⚠️ This workspace has used its AI budget for the month. It resets on 1 October 2026. Ask your admin to raise it.',
      copy,
    );
  }
  assert.equal(I.budgetNoticeFor(OPENCLAW_COPY[0], null, { now }), null, 'no refusal seen');
  assert.equal(
    I.budgetNoticeFor(OPENCLAW_COPY[0], { at: now - 16 * 60_000 }, { now }),
    null,
    'stale after the window',
  );
  assert.equal(
    I.budgetNoticeFor(
      OPENCLAW_COPY[0],
      { at: now - 16 * 60_000 },
      { now, windowMs: 30 * 60_000 },
    ) !== null,
    true,
    'window is configurable',
  );
  assert.equal(
    I.budgetNoticeFor(OPENCLAW_COPY[0], state, { now, enabled: false }),
    null,
    'switched off',
  );
  assert.equal(
    I.budgetNoticeFor('Here is the report you asked for.', state, { now }),
    null,
    'an ordinary reply is untouched',
  );
  assert.equal(
    I.budgetNoticeFor(`${'long answer about API rate limits '.repeat(30)}`, state, { now }),
    null,
    'long agent text that mentions rate limits is untouched',
  );
  assert.equal(I.budgetNoticeFor('', state, { now }), null);
  assert.equal(
    I.budgetNoticeFor(OPENCLAW_COPY[1], state, {
      now,
      message: 'Budget spent; back on {resetDate} ({resetDate}).',
    }),
    'Budget spent; back on 1 October 2026 (1 October 2026).',
  );
});

test('fetch wrapper: a budget_exceeded answer from the proxy is noted, the caller still reads the body, success clears it, other hosts ignored', async () => {
  let next = { status: 429, body: KEY_BODY };
  const orig = async () =>
    new Response(next.body, {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  const wrapped = I.wrapFetchFn(orig, 'test');
  const proxy = 'http://llm-proxy.platform.svc.cluster.local:4000/v1/chat/completions';
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'default', messages: [] }),
  };
  let res = await wrapped(proxy, init);
  assert.equal(res.status, 429);
  assert.equal(
    (await res.json()).error.type,
    'budget_exceeded',
    'the body is still readable by OpenClaw',
  );
  assert.equal(I.budgetState().entity, 'key');
  next = { status: 429, body: RATE_BODY };
  I.setBudgetState(null);
  await wrapped(proxy, init);
  assert.equal(I.budgetState(), null, 'a plain rate limit is not a budget refusal');
  next = { status: 429, body: TEAM_BODY };
  await wrapped(proxy, init);
  assert.equal(I.budgetState().entity, 'team');
  next = { status: 200, body: JSON.stringify({ choices: [] }) };
  res = await wrapped(proxy, init);
  assert.equal(res.status, 200);
  assert.equal(I.budgetState(), null, 'a successful proxy answer clears the note');
  next = { status: 429, body: KEY_BODY };
  await wrapped('https://api.example.test/v1/chat/completions', init);
  assert.equal(I.budgetState(), null, 'not the proxy');
});

test('attribution tags: agent:<persona> from the session key, tenant:<slug> from AXLE_TENANT_SLUG, merged into litellm_metadata.tags', () => {
  assert.equal(I.personaFromSessionKey('agent:miguel:mattermost:direct:abc'), 'miguel');
  assert.equal(I.personaFromSessionKey('agent:sophia_marketing:card:123'), 'sophia_marketing');
  assert.equal(I.personaFromSessionKey('cron:nightly'), null);
  assert.equal(I.personaFromSessionKey(null), null);
  process.env.AXLE_TENANT_SLUG = 'tenant-a-energy';
  assert.equal(
    I.resolveTenantSlug(),
    'tenant-a-energy',
    "the chart's gateway-env slug is read first",
  );
  assert.deepEqual(I.attributionTags('agent:miguel:main'), [
    'agent:miguel',
    'tenant:tenant-a-energy',
  ]);
  assert.deepEqual(I.attributionTags(null), ['tenant:tenant-a-energy']);
  process.env.AXLE_TENANT_SLUG = 'Not A Slug';
  assert.deepEqual(
    I.attributionTags('agent:miguel:main'),
    ['agent:miguel'],
    'a malformed slug is not tagged',
  );
  const body = JSON.stringify({
    model: 'default',
    messages: [],
    litellm_metadata: { tags: ['router:v1', 'agent:miguel'] },
  });
  const out = JSON.parse(
    I.injectUserIntoBody(body, 'mm:user1', 'mattermost', null, null, [
      'agent:miguel',
      'tenant:tenant-a-energy',
    ]),
  );
  assert.deepEqual(
    out.litellm_metadata.tags,
    ['router:v1', 'agent:miguel', 'tenant:tenant-a-energy', 'human:mm:user1'],
    'existing tags kept, no duplicates; the human is its own tag',
  );
  assert.deepEqual(out.metadata.tags, out.litellm_metadata.tags);
  assert.equal(out.user, 'mm:user1', 'end_user identity unchanged');
  const bare = JSON.parse(
    I.injectUserIntoBody(JSON.stringify({ model: 'default' }), null, null, null, null, [
      'tenant:hub',
    ]),
  );
  assert.deepEqual(bare.litellm_metadata.tags, ['tenant:hub']);
  assert.equal(
    I.injectUserIntoBody('not json', 'agent:x', null, null, null, ['tenant:hub']),
    'not json',
    'fail-open',
  );
});

test('entry: registers message_sending; the hook rewrites only after a refusal; config switches it off', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leu-budget-'));
  const handlers = {};
  const api = {
    pluginConfig: { stateDir, proxyHostSubstr: 'llm-proxy.platform.svc' },
    logger: { info() {} },
    on: (name, fn) => {
      handlers[name] = fn;
    },
  };
  mod(api);
  assert.equal(typeof handlers.message_sending, 'function');
  assert.equal(
    await handlers.message_sending({ to: 'channel:x', content: OPENCLAW_COPY[0] }, {}),
    undefined,
    'no refusal: untouched',
  );
  I.setBudgetState({ at: Date.now(), entity: 'key' });
  const out = await handlers.message_sending({ to: 'channel:x', content: OPENCLAW_COPY[0] }, {});
  assert.match(
    out.content,
    /^⚠️ This workspace has used its AI budget for the month\. It resets on 1 \w+ \d{4}\. Ask your admin to raise it\.$/,
  );
  assert.equal(
    await handlers.message_sending({ to: 'channel:x', content: 'All done.' }, {}),
    undefined,
  );
  const off = {};
  mod({
    pluginConfig: { stateDir, budgetNotice: false },
    logger: { info() {} },
    on: (name, fn) => {
      off[name] = fn;
    },
  });
  assert.equal(
    await off.message_sending({ content: OPENCLAW_COPY[0] }, {}),
    undefined,
    'budgetNotice: false',
  );
});
