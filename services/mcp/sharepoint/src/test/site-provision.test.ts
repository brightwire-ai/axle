/**
 * Site provisioning: default-off flag, tenant opt-in, prefix enforcement, owner/member
 * allowlists, communication and sts templates, and no site deletion.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ACL_OFF, loadActorAcl, parseActorAcl } from '../actor-acl.js';
import {
  classifyProvisionStatusUrl,
  clearTokenCache,
  createSite,
  createTemplatedSite,
} from '../graph.js';
import { loadSharePointSitePolicy, SafetyError } from '../policy.js';
import { createApp } from '../server.js';
import {
  describeSiteCreate,
  readSiteProvision,
  siteCreateGateMessage,
  validateSiteProvisionArgs,
} from '../site-provision.js';
import type { TenantCreds } from '../tenants.js';

const OWNER = 'owner@contoso.com';
const MEMBER = 'member@contoso.com';
const GUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const hub = { siteNamePrefix: '', siteTemplates: ['group', 'communication', 'sts'] };

function acl(over: Record<string, unknown> = {}) {
  return parseActorAcl({
    siteCreate: true,
    siteNamePrefix: 'ec',
    siteTemplates: ['group', 'communication', 'sts'],
    siteOwners: [OWNER, GUID],
    siteMembers: [MEMBER],
    sharePointHost: 'contoso.sharepoint.com',
    ...over,
  });
}

const baseArgs = {
  display_name: 'Matter',
  name: 'ecmatter1',
  owner: OWNER,
  confirm: true as const,
};

describe('site provision policy parse', () => {
  it('defaults site creation off and does not change the other policy', () => {
    const p = parseActorAcl({ internalDomains: ['contoso.com'] });
    assert.equal(p.siteCreate, false);
    assert.deepEqual(p.siteTemplates, []);
    assert.deepEqual(p.siteOwners, []);
    assert.equal(p.siteProvisionError, undefined);
    assert.deepEqual({ ...p, internalDomains: [] }, ACL_OFF);
  });

  it('a bad allowlist turns only site creation off', () => {
    const p = parseActorAcl({
      actorAcl: true,
      internalDomains: ['contoso.com'],
      siteOwners: ['not a person'],
    });
    assert.equal(p.enabled, true);
    assert.equal(p.siteCreate, false);
    assert.deepEqual(p.internalDomains, ['contoso.com']);
    assert.match(p.siteProvisionError ?? '', /siteOwners entry/);
    assert.equal(p.error, undefined);
  });

  it('siteCreate true without a prefix or an owner is not enabled', () => {
    assert.match(
      readSiteProvision({ siteCreate: true, siteOwners: [OWNER] }).siteProvisionError ?? '',
      /siteNamePrefix is required/,
    );
    assert.match(
      readSiteProvision({ siteCreate: true, siteNamePrefix: 'ec' }).siteProvisionError ?? '',
      /siteOwners must list/,
    );
    assert.match(
      readSiteProvision({ siteCreate: true, siteNamePrefix: 'ec-x', siteOwners: [OWNER] })
        .siteProvisionError ?? '',
      /\[a-z0-9\]/,
    );
    const comm = readSiteProvision({
      siteCreate: true,
      siteNamePrefix: 'ec',
      siteOwners: [OWNER],
      siteTemplates: ['communication'],
    });
    assert.match(comm.siteProvisionError ?? '', /sharePointHost is required/);
    assert.equal(comm.siteCreate, false);
  });

  it('normalizes templates, people and host, and keeps an unknown key failing the file', () => {
    const p = parseActorAcl({
      siteCreate: true,
      siteNamePrefix: 'EC',
      siteTemplates: ['team', 'communication', 'group'],
      siteOwners: [` ${OWNER.toUpperCase()} `, GUID.toUpperCase()],
      siteMembers: [MEMBER],
      sharePointHost: 'Contoso.SharePoint.com.',
    });
    assert.equal(p.siteCreate, true);
    assert.equal(p.siteNamePrefix, 'ec');
    assert.deepEqual(p.siteTemplates, ['group', 'communication']);
    assert.deepEqual(p.siteOwners, [OWNER, GUID]);
    assert.equal(p.sharePointHost, 'contoso.sharepoint.com');
    assert.throws(() => parseActorAcl({ siteDelete: true }), /unknown key/);
  });

  it('loadSharePointSitePolicy keeps the hub flag off unless it is exactly true', () => {
    assert.equal(loadSharePointSitePolicy({}).siteCreateEnabled, false);
    assert.equal(
      loadSharePointSitePolicy({ SHAREPOINT_SITE_CREATE_ENABLED: 'TRUE' }).siteCreateEnabled,
      false,
    );
    assert.equal(
      loadSharePointSitePolicy({ SHAREPOINT_SITE_CREATE_ENABLED: 'true' }).siteCreateEnabled,
      true,
    );
    assert.equal(
      loadSharePointSitePolicy({ SHAREPOINT_WRITES_ENABLED: 'true' }).siteCreateEnabled,
      false,
    );
  });
});

describe('siteCreateGateMessage', () => {
  const on = acl();
  it('refuses when the hub flag is off, even if the tenant opted in', () => {
    assert.match(
      siteCreateGateMessage(false, on, 'tenant-d') ?? '',
      /SHAREPOINT_SITE_CREATE_ENABLED is not true/,
    );
  });
  it('refuses a tenant that did not opt in, and a bad policy, once the hub flag is on', () => {
    assert.match(siteCreateGateMessage(true, ACL_OFF, 'tenant-d') ?? '', /siteCreate is not true/);
    const bad = parseActorAcl({ siteCreate: true, siteNamePrefix: 'ec' });
    assert.match(siteCreateGateMessage(true, bad, 'tenant-d') ?? '', /siteOwners must list/);
  });
  it('allows only when both switches are on', () => {
    assert.equal(siteCreateGateMessage(true, on, 'tenant-d'), null);
    assert.match(describeSiteCreate(true, on, 'tenant-d'), /^allowed \(prefix ec/);
  });
});

describe('validateSiteProvisionArgs', () => {
  const policy = acl();

  it('requires confirm and does not rewrite a name that misses the prefix', () => {
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, confirm: false }, hub, policy),
      /confirm must be true/,
    );
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, confirm: undefined }, hub, policy),
      /confirm must be true/,
    );
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, name: 'matter1' }, hub, policy),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /must start with the tenant siteNamePrefix 'ec'/);
        assert.match((e as Error).message, /not rewritten/);
        return true;
      },
    );
  });

  it('refuses an owner or member who is not on the allowlist, before any directory lookup', () => {
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, owner: 'outsider@contoso.com' }, hub, policy),
      /siteOwners allowlist/,
    );
    assert.throws(
      () =>
        validateSiteProvisionArgs({ ...baseArgs, members: ['outsider@contoso.com'] }, hub, policy),
      /siteMembers allowlist/,
    );
    const noMembers = acl({ siteMembers: undefined });
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, members: [MEMBER] }, hub, noMembers),
      /siteMembers allowlist/,
    );
  });

  it('allows an allowlisted owner and member, and a group-site object id', () => {
    const v = validateSiteProvisionArgs(
      { ...baseArgs, members: [MEMBER], owners: [OWNER] },
      hub,
      policy,
    );
    assert.equal(v.template, 'group');
    assert.deepEqual(v.owners, [OWNER]);
    assert.deepEqual(v.members, [MEMBER]);
    const byId = validateSiteProvisionArgs(
      { ...baseArgs, owner: GUID, template: 'team' },
      hub,
      policy,
    );
    assert.equal(byId.template, 'group');
    assert.equal(byId.owner, GUID);
  });

  it('allows communication and sts only when both allowlists include them, and requires a UPN owner', () => {
    const comm = validateSiteProvisionArgs(
      { ...baseArgs, template: 'communication', members: [MEMBER] },
      hub,
      policy,
    );
    assert.equal(comm.template, 'communication');
    assert.equal(comm.sharePointHost, 'contoso.sharepoint.com');
    const sts = validateSiteProvisionArgs({ ...baseArgs, template: 'sts' }, hub, policy);
    assert.equal(sts.template, 'sts');
    assert.throws(
      () =>
        validateSiteProvisionArgs(
          { ...baseArgs, template: 'communication' },
          { ...hub, siteTemplates: ['group'] },
          policy,
        ),
      /not enabled hub-wide/,
    );
    const groupOnly = acl({ siteTemplates: ['group'] });
    assert.throws(
      () => validateSiteProvisionArgs({ ...baseArgs, template: 'communication' }, hub, groupOnly),
      /not in this tenant's siteTemplates/,
    );
    assert.throws(
      () =>
        validateSiteProvisionArgs(
          { ...baseArgs, owner: GUID, template: 'sitepagepublishing' },
          hub,
          policy,
        ),
      /must be a UPN/,
    );
  });
});

describe('createSite and createTemplatedSite never delete (stubbed Graph)', () => {
  const creds: TenantCreds = {
    slug: 'alpha',
    tenantId: 'tid',
    clientId: 'cid',
    clientSecret: 'sec-test-not-real',
    siteAllowlist: [],
  };
  const originalFetch = globalThis.fetch;
  let calls: {
    url: string;
    method: string;
    body?: string;
    auth: string | null;
    redirect?: string;
  }[] = [];
  let denySharePointToken = false;

  const sts = {
    displayName: 'Matter',
    name: 'ecmatter1',
    owner: OWNER,
    owners: [OWNER],
    members: [] as string[],
    visibility: 'Private' as const,
    template: 'sts' as const,
    sharePointHost: 'contoso.sharepoint.com',
  };

  beforeEach(() => {
    clearTokenCache();
    calls = [];
    denySharePointToken = false;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  function json(status: number, body: unknown, headers?: Record<string, string>): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }

  function install(
    handler: (url: string, method: string, body: string | undefined) => Response,
  ): void {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method,
        body,
        auth: headers.get('authorization'),
        redirect: init?.redirect,
      });
      if (method === 'DELETE') throw new Error(`site provisioning must not DELETE ${url}`);
      if (url.includes('login.microsoftonline.com')) {
        const scope = new URLSearchParams(body ?? '').get('scope') ?? '';
        if (denySharePointToken && scope.includes('sharepoint.com'))
          return new Response('secret-provider-body', { status: 401 });
        const access = scope.includes('sharepoint.com') ? 'sp-tok' : 'graph-tok';
        return json(200, { access_token: access, expires_in: 3600 });
      }
      return handler(url, method, body);
    }) as typeof fetch;
  }

  it('binds group members after the site exists and does not delete the group when a member add fails', async () => {
    install((url, method, body) => {
      if (method === 'POST' && url.endsWith('/v1.0/groups')) {
        const parsed = JSON.parse(body ?? '{}');
        assert.deepEqual(parsed['owners@odata.bind'], [
          `https://graph.microsoft.com/v1.0/users/${GUID}`,
        ]);
        assert.equal(parsed.mailNickname, 'ecmatter1');
        return json(201, { id: 'g1', displayName: 'Matter' });
      }
      if (url.includes('/users/')) {
        const who = decodeURIComponent(url);
        return json(200, { id: who.includes(MEMBER) ? 'member-guid' : GUID });
      }
      if (url.includes('/groups/g1/sites/root'))
        return json(200, {
          id: 'site-g',
          webUrl: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      if (url.includes('/groups/g1?') || url.endsWith('/groups/g1')) return json(200, { id: 'g1' });
      if (method === 'POST' && url.includes('/groups/g1/members/$ref'))
        return new Response('no', { status: 403 });
      if (url.includes('/sites/contoso.sharepoint.com:')) return json(200, { id: 'site-g' });
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });

    const result = await createSite(
      creds,
      {
        displayName: 'Matter',
        name: 'ecmatter1',
        owner: OWNER,
        owners: [OWNER],
        members: [MEMBER],
        visibility: 'Private',
        template: 'group',
      },
      { timeoutMs: 2_000, sleepMs: 1 },
    );
    assert.equal(result.siteId, 'site-g');
    assert.match(result.membershipNotes?.join('\n') ?? '', /was not added/);
    assert.match(result.membershipNotes?.join('\n') ?? '', /was not deleted/);
    assert.ok(calls.some((c) => c.method === 'POST' && c.url.includes('/members/$ref')));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('POSTs a communication site to Graph beta and grants members without deleting', async () => {
    install((url, method, body) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        const parsed = JSON.parse(body ?? '{}');
        assert.equal(parsed.template, 'sitepagepublishing');
        assert.equal(parsed.shareByEmailEnabled, false);
        assert.equal(parsed.locale, 'en-US');
        assert.equal(parsed.webUrl, 'https://contoso.sharepoint.com/sites/ecmatter1');
        assert.equal(parsed.name, 'Matter');
        assert.deepEqual(parsed.ownerIdentityToResolve, { email: OWNER });
        assert.ok(!JSON.stringify(parsed).includes('sec-test'));
        return json(201, { id: 'site-c', webUrl: parsed.webUrl, displayName: 'Matter' });
      }
      if (method === 'POST' && url.includes('/sites/site-c/permissions')) {
        const parsed = JSON.parse(body ?? '{}');
        return json(201, { id: 'perm', roles: parsed.roles });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });

    const result = await createTemplatedSite(
      creds,
      {
        displayName: 'Matter',
        name: 'ecmatter1',
        owner: OWNER,
        owners: [OWNER, 'extra@contoso.com'],
        members: [MEMBER],
        visibility: 'Private',
        template: 'communication',
        sharePointHost: 'contoso.sharepoint.com',
      },
      { timeoutMs: 1_000, sleepMs: 1 },
    );
    assert.equal(result.groupId, '');
    assert.equal(result.siteId, 'site-c');
    assert.equal(result.webUrl, 'https://contoso.sharepoint.com/sites/ecmatter1');
    const grants = calls.filter((c) => c.url.includes('/permissions'));
    assert.equal(grants.length, 2);
    const bodies = grants.map((c) => JSON.parse(c.body ?? '{}'));
    assert.ok(
      bodies.some(
        (b) =>
          b.roles[0] === 'owner' && b.grantedToIdentities[0].user.email === 'extra@contoso.com',
      ),
    );
    assert.ok(
      bodies.some((b) => b.roles[0] === 'write' && b.grantedToIdentities[0].user.email === MEMBER),
    );
    assert.ok(!bodies.some((b) => b.grantedToIdentities[0].user.email === OWNER));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
    assert.ok(
      !calls.some((c) => /sharepoint\.com/.test(c.url) && !c.url.includes('graph.microsoft.com')),
    );
  });

  it('refuses a site page URL and does not fetch it', async () => {
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', {
          status: 202,
          headers: { location: 'https://contoso.sharepoint.com/sites/ecmatter1' },
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    await assert.rejects(
      () => createTemplatedSite(creds, sts, { timeoutMs: 500, sleepMs: 1 }),
      /not a trusted provisioning operation/,
    );
    assert.ok(!calls.some((c) => c.url.startsWith('https://contoso.sharepoint.com')));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it("follows this tenant's SharePoint operation URL with a SharePoint token, not the Graph token", async () => {
    let polls = 0;
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', {
          status: 202,
          headers: {
            location: 'https://contoso.sharepoint.com/_api/v2.1/sites/root/operations/op1',
          },
        });
      }
      if (url === 'https://contoso.sharepoint.com/_api/v2.1/sites/root/operations/op1') {
        polls += 1;
        if (polls === 1) return json(200, { status: 'inProgress' });
        return json(200, {
          status: 'completed',
          resourceLocation: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      }
      if (url.includes('/sites/contoso.sharepoint.com:')) {
        return json(200, {
          id: 'site-sp',
          webUrl: 'https://contoso.sharepoint.com/sites/ecmatter1',
          displayName: 'Matter',
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    const result = await createTemplatedSite(creds, sts, { timeoutMs: 3_000, sleepMs: 1 });
    assert.equal(result.siteId, 'site-sp');
    const sp = calls.filter((c) => c.url.startsWith('https://contoso.sharepoint.com/'));
    assert.ok(sp.length >= 1);
    assert.ok(sp.every((c) => c.redirect === 'manual' && c.auth === 'Bearer sp-tok'));
    const scopes = calls
      .filter((c) => c.url.includes('login.microsoftonline.com'))
      .map((c) => new URLSearchParams(c.body ?? '').get('scope'));
    assert.ok(scopes.includes('https://graph.microsoft.com/.default'));
    assert.ok(scopes.includes('https://contoso.sharepoint.com/.default'));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('follows a redirect onto the tenant admin operation host and then reads the site from Graph', async () => {
    const graphOp = "https://graph.microsoft.com/beta/sites/getOperationStatus(operationId='op1')";
    const adminOp = 'https://contoso-admin.sharepoint.com/_api/SPSiteManager/status';
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', { status: 202, headers: { location: graphOp } });
      }
      if (url === graphOp) return new Response('', { status: 302, headers: { location: adminOp } });
      if (url === adminOp) {
        return json(200, {
          status: 'succeeded',
          resourceLocation: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      }
      if (url.includes('/sites/contoso.sharepoint.com:')) {
        return json(200, {
          id: 'site-admin',
          webUrl: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    const result = await createTemplatedSite(creds, sts, { timeoutMs: 3_000, sleepMs: 1 });
    assert.equal(result.siteId, 'site-admin');
    const admin = calls.filter((c) => c.url.startsWith('https://contoso-admin.sharepoint.com/'));
    assert.equal(admin.length, 1);
    assert.equal(admin[0]?.redirect, 'manual');
    assert.equal(admin[0]?.auth, 'Bearer sp-tok');
    assert.ok(
      calls.some(
        (c) =>
          new URLSearchParams(c.body ?? '').get('scope') ===
          'https://contoso-admin.sharepoint.com/.default',
      ),
    );
    assert.ok(
      !calls.some(
        (c) =>
          c.auth === 'Bearer graph-tok' &&
          c.url.includes('sharepoint.com') &&
          !c.url.includes('graph.microsoft.com'),
      ),
    );
  });

  it('does not follow a status redirect off the trusted hosts', async () => {
    const graphOp = "https://graph.microsoft.com/beta/sites/getOperationStatus(operationId='op1')";
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', { status: 202, headers: { location: graphOp } });
      }
      if (url === graphOp)
        return new Response('', {
          status: 302,
          headers: { location: 'https://evil.example/beta/sites/getOperationStatus' },
        });
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    await assert.rejects(
      () => createTemplatedSite(creds, sts, { timeoutMs: 500, sleepMs: 1 }),
      /not a trusted provisioning operation/,
    );
    assert.ok(!calls.some((c) => c.url.includes('evil.example')));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('refuses another tenant and a suffix host without fetching them', async () => {
    for (const location of [
      'https://fabrikam.sharepoint.com/_api/v2.1/operations/op1',
      'https://contoso.sharepoint.com.evil.example/_api/operations/op1',
      'https://notcontoso.sharepoint.com/_api/operations/op1',
    ]) {
      calls = [];
      clearTokenCache();
      install((url, method) => {
        if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
          return new Response('', { status: 202, headers: { location } });
        }
        return new Response(`unexpected ${method} ${url}`, { status: 500 });
      });
      await assert.rejects(
        () => createTemplatedSite(creds, sts, { timeoutMs: 500, sleepMs: 1 }),
        /not a trusted provisioning operation/,
      );
      assert.ok(!calls.some((c) => c.url === location), location);
    }
  });

  it('polls Graph for the requested site when the SharePoint token is rejected', async () => {
    denySharePointToken = true;
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', {
          status: 202,
          headers: {
            location: 'https://contoso.sharepoint.com/_api/v2.1/sites/root/operations/op1',
          },
        });
      }
      if (url.includes('/sites/contoso.sharepoint.com:')) {
        return json(200, {
          id: 'site-fallback',
          webUrl: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    const result = await createTemplatedSite(creds, sts, { timeoutMs: 1_000, sleepMs: 1 });
    assert.equal(result.siteId, 'site-fallback');
    assert.ok(!calls.some((c) => c.url.startsWith('https://contoso.sharepoint.com/')));
    assert.ok(!calls.some((c) => (c.body ?? '').includes('secret-provider-body')));
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
  });

  it('falls back to Graph when the SharePoint operation responds 401', async () => {
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', {
          status: 202,
          headers: {
            location: 'https://contoso.sharepoint.com/_api/v2.1/sites/root/operations/op1',
          },
        });
      }
      if (url.startsWith('https://contoso.sharepoint.com/'))
        return new Response('no', { status: 401 });
      if (url.includes('/sites/contoso.sharepoint.com:')) {
        return json(200, {
          id: 'site-401',
          webUrl: 'https://contoso.sharepoint.com/sites/ecmatter1',
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    const result = await createTemplatedSite(creds, sts, { timeoutMs: 1_000, sleepMs: 1 });
    assert.equal(result.siteId, 'site-401');
    const sp = calls.filter((c) => c.url.startsWith('https://contoso.sharepoint.com/'));
    assert.equal(sp.length, 1);
    assert.equal(sp[0]?.auth, 'Bearer sp-tok');
  });

  it('does not accept a completed operation that names a different site', async () => {
    install((url, method) => {
      if (method === 'POST' && url === 'https://graph.microsoft.com/beta/sites') {
        return new Response('', {
          status: 202,
          headers: {
            location:
              "https://graph.microsoft.com/beta/sites/getOperationStatus(operationId='op1')",
          },
        });
      }
      if (url.includes('getOperationStatus')) {
        return json(200, {
          status: 'succeeded',
          resourceLocation: 'https://contoso.sharepoint.com/sites/other',
        });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    });
    await assert.rejects(
      () => createTemplatedSite(creds, sts, { timeoutMs: 1_000, sleepMs: 1 }),
      /different URL/,
    );
    assert.ok(!calls.some((c) => c.method === 'DELETE'));
    assert.ok(!calls.some((c) => c.url.includes('/sites/other')));
  });
});

describe('provision status URL allowlist', () => {
  const host = 'contoso.sharepoint.com';
  const allowed = [
    "https://graph.microsoft.com/beta/sites/getOperationStatus(operationId='op')",
    'https://graph.microsoft.com/beta/sites/operations/op',
    'https://contoso.sharepoint.com/_api/v2.1/sites/root/operations/op1',
    'https://Contoso.SharePoint.com/_api/v2.1/operations/op1',
    'https://contoso-admin.sharepoint.com/_api/SPSiteManager/status',
    'https://contoso-admin.sharepoint.com/_api/SPSiteManager/operations/op1',
  ];
  for (const url of allowed) {
    it(`allows ${url}`, () => {
      const got = classifyProvisionStatusUrl(url, host);
      assert.ok(got);
      assert.equal(got?.host, new URL(url).hostname.toLowerCase());
    });
  }

  const refused = [
    'https://contoso.sharepoint.com/sites/ecmatter1',
    'https://fabrikam.sharepoint.com/_api/v2.1/operations/op1',
    'https://contoso.sharepoint.com.evil.example/_api/operations/op1',
    'https://notcontoso.sharepoint.com/_api/operations/op1',
    'https://fabrikam-admin.sharepoint.com/_api/SPSiteManager/status',
    'https://contoso-my.sharepoint.com/_api/operations/op1',
    'http://contoso.sharepoint.com/_api/operations/op1',
    'https://user:pass@contoso.sharepoint.com/_api/operations/op1',
    'https://contoso.sharepoint.com:8443/_api/operations/op1',
    'https://contoso.sharepoint.com/_api/../operations/op1',
    'https://graph.microsoft.com/v1.0/me',
    'https://graph.microsoft.com/v1.0/sites/root',
    'https://contoso.sharepoint.com/_api/web/lists',
    "https://graph.microsoft.com.evil.com/beta/sites/getOperationStatus(operationId='op')",
    'https://contoso.sharepoint.com/_api/operations/op1#next',
  ];
  for (const url of refused) {
    it(`refuses ${url}`, () => {
      assert.equal(classifyProvisionStatusUrl(url, host), null);
    });
  }
});

describe('sharepoint_create_site server gate (no Graph when refused)', () => {
  const realFetch = globalThis.fetch;
  let graphCalls = 0;

  beforeEach(() => {
    clearTokenCache();
    graphCalls = 0;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      graphCalls += 1;
      return new Response('graph should not be called', { status: 500 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    clearTokenCache();
  });

  async function call(env: Record<string, string>, args: Record<string, unknown>): Promise<string> {
    const { app } = createApp(env as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': 'alpha',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'sharepoint_create_site', arguments: args },
        }),
      });
      return await res.text();
    } finally {
      srv.close();
    }
  }

  const args = { display_name: 'Matter', name: 'ecmatter1', owner: OWNER, confirm: true };

  it('refuses when the hub flag is off even if file writes are on', async () => {
    const text = await call(
      {
        SHAREPOINT_WRITES_ENABLED: 'true',
        MSFT__ALPHA__TENANT_ID: 'tid',
        MSFT__ALPHA__CLIENT_ID: 'cid',
        MSFT__ALPHA__CLIENT_SECRET: 'sec',
      },
      args,
    );
    assert.match(text, /SHAREPOINT_SITE_CREATE_ENABLED is not true/);
    assert.match(text, /"isError":\s*true/);
    assert.equal(graphCalls, 0);
  });

  it('refuses a missing tenant opt-in and a prefix miss without calling Graph', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-gate-'));
    try {
      writeFileSync(
        join(dir, 'alpha.json'),
        JSON.stringify({
          siteCreate: true,
          siteNamePrefix: 'ec',
          siteOwners: [OWNER],
          siteMembers: [MEMBER],
          sharePointHost: 'contoso.sharepoint.com',
          siteTemplates: ['group', 'communication'],
        }),
      );
      const env = {
        SHAREPOINT_WRITES_ENABLED: 'true',
        SHAREPOINT_SITE_CREATE_ENABLED: 'true',
        MCP_TENANT_POLICY_DIR: dir,
        MSFT__ALPHA__TENANT_ID: 'tid',
        MSFT__ALPHA__CLIENT_ID: 'cid',
        MSFT__ALPHA__CLIENT_SECRET: 'sec',
      };
      const prefix = await call(env, { ...args, name: 'matter1' });
      assert.match(prefix, /siteNamePrefix 'ec'/);
      assert.equal(graphCalls, 0);
      const outsider = await call(env, { ...args, owner: 'outsider@contoso.com' });
      assert.match(outsider, /siteOwners allowlist/);
      assert.equal(graphCalls, 0);
      const unconfirmed = await call(env, { ...args, confirm: false });
      assert.match(unconfirmed, /confirm must be true/);
      assert.equal(graphCalls, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a policy file that only sets site creation leaves actor checks off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-only-'));
    try {
      writeFileSync(
        join(dir, 'alpha.json'),
        JSON.stringify({ siteCreate: true, siteNamePrefix: 'ec', siteOwners: [OWNER] }),
      );
      const p = loadActorAcl(dir, 'alpha');
      assert.equal(p.enabled, false);
      assert.equal(p.siteCreate, true);
      assert.equal(loadActorAcl(dir, 'other').siteCreate, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
