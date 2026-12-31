/**
 * Drive → site binding (allowlist bypass) tests for mcp-sharepoint, stubbed Graph.
 *
 * Item tools take site_id + drive_id but Graph addresses items by drive alone, so an
 * allowed site_id must not unlock a drive of another site or a OneDrive (personal) drive:
 *   - every drive/item tool refuses a foreign drive before any item/content/write call
 *   - OneDrive drives are refused unless the personal site is allowlisted
 *   - drives of allowed sites work (id-form and path-form entries); lookup cached per request
 *   - no allowlist = unchanged (no drive lookup at all)
 *   - delete_site refuses a group whose root site is not allowlisted
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearTokenCache,
  copyItem,
  createFolder,
  createLink,
  deleteItem,
  deleteSite,
  downloadItem,
  downloadItemVersion,
  driveOwningSite,
  getItem,
  isPersonalDrive,
  listChildren,
  moveItem,
  renameItem,
  SafetyError,
  uploadSmallFile,
} from '../graph.js';
import { EnvCredSource, type TenantCreds, TenantResolver } from '../tenants.js';

const HOST = 'contoso.sharepoint.com';
// Graph site ids are hostname,siteCollectionId,webId with GUIDs (the commas matter to the CSV parser).
const PILOT_COLL = '2c71aaaa-0000-4000-8000-000000000001';
const PILOT_WEB = '2d22bbbb-0000-4000-8000-000000000001';
const PILOT = {
  id: `${HOST},${PILOT_COLL},${PILOT_WEB}`,
  webUrl: `https://${HOST}/sites/pilot`,
  displayName: 'pilot',
};

/** Drives by id: sharePointIds as Graph returns them when $select-ed. */
const DRIVES: Record<string, unknown> = {
  'drive-pilot': {
    id: 'drive-pilot',
    driveType: 'documentLibrary',
    webUrl: `https://${HOST}/sites/pilot/Shared%20Documents`,
    sharePointIds: { siteId: PILOT_COLL, webId: PILOT_WEB, siteUrl: `https://${HOST}/sites/pilot` },
  },
  'drive-secret': {
    id: 'drive-secret',
    driveType: 'documentLibrary',
    webUrl: `https://${HOST}/sites/secret/Shared%20Documents`,
    sharePointIds: {
      siteId: '3e33cccc-0000-4000-8000-000000000002',
      webId: '4f44dddd-0000-4000-8000-000000000002',
      siteUrl: `https://${HOST}/sites/secret`,
    },
  },
  'drive-onedrive': {
    id: 'drive-onedrive',
    driveType: 'business',
    webUrl: 'https://contoso-my.sharepoint.com/personal/jane_contoso_com/Documents',
    sharePointIds: {
      siteId: 'jane-coll',
      webId: 'jane-web',
      siteUrl: 'https://contoso-my.sharepoint.com/personal/jane_contoso_com',
    },
  },
  'drive-bare': { id: 'drive-bare', driveType: 'documentLibrary' },
};

function creds(allow: string[]): TenantCreds {
  return {
    slug: 'alpha',
    tenantId: 'tid',
    clientId: 'cid',
    clientSecret: 'sec',
    siteAllowlist: allow,
  };
}

describe('drive → site binding (stubbed Graph)', () => {
  const originalFetch = globalThis.fetch;
  let calls: { url: string; method: string }[] = [];

  beforeEach(() => {
    calls = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });

      if (url.includes('login.microsoftonline.com'))
        return json(200, { access_token: 'tok', expires_in: 3600 });
      const path = new URL(url).pathname.replace(/^\/v1\.0/, '');
      // Drive owner lookup
      const lookup = path.match(/^\/drives\/([^/]+)$/);
      if (lookup && method === 'GET' && url.includes('$select=')) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const d = DRIVES[decodeURIComponent(lookup[1]!)];
        return d ? json(200, d) : json(404, { error: { code: 'itemNotFound' } });
      }
      if (path.startsWith('/sites/') && method === 'GET' && !path.includes('/drive'))
        return json(200, PILOT);
      if (/^\/groups\/[^/]+$/.test(path) && method === 'GET') {
        return json(200, { id: 'g-secret', displayName: 'Secret', groupTypes: ['Unified'] });
      }
      if (path.endsWith('/sites/root'))
        return json(200, {
          id: `${HOST},secret-coll,secret-web`,
          webUrl: `https://${HOST}/sites/secret`,
        });
      // Item / content / write calls: generic success so an allowed call completes.
      if (path.endsWith('/content') && method === 'GET')
        return new Response('abc', { status: 200 });
      if (path.endsWith('/children') && method === 'GET') return json(200, { value: [] });
      if (path.endsWith('/createLink'))
        return json(200, {
          link: { webUrl: 'https://x/link', type: 'view', scope: 'organization' },
        });
      if (path.endsWith('/copy')) return new Response(null, { status: 202 });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return json(200, { id: 'item-1', name: 'item.txt', size: 3, file: {} });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  /** Graph calls that touch the drive's content or change anything (everything but the two gate lookups). */
  const itemCalls = (driveId: string) =>
    calls.filter(
      (c) =>
        c.url.includes(`/drives/${driveId}/`) ||
        (c.method !== 'GET' && !c.url.includes('login.microsoftonline.com')),
    );

  const tools: Array<[string, (c: TenantCreds, drive: string) => Promise<unknown>]> = [
    ['list_folder', (c, d) => listChildren(c, PILOT.id, d)],
    ['get_item', (c, d) => getItem(c, PILOT.id, d, 'item-1')],
    ['download_file', (c, d) => downloadItem(c, PILOT.id, d, 'item-1', 1024)],
    ['download_version', (c, d) => downloadItemVersion(c, PILOT.id, d, 'item-1', '1.0', 1024)],
    ['create_folder', (c, d) => createFolder(c, PILOT.id, d, 'new')],
    [
      'upload_file',
      (c, d) =>
        uploadSmallFile(c, {
          siteId: PILOT.id,
          driveId: d,
          name: 'a.txt',
          content: Buffer.from('hi'),
          maxBytes: 1024,
        }),
    ],
    ['delete_item', (c, d) => deleteItem(c, PILOT.id, d, 'item-1', { confirmName: 'item.txt' })],
    ['move_item', (c, d) => moveItem(c, PILOT.id, d, 'item-1', {})],
    ['rename_item', (c, d) => renameItem(c, PILOT.id, d, 'item-1', 'b.txt')],
    ['copy_item', (c, d) => copyItem(c, PILOT.id, d, 'item-1', { timeoutMs: 1 })],
    ['create_link', (c, d) => createLink(c, PILOT.id, d, 'item-1', { scope: 'organization' })],
  ];

  for (const [name, call] of tools) {
    it(`${name}: allowed site_id + a drive of another site is refused before any item call`, async () => {
      await assert.rejects(
        () => call(creds([`${HOST}:/sites/pilot`]), 'drive-secret'),
        (e: unknown) => {
          assert.ok(e instanceof SafetyError, String(e));
          assert.match(
            (e as Error).message,
            /Drive drive-secret belongs to a site that is not on the allowlist for tenant 'alpha'/,
          );
          assert.doesNotMatch(
            (e as Error).message,
            /sites\/secret|secret-coll|3e33cccc/,
            'the foreign site is not named',
          );
          return true;
        },
      );
      assert.deepEqual(
        itemCalls('drive-secret'),
        [],
        'no item, content or write call on the foreign drive',
      );
    });

    it(`${name}: a OneDrive (personal) drive is refused unless the personal site is allowlisted`, async () => {
      await assert.rejects(
        () => call(creds([`${HOST}:/sites/pilot`]), 'drive-onedrive'),
        (e: unknown) => {
          assert.match((e as Error).message, /OneDrive \(personal\) drive drive-onedrive/);
          assert.doesNotMatch(
            (e as Error).message,
            /jane|contoso-my/,
            "the owner's personal site is not named",
          );
          return true;
        },
      );
      assert.deepEqual(itemCalls('drive-onedrive'), []);
    });

    it(`${name}: a drive of the allowed site passes`, async () => {
      await call(creds([`${HOST}:/sites/pilot`]), 'drive-pilot');
      assert.ok(
        calls.some((c) => c.url.includes('/drives/drive-pilot/')),
        'the item call ran',
      );
    });
  }

  it("id-form allowlist entry (sharepoint_list_sites id) matches the drive's composite site id", async () => {
    await getItem(creds([PILOT.id]), PILOT.id, 'drive-pilot', 'item-1');
    await assert.rejects(
      () => getItem(creds([PILOT.id]), PILOT.id, 'drive-secret', 'item-1'),
      SafetyError,
    );
  });

  it('a composite site id in SITE_ALLOWLIST (through the resolver) allows only that site, not its whole host', async () => {
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid',
      MSFT__ALPHA__CLIENT_ID: 'cid',
      MSFT__ALPHA__CLIENT_SECRET: 'sec',
      MSFT__ALPHA__SITE_ALLOWLIST: PILOT.id,
    };
    const c = new TenantResolver(new EnvCredSource(env as NodeJS.ProcessEnv)).credsFor('alpha');
    assert.deepEqual(c.siteAllowlist, [PILOT.id]);
    await getItem(c, PILOT.id, 'drive-pilot', 'item-1');
    await assert.rejects(
      () => getItem(c, PILOT.id, 'drive-secret', 'item-1'),
      /Drive drive-secret belongs to a site that is not on the allowlist/,
    );
    await assert.rejects(
      () => getItem(c, PILOT.id, 'drive-onedrive', 'item-1'),
      /OneDrive \(personal\) drive/,
    );
    assert.deepEqual(itemCalls('drive-secret'), []);
  });

  it('an entry naming the personal site allows that OneDrive drive, and only that one', async () => {
    const c = creds([
      `${HOST}:/sites/pilot`,
      'contoso-my.sharepoint.com:/personal/jane_contoso_com',
    ]);
    await getItem(c, PILOT.id, 'drive-onedrive', 'item-1');
    await assert.rejects(() => getItem(c, PILOT.id, 'drive-secret', 'item-1'), SafetyError);
  });

  it('a drive whose owning site cannot be resolved fails closed; an unknown drive surfaces the Graph 404', async () => {
    await assert.rejects(
      () => getItem(creds([PILOT.id]), PILOT.id, 'drive-bare', 'item-1'),
      /Cannot resolve the site that owns drive drive-bare/,
    );
    await assert.rejects(
      () => getItem(creds([PILOT.id]), PILOT.id, 'drive-missing', 'item-1'),
      /HTTP 404/,
    );
    assert.deepEqual(itemCalls('drive-bare'), []);
    assert.deepEqual(itemCalls('drive-missing'), []);
  });

  it('the drive lookup is cached per request (creds object), not across requests', async () => {
    const lookups = () => calls.filter((c) => c.url.includes('/drives/drive-pilot?')).length;
    const c = creds([PILOT.id]);
    await downloadItem(c, PILOT.id, 'drive-pilot', 'item-1', 1024); // gate + getItem gate + content
    assert.equal(lookups(), 1, 'one lookup for the whole download');
    await downloadItem(creds([PILOT.id]), PILOT.id, 'drive-pilot', 'item-1', 1024);
    assert.equal(lookups(), 2, 'a new request looks the drive up again');
  });

  it('no allowlist: unchanged, no drive lookup is made and any drive is used as given', async () => {
    await getItem(creds([]), PILOT.id, 'drive-secret', 'item-1');
    await createFolder(creds([]), PILOT.id, 'drive-onedrive', 'x');
    assert.equal(calls.filter((c) => c.url.includes('$select=id,driveType')).length, 0);
  });

  it('delete_site refuses a group whose root site is not on the allowlist, before any DELETE', async () => {
    const confirmed = {
      groupId: 'g-secret',
      confirmName: 'Secret',
      confirmSiteUrl: `https://${HOST}/sites/secret`,
    };
    await assert.rejects(
      () => deleteSite(creds([`${HOST}:/sites/pilot`]), confirmed),
      /not on allowlist/,
    );
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
    await deleteSite(creds([]), confirmed);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1, 'no allowlist: unchanged');
  });
});

describe('driveOwningSite / isPersonalDrive', () => {
  it('builds the composite site id from sharePointIds and prefers siteUrl over the library url', () => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.deepEqual(driveOwningSite(DRIVES['drive-pilot'] as any), {
      id: PILOT.id,
      webUrl: PILOT.webUrl,
    });
    assert.deepEqual(driveOwningSite({ webUrl: `https://${HOST}/sites/x/Docs` }), {
      id: '',
      webUrl: `https://${HOST}/sites/x/Docs`,
    });
    assert.equal(driveOwningSite({ id: 'd' }), null);
  });

  it('detects OneDrive by driveType or personal site url', () => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal(isPersonalDrive(DRIVES['drive-onedrive'] as any), true);
    assert.equal(
      isPersonalDrive({
        driveType: 'documentLibrary',
        webUrl: 'https://contoso-my.sharepoint.com/personal/x/Documents',
      }),
      true,
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal(isPersonalDrive(DRIVES['drive-pilot'] as any), false);
  });
});
