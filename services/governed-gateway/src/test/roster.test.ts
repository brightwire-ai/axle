import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpecialistRoster } from '../roster.js';

test('roster keeps active persona ids and caches a failed read for the ttl', async () => {
  let now = 1_000;
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) return { ok: false, status: 503, json: async () => ({}) } as Response;
    if (calls.length === 2) throw new Error('down');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        specialists: [
          { id: 'marketing', status: 'active' },
          { id: 'sales', status: 'pending' },
          { id: 'Bad Id', status: 'active' },
          { id: 'accounting', status: 'retired' },
        ],
      }),
    } as Response;
  };
  const roster = new SpecialistRoster(
    'http://control-api:8080/',
    'hub-token',
    30_000,
    fetchImpl,
    () => now,
  );
  assert.deepEqual(await roster.ids('acme'), []);
  assert.deepEqual(
    await roster.ids('acme'),
    [],
    'a failure before any good read stays empty and is not fetched again inside the ttl',
  );
  assert.equal(calls.length, 1);
  now += 30_000;
  assert.deepEqual(await roster.ids('acme'), [], 'a throw before any good read stays empty');
  assert.equal(calls.length, 2);
  now += 30_000;
  assert.deepEqual(await roster.ids('acme'), ['marketing']);
  assert.equal(calls.at(-1), 'http://control-api:8080/api/tenants/acme/specialists?status=active');
  now += 1_000;
  assert.deepEqual(
    await roster.ids('acme'),
    ['marketing'],
    'inside the ttl the cache does not refetch',
  );
  assert.equal(calls.length, 3);
  now += 30_000;
  assert.deepEqual(await roster.ids('../other'), []);
  assert.equal(calls.length, 3, 'a bad tenant slug is not fetched');
});

test('a roster that never connects is aborted and not retried inside the ttl', async () => {
  let now = 5_000;
  let calls = 0;
  const fetchImpl: typeof fetch = (_url, init) => {
    calls += 1;
    const signal = init?.signal;
    if (!signal) return Promise.reject(new Error('roster fetch must carry an AbortSignal'));
    // AbortSignal.timeout does not ref the event loop. A referenced timer stands in for
    // the gateway's open server socket so the abort is what ends the call.
    return new Promise((_resolve, reject) => {
      const hung = setTimeout(() => reject(new Error('fetch was not aborted')), 2_000);
      const onAbort = () => {
        clearTimeout(hung);
        reject(Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  const roster = new SpecialistRoster(
    'http://control-api.platform.svc:8080/',
    'hub-token',
    30_000,
    fetchImpl,
    () => now,
    40,
  );
  const started = Date.now();
  assert.deepEqual(await roster.ids('hub'), []);
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed < 2_000,
    `the fetch is aborted short of undici's 10s connect timeout (elapsed ${elapsed}ms)`,
  );
  assert.equal(calls, 1);
  now += 1_000;
  assert.deepEqual(await roster.ids('hub'), []);
  assert.equal(calls, 1, 'the refused connect is cached for the ttl');
});

test('concurrent roster reads share one fetch', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    await gate;
    return {
      ok: true,
      status: 200,
      json: async () => ({ specialists: [{ id: 'marketing', status: 'active' }] }),
    } as Response;
  };
  const roster = new SpecialistRoster(
    'http://control-api:8080/',
    'hub-token',
    30_000,
    fetchImpl,
    () => 1,
  );
  const first = roster.ids('hub');
  const second = roster.ids('hub');
  release();
  assert.deepEqual(await first, ['marketing']);
  assert.deepEqual(await second, ['marketing']);
  assert.equal(calls, 1);
});

test('a failure after a good read keeps that list and does not refetch inside the ttl', async () => {
  let now = 1_000;
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ specialists: [{ id: 'marketing', status: 'active' }] }),
      } as Response;
    }
    return { ok: false, status: 503, json: async () => ({}) } as Response;
  };
  const roster = new SpecialistRoster(
    'http://control-api:8080/',
    'hub-token',
    30_000,
    fetchImpl,
    () => now,
  );
  assert.deepEqual(await roster.ids('hub'), ['marketing']);
  now += 30_000;
  assert.deepEqual(await roster.ids('hub'), ['marketing']);
  assert.equal(calls, 2);
  now += 1_000;
  assert.deepEqual(await roster.ids('hub'), ['marketing']);
  assert.equal(calls, 2);
});
