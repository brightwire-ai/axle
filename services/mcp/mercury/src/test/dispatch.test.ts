/** Configured tenant dispatch uses that tenant token and never another tenant's. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createApp } from '../server.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('mercury_list_accounts calls upstream with the resolved tenant token only', async () => {
  const upstream: { url: string; authorization: string }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.mercury.com/')) {
      const headers = new Headers(init?.headers);
      upstream.push({ url, authorization: headers.get('authorization') ?? '' });
      return new Response(
        JSON.stringify({
          accounts: [{ id: 'acct-1', name: 'Ops', availableBalance: 12.5, currency: 'USD' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const { app } = createApp({
    MERCURY__ALPHA__MERCURY_BANK_TOKEN: 'tok-alpha',
    MERCURY__BETA__MERCURY_BANK_TOKEN: 'tok-beta',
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
        params: { name: 'mercury_list_accounts', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /Ops/);
    assert.doesNotMatch(text, /tok-alpha|tok-beta/);
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0]?.authorization, 'Bearer tok-alpha');
    assert.match(upstream[0]?.url ?? '', /\/accounts\?/);
  } finally {
    srv.close();
  }
});
