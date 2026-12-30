/** Mercury REST client: tenant bearer, path encoding, read-only GETs, fail-closed errors. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  getAccount,
  getRecipient,
  getTransaction,
  listAccounts,
  listCards,
  listRecipients,
  listStatements,
  listTransactions,
  listTransactionsRaw,
} from '../mercury.js';

const originalFetch = globalThis.fetch;
const creds = { slug: 'alpha', token: 'tok-alpha' };
const other = { slug: 'beta', token: 'tok-beta' };

type Call = { url: string; method: string; authorization: string };

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input, init) => {
    const headers = new Headers(init?.headers);
    const call = {
      url: String(input),
      method: String(init?.method ?? 'GET'),
      authorization: headers.get('authorization') ?? '',
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}

function callAt(calls: Call[], index: number): Call {
  const call = calls[index];
  assert.ok(call, `expected upstream call ${index}`);
  return call;
}

test('list and get use the tenant bearer, GET only, and encode account ids', async () => {
  const calls = stub((call) => {
    if (call.url.includes('/accounts')) return json({ accounts: [{ id: 'acct-1', name: 'Ops' }] });
    if (call.url.includes('/account/acct%2F1'))
      return json({ account: { id: 'acct/1', name: 'Ops' } });
    return json({});
  });

  const listed = await listAccounts(creds, { limit: 10, startAfter: 'cursor-1' });
  assert.equal(listed[0]?.id, 'acct-1');
  const account = await getAccount(creds, 'acct/1');
  assert.equal(account.id, 'acct/1');

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.authorization, 'Bearer tok-alpha');
    assert.match(call.url, /^https:\/\/api\.mercury\.com\/api\/v1\//);
    assert.doesNotMatch(call.url, /tok-alpha|tok-beta/);
  }
  const first = callAt(calls, 0);
  const second = callAt(calls, 1);
  assert.match(first.url, /\/accounts\?/);
  assert.match(first.url, /limit=10/);
  assert.match(first.url, /start_after=cursor-1/);
  assert.match(second.url, /\/account\/acct%2F1$/);
});

test('each tenant call sends only that tenant token', async () => {
  const calls = stub(() => json([]));
  await listAccounts(creds);
  await listAccounts(other);
  assert.equal(callAt(calls, 0).authorization, 'Bearer tok-alpha');
  assert.equal(callAt(calls, 1).authorization, 'Bearer tok-beta');
});

test('account sub-resources use the singular /account/:id path', async () => {
  const calls = stub(() => json({ transactions: [], cards: [], statements: [] }));
  await listTransactions(creds, {
    accountId: 'acct-9',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
  });
  await getTransaction(creds, 'acct-9', 'txn/2');
  await listCards(creds, 'acct-9');
  await listStatements(creds, 'acct-9', { startDate: '2026-01-01' });

  assert.match(callAt(calls, 0).url, /\/account\/acct-9\/transactions\?/);
  assert.doesNotMatch(callAt(calls, 0).url, /\/accounts\/acct-9\//);
  assert.match(callAt(calls, 1).url, /\/account\/acct-9\/transactions\/txn%2F2$/);
  assert.match(callAt(calls, 2).url, /\/account\/acct-9\/cards\?/);
  assert.match(callAt(calls, 3).url, /\/account\/acct-9\/statements\?/);
  for (const call of calls) assert.equal(call.method, 'GET');
});

test('transactions default to a 90-day start window and unwrap total plus rows', async () => {
  const before = Date.now();
  const calls = stub(() => json({ total: 3, transactions: [{ id: 't1' }, { id: 't2' }] }));
  const rows = await listTransactions(creds);
  const raw = await listTransactionsRaw(creds, { search: 'payroll' });
  const after = Date.now();

  assert.deepEqual(
    rows.map((r) => r.id),
    ['t1', 't2'],
  );
  assert.equal(raw.total, 3);
  assert.equal(raw.transactions.length, 2);

  const start = new URL(callAt(calls, 0).url).searchParams.get('start');
  assert.ok(start);
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const day = 864e5;
  assert.ok(startMs >= before - 91 * day && startMs <= after - 89 * day);
  assert.equal(new URL(callAt(calls, 1).url).searchParams.get('search'), 'payroll');
  assert.match(callAt(calls, 0).url, /\/transactions\?/);
});

test('recipients stay on GET and encode recipient ids', async () => {
  const calls = stub((call) => {
    if (call.url.includes('/recipients/'))
      return json({ recipient: { id: 'r/1', name: 'Vendor' } });
    return json({ recipients: [{ id: 'r1', name: 'Vendor' }] });
  });
  const listed = await listRecipients(creds, { limit: 5 });
  const one = await getRecipient(creds, 'r/1');
  assert.equal(listed[0]?.id, 'r1');
  assert.equal(one.id, 'r/1');
  assert.equal(callAt(calls, 0).method, 'GET');
  assert.match(callAt(calls, 1).url, /\/recipients\/r%2F1$/);
});

test('upstream HTTP errors fail closed without echoing the bearer token', async () => {
  stub(() => new Response('upstream failed', { status: 401 }));
  await assert.rejects(
    () => listAccounts(creds),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Mercury HTTP 401 \(alpha\)/);
      assert.doesNotMatch(err.message, /tok-alpha|Bearer /);
      return true;
    },
  );
});
