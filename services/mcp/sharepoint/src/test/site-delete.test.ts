/**
 * sharepoint_delete_site — pure validators + stubbed Graph deleteSite path.
 * Never calls live Graph; never targets JustResolv.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertGroupMatchesDeleteConfirmation,
  assertRootSiteUrlMatches,
  clearTokenCache,
  deleteSite,
  GROUP_SITE_SOFT_DELETE_NOTE,
  normalizeSiteUrlForConfirm,
  SafetyError,
  validateDeleteSiteArgs,
  writesGateMessage,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const confirmed = {
  groupId: '11111111-2222-3333-4444-555555555555',
  confirmName: 'BW Probe Delete Site',
  confirmSiteUrl: 'https://contoso.sharepoint.com/sites/bwprobedeletesite',
};

describe('writesGateMessage delete_site', () => {
  it('refuses delete_site when writes disabled (no Graph implied)', () => {
    const msg = writesGateMessage(false, 'delete_site');
    assert.ok(msg);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(msg!, /writes disabled/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(msg!, /refusing delete_site without calling Graph/);
  });

  it('allows delete_site when writes enabled', () => {
    assert.equal(writesGateMessage(true, 'delete_site'), null);
  });
});

describe('validateDeleteSiteArgs', () => {
  it('requires group_id, confirm_name, confirm_site_url', () => {
    assert.throws(() => validateDeleteSiteArgs({}), /group_id is required/);
    assert.throws(
      () => validateDeleteSiteArgs({ group_id: confirmed.groupId }),
      /confirm_name is required/,
    );
    assert.throws(
      () =>
        validateDeleteSiteArgs({
          group_id: confirmed.groupId,
          confirm_name: confirmed.confirmName,
        }),
      /confirm_site_url is required/,
    );
  });

  it('trims and returns validated triple', () => {
    const v = validateDeleteSiteArgs({
      group_id: `  ${confirmed.groupId}  `,
      confirm_name: `  ${confirmed.confirmName}  `,
      confirm_site_url: `  ${confirmed.confirmSiteUrl}  `,
    });
    assert.deepEqual(v, confirmed);
  });
});

describe('normalizeSiteUrlForConfirm', () => {
  it('strips only trailing slashes and trim', () => {
    assert.equal(
      normalizeSiteUrlForConfirm('https://contoso.sharepoint.com/sites/x/'),
      'https://contoso.sharepoint.com/sites/x',
    );
    assert.equal(
      normalizeSiteUrlForConfirm('  https://contoso.sharepoint.com/sites/x//  '),
      'https://contoso.sharepoint.com/sites/x',
    );
    // case / path differences stay significant
    assert.notEqual(
      normalizeSiteUrlForConfirm('https://Contoso.sharepoint.com/sites/x'),
      normalizeSiteUrlForConfirm('https://contoso.sharepoint.com/sites/x'),
    );
  });
});

describe('assertGroupMatchesDeleteConfirmation', () => {
  it('rejects non-Unified groups', () => {
    assert.throws(
      () =>
        assertGroupMatchesDeleteConfirmation(
          {
            id: confirmed.groupId,
            displayName: confirmed.confirmName,
            groupTypes: ['DynamicMembership'],
          },
          confirmed,
        ),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /not a Unified/);
        return true;
      },
    );
  });

  it('rejects displayName mismatch', () => {
    assert.throws(
      () =>
        assertGroupMatchesDeleteConfirmation(
          {
            id: confirmed.groupId,
            displayName: 'Other Name',
            groupTypes: ['Unified'],
          },
          confirmed,
        ),
      /confirm_name mismatch/,
    );
  });

  it('accepts Unified + exact displayName', () => {
    assert.doesNotThrow(() =>
      assertGroupMatchesDeleteConfirmation(
        {
          id: confirmed.groupId,
          displayName: confirmed.confirmName,
          groupTypes: ['Unified'],
        },
        confirmed,
      ),
    );
  });
});

describe('assertRootSiteUrlMatches', () => {
  it('rejects URL mismatch', () => {
    assert.throws(
      () =>
        assertRootSiteUrlMatches(
          { webUrl: 'https://contoso.sharepoint.com/sites/other' },
          confirmed.confirmSiteUrl,
        ),
      /confirm_site_url mismatch/,
    );
  });

  it('accepts trailing-slash-only difference', () => {
    const actual = assertRootSiteUrlMatches(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      { webUrl: confirmed.confirmSiteUrl + '/' },
      confirmed.confirmSiteUrl,
    );
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.equal(actual, confirmed.confirmSiteUrl + '/');
  });

  it('rejects missing webUrl', () => {
    assert.throws(() => assertRootSiteUrlMatches({}, confirmed.confirmSiteUrl), /no webUrl/);
  });
});

describe('deleteSite (stubbed fetch)', () => {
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

  function installHappyPath(opts?: {
    groupTypes?: string[];
    displayName?: string;
    webUrl?: string;
    deleteStatus?: number;
    deleteBody?: string;
  }) {
    const groupTypes = opts?.groupTypes ?? ['Unified'];
    const displayName = opts?.displayName ?? confirmed.confirmName;
    const webUrl = opts?.webUrl ?? confirmed.confirmSiteUrl;
    const deleteStatus = opts?.deleteStatus ?? 204;

    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, { access_token: 'tok-test', expires_in: 3600 });
      }
      if (
        method === 'GET' &&
        url.includes(`/groups/${confirmed.groupId}`) &&
        url.includes('$select')
      ) {
        return jsonResponse(200, {
          id: confirmed.groupId,
          displayName,
          groupTypes,
          mailNickname: 'bwprobedeletesite',
        });
      }
      if (method === 'GET' && url.includes(`/groups/${confirmed.groupId}/sites/root`)) {
        return jsonResponse(200, {
          id: 'site-id-1',
          webUrl,
          displayName,
        });
      }
      if (method === 'DELETE' && url.endsWith(`/groups/${confirmed.groupId}`)) {
        if (deleteStatus === 204) {
          return new Response(null, { status: 204 });
        }
        return new Response(opts?.deleteBody ?? 'fail', { status: deleteStatus });
      }
      return new Response(`unexpected ${method} ${url}`, { status: 500 });
    }) as typeof fetch;
  }

  it('performs exactly one DELETE /groups/{id} after Unified + name + URL checks', async () => {
    installHappyPath();

    const result = await deleteSite(creds, confirmed);

    assert.equal(result.groupId, confirmed.groupId);
    assert.equal(result.displayName, confirmed.confirmName);
    assert.equal(result.siteUrl, confirmed.confirmSiteUrl);
    assert.equal(result.softDeleted, true);
    assert.match(result.status, /soft-deleted/i);
    assert.match(result.status, /30/);
    assert.equal(result.status, GROUP_SITE_SOFT_DELETE_NOTE);

    const deletes = calls.filter((c) => c.method === 'DELETE');
    assert.equal(deletes.length, 1, 'exactly one DELETE');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(deletes[0]!.url, new RegExp(`/groups/${confirmed.groupId}$`));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.ok(!deletes[0]!.url.includes('JustResolv'), 'must not touch JustResolv');

    // GET group + GET root before DELETE
    const gets = calls.filter((c) => c.method === 'GET' && c.url.includes('graph.microsoft.com'));
    assert.ok(gets.some((c) => c.url.includes('$select')));
    assert.ok(gets.some((c) => c.url.includes('/sites/root')));

    // No secrets on Graph calls
    for (const c of calls) {
      if (c.url.includes('login.microsoftonline.com')) continue;
      if (c.body) {
        assert.ok(!c.body.includes('sec-test-not-real'));
      }
    }
  });

  it('rejects non-Unified before any DELETE', async () => {
    installHappyPath({ groupTypes: [] });

    await assert.rejects(
      () => deleteSite(creds, confirmed),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /not a Unified/);
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0, 'no DELETE on non-Unified');
  });

  it('rejects displayName mismatch before any DELETE', async () => {
    installHappyPath({ displayName: 'Wrong Name' });

    await assert.rejects(() => deleteSite(creds, confirmed), /confirm_name mismatch/);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
  });

  it('rejects site URL mismatch before any DELETE', async () => {
    installHappyPath({
      webUrl: 'https://contoso.sharepoint.com/sites/not-the-one',
    });

    await assert.rejects(() => deleteSite(creds, confirmed), /confirm_site_url mismatch/);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
  });

  it('surfaces Graph DELETE failure without claiming success', async () => {
    installHappyPath({ deleteStatus: 403, deleteBody: 'Forbidden by policy' });

    await assert.rejects(
      () => deleteSite(creds, confirmed),
      (e: unknown) => {
        assert.ok(e instanceof Error);
        assert.match((e as Error).message, /Graph DELETE/);
        assert.match((e as Error).message, /HTTP 403/);
        assert.ok(!/softDeleted:\s*true/i.test((e as Error).message));
        return true;
      },
    );
  });

  it('accepts confirm URL with trailing slash only', async () => {
    installHappyPath({ webUrl: confirmed.confirmSiteUrl });
    const result = await deleteSite(creds, {
      ...confirmed,
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      confirmSiteUrl: confirmed.confirmSiteUrl + '/',
    });
    assert.equal(result.softDeleted, true);
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
  });
});

describe('sharepoint_delete_site tool registration (source)', () => {
  it('registers snake_case tool with destructive warning and required confirms', () => {
    // Compiled tests run from dist/test; source lives at ../../src/server.ts
    const serverSrc = readFileSync(join(__dirname, '..', '..', 'src', 'server.ts'), 'utf8');
    assert.match(serverSrc, /["']sharepoint_delete_site["']/);
    assert.match(serverSrc, /group_id:/);
    assert.match(serverSrc, /confirm_name:/);
    assert.match(serverSrc, /confirm_site_url:/);
    assert.match(serverSrc, /DESTRUCTIVE/);
    assert.match(serverSrc, /soft-delete/i);
    assert.match(serverSrc, /30 days/);
    assert.match(serverSrc, /writeGate\(["']delete_site["']\)/);
    assert.match(serverSrc, /validateDeleteSiteArgs/);
    assert.match(serverSrc, /deleteSite\(/);
    // must not claim permanent purge
    assert.ok(!/permanent purge API to hard-delete/i.test(serverSrc));
  });
});

void mock;
