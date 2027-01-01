/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cfListZones } from '../cloudflare.js';
import { createApp } from '../server.js';

const originalFetch = globalThis.fetch;
const token = 'tok-alpha';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('client error text omits a tenant token echoed by upstream', async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        success: false,
        errors: [{ message: `Invalid token ${token} Bearer ${token}` }],
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  await assert.rejects(
    () => cfListZones({ slug: 'alpha', apiToken: token }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /HTTP 401|Cloudflare/);
      assert.doesNotMatch(err.message, new RegExp(`${token}|Bearer `));
      return true;
    },
  );
});

test('MCP tool error omits a tenant token echoed by upstream', async () => {
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.cloudflare.com/')) {
      return new Response(
        JSON.stringify({
          success: false,
          errors: [{ message: `Invalid token ${token} Bearer ${token}` }],
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const { app } = createApp({
    CLOUDFLARE__ALPHA__CLOUDFLARE_API_TOKEN: token,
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
        params: { name: 'cf_list_zones', arguments: {} },
      }),
    });
    const text = await res.text();
    assert.match(text, /HTTP 401|Cloudflare/);
    assert.doesNotMatch(text, new RegExp(token));
  } finally {
    srv.close();
  }
});
