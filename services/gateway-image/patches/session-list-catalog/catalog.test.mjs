import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  catalogModelFingerprint,
  changedModelAgents,
  createSessionListCatalogCache,
  loadSessionListModelCatalog,
  modelProviderConfigFingerprint,
  resetSessionListCatalogForTests,
  SESSION_LIST_CATALOG_TTL_MS,
  sessionListCatalogDue,
  sessionListCatalogForTests,
  sessionListSkipsCatalogRebuild,
} from './axle-session-list-catalog.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function catalog(id) {
  return new Map([['main', { entries: [{ provider: 'openai', id }] }]]);
}

test('one catalog build per TTL under concurrent sessions.list calls', async () => {
  let builds = 0;
  const cache = createSessionListCatalogCache({
    ttlMs: SESSION_LIST_CATALOG_TTL_MS,
    load: async () => {
      builds += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return catalog('gpt');
    },
  });
  const config = { models: { providers: { openai: { models: [{ id: 'gpt' }] } } } };
  const firstWave = await Promise.all(Array.from({ length: 8 }, () => cache.load(config)));
  const secondWave = await Promise.all(Array.from({ length: 8 }, () => cache.load(config)));
  assert.equal(builds, 1);
  assert.equal(cache.builds, 1);
  for (const row of [...firstWave, ...secondWave]) assert.equal(row, firstWave[0]);
});

test('the process cache is shared by concurrent loadSessionListModelCatalog callers', async () => {
  resetSessionListCatalogForTests();
  let builds = 0;
  const config = { agents: { defaults: { model: 'openai/gpt' } } };
  const load = async () => {
    builds += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return catalog('gpt');
  };
  const rows = await Promise.all(
    Array.from({ length: 6 }, () => loadSessionListModelCatalog(load, () => config)),
  );
  assert.equal(builds, 1);
  assert.equal(sessionListCatalogDue(), false);
  assert.equal(
    rows.every((row) => row === rows[0]),
    true,
  );
  assert.equal(sessionListCatalogForTests().builds, 1);
});

test('a rebuild serves the last good catalog and does not run again for waiters', async () => {
  const queued = [];
  let clock = 1_000;
  const gate = deferred();
  let builds = 0;
  const first = catalog('gpt');
  const second = catalog('gpt-next');
  const cache = createSessionListCatalogCache({
    ttlMs: 5_000,
    now: () => clock,
    schedule: (fn) => queued.push(fn),
    load: async () => {
      builds += 1;
      if (builds === 1) return first;
      await gate.promise;
      return second;
    },
  });
  const config = { models: { providers: { openai: { models: [{ id: 'gpt' }] } } } };
  assert.equal(await cache.load(config), first);
  clock += 5_000;
  const during = await Promise.all([cache.load(config), cache.load(config), cache.load(config)]);
  assert.equal(queued.length, 1);
  for (const row of during) assert.equal(row, first);
  assert.equal(cache.pending, true);
  queued.shift()();
  const still = await cache.load(config);
  assert.equal(still, first);
  assert.equal(builds, 2);
  gate.resolve();
  await cache.flush();
  const adopted = await cache.load(config);
  assert.equal(adopted, second);
  assert.equal(builds, 2);
  assert.equal(await cache.load(config), second);
  assert.equal(builds, 2);
});

test('heartbeat sessions.list does not start a catalog rebuild', async () => {
  let builds = 0;
  const cache = createSessionListCatalogCache({
    load: async () => {
      builds += 1;
      return catalog('gpt');
    },
  });
  const probe = { agentId: 'main', limit: 1 };
  assert.equal(sessionListSkipsCatalogRebuild(probe), true);
  assert.equal(sessionListSkipsCatalogRebuild({ limit: 1, search: 'status' }), false);
  assert.equal(sessionListSkipsCatalogRebuild({ limit: 1, includeLastMessage: true }), false);
  assert.equal(sessionListSkipsCatalogRebuild({ limit: 20 }), false);
  assert.equal(sessionListSkipsCatalogRebuild({ agentId: 'main', limit: 1, search: '   ' }), true);
  if (!sessionListSkipsCatalogRebuild(probe)) await cache.load({});
  assert.equal(builds, 0);
  assert.equal(cache.current(), undefined);
});

test('provider config changes the fingerprint and an api key does not', () => {
  const base = {
    models: {
      providers: {
        openai: { apiKey: 'secret-a', baseUrl: 'https://example.com/v1', models: [{ id: 'gpt' }] },
      },
    },
    agents: {
      defaults: { model: { primary: 'openai/gpt' } },
      list: [{ id: 'main', model: 'openai/gpt' }],
    },
  };
  const rotatedKey = structuredClone(base);
  rotatedKey.models.providers.openai.apiKey = 'secret-b';
  assert.equal(modelProviderConfigFingerprint(base), modelProviderConfigFingerprint(rotatedKey));
  const added = structuredClone(base);
  added.models.providers.openai.models.push({ id: 'gpt-mini' });
  assert.notEqual(modelProviderConfigFingerprint(base), modelProviderConfigFingerprint(added));
});

test('unchanged model identity does not invalidate every session row', () => {
  const previous = new Map([
    [
      'main',
      {
        entries: [
          { provider: 'openai', id: 'gpt' },
          { provider: 'xai', id: 'grok' },
        ],
      },
    ],
    ['ops', { entries: [{ provider: 'openai', id: 'gpt' }] }],
  ]);
  const rebuilt = new Map([
    ['ops', { entries: [{ provider: 'openai', id: 'gpt' }], pluginRegistry: { refreshed: true } }],
    [
      'main',
      {
        entries: [
          { id: 'grok', provider: 'xai' },
          { provider: 'openai', id: 'gpt' },
        ],
      },
    ],
  ]);
  const changed = changedModelAgents(previous, rebuilt);
  assert.ok(changed instanceof Set);
  assert.equal(changed.size, 0);
  const fullInvalidate = !changed || changed.size > 0;
  assert.equal(fullInvalidate, false);
  rebuilt.get('main').entries.push({ provider: 'openai', id: 'gpt-mini' });
  const next = changedModelAgents(previous, rebuilt);
  assert.deepEqual([...next], ['main']);
  assert.equal(changedModelAgents(undefined, rebuilt), undefined);
  assert.equal(catalogModelFingerprint(undefined), 'none');
});
