/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listAccounts } from '../mercury.js';

const originalFetch = globalThis.fetch;
const token = 'tok-alpha';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('client error text omits a tenant token echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(`denied token=${token} Bearer ${token}`, { status: 401 })) as typeof fetch;

  await assert.rejects(
    () => listAccounts({ slug: 'alpha', token }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Mercury HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(`${token}|Bearer `));
      return true;
    },
  );
});
