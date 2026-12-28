/**
 * Graph request paths built from agent input stay on the resource that was checked (stubbed fetch).
 *
 * fetch (WHATWG URL) resolves . and .. segments and drops #fragments before sending, so:
 *   - sharepoint_search sends the query as one encoded segment of the checked site's search(
 *   - # ? % in a query are encoded, not cut off; single quotes are doubled (OData)
 *   - a path-form site_id or raw site_id with . / .. segments is refused before any Graph call
 *   - a drive/item id of ".." is refused before any Graph call (graphFetch guard)
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearTokenCache,
  getItem,
  getSite,
  resolveSiteGraphPath,
  SafetyError,
  searchSite,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const HOST = 'contoso.sharepoint.com';
const PILOT = {
  id: `${HOST},2c71aaaa-0000-4000-8000-000000000001,2d22bbbb-0000-4000-8000-000000000001`,
  webUrl: `https://${HOST}/sites/pilot`,
};
const TRAVERSAL = 'a/../../../../../drives/b!OTHER/root/children#';

function creds(allow: string[]): TenantCreds {
  return {
    slug: 'alpha',
    tenantId: 'tid',
    clientId: 'cid',
    clientSecret: 'sec',
    siteAllowlist: allow,
  };
}

describe('request paths built from agent input (stubbed Graph)', () => {
  const originalFetch = globalThis.fetch;
  let calls: string[] = [];

  beforeEach(() => {
    calls = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.includes('login.microsoftonline.com'))
        return json({ access_token: 'tok', expires_in: 3600 });
      calls.push(url);
      const path = new URL(url).pathname.replace(/^\/v1\.0/, '');
      if (path.startsWith('/sites/') && !path.includes('/drive')) return json(PILOT);
      if (/^\/drives\/[^/]+$/.test(path))
        return json({ id: 'd', driveType: 'documentLibrary', sharePointIds: {} });
      return json({ value: [{ id: 'item-1', name: 'leaked.txt' }] });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  const searchPrefix = `/v1.0/sites/${encodeURIComponent(PILOT.id)}/drive/root/search(`;

  for (const allow of [[`${HOST}:/sites/pilot`], []]) {
    it(`search: a /.. query cannot leave the checked site's search( (allowlist ${allow.length ? 'set' : 'unset'})`, async () => {
      await searchSite(creds(allow), `${HOST}:/sites/pilot`, TRAVERSAL);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const last = new URL(calls.at(-1)!);
      assert.ok(last.pathname.startsWith(searchPrefix), last.pathname);
      assert.equal(last.hash, '');
      assert.equal(
        calls.filter((u) => new URL(u).pathname.startsWith('/v1.0/drives/')).length,
        0,
        'no request reached /drives/',
      );
    });
  }

  it('search: # ? % are encoded into the query, single quotes doubled', async () => {
    await searchSite(creds([]), PILOT.id, 'a#b?c%');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const last = new URL(calls.at(-1)!);
    assert.equal(last.pathname, `${searchPrefix}q='a%23b%3Fc%25')`);
    assert.equal(last.search, '');
    await searchSite(creds([]), PILOT.id, "O'Brien Q3 #final");
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(new URL(calls.at(-1)!).pathname, `${searchPrefix}q='O''Brien%20Q3%20%23final')`);
  });

  it('a path-form site_id with . or .. segments is refused before any Graph call', async () => {
    for (const siteId of [
      `${HOST}:/sites/x/../../../../users/jane@contoso.com`,
      `${HOST}:/sites/./x`,
      `${HOST}/sites/x/%2e%2e/%2e%2e/users`,
      '..:/users/jane',
    ]) {
      await assert.rejects(
        () => getSite(creds([]), siteId),
        (e: unknown) =>
          e instanceof SafetyError && /\. or \.\. segments/.test((e as Error).message),
        siteId,
      );
      await assert.rejects(() => searchSite(creds([]), siteId, 'q'), SafetyError, siteId);
    }
    for (const raw of ['..', '.', '%2e%2e']) {
      assert.throws(() => resolveSiteGraphPath(raw), /must not be \. or \.\./, raw);
    }
    assert.deepEqual(calls, []);
  });

  it('a .. drive or item id is refused before it reaches Graph (graphFetch guard)', async () => {
    await assert.rejects(
      () => getItem(creds([]), PILOT.id, 'd', '..'),
      /\. or \.\. segment; no Graph call was made/,
    );
    await assert.rejects(() => getItem(creds([]), PILOT.id, '..', 'item-1'), SafetyError);
    await assert.rejects(() => getItem(creds([PILOT.id]), PILOT.id, '..', 'item-1'), SafetyError);
    assert.ok(
      calls.length > 0 && calls.every((u) => new URL(u).pathname.startsWith('/v1.0/sites/')),
      `only the site lookups ran: ${calls.join(', ')}`,
    );
  });

  it('legitimate path forms and composite ids are unchanged', () => {
    assert.equal(resolveSiteGraphPath(`${HOST}:/sites/pilot`), `/sites/${HOST}:/sites/pilot`);
    assert.equal(
      resolveSiteGraphPath(`https://${HOST}/sites/pilot/`),
      `/sites/${HOST}:/sites/pilot`,
    );
    assert.equal(resolveSiteGraphPath(PILOT.id), `/sites/${encodeURIComponent(PILOT.id)}`);
    assert.equal(resolveSiteGraphPath(`${HOST}:/sites/my.site`), `/sites/${HOST}:/sites/my.site`);
  });
});
