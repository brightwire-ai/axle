/**
 * Internal-only sharing (src/sharing.ts) and the recycle-bin delete, through the registered MCP
 * tools with stubbed Graph: every recipient must be at an internal domain (exact or subdomain,
 * never a lookalike), one outside address refuses the whole call before any Graph request, a
 * tenant policy without internalDomains (or no policy file) fails closed naming the key, invites always require sign-in, and only a
 * direct internal user grant can be removed. sharepoint_delete_item needs the exact item name.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ACL_OFF, parseActorAcl } from '../actor-acl.js';
import { clearTokenCache } from '../graph.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { emailDomain, isInternalAddress } from '../sharing.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const realFetch = globalThis.fetch;
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type Call = { method: string; path: string; body: any };
let calls: Call[];

const PERMS: Record<string, unknown> = {
  'p-user': {
    id: 'p-user',
    roles: ['write'],
    grantedToV2: { user: { displayName: 'Ana', email: 'ana@contoso.com' } },
  },
  'p-inherited': {
    id: 'p-inherited',
    roles: ['read'],
    grantedToV2: { user: { displayName: 'Bo', email: 'bo@contoso.com' } },
    inheritedFrom: { id: 'parent' },
  },
  'p-owner': {
    id: 'p-owner',
    roles: ['owner'],
    grantedToV2: { siteUser: { displayName: 'Cy', loginName: 'i:0#.f|membership|cy@contoso.com' } },
  },
  'p-link': {
    id: 'p-link',
    roles: ['read'],
    link: { scope: 'organization', type: 'view', webUrl: 'https://x' },
  },
  'p-guest': {
    id: 'p-guest',
    roles: ['read'],
    grantedToV2: { user: { displayName: 'Ext', email: 'ext@partner.io' } },
  },
  'p-group': {
    id: 'p-group',
    roles: ['read'],
    grantedToV2: { siteGroup: { displayName: 'Firm Members' } },
  },
};

function tool(
  name: string,
  opts: { writes?: boolean; domains?: unknown; allowlist?: string } = {},
) {
  const env: Record<string, string> = {
    MSFT__ALPHA__TENANT_ID: 'tid',
    MSFT__ALPHA__CLIENT_ID: 'cid',
    MSFT__ALPHA__CLIENT_SECRET: 'sec',
  };
  const domains =
    opts.domains === undefined ? ['Contoso.com', '@contoso-legal.co.uk'] : opts.domains;
  // Internal domains come from the hub tenant policy (mcp.servers.sharepoint.tenantPolicy.<slug>); null = no policy file.
  const acl = domains ? parseActorAcl({ internalDomains: domains }) : ACL_OFF;
  if (opts.allowlist) env.MSFT__ALPHA__SITE_ALLOWLIST = opts.allowlist;
  const mcp = buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource(env)),
      sitePolicy: loadSharePointSitePolicy(
        opts.writes === false ? {} : { SHAREPOINT_WRITES_ENABLED: 'true' },
      ),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1024,
      maxUploadBytes: 1024,
    },
    { actor: null, acl },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  return async (args: Record<string, unknown>) => {
    const res = await mcp._registeredTools[name].handler(args, {});
    return { isError: res.isError === true, text: res.content[0].text as string };
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  clearTokenCache();
  calls = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    const method = (init.method ?? 'GET').toUpperCase();
    if (u.includes('login.microsoftonline.com'))
      return json(200, { access_token: 'tok', expires_in: 3600 });
    const path = decodeURIComponent(new URL(u).pathname + new URL(u).search).replace(
      /^\/v1\.0/,
      '',
    );
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (path === '/sites/S1')
      return json(200, { id: 'S1', webUrl: 'https://contoso.sharepoint.com/sites/firm' });
    if (path.startsWith('/drives/D1?')) {
      return json(200, {
        id: 'D1',
        driveType: 'documentLibrary',
        sharePointIds: {
          siteId: 'c',
          webId: 'w',
          siteUrl: 'https://contoso.sharepoint.com/sites/firm',
        },
      });
    }
    if (path === '/drives/D1/items/F1' && method === 'GET')
      return json(200, { id: 'F1', name: 'Plan.docx', file: {} });
    if (path === '/drives/D1/items/F1' && method === 'DELETE')
      return new Response(null, { status: 204 });
    if (path === '/drives/D1/items/F1/invite') {
      return json(200, {
        value: body.recipients.map((r: { email: string }, i: number) => ({
          id: `new-${i}`,
          roles: body.roles,
          grantedToV2: { user: { displayName: r.email, email: r.email } },
        })),
      });
    }
    if (path === '/drives/D1/items/F1/permissions')
      return json(200, { value: Object.values(PERMS) });
    const one = /^\/drives\/D1\/items\/F1\/permissions\/(.+)$/.exec(path);
    if (one && method === 'GET')
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      return PERMS[one[1]!] ? json(200, PERMS[one[1]!]) : json(404, { error: { message: 'nope' } });
    if (one && method === 'DELETE') return new Response(null, { status: 204 });
    return json(404, { error: { message: `unmocked ${method} ${path}` } });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const F = { site_id: 'S1', drive_id: 'D1', item_id: 'F1' };
const graphWrites = () => calls.filter((c) => c.method !== 'GET');

describe('internal domains', () => {
  it('matches exact domains and subdomains only', () => {
    const d = ['contoso.com'];
    assert.equal(isInternalAddress('Ana@CONTOSO.com', d), true);
    assert.equal(isInternalAddress('ana@eu.contoso.com', d), true);
    for (const bad of [
      'ana@contoso.com.evil.io',
      'ana@evilcontoso.com',
      'ana@contoso.co',
      'ana@cοntoso.com',
      'contoso.com',
      'a@b@contoso.com',
    ]) {
      assert.equal(isInternalAddress(bad, d), false, bad);
    }
    assert.equal(emailDomain('x@Sub.Contoso.com.'), 'sub.contoso.com');
  });
});

describe('sharepoint_share_internal', () => {
  it('invites internal people with sign-in required, no invitation email by default', async () => {
    const r = await tool('sharepoint_share_internal')({
      ...F,
      recipients: [
        'ana@contoso.com',
        'Ben@EU.Contoso.com',
        'ana@contoso.com',
        'cy@contoso-legal.co.uk',
      ],
      role: 'write',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(
      r.text,
      /shared Plan\.docx with 3 people \(write, sign-in required, no email sent\)/,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const invite = calls.find((c) => c.path.endsWith('/invite'))!;
    assert.deepEqual(invite.body, {
      recipients: [
        { email: 'ana@contoso.com' },
        { email: 'Ben@EU.Contoso.com' },
        { email: 'cy@contoso-legal.co.uk' },
      ],
      requireSignIn: true,
      sendInvitation: false,
      roles: ['write'],
    });
    assert.equal(
      calls.some((c) => c.path.includes('createLink')),
      false,
      'never a sharing link',
    );
  });

  it('send_invitation passes the message; role defaults to read', async () => {
    await tool('sharepoint_share_internal')({
      ...F,
      recipients: ['ana@contoso.com'],
      send_invitation: true,
      message: 'For review',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const invite = calls.find((c) => c.path.endsWith('/invite'))!;
    assert.equal(invite.body.sendInvitation, true);
    assert.equal(invite.body.message, 'For review');
    assert.deepEqual(invite.body.roles, ['read']);
  });

  it('an external address refuses the whole list before any Graph call (atomic)', async () => {
    const r = await tool('sharepoint_share_internal')({
      ...F,
      recipients: ['ana@contoso.com', 'x@partner.io'],
    });
    assert.equal(r.isError, true);
    assert.match(
      r.text,
      /internal only: 1 of 2 recipients are outside contoso\.com, contoso-legal\.co\.uk \(x@partner\.io\)\. Nothing was shared/,
    );
    assert.deepEqual(calls, [], 'no item read, no invite');
  });

  it('lookalike domains are external', async () => {
    for (const addr of [
      'ana@contoso.com.evil.io',
      'ana@evilcontoso.com',
      'ana@contoso-legal.co.uk.attacker.net',
      'ana@cоntoso.com',
    ]) {
      const r = await tool('sharepoint_share_internal')({ ...F, recipients: [addr] });
      assert.equal(r.isError, true, addr);
      assert.match(r.text, /Sharing is internal only/, addr);
    }
    assert.deepEqual(graphWrites(), []);
  });

  it('no policy file, or a policy without internalDomains, fails closed naming the tenant policy key', async () => {
    for (const domains of [null, []]) {
      const r = await tool('sharepoint_share_internal', { domains })({
        ...F,
        recipients: ['ana@contoso.com'],
      });
      assert.equal(r.isError, true);
      assert.match(r.text, /mcp\.servers\.sharepoint\.tenantPolicy\.alpha\.internalDomains/);
      const rm = await tool('sharepoint_remove_permission', { domains })({
        ...F,
        permission_id: 'p-user',
        confirm_email: 'ana@contoso.com',
      });
      assert.match(rm.text, /mcp\.servers\.sharepoint\.tenantPolicy\.alpha\.internalDomains/);
    }
    assert.deepEqual(calls, []);
  });

  it('a bad internalDomains entry refuses share and remove naming the entry and key, and leaves reads working', async () => {
    const domains = ['contoso.com', 'not a domain'];
    const r = await tool('sharepoint_share_internal', { domains })({
      ...F,
      recipients: ['ana@contoso.com'],
    });
    assert.equal(r.isError, true);
    assert.match(
      r.text,
      /internalDomains entry "not a domain" is not a domain name in mcp\.servers\.sharepoint\.tenantPolicy\.alpha\.internalDomains/,
    );
    const rm = await tool('sharepoint_remove_permission', { domains })({
      ...F,
      permission_id: 'p-user',
      confirm_email: 'ana@contoso.com',
    });
    assert.match(rm.text, /"not a domain"/);
    assert.equal(calls.length, 0, 'no Graph call for the refused writes');
    const list = await tool('sharepoint_list_permissions', { domains })(F);
    assert.equal(list.isError, false, list.text);
    assert.match(list.text, /6 permissions/);
    const item = await tool('sharepoint_get_item', { domains })(F);
    assert.equal(item.isError, false, item.text);
    assert.match(item.text, /Plan\.docx/);
    const who = await tool('sharepoint_whoami', { domains })({});
    assert.match(who.text, /internalDomains: \(off — internalDomains entry "not a domain"/);
  });

  it('whoami and status show the domains from the tenant policy', async () => {
    const who = await tool('sharepoint_whoami')({});
    assert.match(who.text, /internalDomains: contoso\.com, contoso-legal\.co\.uk/);
    const none = await tool('sharepoint_whoami', { domains: null })({});
    assert.match(
      none.text,
      /internalDomains: \(none — internal sharing refused; set mcp\.servers\.sharepoint\.tenantPolicy\.alpha\.internalDomains\)/,
    );
    const status = JSON.parse((await tool('sharepoint_status')({})).text);
    assert.deepEqual(status.internalDomains, ['contoso.com', 'contoso-legal.co.uk']);
  });

  it('refused when writes are disabled, and outside the site allowlist', async () => {
    const off = await tool('sharepoint_share_internal', { writes: false })({
      ...F,
      recipients: ['ana@contoso.com'],
    });
    assert.equal(off.isError, true);
    assert.match(off.text, /SHAREPOINT_WRITES_ENABLED/);
    assert.equal(calls.length, 0);
    const foreign = await tool('sharepoint_share_internal', {
      allowlist: 'contoso.sharepoint.com:/sites/other',
    })({ ...F, recipients: ['ana@contoso.com'] });
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /not on allowlist/);
    assert.equal(
      calls.some((c) => c.path.includes('/items/')),
      false,
    );
  });
});

describe('sharepoint_list_permissions / sharepoint_remove_permission', () => {
  it('lists users, links, groups and inherited access', async () => {
    const r = await tool('sharepoint_list_permissions')(F);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /6 permissions/);
    assert.match(r.text, /• user Ana <ana@contoso\.com> roles=write direct id=p-user/);
    assert.match(r.text, /• user Bo <bo@contoso\.com> roles=read inherited id=p-inherited/);
    assert.match(r.text, /• link organization view link roles=read direct id=p-link/);
    assert.match(r.text, /• group Firm Members/);
    assert.match(r.text, /• user Cy <cy@contoso\.com> roles=owner/);
  });

  it('removes a direct internal user grant when confirm_email matches', async () => {
    const r = await tool('sharepoint_remove_permission')({
      ...F,
      permission_id: 'p-user',
      confirm_email: 'ANA@contoso.com',
    });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      graphWrites().map((c) => `${c.method} ${c.path}`),
      ['DELETE /drives/D1/items/F1/permissions/p-user'],
    );
  });

  for (const [id, why] of [
    ['p-inherited', /inherited/],
    ['p-owner', /owner access is never removed/],
    ['p-link', /this is a link grant/],
    ['p-group', /this is a group grant/],
    ['p-guest', /not to an internal address/],
  ] as const) {
    it(`refuses ${id}`, async () => {
      const r = await tool('sharepoint_remove_permission')({
        ...F,
        permission_id: id,
        confirm_email: 'ana@contoso.com',
      });
      assert.equal(r.isError, true);
      assert.match(r.text, why);
      assert.deepEqual(graphWrites(), []);
    });
  }

  it('refuses a confirm_email mismatch and a closed kill switch', async () => {
    const r = await tool('sharepoint_remove_permission')({
      ...F,
      permission_id: 'p-user',
      confirm_email: 'bo@contoso.com',
    });
    assert.match(r.text, /confirm_email mismatch/);
    const off = await tool('sharepoint_remove_permission', { writes: false })({
      ...F,
      permission_id: 'p-user',
      confirm_email: 'ana@contoso.com',
    });
    assert.match(off.text, /SHAREPOINT_WRITES_ENABLED/);
    assert.deepEqual(graphWrites(), []);
  });
});

describe('sharepoint_delete_item (recycle bin)', () => {
  it('deletes when confirm_name equals the item name', async () => {
    const r = await tool('sharepoint_delete_item')({ ...F, confirm_name: 'Plan.docx' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /recycled/);
    assert.deepEqual(
      graphWrites().map((c) => c.method),
      ['DELETE'],
    );
  });

  it('refuses a confirm_name mismatch or an empty one without deleting', async () => {
    for (const confirm of ['plan.docx', 'Other.docx', '  ']) {
      const r = await tool('sharepoint_delete_item')({ ...F, confirm_name: confirm });
      assert.equal(r.isError, true, confirm);
      assert.match(r.text, /confirm_name/);
    }
    assert.deepEqual(graphWrites(), []);
  });

  it('refused when writes are disabled', async () => {
    const r = await tool('sharepoint_delete_item', { writes: false })({
      ...F,
      confirm_name: 'Plan.docx',
    });
    assert.match(r.text, /SHAREPOINT_WRITES_ENABLED/);
    assert.deepEqual(calls, []);
  });
});
