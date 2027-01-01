/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { clearTokenCache, downloadItem, graphJson } from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const originalFetch = globalThis.fetch;
const secret = 'sec-alpha';
const echoed = `denied secret=${secret} Bearer graph-token`;

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid',
  clientId: 'cid',
  clientSecret: secret,
  siteAllowlist: [],
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearTokenCache();
});

function mockGraph(handler: (url: string) => Response): void {
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes('login.microsoftonline.com')) {
      return Response.json({ access_token: 'graph-token', expires_in: 3600 });
    }
    return handler(url);
  }) as typeof fetch;
}

test('graphJson error text omits an upstream body that echoes credentials', async () => {
  mockGraph(() => new Response(echoed, { status: 401 }));
  await assert.rejects(
    () => graphJson(creds, '/sites'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Graph GET \/sites → HTTP 401/);
      assert.doesNotMatch(err.message, new RegExp(`${secret}|graph-token|denied`));
      return true;
    },
  );
});

test('download error text omits an upstream body that echoes credentials', async () => {
  mockGraph((url) => {
    if (url.includes('/content')) return new Response(echoed, { status: 403 });
    if (url.includes('/items/')) {
      return Response.json({ id: 'item-1', name: 'notes.txt', size: 4 });
    }
    if (url.includes('/sites/')) {
      return Response.json({ id: 'site-1', webUrl: 'https://example.sharepoint.com/sites/demo' });
    }
    return new Response('missing', { status: 404 });
  });

  await assert.rejects(
    () => downloadItem(creds, 'site-1', 'drive-1', 'item-1', 1024),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Graph download → HTTP 403/);
      assert.doesNotMatch(err.message, new RegExp(`${secret}|graph-token|denied`));
      return true;
    },
  );
});
