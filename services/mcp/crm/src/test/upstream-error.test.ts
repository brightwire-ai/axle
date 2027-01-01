/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { reshapeCrmError, TwentyHttpError } from '../errors.js';
import { listObjectMetadata, listObjects } from '../twenty.js';

const originalFetch = globalThis.fetch;
const apiKey = 'key-alpha';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const creds = {
  slug: 'alpha',
  apiUrl: 'http://twenty.example.test',
  apiKey,
};

test('client error text omits a tenant key echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(`denied key=${apiKey} Bearer ${apiKey}`, { status: 401 })) as typeof fetch;

  await assert.rejects(
    () => listObjects(creds, 'companies'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Twenty HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(`${apiKey}|Bearer `));
      return true;
    },
  );
});

test('open-api error text omits a tenant key echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(`denied key=${apiKey}`, { status: 403 })) as typeof fetch;

  await assert.rejects(
    () => listObjectMetadata(creds),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Twenty open-api HTTP 403 \(alpha\)/);
      assert.doesNotMatch(err.message, new RegExp(apiKey));
      return true;
    },
  );
});

test('validation reshape keeps offending field names without the raw body', async () => {
  const body = JSON.stringify({
    messages: ['Object person doesn\'t have any "emailz" field.', `token=${apiKey}`],
  });
  globalThis.fetch = (async () => new Response(body, { status: 400 })) as typeof fetch;

  await assert.rejects(
    () => listObjects(creds, 'people'),
    (err: unknown) => {
      assert.ok(err instanceof TwentyHttpError);
      assert.equal(err.message, 'Twenty HTTP 400 (alpha)');
      assert.doesNotMatch(err.message, /emailz|token=/);
      const shaped = reshapeCrmError(err, {
        object: 'people',
        knownFields: ['name', 'emails'],
      });
      assert.equal(shaped.status, 400);
      assert.deepEqual(shaped.offendingFields, ['emailz']);
      assert.equal(shaped.error, 'Twenty HTTP 400 (alpha)');
      assert.doesNotMatch(JSON.stringify(shaped), new RegExp(apiKey));
      return true;
    },
  );
});
