// Behavior test for the teams-payload hunk against a patched @openclaw/msteams tree.
//   OPENCLAW_DIST=<patched dist> node --test teams-payload.test.mjs
// Extracts the patched Teams sendPayload and runs it with stubbed senders: a newRoot send must
// reach the Teams send with newRoot=true on the bare channel id and stamp empty parent fields;
// a normal send keeps the thread target and no newRoot.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const dist = process.env.OPENCLAW_DIST;
const dir = path.join(dist ?? '', 'extensions/msteams/dist/.setup');
const file = dist && fs.readdirSync(dir).find((f) => /^channel\.runtime-.*\.cjs$/.test(f));
const src = file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';

function extractSendPayload() {
  const start = src.indexOf('sendPayload: async (');
  assert.ok(start >= 0, 'sendPayload not found');
  const arrow = src.indexOf('=> {', start);
  let depth = 0;
  for (let i = arrow + 3; i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) return src.slice(start + 'sendPayload: '.length, i + 1);
  }
  throw new Error('unbalanced');
}

const CHANNEL = 'conversation:19:abc@thread.tacv2';
function run(args) {
  const calls = [];
  const stubs = {
    resolveMSTeamsThreadTarget: (to, threadId) => (threadId ? `${to};messageid=${threadId}` : to),
    resolveMSTeamsSend: () => async (to, _text, opts) => {
      const kind = opts?.mediaUrl ? 'media' : 'text';
      calls.push({ kind, to, opts });
      return { messageId: kind === 'media' ? 'm2' : 'm1', conversationId: '19:abc@thread.tacv2' };
    },
    resolveMSTeamsEffectiveTextChunkLimit: () => 28000,
    sendWithDeliveryResults: async (fn) => fn(() => {}),
    toMSTeamsOutboundResult: (r) => r,
    require_channel: {
      resolveMSTeamsEffectiveTextChunkLimit: () => 28000,
    },
    require_send: {
      sendAdaptiveCardMSTeams: async (p) =>
        (
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          calls.push({ kind: 'card', to: p.to, opts: p }), { messageId: 'c1', conversationId: 'x' }
        ),
    },
    openclaw_plugin_sdk_string_coerce_runtime: {
      asOptionalRecord: (v) => (v && typeof v === 'object' ? v : undefined),
    },
    openclaw_plugin_sdk_string_normalization_runtime: {
      normalizeStringEntries: (a) => a.filter(Boolean),
    },
    openclaw_plugin_sdk_reply_payload: {
      resolvePayloadMediaUrls: (p) => (p.mediaUrl ? [p.mediaUrl] : []),
      sendPayloadMediaSequence: async ({ text, mediaUrls, send }) =>
        send({ text, mediaUrl: mediaUrls[0] }),
      resolveTextChunksWithFallback: (text, chunks) => (chunks.length ? chunks : [text]),
    },
    openclaw_plugin_sdk_account_id: { normalizeAccountId: (v) => v ?? 'default' },
    require_resolve_allowlist: {
      resolveDefaultMSTeamsAccountId: () => 'default',
      resolveMSTeamsAccountConfig: () => ({ textChunkLimit: 28000 }),
    },
    openclaw_plugin_sdk_text_chunking: { chunkTextForOutbound: (t) => [t] },
    openclaw_plugin_sdk_channel_send_result: { attachChannelToResult: (_c, r) => r },
  };
  const fn = new Function(...Object.keys(stubs), `return (${extractSendPayload()});`)(
    ...Object.values(stubs),
  );
  return fn({ cfg: {}, to: CHANNEL, text: 'hello', payload: {}, deps: {}, ...args }).then(
    (result) => ({ result, calls }),
  );
}

test('patched tree is present', { skip: !dist }, () =>
  assert.ok(src.includes('axle channel-new-root: teams-payload')),
);

test('newRoot text send: bare channel, newRoot passed, empty parent fields', {
  skip: !dist,
}, async () => {
  const { result, calls } = await run({ newRoot: true, threadId: '1791478778919' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, CHANNEL);
  assert.equal(calls[0].opts.newRoot, true);
  assert.equal(result.root_id, '');
  assert.equal(result.replyToId, '');
});

test('newRoot media and card sends carry newRoot', { skip: !dist }, async () => {
  const media = await run({ newRoot: true, payload: { mediaUrl: 'https://x/y.png' } });
  assert.equal(media.calls[0].kind, 'media');
  assert.equal(media.calls[0].opts.newRoot, true);
  const card = await run({
    newRoot: true,
    payload: { channelData: { msteams: { presentationCard: { type: 'AdaptiveCard' } } } },
  });
  assert.equal(card.calls[0].kind, 'card');
  assert.equal(card.calls[0].opts.newRoot, true);
});

test('normal send keeps the thread and no newRoot', { skip: !dist }, async () => {
  const { result, calls } = await run({ threadId: '1791478778919' });
  assert.equal(calls[0].to, `${CHANNEL};messageid=1791478778919`);
  assert.equal(calls[0].opts.newRoot, undefined);
  assert.equal(result.root_id, undefined);
});
