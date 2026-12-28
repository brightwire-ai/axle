/**
 * sharepoint_file_status: checked-out state, current version id, and a holder display name
 * only when SharePoint sends one. EditorLookupId is the last editor and is never a name.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ACL_OFF } from '../actor-acl.js';
import {
  clearTokenCache,
  fileStatusFromItem,
  formatFileStatus,
  getFileStatus,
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

const calls: { url: string; method: string }[] = [];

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
    if (u.includes('/oauth2/')) {
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
        status: 200,
      });
    }
    calls.push({ url: u, method });
    return graph(u, method);
  }) as typeof fetch;
}

function siteOk() {
  return new Response(
    JSON.stringify({ id: 'site', webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
    { status: 200 },
  );
}

describe('file status parsing', () => {
  it('a free file is not checked out and does not take a holder from EditorLookupId', () => {
    const status = fileStatusFromItem({
      id: 'item',
      name: 'Brief.docx',
      publication: { level: 'published', versionId: '2.0' },
      fields: { EditorLookupId: '15', _UIVersionString: '2.0' },
    });
    assert.equal(status.checkedOut, false);
    assert.equal(status.versionId, '2.0');
    assert.equal(status.holder, undefined);
    const text = formatFileStatus(status);
    assert.match(text, /checked_out=false/);
    assert.match(text, /version_id=2\.0/);
    assert.equal(text.includes('holder='), false);
    assert.equal(text.includes('15'), false);
  });

  it('a checked-out file returns the holder display name SharePoint sent', () => {
    const status = fileStatusFromItem({
      id: 'item',
      name: 'Brief.docx',
      publication: {
        level: 'checkout',
        versionId: '3.0',
        checkedOutBy: { user: { displayName: 'Ada Lovelace', id: 'guid' } },
      },
      fields: { CheckoutUserLookupId: '42', EditorLookupId: '99', _UIVersionString: '3.0' },
    });
    assert.equal(status.checkedOut, true);
    assert.equal(status.versionId, '3.0');
    assert.equal(status.holder, 'Ada Lovelace');
    const text = formatFileStatus(status);
    assert.match(text, /checked_out=true/);
    assert.match(text, /holder=Ada Lovelace/);
    assert.equal(text.includes('99'), false);
    assert.equal(text.includes('42'), false);
  });

  it('a checked-out file with only lookup ids has no invented holder name', () => {
    const status = fileStatusFromItem({
      id: 'item',
      name: 'Brief.docx',
      publication: { level: 'checkout', versionId: '4.0', checkedOutBy: { user: { id: '7' } } },
      fields: { CheckoutUserLookupId: '42', EditorLookupId: '7', CheckoutUser: { LookupId: 42 } },
    });
    assert.equal(status.checkedOut, true);
    assert.equal(status.versionId, '4.0');
    assert.equal(status.holder, undefined);
    const text = formatFileStatus(status);
    assert.equal(text.includes('holder='), false);
    assert.equal(text.includes('42'), false);
    assert.equal(text.includes('=7'), false);
  });

  it('uses the application display name when that is the holder SharePoint sent', () => {
    const status = fileStatusFromItem({
      id: 'item',
      publication: {
        level: 'checkout',
        versionId: '1.1',
        checkedOutBy: {
          application: { displayName: 'SharePoint App', id: 'app' },
          user: { id: 'app' },
        },
      },
      fields: { EditorLookupId: '1' },
    });
    assert.equal(status.holder, 'SharePoint App');
    assert.equal(status.versionId, '1.1');
  });

  it('uses a checkout field display name and the list version when publication has neither', () => {
    const status = fileStatusFromItem({
      id: 'item',
      fields: {
        CheckoutUserLookupId: '12',
        EditorLookupId: '12',
        _UIVersionString: '5.0',
        CheckoutUser: { LookupId: 12, LookupValue: 'Grace Hopper' },
      },
    });
    assert.equal(status.checkedOut, true);
    assert.equal(status.holder, 'Grace Hopper');
    assert.equal(status.versionId, '5.0');
  });
});

describe('file status Graph calls', () => {
  it('reads a free file and does not resolve EditorLookupId', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (url.includes('$select=id,name,file,folder,publication')) {
        return new Response(
          JSON.stringify({
            id: 'item',
            name: 'Brief.docx',
            file: {
              mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            },
            publication: { level: 'published', versionId: '2.0' },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/listItem/fields')) {
        return new Response(JSON.stringify({ EditorLookupId: '15', _UIVersionString: '2.0' }), {
          status: 200,
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    const status = await getFileStatus(creds, 'site', 'drive', 'item');
    assert.deepEqual(status, {
      id: 'item',
      name: 'Brief.docx',
      checkedOut: false,
      versionId: '2.0',
    });
    assert.equal(formatFileStatus(status).includes('holder='), false);
    const paths = calls.map((c) => new URL(c.url).pathname + new URL(c.url).search);
    assert.ok(
      paths.some(
        (p) => p.startsWith('/v1.0/drives/drive/items/item?') && p.includes('publication'),
      ),
    );
    assert.equal(
      paths.some((p) => p.includes('/users/') || p.toLowerCase().includes('user%20information')),
      false,
    );
    assert.equal(
      calls.some((c) => c.method !== 'GET'),
      false,
    );
  });

  it('reads a checked-out file, its version, and the holder display name', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (url.includes('publication')) {
        return new Response(
          JSON.stringify({
            id: 'item',
            name: 'Brief.docx',
            file: {},
            publication: {
              level: 'checkout',
              versionId: '3.0',
              checkedOutBy: { user: { displayName: 'Ada Lovelace', id: 'guid' } },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/listItem/fields')) {
        return new Response(
          JSON.stringify({
            CheckoutUserLookupId: '42',
            EditorLookupId: '99',
            _UIVersionString: '3.0',
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 500 });
    });
    const text = formatFileStatus(await getFileStatus(creds, 'site', 'drive', 'item'));
    assert.match(text, /checked_out=true/);
    assert.match(text, /version_id=3\.0/);
    assert.match(text, /holder=Ada Lovelace/);
    assert.equal(text.includes('99'), false);
  });

  it('falls back to the newest version id and still invents no holder', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (url.includes('publication')) {
        return new Response(
          JSON.stringify({
            id: 'item',
            name: 'Brief.docx',
            file: {},
            publication: { level: 'checkout' },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/listItem/fields')) {
        return new Response(JSON.stringify({ CheckoutUserLookupId: '42', EditorLookupId: '7' }), {
          status: 200,
        });
      }
      if (url.endsWith('/versions')) {
        return new Response(
          JSON.stringify({
            value: [{ id: '6.0', lastModifiedBy: { user: { displayName: 'Not The Holder' } } }],
          }),
          { status: 200 },
        );
      }
      return new Response('unexpected', { status: 500 });
    });
    const status = await getFileStatus(creds, 'site', 'drive', 'item');
    assert.equal(status.checkedOut, true);
    assert.equal(status.versionId, '6.0');
    assert.equal(status.holder, undefined);
    assert.equal(formatFileStatus(status).includes('Not The Holder'), false);
  });

  it('refuses a folder before reading checkout fields', async () => {
    installFetch((url, method) => {
      if (method === 'GET' && url.includes('/sites/')) return siteOk();
      if (url.includes('publication'))
        return new Response(
          JSON.stringify({ id: 'item', name: 'Contracts', folder: { childCount: 1 } }),
          { status: 200 },
        );
      return new Response('unexpected', { status: 500 });
    });
    await assert.rejects(() => getFileStatus(creds, 'site', 'drive', 'item'), SafetyError);
    assert.equal(
      calls.some((c) => c.url.includes('/listItem/fields')),
      false,
    );
  });
});

describe('file status tier', () => {
  // The image build context is this package (/app). tools.yaml is copied there and is the contract.
  // charts/axle-hub/files/mcp/sharepoint/tools.yaml is kept byte-identical by the chart static test,
  // so a read tier here is the read tier in the hub chart copy. Do not open that chart path from here.
  it('is read in the package tools.yaml', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const text = readFileSync(join(here, '..', '..', 'tools.yaml'), 'utf8');
    assert.match(text, /name: sharepoint_file_status\n\s+tier: read/);
  });
});
