/** Full recovery snapshots and gateway receipts through the HTTP MCP boundary. */

import assert from 'node:assert/strict';
import http from 'node:http';
import { type TestContext, test } from 'node:test';
import { createApp } from '../server.js';

const contact = {
  id: 3,
  name: 'Acme',
  type: 'customer',
  email: 'ap@acme.test',
  phone: '555-0100',
  address: '123 Example St',
  tax_number: 'TEST-123',
  currency_code: 'USD',
  website: 'https://acme.test',
  reference: 'contact-ref',
  enabled: true,
  extra_field: { preserved: true },
};
const account = {
  id: 7,
  name: 'Checking',
  number: '0335',
  currency_code: 'USD',
  opening_balance: '100.00',
  current_balance: '250.00',
  bank_name: 'Example Bank',
  bank_phone: '555-0101',
  bank_address: '456 Example St',
  enabled: true,
};
const category = { id: 9, name: 'Supplies', type: 'expense', color: '#555555', enabled: false };
const transaction = {
  id: 41,
  type: 'expense',
  account_id: 7,
  category_id: 9,
  contact_id: 3,
  amount: '49.00',
  currency_code: 'USD',
  paid_at: '2026-09-12 00:00:00',
  payment_method: 'bank-transfer',
  number: 'txn_abc123',
  reference: 'ACH',
  description: 'Supplies',
  document_id: null,
};
const payment = { ...transaction, id: 42, document_id: 11, description: 'Invoice payment' };
const document = {
  id: 11,
  type: 'invoice',
  document_number: 'INV-11',
  contact_id: 3,
  contact_name: 'Acme',
  contact_email: 'ap@acme.test',
  contact_address: contact.address,
  contact_tax_number: contact.tax_number,
  currency_code: 'USD',
  currency_rate: 1,
  issued_at: '2026-09-01',
  due_at: '2026-09-30',
  notes: 'Keep these notes',
  status: 'paid',
  amount: '49.00',
  items: {
    data: [
      {
        id: 1,
        name: 'Supplies',
        description: 'Paper',
        quantity: 2,
        price: 20,
        tax_ids: [5],
        total: 40,
      },
      {
        id: 2,
        name: 'Delivery',
        description: 'Shipping',
        quantity: 1,
        price: 9,
        tax_ids: [],
        total: 9,
      },
    ],
  },
  totals: { data: [{ code: 'total', amount: '49.00' }] },
};
const records: Record<string, unknown> = {
  '/api/contacts/3': contact,
  '/api/accounts/7': account,
  '/api/categories/9': category,
  '/api/transactions/41': transaction,
  '/api/transactions/42': payment,
  '/api/documents/11': document,
};

async function callTool(
  port: number,
  name: string,
  args: Record<string, unknown>,
  requestId?: string,
) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-axle-tenant': 'alpha',
      ...(requestId === undefined ? {} : { 'x-axle-request-id': requestId }),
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

function assertDocumentResult(text: string, record: typeof document, requestId: string) {
  const summary = [
    `• id:11 ${record.document_number} — Acme — USD 49.00 [paid] due:2026-09-30`,
    '   - Supplies — Paper x2 @ USD 20.00 = USD 40.00',
    '   - Delivery — Shipping x1 @ USD 9.00 = USD 9.00',
    '   total: USD 49.00 | sum_items: USD 49.00 | id: 11 amount_ok amount=49 sum_items=49',
  ].join('\n');
  assert.equal(
    text,
    `${summary}\n\nrecord (json):\n${JSON.stringify(record, null, 2)}\nreceipt: requestId=${requestId}`,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const json = text.split('\n\nrecord (json):\n')[1]!.split('\nreceipt: requestId=')[0]!;
  assert.deepEqual(JSON.parse(json), record);
}

async function fixture(t: TestContext) {
  const seen: URL[] = [];
  const backend = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(url);
    // Force overlapping requests to finish out of order.
    setTimeout(
      () => {
        res.setHeader('content-type', 'application/json');
        const record = records[url.pathname];
        const data =
          url.searchParams.get('search') === 'type:bill'
            ? { ...document, type: 'bill', document_number: 'BILL-11' }
            : url.searchParams.get('search') === 'type:vendor'
              ? { ...contact, type: 'vendor' }
              : record;
        res.end(JSON.stringify({ data }));
      },
      seen.length % 2 ? 30 : 1,
    );
  });
  backend.listen(0, '127.0.0.1');
  await new Promise((resolve) => backend.once('listening', resolve));
  const backendPort = (backend.address() as { port: number }).port;
  const { app } = createApp({
    MCP_TENANT_SLUGS: 'alpha',
    AKAUNTING__ALPHA__URL: `http://127.0.0.1:${backendPort}`,
    AKAUNTING__ALPHA__EMAIL: 'api@alpha.test',
    AKAUNTING__ALPHA__PASS: 'x',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
    backend.close();
  });
  return { port: (server.address() as { port: number }).port, seen };
}

test('HTTP receipts stay with concurrent same-tool calls, absent headers and tool errors', async (t) => {
  const { port } = await fixture(t);
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  const results = await Promise.all(
    ids.map((id) => callTool(port, 'akaunting_get_contact', { id: 3 }, id)),
  );
  for (const [i, result] of results.entries()) {
    assert.ok(!result.isError);
    assert.equal(resultText(result).split('\n').at(-1), `receipt: requestId=${ids[i]}`);
    assert.equal(resultText(result).split('receipt: requestId=').length, 2);
  }
  const absent = await callTool(port, 'akaunting_get_contact', { id: 3 });
  assert.equal(resultText(absent).split('\n').at(-1), 'receipt: requestId=none');
  const gated = await callTool(port, 'akaunting_delete_contact', { id: 3 }, ids[0]);
  assert.equal(gated.isError, true);
  assert.match(resultText(gated), /writes are disabled/);
  assert.equal(resultText(gated).split('\n').at(-1), `receipt: requestId=${ids[0]}`);
  const invalid = await callTool(port, 'akaunting_get_contact', { id: -1 }, ids[1]);
  assert.equal(invalid.isError, true);
  assert.equal(resultText(invalid).split('\n').at(-1), `receipt: requestId=${ids[1]}`);
});

test('recovery reads preserve every upstream field and relationship with receipts', async (t) => {
  const { port, seen } = await fixture(t);
  const cases = [
    ['contact', contact],
    ['account', account],
    ['category', category],
    ['transaction', transaction],
    ['payment', payment],
    ['document', document],
  ] as const;
  for (const [name, record] of cases) {
    const result = await callTool(port, `akaunting_get_${name}`, { id: record.id }, `read-${name}`);
    assert.ok(!result.isError, resultText(result));
    if (name === 'document') {
      assertDocumentResult(resultText(result), record, 'read-document');
    } else {
      assert.equal(
        resultText(result),
        `${JSON.stringify(record, null, 2)}\nreceipt: requestId=read-${name}`,
      );
    }
  }
  const vendor = await callTool(port, 'akaunting_get_contact', { id: 3, type: 'vendor' });
  assert.equal(
    resultText(vendor),
    `${JSON.stringify({ ...contact, type: 'vendor' }, null, 2)}\nreceipt: requestId=none`,
  );
  assert.ok(
    seen.some(
      (u) => u.pathname === '/api/contacts/3' && u.searchParams.get('search') === 'type:vendor',
    ),
  );
  const bill = await callTool(port, 'akaunting_get_document', { id: 11, type: 'bill' });
  assertDocumentResult(
    resultText(bill),
    { ...document, type: 'bill', document_number: 'BILL-11' },
    'none',
  );
  assert.ok(
    seen.some(
      (u) => u.pathname === '/api/documents/11' && u.searchParams.get('search') === 'type:bill',
    ),
  );
});
