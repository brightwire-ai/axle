/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listProjects } from '../planka.js';

const originalFetch = globalThis.fetch;
const apiKey = 'key-alpha';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('client error text omits a tenant key echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(`denied key=${apiKey}`, { status: 401 })) as typeof fetch;

  await assert.rejects(
    () =>
      listProjects({
        slug: 'alpha',
        apiUrl: 'http://planka.example.test/api',
        apiKey,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Planka HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(apiKey));
      return true;
    },
  );
});
