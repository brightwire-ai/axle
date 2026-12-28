/** D4.3: hub-agent is allowlisted, own-tenant, and fail-closed. No credential values. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseActorAcl } from '../actor-acl.js';
import {
  CREATE_SITE,
  hubAgentBytesRefusal,
  hubAgentFileNameRefusal,
  MEDIA_EXTENSIONS,
  parseFetchGrants,
  RUNNER_FETCH_TOOLS,
} from '../hub-agent.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const SITE = 'https://contoso.sharepoint.com/sites/dev';
const LIST_TOOLS = ['sharepoint_list_sites', 'sharepoint_list_drives'];
const AUDIT = 'Hub agent (Carlos) for Casey';
const GRANT = {
  audit: AUDIT,
  grants: [{ driveId: 'd', itemId: 'i', path: 'site/media/team/photo.png' }],
  fetchMalformed: false,
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function server(actor: string | null, acl = parseActorAcl({}), hubAgent?: typeof GRANT) {
  return buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource({})),
      sitePolicy: loadSharePointSitePolicy({ SHAREPOINT_WRITES_ENABLED: 'true' }),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1024,
      maxUploadBytes: 1024,
    },
    { actor, acl, ...(hubAgent ? { hubAgent } : {}) },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
}

test('the image allowlist matches the spoke contract when that module is on disk', async () => {
  const href = new URL(
    ['..', '..', '..', '..', 'control-api', 'src', 'spoke-broker-identity-contract.js'].join('/'),
    import.meta.url,
  ).href;
  let contract: {
    RUNNER_FETCH_TOOLS: readonly string[];
    SPOKE_ACTIONS: { CREATE_SITE: string };
    MEDIA_EXTENSIONS: readonly string[];
    encodeFetchGrants: (
      grants: { path: string; driveId: string; itemId: string }[],
    ) => string | null;
  };
  try {
    contract = await import(href);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_MODULE_NOT_FOUND') return;
    throw err;
  }
  assert.deepEqual([...RUNNER_FETCH_TOOLS], [...contract.RUNNER_FETCH_TOOLS]);
  assert.equal(CREATE_SITE, contract.SPOKE_ACTIONS.CREATE_SITE);
  assert.deepEqual([...MEDIA_EXTENSIONS], [...contract.MEDIA_EXTENSIONS]);
  const header = contract.encodeFetchGrants([
    { path: 'site/media/team/photo.png', driveId: 'b!drive', itemId: 'item-photo' },
  ]);
  assert.deepEqual(parseFetchGrants(header), [
    { driveId: 'b!drive', itemId: 'item-photo', path: 'site/media/team/photo.png' },
  ]);
  assert.equal(
    parseFetchGrants(
      JSON.stringify([
        {
          drive_id: 'https://contoso.sharepoint.com/x',
          item_id: 'item-photo',
          path: 'site/media/a.png',
        },
      ]),
    ),
    null,
  );
  assert.equal(
    contract.encodeFetchGrants([
      { path: 'site/media/notes.docx', driveId: 'b!drive', itemId: 'item-photo' },
    ]),
    null,
  );
});

test('hubAgent defaults off and a bad value does not fail the rest of the policy', () => {
  const off = parseActorAcl({ actorAcl: true, openSites: [SITE] });
  assert.equal(off.hubAgent, false);
  assert.deepEqual(off.hubAgentTemplates, []);
  assert.equal(off.enabled, true);
  assert.deepEqual(off.openSites, [SITE]);
  const bad = parseActorAcl({
    actorAcl: true,
    openSites: [SITE],
    hubAgent: 'yes',
    hubAgentTemplates: ['group'],
  });
  assert.equal(bad.hubAgent, false);
  assert.match(bad.hubAgentError ?? '', /hubAgent must be true or false/);
  assert.equal(bad.enabled, true);
  assert.deepEqual(bad.openSites, [SITE]);
  const ready = parseActorAcl({ hubAgent: true, hubAgentTemplates: ['Group', 'group'] });
  assert.equal(ready.hubAgent, true);
  assert.deepEqual(ready.hubAgentTemplates, ['group']);
});

test('a hub agent is refused on every tool except the runner fetch tools, before Microsoft', async () => {
  const mcp = server('hub-agent');
  for (const name of TOOL_NAMES) {
    if (name === 'sharepoint_create_site') continue;
    const res = await mcp._registeredTools[name].handler(
      { site_id: 's', query: 'a', drive_id: 'd', item_id: 'i' },
      {},
    );
    const text = JSON.stringify(res);
    assert.equal(res.isError, true, name);
    assert.match(text, /switched off/, name);
    assert.doesNotMatch(text, /NotConfigured|CLIENT_SECRET|Bearer/i, name);
  }
});

test('with the kill switch off the list tools stay metadata and a download needs a named media file', async () => {
  const acl = parseActorAcl({ hubAgent: true, hubAgentTemplates: ['group'] });
  const open = server('hub-agent', acl, GRANT);
  for (const name of LIST_TOOLS) {
    const res = await open._registeredTools[name].handler(
      { site_id: 's', drive_id: 'd', item_id: 'i' },
      {},
    );
    const text = JSON.stringify(res);
    assert.equal(res.isError, true, name);
    assert.match(text, /TENANT_ID/, name);
    assert.doesNotMatch(text, /switched off|not on the allowlist|named on this turn/, name);
  }
  const granted = await open._registeredTools.sharepoint_download_file.handler(
    { site_id: 's', drive_id: 'd', item_id: 'i' },
    {},
  );
  assert.match(JSON.stringify(granted), /TENANT_ID/);
  assert.doesNotMatch(JSON.stringify(granted), /named on this turn|media file the runner/);
  const other = await open._registeredTools.sharepoint_download_file.handler(
    { site_id: 's', drive_id: 'd', item_id: 'other' },
    {},
  );
  const otherText = JSON.stringify(other);
  assert.equal(other.isError, true);
  assert.match(otherText, /Hub agent \(Carlos\) for Casey/);
  assert.match(otherText, /named on this turn/);
  assert.doesNotMatch(otherText, /TENANT_ID|CLIENT_SECRET|Bearer/i);
  const unstamped = await server(
    'hub-agent',
    acl,
  )._registeredTools.sharepoint_download_file.handler(
    { site_id: 's', drive_id: 'd', item_id: 'i' },
    {},
  );
  assert.match(JSON.stringify(unstamped), /audit line Hub agent/);
  assert.doesNotMatch(JSON.stringify(unstamped), /TENANT_ID/);
  for (const name of TOOL_NAMES) {
    if (
      LIST_TOOLS.includes(name) ||
      name === 'sharepoint_download_file' ||
      name === 'sharepoint_create_site'
    )
      continue;
    const res = await open._registeredTools[name].handler({ site_id: 's', query: 'a' }, {});
    const text = JSON.stringify(res);
    assert.equal(res.isError, true, name);
    assert.match(text, /Hub agent \(Carlos\) for Casey/, name);
    assert.match(text, /not on the allowlist/, name);
    assert.doesNotMatch(text, /TENANT_ID|CLIENT_SECRET|Bearer/i, name);
  }
});

test('a named pair is still refused when the file is not a runner media type', () => {
  assert.equal(hubAgentFileNameRefusal('photo.png'), null);
  assert.match(hubAgentFileNameRefusal('notes.docx') ?? '', /media file/);
  assert.match(hubAgentFileNameRefusal('logo.svg') ?? '', /media file/);
  assert.match(hubAgentFileNameRefusal('readme.txt') ?? '', /media file/);
  assert.equal(hubAgentBytesRefusal('photo.png', 'image/png', PNG), null);
  assert.equal(hubAgentBytesRefusal('photo.png', 'application/octet-stream', PNG), null);
  assert.match(
    hubAgentBytesRefusal('photo.png', 'text/plain', Buffer.from('hello')) ?? '',
    /media file/,
  );
  assert.match(
    hubAgentBytesRefusal(
      'photo.png',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      Buffer.from('PK\u0003\u0004'),
    ) ?? '',
    /media file/,
  );
  assert.match(
    hubAgentBytesRefusal('notes.docx', 'application/octet-stream', PNG) ?? '',
    /media file/,
  );
});

test('a human download is not held to the hub-agent grant', async () => {
  const human = '00000000-0000-0000-0000-0000000000a1';
  const res = await server(human)._registeredTools.sharepoint_download_file.handler(
    { site_id: 's', drive_id: 'anywhere', item_id: 'secret' },
    {},
  );
  const text = JSON.stringify(res);
  assert.match(text, /TENANT_ID/);
  assert.doesNotMatch(text, /Hub agent|named on this turn/);
});

test('create_site still requires the existing site-create gate after the template allowlist', async () => {
  const acl = parseActorAcl({ hubAgent: true, hubAgentTemplates: ['group'] });
  const refused = await server('hub-agent', acl)._registeredTools.sharepoint_create_site.handler(
    { template: 'sts', confirm: true },
    {},
  );
  assert.match(JSON.stringify(refused), /approved template/);
  const gated = await server('hub-agent', acl)._registeredTools.sharepoint_create_site.handler(
    {
      template: 'team',
      confirm: true,
      display_name: 'Dev',
      name: 'alphadev',
      owner: 'owner@contoso.com',
    },
    {},
  );
  assert.match(JSON.stringify(gated), /SHAREPOINT_SITE_CREATE_ENABLED is not true/);
});
