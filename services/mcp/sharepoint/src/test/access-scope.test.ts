/** sharepoint_access_scope: the sites rag-mcp scopes indexed SharePoint documents to. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACL_OFF, parseActorAcl } from '../actor-acl.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const OID = '00000000-0000-0000-0000-0000000000a1';
function call(actor: string | null, acl = ACL_OFF) {
  const env = {
    MSFT__ALPHA__TENANT_ID: 't',
    MSFT__ALPHA__CLIENT_ID: 'c',
    MSFT__ALPHA__CLIENT_SECRET: 's',
  };
  const mcp = buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource(env)),
      sitePolicy: loadSharePointSitePolicy({}),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1024,
      maxUploadBytes: 1024,
    },
    { actor, acl },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  return mcp._registeredTools['sharepoint_access_scope'].handler({}, {});
}

test('membership checks off: every site', async () => {
  const res = await call(null);
  assert.equal(JSON.parse(res.content[0].text).all, true);
});

test('an admin object id: every site, without a Graph call', async () => {
  const res = await call(OID, parseActorAcl({ actorAcl: true, adminObjectIds: [OID] }));
  assert.deepEqual(JSON.parse(res.content[0].text), {
    actor: OID,
    all: true,
    sites: [],
    reason: 'admin',
  });
});

test('no Microsoft user with checks on: refused, and open sites only when listed', async () => {
  const closed = await call(null, parseActorAcl({ actorAcl: true }));
  assert.equal(closed.isError, true);
  assert.match(closed.content[0].text, /no Microsoft user/);
  const open = await call(
    null,
    parseActorAcl({ actorAcl: true, openSites: ['https://contoso.sharepoint.com/sites/Firm'] }),
  );
  assert.deepEqual(JSON.parse(open.content[0].text).sites, [
    { id: '', webUrl: 'https://contoso.sharepoint.com/sites/Firm' },
  ]);
});
