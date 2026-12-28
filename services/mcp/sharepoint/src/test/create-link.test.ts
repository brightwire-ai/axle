/**
 * createLink unit/stub tests for mcp-sharepoint.
 * Pure validators + mocked Graph createLink (no live network).
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearTokenCache,
  createLink,
  SafetyError,
  validateCreateLinkArgs,
  writesGateMessage,
} from '../graph.js';
import { anonymousLinkGateMessage, loadSharePointSitePolicy } from '../policy.js';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid-test',
  clientId: 'cid-test',
  clientSecret: 'sec-test',
  siteAllowlist: [],
};

describe('validateCreateLinkArgs', () => {
  it('defaults to view + organization', () => {
    assert.deepEqual(validateCreateLinkArgs({}), {
      type: 'view',
      scope: 'organization',
    });
    assert.deepEqual(validateCreateLinkArgs({ type: null, scope: undefined }), {
      type: 'view',
      scope: 'organization',
    });
  });

  it('accepts view|edit and organization|anonymous', () => {
    assert.deepEqual(validateCreateLinkArgs({ type: 'edit', scope: 'organization' }), {
      type: 'edit',
      scope: 'organization',
    });
    assert.deepEqual(validateCreateLinkArgs({ type: 'VIEW', scope: 'Anonymous' }), {
      type: 'view',
      scope: 'anonymous',
    });
  });

  it('rejects invalid type/scope with SafetyError', () => {
    assert.throws(
      () => validateCreateLinkArgs({ type: 'owner' }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /Invalid createLink type/);
        return true;
      },
    );
    assert.throws(
      () => validateCreateLinkArgs({ scope: 'users' }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /Invalid createLink scope/);
        assert.match((e as Error).message, /prefer organization/);
        return true;
      },
    );
  });
});

describe('writesGateMessage create_link', () => {
  it('refuses when writes disabled', () => {
    const msg = writesGateMessage(false, 'create_link');
    assert.ok(msg);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(msg!, /writes disabled/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(msg!, /refusing create_link without calling Graph/);
  });

  it('allows when writes enabled', () => {
    assert.equal(writesGateMessage(true, 'create_link'), null);
  });
});

describe('createLink (stubbed Graph)', () => {
  const originalFetch = globalThis.fetch;
  let calls: Array<{ url: string; method?: string; body?: string }> = [];

  beforeEach(() => {
    calls = [];
    clearTokenCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  function stubGraph(
    opts: {
      linkWebUrl?: string;
      linkType?: string;
      linkScope?: string;
      topLevelWebUrl?: string;
      status?: number;
      errBody?: string;
      siteAllowlist?: string[];
    } = {},
  ) {
    const c: TenantCreds = {
      ...creds,
      siteAllowlist: opts.siteAllowlist ?? [],
    };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body =
        typeof init?.body === 'string'
          ? init.body
          : init?.body != null
            ? String(init.body)
            : undefined;
      calls.push({ url, method, body });

      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok-test', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/sites/') && method === 'GET' && !url.includes('/drives/')) {
        // getSite allowlist gate
        return new Response(
          JSON.stringify({
            id: 'site-1',
            webUrl: 'https://contoso.sharepoint.com/sites/pilot',
            displayName: 'pilot',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('/createLink') && method === 'POST') {
        const status = opts.status ?? 200;
        if (status >= 400) {
          return new Response(opts.errBody ?? 'boom', { status });
        }
        const payload: Record<string, unknown> = {
          id: 'perm-1',
          shareId: 'share-1',
        };
        if (opts.topLevelWebUrl) {
          payload.webUrl = opts.topLevelWebUrl;
        } else {
          payload.link = {
            type: opts.linkType ?? 'view',
            scope: opts.linkScope ?? 'organization',
            webUrl: opts.linkWebUrl ?? 'https://contoso.sharepoint.com/:w:/s/pilot/abc123',
          };
        }
        return new Response(JSON.stringify(payload), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(`unexpected fetch ${method} ${url}`, { status: 500 });
    }) as typeof fetch;

    return c;
  }

  it('POSTs createLink with type/scope and returns link.webUrl', async () => {
    const c = stubGraph({
      linkWebUrl: 'https://contoso.sharepoint.com/:w:/s/pilot/EDITLINK',
      linkType: 'edit',
      linkScope: 'organization',
    });

    const result = await createLink(c, 'site-1', 'drive-1', 'item-1', {
      type: 'edit',
      scope: 'organization',
    });

    assert.equal(result.webUrl, 'https://contoso.sharepoint.com/:w:/s/pilot/EDITLINK');
    assert.equal(result.type, 'edit');
    assert.equal(result.scope, 'organization');
    assert.equal(result.id, 'perm-1');
    assert.equal(result.shareId, 'share-1');

    const createCall = calls.find((x) => x.url.includes('/createLink'));
    assert.ok(createCall, 'expected createLink POST');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(createCall!.method, 'POST');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(createCall!.url, /\/drives\/drive-1\/items\/item-1\/createLink/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(createCall!.body!), {
      type: 'edit',
      scope: 'organization',
    });
  });

  it('defaults body to view + organization when opts omitted', async () => {
    const c = stubGraph();
    const result = await createLink(c, 'site-1', 'drive-1', 'item-1');
    assert.equal(result.type, 'view');
    assert.equal(result.scope, 'organization');
    const createCall = calls.find((x) => x.url.includes('/createLink'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(createCall!.body!), {
      type: 'view',
      scope: 'organization',
    });
  });

  it('accepts top-level webUrl fallback', async () => {
    const c = stubGraph({
      topLevelWebUrl: 'https://contoso.sharepoint.com/:x:/s/pilot/FALLBACK',
    });
    const result = await createLink(c, 'site-1', 'drive-1', 'item-1', {
      type: 'view',
      scope: 'organization',
    });
    assert.equal(result.webUrl, 'https://contoso.sharepoint.com/:x:/s/pilot/FALLBACK');
  });

  it('refuses empty drive_id / item_id before Graph item call', async () => {
    const c = stubGraph();
    await assert.rejects(
      () => createLink(c, 'site-1', '  ', 'item-1'),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /drive_id is required/);
        return true;
      },
    );
    await assert.rejects(() => createLink(c, 'site-1', 'drive-1', ''), /item_id is required/);
  });

  it('surfaces Graph HTTP errors without leaking secrets', async () => {
    const c = stubGraph({ status: 403, errBody: 'Forbidden by policy' });
    await assert.rejects(
      () => createLink(c, 'site-1', 'drive-1', 'item-1', { scope: 'anonymous' }),
      (e: unknown) => {
        const msg = (e as Error).message;
        assert.match(msg, /HTTP 403/);
        assert.doesNotMatch(msg, /sec-test/);
        assert.doesNotMatch(msg, /tok-test/);
        return true;
      },
    );
  });
});

describe('anonymous links: global switch AND tenant key (pure)', () => {
  it("global SHAREPOINT_ANONYMOUS_LINKS_ENABLED defaults on; only 'true' keeps it on once set", () => {
    assert.equal(loadSharePointSitePolicy({}).anonymousLinksEnabled, true);
    assert.equal(
      loadSharePointSitePolicy({ SHAREPOINT_ANONYMOUS_LINKS_ENABLED: 'true' })
        .anonymousLinksEnabled,
      true,
    );
    assert.equal(
      loadSharePointSitePolicy({ SHAREPOINT_ANONYMOUS_LINKS_ENABLED: ' TRUE ' })
        .anonymousLinksEnabled,
      true,
    );
    for (const v of ['false', '0', 'no', 'off', 'ture']) {
      assert.equal(
        loadSharePointSitePolicy({ SHAREPOINT_ANONYMOUS_LINKS_ENABLED: v }).anonymousLinksEnabled,
        false,
        v,
      );
    }
  });

  it('both must allow; tenant unset follows the global; tenant true cannot override a global false', () => {
    assert.equal(anonymousLinkGateMessage(true, null, 'alpha'), null);
    assert.equal(anonymousLinkGateMessage(true, undefined, 'alpha'), null);
    assert.equal(anonymousLinkGateMessage(true, true, 'alpha'), null);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      anonymousLinkGateMessage(true, false, 'alpha')!,
      /disabled for tenant 'alpha'.*int--sharepoint--alpha--ANONYMOUS_LINKS_ENABLED/,
    );
    for (const t of [null, true, false]) {
      assert.match(
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        anonymousLinkGateMessage(false, t, 'alpha')!,
        /disabled hub-wide \(SHAREPOINT_ANONYMOUS_LINKS_ENABLED/,
      );
    }
  });
});

describe('sharepoint_create_link anonymous gate (server; refused before any upstream call)', () => {
  const realFetch = globalThis.fetch;
  let upstream: string[] = [];

  beforeEach(() => {
    upstream = [];
    clearTokenCache();
    // Local MCP calls pass through; anything upstream (token endpoint, Graph) is recorded and fails.
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      upstream.push(url);
      return new Response('upstream disabled in this test', { status: 503 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    clearTokenCache();
  });

  async function call(
    env: Record<string, string>,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const { app } = createApp({
      SHAREPOINT_WRITES_ENABLED: 'true',
      MSFT__ALPHA__TENANT_ID: 'tid',
      MSFT__ALPHA__CLIENT_ID: 'cid',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-test',
      ...env,
    } as NodeJS.ProcessEnv);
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
          params: { name, arguments: args },
        }),
      });
      return await res.text();
    } finally {
      srv.close();
    }
  }
  const link = (scope: string) => ({
    site_id: 'site-1',
    drive_id: 'drive-1',
    item_id: 'item-1',
    scope,
  });

  it('tenant ANONYMOUS_LINKS_ENABLED=false refuses scope=anonymous without any upstream call', async () => {
    const t = await call(
      { MSFT__ALPHA__ANONYMOUS_LINKS_ENABLED: 'false' },
      'sharepoint_create_link',
      link('anonymous'),
    );
    assert.match(t, /Anonymous sharing links are disabled for tenant 'alpha'/);
    assert.match(t, /"isError":\s*true/);
    assert.deepEqual(upstream, []);
  });

  it('tenant false leaves organization links alone (the call proceeds to Graph)', async () => {
    const t = await call(
      { MSFT__ALPHA__ANONYMOUS_LINKS_ENABLED: 'false' },
      'sharepoint_create_link',
      link('organization'),
    );
    assert.doesNotMatch(t, /Anonymous sharing links are disabled/);
    assert.ok(upstream.length > 0, 'went upstream');
  });

  it('global SHAREPOINT_ANONYMOUS_LINKS_ENABLED=false refuses for every tenant, even one set to true', async () => {
    const t = await call(
      { SHAREPOINT_ANONYMOUS_LINKS_ENABLED: 'false', MSFT__ALPHA__ANONYMOUS_LINKS_ENABLED: 'true' },
      'sharepoint_create_link',
      link('anonymous'),
    );
    assert.match(t, /disabled hub-wide/);
    assert.deepEqual(upstream, []);
  });

  it('nothing set (every tenant today): scope=anonymous passes the gate as before', async () => {
    const t = await call({}, 'sharepoint_create_link', link('anonymous'));
    assert.doesNotMatch(t, /Anonymous sharing links are disabled/);
    assert.ok(upstream.length > 0, 'went upstream');
  });

  it('status and whoami report the effective policy', async () => {
    assert.match(await call({}, 'sharepoint_status', {}), /\\"anonymousLinks\\":true/);
    assert.match(
      await call({ MSFT__ALPHA__ANONYMOUS_LINKS_ENABLED: 'false' }, 'sharepoint_status', {}),
      /\\"anonymousLinks\\":false/,
    );
    const w = await call(
      { MSFT__ALPHA__ANONYMOUS_LINKS_ENABLED: 'false' },
      'sharepoint_whoami',
      {},
    );
    assert.match(
      w,
      /anonymousLinks: denied \(hub SHAREPOINT_ANONYMOUS_LINKS_ENABLED=true, tenant ANONYMOUS_LINKS_ENABLED=false\)/,
    );
    assert.match(
      await call({}, 'sharepoint_whoami', {}),
      /anonymousLinks: allowed \(hub SHAREPOINT_ANONYMOUS_LINKS_ENABLED=true, tenant ANONYMOUS_LINKS_ENABLED=unset\)/,
    );
    assert.deepEqual(upstream, [], 'status/whoami make no upstream call');
  });
});
