/** Configured tenant dispatch uses that tenant API key and never another tenant's. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createApp } from '../server.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('fireflies_list_transcripts calls upstream with the resolved tenant key only', async () => {
  const upstream: { authorization: string; body: string }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.fireflies.ai/')) {
      const headers = new Headers(init?.headers);
      upstream.push({
        authorization: headers.get('authorization') ?? '',
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({ data: { transcripts: [{ id: 'tr-1', title: 'Standup', duration: 60 }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const { app } = createApp({
    FIREFLIES__ALPHA__FIREFLIES_API_KEY: 'key-alpha',
    FIREFLIES__BETA__FIREFLIES_API_KEY: 'key-beta',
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
        params: { name: 'fireflies_list_transcripts', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /Standup/);
    assert.doesNotMatch(text, /key-alpha|key-beta/);
    assert.equal(upstream.length, 1);
    assert.equal(upstream[0]?.authorization, 'Bearer key-alpha');
  } finally {
    srv.close();
  }
});
