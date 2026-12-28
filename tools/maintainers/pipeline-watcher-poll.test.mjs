import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  assertStatePathOutsideCwd,
  buildFailureSignature,
  checkHeartbeat,
  emptyState,
  isWatchedRun,
  loadState,
  normalizeErrorLine,
  pollPipelineRuns,
  saveState,
} from './pipeline-watcher-poll.mjs';

function makeJsonResponse(body, status = 200, headers = {}) {
  return {
    status,
    headers: {
      get: (name) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => JSON.stringify(body),
  };
}

test('normalizeErrorLine strips timestamps, SHAs, run IDs, and durations', () => {
  const a =
    '2026-12-08T01:47:18.123Z Error in commit 4de273bc316fad5c59d1a15f79e82166d114b569 run 47668747849 after 12.4s';
  const b = '2026-12-09T14:02:00Z Error in commit 99aabbcc1234567 run 99887766554 after 450ms';
  assert.equal(normalizeErrorLine(a), normalizeErrorLine(b));
  assert.equal(normalizeErrorLine(a), 'error in commit after');

  const sig = buildFailureSignature({
    workflow: 'CI',
    job: 'lint',
    step: 'Run lint',
    firstErrorLine: a,
  });
  assert.equal(sig, 'ci|lint|run lint|error in commit after');
});

test('isWatchedRun includes main, v* tags, and schedule, and excludes pull_request and merge_group', () => {
  assert.equal(isWatchedRun({ status: 'completed', event: 'push', head_branch: 'main' }), true);
  assert.equal(isWatchedRun({ status: 'completed', event: 'push', head_branch: 'v1.2.0' }), true);
  assert.equal(isWatchedRun({ status: 'completed', event: 'schedule', head_branch: 'main' }), true);
  assert.equal(
    isWatchedRun({ status: 'completed', event: 'workflow_dispatch', head_branch: 'main' }),
    true,
  );
  assert.equal(
    isWatchedRun({ status: 'completed', event: 'push', head_branch: 'feature/foo' }),
    false,
  );
  assert.equal(
    isWatchedRun({ status: 'completed', event: 'pull_request', head_branch: 'main' }),
    false,
  );
  assert.equal(
    isWatchedRun({ status: 'completed', event: 'merge_group', head_branch: 'main' }),
    false,
  );
  assert.equal(isWatchedRun({ status: 'in_progress', event: 'push', head_branch: 'main' }), false);
});

test('assertStatePathOutsideCwd rejects paths inside cwd and allows external state paths', () => {
  const work = mkdtempSync(join(tmpdir(), 'axle-pw-cwd-'));
  const ext = mkdtempSync(join(tmpdir(), 'axle-pw-ext-'));
  try {
    assert.throws(() => assertStatePathOutsideCwd(join(work, 'state.json'), work), /outside/);
    const ok = assertStatePathOutsideCwd(join(ext, 'state.json'), work);
    assert.equal(ok.endsWith('state.json'), true);

    const state = { ...emptyState(), last_poll_at: '2026-12-08T00:00:00.000Z' };
    saveState(ok, state);
    assert.equal(loadState(ok).last_poll_at, '2026-12-08T00:00:00.000Z');
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});

test('green runs produce zero AI wakes, advance cursor with 60s overlap, and record F11 heartbeat', async () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  const calls = [];
  const token = `ghs_${'a'.repeat(24)}`;
  const { state, result } = await pollPipelineRuns({
    repo: 'example-org/axle',
    token,
    state: emptyState(),
    now,
    fetchImpl: async (url, init) => {
      assert.equal(init.method, 'GET');
      calls.push(url);
      if (url.includes('/actions/runs?')) {
        return makeJsonResponse({
          workflow_runs: [
            {
              id: 101,
              name: 'ci',
              status: 'completed',
              conclusion: 'success',
              event: 'push',
              head_branch: 'main',
              head_sha: '1111111',
              created_at: '2026-12-08T11:50:00Z',
              updated_at: '2026-12-08T11:55:00Z',
            },
          ],
        });
      }
      throw new Error(`unexpected call: ${url}`);
    },
  });

  assert.equal(result.wakeRequired, false);
  assert.deepEqual(result.wakes, []);
  // 8-day fallback when state has no cursor (F9)
  assert.equal(result.since, '2026-11-30T12:00:00.000Z');
  assert.equal(state.workflow_runs_since, '2026-12-08T11:59:00.000Z');
  assert.equal(state.last_poll_at, '2026-12-08T12:00:00.000Z');
  assert.deepEqual(state.processed_run_ids, [101]);
  assert.equal(calls.length, 1);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('red runs wake once, enforce F10 24h cooldown and hourly cap, and refuse PATs', async () => {
  const pat = `ghp_${'z'.repeat(36)}`;
  await assert.rejects(
    () =>
      pollPipelineRuns({
        repo: 'example-org/axle',
        token: pat,
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
      }),
    /personal access token/,
  );

  const token = `ghs_${'b'.repeat(24)}`;
  const now = new Date('2026-12-08T12:00:00.000Z');
  const runs = [
    {
      id: 201,
      name: 'factory-drift',
      status: 'completed',
      conclusion: 'failure',
      event: 'schedule',
      head_branch: 'main',
      head_sha: 'aaaaaaa',
      created_at: '2026-12-08T06:17:00Z',
      updated_at: '2026-12-08T06:18:00Z',
    },
    {
      id: 202,
      name: 'factory-drift',
      status: 'completed',
      conclusion: 'failure',
      event: 'schedule',
      head_branch: 'main',
      head_sha: 'bbbbbbb',
      created_at: '2026-12-08T07:17:00Z',
      updated_at: '2026-12-08T07:18:00Z',
    },
    {
      id: 203,
      name: 'release',
      status: 'completed',
      conclusion: 'failure',
      event: 'push',
      head_branch: 'v1.0.0',
      head_sha: 'ccccccc',
      created_at: '2026-12-08T08:00:00Z',
      updated_at: '2026-12-08T08:01:00Z',
    },
  ];

  const fetchImpl = async (url) => {
    if (url.includes('/actions/runs?')) return makeJsonResponse({ workflow_runs: runs });
    if (url.includes('/issues?')) return makeJsonResponse([]);
    if (url.includes('/runs/201/jobs') || url.includes('/runs/202/jobs')) {
      return makeJsonResponse({
        jobs: [
          {
            name: 'drift',
            conclusion: 'failure',
            steps: [{ name: 'Report drift', conclusion: 'failure' }],
          },
        ],
      });
    }
    if (url.includes('/runs/203/jobs')) {
      return makeJsonResponse({
        jobs: [
          {
            name: 'release',
            conclusion: 'failure',
            steps: [{ name: 'Check registry', conclusion: 'failure' }],
          },
        ],
      });
    }
    throw new Error(`unexpected url ${url}`);
  };

  const { state, result } = await pollPipelineRuns({
    repo: 'example-org/axle',
    token,
    state: emptyState(),
    now,
    maxWakesPerHour: 1,
    fetchImpl,
  });

  // 201 wakes, 202 suppressed by F10 cooldown (same signature), 203 suppressed by hourly cap (1)
  assert.equal(result.wakeRequired, true);
  assert.equal(result.wakes.length, 1);
  assert.equal(result.wakes[0].runId, 201);
  assert.equal(result.capped, true);
  assert.deepEqual(
    result.suppressed.map((s) => ({ runId: s.runId, reason: s.reason })),
    [
      { runId: 202, reason: 'cooldown' },
      { runId: 203, reason: 'hourly-cap' },
    ],
  );
  assert.equal(state.wake_timestamps.length, 1);
});

test('F2 suppresses an isolated passed-on-rerun flake and wakes on a repeat flake within 7 days', async () => {
  const token = `ghs_${'c'.repeat(24)}`;
  const failRun = {
    id: 301,
    workflow_id: 9,
    name: 'ci',
    status: 'completed',
    conclusion: 'failure',
    event: 'push',
    head_branch: 'main',
    head_sha: 'deadbeef',
    run_attempt: 1,
    created_at: '2026-12-08T10:00:00Z',
    updated_at: '2026-12-08T10:05:00Z',
  };
  const passRun = {
    id: 302,
    workflow_id: 9,
    name: 'ci',
    status: 'completed',
    conclusion: 'success',
    event: 'push',
    head_branch: 'main',
    head_sha: 'deadbeef',
    run_attempt: 2,
    created_at: '2026-12-08T10:06:00Z',
    updated_at: '2026-12-08T10:10:00Z',
  };

  const fetchImpl = async (url) => {
    if (url.includes('/actions/runs?'))
      return makeJsonResponse({ workflow_runs: [failRun, passRun] });
    if (url.includes('/issues?')) return makeJsonResponse([]);
    if (url.includes('/jobs?')) {
      return makeJsonResponse({
        jobs: [
          {
            name: 'unit-tests',
            conclusion: 'failure',
            steps: [{ name: 'Run tests', conclusion: 'failure' }],
          },
        ],
      });
    }
    throw new Error(`unexpected ${url}`);
  };

  const first = await pollPipelineRuns({
    repo: 'example-org/axle',
    token,
    state: emptyState(),
    now: new Date('2026-12-08T10:15:00Z'),
    fetchImpl,
  });
  assert.equal(first.result.wakeRequired, false);
  assert.equal(first.result.suppressed[0].reason, 'isolated-flake');

  // Second flake of the same job 2 days later triggers a repeat-flake wake
  const failRun2 = { ...failRun, id: 401, head_sha: 'cafebabe' };
  const passRun2 = { ...passRun, id: 402, head_sha: 'cafebabe' };
  const second = await pollPipelineRuns({
    repo: 'example-org/axle',
    token,
    state: first.state,
    now: new Date('2026-12-10T10:15:00Z'),
    fetchImpl: async (url) => {
      if (url.includes('/actions/runs?')) {
        return makeJsonResponse({ workflow_runs: [failRun2, passRun2] });
      }
      return fetchImpl(url);
    },
  });
  assert.equal(second.result.wakeRequired, true);
  assert.equal(second.result.wakes[0].classification, 'repeat-flake');
});

test('F11 checkHeartbeat passes within 24h and alerts when missing or stale', () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  assert.equal(checkHeartbeat(emptyState(), { now }).ok, false);
  assert.equal(
    checkHeartbeat({ ...emptyState(), last_poll_at: '2026-12-08T00:30:00.000Z' }, { now }).ok,
    true,
  );
  const stale = checkHeartbeat(
    { ...emptyState(), last_poll_at: '2026-12-07T11:00:00.000Z' },
    { now, maxAgeHours: 24 },
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  assert.match(stale.message, /stale/);
});
