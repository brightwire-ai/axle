/**
 * Site create policy + createSite graph path (stubbed fetch).
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import { clearTokenCache, createSite, pollGroupRootSite, resolveSiteGraphPath } from '../graph.js';
import {
  assertMailNickname,
  DailyQuotaTracker,
  loadSharePointSitePolicy,
  newSiteAllowlistNote,
  SafetyError,
  SITE_CREATE_QUOTA,
  utcDayKey,
  validateCreateSiteArgs,
} from '../policy.js';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const basePolicy = {
  siteNamePrefix: '',
  siteTemplates: ['group'],
};

describe('assertMailNickname', () => {
  it('accepts lowercase alnum', () => {
    assert.equal(assertMailNickname('bwprobesite20260728'), 'bwprobesite20260728');
    assert.equal(assertMailNickname('ABC123'), 'abc123');
  });

  it('rejects hyphens spaces and empty', () => {
    assert.throws(() => assertMailNickname('bad-name'), /\[a-z0-9\] only/);
    assert.throws(() => assertMailNickname('bad name'), /\[a-z0-9\] only/);
    assert.throws(() => assertMailNickname(''), /required/);
    assert.throws(() => assertMailNickname('has_under'), /\[a-z0-9\] only/);
  });

  it('rejects overlong names', () => {
    assert.throws(() => assertMailNickname('a'.repeat(65)), /exceeds 64/);
  });
});

describe('validateCreateSiteArgs', () => {
  it('requires display_name name owner', () => {
    assert.throws(
      () => validateCreateSiteArgs({ name: 'okname', owner: 'a@b.com' }, basePolicy),
      /display_name is required/,
    );
    assert.throws(
      () => validateCreateSiteArgs({ display_name: 'Site', name: 'okname' }, basePolicy),
      /owner is required/,
    );
    assert.throws(
      () =>
        validateCreateSiteArgs(
          { display_name: 'Site', owner: 'a@b.com', name: 'bad-nick' },
          basePolicy,
        ),
      /no hyphens/,
    );
  });

  it('defaults visibility Private and template group', () => {
    const v = validateCreateSiteArgs(
      {
        display_name: 'Probe Site',
        name: 'probesite01',
        owner: 'owner@tenant-c.com',
      },
      basePolicy,
    );
    assert.equal(v.visibility, 'Private');
    assert.equal(v.template, 'group');
    assert.equal(v.name, 'probesite01');
  });

  it('accepts team-group alias', () => {
    const v = validateCreateSiteArgs(
      {
        display_name: 'T',
        name: 'teamgroup1',
        owner: 'o@x.com',
        template: 'team-group',
      },
      basePolicy,
    );
    assert.equal(v.template, 'group');
  });

  it('refuses communication template with deferred SafetyError', () => {
    assert.throws(
      () =>
        validateCreateSiteArgs(
          {
            display_name: 'Comm',
            name: 'commsite1',
            owner: 'o@x.com',
            template: 'communication',
          },
          basePolicy,
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /deferred/);
        assert.match((e as Error).message, /communication/);
        return true;
      },
    );
  });

  it('applies siteNamePrefix when configured', () => {
    const v = validateCreateSiteArgs(
      {
        display_name: 'X',
        name: 'leaf',
        owner: 'o@x.com',
      },
      { siteNamePrefix: 'bw', siteTemplates: ['group'] },
    );
    assert.equal(v.name, 'bwleaf');
  });
});

describe('DailyQuotaTracker site_creates', () => {
  let q: DailyQuotaTracker;
  beforeEach(() => {
    q = new DailyQuotaTracker();
  });

  it('allows up to limit then refuses', () => {
    assert.equal(q.consume('alpha', SITE_CREATE_QUOTA, 3), 1);
    assert.equal(q.consume('alpha', SITE_CREATE_QUOTA, 3), 2);
    assert.equal(q.consume('alpha', SITE_CREATE_QUOTA, 3), 3);
    assert.throws(
      () => q.consume('alpha', SITE_CREATE_QUOTA, 3),
      /Daily quota exceeded.*site_creates/,
    );
  });

  it('isolates per slug', () => {
    q.consume('alpha', SITE_CREATE_QUOTA, 1);
    assert.throws(() => q.consume('alpha', SITE_CREATE_QUOTA, 1), /quota/);
    assert.equal(q.consume('beta', SITE_CREATE_QUOTA, 1), 1);
  });

  it('buckets by UTC day', () => {
    const day = utcDayKey();
    q.set('ci', SITE_CREATE_QUOTA, 2, day);
    assert.equal(q.get('ci', SITE_CREATE_QUOTA, day), 2);
    assert.equal(q.get('ci', SITE_CREATE_QUOTA, '2000-01-01'), 0);
  });
});

describe('newSiteAllowlistNote (auto-allow removed: the allowlist is operator-owned)', () => {
  it('null when the new site is covered (no allowlist, or an entry already covers it)', () => {
    assert.equal(
      newSiteAllowlistNote('alpha', true, 'site-new', 'https://alpha.sharepoint.com/sites/new'),
      null,
    );
  });

  it('names the path form and id to add when the allowlist does not cover the new site', () => {
    const note = newSiteAllowlistNote(
      'alpha',
      false,
      'site-new',
      'https://alpha.sharepoint.com/sites/new/',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(note!, /not on it/);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      note!,
      /alpha\.sharepoint\.com:\/sites\/new \(or site-new\) to int--sharepoint--alpha--SITE_ALLOWLIST/,
    );
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      newSiteAllowlistNote('alpha', false, 'site-new')!,
      /adds site-new to int--sharepoint--alpha--SITE_ALLOWLIST/,
    );
  });
});

describe('sharepoint_create_site allowlist note (server, stubbed Graph)', () => {
  const realFetch = globalThis.fetch;
  const policyDir = mkdtempSync(join(tmpdir(), 'sp-create-'));
  const NEW_SITE = {
    id: 'alpha.sharepoint.com,5a55eeee-0000-4000-8000-000000000005,6b66ffff-0000-4000-8000-000000000006',
    webUrl: 'https://alpha.sharepoint.com/sites/bwnew01',
  };
  writeFileSync(
    join(policyDir, 'alpha.json'),
    JSON.stringify({
      siteCreate: true,
      siteNamePrefix: 'bw',
      siteOwners: ['owner@example.com'],
    }),
  );

  beforeEach(() => {
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('login.microsoftonline.com'))
        return json(200, { access_token: 'tok', expires_in: 3600 });
      if (method === 'POST' && url.endsWith('/v1.0/groups')) return json(201, { id: 'group-new' });
      if (url.includes('/users/')) return json(200, { id: 'owner-guid' });
      if (
        url.includes('/groups/group-new/sites/root') ||
        url.includes('/sites/alpha.sharepoint.com:')
      )
        return json(200, NEW_SITE);
      if (url.includes('/groups/group-new')) return json(200, { id: 'group-new' });
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    clearTokenCache();
  });

  after(() => {
    rmSync(policyDir, { recursive: true, force: true });
  });

  async function createWith(allowlist: string | null): Promise<string> {
    const env: Record<string, string> = {
      SHAREPOINT_WRITES_ENABLED: 'true',
      SHAREPOINT_SITE_CREATE_ENABLED: 'true',
      MCP_TENANT_POLICY_DIR: policyDir,
      MSFT__ALPHA__TENANT_ID: 'tid',
      MSFT__ALPHA__CLIENT_ID: 'cid',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-test',
    };
    if (allowlist != null) env.MSFT__ALPHA__SITE_ALLOWLIST = allowlist;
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
          params: {
            name: 'sharepoint_create_site',
            arguments: {
              display_name: 'New',
              name: 'bwnew01',
              owner: 'owner@example.com',
              confirm: true,
            },
          },
        }),
      });
      return await res.text();
    } finally {
      srv.close();
    }
  }

  it("no note when a host entry, a parent path or the site's own id already covers the new site", async () => {
    for (const allow of [
      'alpha.sharepoint.com',
      'alpha.sharepoint.com:/sites',
      NEW_SITE.id,
      'alpha.sharepoint.com:/sites/bwnew01',
    ]) {
      const t = await createWith(allow);
      assert.match(t, /created group-backed site/, allow);
      assert.doesNotMatch(t, /siteAllowlist:/, allow);
    }
  });

  it('no note without an allowlist; a note naming what to add when the allowlist misses the site', async () => {
    assert.doesNotMatch(await createWith(null), /siteAllowlist:/);
    const t = await createWith('alpha.sharepoint.com:/sites/other');
    assert.match(t, /created group-backed site/);
    assert.match(
      t,
      /the new site is not on it; file tools refuse it until the hub operator adds alpha\.sharepoint\.com:\/sites\/bwnew01/,
    );
  });
});

describe('loadSharePointSitePolicy', () => {
  it('defaults max creates 3 and templates group', () => {
    const p = loadSharePointSitePolicy({});
    assert.equal(p.maxSiteCreatesPerDay, 3);
    assert.deepEqual(p.siteTemplates, ['group']);
    assert.equal(p.writesEnabled, false);
    assert.equal(p.siteCreateEnabled, false);
  });

  it('reads env flags', () => {
    const p = loadSharePointSitePolicy({
      SHAREPOINT_WRITES_ENABLED: 'true',
      SHAREPOINT_MAX_SITE_CREATES_PER_DAY: '7',
      SHAREPOINT_SITE_CREATE_AUTO_ALLOW: 'true',
      SHAREPOINT_SITE_TEMPLATES: 'group,team-group',
    });
    assert.equal(p.writesEnabled, true);
    assert.equal(p.maxSiteCreatesPerDay, 7);
    assert.deepEqual(p.siteTemplates, ['group', 'team-group']);
    assert.ok(
      !('siteCreateAutoAllow' in p),
      'SHAREPOINT_SITE_CREATE_AUTO_ALLOW is ignored (auto-allow removed)',
    );
  });
});

describe('resolveSiteGraphPath', () => {
  it('encodes bare site id', () => {
    assert.equal(
      resolveSiteGraphPath('contoso.sharepoint.com,aaa,bbb'),
      `/sites/${encodeURIComponent('contoso.sharepoint.com,aaa,bbb')}`,
    );
  });

  it('builds path form from hostname:/sites/leaf', () => {
    assert.equal(
      resolveSiteGraphPath('alpha.sharepoint.com:/sites/bwprobe'),
      '/sites/alpha.sharepoint.com:/sites/bwprobe',
    );
  });

  it('builds path form from https URL', () => {
    assert.equal(
      resolveSiteGraphPath('https://alpha.sharepoint.com/sites/bwprobe'),
      '/sites/alpha.sharepoint.com:/sites/bwprobe',
    );
  });
});

describe('createSite (stubbed fetch)', () => {
  const creds: TenantCreds = {
    slug: 'alpha',
    tenantId: 'tid-test',
    clientId: 'cid-test',
    clientSecret: 'sec-test-not-real',
    siteAllowlist: [],
  };

  const originalFetch = globalThis.fetch;
  let calls: { url: string; method: string; body?: string }[] = [];

  beforeEach(() => {
    clearTokenCache();
    calls = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('POSTs Unified group with owner bind + WelcomeEmailDisabled then polls site root', async () => {
    let sitePolls = 0;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, { access_token: 'tok-test', expires_in: 3600 });
      }
      if (method === 'POST' && url.endsWith('/v1.0/groups')) {
        const parsed = JSON.parse(body ?? '{}');
        assert.equal(parsed.mailEnabled, true);
        assert.equal(parsed.mailNickname, 'bwprobesite01');
        assert.deepEqual(parsed.groupTypes, ['Unified']);
        assert.deepEqual(parsed.resourceBehaviorOptions, ['WelcomeEmailDisabled']);
        assert.ok(Array.isArray(parsed['owners@odata.bind']));
        assert.match(parsed['owners@odata.bind'][0], /\/users\/owner-guid$/);
        assert.equal(parsed.visibility, 'Private');
        // Ensure secret never in body
        assert.ok(!JSON.stringify(parsed).includes('sec-test'));
        return jsonResponse(201, { id: 'group-guid-1', displayName: 'Probe' });
      }
      if (url.includes('/users/') && method === 'GET') {
        return jsonResponse(200, { id: 'owner-guid' });
      }
      if (url.includes('/groups/group-guid-1?') || url.endsWith('/groups/group-guid-1')) {
        return jsonResponse(200, { id: 'group-guid-1' });
      }
      if (url.includes('/groups/group-guid-1/sites/root')) {
        sitePolls += 1;
        if (sitePolls < 2) {
          return new Response('not ready', { status: 404 });
        }
        return jsonResponse(200, {
          id: 'site-composite-id',
          webUrl: 'https://alpha.sharepoint.com/sites/bwprobesite01',
          displayName: 'Probe',
        });
      }
      // optional path-form GET
      if (url.includes('/sites/alpha.sharepoint.com:')) {
        return jsonResponse(200, { id: 'site-composite-id' });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    }) as typeof fetch;

    const result = await createSite(
      creds,
      {
        displayName: 'Probe',
        name: 'bwprobesite01',
        owner: 'owner@tenant-c.com',
        visibility: 'Private',
        template: 'group',
      },
      { timeoutMs: 5_000, sleepMs: 1 },
    );

    assert.equal(result.groupId, 'group-guid-1');
    assert.equal(result.siteId, 'site-composite-id');
    assert.match(result.webUrl ?? '', /bwprobesite01/);
    assert.ok(sitePolls >= 2);

    // No secrets in any logged call body (token endpoint has client_secret form — exclude token URL)
    for (const c of calls) {
      if (c.url.includes('login.microsoftonline.com')) continue;
      if (c.body) {
        assert.ok(!c.body.includes('sec-test-not-real'), 'must not send client secret to Graph');
      }
    }
  });

  it('resolveUserId short-circuits GUID owner (no /users GET)', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, { access_token: 'tok', expires_in: 3600 });
      }
      if (method === 'POST' && /\/groups\/?$/.test(url.replace(/\?.*$/, ''))) {
        return jsonResponse(201, { id: 'g2' });
      }
      if (url.includes('/groups/g2')) {
        if (url.includes('sites/root')) {
          return jsonResponse(200, {
            id: 's2',
            webUrl: 'https://x.sharepoint.com/sites/n',
          });
        }
        return jsonResponse(200, { id: 'g2' });
      }
      // optional path-form GET after create
      if (url.includes('/sites/')) {
        return jsonResponse(200, { id: 's2' });
      }
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      return new Response('nope ' + url, { status: 500 });
    }) as typeof fetch;

    const ownerGuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    await createSite(
      creds,
      {
        displayName: 'G',
        name: 'guidowner1',
        owner: ownerGuid,
        visibility: 'Private',
        template: 'group',
      },
      { timeoutMs: 2_000, sleepMs: 1 },
    );

    assert.ok(
      !calls.some((c) => c.url.includes('/users/') && c.method === 'GET'),
      'GUID owner should not call /users',
    );
    const groupPost = calls.find(
      (c) => c.method === 'POST' && /\/groups\/?$/.test(c.url.replace(/\?.*$/, '')),
    );
    assert.ok(groupPost, 'expected POST /groups');
    assert.ok(
      groupPost?.body?.includes(ownerGuid),
      `POST /groups body should bind owner guid; body=${groupPost?.body?.slice(0, 300)}`,
    );
  });
});

describe('pollGroupRootSite timeout', () => {
  const creds: TenantCreds = {
    slug: 'ci',
    tenantId: 't',
    clientId: 'c',
    clientSecret: 's',
    siteAllowlist: [],
  };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  it('throws SafetyError when site root never ready', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('pending', { status: 404 });
    }) as typeof fetch;

    await assert.rejects(
      () => pollGroupRootSite(creds, 'g-timeout', { timeoutMs: 30, sleepMs: 5 }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /Timed out/);
        return true;
      },
    );
  });
});

// silence unused mock import if tsc complains in some versions
void mock;
