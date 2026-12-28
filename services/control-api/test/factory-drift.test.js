import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  BASELINE_REQUIRED_CHECKS,
  DRIFT_SECRET,
  egressDrift,
  internetCidrs,
  requiredCheckDrift,
  runFactoryDrift,
} from '../src/factory-drift.js';

const ADDED = { context: 'dependency review', appId: 15368 };

function baseline() {
  return BASELINE_REQUIRED_CHECKS.map((check) => ({ ...check }));
}

test('a dropped required context is reported and an added context is not', () => {
  const dropped = baseline().filter((check) => check.context !== 'ci required');
  const loss = requiredCheckDrift(dropped);
  assert.deepEqual(loss, [{ kind: 'context-removed', context: 'ci required' }]);
  const added = requiredCheckDrift([...baseline(), ADDED]);
  assert.deepEqual(added, []);
});

test('repinning a baseline check to another app is reported', () => {
  const moved = baseline().map((check) =>
    check.context === 'ci required' ? { ...check, appId: 99999 } : check,
  );
  assert.deepEqual(requiredCheckDrift(moved), [
    {
      kind: 'app-pin',
      context: 'ci required',
      appId: 99999,
      expected: 15368,
    },
  ]);
  const unseen = baseline().map((check) =>
    check.context === 'ci required' ? { context: check.context, appId: null } : check,
  );
  assert.deepEqual(requiredCheckDrift(unseen), []);
});

test('a deployment value that reopens 0.0.0.0/0 is reported and a named allowlist is not', () => {
  const wide = `
runners:
  network:
    internetCidrs:
      - 0.0.0.0/0
    sourceHost: github.com
`;
  assert.deepEqual(egressDrift(internetCidrs(wide)), [
    { kind: 'egress', detail: 'runner internetCidrs reopens 0.0.0.0/0' },
  ]);
  const named = `
runners:
  network:
    internetCidrs: []
    sourceHost: github.com
`;
  assert.deepEqual(internetCidrs(named), []);
  assert.deepEqual(egressDrift(internetCidrs(named)), []);
});

test('the job fails loudly when the installation token is absent and refuses a PAT', async () => {
  const missingErrors = [];
  const code = await runFactoryDrift({
    env: {},
    log: () => {},
    error: (line) => missingErrors.push(line),
    fetchImpl: async () => {
      throw new Error('fetch should not run');
    },
    readFile: () => {
      throw new Error('missing');
    },
  });
  assert.equal(code, 1);
  assert.match(missingErrors.join('\n'), new RegExp(DRIFT_SECRET));
  assert.match(missingErrors.join('\n'), /unset/);

  const pat = `ghp_${'a'.repeat(36)}`;
  const errors = [];
  const refused = await runFactoryDrift({
    env: { [DRIFT_SECRET]: pat, FACTORY_DRIFT_REPO: 'example-org/axle' },
    log: () => {},
    error: (line) => errors.push(line),
    fetchImpl: async () => {
      throw new Error('fetch should not run');
    },
    readFile: () => '',
  });
  assert.equal(refused, 1);
  assert.match(errors.join('\n'), /personal access token/);
  assert.equal(errors.join('\n').includes(pat), false);
});

test('the job authenticates with the installation token and has no PAT', async () => {
  const token = `ghs_${'b'.repeat(20)}`;
  const calls = [];
  const logs = [];
  const errors = [];
  const protection = {
    required_status_checks: {
      checks: baseline().map((check) => ({ context: check.context, app_id: check.appId ?? null })),
    },
  };
  const code = await runFactoryDrift({
    env: {
      [DRIFT_SECRET]: token,
      FACTORY_DRIFT_REPO: 'example-org/axle',
      FACTORY_DRIFT_VALUES: 'hub/values.yaml',
    },
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    readFile: () => 'runners:\n  network:\n    sourceHost: github.com\n',
    fetchImpl: async (url, init) => {
      calls.push({ url, authorization: init.headers.authorization });
      if (url.endsWith('/protection')) {
        return { status: 200, text: async () => JSON.stringify(protection) };
      }
      return { status: 200, text: async () => '[]' };
    },
  });
  assert.equal(code, 0);
  assert.equal(calls[0].authorization, `Bearer ${token}`);
  assert.match(calls[0].url, /\/repos\/example-org\/axle\/branches\/main\/protection$/);
  assert.match(calls[1].url, /\/rulesets$/);
  const dumped = JSON.stringify({ logs, errors, calls: calls.map((c) => c.url) });
  assert.equal(dumped.includes(token), false);
  assert.equal(dumped.includes('ghp_'), false);
  assert.equal(dumped.includes('github_pat_'), false);
});

test('the workflow is not a pull-request check and names the fleet secret', () => {
  const yaml = readFileSync(
    new URL('../../../.github/workflows/factory-drift.yml', import.meta.url),
    'utf8',
  );
  assert.match(yaml, /AXLE_ADMINISTRATION_READ/);
  assert.doesNotMatch(yaml, /pull_request:/);
  assert.doesNotMatch(yaml, /github_pat_|ghp_/);
  assert.doesNotMatch(yaml, /GITHUB_TOKEN:/);
  assert.doesNotMatch(yaml, /secrets\.GITHUB_TOKEN/);
  assert.match(yaml, /workflow_dispatch:/);
  assert.match(yaml, /^ {2}schedule:/m);
  // App-token minting requests only administration:read and pins the action to a full SHA
  assert.match(yaml, /actions\/create-github-app-token@[0-9a-f]{40}/);
  assert.match(yaml, /permission-administration:\s*read/);
  assert.doesNotMatch(yaml, /permission-[a-z-]+:\s*write/);
  const script = readFileSync(
    new URL('../../../.github/scripts/factory-drift.mjs', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(script, /GITHUB_TOKEN|github_pat_|ghp_/);
});

/** Ruleset required checks: both pinned to the GitHub Actions app. */
const RULESET_BASELINE = [
  { context: 'ci required', appId: 15368 },
  { context: 'DCO sign-off', appId: 15368 },
];

function protectionBody(checks) {
  return {
    required_status_checks: {
      checks: checks.map((check) => ({ context: check.context, app_id: check.appId ?? null })),
    },
  };
}

function branchRulesBody(checks) {
  return [
    { type: 'deletion', ruleset_id: 1 },
    {
      type: 'required_status_checks',
      ruleset_id: 1,
      parameters: {
        required_status_checks: checks.map((check) => ({
          context: check.context,
          integration_id: check.appId ?? null,
        })),
      },
    },
  ];
}

function routeFetch(routes) {
  return async (url) => {
    for (const route of routes) {
      if (url.includes(route.path)) {
        return {
          status: route.status,
          text: async () => JSON.stringify(route.body ?? {}),
        };
      }
    }
    return { status: 200, text: async () => '[]' };
  };
}

async function runRouted(routes) {
  const logs = [];
  const errors = [];
  const calls = [];
  const code = await runFactoryDrift({
    env: {
      [DRIFT_SECRET]: `ghs_${'c'.repeat(20)}`,
      FACTORY_DRIFT_REPO: 'example-org/axle',
      FACTORY_DRIFT_VALUES: 'hub/values.yaml',
    },
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    readFile: () => 'runners:\n  network:\n    internetCidrs: []\n',
    fetchImpl: async (url) => {
      calls.push(url);
      return routeFetch(routes)(url);
    },
  });
  return { code, logs, errors, calls };
}

test('the required-check baseline is the ruleset pair', () => {
  assert.deepEqual(
    BASELINE_REQUIRED_CHECKS.map((check) => ({
      context: check.context,
      appId: check.appId ?? null,
    })),
    RULESET_BASELINE,
  );
});

test('classic branch protection supplies the ruleset baseline and skips branch rules', async () => {
  const result = await runRouted([
    { path: '/branches/main/protection', status: 200, body: protectionBody(RULESET_BASELINE) },
  ]);
  assert.equal(result.code, 0);
  assert.match(result.calls[0], /\/repos\/example-org\/axle\/branches\/main\/protection$/);
  assert.equal(
    result.calls.some((url) => url.includes('/rules/branches/main')),
    false,
  );
  assert.match(result.calls[1], /\/repos\/example-org\/axle\/rulesets$/);
  assert.match(result.logs.join('\n'), /factory drift: none/);
  assert.deepEqual(result.errors, []);

  const dropped = await runRouted([
    {
      path: '/branches/main/protection',
      status: 200,
      body: protectionBody(RULESET_BASELINE.filter((check) => check.context !== 'DCO sign-off')),
    },
  ]);
  assert.equal(dropped.code, 1);
  assert.match(dropped.errors.join('\n'), /required check removed: DCO sign-off/);
});

test('a 404 from classic protection falls back to branch rules', async () => {
  const result = await runRouted([
    { path: '/branches/main/protection', status: 404, body: { message: 'Branch not protected' } },
    { path: '/rules/branches/main', status: 200, body: branchRulesBody(RULESET_BASELINE) },
  ]);
  assert.equal(result.code, 0);
  assert.match(result.calls[0], /\/branches\/main\/protection$/);
  assert.match(result.calls[1], /\/repos\/example-org\/axle\/rules\/branches\/main(\?|$)/);
  assert.equal(
    result.errors.some((line) => /branch protection read failed/.test(line)),
    false,
  );
  assert.match(result.logs.join('\n'), /factory drift: none/);

  const dropped = await runRouted([
    { path: '/branches/main/protection', status: 404, body: { message: 'Branch not protected' } },
    {
      path: '/rules/branches/main',
      status: 200,
      body: branchRulesBody(RULESET_BASELINE.filter((check) => check.context !== 'ci required')),
    },
  ]);
  assert.equal(dropped.code, 1);
  assert.match(dropped.errors.join('\n'), /required check removed: ci required/);
  assert.equal(
    dropped.errors.some((line) => /branch protection read failed/.test(line)),
    false,
  );

  const repinned = RULESET_BASELINE.map((check) =>
    check.context === 'DCO sign-off' ? { ...check, appId: 99999 } : check,
  );
  const moved = await runRouted([
    { path: '/branches/main/protection', status: 404, body: { message: 'Branch not protected' } },
    { path: '/rules/branches/main', status: 200, body: branchRulesBody(repinned) },
  ]);
  assert.equal(moved.code, 1);
  assert.match(
    moved.errors.join('\n'),
    /required check app pin changed: DCO sign-off is 99999, baseline 15368/,
  );
});

test('a branch rules body that is not a list is unreadable', async () => {
  const result = await runRouted([
    { path: '/branches/main/protection', status: 404, body: { message: 'Branch not protected' } },
    { path: '/rules/branches/main', status: 200, body: { message: 'not a list' } },
  ]);
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /branch protection read failed: HTTP 404/);
  assert.match(result.errors.join('\n'), /branch rules read failed: invalid body/);
  assert.equal(
    result.errors.some((line) => /required check removed/.test(line)),
    false,
  );
});

test('both unreadable sources fail the drift check', async () => {
  const result = await runRouted([
    { path: '/branches/main/protection', status: 404, body: { message: 'Branch not protected' } },
    { path: '/rules/branches/main', status: 403, body: { message: 'Forbidden' } },
  ]);
  assert.equal(result.code, 1);
  assert.match(result.errors.join('\n'), /branch protection read failed: HTTP 404/);
  assert.match(result.errors.join('\n'), /branch rules read failed: HTTP 403/);
  assert.equal(
    result.logs.some((line) => /factory drift: none/.test(line)),
    false,
  );
  assert.equal(
    result.errors.some((line) => /required check removed/.test(line)),
    false,
  );
  assert.match(result.calls[1], /\/rules\/branches\/main/);

  const other = await runRouted([
    { path: '/branches/main/protection', status: 500, body: { message: 'oops' } },
    { path: '/rules/branches/main', status: 200, body: branchRulesBody(RULESET_BASELINE) },
  ]);
  assert.equal(other.code, 1);
  assert.match(other.errors.join('\n'), /branch protection read failed: HTTP 500/);
  assert.equal(
    other.calls.some((url) => url.includes('/rules/branches/main')),
    false,
  );
});
