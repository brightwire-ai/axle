import assert from 'node:assert/strict';
import test from 'node:test';
import {
  exchangeClient,
  renderReply,
  replyRecipients,
  replyToInbound,
  reviewDigest,
} from '../src/outlook-reply.mjs';

const inbound = {
  tenant: 'pilot',
  tenantId: 'directory-id',
  mailboxId: 'mailbox-id',
  inboundId: 'inbound-id',
  conversationId: 'thread-id',
  messageId: 'provider+id',
  actor: 'member-id',
  from: 'member@example.org',
  to: ['agent@example.org', 'colleague@example.org'],
  cc: ['COLLEAGUE@example.org', 'guest@example.net'],
};
const binding = {
  tenant: 'pilot',
  tenantId: 'directory-id',
  mailbox: 'agent@example.org',
  mailboxId: 'mailbox-id',
  domains: ['example.org'],
  maxRecipients: 25,
};
const approvedText = 'Done.\n\n- One\n- Two';
inbound.review = {
  decision: 'approved',
  reviewer: 'reviewer',
  digest: reviewDigest(inbound, binding, approvedText),
};
function harness() {
  const calls = [];
  let phase,
    prepared,
    markers,
    sendError = null,
    badRecipients = false,
    verified = true;
  const ledger = {
    async claim() {
      if (phase)
        return {
          status:
            phase === 'sending'
              ? 'pending-reconciliation'
              : phase === 'accepted'
                ? 'already-accepted'
                : 'in-progress',
        };
      phase = 'preparing';
      return { status: 'claimed', owner: 'owner' };
    },
    async release() {
      phase = undefined;
    },
    async arm() {
      phase = 'sending';
      return verified;
    },
    async abort() {
      phase = undefined;
    },
    async accept() {
      phase = 'accepted';
    },
  };
  const draft = { id: 'draft/id', conversationId: 'thread-id', isDraft: true };
  async function graph(method, path, payload) {
    calls.push([method, path, payload]);
    if (method === 'DELETE') return {};
    if (path.endsWith('/createReplyAll')) {
      markers = payload.message.internetMessageHeaders;
      return draft;
    }
    if (path.endsWith('?$select=body'))
      return { body: { contentType: 'text', content: 'Sender wrote: <script>raw</script>' } };
    if (method === 'PATCH') {
      prepared = payload;
      return {};
    }
    if (method === 'GET')
      return {
        ...draft,
        ...prepared,
        internetMessageHeaders: markers,
        ...(badRecipients
          ? { bccRecipients: [{ emailAddress: { address: 'other@example.net' } }] }
          : {}),
      };
    if (!path.endsWith('/send')) throw Error('Unexpected graph request');
    if (sendError) throw sendError;
  }
  return {
    run: (overrides = {}) =>
      replyToInbound({
        ledger,
        graph,
        inbound,
        binding,
        actor: inbound.actor,
        text: 'Done.\n\n- One\n- Two',
        ...overrides,
      }),
    calls,
    loseResponse() {
      sendError = new Error('Acknowledgment lost');
    },
    rejectSend() {
      sendError = Object.assign(new Error('Exchange request failed (400)'), {
        exchangeStatus: 400,
        exchangeDefinite: true,
      });
    },
    allowSend() {
      sendError = null;
    },
    corruptDraft() {
      badRecipients = true;
    },
    loseClaim() {
      verified = false;
    },
  };
}

test('reply-all uses original, quoted history, safe formatting, internal envelope and no Bcc', async () => {
  const h = harness();
  assert.deepEqual(await h.run(), { status: 'accepted' });
  assert.deepEqual(await h.run(), { status: 'already-accepted' });
  assert.deepEqual(
    h.calls.map((c) => c[0]),
    ['POST', 'GET', 'PATCH', 'GET', 'POST'],
  );
  assert.match(h.calls[0][1], /provider%2Bid\/createReplyAll$/);
  assert.match(h.calls.at(-1)[1], /draft%2Fid\/send$/);
  const p = h.calls[2][2];
  assert.deepEqual(
    p.toRecipients.map((x) => x.emailAddress.address),
    ['member@example.org', 'colleague@example.org'],
  );
  assert.deepEqual(p.ccRecipients, []);
  assert.deepEqual(p.bccRecipients, []);
  assert.match(p.body.content, /<ul><li>One<\/li>/);
  assert.match(p.body.content, /&lt;script&gt;/);
  assert.match(p.body.content, /External recipients omitted: guest@example.net/);
});
test('ambiguous send cannot trigger a second send', async () => {
  const h = harness();
  h.loseResponse();
  await assert.rejects(h.run(), /Acknowledgment/);
  assert.deepEqual(await h.run(), { status: 'pending-reconciliation' });
  assert.equal(h.calls.filter((c) => c[1].endsWith('/send')).length, 1);
  assert.equal(
    h.calls.some((c) => c[0] === 'DELETE'),
    false,
  );
});
test('a rejected send deletes the draft and allows another attempt', async () => {
  const h = harness();
  h.rejectSend();
  await assert.rejects(h.run(), /Exchange request failed \(400\)/);
  assert.equal(
    h.calls.some((c) => c[0] === 'DELETE' && c[1].endsWith('draft%2Fid')),
    true,
  );
  h.allowSend();
  assert.deepEqual(await h.run(), { status: 'accepted' });
});
test('concurrent replay has a single sender', async () => {
  const h = harness();
  const results = await Promise.all([h.run(), h.run()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['accepted', 'in-progress']);
});
test('changed provider recipients or lost claim prevent sending', async () => {
  const h = harness();
  h.corruptDraft();
  await assert.rejects(h.run(), /verification/);
  assert.equal(
    h.calls.some((c) => c[0] === 'DELETE'),
    true,
  );
  assert.equal(
    h.calls.some((c) => c[1].endsWith('/send')),
    false,
  );
  const h2 = harness();
  h2.loseClaim();
  assert.deepEqual(await h2.run(), { status: 'claim-lost' });
  assert.equal(
    h2.calls.some((c) => c[1].endsWith('/send')),
    false,
  );
});
test('wrong actor, tenant, mailbox and over-cap recipients fail before Graph', async () => {
  for (const opts of [
    { actor: 'other' },
    { binding: { ...binding, tenant: 'other' } },
    { binding: { ...binding, mailboxId: 'other' } },
    { binding: { ...binding, maxRecipients: 1 } },
    { inbound: { ...inbound, from: 'guest@example.net' } },
    { inbound: { ...inbound, to: ['colleague@example.org\nBcc: other@example.net'] } },
  ]) {
    const h = harness();
    await assert.rejects(h.run(opts));
    assert.equal(h.calls.length, 0);
  }
});
test('to/cc deduplication ignores hidden or quoted data and rejects subdomain lookalikes', () => {
  assert.deepEqual(
    replyRecipients(
      {
        ...inbound,
        to: [],
        cc: ['first@example.org', 'second@evil.example.org'],
        bcc: ['hidden@example.org'],
        replyTo: ['guest@example.net'],
      },
      binding,
    ),
    { to: ['member@example.org'], cc: ['first@example.org'], omitted: ['second@evil.example.org'] },
  );
});
test('plain response contains disclosure and raw human text; HTML treats all input as text', () => {
  const r = renderReply('<img src=x>\nhello', [], '');
  assert.match(r.text, /<img src=x>\nhello/);
  assert.match(r.html, /&lt;img src=x&gt;<br>/);
});
test('Exchange client targets only Graph and refuses redirects and non-202 send results', async () => {
  let request,
    status = 200;
  const graph = exchangeClient({
    getToken: async () => 'mock',
    fetchImpl: async (url, opts) => {
      request = { url, opts };
      return new Response('', { status });
    },
  });
  await assert.rejects(graph('POST', '/users/mock/messages/foo/send', undefined, 202), /200/);
  assert.equal(request.url, 'https://graph.microsoft.com/v1.0/users/mock/messages/foo/send');
  assert.equal(request.opts.redirect, 'error');
  assert.match(request.opts.headers.Prefer, /ImmutableId/);
  status = 400;
  await assert.rejects(graph('POST', '/users/mock/messages/foo/send', undefined, 202), (error) => {
    assert.equal(error.exchangeStatus, 400);
    assert.equal(error.exchangeDefinite, true);
    return true;
  });
});

test('missing review or changed answer, audience or omitted addresses prevents a send', async () => {
  const h = harness();
  for (const opts of [
    { inbound: { ...inbound, review: undefined } },
    { text: 'Changed answer' },
    { inbound: { ...inbound, cc: [...inbound.cc, 'new@example.org'] } },
    { inbound: { ...inbound, cc: [...inbound.cc, 'new@example.net'] } },
  ]) {
    await assert.rejects(h.run(opts), /matching trusted review/);
  }
  assert.equal(h.calls.length, 0);
});

test('governed handler confines the call to this main email turn and protected record', async () => {
  const { createMailReply } = await import('../src/governed-outlook-reply.mjs');
  const context = {
    channel: 'email',
    persona: 'main',
    actor: inbound.actor,
    tenant: inbound.tenant,
    inboundId: inbound.inboundId,
    conversationId: inbound.conversationId,
  };
  const args = { inboundId: context.inboundId, text: approvedText };
  let loaded = 0;
  const handle = createMailReply({
    resolveBinding: async (tenant) => ({ ...binding, tenant, enabled: true }),
    readInbound: async (tenant, mailbox, id) => {
      assert.deepEqual(
        [tenant, mailbox, id],
        [binding.tenant, binding.mailboxId, inbound.inboundId],
      );
      loaded++;
      return inbound;
    },
    graphForBinding: () => {
      throw new Error('Reached provider');
    },
  });
  await assert.rejects(handle({ ...context, persona: 'specialist' }, args), /main email turn/);
  await assert.rejects(handle(context, { ...args, cc: ['new@example.org'] }), /arguments/);
  await assert.rejects(handle(context, { ...args, inboundId: 'different' }), /arguments/);
  assert.equal(loaded, 0);
  await assert.rejects(handle({ ...context, conversationId: 'different' }, args), /verified turn/);
  await assert.rejects(handle(context, args), /Reached provider/);
  assert.equal(loaded, 2);
});

test('pending send requires positive Sent Items proof and never resends', async () => {
  const { reconcileOutlookReply } = await import('../src/outlook-reply.mjs');
  let count = 0;
  const ledger = {
    pending: async () => 'draft-id',
    confirm: async () => {
      count++;
      return true;
    },
  };
  const recipients = replyRecipients(inbound, binding);
  const toRows = (addresses) => addresses.map((address) => ({ emailAddress: { address } }));
  const msg = {
    id: 'draft-id',
    conversationId: inbound.conversationId,
    isDraft: false,
    parentFolderId: 'other',
    sentDateTime: '2026-01-01T10:00:00Z',
    toRecipients: toRows(recipients.to),
    ccRecipients: toRows(recipients.cc),
    bccRecipients: [],
  };
  const graph = async (method, path) => {
    assert.equal(method, 'GET');
    return path.includes('/mailFolders/') ? { id: 'sent' } : msg;
  };
  const check = () => reconcileOutlookReply({ ledger, graph, inbound, binding });
  assert.deepEqual(await check(), { status: 'pending-reconciliation' });
  assert.equal(count, 0);
  msg.parentFolderId = 'sent';
  assert.deepEqual(await check(), { status: 'accepted' });
  assert.equal(count, 1);
});
