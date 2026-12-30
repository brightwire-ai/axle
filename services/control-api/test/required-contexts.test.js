import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function clientFor(fetchImpl) {
  const now = 1_700_000_000_000;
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
