/**
 * Checkout (exclusive lock), check-in, discard, and version restore call Graph only after the
 * site gate, and refuse a version id or comment that could leave that path.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ACL_OFF } from '../actor-acl.js';
import {
  assertCheckinComment,
  assertVersionId,
  checkinItem,
  checkoutItem,
  clearTokenCache,
  discardCheckoutItem,
  listItemVersions,
  restoreItemVersion,
  SafetyError,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'example',
  tenantId: 'tenant',
  clientId: 'client',
  clientSecret: 'secret',
  federatedGsaEmail: '',
  siteAllowlist: [],
  anonymousLinksEnabled: false,
  actorAcl: ACL_OFF,
};

const calls: { url: string; method: string; body: string }[] = [];

afterEach(() => {
  clearTokenCache();
  calls.length = 0;
  globalThis.fetch = fetch;
});

function installFetch(graph: (url: string, method: string, body: string) => Response) {
  clearTokenCache();
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/oauth2/')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    calls.push({ url: u, method, body });
    return graph(u, method, body);
  }) as typeof fetch;
}

describe('version and comment guards', () => {
  it('accepts a Graph version id and refuses a path', () => {
    assert.equal(assertVersionId('3.0'), '3.0');
    assert.throws(() => assertVersionId('../root'), SafetyError);
    assert.throws(() => assertVersionId('a/b'), SafetyError);
    assert.equal(assertCheckinComment('  note  '), '  note  ');
    assert.equal(assertCheckinComment(''), undefined);
    assert.throws(() => assertCheckinComment('x'.repeat(1001)), SafetyError);
  });
});

describe('file control Graph calls', () => {
  it('lists versions and posts checkout, check-in, discard, and restore on the item', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) {
        return new Response(
          JSON.stringify({ id: 'site', webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
          { status: 200 },
        );
      }
      if (method === 'GET' && url.endsWith('/versions')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: '2.0',
                size: 10,
                lastModifiedDateTime: '2026-09-30T00:00:00Z',
                lastModifiedBy: { user: { displayName: 'Ada' } },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 204 });
    });
    const versions = await listItemVersions(creds, 'site', 'drive', 'item');
    assert.equal(versions[0]?.id, '2.0');
    assert.equal(versions[0]?.lastModifiedBy?.user?.displayName, 'Ada');
    await checkoutItem(creds, 'site', 'drive', 'item');
    await checkinItem(creds, 'site', 'drive', 'item', 'Held draft', 'published');
    await discardCheckoutItem(creds, 'site', 'drive', 'item');
    await restoreItemVersion(creds, 'site', 'drive', 'item', '2.0');
    const paths = calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    assert.ok(paths.some((p) => p === 'POST /v1.0/drives/drive/items/item/checkout'));
    const checkin = calls.find((c) => c.url.endsWith('/checkin'));
    assert.deepEqual(JSON.parse(checkin?.body ?? '{}'), {
      comment: 'Held draft',
      checkInAs: 'published',
    });
    assert.ok(paths.some((p) => p === 'POST /v1.0/drives/drive/items/item/discardCheckout'));
    assert.ok(
      paths.some((p) => p === 'POST /v1.0/drives/drive/items/item/versions/2.0/restoreVersion'),
    );
  });

  it('refuses check_in_as other than published before calling Graph', async () => {
    installFetch(() => new Response(JSON.stringify({ id: 'site' }), { status: 200 }));
    await assert.rejects(
      () => checkinItem(creds, 'site', 'drive', 'item', 'n', 'minor'),
      /published/,
    );
    assert.equal(
      calls.some((c) => c.url.endsWith('/checkin')),
      false,
    );
  });
});
