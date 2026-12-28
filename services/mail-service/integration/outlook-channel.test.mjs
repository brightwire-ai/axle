// Run after building ../mail-inbound. Provider I/O, agent decisions and
// workload identity are fixtures; the queue, SQL records, tool and handlers are real.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { emailTurnBindings, registerEmailTurn } from '../../control-api/src/email-turn.js';
import { Router } from '../../control-api/src/http.js';
import { GraphInboxQueue } from '../../mail-inbound/dist/graph-queue.js';
import { handoffOutlookEvent } from '../../mail-inbound/dist/outlook-handoff.js';
import { createMailReply } from '../src/governed-outlook-reply.mjs';
import { postgresOutlookRecords } from '../src/outlook-inbound-store.mjs';
import { postgresReplyLedger } from '../src/outlook-reply-ledger.mjs';

test('two synthetic deliveries share a turn session and each produces one reviewed internal reply', async (t) => {
  const db = new PGlite();
  const queue = new GraphInboxQueue(':memory:');
  t.after(async () => {
    queue.close();
    await db.close();
  });
  for (const migration of ['001-outlook-reply.sql', '002-outlook-inbound.sql']) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await db.exec(await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }
  const conn = {
    async query(sql, args) {
      const result = await db.query(sql, args);
      return { rows: result.rows, rowCount: result.affectedRows };
    },
    release() {},
  };
  const pool = { ...conn, connect: async () => conn };
  const ports = postgresOutlookRecords(pool);
  const scope = {
    slug: 'pilot',
    tenantId: '11111111-1111-4111-8111-111111111111',
    mailboxId: '22222222-2222-4222-8222-222222222222',
  };
  const mailbox = 'agent@example.test',
    domains = ['example.test'],
    actor = '33333333-3333-4333-8333-333333333333';
  const binding = {
    ...scope,
    tenant: scope.slug,
    enabled: true,
    mailbox,
    domains,
    orgDomains: domains,
    maxRecipients: 10,
  };
  const addr = (address) => ({ emailAddress: { address } });
  const author = 'member@example.test',
    peer = 'peer@example.test';
  const session = new Set(),
    turns = [];
  const router = new Router(),
    issuer = 'https://identity.example.test/hub',
    client = 'worker';
  registerEmailTurn(router, {
    tenants: { mustExist: async () => ({ status: 'active' }) },
    bindings: emailTurnBindings(
      JSON.stringify({ pilot: { client, issuer, mailboxId: scope.mailboxId } }),
    ),
    consumerBound: true,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    enqueue: async (_slug, id, turn) => {
      turns.push(turn);
      session.add(turn.sessionKey);
      return { created: true, status: 'queued' };
    },
  });
  const route = router.match('POST', '/api/tenants/pilot/email-turn');
  const readCalls = [];
  for (const [id, text] of [
    ['original', 'Please check this.'],
    ['followup', 'Please clarify.'],
  ]) {
    queue.enqueueBatch([
      { ...scope, messageId: id },
      { ...scope, messageId: id },
    ]);
    assert.equal(
      await queue.processNext((event, key) =>
        handoffOutlookEvent(event, key, {
          ...ports.receiver,
          bindingFor: async () => binding,
          graphToken: async () => 'fixture',
          memberFor: async () => ({
            id: actor,
            mail: author,
            userType: 'Member',
            accountEnabled: true,
          }),
          fetch: async () => {
            readCalls.push(id);
            return Response.json({
              id,
              conversationId: 'same-exchange-thread',
              subject: 'Question',
              isDraft: false,
              from: addr(author),
              sender: addr(author),
              toRecipients: [addr(mailbox)],
              ccRecipients: [addr(peer), addr('outside@external.test')],
              body: { contentType: 'text', content: text },
              internetMessageHeaders: [
                { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' },
                { name: 'Authentication-Results', value: 'compauth=pass reason=115' },
              ],
            });
          },
          turn: async (_slug, body) => {
            const receipt = await route.route.handlers[0]({
              principal: { kind: 'service-account', binding: 'hub', client, issuer },
              params: route.params,
              body,
            });
            assert.equal(receipt.status, 202);
          },
        }),
      ),
      true,
    );
  }
  assert.deepEqual(readCalls, ['original', 'followup']);
  assert.equal(session.size, 1);
  assert.equal(turns.length, 2);
  const ledger = postgresReplyLedger(pool),
    sent = [];
  for (const turn of turns) {
    const context = {
      tenant: 'pilot',
      channel: 'email',
      actor: turn.actor.objectId,
      inboundId: turn.inboundId,
      conversationId: 'same-exchange-thread',
      persona: 'main',
    };
    let markers, patched, original;
    const draft = { id: 'draft', conversationId: context.conversationId, isDraft: true };
    const graph = async (method, path, body) => {
      if (path.endsWith('/createReplyAll')) {
        original = path;
        markers = body.message.internetMessageHeaders;
        return draft;
      }
      if (path.endsWith('?$select=body'))
        return { body: { contentType: 'text', content: 'Original message history' } };
      if (method === 'PATCH') {
        patched = body;
        return {};
      }
      if (method === 'GET') return { ...draft, ...patched, internetMessageHeaders: markers };
      assert.equal(method, 'POST');
      assert.ok(path.endsWith('/send'));
      sent.push({ original, patched });
    };
    const reply = createMailReply({
      resolveBinding: async () => binding,
      readInbound: ports.governed.readInbound,
      graphForBinding: () => graph,
      ledger,
    });
    const args = { inboundId: turn.inboundId, text: 'Reviewed result.\n\n- Confirmed item' };
    await assert.rejects(reply(context, args), /review/);
    await ports.reviewer.approve(
      { ...context, persona: 'reviewer' },
      binding,
      turn.inboundId,
      args.text,
    );
    assert.equal((await reply(context, args)).status, 'accepted');
    assert.equal((await reply(context, args)).status, 'already-accepted');
  }
  assert.equal(sent.length, 2);
  assert.match(sent[0].original, /messages\/original\/createReplyAll$/);
  assert.match(sent[1].original, /messages\/followup\/createReplyAll$/);
  for (const { patched } of sent) {
    assert.deepEqual(patched.toRecipients, [addr(author)]);
    assert.deepEqual(patched.ccRecipients, [addr(peer)]);
    assert.deepEqual(patched.bccRecipients, []);
    assert.match(patched.body.content, /<li>Confirmed item<\/li>/);
    assert.match(patched.body.content, /External recipients omitted/);
  }
});
