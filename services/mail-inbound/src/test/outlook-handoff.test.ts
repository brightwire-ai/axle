import assert from 'node:assert/strict';
import test from 'node:test';
import { GraphInboxQueue } from '../graph-queue.js';
import { type HandoffDeps, handoffOutlookEvent, type StoredInbound } from '../outlook-handoff.js';

test('replays a stored authorized turn after a dropped acknowledgment without rereading mail', async () => {
  let now = 0;
  const queue = new GraphInboxQueue(':memory:', () => now);
  const event = {
    slug: 'example',
    mailboxId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    tenantId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    messageId: 'immutable=1',
  };
  const binding = { ...event, mailbox: 'agent@example.test', orgDomains: ['example.test'] };
  const sender = 'person@example.test';
  const person = (address: string) => ({ emailAddress: { address } });
  const content = {
    contentType: 'text',
    content: 'Please review.\n-----Original Message-----\nQuoted text',
  };
  const message = {
    id: event.messageId,
    conversationId: 'thread',
    subject: 'Fwd: request',
    isDraft: false,
    from: person(sender),
    sender: person(sender),
    toRecipients: [person(binding.mailbox)],
    ccRecipients: [person('peer@example.test')],
    internetMessageHeaders: [
      { name: 'Authentication-Results', value: 'compauth=pass reason=115' },
      { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
    ],
    body: content,
  };
  const rows = new Map<string, StoredInbound>();
  const turns = new Map<string, string>();
  let reads = 0;
  let loseAck = true;
  const deps: HandoffDeps = {
    bindingFor: async () => binding,
    memberFor: async () => ({
      id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
      userType: 'Member',
      mail: sender,
      accountEnabled: true,
    }),
    graphToken: async () => 'fixture',
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).hostname, 'graph.microsoft.com');
      assert.equal(init?.redirect, 'error');
      reads++;
      return Response.json(message);
    },
    read: async (_binding, id) => rows.get(id) ?? null,
    accept: async (_binding, row) => {
      rows.set(row.inboundId, row);
      return row;
    },
    turn: async (slug, payload) => {
      assert.equal(slug, event.slug);
      assert.equal(payload.actor.kind, 'email-forwarder');
      const bytes = JSON.stringify(payload);
      if (turns.has(payload.inboundId)) assert.equal(bytes, turns.get(payload.inboundId));
      turns.set(payload.inboundId, bytes);
      if (loseAck) {
        loseAck = false;
        throw new Error('lost acknowledgment');
      }
    },
  };
  try {
    queue.enqueueBatch([event, event]);
    const work = () => queue.processNext((e, id) => handoffOutlookEvent(e, id, deps));
    await assert.rejects(work(), /lost acknowledgment/);
    now = 200000;
    assert.equal(await work(), true);
    assert.equal(await work(), false);
    assert.equal(reads, 1);
    assert.equal(rows.size, 1);
    assert.equal(turns.size, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const row = [...rows.values()][0]!;
    assert.deepEqual(row.cc, ['peer@example.test']);
    assert.match(row.message, /"instruction":"Please review\."/);
    await assert.rejects(
      handoffOutlookEvent({ ...event, slug: 'other' }, row.inboundId, deps),
      /binding-changed/,
    );
  } finally {
    queue.close();
  }
});
