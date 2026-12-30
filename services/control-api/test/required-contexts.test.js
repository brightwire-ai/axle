import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CLASSIC_BRANCH_PROTECTION_FORBIDDEN_CODE,
  ClassicBranchProtectionPermissionError,
  GitHubClient,
} from '../src/github.js';

function jsonResponse(body, status = 200, headers = {}) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, headers, text: async () => text };
}

function clientFor(fetchImpl, { permissions } = {}) {
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = {
    token: 'ghs_cached',
    exp: now + 120_000,
    ...(permissions ? { permissions } : {}),
  };
  return client;
}

test('required_status_checks.checks gives the context names', async () => {
  const seen = [];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    if (String(url).includes('/rules/branches/')) return jsonResponse([]);
    return jsonResponse({
      required_status_checks: {
        checks: [
          { context: 'ci', app_id: 15368 },
          { context: 'ci', app_id: 15368 },
          { context: 'publish', app_id: null },
        ],
      },
    });
  });
  assert.deepEqual(await client.requiredStatusContexts('brightwire-ai/axle', 'main'), [
    'ci',
    'publish',
  ]);
  assert.equal(seen.length, 2);
  assert.match(seen[0], /\/repos\/brightwire-ai\/axle\/branches\/main\/protection$/);
  assert.match(seen[1], /\/repos\/brightwire-ai\/axle\/rules\/branches\/main$/);
});

test('required_status_checks.contexts gives the names', async () => {
  const seen = [];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    if (String(url).includes('/rules/branches/')) return jsonResponse([]);
    return jsonResponse({
      required_status_checks: {
        contexts: ['secrets (gitleaks)', 'secrets (gitleaks)', 'docs present and linked'],
      },
    });
  });
  assert.deepEqual(await client.requiredStatusContexts('example-org/axle', 'release/1.2'), [
    'secrets (gitleaks)',
    'docs present and linked',
  ]);
  assert.match(seen[0], /\/branches\/release%2F1\.2\/protection$/);
  assert.match(seen[1], /\/rules\/branches\/release%2F1\.2$/);
});

test('branch rulesets contribute required_status_checks contexts and deduplicate with classic protection', async () => {
  const client = clientFor(async (url) => {
    if (String(url).includes('/rules/branches/')) {
      return jsonResponse([
        { type: 'pull_request', parameters: {} },
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'ci', integration_id: 15368 },
              { context: 'axle/independent-review', integration_id: 99 },
            ],
          },
        },
      ]);
    }
    return jsonResponse({
      required_status_checks: { checks: [{ context: 'ci', app_id: 15368 }] },
    });
  });
  assert.deepEqual(await client.requiredStatusContexts('example-org/fleet', 'main'), [
    'ci',
    'axle/independent-review',
  ]);
});

test('rulesets still return required contexts when classic protection is 404, and 403 on rulesets keeps classic contexts', async () => {
  const rulesOnly = clientFor(async (url) => {
    if (String(url).includes('/rules/branches/')) {
      return jsonResponse([
        {
          type: 'required_status_checks',
          parameters: { required_status_checks: [{ context: 'lint' }] },
        },
      ]);
    }
    return jsonResponse({ message: 'Branch not protected' }, 404);
  });
  assert.deepEqual(await rulesOnly.requiredStatusContexts('example-org/fleet', 'main'), ['lint']);

  const classicOnly = clientFor(async (url) => {
    if (String(url).includes('/rules/branches/')) {
      return jsonResponse({ message: 'Forbidden' }, 403);
    }
    return jsonResponse({ required_status_checks: { contexts: ['ci'] } });
  });
  assert.deepEqual(await classicOnly.requiredStatusContexts('example-org/fleet', 'main'), ['ci']);
});

test('404 gives an empty array', async () => {
  const client = clientFor(async () => jsonResponse({ message: 'Branch not protected' }, 404));
  assert.deepEqual(await client.requiredStatusContexts('example-org/axle', 'main'), []);
});

test('classic protection 403 falls back to non-empty ruleset contexts; empty or denied rulesets still throw 403', async () => {
  const rulesReadable = clientFor(async (url) => {
    if (String(url).includes('/rules/branches/')) {
      return jsonResponse([
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'ci required', integration_id: 15368 },
              { context: 'DCO sign-off', integration_id: 15368 },
            ],
          },
        },
      ]);
    }
    return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
  });
  assert.deepEqual(await rulesReadable.requiredStatusContexts('example-org/axle', 'main'), [
    'ci required',
    'DCO sign-off',
  ]);

  for (const rulesReply of [
    jsonResponse([]),
    jsonResponse({ message: 'Not Found' }, 404),
    jsonResponse({ message: 'Forbidden' }, 403),
  ]) {
    const denied = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) return rulesReply;
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    });
    await assert.rejects(
      () => denied.requiredStatusContexts('example-org/axle', 'main'),
      (err) => err.status === 403,
    );
  }
});

test('500 throws', async () => {
  const client = clientFor(async () => jsonResponse({ message: 'boom' }, 500));
  await assert.rejects(
    () => client.requiredStatusContexts('example-org/axle', 'main'),
    (err) => err.status === 500,
  );
});

test('rulesets 403 throws when classic protection yields no required contexts (404 or empty 200)', async () => {
  for (const classicReply of [
    jsonResponse({ message: 'Branch not protected' }, 404),
    jsonResponse({}),
    jsonResponse({ required_status_checks: null }),
  ]) {
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) {
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
      }
      return classicReply;
    });
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/axle', 'main'),
      (err) => err.status === 403,
    );
  }

  // Genuinely unprotected or no-check branches still return [] when both endpoints are readable/404.
  for (const [classicReply, rulesReply] of [
    [jsonResponse({ message: 'Branch not protected' }, 404), jsonResponse([])],
    [jsonResponse({}), jsonResponse([])],
    [jsonResponse({}), jsonResponse({ message: 'Not Found' }, 404)],
  ]) {
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) return rulesReply;
      return classicReply;
    });
    assert.deepEqual(await client.requiredStatusContexts('example-org/axle', 'main'), []);
  }
});

test('malformed 200 responses from branch protection or rulesets throw instead of returning []', async () => {
  for (const badRules of [
    jsonResponse({ message: 'not an array' }),
    jsonResponse(null),
    jsonResponse([null]),
    { ok: true, status: 200, text: async () => '<html>proxy error</html>' },
  ]) {
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) return badRules;
      return jsonResponse({ message: 'Branch not protected' }, 404);
    });
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/axle', 'main'),
      /unexpected branch rules response/,
    );
  }

  for (const badProtection of [
    jsonResponse(null),
    jsonResponse([]),
    { ok: true, status: 200, text: async () => '<html>proxy error</html>' },
  ]) {
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) return jsonResponse([]);
      return badProtection;
    });
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/axle', 'main'),
      /unexpected branch protection response/,
    );
  }
});

test('classic protection 403 throws typed ClassicBranchProtectionPermissionError only when rulesets read 200 with no required checks and error is not rate-limited or admin-permitted', async () => {
  // 1. Classic 403 + readable empty rulesets (or rulesets with no required_status_checks) -> typed error.
  for (const rulesBody of [[], [{ type: 'pull_request', parameters: {} }]]) {
    const client = clientFor(
      async (url) => {
        if (String(url).includes('/rules/branches/')) return jsonResponse(rulesBody);
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403, {
          'x-ratelimit-remaining': '4999',
        });
      },
      { permissions: { contents: 'write', pull_requests: 'write' } },
    );
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/fleet', 'main'),
      (err) =>
        err instanceof ClassicBranchProtectionPermissionError &&
        err.status === 403 &&
        err.code === CLASSIC_BRANCH_PROTECTION_FORBIDDEN_CODE &&
        err.rulesetRead === true &&
        Array.isArray(err.rulesetContexts) &&
        err.rulesetContexts.length === 0,
    );
  }

  // 2. Classic 403 + rulesets 404 or 403 -> plain 403 error, NOT ClassicBranchProtectionPermissionError.
  for (const rulesReply of [
    jsonResponse({ message: 'Not Found' }, 404),
    jsonResponse({ message: 'Forbidden' }, 403),
  ]) {
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) return rulesReply;
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    });
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/fleet', 'main'),
      (err) => err.status === 403 && !(err instanceof ClassicBranchProtectionPermissionError),
    );
  }

  // 3. Rate-limit 403 (headers or message) on classic protection -> plain rateLimited 403, NOT typed fallback.
  for (const [label, classicReply] of [
    [
      'x-ratelimit-remaining: 0',
      jsonResponse({ message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '0' }),
    ],
    ['retry-after header', jsonResponse({ message: 'Forbidden' }, 403, { 'retry-after': '60' })],
    ['primary rate limit body', jsonResponse({ message: 'API rate limit exceeded' }, 403)],
    [
      'secondary rate limit body',
      jsonResponse({ message: 'You have exceeded a secondary rate limit' }, 403),
    ],
  ]) {
    let rulesCalled = false;
    const client = clientFor(async (url) => {
      if (String(url).includes('/rules/branches/')) {
        rulesCalled = true;
        return jsonResponse([]);
      }
      return classicReply;
    });
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/fleet', 'main'),
      (err) =>
        err.status === 403 &&
        err.rateLimited === true &&
        !(err instanceof ClassicBranchProtectionPermissionError),
      `${label}: must throw plain rateLimited 403`,
    );
    assert.equal(rulesCalled, false, `${label}: rate-limited classic call must fail immediately`);
  }

  // 4. 403 on classic protection when token explicitly grants administration permission -> NOT fallback.
  for (const adminPerm of ['read', 'write']) {
    const client = clientFor(
      async (url) => {
        if (String(url).includes('/rules/branches/')) return jsonResponse([]);
        return jsonResponse({ message: 'Forbidden' }, 403);
      },
      { permissions: { administration: adminPerm, contents: 'write' } },
    );
    await assert.rejects(
      () => client.requiredStatusContexts('example-org/fleet', 'main'),
      (err) => err.status === 403 && !(err instanceof ClassicBranchProtectionPermissionError),
    );
  }
});
