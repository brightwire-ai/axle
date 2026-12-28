import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import {
  buildCloudShellScript,
  diffAppPermissions,
  GRAPH_APP_ID,
  GraphPermissions,
  PERMISSION_CATALOG,
} from '../src/graph-permissions.js';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const GRAPH_SP_ID = '22222222-2222-2222-2222-222222222222';
const BOT_APP_ID = '33333333-3333-3333-3333-333333333333';
const BOT_SP_ID = '44444444-4444-4444-4444-444444444444';
const BROKER_APP_ID = '55555555-5555-5555-5555-555555555555';
const BROKER_SP_ID = '66666666-6666-6666-6666-666666666666';
const MAIL_APP_ID = '77777777-7777-7777-7777-777777777777';
const MAIL_SP_ID = '88888888-8888-8888-8888-888888888888';
const SHA = 'a'.repeat(40);

const SAMPLE_YAML = `
schemaVersion: 1
tenantId: ${TENANT_ID}
adminConsentEnabled: false
apps:
  - key: hub-bot
    displayName: Axle hub bot
    appId: ${BOT_APP_ID}
    servicePrincipalObjectId: ${BOT_SP_ID}
    applicationRoles:
      - name: Team.ReadBasic.All
        id: 2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e
      - name: Channel.ReadBasic.All
        id: 59a6b24b-4225-4393-8165-ebaec5f55d7a
      - name: ChannelMessage.Read.All
        id: 7b2449af-6ccd-4f4d-9f78-e550c193f0d1
    delegatedScopes: []
    followUps: []
  - key: hub-broker
    displayName: Axle sign-in (hub)
    appId: ${BROKER_APP_ID}
    servicePrincipalObjectId: ${BROKER_SP_ID}
    applicationRoles: []
    delegatedScopes:
      - name: openid
        id: 37f7f235-527c-4136-accd-4a02d197296e
      - name: User.Read
        id: e1fe6dd8-ba31-4d61-89e7-88639da4683d
    followUps: []
  - key: acme/mail
    tenant: acme
    displayName: Axle site forms mail (acme)
    appId: ${MAIL_APP_ID}
    servicePrincipalObjectId: ${MAIL_SP_ID}
    applicationRoles: []
    delegatedScopes: []
    followUps:
      - kind: exchange-rbac
        name: Mail.Send
`;

function fakeGraphClient({
  rolesBySp = {},
  scopesBySp = {},
  status = 200,
  credentialPresent = true,
} = {}) {
  const calls = [];
  return {
    credentialPresent,
    graphUrl: 'https://graph.microsoft.com/v1.0',
    calls,
    async graph(path) {
      calls.push(path);
      if (status !== 200) return { ok: false, status, reason: `HTTP ${status}` };
      if (path.startsWith('/servicePrincipals?$filter=')) {
        return { ok: true, status: 200, body: { value: [{ id: GRAPH_SP_ID }] } };
      }
      const roleMatch = /^\/servicePrincipals\/([^/]+)\/appRoleAssignments/.exec(path);
      if (roleMatch) {
        return { ok: true, status: 200, body: { value: rolesBySp[roleMatch[1]] || [] } };
      }
      const scopeMatch = /^\/oauth2PermissionGrants\?\$filter=/.exec(path);
      if (scopeMatch) {
        const decoded = decodeURIComponent(path);
        const spMatch = /clientId eq '([^']+)'/.exec(decoded);
        return { ok: true, status: 200, body: { value: scopesBySp[spMatch?.[1]] || [] } };
      }
      return { ok: false, status: 404, reason: 'unexpected path' };
    },
  };
}

test('catalog parity: every runtime permission in entra_consent_catalog.json has a matching id in PERMISSION_CATALOG', () => {
  const catalogPath = new URL('../../../tools/azure/entra_consent_catalog.json', import.meta.url);
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  for (const [key, entry] of Object.entries(catalog.permissions)) {
    if (
      key === 'delegated:Application.Read.All' ||
      key === 'delegated:DelegatedPermissionGrant.Read.All'
    )
      continue;
    assert.ok(PERMISSION_CATALOG[key], `missing ${key} in PERMISSION_CATALOG`);
    assert.equal(
      PERMISSION_CATALOG[key].id.toLowerCase(),
      entry.permissionId.toLowerCase(),
      `permission id drift on ${key}`,
    );
  }
});

test('clean install, partial consent, extra grants, and per-user delegated grants diff cleanly', async () => {
  const files = { 'hub/graph-permissions.yaml': SAMPLE_YAML };
  const github = {
    headSha: async () => SHA,
    getFile: async (_repo, path) => (files[path] ? { text: files[path], sha: 'blob' } : null),
  };

  // 1. Clean install: nothing granted yet
  const cleanClient = fakeGraphClient();
  const gpClean = new GraphPermissions({
    github,
    graphClient: cleanClient,
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });
  const clean = await gpClean.read('hub');
  assert.equal(clean.configured, true);
  assert.equal(clean.liveStatus, 'checked');
  assert.equal(clean.totals.missing, 5);
  assert.equal(clean.totals.granted, 0);
  assert.equal(clean.totals.followUps, 1);
  assert.equal(clean.apps[0].status, 'missing');
  assert.equal(clean.apps[2].status, 'follow_up_only');
  assert.equal(clean.apps[2].cloudShellScript, '');
  // Verify read-only GETs only (all calls are read paths)
  assert.ok(
    cleanClient.calls.every(
      (p) => p.startsWith('/servicePrincipals') || p.startsWith('/oauth2PermissionGrants'),
    ),
  );

  // 2. Partial consent + unexpected role + per-user Principal delegated grant
  const partialClient = fakeGraphClient({
    rolesBySp: {
      [BOT_SP_ID]: [
        { appRoleId: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e', resourceId: GRAPH_SP_ID },
        // Unexpected extra role (Chat.Read.All)
        { appRoleId: '6b7d71aa-70aa-4810-a8d9-5d9fb2830017', resourceId: GRAPH_SP_ID },
      ],
    },
    scopesBySp: {
      [BROKER_SP_ID]: [
        { resourceId: GRAPH_SP_ID, consentType: 'AllPrincipals', scope: 'openid' },
        { resourceId: GRAPH_SP_ID, consentType: 'Principal', scope: 'User.Read' },
      ],
    },
  });
  const gpPartial = new GraphPermissions({
    github,
    graphClient: partialClient,
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });
  const partial = await gpPartial.read('hub');
  const bot = partial.apps.find((a) => a.key === 'hub-bot');
  const broker = partial.apps.find((a) => a.key === 'hub-broker');
  assert.equal(bot.counts.granted, 1);
  assert.equal(bot.counts.missing, 2);
  assert.equal(bot.counts.extra, 1);
  assert.equal(bot.extra[0].name, 'Chat.Read.All');
  // Per-user Principal grant must NOT count as tenant-wide admin consent, and must be flagged as extra
  assert.equal(broker.counts.granted, 1);
  assert.equal(broker.counts.missing, 1);
  assert.equal(broker.delegatedScopes.find((s) => s.name === 'User.Read').status, 'missing');
  assert.equal(broker.counts.extra, 1);
  assert.equal(broker.extra[0].consentType, 'Principal');

  // 3. Second run: everything granted -> 0 missing
  const greenClient = fakeGraphClient({
    rolesBySp: {
      [BOT_SP_ID]: [
        { appRoleId: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e', resourceId: GRAPH_SP_ID },
        { appRoleId: '59a6b24b-4225-4393-8165-ebaec5f55d7a', resourceId: GRAPH_SP_ID },
        { appRoleId: '7b2449af-6ccd-4f4d-9f78-e550c193f0d1', resourceId: GRAPH_SP_ID },
      ],
    },
    scopesBySp: {
      [BROKER_SP_ID]: [
        { resourceId: GRAPH_SP_ID, consentType: 'AllPrincipals', scope: 'openid User.Read' },
      ],
    },
  });
  const gpGreen = new GraphPermissions({
    github,
    graphClient: greenClient,
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });
  const green = await gpGreen.read('hub');
  assert.equal(green.totals.missing, 0);
  assert.equal(green.totals.granted, 5);
  assert.equal(green.apps[0].status, 'ok');
  assert.equal(green.apps[1].status, 'ok');
});

test('insufficient privileges (403) degrades gracefully and still returns script', async () => {
  const files = { 'hub/graph-permissions.yaml': SAMPLE_YAML };
  const github = {
    headSha: async () => SHA,
    getFile: async (_repo, path) => (files[path] ? { text: files[path], sha: 'blob' } : null),
  };
  const gp = new GraphPermissions({
    github,
    graphClient: fakeGraphClient({ status: 403 }),
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });
  const res = await gp.read('hub');
  assert.equal(res.configured, true);
  assert.equal(res.liveStatus, 'insufficient_privileges');
  assert.match(res.liveNotice, /Application\.Read\.All/);
  assert.equal(res.apps[0].status, 'unchecked');
  assert.ok(res.cloudShellScript.includes(TENANT_ID));
});

test('Cloud Shell script validates tenant, confirms before apply, is valid Bash, omits secrets & Mail.Send', () => {
  const script = buildCloudShellScript({
    tenantId: TENANT_ID,
    adminConsentEnabled: false,
    apps: [
      {
        key: 'hub-bot',
        displayName: 'Axle hub bot',
        appId: BOT_APP_ID,
        servicePrincipalObjectId: BOT_SP_ID,
        applicationRoles: [
          { name: 'Team.ReadBasic.All', id: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e' },
        ],
        delegatedScopes: [],
        followUps: [{ kind: 'exchange-rbac', name: 'Mail.Send' }],
      },
      {
        key: 'hub-broker',
        displayName: 'Axle sign-in (hub)',
        appId: BROKER_APP_ID,
        servicePrincipalObjectId: BROKER_SP_ID,
        applicationRoles: [],
        delegatedScopes: [{ name: 'User.Read', id: 'e1fe6dd8-ba31-4d61-89e7-88639da4683d' }],
        followUps: [],
      },
    ],
  });
  assert.ok(script.includes(`EXPECTED_TENANT_ID='${TENANT_ID}'`));
  assert.ok(script.includes(`GRAPH_APP_ID='${GRAPH_APP_ID}'`));
  assert.ok(script.includes('Apply these Microsoft Graph permission additions? [y/N]'));
  assert.ok(script.includes('az ad app permission add'));
  assert.ok(script.includes('/appRoleAssignments'));
  assert.ok(script.includes('/oauth2PermissionGrants'));
  assert.ok(script.includes('m365-post-consent.ps1'));
  assert.ok(!script.includes('Authorization: Bearer'));
  assert.ok(!script.includes('b633e1c5-b582-4048-a93e-9f11b44c7e96')); // Mail.Send id never in Graph apply
  // Syntax check with bash -n
  execFileSync('bash', ['-n'], { input: script, encoding: 'utf8' });

  // Rejects non-GUID tenantId
  assert.equal(buildCloudShellScript({ tenantId: 'not-a-guid; rm -rf /', apps: [] }), '');
});

test('diffAppPermissions flags non-Graph role grants separately', () => {
  const diff = diffAppPermissions(
    {
      key: 'hub-bot',
      tenant: null,
      displayName: 'Hub bot',
      appId: BOT_APP_ID,
      servicePrincipalObjectId: BOT_SP_ID,
      applicationRoles: [
        {
          name: 'Team.ReadBasic.All',
          id: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e',
          type: 'application',
          purpose: 'test',
          scope: 'tenant',
          operatorRole: 'admin',
        },
      ],
      delegatedScopes: [],
      followUps: [],
    },
    {
      graphSpId: GRAPH_SP_ID,
      appRoleAssignments: [
        { appRoleId: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e', resourceId: GRAPH_SP_ID },
        {
          appRoleId: '99999999-9999-9999-9999-999999999999',
          resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        },
      ],
      oauth2PermissionGrants: [],
    },
  );
  assert.equal(diff.status, 'extra');
  assert.equal(diff.counts.missing, 0);
  assert.equal(diff.counts.extra, 1);
  assert.match(diff.extra[0].reason, /non-Graph/);
});

test('HTTP route: tenant isolation, HUMAN_ROUTES registration, and 503 when disabled', async () => {
  assert.equal(HUMAN_ROUTES['GET /api/tenants/:slug/integrations/microsoft-permissions'], 'tenant');

  const acmeTok = mintTenantToken('acme');
  const otherTok = mintTenantToken('other');
  const byHash = new Map([
    [acmeTok.hash, { slug: 'acme' }],
    [otherTok.hash, { slug: 'other' }],
  ]);
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const files = {
    'spokes/acme/graph-permissions.yaml': `
schemaVersion: 1
tenantId: ${TENANT_ID}
adminConsentEnabled: false
apps:
  - key: acme/bot
    tenant: acme
    displayName: Axle Teams bot (acme)
    appId: ${BOT_APP_ID}
    servicePrincipalObjectId: ${BOT_SP_ID}
    applicationRoles:
      - name: ChannelMessage.Read.All
        id: 7b2449af-6ccd-4f4d-9f78-e550c193f0d1
    delegatedScopes: []
    followUps: []
`,
  };
  const gp = new GraphPermissions({
    github: {
      headSha: async () => SHA,
      getFile: async (_repo, path) => (files[path] ? { text: files[path], sha: 'blob' } : null),
    },
    graphClient: fakeGraphClient(),
    fleet: { repo: 'org/fleet', base: 'main' },
    hub: { slug: 'hub' },
  });

  const serve = async (graphPermissions) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: { append: async () => {}, list: async () => [] },
      breakglass: {},
      graphPermissions,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({
          hubToken: 'H'.repeat(48),
          lookupTenantToken: async (h) => byHash.get(h) || null,
        }),
        readiness: async () => true,
      }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, base: `http://127.0.0.1:${server.address().port}` };
  };

  const { server, base } = await serve(gp);
  try {
    const ok = await fetch(`${base}/api/tenants/acme/integrations/microsoft-permissions`, {
      headers: { authorization: `Bearer ${acmeTok.token}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.configured, true);
    assert.equal(body.scope, 'spoke');
    assert.equal(body.apps.length, 1);
    assert.equal(body.apps[0].key, 'acme/bot');

    const cross = await fetch(`${base}/api/tenants/acme/integrations/microsoft-permissions`, {
      headers: { authorization: `Bearer ${otherTok.token}` },
    });
    assert.equal(cross.status, 403);
  } finally {
    server.close();
  }

  const off = await serve(null);
  try {
    const res = await fetch(`${off.base}/api/tenants/acme/integrations/microsoft-permissions`, {
      headers: { authorization: `Bearer ${acmeTok.token}` },
    });
    assert.equal(res.status, 503);
  } finally {
    off.server.close();
  }
});
