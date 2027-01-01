/**
 * DNS tool input validation and existing-record type guard (no live network).
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { cfGetDnsRecord } from '../cloudflare.js';
import { deleteRecord, getRecord, listRecords, upsertRecord } from '../dns.js';
import type { TenantCreds } from '../tenants.js';

const PIN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER_ZONE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const RECORD_ID = 'cccccccccccccccccccccccccccccccc';
const NS_ID = 'dddddddddddddddddddddddddddddddd';
const MX_ID = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const pinned: TenantCreds = {
  slug: 'alpha',
  apiToken: 'cf-ae',
  zoneId: PIN,
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

type Call = { url: string; method: string };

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
    const call = {
      url: String(input),
      method: String(init?.method ?? 'GET'),
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return calls;
}

function pathnameOf(url: string): string {
  return new URL(url).pathname;
}

describe('DNS id validation refuses before any Cloudflare call', () => {
  it('refuses a record_id containing ../ or / and does not fetch', async () => {
    const calls = stub(() => {
      throw new Error('fetch should not be called');
    });

    for (const recordId of ['../outside', 'foo/bar', `${RECORD_ID}/../${OTHER_ZONE}`]) {
      await assert.rejects(
        () => getRecord(pinned, { recordId }),
        /record_id must be a 32-character/,
      );
      await assert.rejects(
        () =>
          upsertRecord(pinned, {
            recordId,
            name: 'www.example.test',
            type: 'A',
            content: '1.2.3.4',
          }),
        /record_id must be a 32-character/,
      );
      await assert.rejects(
        () => deleteRecord(pinned, { recordId, type: 'A' }),
        /record_id must be a 32-character/,
      );
    }

    assert.equal(calls.length, 0);
  });

  it('refuses an invalid zone_id and an invalid configured zone pin before fetch', async () => {
    const calls = stub(() => {
      throw new Error('fetch should not be called');
    });

    await assert.rejects(
      () => listRecords({ slug: 'beta', apiToken: 'cf-bw' }, 'not-a-zone'),
      /zone_id must be a 32-character/,
    );
    await assert.rejects(
      () => listRecords({ slug: 'alpha', apiToken: 'cf-ae', zoneId: 'zone-pin' }),
      /zone pin must be a 32-character/,
    );
    assert.equal(calls.length, 0);
  });
});

describe('pinned tenant request paths stay under the pin', () => {
  it('keeps every request path under /zones/{pin}/', async () => {
    const calls = stub((call) => {
      const path = pathnameOf(call.url);
      if (call.method === 'GET' && path.endsWith(`/dns_records/${RECORD_ID}`)) {
        return ok({
          id: RECORD_ID,
          zone_id: PIN,
          type: 'A',
          name: 'www.example.test',
          content: '1.2.3.4',
        });
      }
      if (call.method === 'GET' && path.includes('/dns_records')) {
        return ok([
          {
            id: RECORD_ID,
            zone_id: PIN,
            type: 'A',
            name: 'www.example.test',
            content: '1.2.3.4',
          },
        ]);
      }
      if (call.method === 'PATCH' || call.method === 'POST') {
        return ok({
          id: RECORD_ID,
          zone_id: PIN,
          type: 'A',
          name: 'www.example.test',
          content: '9.9.9.9',
        });
      }
      if (call.method === 'DELETE') {
        return ok({ id: RECORD_ID });
      }
      return ok([]);
    });

    await listRecords(pinned);
    await getRecord(pinned, { recordId: RECORD_ID });
    await upsertRecord(pinned, {
      recordId: RECORD_ID,
      name: 'www.example.test',
      type: 'A',
      content: '9.9.9.9',
    });
    await deleteRecord(pinned, { recordId: RECORD_ID, type: 'A' });

    assert.ok(calls.length > 0);
    for (const call of calls) {
      const path = pathnameOf(call.url);
      assert.match(path, new RegExp(`^/client/v4/zones/${PIN}/`));
      assert.doesNotMatch(path, new RegExp(OTHER_ZONE));
    }
  });
});

describe('record-type guard uses the existing record', () => {
  it('refuses deleting an NS record by id even when the caller passes type A', async () => {
    const calls = stub((call) => {
      if (call.method === 'GET') {
        return ok({
          id: NS_ID,
          zone_id: PIN,
          type: 'NS',
          name: 'example.test',
          content: 'ns1.example.test',
        });
      }
      throw new Error(`unexpected ${call.method}`);
    });

    await assert.rejects(
      () => deleteRecord(pinned, { recordId: NS_ID, type: 'A' }),
      /Refusing to mutate NS/,
    );
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
    assert.ok(calls.some((c) => c.method === 'GET'));
  });

  it('refuses deleting an MX record by id without force, and allows it with force', async () => {
    const mx = {
      id: MX_ID,
      zone_id: PIN,
      type: 'MX',
      name: 'example.test',
      content: 'mail.example.test',
    };

    const refused = stub((call) => {
      if (call.method === 'GET') return ok(mx);
      throw new Error(`unexpected ${call.method}`);
    });
    await assert.rejects(() => deleteRecord(pinned, { recordId: MX_ID, type: 'A' }), /force=true/);
    assert.equal(refused.filter((c) => c.method === 'DELETE').length, 0);

    const allowed = stub((call) => {
      if (call.method === 'GET') return ok(mx);
      if (call.method === 'DELETE') return ok({ id: MX_ID });
      throw new Error(`unexpected ${call.method}`);
    });
    const result = await deleteRecord(pinned, { recordId: MX_ID, type: 'A', force: true });
    assert.equal(result.recordId, MX_ID);
    assert.equal(allowed.filter((c) => c.method === 'DELETE').length, 1);
  });

  it('refuses upserting the record_id of an existing MX without force, or an NS record always', async () => {
    const mxCalls = stub((call) => {
      if (call.method === 'GET') {
        return ok({
          id: MX_ID,
          zone_id: PIN,
          type: 'MX',
          name: 'example.test',
          content: 'mail.example.test',
        });
      }
      throw new Error(`unexpected ${call.method}`);
    });
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          recordId: MX_ID,
          name: 'www.example.test',
          type: 'A',
          content: '1.2.3.4',
        }),
      /force=true/,
    );
    assert.equal(mxCalls.filter((c) => c.method === 'PATCH').length, 0);

    const nsCalls = stub((call) => {
      if (call.method === 'GET') {
        return ok({
          id: NS_ID,
          zone_id: PIN,
          type: 'NS',
          name: 'example.test',
          content: 'ns1.example.test',
        });
      }
      throw new Error(`unexpected ${call.method}`);
    });
    await assert.rejects(
      () =>
        upsertRecord(pinned, {
          recordId: NS_ID,
          name: 'www.example.test',
          type: 'A',
          content: '1.2.3.4',
          force: true,
        }),
      /Refusing to mutate NS/,
    );
    assert.equal(nsCalls.filter((c) => c.method === 'PATCH').length, 0);
  });

  it('refuses upsert when the pre-fetch of the existing record fails', async () => {
    const calls = stub((call) => {
      if (call.method === 'GET') {
        return json({ success: false, errors: [{ message: 'upstream unavailable' }] }, 503);
      }
      throw new Error(`unexpected ${call.method}`);
    });

    await assert.rejects(() =>
      upsertRecord(pinned, {
        recordId: RECORD_ID,
        name: 'www.example.test',
        type: 'A',
        content: '1.2.3.4',
      }),
    );
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0);
    assert.ok(calls.some((c) => c.method === 'GET'));
  });

  it('refuses delete when the pre-fetch fails for any reason', async () => {
    const calls = stub((call) => {
      if (call.method === 'GET') {
        return json({ success: false, errors: [{ message: 'upstream unavailable' }] }, 503);
      }
      throw new Error(`unexpected ${call.method}`);
    });

    await assert.rejects(() => deleteRecord(pinned, { recordId: RECORD_ID, type: 'A' }));
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0);
    assert.ok(calls.some((c) => c.method === 'GET'));
  });
});

describe('Cloudflare client path defence', () => {
  it('refuses a path with a . or .. segment and does not fetch', async () => {
    const calls = stub(() => {
      throw new Error('fetch should not be called');
    });
    await assert.rejects(() => cfGetDnsRecord(pinned, PIN, '..'), /refusing a Cloudflare path/);
    await assert.rejects(
      () => cfGetDnsRecord(pinned, '.', RECORD_ID),
      /refusing a Cloudflare path/,
    );
    assert.equal(calls.length, 0);
  });
});
