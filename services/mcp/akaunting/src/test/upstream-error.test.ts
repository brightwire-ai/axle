/** Upstream error text returned to the caller omits tenant credential material. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { listAccounts } from '../akaunting.js';
import { createApp } from '../server.js';

const pass = 'pw-alpha';
const email = 'api@alpha.example.test';
const basic = Buffer.from(`${email}:${pass}`).toString('base64');

async function listen(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return (server.address() as { port: number }).port;
}

test('client error text omits a tenant password echoed by upstream', async () => {
  const ak = http.createServer((_req, res) => {
    res.statusCode = 401;
    res.end(`denied password=${pass} Basic ${basic}`);
  });
  const port = await listen(ak);
  try {
    await assert.rejects(
      () =>
        listAccounts({
          slug: 'alpha',
          apiUrl: `http://127.0.0.1:${port}`,
          host: 'alpha-books.example.test',
          email,
          pass,
          company: '1',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Akaunting HTTP 401 \(alpha\)/);
        assert.doesNotMatch(err.message, new RegExp(`${pass}|${basic}|Basic `));
        return true;
      },
    );
  } finally {
    ak.close();
  }
});

test('MCP tool error omits a tenant password echoed by upstream', async () => {
  const ak = http.createServer((_req, res) => {
    res.statusCode = 401;
    res.end(`denied password=${pass} Basic ${basic}`);
  });
  const akPort = await listen(ak);
  const { app } = createApp({
    MCP_TENANT_SLUGS: 'alpha',
    AKAUNTING__ALPHA__URL: `http://127.0.0.1:${akPort}`,
    AKAUNTING__ALPHA__HOST: 'alpha-books.example.test',
    AKAUNTING__ALPHA__EMAIL: email,
    AKAUNTING__ALPHA__PASS: pass,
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
        params: { name: 'akaunting_list_accounts', arguments: {} },
      }),
    });
    const text = await res.text();
    assert.match(text, /Akaunting HTTP 401/);
    assert.doesNotMatch(text, new RegExp(`${pass}|${basic}`));
  } finally {
    srv.close();
    ak.close();
  }
});
