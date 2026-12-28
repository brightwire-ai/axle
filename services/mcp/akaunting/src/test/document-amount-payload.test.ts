/**
 * Create/update document payloads send amount 0 with per-line totals of
 * quantity × price. Akaunting 3.1.21 requires amount, treats 0 as empty, then
 * adds each computed item total onto that amount — so any non-zero amount
 * (pre-summed, stored, or re-summed) makes documents.amount and the total row
 * more than the line sum. Pure payload builders; no network.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDocumentPutBody, documentLineItems } from '../akaunting.js';
import { amountAudit, buildCreateDocumentPayload } from '../server.js';

const cents = (n: number) => Math.round(n * 100) / 100;
const lineArgs = {
  contact_id: 7,
  currency_code: 'USD',
  issued_at: '2026-11-01',
  due_at: '2026-11-15',
  items: [
    { name: 'Hosting', description: 'November', quantity: 3, price: 19.99 },
    { name: 'Support', quantity: 1.5, price: 33.34 },
  ],
};
// Akaunting returns stored item fields as strings; keep that shape here.
const storedItems = [
  { name: 'Hosting', description: 'November', quantity: 3, price: 19.99, total: '59.97' },
  { name: 'Support', description: '', quantity: 1.5, price: 33.34, total: '50.01' },
];

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function assertLineTotals(items: any[]) {
  assert.equal(items.length, 2);
  for (const it of items) {
    assert.equal(it.total, cents(it.quantity * it.price));
    assert.equal(typeof it.description, 'string');
  }
}

test('create-invoice payload sends amount 0; item total equals quantity × price', () => {
  const payload = buildCreateDocumentPayload('invoice', lineArgs, {
    documentNumber: 'INV-1',
    contactName: 'Acme',
    categoryId: 4,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  assert.equal(payload.amount, 0);
  assert.equal(payload.type, 'invoice');
  assert.equal(payload.status, 'draft');
  assertLineTotals(payload.items);
  assert.equal(payload.items[1].description, ''); // omitted description -> ""
});

test('create-bill payload sends amount 0; item total equals quantity × price', () => {
  const payload = buildCreateDocumentPayload('bill', lineArgs, {
    documentNumber: 'BILL-1',
    contactName: 'Vendor Co',
    categoryId: 5,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  assert.equal(payload.amount, 0);
  assert.equal(payload.type, 'bill');
  assert.equal(payload.status, 'draft');
  assertLineTotals(payload.items);
  assert.equal(payload.items[1].description, '');
});

test('PUT body sends amount 0 even when the stored amount is already 2x the line sum', () => {
  // A document stored by the old (doubling) payload: lines correct, amount doubled.
  const lineSum = cents(59.97 + 50.01); // 109.98
  const doc = {
    id: 42,
    type: 'invoice',
    document_number: 'INV-42',
    status: 'draft',
    issued_at: '2026-11-01',
    due_at: '2026-11-15',
    amount: cents(lineSum * 2),
    currency_code: 'USD',
    contact_id: 7,
    contact_name: 'Acme',
    category_id: 4,
    notes: 'net 14',
    items: { data: storedItems },
  };
  // markDocumentSent path: reconstruct from the stored document, status -> sent.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const sentItems = documentLineItems('invoice', (doc.items as any).data);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const sentBody = buildDocumentPutBody('invoice', doc, sentItems, 'sent') as any;
  assert.equal(sentBody.amount, 0);
  assert.notEqual(sentBody.amount, doc.amount);
  assertLineTotals(sentBody.items);
  assert.equal(sentBody.status, 'sent');
  assert.equal(sentBody.contact_id, 7);
  assert.equal(sentBody.contact_name, 'Acme');
  assert.equal(sentBody.category_id, 4);
  // updateDocument resolves status before building the body:
  // (changes.status ?? doc.status). A doubled stored amount is still sent as 0.
  const changes = { status: 'sent' };
  const updateBody = buildDocumentPutBody(
    'invoice',
    doc,
    sentItems,
    (changes.status as string) ?? doc.status,
    changes,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  assert.equal(updateBody.amount, 0);
  assert.notEqual(updateBody.amount, doc.amount);
  assertLineTotals(updateBody.items);
  assert.equal(updateBody.status, 'sent');
});

test('PUT body keeps caller-supplied lines at total = quantity × price', () => {
  const doc = {
    id: 43,
    type: 'bill',
    document_number: 'BILL-43',
    status: 'draft',
    issued_at: '2026-11-01',
    due_at: '2026-11-15',
    amount: 999,
    currency_code: 'USD',
    contact_id: 8,
    contact_name: 'Vendor Co',
    category_id: 5,
    items: { data: storedItems },
  };
  const edited = documentLineItems('bill', [
    { name: 'Licence', description: 'annual', quantity: 2, price: 10.005 },
    { name: 'Setup', quantity: 1, price: 250 },
  ]);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const body = buildDocumentPutBody('bill', doc, edited, doc.status) as any;
  assert.equal(body.amount, 0);
  assert.equal(body.items[0].total, 20.01); // 2 × 10.005 rounded to cents
  assert.equal(body.items[1].total, 250);
  assert.equal(body.items[1].description, '');
  assert.equal(body.status, 'draft');
});

test('line totals are quantity × price even when a stored or caller total disagrees', () => {
  const items = documentLineItems('invoice', [
    { name: 'Labour', quantity: 1, price: 5000, total: 10000 },
  ]);
  assert.equal(items[0].total, 5000);
  assert.equal(items[0].description, '');
});

test('amountAudit points a doubled row at a human-approved re-save, not a database patch', () => {
  const doubled = amountAudit({
    id: 1,
    amount: 10000,
    items: { data: [{ quantity: 1, price: 5000, total: 5000 }] },
  });
  assert.match(doubled, /DOUBLE_TOTAL_SUSPECTED/);
  assert.match(doubled, /fixed module/);
  assert.match(doubled, /re-save through the fixed module path/);
  assert.match(doubled, /human-approved data step/);
  assert.doesNotMatch(doubled, /escalate/i);
  assert.doesNotMatch(doubled, /DB patch/i);

  const ok = amountAudit({
    id: 2,
    amount: 15000,
    items: { data: [{ quantity: 1, price: 15000, total: 15000 }] },
  });
  assert.match(ok, /amount_ok/);
  assert.doesNotMatch(ok, /DOUBLE_TOTAL_SUSPECTED/);
});
