/**
 * List tools follow @odata.nextLink (stubbed Graph).
 *
 *   - list_folder / search / list_drives / list_sites read every page up to MAX_LIST_ITEMS
 *   - the cap marks the list truncated; the server prints a "truncated" footer
 *   - list_sites filters by the allowlist after reading every page (allowed sites past page 1 show)
 *   - a nextLink off the Graph v1.0 base is not followed (the app token stays on Graph)
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  clearTokenCache,
  listChildren,
  listDrives,
  listSites,
  MAX_LIST_ITEMS,
  searchSite,
} from '../graph.js';
import { createApp } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const HOST = 'contoso.sharepoint.com';
const PILOT = {
  id: `${HOST},2c71aaaa-0000-4000-8000-000000000001,2d22bbbb-0000-4000-8000-000000000001`,
  webUrl: `https://${HOST}/sites/pilot`,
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

/** `n` items named `${prefix}-0..n-1`. */
const items = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${i}`,
    name: `${prefix}-${i}.txt`,
    file: {},
  }));

describe('list pagination (stubbed Graph)', () => {
  const realFetch = globalThis.fetch;
  let calls: string[] = [];
  /** Pages served for any collection GET, by the page= query of the request (first request = page 0). */
  let pages: Array<{ value: unknown[]; next?: string }> = [];

  beforeEach(() => {
    calls = [];
    pages = [];
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.includes('login.microsoftonline.com'))
        return json({ access_token: 'tok', expires_in: 3600 });
      calls.push(url);
      const u = new URL(url);
      if (u.pathname.startsWith('/v1.0/sites/') && !u.pathname.includes('/drive'))
        return json(PILOT);
      const page = pages[Number(u.searchParams.get('page') ?? 0)] ?? { value: [] };
      return json({ value: page.value, ...(page.next ? { '@odata.nextLink': page.next } : {}) });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    clearTokenCache();
  });

  it('list_folder, search and list_drives read the second page', async () => {
    pages = [
      { value: items('a', 200), next: `${GRAPH}/drives/d/root/children?$skiptoken=x&page=1` },
      { value: items('b', 3) },
    ];
    for (const run of [
      () => listChildren(creds([]), PILOT.id, 'd'),
      () => searchSite(creds([]), PILOT.id, 'report'),
      () => listDrives(creds([]), PILOT.id),
    ]) {
      calls = [];
      const r = await run();
      assert.equal(r.items.length, 203);
      assert.equal((r.items.at(-1) as { id?: string }).id, 'b-2');
      assert.equal(r.truncated, false);
      assert.equal(
        calls.filter((c) => c.includes('page=1')).length,
        1,
        'followed the nextLink once',
      );
    }
  });

  it('stops at MAX_LIST_ITEMS and reports truncated', async () => {
    pages = Array.from({ length: 10 }, (_, i) => ({
      value: items(`p${i}`, 200),
      next: `${GRAPH}/drives/d/root/children?page=${i + 1}`,
    }));
    const r = await listChildren(creds([]), PILOT.id, 'd');
    assert.equal(r.items.length, MAX_LIST_ITEMS);
    assert.equal(r.truncated, true);
    assert.equal(
      calls.filter((c) => c.includes('/drives/d/')).length,
      Math.ceil(MAX_LIST_ITEMS / 200),
    );
  });

  it('an exact last page at the cap with no nextLink is complete', async () => {
    pages = [
      { value: items('a', 300), next: `${GRAPH}/x?page=1` },
      { value: items('b', MAX_LIST_ITEMS - 300) },
    ];
    const r = await listChildren(creds([]), PILOT.id, 'd');
    assert.equal(r.items.length, MAX_LIST_ITEMS);
    assert.equal(r.truncated, false);
  });

  it('a nextLink off the Graph v1.0 base is not followed', async () => {
    pages = [
      { value: items('a', 2), next: 'https://evil.example.com/v1.0/drives/d/root/children?page=1' },
    ];
    const r = await listChildren(creds([]), PILOT.id, 'd');
    assert.equal(r.items.length, 2);
    assert.equal(r.truncated, true);
    assert.ok(
      calls.every((c) => c.startsWith(GRAPH)),
      calls.join('\n'),
    );
  });

  it('list_sites filters by the allowlist after reading every page', async () => {
    const other = (i: number) => ({
      id: `${HOST},o${i},o${i}`,
      webUrl: `https://${HOST}/sites/other${i}`,
    });
    pages = [
      {
        value: Array.from({ length: 200 }, (_, i) => other(i)),
        next: `${GRAPH}/sites?search=*&page=1`,
      },
      { value: [other(200), PILOT] },
    ];
    const r = await listSites(creds([`${HOST}:/sites/pilot`]), '*');
    assert.deepEqual(
      r.items.map((s) => s.id),
      [PILOT.id],
    );
    assert.equal(r.truncated, false);
    assert.equal(
      (await listSites(creds([]), '*')).items.length,
      202,
      'no allowlist: every site on every page',
    );
  });

  it('sharepoint_list_folder prints a truncated footer only when the cap was hit', async () => {
    async function listFolder(): Promise<string> {
      const { app } = createApp({
        MSFT__ALPHA__TENANT_ID: 'tid',
        MSFT__ALPHA__CLIENT_ID: 'cid',
        MSFT__ALPHA__CLIENT_SECRET: 'sec',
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
            params: {
              name: 'sharepoint_list_folder',
              arguments: { site_id: PILOT.id, drive_id: 'd' },
            },
          }),
        });
        return await res.text();
      } finally {
        srv.close();
      }
    }
    pages = [
      { value: items('a', 200), next: `${GRAPH}/x?page=1` },
      { value: [{ ...items('b', 1)[0], lastModifiedDateTime: '2026-09-20T12:00:00Z' }] },
    ];
    const complete = await listFolder();
    assert.match(complete, /b-0\.txt/);
    assert.match(complete, /b-0\.txt.*modified=2026-09-20T12:00:00Z/);
    assert.doesNotMatch(complete, /truncated/);
    pages = Array.from({ length: 10 }, (_, i) => ({
      value: items(`p${i}`, 200),
      next: `${GRAPH}/x?page=${i + 1}`,
    }));
    assert.match(
      await listFolder(),
      new RegExp(
        `truncated: Graph has more results than shown \\(read cap ${MAX_LIST_ITEMS} items\\); list a subfolder`,
      ),
    );
  });
});
