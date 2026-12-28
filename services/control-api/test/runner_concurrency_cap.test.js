// Cap on queued and running coding runs (plan unit S012).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Runners } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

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
const REPO = 'example-org/fleet';
const CARD = 'https://boards.example.test/cards/15';
const AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create'],
};

function description({
  runner = 'coding',
  agent = 'engineering',
  repo = REPO,
  brief = 'Write the release note for the card.\nSource: example-org/fleet:docs/status/note.md',
  verify = 'the note names the card',
  owns = 'docs/**',
  budget = 8,
} = {}) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    repo ? `repo: ${repo}` : '',
    'base: main',
    'owns:',
    `- ${owns}`,
    agent ? `agent: ${agent}` : '',
    '## VERIFY',
    `- ${verify}`,
    '## BUDGET',
    `budget_usd: ${budget}`,
    'timeout_seconds: 900',
    'tier: budget',
    `runner: ${runner}`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function setup({
  text = description(),
  item = {},
  fail = false,
  directives = null,
  llmKeys = null,
  config = {},
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const calls = [];
  const cards = {
    calls,
    async call(slug, tool, args, options) {
      calls.push({ slug, tool, args, options });
      if (tool === 'planka_create_card') throw new Error('auto-create is refused');
      if (tool === 'planka_create_comment') return { item: { id: 'c1' } };
      if (fail || tool !== 'planka_get_card') throw new Error('Card not found');
      if (!text) throw new Error('Card not found');
      return { item: { id: args.cardId, ...item, description: text } };
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards,
    directives,
    jobTemplate: TEMPLATE,
    llmKeys,
    config: {
      allowedRepos: [REPO],
      hubSlug: 'hub',
      timeoutSeconds: 1800,
      llm: { enabled: true },
      ...config,
    },
  });
  return { pool, audit, kube, cards, runners };
}

function seed(pool, rows) {
  for (const row of rows) {
    pool.tables.runners.push({
      id: row.id,
      slug: row.slug || 'hub',
      status: row.status,
      task: row.task,
      created_at: new Date('2026-12-01T00:00:00Z'),
      _seq: pool.tables.runners.length,
    });
  }
}

test('cap unset: two running coding runs still dispatch and create one Job', async () => {
  const { runners, pool, kube } = setup();
  seed(pool, [
    { id: 'a', status: 'running', task: { kind: 'llm' } },
    { id: 'b', status: 'running', task: { kind: 'llm' } },
  ]);
  const created = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(created.task.kind, 'llm');
  assert.equal(pool.tables.runners.length, 3);
  assert.equal(kube.jobs.length, 1);
});

test('cap 2 with two running coding runs is 429, with no row, no Job, and one audit event', async () => {
  const { runners, pool, kube, audit } = setup({ config: { maxActiveCoding: 2 } });
  seed(pool, [
    { id: 'a', status: 'running', task: { kind: 'llm' } },
    { id: 'b', status: 'running', task: { kind: 'llm' } },
  ]);
  await assert.rejects(
    () => runners.dispatchCard({ card: CARD }, AGENT),
    (e) => e.status === 429 && /runners\.maxActiveCoding 2/.test(e.message),
  );
  assert.equal(pool.tables.runners.length, 2);
  assert.equal(kube.jobs.length, 0);
  const refused = audit.events.filter((e) => e.event === 'runner.cap-refused');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].data.running, 2);
  assert.equal(refused[0].data.cap, 2);
  assert.equal((await runners.metrics()).capRefused, 1);
});

test('cap 2 counts only queued or running coding runs', async () => {
  const { runners, pool, kube } = setup({ config: { maxActiveCoding: 2 } });
  seed(pool, [
    { id: 'a', status: 'running', task: { kind: 'llm' } },
    { id: 'b', status: 'running', task: { kind: 'edit' } },
    { id: 'c', status: 'succeeded', task: { kind: 'llm' } },
  ]);
  const created = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(created.task.kind, 'llm');
  assert.equal(pool.tables.runners.length, 4);
  assert.equal(kube.jobs.length, 1);
});
