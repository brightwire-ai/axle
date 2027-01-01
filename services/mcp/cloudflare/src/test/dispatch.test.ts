/** Configured tenant dispatch uses that tenant token and never another tenant's. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createApp } from '../server.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('cf_list_zones calls upstream with the resolved tenant token only', async () => {
  const upstream: { url: string; authorization: string }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.cloudflare.com/')) {
      const headers = new Headers(init?.headers);
      upstream.push({ url, authorization: headers.get('authorization') ?? '' });
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ id: 'zone-1', name: 'example.test' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const { app } = createApp({
    CLOUDFLARE__ALPHA__CLOUDFLARE_API_TOKEN: 'tok-alpha',
    CLOUDFLARE__BETA__CLOUDFLARE_API_TOKEN: 'tok-beta',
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
        id: 2,
        method: 'tools/call',
        params: { name: 'cf_list_zones', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /example\.test/);
    assert.doesNotMatch(text, /tok-alpha|tok-beta/);
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0]?.authorization, 'Bearer tok-alpha');
    assert.match(upstream[0]?.url ?? '', /\/zones\?/);
  } finally {
    srv.close();
  }
});
