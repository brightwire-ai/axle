// Loop guard for hub-admin-assistant <-> hub agent mentions in Hub Mattermost.
//
// The Hub Admin Assistant acts for the hub admin, so its @mention of a hub agent
// wakes that agent the same way a human mention does. What stops the two from
// waking each other forever is this guard, not an ignore list. The count comes
// from the Mattermost thread itself, so it survives a restart and a human reply
// that mentions nobody still resets it:
//
//   machine post   author is an assistant, a reply account (ignoreUsernames),
//                  a configured agent author, the control-api bot, a bot user,
//                  or the post carries from_bot / from_webhook / from_axle.
//   exchange       a machine post that @mentions a machine handle other than
//                  its own author (assistant, reply account, agent author, or a
//                  router rule mention).
//
// Walking back from the newest post, exchanges are counted until the first post
// by a human. The post being decided counts as one more. Over `maxExchanges`,
// or the same author repeating an exchange text already in that run, trips the
// guard. A tripped guard never drops silently: the router posts one note in the
// thread (once per run) and the assistant write path de-links the mention and
// says so in the same post.

import { mattermostCall } from './chat.js';
import { messageMentionsUsername } from './hub-mattermost.js';

export const DEFAULT_ASSISTANT_USERNAMES = Object.freeze(['hub-admin-assistant']);
export const DEFAULT_LOOP_GUARD_MAX = 6;
export const LOOP_GUARD_PROP = 'axle_loop_guard';
const USER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_THREAD_POSTS = 1000;

function configError(message) {
  const err = new Error(message);
  err.code = 'config';
  return err;
}

function usernameList(name, raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean)
    .map((u) => {
      if (!USER_RE.test(u)) throw configError(`${name}: bad username ${JSON.stringify(u)}`);
      return u;
    });
}

/**
 * MENTION_ROUTER_ASSISTANT_USERNAMES (unset: hub-admin-assistant; set to "" for none),
 * MENTION_ROUTER_AGENT_AUTHORS (default none), MENTION_ROUTER_LOOP_GUARD_MAX (1 to 50, default 6).
 */
export function parseLoopGuardConfig(env = process.env) {
  const assistantUsernames =
    env.MENTION_ROUTER_ASSISTANT_USERNAMES == null
      ? [...DEFAULT_ASSISTANT_USERNAMES]
      : usernameList('MENTION_ROUTER_ASSISTANT_USERNAMES', env.MENTION_ROUTER_ASSISTANT_USERNAMES);
  const agentAuthors = usernameList(
    'MENTION_ROUTER_AGENT_AUTHORS',
    env.MENTION_ROUTER_AGENT_AUTHORS,
  );
  const raw = env.MENTION_ROUTER_LOOP_GUARD_MAX;
  let maxExchanges = DEFAULT_LOOP_GUARD_MAX;
  if (raw != null && String(raw).trim() !== '') {
    maxExchanges = Number.parseInt(String(raw), 10);
    if (!Number.isInteger(maxExchanges) || maxExchanges < 1 || maxExchanges > 50) {
      throw configError('MENTION_ROUTER_LOOP_GUARD_MAX must be an integer from 1 to 50');
    }
  }
  return { assistantUsernames, agentAuthors, loopGuard: { maxExchanges } };
}

function boolProp(props, key) {
  const v = props?.[key];
  return v === true || v === 'true';
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** `@handle` becomes `handle` for each listed handle, with the same word boundary as a mention. */
export function delinkMentions(text, handles) {
  let out = String(text || '');
  for (const handle of handles || []) {
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|[^a-z0-9._-])@(${escaped})(?![a-z0-9._-])`, 'gi'), '$1$2');
  }
  return out;
}

/** One line, no @, so the note itself wakes nobody. */
export function loopGuardNote({ reason, exchanges, max, targets = [], author = '' }) {
  const who = targets.length ? targets.join(', ') : 'the mentioned agent';
  const why =
    reason === 'repeat'
      ? `${author || 'this account'} already sent the same message in this thread since the last human post`
      : `this thread has had ${exchanges} agent/assistant mentions in a row with no human post (limit ${max})`;
  return `Loop guard: ${who} was not woken because ${why}. Any human post in this thread resets the guard.`;
}

export class MentionLoopGuard {
  /**
   * config: the mention router config (assistantUsernames, agentAuthors, ignoreUsernames,
   * rules, loopGuard.maxExchanges).
   */
  constructor({ config = {}, fetchImpl = fetch } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  get max() {
    return this.config.loopGuard?.maxExchanges || DEFAULT_LOOP_GUARD_MAX;
  }

  get assistants() {
    return new Set(this.config.assistantUsernames || []);
  }

  get agentAuthors() {
    return new Set(this.config.agentAuthors || []);
  }

  /** Usernames whose posts are machine posts. */
  machineAccounts() {
    return new Set([
      ...(this.config.assistantUsernames || []),
      ...(this.config.agentAuthors || []),
      ...(this.config.ignoreUsernames || []),
    ]);
  }

  /** Handles that wake a machine: every machine account plus every router rule mention. */
  machineHandles() {
    const out = this.machineAccounts();
    for (const rule of this.config.rules || []) if (rule?.mention) out.add(rule.mention);
    return out;
  }

  /** Machine handles in `text`, other than `author`. */
  handlesIn(text, author = '') {
    const self = String(author || '').toLowerCase();
    return [...this.machineHandles()]
      .filter((handle) => handle !== self && messageMentionsUsername(text, handle))
      .sort();
  }

  /** Handles in `text` that wake a hub agent: machine handles that are not assistants and not `author`. */
  agentHandlesIn(text, author = '') {
    const assistants = this.assistants;
    return this.handlesIn(text, author).filter((handle) => !assistants.has(handle));
  }

  isMachine(post, selfUserId = '') {
    if (!post) return false;
    if (selfUserId && post.userId === selfUserId) return true;
    if (post.isBot) return true;
    if (
      boolProp(post.props, 'from_bot') ||
      boolProp(post.props, 'from_webhook') ||
      boolProp(post.props, 'from_axle')
    )
      return true;
    return this.machineAccounts().has(post.username);
  }

  /**
   * Pure decision over a thread (oldest first). `postId` is the post being decided
   * when it is already in the thread; posts after it are ignored.
   */
  verdict({ posts = [], postId = '', author = '', text = '', selfUserId = '' }) {
    let end = posts.length;
    const at = postId ? posts.findIndex((post) => post.id === postId) : -1;
    if (at >= 0) end = at;
    const me = String(author || '').toLowerCase();
    const mine = normalizeText(text);
    let prior = 0;
    let repeat = false;
    let noted = false;
    for (let i = end - 1; i >= 0; i -= 1) {
      const post = posts[i];
      if (!this.isMachine(post, selfUserId)) break;
      if (boolProp(post.props, LOOP_GUARD_PROP)) noted = true;
      if (!this.handlesIn(post.message, post.username).length) continue;
      prior += 1;
      if (post.username === me && mine && normalizeText(post.message) === mine) repeat = true;
    }
    const exchanges = prior + 1;
    const max = this.max;
    let reason = null;
    if (exchanges > max) reason = 'cap';
    else if (repeat) reason = 'repeat';
    return { tripped: Boolean(reason), reason, exchanges, max, noted };
  }

  /**
   * Thread posts oldest first with { id, userId, username, isBot, props, message, createAt }.
   * Returns null when the thread or its authors cannot be read.
   */
  async readThread({ url, token, rootId }) {
    if (!url || !token || !rootId) return null;
    const call = (method, path, body) =>
      mattermostCall({ url, token, method, path, body, fetchImpl: this.fetchImpl });
    const thread = await call('GET', `/posts/${encodeURIComponent(rootId)}/thread`);
    if (!thread.ok) return null;
    const order = Array.isArray(thread.body?.order) ? thread.body.order.map(String) : [];
    const byId =
      thread.body?.posts && typeof thread.body.posts === 'object' ? thread.body.posts : {};
    const raw = [...new Set(order)]
      .map((id) => byId[id])
      .filter((post) => post?.id && !(Number(post.delete_at) > 0));
    raw.sort(
      (a, b) =>
        Number(a.create_at || 0) - Number(b.create_at || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
    const posts = raw.slice(-MAX_THREAD_POSTS);
    const ids = [...new Set(posts.map((post) => String(post.user_id || '')).filter(Boolean))];
    const users = new Map();
    if (ids.length) {
      const looked = await call('POST', '/users/ids', ids);
      if (!looked.ok || !Array.isArray(looked.body)) return null;
      for (const user of looked.body) if (user?.id) users.set(String(user.id), user);
    }
    return posts.map((post) => {
      const user = users.get(String(post.user_id || '')) || {};
      return {
        id: String(post.id),
        userId: String(post.user_id || ''),
        username: String(user.username || '').toLowerCase(),
        isBot: user.is_bot === true,
        props: post.props && typeof post.props === 'object' ? post.props : {},
        message: typeof post.message === 'string' ? post.message : '',
        createAt: Number(post.create_at || 0),
      };
    });
  }

  /** verdict() over the live thread, or { unavailable: true } when it cannot be read. */
  async check({ url, token, rootId, postId = '', author, text, selfUserId = '' }) {
    let posts = null;
    try {
      posts = await this.readThread({ url, token, rootId });
    } catch {
      posts = null;
    }
    if (!posts)
      return {
        unavailable: true,
        tripped: false,
        reason: null,
        exchanges: null,
        max: this.max,
        noted: false,
      };
    return { unavailable: false, ...this.verdict({ posts, postId, author, text, selfUserId }) };
  }

  /**
   * An assistant reply about to be posted in `rootId`. A hub agent the gateway
   * answers natively (not through the router) is guarded here. Tripped: the agent
   * handles are de-linked and the note is appended to the same post.
   * Returns { message, loopGuard } where loopGuard is null when no agent is mentioned.
   */
  async guardOutbound({ url, token, rootId, author, text }) {
    const targets = this.agentHandlesIn(text, author);
    if (!targets.length || !rootId) return { message: text, loopGuard: null };
    const v = await this.check({ url, token, rootId, author, text });
    if (v.unavailable)
      return { message: text, loopGuard: { state: 'unavailable', targets, max: v.max } };
    if (!v.tripped)
      return {
        message: text,
        loopGuard: { state: 'ok', targets, exchanges: v.exchanges, max: v.max },
      };
    const note = loopGuardNote({
      reason: v.reason,
      exchanges: v.exchanges,
      max: v.max,
      targets,
      author,
    });
    return {
      message: `${delinkMentions(text, targets)}\n\n_${note}_`,
      loopGuard: {
        state: 'tripped',
        reason: v.reason,
        targets,
        exchanges: v.exchanges,
        max: v.max,
      },
    };
  }
}
