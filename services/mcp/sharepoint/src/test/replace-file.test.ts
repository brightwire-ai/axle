/**
 * sharepoint_replace_file: checkout, refuse a non-OOXML .docx, upload, check in.
 * A 423 held by another account uploads nothing. A failed upload discards the checkout this call took.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ACL_OFF } from '../actor-acl.js';
import { clearTokenCache, replaceItemContent, SafetyError } from '../graph.js';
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

const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const calls: { url: string; method: string; body: string; contentType: string }[] = [];

afterEach(() => {
  clearTokenCache();
  calls.length = 0;
  globalThis.fetch = fetch;
});

function installFetch(graph: (url: string, method: string) => Response) {
  clearTokenCache();
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    if (u.includes('/oauth2/')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    calls.push({ url: u, method, body, contentType: headers.get('content-type') ?? '' });
    return graph(u, method);
  }) as typeof fetch;
}

function siteOk() {
  return new Response(
    JSON.stringify({ id: 'site', webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
    { status: 200 },
  );
}

function docxItem() {
  return new Response(
    JSON.stringify({
      id: 'item',
      name: 'Brief.docx',
      file: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    }),
    { status: 200 },
  );
}

function paths() {
  return calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
}

describe('replace file', () => {
  it('rejects a non-OOXML .docx before checkout and uploads nothing', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (method === 'GET' && url.endsWith('/items/item')) return docxItem();
      return new Response('unexpected', { status: 500 });
    });
    await assert.rejects(
      () =>
        replaceItemContent(creds, {
          siteId: 'site',
          driveId: 'drive',
          itemId: 'item',
          content: Buffer.from('not a zip'),
          maxBytes: 1024,
        }),
      (err: unknown) => err instanceof SafetyError && /ZIP\/OOXML/.test((err as Error).message),
    );
    const seen = paths();
    assert.equal(
      seen.some((p) => p.includes('/checkout')),
      false,
    );
    assert.equal(
      seen.some((p) => p.includes('/content')),
      false,
    );
    assert.equal(
      seen.some((p) => p.includes('/discardCheckout')),
      false,
    );
    assert.equal(
      seen.some((p) => p.includes('/checkin')),
      false,
    );
  });

  it('a 423 held by another account uploads nothing and does not discard that hold', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (method === 'GET' && url.endsWith('/items/item')) return docxItem();
      if (method === 'POST' && url.endsWith('/checkout')) {
        return new Response(JSON.stringify({ error: { code: 'notAllowed', message: 'locked' } }), {
          status: 423,
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    await assert.rejects(
      () =>
        replaceItemContent(creds, {
          siteId: 'site',
          driveId: 'drive',
          itemId: 'item',
          content: zip,
          maxBytes: 1024,
        }),
      (err: unknown) =>
        err instanceof SafetyError && /nothing was uploaded/.test((err as Error).message),
    );
    const seen = paths();
    assert.ok(seen.some((p) => p === 'POST /v1.0/drives/drive/items/item/checkout'));
    assert.equal(
      seen.some((p) => p.includes('/content')),
      false,
    );
    assert.equal(
      seen.some((p) => p.includes('/discardCheckout')),
      false,
    );
    assert.equal(
      seen.some((p) => p.includes('/checkin')),
      false,
    );
  });

  it('discards a checkout this call took when the upload fails', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (method === 'GET' && url.endsWith('/items/item')) return docxItem();
      if (method === 'POST' && url.endsWith('/checkout'))
        return new Response(null, { status: 204 });
      if (method === 'PUT' && url.endsWith('/content'))
        return new Response('upstream failed', { status: 500 });
      if (method === 'POST' && url.endsWith('/discardCheckout'))
        return new Response(null, { status: 204 });
      return new Response('unexpected', { status: 500 });
    });
    await assert.rejects(
      () =>
        replaceItemContent(creds, {
          siteId: 'site',
          driveId: 'drive',
          itemId: 'item',
          content: zip,
          maxBytes: 1024,
        }),
      /HTTP 500/,
    );
    const seen = paths();
    assert.ok(seen.some((p) => p === 'POST /v1.0/drives/drive/items/item/checkout'));
    assert.ok(seen.some((p) => p === 'PUT /v1.0/drives/drive/items/item/content'));
    assert.ok(seen.some((p) => p === 'POST /v1.0/drives/drive/items/item/discardCheckout'));
    assert.equal(
      seen.some((p) => p.includes('/checkin')),
      false,
    );
    const checkoutAt = seen.findIndex((p) => p.endsWith('/checkout'));
    const putAt = seen.findIndex((p) => p.endsWith('/content'));
    const discardAt = seen.findIndex((p) => p.endsWith('/discardCheckout'));
    assert.ok(checkoutAt < putAt && putAt < discardAt);
  });

  it('checks out, uploads OOXML bytes, and checks in a .docx', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (method === 'GET' && url.endsWith('/items/item')) return docxItem();
      if (method === 'POST' && url.endsWith('/checkout'))
        return new Response(null, { status: 204 });
      if (method === 'PUT' && url.endsWith('/content')) {
        return new Response(JSON.stringify({ id: 'item', name: 'Brief.docx', size: zip.length }), {
          status: 200,
        });
      }
      if (method === 'POST' && url.endsWith('/checkin')) return new Response(null, { status: 204 });
      return new Response('unexpected', { status: 500 });
    });
    const item = await replaceItemContent(creds, {
      siteId: 'site',
      driveId: 'drive',
      itemId: 'item',
      content: zip,
      maxBytes: 1024,
      comment: 'Ada Lovelace',
    });
    assert.equal(item.name, 'Brief.docx');
    const seen = paths();
    assert.equal(
      seen.some((p) => p.includes('/discardCheckout')),
      false,
    );
    assert.ok(seen.some((p) => p === 'POST /v1.0/drives/drive/items/item/checkin'));
    const put = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/content'));
    assert.equal(
      put?.contentType,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    const checkin = calls.find((c) => c.url.endsWith('/checkin'));
    assert.deepEqual(JSON.parse(checkin?.body ?? '{}'), { comment: 'Ada Lovelace' });
  });
});

describe('replace file tier', () => {
  // The image build context is this package (/app). tools.yaml is copied there and is the contract.
  // charts/axle-hub/files/mcp/sharepoint/tools.yaml is kept byte-identical by the chart static test,
  // so a write tier here is the write tier in the hub chart copy. Do not open that chart path from here.
  it('is write in the package tools.yaml', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const text = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
    assert.match(text, /name: sharepoint_replace_file\n\s+tier: write/);
  });
});
