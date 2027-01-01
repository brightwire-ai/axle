/**
 * Mercury path building refuses . and .. segments (including %2e spellings) before any network call.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { assertNoDotSegments, getAccount, getRecipient } from '../mercury.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  token: 'tok-alpha',
};

const ACCOUNT_ID = 'acc-ordinary-001';
const RECIPIENT_ID = 'rcp-ordinary-001';
const DOT_SEGMENTS = ['.', '..', '%2e', '%2e%2e', '.%2e', '%2E%2E'] as const;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('dot segments in Mercury paths', () => {
  const calls: { url: string; method: string }[] = [];
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    calls.length = 0;
    globalThis.fetch = (async (input, init) => {
      const url = typeof input === 'string' ? input : String((input as Request)?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (
        url.includes(`/account/${ACCOUNT_ID}`) ||
        url.includes(`/account/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, { account: { id: ACCOUNT_ID, name: 'Operating' } });
      }
      if (
        url.includes(`/recipients/${RECIPIENT_ID}`) ||
        url.includes(`/recipients/${encodeURIComponent('%2e%2e')}`)
      ) {
        return jsonResponse(200, { recipient: { id: RECIPIENT_ID, name: 'Vendor' } });
      }
      return jsonResponse(200, {});
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('refuses ., .., %2e, %2e%2e, .%2e and %2E%2E as a path segment with no network call', async () => {
    for (const seg of DOT_SEGMENTS) {
      assert.throws(
        () => assertNoDotSegments(`/account/${seg}`),
        (e: unknown) => e instanceof Error && /refusing a Mercury path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('refuses getAccount and getRecipient with . and .. and makes no network call', async () => {
    for (const id of ['.', '..'] as const) {
      await assert.rejects(
        () => getAccount(creds, id),
        (e: unknown) => e instanceof Error && /refusing a Mercury path/.test((e as Error).message),
      );
      await assert.rejects(
        () => getRecipient(creds, id),
        (e: unknown) => e instanceof Error && /refusing a Mercury path/.test((e as Error).message),
      );
    }
    assert.equal(calls.length, 0);
  });

  it('ordinary ids still work, and %2e%2e as an id is encoded rather than treated as ..', async () => {
    const account = await getAccount(creds, ACCOUNT_ID);
    assert.equal(account.id, ACCOUNT_ID);
    const recipient = await getRecipient(creds, RECIPIENT_ID);
    assert.equal(recipient.id, RECIPIENT_ID);
    await getAccount(creds, '%2e%2e');
    await getRecipient(creds, '%2e%2e');
    assert.ok(calls.some((c) => c.url.includes(`/account/${ACCOUNT_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/recipients/${RECIPIENT_ID}`)));
    assert.ok(calls.some((c) => c.url.includes(`/account/${encodeURIComponent('%2e%2e')}`)));
    assert.ok(calls.some((c) => c.url.includes(`/recipients/${encodeURIComponent('%2e%2e')}`)));
    assert.equal(
      calls.some(
        (c) =>
          /\/account\/\.\.(?:\/|$|\?)/.test(c.url) || /\/recipients\/\.\.(?:\/|$|\?)/.test(c.url),
      ),
      false,
    );
  });

  it('allows query strings and names that merely contain dots', () => {
    assertNoDotSegments('/account?x=a.b');
    assertNoDotSegments('/account/file..txt');
    assertNoDotSegments(`https://api.mercury.com/api/v1/account/${ACCOUNT_ID}?limit=1`);
  });
});
