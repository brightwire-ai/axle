/** Cloudflare REST client: tenant bearer, path routing, read-only GETs, fail-closed errors. */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  CloudflareApiError,
  cfGetDnsRecord,
  cfListDnsRecords,
  cfListZones,
  cfVerifyToken,
} from '../cloudflare.js';

const originalFetch = globalThis.fetch;
const creds = { slug: 'alpha', apiToken: 'tok-alpha', accountId: 'acct-alpha' };
const other = { slug: 'beta', apiToken: 'tok-beta' };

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

function ok(result: unknown) {
  return json({ success: true, result });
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

test('list and verify use the tenant bearer, GET only, and stay on the Cloudflare API host', async () => {
  const calls = stub((call) => {
    if (call.url.includes('/user/tokens/verify')) return ok({ status: 'active', id: 'tok-id' });
    if (call.url.includes('/zones?')) return ok([{ id: 'zone-1', name: 'example.test' }]);
    return ok([]);
  });

  const verified = await cfVerifyToken(creds);
  const zones = await cfListZones(creds, { name: 'example.test', perPage: 10 });
  assert.equal(verified.status, 'active');
  assert.equal(zones[0]?.id, 'zone-1');

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.authorization, 'Bearer tok-alpha');
    assert.match(call.url, /^https:\/\/api\.cloudflare\.com\/client\/v4\//);
    assert.doesNotMatch(call.url, /tok-alpha|tok-beta/);
  }
  assert.match(callAt(calls, 0).url, /\/user\/tokens\/verify$/);
  const listed = callAt(calls, 1);
  assert.match(listed.url, /\/zones\?/);
  assert.match(listed.url, /name=example\.test/);
  assert.match(listed.url, /account\.id=acct-alpha/);
  assert.match(listed.url, /per_page=10/);
});

test('each tenant call sends only that tenant token', async () => {
  const calls = stub(() => ok([]));
  await cfListZones(creds);
  await cfListZones(other);
  assert.equal(callAt(calls, 0).authorization, 'Bearer tok-alpha');
  assert.equal(callAt(calls, 1).authorization, 'Bearer tok-beta');
});

test('DNS record reads stay on GET and include zone and record ids in the path', async () => {
  const calls = stub((call) => {
    if (call.url.includes('/dns_records/rec-9')) {
      return ok({ id: 'rec-9', type: 'A', name: 'www.example.test', content: '1.2.3.4' });
    }
    return ok([{ id: 'rec-1', type: 'TXT', name: 'probe.example.test', content: 'ok' }]);
  });
  const listed = await cfListDnsRecords(creds, 'zone-9', {
    type: 'txt',
    name: 'probe.example.test',
  });
  const one = await cfGetDnsRecord(creds, 'zone-9', 'rec-9');
  assert.equal(listed[0]?.id, 'rec-1');
  assert.equal(one.id, 'rec-9');
  assert.equal(callAt(calls, 0).method, 'GET');
  assert.match(callAt(calls, 0).url, /\/zones\/zone-9\/dns_records\?/);
  assert.match(callAt(calls, 0).url, /type=TXT/);
  assert.equal(callAt(calls, 1).method, 'GET');
  assert.match(callAt(calls, 1).url, /\/zones\/zone-9\/dns_records\/rec-9$/);
});

test('upstream HTTP errors fail closed without echoing the bearer token', async () => {
  stub(() => json({ success: false, errors: [{ message: 'denied' }] }, 401));
  await assert.rejects(
    () => cfListZones(creds),
    (err: unknown) => {
      assert.ok(err instanceof CloudflareApiError);
      assert.equal(err.status, 401);
      assert.doesNotMatch(err.message, /tok-alpha|Bearer /);
      return true;
    },
  );
});
