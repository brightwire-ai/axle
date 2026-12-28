/** List tools expose the ids and numbers that write tools and bank-feed dedupe need. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createApp } from '../server.js';

const ROWS: Record<string, unknown[]> = {
  '/api/accounts': [
    {
      id: 7,
      number: '0335',
      name: 'Mercury Checking ••0335',
      currency_code: 'USD',
      current_balance: 27300.96,
      enabled: true,
    },
  ],
  '/api/transactions': [
    {
      id: 41,
      number: 'txn_abc123',
      account_id: 7,
      reference: 'ACH',
      type: 'expense',
      paid_at: '2026-09-12 00:00:00',
      amount: 49,
      currency_code: 'USD',
      contact_name: 'Vendor A',
    },
    { id: 42, type: 'income', paid_at: '2026-09-13 00:00:00', amount: 10, currency_code: 'USD' },
  ],
  '/api/contacts': [{ id: 3, name: 'Acme', email: 'ap@acme.test' }],
};

async function callTool(
  port: number,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-axle-tenant': 'alpha',
    },
    body,
  });
  return res.text();
}

test('list_accounts, list_transactions and list_contacts show ids, number and account', async () => {
  const seen: string[] = [];
  const ak = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push(u.pathname + u.search);
    res.setHeader('content-type', 'application/json');
    const body: Record<string, unknown> = { data: ROWS[u.pathname] ?? [] };
    if (u.pathname === '/api/transactions')
      body.meta = {
        current_page: Number(u.searchParams.get('page') ?? 1),
        last_page: 3,
        total: 52,
      };
    res.end(JSON.stringify(body));
  });
  ak.listen(0, '127.0.0.1');
  await new Promise((r) => ak.once('listening', r));
  const akPort = (ak.address() as { port: number }).port;
  const { app } = createApp({
    MCP_TENANT_SLUGS: 'alpha',
    AKAUNTING__ALPHA__URL: `http://127.0.0.1:${akPort}`,
    AKAUNTING__ALPHA__EMAIL: 'api@alpha.test',
    AKAUNTING__ALPHA__PASS: 'x',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    assert.match(
      await callTool(port, 'akaunting_list_accounts', {}),
      /\[7\] Mercury Checking ••0335 \(0335\)/,
    );
    const txns = await callTool(port, 'akaunting_list_transactions', {});
    assert.match(txns, /id:41 number:txn_abc123 account:7 ref:ACH 2026-09-12 expense/);
    assert.match(txns, /id:42 2026-09-13 income/);
    assert.match(txns, /\(page 1 of 3, 52 transactions\)\\nreceipt:/);
    const page2 = await callTool(port, 'akaunting_list_transactions', { page: 2, limit: 25 });
    assert.match(page2, /page 2 of 3/);
    assert.ok(
      seen.some(
        (p) => p.startsWith('/api/transactions?') && p.includes('page=2') && p.includes('limit=25'),
      ),
      seen.join(' '),
    );
    assert.match(
      await callTool(port, 'akaunting_list_contacts', { type: 'customer' }),
      /\[3\] Acme <ap@acme\.test>/,
    );
  } finally {
    srv.close();
    ak.close();
  }
});
