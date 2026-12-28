import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';

const REPO = 'brightwire-ai/axle';
const SHA = 'a'.repeat(40);

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function clientFor({ checkPages = [[]], workflowRuns = [], runsStatus = 200 }) {
  const now = 1_700_000_000_000;
  const fetchImpl = async (url) => {
    const requestUrl = new URL(String(url));
    if (requestUrl.pathname.endsWith('/check-runs')) {
      const page = Number(requestUrl.searchParams.get('page') || 1);
      return jsonResponse({ check_runs: checkPages[page - 1] || [] });
    }
    if (requestUrl.pathname.endsWith('/actions/runs')) {
      assert.equal(requestUrl.searchParams.get('head_sha'), SHA);
      assert.equal(requestUrl.searchParams.get('per_page'), '100');
      return jsonResponse({ workflow_runs: workflowRuns }, runsStatus);
    }
    if (requestUrl.pathname.endsWith('/status')) return jsonResponse({ statuses: [] });
    return jsonResponse({});
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  return client;
}

function workflowRun({
  id,
  workflowId = 10,
  suiteId,
  status = 'completed',
  createdAt,
  event = 'pull_request',
  headBranch = 'card/fix',
}) {
  return {
    id,
    workflow_id: workflowId,
    check_suite_id: suiteId,
    status,
    created_at: createdAt,
    event,
    head_branch: headBranch,
  };
}

function checkRun(name, suiteId, conclusion = 'success') {
  return {
    name,
    status: 'completed',
    conclusion,
    check_suite: { id: suiteId },
  };
}

test('drops cancelled and skipped checks from an older run of the same workflow', async () => {
  const oldSuite = 101;
  const newSuite = 102;
  const checks = await clientFor({
    checkPages: [
      [
        checkRun('lint', oldSuite, 'cancelled'),
        checkRun('unit', oldSuite, 'skipped'),
        checkRun('integration', oldSuite, 'skipped'),
        checkRun('lint', newSuite),
        checkRun('unit', newSuite),
        checkRun('integration', newSuite),
      ],
    ],
    workflowRuns: [
      workflowRun({
        id: 1,
        suiteId: oldSuite,
        status: 'cancelled',
        createdAt: '2026-12-06T00:00:00Z',
      }),
      workflowRun({
        id: 2,
        suiteId: newSuite,
        createdAt: '2026-12-06T00:00:30Z',
      }),
    ],
  }).commitChecks(REPO, SHA);

  assert.equal(checks.total, 3);
  assert.equal(checks.failed, 0);
  assert.equal(checks.superseded, 3);
  assert.deepEqual(
    checks.outcomes,
    ['lint', 'unit', 'integration'].map((name) => ({ name, kind: 'check', state: 'success' })),
  );
});

test('keeps all checks when the newest workflow run is in progress', async () => {
  const checks = await clientFor({
    checkPages: [[checkRun('lint', 201, 'cancelled'), checkRun('lint', 202)]],
    workflowRuns: [
      workflowRun({ id: 1, suiteId: 201, createdAt: '2026-12-06T00:00:00Z' }),
      workflowRun({
        id: 2,
        suiteId: 202,
        status: 'in_progress',
        createdAt: '2026-12-06T00:01:00Z',
      }),
    ],
  }).commitChecks(REPO, SHA);

  assert.equal(checks.total, 2);
  assert.equal(checks.failed, 1);
  assert.equal(checks.superseded, 0);
});

test('keeps all checks when workflow runs cannot be read', async () => {
  const checks = await clientFor({
    checkPages: [[checkRun('lint', 301, 'cancelled'), checkRun('lint', 302)]],
    workflowRuns: [],
    runsStatus: 403,
  }).commitChecks(REPO, SHA);

  assert.equal(checks.total, 2);
  assert.equal(checks.failed, 1);
  assert.equal(checks.superseded, 0);
});

test('does not supersede same-named jobs from different workflows', async () => {
  const checks = await clientFor({
    checkPages: [[checkRun('publish', 401), checkRun('publish', 402)]],
    workflowRuns: [
      workflowRun({
        id: 1,
        workflowId: 40,
        suiteId: 401,
        createdAt: '2026-12-06T00:00:00Z',
      }),
      workflowRun({
        id: 2,
        workflowId: 41,
        suiteId: 402,
        createdAt: '2026-12-06T00:01:00Z',
      }),
    ],
  }).commitChecks(REPO, SHA);

  assert.equal(checks.total, 2);
  assert.equal(checks.superseded, 0);
  assert.deepEqual(checks.names, ['publish', 'publish']);
});

test('reads all check-run pages', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => checkRun(`job-${index}`, 501));
  const secondPage = Array.from({ length: 50 }, (_, index) => checkRun(`job-${index + 100}`, 501));
  const checks = await clientFor({
    checkPages: [firstPage, secondPage],
    workflowRuns: [workflowRun({ id: 1, suiteId: 501, createdAt: '2026-12-06T00:00:00Z' })],
  }).commitChecks(REPO, SHA);

  assert.equal(checks.total, 150);
  assert.equal(checks.superseded, 0);
});
