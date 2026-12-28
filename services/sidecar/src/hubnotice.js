// hub-notice (hub-admin MCP conversations PRD v0.3 H7 / D4, plan HA08): Teams spokes have no Hub Agent user, so
// after a hub admin's run-turn the Control API asks this sidecar to post one short plain-text note as the spoke's own
// bot in the tenant channel named by fleet values gateway.channels.msteams.hubNotices.target. The post goes through
// the gateway `send` RPC ({ to, message, channel, idempotencyKey }; `message.action` refuses action send for msteams) on a loopback backend session with
// operator.write; the gateway resolves the channel's bot account and the Teams conversation. No agent turn runs, no
// session is touched, and the idempotency key is the directive id, so a re-dispatch does not post twice.

export const HUB_NOTICE_CHANNELS = Object.freeze(['msteams', 'mattermost']);
const TARGET_RE = /^(conversation:|channel:|user:)?[A-Za-z0-9:@._;=-]+$/;
const MAX_TARGET = 200;
const MAX_MESSAGE = 2000;
const MAX_ERROR = 500;

/** The first message id a channel send payload names (Teams: messageId, or results[]/messageIds[] for batches). */
export function sentMessageId(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const candidates = [
    p.messageId,
    p.result?.messageId,
    p.details?.messageId,
    p.sendResult?.messageId,
    Array.isArray(p.results) ? p.results[0]?.messageId : undefined,
    Array.isArray(p.messageIds) ? p.messageIds[0] : undefined,
    Array.isArray(p.receipt?.platformMessageIds) ? p.receipt.platformMessageIds[0] : undefined,
  ];
  const id = candidates.find((x) => (typeof x === 'string' && x.trim()) || Number.isFinite(x));
  return id == null ? null : String(id).slice(0, 200);
}

function parseParams(p) {
  const channel = typeof p.channel === 'string' ? p.channel.trim() : '';
  if (!HUB_NOTICE_CHANNELS.includes(channel))
    throw new Error(`params.channel must be one of ${HUB_NOTICE_CHANNELS.join(', ')}`);
  const target = typeof p.target === 'string' ? p.target.trim() : '';
  if (!target || target.length > MAX_TARGET || !TARGET_RE.test(target))
    throw new Error('params.target must be a channel target like conversation:<id>');
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > MAX_MESSAGE || message.includes('\0'))
    throw new Error(`params.message is required (1-${MAX_MESSAGE} chars, no NUL)`);
  return { channel, target, message: message.trim() };
}

/**
 * createHubNotice({ gateway, state }) -> async (directive) => result.
 * `{ posted: true, channel, target, messageId, idempotencyKey }` on success; `{ __status: 'rejected', error }` for bad
 * params, a paused tenant or no gateway RPC (nothing sent); `{ __status: 'failed', posted: false, error }` when the
 * gateway refuses or the send fails.
 */
export function createHubNotice({ gateway, state = {}, timeoutMs = 30_000 } = {}) {
  return async (d) => {
    if (state.paused)
      return { __status: 'rejected', posted: false, error: 'tenant is paused; resume first' };
    let p;
    try {
      p = parseParams(d.params && typeof d.params === 'object' ? d.params : {});
    } catch (err) {
      return { __status: 'rejected', posted: false, error: err.message };
    }
    const rpc = gateway?.rpc;
    if (!rpc?.enabled || typeof rpc.channelSend !== 'function') {
      return {
        __status: 'rejected',
        posted: false,
        channel: p.channel,
        target: p.target,
        error:
          'gateway rpc is not configured (AXLE_GATEWAY_TOKEN): hub-notice posts through the gateway send RPC',
      };
    }
    const idempotencyKey = `hub-notice-${d.id}`;
    const base = {
      channel: p.channel,
      target: p.target,
      idempotencyKey,
      transport: 'gateway-rpc',
      method: 'send',
    };
    let payload;
    try {
      payload = await rpc.channelSend(
        { to: p.target, message: p.message, channel: p.channel, idempotencyKey },
        { timeoutMs },
      );
    } catch (err) {
      return {
        __status: 'failed',
        posted: false,
        ...base,
        error: `gateway send ${err.code ? `${err.code}: ` : ''}${String(err.message || 'failed').slice(0, MAX_ERROR)}`,
      };
    }
    if (
      payload &&
      typeof payload === 'object' &&
      (payload.ok === false || payload.deliveryStatus === 'failed')
    ) {
      const detail =
        typeof payload.error === 'string'
          ? payload.error
          : payload.error?.message || 'send not delivered';
      return {
        __status: 'failed',
        posted: false,
        ...base,
        error: `gateway send: ${String(detail).slice(0, MAX_ERROR)}`,
      };
    }
    return { posted: true, ...base, messageId: sentMessageId(payload) };
  };
}
