// Blocker resume status line (spoke self-unblocking plan 4.5, unit 3).
// The Control API puts a fixed line on a ticket resume (params.blockerStatus). This posts that
// line into the origin thread before the turn. The line is not model output. A missing thread,
// a missing credential, or a refused post leaves posted false and does not fail the turn.
// cron, none, webchat, and email get no post. Teams posts only when this sidecar already has
// the gateway send path (the same send hub-notice uses). Mattermost uses the Hub Agent bot,
// replying under callback.threadId.

const MAX_ERROR = 300;

function scrub(token, value) {
  const s = String(value ?? '');
  return token ? s.split(token).join('[REDACTED]') : s;
}

/**
 * Post the fixed status line. Resolves { posted, reason? }. Never throws.
 * mattermost: GET the root post, then POST a thread reply as the Hub Agent bot.
 * A re-dispatch that already left props.axle_directive on that thread does not post twice.
 */
export async function postBlockerStatus({
  hubAgent = {},
  fetchImpl = fetch,
  gateway = null,
  directiveId = '',
  status = {},
} = {}) {
  try {
    const channel = typeof status.channel === 'string' ? status.channel : '';
    const line = typeof status.line === 'string' ? status.line.trim() : '';
    const threadId = typeof status.threadId === 'string' ? status.threadId.trim() : '';
    if (!line) return { posted: false, reason: 'no line' };
    if (
      channel === 'cron' ||
      channel === 'none' ||
      channel === 'webchat' ||
      channel === 'email' ||
      channel === ''
    ) {
      return { posted: false, reason: 'no post for this channel' };
    }
    if (!threadId) return { posted: false, reason: 'missing thread' };
    if (channel === 'teams') return postTeams({ gateway, directiveId, threadId, line });
    if (channel === 'mattermost')
      return postMattermost({ hubAgent, fetchImpl, directiveId, threadId, line });
    return { posted: false, reason: 'no post for this channel' };
  } catch (err) {
    return { posted: false, reason: String(err?.message || 'post failed').slice(0, MAX_ERROR) };
  }
}

async function postTeams({ gateway, directiveId, threadId, line }) {
  const rpc = gateway?.rpc;
  if (!rpc?.enabled || typeof rpc.channelSend !== 'function')
    return { posted: false, reason: 'no teams send path' };
  try {
    await rpc.channelSend(
      {
        to: threadId,
        message: line,
        channel: 'msteams',
        idempotencyKey: `blocker-status-${directiveId}`,
      },
      { timeoutMs: 15_000 },
    );
    return { posted: true };
  } catch (err) {
    return {
      posted: false,
      reason: String(err?.message || 'teams send failed').slice(0, MAX_ERROR),
    };
  }
}

async function postMattermost({ hubAgent, fetchImpl, directiveId, threadId, line }) {
  const token = String(hubAgent.token || '');
  if (!token || !/^https?:\/\//.test(hubAgent.url || ''))
    return { posted: false, reason: 'no hub agent credential' };
  const mm = async (method, path, body) => {
    let res;
    try {
      res = await fetchImpl(`${hubAgent.url}/api/v4${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new Error(scrub(token, err.message));
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = parsed?.message || text.slice(0, 200) || `HTTP ${res.status}`;
      const error = new Error(scrub(token, detail));
      error.status = res.status;
      throw error;
    }
    return parsed;
  };
  let root;
  try {
    root = await mm('GET', `/posts/${encodeURIComponent(threadId)}`);
  } catch (err) {
    return {
      posted: false,
      reason: err.status === 404 ? 'missing thread' : String(err.message).slice(0, MAX_ERROR),
    };
  }
  if (!root?.id || !root.channel_id) return { posted: false, reason: 'missing thread' };
  try {
    const thread = await mm('GET', `/posts/${encodeURIComponent(root.id)}/thread`);
    const posts = thread && typeof thread.posts === 'object' ? Object.values(thread.posts) : [];
    const mine = posts.find(
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      (post) => post && post.props && post.props.axle_directive === directiveId,
    );
    if (mine?.id) return { posted: true, messageId: mine.id, reused: true };
    const created = await mm('POST', '/posts', {
      channel_id: root.channel_id,
      message: line,
      root_id: root.id,
      props: { axle_directive: directiveId },
    });
    if (!created?.id) return { posted: false, reason: 'mattermost did not return the post' };
    return { posted: true, messageId: created.id };
  } catch (err) {
    return { posted: false, reason: String(err.message || 'post failed').slice(0, MAX_ERROR) };
  }
}
