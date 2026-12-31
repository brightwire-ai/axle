/** Configured tenant dispatch uses that tenant Basic auth and never another tenant's. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createApp } from '../server.js';

function basic(email: string, pass: string): string {
  return `Basic ${Buffer.from(`${email}:${pass}`).toString('base64')}`;
}

test('akaunting_list_accounts calls upstream with the resolved tenant password only', async () => {
  const seen: { authorization: string; company: string; url: string }[] = [];
  const ak = http.createServer((req, res) => {
    seen.push({
      authorization: String(req.headers.authorization ?? ''),
      company: String(req.headers['x-company'] ?? ''),
      url: req.url ?? '',
    });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 7, name: 'Ops', number: '0335' }] }));
  });
  ak.listen(0, '127.0.0.1');
  await new Promise((r) => ak.once('listening', r));
  const akPort = (ak.address() as { port: number }).port;

  const { app } = createApp({
    MCP_TENANT_SLUGS: 'alpha,beta',
    AKAUNTING__ALPHA__URL: `http://127.0.0.1:${akPort}`,
    AKAUNTING__ALPHA__HOST: 'alpha-books.example.test',
    AKAUNTING__ALPHA__EMAIL: 'api@alpha.example.test',
    AKAUNTING__ALPHA__PASS: 'pw-alpha',
    AKAUNTING__ALPHA__COMPANY: '3',
    AKAUNTING__BETA__URL: `http://127.0.0.1:${akPort}`,
    AKAUNTING__BETA__HOST: 'beta-books.example.test',
    AKAUNTING__BETA__EMAIL: 'api@beta.example.test',
    AKAUNTING__BETA__PASS: 'pw-beta',
    AKAUNTING__BETA__COMPANY: '9',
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
        params: { name: 'akaunting_list_accounts', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /Ops/);
    assert.doesNotMatch(text, /pw-alpha|pw-beta/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.authorization, basic('api@alpha.example.test', 'pw-alpha'));
    assert.equal(seen[0]?.company, '3');
    assert.match(seen[0]?.url ?? '', /\/api\/accounts\?/);
  } finally {
    srv.close();
    ak.close();
  }
});
