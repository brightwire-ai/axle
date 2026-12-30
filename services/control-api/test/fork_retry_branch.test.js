// Regression: a fix fork is a new card id, so resolveBranch must give it its own
// card/<id>-<slug> branch. Re-dispatch of the same card id reuses the bound branch.
// Naming the parent's branch on the fork is refused with 409. planForkBranch is
// not wired into dispatch; this file only pins the server rule the skill must follow.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forkCardBranch } from '../src/fork-branch-plan.js';
import { cardBranch, Runners } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};

const SLUG = 'acme';
const REPO = 'example-org/example-repo';
const PARENT_CARD = '15';
const FORK_CARD = '16';
const PARENT_BRANCH = 'card/15-fix-login';
const FORK_BRANCH = 'card/16-fix-login';

const CFG = {
  namespace: 'runners',
  allowedRepos: [REPO],
  timeoutSeconds: 1800,
  bootstrapTtlSeconds: 900,
  controlApiUrl: 'http://control-api:8080',
  hubSlug: 'hub',
  llm: { enabled: true },
};

function setup({ pool = new MemPool() } = {}) {
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    config: CFG,
  });
  return { pool, runners };
}

function seedFailedParent(pool) {
  pool.tables.runners.push({
    id: 'runner-parent-15',
    slug: SLUG,
    repo: REPO,
    card_id: PARENT_CARD,
    branch: PARENT_BRANCH,
    status: 'failed',
    created_at: new Date('2026-01-01T00:00:00Z'),
  });
}

function resolve(runners, input) {
  return runners.resolveBranch({
    slug: SLUG,
    repo: REPO,
    ...input,
  });
}

test('fork after a pre-push failure gets its own branch', async () => {
  const { pool, runners } = setup();
  seedFailedParent(pool);
  const branch = await resolve(runners, {
    cardId: FORK_CARD,
    title: 'Fix login',
    branch: null,
  });
  assert.equal(branch, FORK_BRANCH);
});

test('same card re-dispatch reuses its bound branch', async () => {
  const { pool, runners } = setup();
  seedFailedParent(pool);
  const branch = await resolve(runners, {
    cardId: PARENT_CARD,
    title: 'anything',
  });
  assert.equal(branch, PARENT_BRANCH);
});

test('fork that names the parent branch is refused with 409', async () => {
  const { pool, runners } = setup();
  seedFailedParent(pool);
  await assert.rejects(
    () =>
      resolve(runners, {
        cardId: FORK_CARD,
        branch: PARENT_BRANCH,
      }),
    (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, /bound to card 15/);
      return true;
    },
  );
});

test('cardBranch and forkCardBranch stay aligned for a fork card', () => {
  assert.equal(cardBranch(FORK_CARD, 'Fix login'), forkCardBranch(FORK_CARD, 'Fix login'));
  assert.equal(cardBranch(FORK_CARD, 'Fix login'), FORK_BRANCH);
});
