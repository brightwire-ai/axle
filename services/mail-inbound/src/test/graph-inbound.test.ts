import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGraphApp, graphBinding } from '../graph-inbound.js';
import { type GraphInboxEvent, GraphInboxQueue, inboxEventId } from '../graph-queue.js';

const binding = {
  mailboxId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
  subscriptionId: '00000000-0000-4000-8000-000000000003',
  clientState: 'synthetic-fixture-state'.repeat(2),
};
const event = {
  slug: 'demo',
  tenantId: binding.tenantId,
  mailboxId: binding.mailboxId,
  messageId: 'Example+/=',
};
const notification = {
  tenantId: binding.tenantId,
  subscriptionId: binding.subscriptionId,
  clientState: binding.clientState,
  changeType: 'created',
  resource:
    'Users/' +
    binding.mailboxId +
    '@' +
    binding.tenantId +
    '/Messages/' +
    encodeURIComponent(event.messageId),
  resourceData: { '@odata.type': '#Microsoft.Graph.Message', id: event.messageId },
};

test('Graph handshake, batch validation and durable acknowledgement', async (t) => {
  const accepted: GraphInboxEvent[][] = [];
  let failing = false;
  const changes: string[] = [];
  const server = createGraphApp({
    bindingFor: (slug) => (slug === 'demo' ? binding : null),
    lifecycle: (_slug, _binding, events) => {
      changes.push(...events);
    },
    enqueueBatch: async (events) => {
      if (failing) throw new Error('storage unavailable');
      accepted.push(events);
    },
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, 'listening');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/graph/demo';
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const handshake = await fetch(url + '?validationToken=hello%20world', { method: 'POST' });
  assert.equal(handshake.status, 200);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(handshake.headers.get('content-type')!, /^text\/plain/);
  assert.equal(await handshake.text(), 'hello world');
  assert.equal(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    (await fetch(url.replace('demo', 'other') + '?validationToken=x', { method: 'POST' })).status,
    404,
  );
  const post = async (value: unknown[]) =>
    (
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      })
    ).status;
  for (const override of [
    { tenantId: binding.mailboxId },
    { subscriptionId: binding.tenantId },
    { clientState: 'wrong' },
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    { resource: 'users/' + binding.tenantId + '/messages/' + event.messageId },
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    { resource: 'users/' + binding.mailboxId + '/messages/wrong' },
    {
      resource:
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        'users/' + binding.mailboxId + '@' + binding.mailboxId + '/messages/' + event.messageId,
    },
  ])
    assert.equal(await post([notification, { ...notification, ...override }]), 403);
  assert.equal(await post([{ ...notification, changeType: 'deleted' }]), 400);
  assert.deepEqual(accepted, []);
  failing = true;
  assert.equal(await post([notification]), 503);
  failing = false;
  assert.equal(await post([notification]), 202);
  assert.deepEqual(accepted, [[event]]);
  const sendLifecycle = (clientState: string) =>
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    fetch(url + '/lifecycle', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        value: [
          {
            tenantId: binding.tenantId,
            subscriptionId: binding.subscriptionId,
            clientState,
            lifecycleEvent: 'missed',
          },
        ],
      }),
    });
  assert.equal((await sendLifecycle('invalid')).status, 403);
  assert.equal((await sendLifecycle(binding.clientState)).status, 202);
  assert.deepEqual(changes, ['missed']);
});

test('queue persists across restarts, leases concurrent work, retries and keeps replay receipts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'axle-graph-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.sqlite');
  let clock = 10;
  let queue = new GraphInboxQueue(path, () => clock);
  queue.enqueueBatch([event, event]);
  queue.close();
  queue = new GraphInboxQueue(path, () => clock);
  const other = new GraphInboxQueue(path, () => clock);
  t.after(() => {
    queue.close();
    other.close();
  });
  const crash = queue.processNext(async () => {
    throw new Error('worker interrupted');
  });
  await assert.rejects(crash, /interrupted/);
  clock += 15_001;
  let count = 0;
  assert.equal(
    await queue.processNext(async (item, id) => {
      assert.equal(await other.processNext(async () => assert.fail('duplicate live lease')), false);
      assert.deepEqual(item, event);
      assert.equal(id, inboxEventId(event));
      count++;
    }),
    true,
  );
  queue.enqueueBatch([event]);
  assert.equal(
    await queue.processNext(async () => assert.fail('duplicate completed delivery')),
    false,
  );
  assert.equal(count, 1);
  assert.notEqual(inboxEventId(event), inboxEventId({ ...event, slug: 'other' }));
});

test('expired lease recovery uses the same downstream id; stale failure cannot requeue a committed handoff', async () => {
  let clock = 0;
  const queue = new GraphInboxQueue(':memory:', () => clock);
  try {
    queue.enqueueBatch([event]);
    await assert.rejects(
      queue.processNext(async (_event, first) => {
        clock += 200_000;
        await queue.processNext(async (_item, recovered) => assert.equal(first, recovered));
        throw new Error('stale worker timeout');
      }),
      /stale worker/,
    );
    assert.equal(await queue.processNext(async () => assert.fail()), false);
  } finally {
    queue.close();
  }
});

test('graph bindings accept a Microsoft GUID that is not an RFC 4122 UUID', () => {
  const guid = '11111111-1111-1111-1111-111111111111';
  assert.equal(
    graphBinding.safeParse({
      tenantId: guid,
      mailboxId: guid,
      subscriptionId: guid,
      clientState: 'synthetic-fixture-state'.repeat(2),
    }).success,
    true,
  );
});
