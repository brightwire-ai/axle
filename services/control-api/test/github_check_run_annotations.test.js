import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';

const REPO = 'example-org/example-repo';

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

test('checkRunAnnotations reads the first annotations page for a positive integer id', async () => {
  const seen = [];
  const rows = [{ annotation_level: 'failure', message: 'runner lost' }];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    return jsonResponse(rows);
  });
  const out = await client.checkRunAnnotations(REPO, '101');
  assert.deepEqual(out, rows);
  assert.equal(seen.length, 1);
  const requestUrl = new URL(seen[0]);
  assert.equal(requestUrl.pathname, `/repos/${REPO}/check-runs/101/annotations`);
  assert.equal(requestUrl.searchParams.get('per_page'), '50');
});

test('checkRunAnnotations honours perPage and still reads only the first page', async () => {
  const seen = [];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    return jsonResponse([]);
  });
  await client.checkRunAnnotations(REPO, '7', { perPage: 10 });
  const requestUrl = new URL(seen[0]);
  assert.equal(requestUrl.searchParams.get('per_page'), '10');
  assert.equal(requestUrl.searchParams.get('page'), null);
});

test('checkRunAnnotations rejects a check run id that is not a positive integer string', async () => {
  const client = clientFor(async () => jsonResponse([]));
  for (const id of ['', '0', '-1', '01', '1.5', 'abc', '10a', null, undefined]) {
    await assert.rejects(
      () => client.checkRunAnnotations(REPO, id),
      /positive integer/,
      String(id),
    );
  }
});

test('checkRunAnnotations throws on a non-2xx response', async () => {
  const client = clientFor(async () => jsonResponse({ message: 'Resource not accessible' }, 403));
  await assert.rejects(
    () => client.checkRunAnnotations(REPO, '101'),
    (err) => err.status === 403,
  );
});
