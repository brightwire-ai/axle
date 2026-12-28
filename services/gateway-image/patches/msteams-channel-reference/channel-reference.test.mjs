// Behavior test for msteams-channel-reference against a patched @openclaw/msteams tree.
//   OPENCLAW_DIST=<patched dist> node --test channel-reference.test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const dist = process.env.OPENCLAW_DIST;
const dir = path.join(dist ?? '', 'extensions/msteams/dist/.setup');
const file =
  dist &&
  fs
    .readdirSync(dir)
    .find(
      (f) =>
        /^send-.*\.cjs$/.test(f) &&
        fs
          .readFileSync(path.join(dir, f), 'utf8')
          .includes('async function findConversationReference'),
    );
const src = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';

function extract() {
  const start = src.indexOf('async function findConversationReference(');
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0)
      return new Function(`return (${src.slice(start, i + 1)});`)();
  }
  throw new Error('unbalanced');
}

const CHANNEL_REF = {
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  bot: { id: '28:bot' },
  user: { id: '29:user' },
  activityId: '1791478778919',
  threadId: '1791478778919',
  tenantId: 't1',
  conversation: { id: '19:known@thread.tacv2', conversationType: 'channel', tenantId: 't1' },
};
const DM_REF = {
  serviceUrl: 'https://smba.trafficmanager.net/amer/',
  bot: { id: '28:bot' },
  user: { id: '29:u' },
  conversation: { id: 'a:dm', conversationType: 'personal' },
};

function store(rows) {
  const map = new Map(rows.map((r) => [r.conversation.id, r]));
  return {
    get: async (id) => map.get(id) ?? null,
    list: async () => rows.map((r) => ({ conversationId: r.conversation.id, reference: r })),
  };
}

test('patched tree is present', { skip: !dist }, () =>
  assert.ok(src.includes('axle msteams-channel-reference')),
);

test('a stored reference is used as before', { skip: !dist }, async () => {
  const found = await extract()({
    type: 'conversation',
    id: '19:known@thread.tacv2',
    store: store([CHANNEL_REF]),
  });
  assert.equal(found.ref, CHANNEL_REF);
});

test('an unseen channel gets a reference built from a stored channel reference', {
  skip: !dist,
}, async () => {
  const found = await extract()({
    type: 'conversation',
    id: '19:axle@thread.tacv2',
    store: store([DM_REF, CHANNEL_REF]),
  });
  assert.equal(found.conversationId, '19:axle@thread.tacv2');
  assert.equal(found.ref.conversation.id, '19:axle@thread.tacv2');
  assert.equal(found.ref.conversation.conversationType, 'channel');
  assert.equal(found.ref.serviceUrl, CHANNEL_REF.serviceUrl);
  assert.equal(found.ref.tenantId, 't1');
  assert.equal(found.ref.activityId, undefined, 'no reply-to activity from the donor reference');
  assert.equal(found.ref.threadId, undefined);
});

test('no channel reference stored, or a non-channel id: still null', { skip: !dist }, async () => {
  assert.equal(
    await extract()({ type: 'conversation', id: '19:axle@thread.tacv2', store: store([DM_REF]) }),
    null,
  );
  assert.equal(
    await extract()({ type: 'conversation', id: 'a:unknown-dm', store: store([CHANNEL_REF]) }),
    null,
  );
});
