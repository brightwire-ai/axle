/** Money-affecting Akaunting fields stay behind the ledger gate. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { type TestContext, test } from 'node:test';
import { createApp } from '../server.js';

const LEDGER_DISABLED =
  'Akaunting ledger writes (transactions/payments) are disabled on this server (MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set). These post money-adjacent ledger entries and require explicit human enablement.';

type Seen = { method: string; path: string; body: string };

const draftInvoice = {
  id: 11,
  type: 'invoice',
  document_number: 'INV-11',
  contact_id: 3,
  contact_name: 'Acme',
  currency_code: 'USD',
  issued_at: '2026-09-01',
  due_at: '2026-09-30',
  notes: 'Keep these notes',
  status: 'draft',
  amount: '40.00',
  category_id: 4,
  items: {
    data: [{ name: 'Supplies', description: 'Paper', quantity: 2, price: 20, total: 40 }],
  },
  transactions: { data: [] },
  payments: { data: [] },
};

const paidInvoice = {
  ...draftInvoice,
  status: 'paid',
  transactions: { data: [{ id: 42, amount: '49.00' }] },
};

const partialInvoice = {
  ...draftInvoice,
  status: 'partial',
  transactions: { data: [{ id: 43, amount: '10.00' }] },
};

const sentWithPayment = {
  ...draftInvoice,
  status: 'sent',
  payments: { data: [{ id: 44, amount: '5.00' }] },
};

const draftBill = {
  ...draftInvoice,
  id: 21,
  type: 'bill',
  document_number: 'BILL-21',
  status: 'draft',
};

const paidBill = {
  ...draftBill,
  status: 'paid',
  transactions: [{ id: 52, amount: '49.00' }],
};

const receivedBill = {
  ...draftBill,
  status: 'received',
};

async function callTool(port: number, name: string, args: Record<string, unknown>) {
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
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const wire = await res.text();
  const data = wire.split('\n').find((line) => line.startsWith('data: '));
  const response = JSON.parse(data ? data.slice(6) : wire);
  assert.ok(response.result, wire);
  return response.result as { content: { type: string; text: string }[]; isError?: boolean };
}

function resultText(result: Awaited<ReturnType<typeof callTool>>) {
  assert.equal(result.content.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(result.content[0]!.type, 'text');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  return result.content[0]!.text;
}

function documentFor(url: URL, docs: Record<string, unknown>) {
  const match = url.pathname.match(/^\/api\/documents\/(\d+)$/);
  if (!match) return undefined;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const id = match[1]!;
  const type = url.searchParams.get('search') === 'type:bill' ? 'bill' : 'invoice';
  return docs[`${type}:${id}`];
}

async function fixture(
  t: TestContext,
  opts: {
    writes?: boolean;
    ledgerWrites?: boolean;
    docs?: Record<string, unknown>;
  } = {},
) {
  const seen: Seen[] = [];
  const docs: Record<string, unknown> = {
    'invoice:11': draftInvoice,
    'bill:21': draftBill,
    ...(opts.docs ?? {}),
  };
  const backend = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c as Buffer));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ method: req.method ?? '', path: url.pathname, body });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        const doc = documentFor(url, docs);
        res.end(JSON.stringify({ data: doc ?? {} }));
        return;
      }
      if (req.method === 'DELETE') {
        res.end(JSON.stringify({ data: true }));
        return;
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      if (url.pathname === '/api/accounts' || url.pathname.startsWith('/api/accounts/')) {
        res.end(
          JSON.stringify({
            data: { id: 7, name: parsed.name ?? 'Checking', ...parsed },
          }),
        );
        return;
      }
      const existing = documentFor(url, docs) ?? {};
      res.end(
        JSON.stringify({
          data: { ...(existing as object), ...parsed, id: (existing as { id?: number }).id },
        }),
      );
    });
  });
  backend.listen(0, '127.0.0.1');
  await new Promise((resolve) => backend.once('listening', resolve));
  const backendPort = (backend.address() as { port: number }).port;
  const env: NodeJS.ProcessEnv = {
    MCP_TENANT_SLUGS: 'alpha',
    AKAUNTING__ALPHA__URL: `http://127.0.0.1:${backendPort}`,
    AKAUNTING__ALPHA__EMAIL: 'api@alpha.test',
    AKAUNTING__ALPHA__PASS: 'x',
  };
  if (opts.writes !== false) env.MCP_AKAUNTING_ALLOW_WRITES = 'true';
  if (opts.ledgerWrites) env.MCP_AKAUNTING_ALLOW_LEDGER_WRITES = 'true';
  const { app } = createApp(env);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    backend.close();
  });
  return { port: (server.address() as { port: number }).port, seen };
}

function methods(seen: Seen[]) {
  return seen.map((s) => `${s.method} ${s.path}`);
}

test('update_account with opening_balance is refused when ledger writes are off and makes no upstream call', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_update_account', {
    id: 7,
    opening_balance: 250,
  });
  assert.equal(result.isError, true);
  assert.match(
    resultText(result),
    new RegExp(LEDGER_DISABLED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
  assert.deepEqual(seen, []);
});

test('update_account without opening_balance still updates when writes are on and ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_update_account', { id: 7, name: 'Ops' });
  assert.ok(!result.isError, resultText(result));
  assert.match(resultText(result), /Updated account/);
  assert.deepEqual(methods(seen), ['PUT /api/accounts/7']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.doesNotMatch(seen[0]!.body, /opening_balance/);
});

test('update_account with opening_balance succeeds when ledger writes are on', async (t) => {
  const { port, seen } = await fixture(t, { ledgerWrites: true });
  const result = await callTool(port, 'akaunting_update_account', {
    id: 7,
    opening_balance: 0,
  });
  assert.ok(!result.isError, resultText(result));
  assert.deepEqual(methods(seen), ['PUT /api/accounts/7']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(seen[0]!.body, /"opening_balance":0/);
});

test('create_account with a non-zero opening_balance is refused when ledger writes are off and makes no upstream call', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_create_account', {
    name: 'Checking',
    number: '0335',
    opening_balance: 100,
  });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.deepEqual(seen, []);
});

test('create_account with a zero opening_balance stays allowed when writes are on and ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t);
  const omitted = await callTool(port, 'akaunting_create_account', {
    name: 'Checking',
    number: '0335',
  });
  assert.ok(!omitted.isError, resultText(omitted));
  const zero = await callTool(port, 'akaunting_create_account', {
    name: 'Cash',
    number: '0001',
    type: 'cash',
    opening_balance: 0,
  });
  assert.ok(!zero.isError, resultText(zero));
  assert.deepEqual(methods(seen), ['POST /api/accounts', 'POST /api/accounts']);
});

test('create_account with a non-zero opening_balance succeeds when ledger writes are on', async (t) => {
  const { port, seen } = await fixture(t, { ledgerWrites: true });
  const result = await callTool(port, 'akaunting_create_account', {
    name: 'Checking',
    number: '0335',
    opening_balance: 100,
  });
  assert.ok(!result.isError, resultText(result));
  assert.deepEqual(methods(seen), ['POST /api/accounts']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(seen[0]!.body, /"opening_balance":100/);
});

test('update_invoice refuses money statuses and makes no upstream call', async (t) => {
  const { port, seen } = await fixture(t, { ledgerWrites: true });
  for (const status of ['paid', 'partial', 'viewed', 'overdue']) {
    const result = await callTool(port, 'akaunting_update_invoice', { id: 11, status });
    assert.equal(result.isError, true, status);
  }
  assert.deepEqual(seen, []);
});

test('update_invoice allowlisted statuses and omitted status keep the stored status path', async (t) => {
  const { port, seen } = await fixture(t);
  for (const status of ['draft', 'sent', 'cancelled'] as const) {
    const result = await callTool(port, 'akaunting_update_invoice', { id: 11, status });
    assert.ok(!result.isError, `${status}: ${resultText(result)}`);
  }
  const omitted = await callTool(port, 'akaunting_update_invoice', { id: 11, notes: 'n' });
  assert.ok(!omitted.isError, resultText(omitted));
  const puts = seen.filter((s) => s.method === 'PUT');
  assert.equal(puts.length, 4);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[0]!.body, /"status":"draft"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[1]!.body, /"status":"sent"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[2]!.body, /"status":"cancelled"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[3]!.body, /"status":"draft"/);
});

test('update_bill refuses money statuses and makes no upstream call', async (t) => {
  const { port, seen } = await fixture(t, { ledgerWrites: true });
  for (const status of ['paid', 'partial', 'sent']) {
    const result = await callTool(port, 'akaunting_update_bill', { id: 21, status });
    assert.equal(result.isError, true, status);
  }
  assert.deepEqual(seen, []);
});

test('update_bill allowlisted statuses and omitted status keep the stored status path', async (t) => {
  const { port, seen } = await fixture(t);
  for (const status of ['draft', 'received', 'cancelled'] as const) {
    const result = await callTool(port, 'akaunting_update_bill', { id: 21, status });
    assert.ok(!result.isError, `${status}: ${resultText(result)}`);
  }
  const omitted = await callTool(port, 'akaunting_update_bill', { id: 21, notes: 'n' });
  assert.ok(!omitted.isError, resultText(omitted));
  const puts = seen.filter((s) => s.method === 'PUT');
  assert.equal(puts.length, 4);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[0]!.body, /"status":"draft"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[1]!.body, /"status":"received"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[2]!.body, /"status":"cancelled"/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(puts[3]!.body, /"status":"draft"/);
});

test('delete_invoice of a paid, partial, or payment-linked document is refused when ledger writes are off', async (t) => {
  for (const doc of [paidInvoice, partialInvoice, sentWithPayment]) {
    const { port, seen } = await fixture(t, { docs: { 'invoice:11': doc } });
    const result = await callTool(port, 'akaunting_delete_invoice', { id: 11 });
    assert.equal(result.isError, true, String(doc.status));
    assert.match(resultText(result), /linked payments/);
    assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
    assert.equal(
      seen.some((s) => s.method === 'DELETE'),
      false,
    );
    assert.ok(seen.some((s) => s.method === 'GET' && s.path === '/api/documents/11'));
  }
});

test('delete_invoice of a draft with no payments still deletes when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_delete_invoice', { id: 11 });
  assert.ok(!result.isError, resultText(result));
  assert.match(resultText(result), /Deleted invoice id 11/);
  assert.deepEqual(methods(seen), ['GET /api/documents/11', 'DELETE /api/documents/11']);
});

test('delete_invoice of a paid document succeeds when ledger writes are on', async (t) => {
  const { port, seen } = await fixture(t, {
    ledgerWrites: true,
    docs: { 'invoice:11': paidInvoice },
  });
  const result = await callTool(port, 'akaunting_delete_invoice', { id: 11 });
  assert.ok(!result.isError, resultText(result));
  assert.deepEqual(methods(seen), ['GET /api/documents/11', 'DELETE /api/documents/11']);
});

test('delete_bill of a paid document is refused when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'bill:21': paidBill } });
  const result = await callTool(port, 'akaunting_delete_bill', { id: 21 });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /linked payments/);
  assert.equal(
    seen.some((s) => s.method === 'DELETE'),
    false,
  );
  assert.ok(seen.some((s) => s.method === 'GET' && s.path === '/api/documents/21'));
});

test('delete_bill of a received bill with no payments still deletes when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'bill:21': receivedBill } });
  const result = await callTool(port, 'akaunting_delete_bill', { id: 21 });
  assert.ok(!result.isError, resultText(result));
  assert.match(resultText(result), /Deleted bill id 21/);
  assert.deepEqual(methods(seen), ['GET /api/documents/21', 'DELETE /api/documents/21']);
});

test('delete_bill of a paid document succeeds when ledger writes are on', async (t) => {
  const { port, seen } = await fixture(t, {
    ledgerWrites: true,
    docs: { 'bill:21': paidBill },
  });
  const result = await callTool(port, 'akaunting_delete_bill', { id: 21 });
  assert.ok(!result.isError, resultText(result));
  assert.deepEqual(methods(seen), ['GET /api/documents/21', 'DELETE /api/documents/21']);
});

test('writes-off still refuses money-field tools before any upstream call', async (t) => {
  const { port, seen } = await fixture(t, { writes: false });
  const calls = [
    ['akaunting_update_account', { id: 7, opening_balance: 1 }],
    ['akaunting_create_account', { name: 'A', number: '1', opening_balance: 1 }],
    ['akaunting_update_invoice', { id: 11, status: 'sent' }],
    ['akaunting_delete_invoice', { id: 11 }],
    ['akaunting_update_bill', { id: 21, status: 'received' }],
    ['akaunting_delete_bill', { id: 21 }],
  ] as const;
  for (const [name, args] of calls) {
    const result = await callTool(port, name, args);
    assert.equal(result.isError, true, name);
    assert.match(resultText(result), /writes are disabled/);
  }
  assert.deepEqual(seen, []);
});

test('invalid invoice and bill statuses are refused before any upstream call even when writes are off', async (t) => {
  const { port, seen } = await fixture(t, { writes: false });
  const invoice = await callTool(port, 'akaunting_update_invoice', { id: 11, status: 'paid' });
  assert.equal(invoice.isError, true);
  const bill = await callTool(port, 'akaunting_update_bill', { id: 21, status: 'paid' });
  assert.equal(bill.isError, true);
  assert.deepEqual(seen, []);
});

test('paid invoice status changes are refused when ledger writes are off and allowed when they are on', async (t) => {
  for (const status of ['draft', 'cancelled'] as const) {
    const off = await fixture(t, { docs: { 'invoice:11': paidInvoice } });
    const refused = await callTool(off.port, 'akaunting_update_invoice', { id: 11, status });
    assert.equal(refused.isError, true, status);
    assert.match(resultText(refused), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
    assert.equal(
      off.seen.some((s) => s.method === 'PUT'),
      false,
      status,
    );
    assert.ok(off.seen.some((s) => s.method === 'GET' && s.path === '/api/documents/11'));

    const on = await fixture(t, { ledgerWrites: true, docs: { 'invoice:11': paidInvoice } });
    const allowed = await callTool(on.port, 'akaunting_update_invoice', { id: 11, status });
    assert.ok(!allowed.isError, `${status}: ${resultText(allowed)}`);
    assert.ok(on.seen.some((s) => s.method === 'PUT' && s.path === '/api/documents/11'));
  }
});

test('partial invoice status sent is refused when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'invoice:11': partialInvoice } });
  const result = await callTool(port, 'akaunting_update_invoice', { id: 11, status: 'sent' });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    seen.some((s) => s.method === 'PUT'),
    false,
  );
});

test('paid bill status draft is refused when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'bill:21': paidBill } });
  const result = await callTool(port, 'akaunting_update_bill', { id: 21, status: 'draft' });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    seen.some((s) => s.method === 'PUT'),
    false,
  );
});

test('paid invoice items change is refused when ledger writes are off and makes no PUT', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'invoice:11': paidInvoice } });
  const result = await callTool(port, 'akaunting_update_invoice', {
    id: 11,
    items: [{ name: 'Supplies', description: 'Paper', quantity: 3, price: 20 }],
  });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    seen.some((s) => s.method === 'PUT'),
    false,
  );
});

test('paid invoice currency_code change is refused when ledger writes are off and allowed when they are on', async (t) => {
  const off = await fixture(t, { docs: { 'invoice:11': paidInvoice } });
  const refused = await callTool(off.port, 'akaunting_update_invoice', {
    id: 11,
    currency_code: 'EUR',
  });
  assert.equal(refused.isError, true);
  assert.match(resultText(refused), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    off.seen.some((s) => s.method === 'PUT'),
    false,
  );
  assert.ok(off.seen.some((s) => s.method === 'GET' && s.path === '/api/documents/11'));

  const on = await fixture(t, { ledgerWrites: true, docs: { 'invoice:11': paidInvoice } });
  const allowed = await callTool(on.port, 'akaunting_update_invoice', {
    id: 11,
    currency_code: 'EUR',
  });
  assert.ok(!allowed.isError, resultText(allowed));
  const put = on.seen.find((s) => s.method === 'PUT' && s.path === '/api/documents/11');
  assert.ok(put);
  assert.match(put.body, /"currency_code":"EUR"/);
});

test('partial invoice and paid bill currency_code changes are refused when ledger writes are off', async (t) => {
  const invoice = await fixture(t, { docs: { 'invoice:11': partialInvoice } });
  const invoiceResult = await callTool(invoice.port, 'akaunting_update_invoice', {
    id: 11,
    currency_code: 'EUR',
  });
  assert.equal(invoiceResult.isError, true);
  assert.match(resultText(invoiceResult), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    invoice.seen.some((s) => s.method === 'PUT'),
    false,
  );

  const bill = await fixture(t, { docs: { 'bill:21': paidBill } });
  const billResult = await callTool(bill.port, 'akaunting_update_bill', {
    id: 21,
    currency_code: 'EUR',
  });
  assert.equal(billResult.isError, true);
  assert.match(resultText(billResult), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
  assert.equal(
    bill.seen.some((s) => s.method === 'PUT'),
    false,
  );
});

test('draft invoice currency_code change stays allowed when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_update_invoice', {
    id: 11,
    currency_code: 'EUR',
  });
  assert.ok(!result.isError, resultText(result));
  const put = seen.find((s) => s.method === 'PUT' && s.path === '/api/documents/11');
  assert.ok(put);
  assert.match(put.body, /"currency_code":"EUR"/);
});

test('paid invoice notes change stays allowed when ledger writes are off and keeps the stored status', async (t) => {
  const { port, seen } = await fixture(t, { docs: { 'invoice:11': paidInvoice } });
  const result = await callTool(port, 'akaunting_update_invoice', { id: 11, notes: 'Keep paid' });
  assert.ok(!result.isError, resultText(result));
  const put = seen.find((s) => s.method === 'PUT' && s.path === '/api/documents/11');
  assert.ok(put);
  assert.match(put.body, /"status":"paid"/);
  assert.match(put.body, /"notes":"Keep paid"/);
});

test('mark_invoice_sent refuses paid and partial invoices when ledger writes are off', async (t) => {
  for (const doc of [paidInvoice, partialInvoice]) {
    const { port, seen } = await fixture(t, { docs: { 'invoice:11': doc } });
    const result = await callTool(port, 'akaunting_mark_invoice_sent', { id: 11 });
    assert.equal(result.isError, true, String(doc.status));
    assert.match(resultText(result), /MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set/);
    assert.equal(
      seen.some((s) => s.method === 'PUT'),
      false,
      String(doc.status),
    );
  }
});

test('mark_invoice_sent still marks a draft invoice sent when ledger writes are off', async (t) => {
  const { port, seen } = await fixture(t);
  const result = await callTool(port, 'akaunting_mark_invoice_sent', { id: 11 });
  assert.ok(!result.isError, resultText(result));
  assert.match(resultText(result), /marked sent/);
  assert.ok(seen.some((s) => s.method === 'PUT' && s.path === '/api/documents/11'));
});
