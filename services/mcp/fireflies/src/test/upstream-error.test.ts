/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listTranscripts } from '../fireflies.js';

const originalFetch = globalThis.fetch;
const apiKey = 'key-alpha';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('HTTP error text omits a tenant key echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(`denied key=${apiKey} Bearer ${apiKey}`, { status: 401 })) as typeof fetch;

  await assert.rejects(
    () => listTranscripts({ slug: 'alpha', apiKey }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fireflies HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(`${apiKey}|Bearer `));
      return true;
    },
  );
});

test('GraphQL error text omits a tenant key echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ errors: [{ message: `bad key ${apiKey}` }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  await assert.rejects(
    () => listTranscripts({ slug: 'alpha', apiKey }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Fireflies GraphQL error \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(apiKey));
      return true;
    },
  );
});
