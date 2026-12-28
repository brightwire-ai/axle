import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentHeartbeat, MemoryHeartbeatStore } from '../src/agent-heartbeat.js';
import { mentionDeliveryPayload } from '../src/mention-router.js';

const CONFIG = {
  enabled: true,
  intervalSeconds: 180,
  failureThreshold: 2,
  reminderSeconds: 1800,
  staleAfterSeconds: 480,
  agent: 'main',
  channel: 'hub-ops',
  mentions: ['casey', 'hub-admin-assistant'],
  rule: 'hub-admin-assistant',
  tenants: { canary: { enabled: false } },
};

function harness({ body, status = 200, throwError = null, tenants, config = CONFIG } = {}) {
  const posts = [];
  const queued = [];
  const audits = [];
  const urls = [];
  let now = 1_000_000_000_000;
  const heartbeat = new AgentHeartbeat({
    tenants: {
      async list() {
        return (
          tenants || [
            { slug: 'hub', namespace: 'hub', status: 'active' },
            { slug: 'acme', namespace: '', status: 'active' },
            { slug: 'canary', namespace: 'spoke-canary', status: 'active' },
            { slug: 'old', namespace: 'spoke-old', status: 'decommissioned' },
          ]
        );
      },
    },
    store: new MemoryHeartbeatStore(),
    notifier: {
      enabled: true,
      async post(message) {
        posts.push({ message, root: true });
        return { ok: true, postId: `post${posts.length}` };
      },
      async postToRoot(rootId, message) {
        posts.push({ message, rootId });
        return { ok: true, postId: `reply${posts.length}` };
      },
    },
    queue: {
      async enqueue(input) {
        queued.push(input);
        return { inserted: true, status: 'pending', postId: input.postId };
      },
    },
    audit: {
      async append(event) {
        audits.push(event);
      },
    },
    config,
    fetch: async (url) => {
      urls.push(url);
      if (throwError) throw throwError;
      const payload = typeof body === 'function' ? body(url) : body;
      return {
        status,
        ok: status >= 200 && status < 300,
        async text() {
          return JSON.stringify(payload);
        },
      };
    },
    now: () => now,
  });
  return {
    heartbeat,
    posts,
    queued,
    audits,
    urls,
    advance: (ms) => {
      now += ms;
    },
  };
}

function actions(result) {
  return Object.fromEntries(result.results.map((row) => [row.slug, row.action]));
}

test('two failures alert once, a later failure reminds only after 30 minutes, and recovery posts once without another wake', async () => {
  const { heartbeat, posts, queued, audits, urls, advance } = harness({
    body: {
      ok: false,
      code: 'STATE_DATABASE_READ_ADMISSION_INVALIDATED',
      error: 'read admission is closed',
    },
  });
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'failure', acme: 'failure' });
  assert.equal(posts.length, 0);
  assert.equal(queued.length, 0);
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'alerted', acme: 'alerted' });
  assert.equal(posts.length, 2);
  assert.ok(
    posts.every(
      (post) =>
        post.root === true &&
        post.message.includes('@casey') &&
        post.message.includes('@hub-admin-assistant'),
    ),
  );
  const hubAlert = posts.find((post) => post.message.includes('tenant: hub'));
  assert.match(hubAlert.message, /STATE_DATABASE_READ_ADMISSION_INVALIDATED/);
  assert.equal(queued.length, 2);
  const down = mentionDeliveryPayload(
    queued.find((row) => row.caps.slug === 'hub'),
    { name: 'hub-admin-assistant' },
    'del-1',
  );
  assert.equal(down.schema, 'axle.work.v1');
  assert.equal(down.kind, 'event');
  assert.equal(down.event, 'agent.unavailable');
  assert.equal(down.slug, 'hub');
  assert.equal(down.agent, 'main');
  assert.equal(down.code, 'STATE_DATABASE_READ_ADMISSION_INVALIDATED');
  assert.equal(down.text, undefined);
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'open', acme: 'open' });
  assert.equal(posts.length, 2, 'one root alert per incident');
  assert.equal(queued.length, 2, 'one work event per incident');
  advance(1800_000);
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'reminded', acme: 'reminded' });
  assert.equal(posts.length, 4);
  const reminders = posts.filter((post) => post.message.includes('still failing'));
  assert.equal(reminders.length, 2);
  assert.ok(reminders.every((post) => /^post\d+$/.test(post.rootId)));
  assert.equal(queued.length, 2, 'a reminder does not queue work');
  assert.equal(
    queued.every((row) => row.caps.event === 'agent.unavailable'),
    true,
  );

  heartbeat.fetch = async (url) => {
    urls.push(url);
    return {
      status: 200,
      ok: true,
      async text() {
        return JSON.stringify({ ok: true, code: 'ok', sessions: 0 });
      },
    };
  };
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'recovered', acme: 'recovered' });
  assert.equal(posts.length, 6);
  assert.ok(posts.filter((post) => post.message.includes('recovered')).length >= 2);
  assert.equal(queued.length, 2, 'recovery queues no work by default');
  assert.equal(
    queued.some((row) => row.caps.event === 'agent.recovered'),
    false,
  );
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'ok', acme: 'ok' });
  assert.equal(posts.length, 6);
  assert.equal(queued.length, 2);
  assert.equal(audits.filter((event) => event.event === 'agent.heartbeat.alerted').length, 2);
  assert.equal(audits.filter((event) => event.event === 'agent.heartbeat.recovered').length, 2);
  assert.equal(
    urls.some((url) => url.includes('canary')),
    false,
  );
  assert.equal(
    urls.some((url) => url.includes('spoke-old')),
    false,
  );
  assert.ok(urls.includes('http://gateway.hub.svc.cluster.local:9090/agent-liveness?agent=main'));
  assert.ok(
    urls.includes('http://gateway.spoke-acme.svc.cluster.local:9090/agent-liveness?agent=main'),
  );
});

test('a second incident after recovery alerts again', async () => {
  let down = true;
  const { heartbeat, posts, queued } = harness({
    body: () =>
      down ? { ok: false, code: 'UNAVAILABLE', error: 'agent UNAVAILABLE' } : { ok: true },
  });
  await heartbeat.tick();
  await heartbeat.tick();
  assert.equal(posts.length, 2);
  down = false;
  await heartbeat.tick();
  assert.equal(posts.length, 4);
  down = true;
  await heartbeat.tick();
  assert.equal(posts.length, 4);
  await heartbeat.tick();
  assert.equal(posts.length, 6);
  const hubDowns = queued.filter(
    (row) => row.caps.slug === 'hub' && row.caps.event === 'agent.unavailable',
  );
  assert.equal(hubDowns.length, 2);
  assert.notEqual(hubDowns[0].caps.incidentId, hubDowns[1].caps.incidentId);
});

test('the dead-man switch alarms when the probe stops reporting, then recovers', async () => {
  const { heartbeat, posts, queued, advance } = harness({ body: { ok: true } });
  assert.equal(actions(await heartbeat.watch()).hub, 'grace');
  assert.equal(posts.length, 0);
  advance(480_000);
  assert.equal(actions(await heartbeat.watch()).hub, 'alerted');
  const hubStale = posts.find((post) => post.message.includes('tenant: hub'));
  assert.match(hubStale.message, /probe-stale/);
  const hubEvent = queued.find((row) => row.caps.slug === 'hub');
  assert.equal(hubEvent.caps.event, 'agent.unavailable');
  assert.equal(hubEvent.caps.code, 'probe-stale');
  assert.equal(actions(await heartbeat.watch()).hub, 'open');
  assert.equal(posts.length, 2, 'hub and acme, one alert each');
  advance(1800_000);
  assert.equal(actions(await heartbeat.watch()).hub, 'reminded');
  assert.equal(
    (await heartbeat.tick()).results.find((row) => row.slug === 'hub').action,
    'recovered',
  );
  assert.match(posts.at(-1).message, /recovered/);
  assert.equal(
    queued.some((row) => row.caps.event === 'agent.recovered'),
    false,
  );
});

test('wakeOnRecovery queues one agent.recovered event and a reminder still does not', async () => {
  const { heartbeat, posts, queued, advance } = harness({
    body: { ok: false, code: 'UNAVAILABLE', error: 'agent UNAVAILABLE' },
    config: { ...CONFIG, wakeOnRecovery: true },
  });
  await heartbeat.tick();
  await heartbeat.tick();
  assert.equal(queued.filter((row) => row.caps.event === 'agent.unavailable').length, 2);
  advance(1800_000);
  await heartbeat.tick();
  assert.equal(posts.filter((post) => post.message.includes('still failing')).length, 2);
  assert.equal(queued.filter((row) => row.caps.event === 'agent.unavailable').length, 2);
  assert.equal(
    queued.some((row) => row.caps.event === 'agent.recovered'),
    false,
  );
  heartbeat.fetch = async () => ({
    status: 200,
    ok: true,
    async text() {
      return '{"ok":true}';
    },
  });
  assert.equal(
    (await heartbeat.tick()).results.find((row) => row.slug === 'hub').action,
    'recovered',
  );
  const recovered = mentionDeliveryPayload(
    queued.find((row) => row.caps.slug === 'hub' && row.caps.event === 'agent.recovered'),
    { name: 'hub-admin-assistant' },
    'del-recovered',
  );
  assert.equal(recovered.event, 'agent.recovered');
  assert.equal(recovered.schema, 'axle.work.v1');
  assert.equal(queued.filter((row) => row.caps.event === 'agent.recovered').length, 2);
});

test('an empty mention list tags nobody', async () => {
  const { heartbeat, posts } = harness({
    body: { ok: false, code: 'UNAVAILABLE', error: 'agent UNAVAILABLE' },
    config: { ...CONFIG, mentions: [] },
  });
  await heartbeat.tick();
  await heartbeat.tick();
  assert.equal(posts.length, 2);
  assert.ok(posts.every((post) => !post.message.includes('@')));
});

test('an old sidecar without the endpoint is not a failure and keeps the dead-man quiet', async () => {
  const { heartbeat, posts, advance } = harness({ status: 404, body: { error: 'not found' } });
  assert.deepEqual(actions(await heartbeat.tick()), { hub: 'skipped', acme: 'skipped' });
  advance(400_000);
  assert.equal(actions(await heartbeat.watch()).hub, 'fresh');
  assert.equal(posts.length, 0);
});

test('a refused connection counts as a probe failure', async () => {
  const { heartbeat, posts } = harness({
    throwError: Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' }),
  });
  await heartbeat.tick();
  await heartbeat.tick();
  assert.match(posts.find((post) => post.message.includes('tenant: hub')).message, /unreachable/);
});

test('a per-tenant agent override is the probe target', async () => {
  const urls = [];
  const heartbeat = new AgentHeartbeat({
    tenants: {
      async list() {
        return [{ slug: 'hub', namespace: 'hub', status: 'active' }];
      },
    },
    store: new MemoryHeartbeatStore(),
    notifier: { enabled: false },
    config: { ...CONFIG, tenants: { hub: { agent: 'coding-agent' } } },
    fetch: async (url) => {
      urls.push(url);
      return {
        status: 200,
        ok: true,
        async text() {
          return '{"ok":true}';
        },
      };
    },
    now: () => 5_000,
  });
  assert.equal((await heartbeat.tick()).results[0].action, 'ok');
  assert.equal(
    urls[0],
    'http://gateway.hub.svc.cluster.local:9090/agent-liveness?agent=coding-agent',
  );
});
