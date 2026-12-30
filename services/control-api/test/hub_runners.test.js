// Hub runners on Axle MCP: hub-admin only, hub tenant only, flags, fail-closed repo policy for principal
// human, review forced, draft forced, audit actor is the human, get/list scoped to human-created runners.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, requireTenantScope } from '../src/auth.js';
import { HUB_PLANKA_CLIENTS } from '../src/hub-planka-contract.js';
import { hubPolicyEntry } from '../src/hub-policy-defaults.js';
import { HubRunners, hubRunnerView } from '../src/hub-runners.js';
import {
  assertRunnersArguments,
  HUB_RUNNERS_CLIENTS,
  HUB_RUNNERS_TOOLS,
  hubRunnersCatalog,
} from '../src/hub-runners-contract.js';
import {
  CARD_BODY_SUFFIX_MAX,
  CARD_URL_RE,
  MAX_BODY,
  MAX_CARD_URL_BYTES,
  parseRepoPolicies,
  policyFor,
  previewBranch,
  RUNNER_BRIEF_MAX_BYTES,
  Runners,
  validateRunnerInput,
  validateRunnerResultInput,
} from '../src/runners.js';
import { HUMAN_ROLES } from '../src/scopes.js';
import { extractSources } from '../src/sources.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'mcp-axle',
};
const REPO = 'example-org/axle';
const OPEN = 'example-org/fleet';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};

const CARD = 'https://boards.example.test/cards/42';
const ARGS = { card: CARD };
const BRIEF = 'Fix the typo in the runbook.\nSource: example-org/axle:docs/runbooks/x.md';

function cardText({
  repo = REPO,
  brief = BRIEF,
  owns = [],
  budget = 2,
  runner = 'coding',
  agent = '',
  branch = '',
  pr = '',
} = {}) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    `repo: ${repo}`,
    'base: main',
    ...(branch ? [`branch: ${branch}`] : []),
    ...(pr ? [`pr: ${pr}`] : []),
    ...(owns.length ? ['owns:', ...owns.map((g) => `- ${g}`)] : []),
    ...(agent ? [`agent: ${agent}`] : []),
    '## VERIFY',
    '- the runbook says the',
    '## BUDGET',
    `budget_usd: ${budget}`,
    `runner: ${runner}`,
  ].join('\n');
}

function setup({
  enabled = true,
  allowWrites = true,
  policies,
  runnersEnabled = true,
  llm = true,
  allowedRepos,
  cards = {},
  failCard = false,
  tenantPolicies = null,
  tenantRepos = null,
  llmKeys = null,
  softwareFactory = undefined,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const repoPolicies = parseRepoPolicies(
    policies ?? {
      [REPO]: { paths: ['docs/**'], ops: ['write', 'replace'], principals: ['hub-agent', 'human'] },
      // An entry that does not name human: other principals keep their old behaviour; humans are refused.
      [OPEN]: { paths: ['**'] },
    },
  );
  const catalog = {
    42: cardText(),
    43: cardText({
      repo: OPEN,
      brief: 'Pin the fleet file.\nSource: example-org/fleet:roster.yaml',
    }),
    44: cardText({
      repo: 'example-org/unlisted',
      brief: 'Touch an unlisted repo.\nSource: example-org/unlisted:README.md',
    }),
    45: cardText({
      repo: 'example-org/other',
      brief: 'Touch another repo.\nSource: example-org/other:README.md',
    }),
    46: cardText({ brief: 'No source line is present here at all.' }),
    47: cardText({
      repo: 'example-org/acme-content',
      brief:
        'Edit the publish workflow.\nSource: example-org/acme-content:.github/workflows/publish.yml',
      owns: ['.github/workflows/publish.yml'],
    }),
    ...cards,
  };
  const planka = {
    calls: [],
    async call(slug, tool, args) {
      this.calls.push({ slug, tool, args });
      if (tool !== 'planka_get_card') throw new Error(`unexpected tool ${tool}`);
      if (failCard) throw new Error('Card not found');
      const description = catalog[args.cardId];
      if (description == null) throw new Error('Card not found');
      return { item: { id: args.cardId, description } };
    },
  };
  const runners = new Runners({
    pool,
    kube: runnersEnabled ? kube : null,
    audit,
    github: new FakeGitHubApp(),
    cards: planka,
    llmKeys,
    jobTemplate: TEMPLATE,
    config: {
      allowedRepos: allowedRepos || [REPO, OPEN, 'example-org/unlisted'],
      repoPolicies,
      hubSlug: 'hub',
      llm: { enabled: llm },
      ...(tenantPolicies ? { tenantPolicies } : {}),
      ...(tenantRepos ? { tenantRepos } : {}),
      ...(softwareFactory !== undefined ? { softwareFactory } : {}),
    },
  });
  const hub = new HubRunners({ slug: 'hub', config: { enabled, allowWrites }, audit, runners });
  return { hub, runners, pool, audit, kube };
}

const create = (hub, args = ARGS, principal = admin) =>
  hub.call(principal, { name: 'runners_create', arguments: args });

test('the contract has three tools and the Planka client list', () => {
  assert.deepEqual(
    HUB_RUNNERS_TOOLS.map((tool) => [tool.name, tool.tier]),
    [
      ['runners_create', 'write'],
      ['runners_get', 'read'],
      ['runners_list', 'read'],
    ],
  );
  assert.deepEqual(hubRunnersCatalog({}), []);
  assert.deepEqual(
    hubRunnersCatalog({ MCP_AXLE_RUNNERS_ENABLED: 'true' }).map((tool) => tool.name),
    ['runners_get', 'runners_list'],
  );
  assert.deepEqual(
    hubRunnersCatalog({
      MCP_AXLE_RUNNERS_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
    }).map((tool) => tool.name),
    ['runners_create', 'runners_get', 'runners_list'],
  );
  assert.deepEqual([...HUB_RUNNERS_CLIENTS], [...HUB_PLANKA_CLIENTS]);
});

test('argument validation', () => {
  assert.deepEqual(assertRunnersArguments('runners_create', ARGS), ARGS);
  assert.deepEqual(assertRunnersArguments('runners_create', { ...ARGS, instruction: true }), {
    ...ARGS,
    instruction: true,
  });
  assert.throws(() => assertRunnersArguments('runners_create', {}), /card is required/);
  assert.throws(
    () =>
      assertRunnersArguments('runners_create', {
        card: 'https://boards.example.test/cards/42',
        task: { kind: 'llm', brief: 'x' },
      }),
    /task is not accepted/,
  );
  assert.throws(
    () =>
      assertRunnersArguments('runners_create', {
        card: 'see https://boards.example.test/cards/42 in the note',
      }),
    /invalid format/,
  );
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...ARGS, slug: 'acme' }),
    /slug is not accepted/,
  );
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...ARGS, review: false }),
    /review is not accepted/,
  );
  const preview = { ...ARGS, pullRequest: false, branch: 'site-preview/brightwire' };
  assert.deepEqual(assertRunnersArguments('runners_create', preview), preview);
  assert.deepEqual(assertRunnersArguments('runners_create', { ...ARGS, pullRequest: true }), {
    ...ARGS,
    pullRequest: true,
  });
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...ARGS, pullRequest: false }),
    /branch is required/,
  );
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...ARGS, pullRequest: 'no' }),
    /pullRequest must be a boolean/,
  );
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...ARGS, branch: 'main' }),
    /branch is not accepted/,
  );
  assert.throws(
    () => assertRunnersArguments('runners_create', { ...preview, pullRequest: true }),
    /branch is not accepted/,
  );
  assert.throws(() => assertRunnersArguments('runners_get', {}), /id is required/);
  assert.throws(() => assertRunnersArguments('runners_get', { id: '1; drop' }), /invalid format/);
  assert.throws(() => assertRunnersArguments('runners_list', { limit: 51 }), /above 50/);
  assert.throws(
    () => assertRunnersArguments('runners_list', { status: 'done' }),
    /status must be one of/,
  );
});

test('parseRepoPolicies accepts human only when named; the default principals do not bind a human', () => {
  const policies = parseRepoPolicies({
    [REPO]: { paths: ['docs/**'], principals: ['human'] },
    [OPEN]: { paths: ['**'] },
  });
  assert.deepEqual(policies[REPO].principals, ['human']);
  assert.deepEqual(policies[OPEN].principals, ['hub', 'hub-agent', 'tenant']);
  assert.ok(policyFor(REPO, policies, 'human'));
  assert.equal(
    policyFor(REPO, policies, 'hub-agent'),
    null,
    'a human-only policy does not bind hub agents',
  );
  assert.equal(policyFor(OPEN, policies, 'human'), null);
  assert.ok(policyFor(OPEN, policies, 'hub-agent'));
  assert.throws(
    () => parseRepoPolicies({ [REPO]: { paths: ['a/**'], principals: ['root'] } }),
    /principals must be among hub, hub-agent, tenant, human/,
  );
});

test('the route admits a hub admin and refuses spoke-bound and other human roles', () => {
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/runners'));
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/runners'),
    (err) => err.status === 403 && /spoke principals cannot use hub runners/.test(err.message),
  );
  assert.throws(
    () =>
      requireHumanRoute(
        { ...admin, role: 'spoke-admin', binding: 'tenant:acme' },
        'POST',
        '/api/hub/runners',
      ),
    (err) => err.status === 403,
  );
  // N3: the generic operator routes and the human role stay without runners scopes.
  assert.equal(
    Object.keys(HUMAN_ROUTES).some(
      (key) => key.includes('/api/runners') || key.includes('/api/hub/runners'),
    ),
    false,
  );
  assert.throws(
    () => requireHumanRoute(admin, 'POST', '/api/runners'),
    (err) => err.status === 403,
  );
  assert.throws(
    () => requireHumanRoute(admin, 'GET', '/api/runners'),
    (err) => err.status === 403,
  );
  for (const scopes of Object.values(HUMAN_ROLES))
    assert.equal(
      scopes.some((scope) => scope.startsWith('runners:')),
      false,
    );
});

test('callers other than a hub-bound hub admin on an MCP client get 403 and nothing is created', async () => {
  const { hub, pool, kube, audit } = setup();
  await assert.rejects(
    create(hub, ARGS, { ...admin, binding: 'tenant:acme' }),
    (err) => err.status === 403 && /spoke principals/.test(err.message),
  );
  await assert.rejects(
    create(hub, ARGS, { ...admin, binding: undefined }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    create(hub, ARGS, { ...admin, client: 'browser' }),
    (err) => err.status === 403 && /Axle MCP client/.test(err.message),
  );
  await assert.rejects(
    create(hub, ARGS, { ...admin, role: 'operator' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    create(hub, ARGS, {
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: ['runners:create'],
    }),
    (err) => err.status === 403,
  );
  await assert.rejects(create(hub, ARGS, { kind: 'hub', slug: null }), (err) => err.status === 403);
  await assert.rejects(
    hub.call(admin, { name: 'runners_create', arguments: ARGS, slug: 'acme' }),
    /unexpected field slug/,
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
  assert.ok(
    audit.events
      .filter((e) => e.event.startsWith('hub.runners'))
      .every((e) => e.event === 'hub.runners.denied' && e.slug === 'hub'),
  );
});

test('flags gate reads and writes on the Control API side', async () => {
  const off = setup({ enabled: false });
  await assert.rejects(
    off.hub.call(admin, { name: 'runners_list', arguments: {} }),
    (err) => err.status === 403 && /disabled/.test(err.message),
  );
  const reads = setup({ allowWrites: false });
  assert.deepEqual(await reads.hub.call(admin, { name: 'runners_list', arguments: {} }), {
    runners: [],
  });
  await assert.rejects(
    create(reads.hub),
    (err) => err.status === 403 && /writes are disabled/.test(err.message),
  );
  assert.equal(reads.pool.tables.runners.length, 0);
  const noRunners = setup({ runnersEnabled: false });
  await assert.rejects(create(noRunners.hub), (err) => err.status === 503);
});

test('fail closed: a repo whose policy does not name human, or that has no policy, is refused before a Job', async () => {
  const { hub, pool, kube } = setup();
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/43' }),
    (err) => err.status === 403 && /principals include human/.test(err.message),
  );
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/44' }),
    (err) => err.status === 403 && /principals include human/.test(err.message),
  );
  const none = setup({ policies: {} });
  await assert.rejects(
    create(none.hub),
    (err) => err.status === 403 && /fail closed/.test(err.message),
  );
  // Named in the policy but not on RUNNER_ALLOWED_REPOS: still refused.
  const notAllowed = setup({
    policies: { 'example-org/other': { paths: ['**'], principals: ['human'] } },
    allowedRepos: [REPO],
  });
  await assert.rejects(
    create(notAllowed.hub, { card: 'https://boards.example.test/cards/45' }),
    (err) => err.status === 403 && /RUNNER_ALLOWED_REPOS/.test(err.message),
  );
  assert.equal(
    pool.tables.runners.length +
      none.pool.tables.runners.length +
      notAllowed.pool.tables.runners.length,
    0,
  );
  assert.equal(kube.jobs.length, 0);
});

test('the brief limit is bytes and the card line still fits the runner body', () => {
  const host = `a${'b'.repeat(120)}`;
  const longest = `https://${host}:65535/cards/${'9'.repeat(32)}`;
  assert.equal(Buffer.byteLength(longest), MAX_CARD_URL_BYTES);
  assert.ok(CARD_URL_RE.test(longest));
  assert.equal(CARD_BODY_SUFFIX_MAX, Buffer.byteLength('\n\nCard: ') + MAX_CARD_URL_BYTES);
  assert.ok(RUNNER_BRIEF_MAX_BYTES + CARD_BODY_SUFFIX_MAX <= MAX_BODY);
  assert.match(HUB_RUNNERS_TOOLS[0].description, new RegExp(String(RUNNER_BRIEF_MAX_BYTES)));
});

test('an oversized BRIEF is refused at dispatch with its byte size and the limit', async () => {
  const source = 'Source: example-org/axle:docs/runbooks/x.md\n';
  const sourceAt = 7451;
  const prefix = `Fix the runbook.\n${'x'.repeat(sourceAt)}`.slice(0, sourceAt);
  const brief = `${prefix}${source}${'y'.repeat(7698 - sourceAt - Buffer.byteLength(source))}`;
  assert.equal(Buffer.byteLength(brief, 'utf8'), 7698);
  assert.equal(brief.indexOf('Source:'), sourceAt);
  const { hub, pool, kube } = setup({ cards: { 90: cardText({ brief }) } });
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/90' }),
    (err) =>
      err.status === 400 && err.message === 'BRIEF is 7698 bytes; the runner body holds 7500',
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
});

test('a BRIEF with its Source line near the end and within the limit is accepted', async () => {
  const source = 'Source: example-org/axle:docs/runbooks/x.md';
  const pad = RUNNER_BRIEF_MAX_BYTES - Buffer.byteLength(`\n${source}`, 'utf8');
  const brief = `${'y'.repeat(pad)}\n${source}`;
  assert.equal(Buffer.byteLength(brief, 'utf8'), RUNNER_BRIEF_MAX_BYTES);
  assert.ok(brief.lastIndexOf(source) > RUNNER_BRIEF_MAX_BYTES - source.length - 2);
  const { hub, pool } = setup({ cards: { 91: cardText({ brief }) } });
  const out = await create(hub, { card: 'https://boards.example.test/cards/91' });
  const row = pool.tables.runners.find((r) => r.id === out.id);
  assert.equal(row.task.brief, brief);
  assert.ok(row.body.startsWith(brief));
  assert.ok(Buffer.byteLength(row.body, 'utf8') <= MAX_BODY);
  const cited = extractSources(row.task.brief, { defaultRepo: REPO });
  assert.equal(
    cited.some((s) => s.ref === 'example-org/axle:docs/runbooks/x.md'),
    true,
  );
  assert.equal(
    extractSources(row.body, { defaultRepo: REPO }).some(
      (s) => s.ref === 'example-org/axle:docs/runbooks/x.md',
    ),
    true,
  );
});

test('a multi-byte BRIEF is measured in UTF-8 bytes', async () => {
  const unit = 'é';
  assert.equal(Buffer.byteLength(unit, 'utf8'), 2);
  assert.equal(unit.length, 1);
  const count = Math.floor(RUNNER_BRIEF_MAX_BYTES / 2) + 1;
  const brief = unit.repeat(count);
  const bytes = Buffer.byteLength(brief, 'utf8');
  assert.ok(brief.length <= RUNNER_BRIEF_MAX_BYTES);
  assert.ok(bytes > RUNNER_BRIEF_MAX_BYTES);
  const { hub, pool, kube } = setup({ cards: { 92: cardText({ brief }) } });
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/92' }),
    (err) =>
      err.status === 400 &&
      err.message === `BRIEF is ${bytes} bytes; the runner body holds ${RUNNER_BRIEF_MAX_BYTES}` &&
      !err.message.includes(`${brief.length} bytes`),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
});

test('an inline brief is 400 and creates no row; an unsourced card is 400', async () => {
  const { hub, pool, kube } = setup();
  await assert.rejects(
    create(hub, { card: CARD, task: { kind: 'llm', brief: BRIEF } }),
    (err) => err.status === 400 && /task is not accepted/.test(err.message),
  );
  await assert.rejects(
    create(hub, {}),
    (err) => err.status === 400 && /card is required/.test(err.message),
  );
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/46' }),
    (err) => err.status === 400 && /cite a source/.test(err.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
  assert.equal(
    hub.runners.cards.calls.some((c) => c.tool === 'planka_create_card'),
    false,
  );
});

test('happy path: the runner is created as the human, as a draft with review on, on tenant hub', async () => {
  const { hub, pool, kube, audit } = setup();
  const out = await create(hub);
  assert.equal(out.status, 'queued');
  assert.equal(out.requester, 'human:casey@example.test via mcp-axle');
  assert.equal(out.review, true);
  assert.equal(out.task.kind, 'llm');
  assert.equal(out.task.draft, true);
  assert.equal(out.reason, 'dispatched from card 42');
  const row = pool.tables.runners[0];
  assert.equal(row.task.brief, BRIEF);
  assert.equal(row.slug, 'hub');
  assert.equal(row.requester, 'human:casey@example.test via mcp-axle');
  assert.equal(row.review, true);
  assert.equal(row.task.draft, true);
  assert.equal(kube.jobs.length, 1);
  const created = audit.events.find((e) => e.event === 'runner.created');
  assert.equal(created.actor, 'human:casey@example.test via mcp-axle');
  assert.equal(created.data.reason, 'dispatched from card 42');
  const call = audit.events.find((e) => e.event === 'hub.runners.call');
  assert.equal(call.actor, 'human:casey@example.test via mcp-axle');
  assert.equal(call.data.email, 'casey@example.test');
  assert.equal(call.data.oidcSubject, 'sub-casey');
  assert.equal(call.data.runner, out.id);
  assert.equal(call.data.card, CARD);
});

test('a card dispatch needs the llm flag and is bounded by the human policy paths', async () => {
  const off = setup({ llm: false });
  await assert.rejects(
    create(off.hub),
    (err) => err.status === 400 && /RUNNER_LLM_ENABLED/.test(err.message),
  );
  assert.equal(off.pool.tables.runners.length, 0);
  const on = setup({ llm: true });
  const out = await create(on.hub);
  assert.equal(out.task.kind, 'llm');
  assert.deepEqual(on.pool.tables.runners[0].task.paths, ['docs/**']);
  assert.equal(on.pool.tables.runners[0].task.draft, true);
});

test('runners_get and runners_list see only runners a human created on tenant hub', async () => {
  const { hub, runners, pool } = setup();
  const mine = await create(hub);
  const input = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: agent note',
      body: 'Source: example-org/axle:docs/runbooks/x.md',
      reason: 'agent brief',
      task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/runbooks/x.md', content: 'x\n' }] },
    },
    {
      allowedRepos: [REPO, OPEN],
      repoPolicies: runners.cfg.repoPolicies,
      principalKind: 'hub-agent',
    },
  );
  // A hub-agent runner on the same tenant, and a tenant runner: neither is visible on this edge.
  const agentRunner = await runners.create(
    input,
    { kind: 'hub-agent', persona: 'deployment', scopes: ['runners:create'] },
    { slug: 'hub' },
  );
  const spoke = await runners.create(
    { ...input, review: true },
    { kind: 'tenant', slug: 'acme' },
    { slug: 'acme' },
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const fakeToken = 'ghp_' + 'A'.repeat(36);
  pool.tables.runners.find((r) => r.id === mine.id).result = {
    error: `push failed token=${fakeToken}`,
    log: 'secret log',
  };
  const got = await hub.call(admin, { name: 'runners_get', arguments: { id: mine.id } });
  assert.equal(got.id, mine.id);
  assert.equal(got.error.includes(fakeToken), false);
  assert.equal('log' in got, false);
  assert.equal(JSON.stringify(got).includes('secret log'), false);
  await assert.rejects(
    hub.call(admin, { name: 'runners_get', arguments: { id: agentRunner.id } }),
    (err) => err.status === 404,
  );
  await assert.rejects(
    hub.call(admin, { name: 'runners_get', arguments: { id: spoke.id } }),
    (err) => err.status === 404,
  );
  await assert.rejects(
    hub.call(admin, {
      name: 'runners_get',
      arguments: { id: '00000000-0000-4000-8000-000000000000' },
    }),
    (err) => err.status === 404,
  );
  const listed = await hub.call(admin, { name: 'runners_list', arguments: { limit: 50 } });
  assert.deepEqual(
    listed.runners.map((r) => r.id),
    [mine.id],
  );
  assert.deepEqual(
    (await hub.call(admin, { name: 'runners_list', arguments: { status: 'succeeded' } })).runners,
    [],
  );
});

test('hubRunnerView drops the log, the LLM key alias and fetch URLs', () => {
  const view = hubRunnerView({
    id: 'x',
    status: 'failed',
    requester: 'human:a@b.c via codex',
    task: {
      kind: 'edit',
      ops: [
        {
          op: 'fetch',
          path: 'site/media/a.png',
          url: 'https://example.test/a.png?sig=secret',
          blob: 'abc',
        },
      ],
    },
    result: { error: 'e', log: 'L' },
    llmKeyAlias: 'k',
    body: 'b',
  });
  const text = JSON.stringify(view);
  for (const leak of ['sig=secret', '"L"', 'llmKeyAlias', '"k"'])
    assert.equal(text.includes(leak), false, leak);
  assert.deepEqual(view.task, {
    kind: 'ops',
    draft: false,
    ops: [{ op: 'fetch', path: 'site/media/a.png' }],
  });
});

test('hubRunnerView returns usage counts and unknown cost, or null', () => {
  const view = hubRunnerView({
    id: 'x',
    status: 'succeeded',
    result: {
      usage: {
        requests: 4,
        failed: 1,
        promptTokens: 20,
        completionTokens: 8,
        totalTokens: 28,
        cost: 'not-copied',
        note: 'drop me',
      },
    },
  });
  assert.deepEqual(view.usage, {
    requests: 4,
    failed: 1,
    promptTokens: 20,
    completionTokens: 8,
    totalTokens: 28,
    cost: 'unknown',
  });
  assert.equal(hubRunnerView({ id: 'y', status: 'queued', result: null }).usage, null);
});

const CONTENT = 'example-org/acme-content';

test('a hub-admin card may name a workflow path when the policy names human', async () => {
  const { hub, runners, pool } = setup({
    allowedRepos: [CONTENT],
    policies: { [CONTENT]: hubPolicyEntry() },
  });
  const out = await create(hub, { card: 'https://boards.example.test/cards/47' });
  assert.equal(out.review, true);
  assert.equal(out.task.draft, true);
  assert.deepEqual(pool.tables.runners[0].owns, ['.github/workflows/publish.yml']);
  assert.equal(runners.cfg.repoPolicies[CONTENT].principals.includes('human'), true);
});

test('pullRequest false passes through to the preview check: site-preview/<slug> on the content repo, and main or a tag creates nothing', async () => {
  const slug = 'acme';
  const extra = 'example-org/acme-extra';
  const branch = previewBranch(slug);
  const tenantPolicies = {
    [slug]: [
      { repo: CONTENT, paths: ['site/**'], ops: ['write', 'replace'] },
      { repo: extra, paths: ['site/**'], ops: ['write'] },
    ],
  };
  const tenantRepos = { [slug]: CONTENT };
  const brief =
    'Tweak the hero copy on the dev site.\nSource: example-org/acme-content:site/pages/index.md';
  const cards = {
    48: cardText({ repo: CONTENT, brief }),
    49: cardText({
      repo: extra,
      brief:
        'Tweak a repo that is not the content repository.\nSource: example-org/acme-extra:site/pages/index.md',
    }),
    51: cardText({ repo: CONTENT, brief, runner: 'subagent', agent: 'owner' }),
  };
  const llmKeys = {
    enabled: true,
    async mint() {
      return {
        alias: 'k1',
        key: 'sk-test-not-in-view',
        budgetUsd: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
      };
    },
    async spend() {
      return 0;
    },
    async revoke() {
      return { revoked: true };
    },
  };
  const { hub, runners, pool, kube, audit } = setup({
    cards,
    tenantPolicies,
    tenantRepos,
    llmKeys,
    // The human policy names workflow files. A preview push must not take that permission.
    policies: {
      [REPO]: { paths: ['docs/**'], ops: ['write', 'replace'], principals: ['hub-agent', 'human'] },
      [CONTENT]: hubPolicyEntry(),
    },
    allowedRepos: [REPO, CONTENT, extra],
  });
  const preview = { card: 'https://boards.example.test/cards/48', pullRequest: false, branch };

  const drafted = await create(hub, { card: preview.card });
  assert.equal(drafted.pullRequest, true);
  assert.equal(drafted.task.draft, true);
  assert.equal(drafted.review, true);
  assert.equal(pool.tables.runners[0].slug, 'hub');

  const noHuman = setup({
    cards,
    tenantPolicies,
    tenantRepos,
    policies: { [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['human'] } },
    allowedRepos: [REPO],
  });
  await assert.rejects(
    create(noHuman.hub, { card: preview.card }),
    (err) => err.status === 403 && /human/.test(err.message),
  );
  const withoutPolicy = await create(noHuman.hub, preview);
  assert.equal(withoutPolicy.pullRequest, false);
  assert.equal(noHuman.pool.tables.runners.at(-1).slug, slug);
  assert.equal(noHuman.kube.jobs.length, 1);

  const refuse = (args, status, re) =>
    assert.rejects(create(hub, args), (err) => err.status === status && re.test(err.message));
  await refuse({ ...preview, branch: 'main' }, 400, /site-preview\/hub/);
  await refuse({ ...preview, branch: 'refs/tags/site-v1' }, 400, /site-preview\/hub/);
  await refuse({ ...preview, branch: 'runner/abcd1234' }, 400, /site-preview\/hub/);
  await refuse(
    { card: 'https://boards.example.test/cards/49', pullRequest: false, branch },
    400,
    /content repository/,
  );
  await refuse(
    { card: 'https://boards.example.test/cards/42', pullRequest: false, branch },
    403,
    /allowlist/,
  );
  await refuse(
    { card: 'https://boards.example.test/cards/51', pullRequest: false, branch },
    400,
    /preview push/,
  );
  assert.equal(kube.jobs.length, 1, 'a refused preview creates no job');
  assert.equal(pool.tables.runners.length, 1);

  const out = await create(hub, preview);
  assert.equal(out.pullRequest, false);
  assert.equal(out.review, false);
  assert.equal(out.task.draft, false);
  assert.equal(out.push, null);
  assert.equal(out.branch, branch);
  assert.equal(out.repo, CONTENT);
  const row = pool.tables.runners.at(-1);
  assert.equal(row.slug, slug);
  assert.equal(row.pull_request, false);
  assert.deepEqual(row.task.paths, ['site/**']);
  assert.equal(
    audit.events.find((e) => e.event === 'runner.created' && e.subject === out.id).data.pullRequest,
    false,
  );
  const call = audit.events.find((e) => e.event === 'hub.runners.call' && e.data.runner === out.id);
  assert.equal(call.data.pullRequest, false);
  assert.equal(call.data.branch, branch);

  const principal = { kind: 'runner', runnerId: out.id, slug };
  const claimed = await runners.claim(out.id, principal);
  assert.equal(claimed.pullRequest, false);
  assert.deepEqual(runners.github.scopedTokenBodies.at(-1).permissions, {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });
  const sha = 'abc1234def5678';
  await runners.complete(
    out.id,
    validateRunnerResultInput({ status: 'succeeded', push: { sha, ref: branch } }),
    principal,
  );
  const got = await hub.call(admin, { name: 'runners_get', arguments: { id: out.id } });
  assert.equal(got.pullRequest, false);
  assert.equal(got.pr, null);
  assert.deepEqual(got.push, { sha, ref: branch });
  assert.equal(JSON.stringify(got).includes('sk-test'), false);
  const listed = await hub.call(admin, {
    name: 'runners_list',
    arguments: { status: 'succeeded' },
  });
  assert.deepEqual(
    listed.runners.map((r) => r.id),
    [out.id],
  );
});

test('hub-agent on POST /api/tenants/:slug/runners is 403 and the runner is not created', async () => {
  const persona = {
    kind: 'hub-agent',
    persona: 'deployment',
    role: 'deployment',
    scopes: ['runners:create'],
  };
  assert.throws(
    () => requireTenantScope(persona, 'acme'),
    (e) => e.status === 403 && /not scoped to this tenant/.test(e.message),
  );
  const minted = mintHubAgentToken('deployment');
  let created = 0;
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) =>
      hash === minted.hash
        ? {
            id: 'a',
            slug: 'hub',
            kind: 'hub-agent',
            persona: 'deployment',
            role: 'deployment',
            scopes: ['runners:create'],
          }
        : null,
  });
  const runners = {
    enabled: true,
    cfg: {},
    create: async () => {
      created += 1;
      return { id: 'nope' };
    },
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: { mustExist: async (slug) => ({ slug }) },
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        runners,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/tenants/acme/runners`, {
      method: 'POST',
      headers: { authorization: `Bearer ${minted.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: CONTENT,
        title: 'wiki: note',
        reason: 'note',
        task: { kind: 'edit', ops: [] },
      }),
    });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /not scoped to this tenant/);
    assert.equal(created, 0);
  } finally {
    server.close();
  }
});

test('runners_create with SCOPE pr or branch updates that head, and a card without them still opens card/* as a draft', async () => {
  const head = 'agent/tenant-a-gke-retire-spoke';
  const { hub, runners, pool, kube } = setup({
    cards: {
      70: cardText({ branch: head, pr: `${REPO}#1272` }),
      71: cardText({ branch: 'main' }),
    },
  });
  runners.github.defaultBranches = { [REPO]: 'main' };
  runners.github.branches = { [REPO]: { [head]: { protected: false, sha: 'c'.repeat(40) } } };
  runners.github.pulls = {
    [`${REPO}#1272`]: {
      headRef: head,
      headRepo: REPO,
      state: 'open',
      baseRef: 'main',
      url: `https://github.com/${REPO}/pull/1272`,
    },
  };
  const pinned = await create(hub, { card: 'https://boards.example.test/cards/70' });
  assert.equal(pinned.branch, head);
  assert.equal(pinned.pullRequest, true);
  assert.equal(pinned.review, true);
  assert.equal(pinned.task.draft, true);
  const row = pool.tables.runners.find((r) => r.id === pinned.id);
  assert.deepEqual(row.task.existingHead, {
    branch: head,
    number: 1272,
    url: `https://github.com/${REPO}/pull/1272`,
  });
  assert.equal(row.task.draft, true);
  let drafted = 0;
  runners.github.convertPullRequestToDraft = async () => {
    drafted += 1;
    return { draft: true, already: false };
  };
  await runners.complete(
    pinned.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${REPO}/pull/1272`,
        number: 1272,
        branch: head,
        sha: 'abc1234',
      },
    }),
    { kind: 'runner', runnerId: pinned.id, slug: 'hub' },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drafted, 0, 'an existing pull request keeps its draft state');

  const plain = await create(hub);
  assert.match(plain.branch, /^card\//);
  assert.equal(pool.tables.runners.find((r) => r.id === plain.id).task.existingHead, undefined);
  await runners.complete(
    plain.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${REPO}/pull/9`,
        number: 9,
        branch: plain.branch,
        sha: 'abc1234',
      },
    }),
    { kind: 'runner', runnerId: plain.id, slug: 'hub' },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(drafted, 1, 'a new card branch is still forced to draft');

  const before = kube.jobs.length;
  await assert.rejects(
    create(hub, { card: 'https://boards.example.test/cards/71' }),
    (err) => err.status === 400 && /differ from base/.test(err.message),
  );
  assert.equal(kube.jobs.length, before);
});

// Unit 8 (gated on softwareFactory.enabled && softwareFactory.playbooks).
function hubClassCard(brief, repo = REPO) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    `repo: ${repo}`,
    'base: main',
    '## VERIFY',
    '- the runbook says the',
    '## BUDGET',
    'budget_usd: 2',
    'runner: coding',
  ].join('\n');
}

const HUB_NOTE = 'Fix the typo in the runbook.';
const HUB_SOURCE = 'Source: example-org/axle:docs/runbooks/x.md';
const HUB_PLAYBOOKS_ON = { enabled: true, playbooks: true };

test('hub runners_create allows a card with no Class line when SF_PLAYBOOKS is off', async () => {
  const { hub, pool, kube } = setup({
    cards: { 89: hubClassCard(`${HUB_NOTE}\n${HUB_SOURCE}`) },
  });
  const created = await create(hub, { card: 'https://boards.example.test/cards/89' });
  assert.equal(created.pullRequest, true);
  assert.equal(created.status, 'queued');
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});

test('hub runners_create with pullRequest true and no Class line creates no job when SF_PLAYBOOKS is on', async () => {
  const { hub, pool, kube } = setup({
    softwareFactory: HUB_PLAYBOOKS_ON,
    cards: {
      90: hubClassCard(`${HUB_NOTE}\n${HUB_SOURCE}`),
      91: hubClassCard(`${HUB_NOTE}\nPlaybook: feature\n${HUB_SOURCE}`),
    },
  });
  for (const id of ['90', '91']) {
    await assert.rejects(
      create(hub, { card: `https://boards.example.test/cards/${id}` }),
      (err) => err.status === 400 && /Class line/.test(err.message),
    );
  }
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
});

test('hub runners_create with a Class line and no valid Playbook creates no job when SF_PLAYBOOKS is on', async () => {
  const { hub, pool, kube } = setup({
    softwareFactory: HUB_PLAYBOOKS_ON,
    cards: {
      92: hubClassCard(`${HUB_NOTE}\nClass: core\n${HUB_SOURCE}`),
      93: hubClassCard(`${HUB_NOTE}\nClass: core\nPlaybook: refactoring\n${HUB_SOURCE}`),
    },
  });
  for (const id of ['92', '93']) {
    await assert.rejects(
      create(hub, { card: `https://boards.example.test/cards/${id}` }),
      (err) => err.status === 400 && /Playbook/.test(err.message),
    );
  }
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
});

test('hub runners_create accepts a bug-fix card with a failing command when SF_PLAYBOOKS is on', async () => {
  const { hub, pool, kube } = setup({
    softwareFactory: HUB_PLAYBOOKS_ON,
    cards: {
      94: hubClassCard(
        [
          HUB_NOTE,
          'Class: core',
          'Playbook: bug-fix',
          '## ACCEPTANCE',
          '- node --test services/control-api/test/hub_runners.test.js',
          HUB_SOURCE,
        ].join('\n'),
      ),
    },
  });
  const created = await create(hub, { card: 'https://boards.example.test/cards/94' });
  assert.equal(created.pullRequest, true);
  assert.equal(created.status, 'queued');
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});

test('hub runners_create preview push with pullRequest false still creates a job with no Class line when SF_PLAYBOOKS is on', async () => {
  const slug = 'acme';
  const branch = previewBranch(slug);
  const { hub, pool, kube } = setup({
    softwareFactory: HUB_PLAYBOOKS_ON,
    cards: {
      95: hubClassCard(
        'Tweak the hero copy on the dev site.\nSource: example-org/acme-content:site/pages/index.md',
        CONTENT,
      ),
    },
    tenantPolicies: { [slug]: [{ repo: CONTENT, paths: ['site/**'], ops: ['write'] }] },
    tenantRepos: { [slug]: CONTENT },
    policies: {
      [REPO]: { paths: ['docs/**'], ops: ['write', 'replace'], principals: ['hub-agent', 'human'] },
      [CONTENT]: hubPolicyEntry(),
    },
    allowedRepos: [REPO, CONTENT],
  });
  const created = await create(hub, {
    card: 'https://boards.example.test/cards/95',
    pullRequest: false,
    branch,
  });
  assert.equal(created.pullRequest, false);
  assert.equal(created.branch, branch);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});
