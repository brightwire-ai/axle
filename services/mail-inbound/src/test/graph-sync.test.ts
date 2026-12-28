import assert from 'node:assert/strict';
import test from 'node:test';
import { GraphInboxQueue, GraphInboxRejected } from '../graph-queue.js';
import {
  type GraphSyncOptions,
  maintainGraphSubscription,
  sweepGraphInbox,
} from '../graph-sync.js';

const mailbox = '10000000-0000-4000-8000-000000000001';
const scope = {
  slug: 'demo',
  tenantId: '10000000-0000-4000-8000-000000000002',
  mailboxId: mailbox,
};
const subId = '10000000-0000-4000-8000-000000000003';
const now = Date.parse('2026-01-01T00:00:00Z');
const base =
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  'https://graph.microsoft.com/v1.0/users/' + mailbox + '/mailFolders/inbox/messages/delta';
const next =
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  base.replace('/mailFolders/inbox/', "/mailFolders('FolderAQMkAD=')/") + '?$skiptoken=page2';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const cursor = base + '?$deltatoken=checkpoint';
function options(q: GraphInboxQueue, impl: typeof fetch): GraphSyncOptions {
  return {
    queue: q,
    scope,
    clientState: 'fixture'.repeat(8),
    notificationUrl: 'https://mail.example.invalid/graph/demo',
    token: async () => 'fixture',
    now: () => now,
    fetch: impl,
  };
}
const json = (data: unknown) => new Response(JSON.stringify(data));

test('bounded delta pages checkpoint with queued items, survive 410 and skip old correspondence', async () => {
  const q = new GraphInboxQueue(':memory:', () => now);
  try {
    const calls: string[] = [];
    const fetchPage: typeof fetch = async (url, init) => {
      assert.equal(new Headers(init?.headers).get('prefer'), 'IdType="ImmutableId"');
      assert.equal(init?.redirect, 'error');
      calls.push(String(url));
      if (url === next)
        return json({ value: [{ id: 'deleted', '@removed': {} }], '@odata.deltaLink': cursor });
      if (url === cursor) return new Response(null, { status: 410 });
      return json({
        value: [
          { id: 'old', receivedDateTime: '2025-12-02T10:10:10Z' },
          { id: 'new', receivedDateTime: '2026-01-05T10:10:10Z' },
        ],
        '@odata.nextLink': next,
      });
    };
    const opts = options(q, fetchPage);
    await sweepGraphInbox(opts, 1);
    assert.equal(q.state(scope).cursor, next);
    await sweepGraphInbox(opts, 1);
    assert.equal(q.state(scope).cursor, cursor);
    const received: string[] = [];
    const work = async (event: { messageId: string }) => {
      received.push(event.messageId);
    };
    assert.equal(await q.processNext(work), true);
    await sweepGraphInbox(opts, 3);
    assert.equal(await q.processNext(work), false);
    assert.deepEqual(received, ['new']);
    assert.equal(calls.length, 5);
  } finally {
    q.close();
  }
});

test('invalid delta response preserves previous checkpoint and work; terminal rejection leaves a receipt', async () => {
  const q = new GraphInboxQueue(':memory:', () => now);
  try {
    for (const link of ['https://elsewhere.invalid/inbox', base.replace(mailbox, subId)]) {
      await assert.rejects(
        sweepGraphInbox(
          options(q, async () =>
            json({
              value: [{ id: 'new', receivedDateTime: '2026-01-01T00:00:00Z' }],
              '@odata.deltaLink': link,
            }),
          ),
        ),
        /unexpected Graph delta/,
      );
    }
    assert.equal(q.state(scope).cursor, null);
    assert.equal(await q.processNext(async () => assert.fail()), false);
    q.enqueueBatch([{ ...scope, messageId: 'excluded' }]);
    assert.equal(
      await q.processNext(async () => {
        throw new GraphInboxRejected('policy-rejected');
      }),
      true,
    );
    q.enqueueBatch([{ ...scope, messageId: 'excluded' }]);
    assert.equal(await q.processNext(async () => assert.fail()), false);
  } finally {
    q.close();
  }
});

test('create, renew and recover an expired inbox subscription', async () => {
  let clock = now;
  const queue = new GraphInboxQueue(':memory:', () => clock);
  try {
    const calls: string[] = [];
    let gone = false;
    const opts = options(queue, async (_url, init) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calls.push(init!.method!);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const body = JSON.parse(String(init!.body));
      if (init?.method === 'POST') {
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        assert.equal(body.lifecycleNotificationUrl, opts.notificationUrl + '/lifecycle');
        assert.equal(body.clientState, opts.clientState);
        assert.equal(new Headers(init.headers).get('prefer'), 'IdType="ImmutableId"');
      } else if (gone) return new Response(null, { status: 404 });
      return json({
        id: subId,
        notificationUrl: opts.notificationUrl,
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        resource: 'users/' + mailbox + "/mailFolders('inbox')/messages",
        changeType: 'created',
        expirationDateTime: body.expirationDateTime,
      });
    });
    opts.now = () => clock;
    await maintainGraphSubscription(opts);
    await maintainGraphSubscription(opts);
    clock += 13 * 3600_000;
    await maintainGraphSubscription(opts);
    clock += 13 * 3600_000;
    gone = true;
    await maintainGraphSubscription(opts);
    assert.deepEqual(calls, ['POST', 'PATCH', 'PATCH', 'POST']);
    assert.equal(queue.state(scope).subscriptionId, subId);
  } finally {
    queue.close();
  }
});

test('a worker claims only a matching spoke, directory, and mailbox', async () => {
  const queue = new GraphInboxQueue(':memory:');
  try {
    queue.enqueueBatch([{ ...scope, messageId: 'test' }]);
    for (const other of [
      { ...scope, slug: 'other' },
      { ...scope, tenantId: subId },
      { ...scope, mailboxId: subId },
    ]) {
      assert.equal(
        await queue.processNext(async () => assert.fail('cross-spoke work'), 120000, other),
        false,
      );
    }
    assert.equal(
      await queue.processNext(
        async (event) => {
          assert.equal(event.slug, scope.slug);
        },
        120000,
        scope,
      ),
      true,
    );
  } finally {
    queue.close();
  }
});
