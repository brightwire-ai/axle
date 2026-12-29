// Opt-in close of the hub thread loop (card 1911926773046577047).
//
// Off unless THREAD_LOOP_ENABLED=true. A responder reply or a card that names a
// Planka card records one card-to-thread binding. A later list, state, pull-request,
// or job change posts one follow-up in that thread, outside the one-reply-per-mention
// rule, or wakes the owning responder with a work event that carries the root id.
// Parked and human-gated cards skip per-card HUMAN_HANDOFF re-fires. One weekday
// digest per human lists the decision and the age. Comments from bots and responders
// are not activity.

import { cardOrigin } from './card-events.js';
import { mattermostCall } from './chat.js';
import { reviewListKind } from './review-list-compat.js';

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Wall-clock fields of an instant in an IANA time zone. Same fields the routine scheduler uses. */
function zonedParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: WEEKDAYS[parts.weekday],
    date: `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`,
  };
}

export const DEFAULT_MACHINE_AUTHORS = Object.freeze([
  'hub-admin-assistant',
  'grok-bot',
  'carlos-admin',
  'axle-control',
  'control-api',
  'card-watchdog',
]);

const CARD_ID_RE = /(?<![0-9])([0-9]{15,22})(?![0-9])/g;
const ROOT_RE = /^[a-z0-9]{8,32}$/;

function clampInt(name, raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

function username(raw) {
  return String(raw || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
}

/** THREAD_LOOP_* . Unset stays off, which is today's stall and mention behavior. */
export function parseThreadLoopConfig(env = process.env) {
  const enabled = env.THREAD_LOOP_ENABLED === 'true';
  const followup = env.THREAD_LOOP_FOLLOWUP || 'post';
  if (followup !== 'post' && followup !== 'wake')
    throw new Error('THREAD_LOOP_FOLLOWUP must be post or wake');
  const staleHours = clampInt('THREAD_LOOP_STALE_HOURS', env.THREAD_LOOP_STALE_HOURS, 24, 1, 720);
  const hour = clampInt('THREAD_LOOP_DIGEST_HOUR', env.THREAD_LOOP_DIGEST_HOUR, 8, 0, 23);
  const timeZone = env.THREAD_LOOP_DIGEST_TIMEZONE || 'America/Chicago';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new Error(`THREAD_LOOP_DIGEST_TIMEZONE is not an IANA zone: ${timeZone}`);
  }
  const channel = username(env.THREAD_LOOP_DIGEST_CHANNEL || 'hub-ops');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(channel))
    throw new Error('THREAD_LOOP_DIGEST_CHANNEL must be a channel name');
  const listed = String(env.THREAD_LOOP_BOT_AUTHORS || '')
    .split(',')
    .map(username)
    .filter(Boolean);
  const botAuthors = listed.length ? listed : [...DEFAULT_MACHINE_AUTHORS];
  return {
    enabled,
    followup,
    staleHours,
    digest: {
      hour,
      timeZone,
      weekdays: env.THREAD_LOOP_DIGEST_WEEKDAYS !== 'false',
      channel,
    },
    botAuthors,
    rule: env.THREAD_LOOP_RULE || 'hub-admin-assistant',
  };
}

export function isMachineAuthor(by, authors = DEFAULT_MACHINE_AUTHORS) {
  const raw = String(by || '').trim();
  if (!raw) return false;
  if (/\[bot\]$/i.test(raw)) return true;
  const name = username(raw);
  return (authors || []).some((author) => username(author) === name);
}

export function isMachineComment(comment, authors = DEFAULT_MACHINE_AUTHORS) {
  if (!comment || typeof comment !== 'object') return false;
  if (comment.bot === true || comment.fromBot === true) return true;
  return isMachineAuthor(comment.by || comment.userName || comment.author || '', authors);
}

/** Planka card ids named in a reply or a description. Snowflakes only, so a year or a PR number is not a card. */
export function cardIdsInText(text) {
  const ids = new Set();
  const source = String(text || '');
  for (const match of source.matchAll(CARD_ID_RE)) ids.add(match[1]);
  return [...ids];
}

/** Provider-qualified origin from STATE origin or an Origin line (AX4, PRD 9.3). */
export function threadOriginFromCard(card) {
  const origin = cardOrigin(card);
  if (origin?.rootId) return origin;
  const text = String(card?.description || '');
  const qualified = /\bthread:(mattermost|teams):([^\s]{4,256})/.exec(text);
  if (qualified) return { provider: qualified[1], rootId: qualified[2] };
  const labeled = /(?:^|\n)\s*Origin:.*?\bthread[:\s]+([a-z0-9]{8,32})\b/i.exec(text);
  if (labeled && ROOT_RE.test(labeled[1])) return { provider: 'mattermost', rootId: labeled[1] };
  const loose = /\bthread:([a-z0-9]{8,32})\b/.exec(text);
  return loose ? { provider: 'mattermost', rootId: loose[1] } : null;
}

/** Thread root from STATE origin or an Origin line. Empty when the card names no thread. */
export function threadRootFromCard(card) {
  return threadOriginFromCard(card)?.rootId || '';
}

export async function rememberCardsInText(
  store,
  { text, rootId, channelId = '', channelName = '', rule = '', source = 'reply' } = {},
) {
  if (!store || !ROOT_RE.test(String(rootId || ''))) return [];
  const saved = [];
  for (const cardId of cardIdsInText(text)) {
    saved.push(await store.remember({ cardId, rootId, channelId, channelName, rule, source }));
  }
  return saved;
}

export function ageLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0m';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function snapshotSignature(snapshot) {
  const snap = snapshot || {};
  return [
    snap.list || '',
    snap.status || '',
    snap.owner || '',
    snap.pull || 'none',
    snap.job || 'none',
  ].join('|');
}

function parseSnapshot(signature) {
  const raw = String(signature || '').replace(/^stale:/, '');
  const [list, status, owner, pull, job] = raw.split('|');
  return {
    list: list || '',
    status: status || '',
    owner: owner || '',
    pull: pull || 'none',
    job: job || 'none',
  };
}

function changeReason(previous, snapshot) {
  if (previous.pull !== snapshot.pull && (snapshot.pull === 'merged' || snapshot.pull === 'closed'))
    return 'pull';
  if (
    previous.job !== snapshot.job &&
    (snapshot.job === 'failed' || snapshot.job === 'timed-out' || snapshot.job === 'succeeded')
  )
    return 'job';
  if (previous.list !== snapshot.list) return 'list';
  if (previous.status !== snapshot.status || previous.owner !== snapshot.owner) return 'state';
  return 'update';
}

/**
 * One follow-up per signature. The first sight of a live card is recorded and not posted.
 * A card already stale on the first sight posts once. A parked card never posts a stale
 * follow-up; the digest owns that wait. A later list, state, pull, or job change posts once.
 */
export function followupFor(
  binding,
  snapshot,
  { now = Date.now(), staleHours = 24, activityAt = null, parked = false } = {},
) {
  const base = snapshotSignature(snapshot);
  const at = Date.parse(activityAt || '');
  const ageMs = Number.isFinite(at) ? Math.max(0, now - at) : null;
  const stale = !parked && ageMs != null && ageMs >= staleHours * 3_600_000;
  const signature = stale ? `stale:${base}` : base;
  const prev = String(binding?.lastSignature || '');
  if (!prev) {
    if (stale) return { post: true, signature, reason: 'stale', ageMs, snapshot, previous: null };
    return { post: false, signature: base, reason: 'initial', ageMs, snapshot, previous: null };
  }
  if (prev === signature) return null;
  if (prev === base && !stale) return null;
  if (prev === `stale:${base}` && stale) return null;
  if (prev === base && stale) {
    return {
      post: true,
      signature,
      reason: 'stale',
      ageMs,
      snapshot,
      previous: parseSnapshot(prev),
    };
  }
  const previous = parseSnapshot(prev);
  return {
    post: true,
    signature,
    reason: changeReason(previous, snapshot),
    ageMs,
    snapshot,
    previous,
  };
}

export function renderFollowup(card, change) {
  const id = String(card?.id || '');
  const name = String(card?.name || id);
  const who = `Card ${id} (${name})`;
  const snap = change?.snapshot || {};
  if (change?.reason === 'stale') {
    return `${who} has had no update for ${ageLabel(change.ageMs)} in ${snap.list || 'its list'}.`;
  }
  const prev = change?.previous || {};
  const parts = [];
  if (prev.list && snap.list && prev.list !== snap.list)
    parts.push(`moved from ${prev.list} to ${snap.list}`);
  else if (change?.reason === 'list' && snap.list) parts.push(`is now in ${snap.list}`);
  if (snap.pull === 'merged' && prev.pull !== 'merged') parts.push('its pull request merged');
  if (snap.pull === 'closed' && prev.pull !== 'closed') parts.push('its pull request closed');
  if (snap.job === 'failed' && prev.job !== 'failed') parts.push('its job failed');
  if (snap.job === 'timed-out' && prev.job !== 'timed-out') parts.push('its job timed out');
  if (snap.job === 'succeeded' && prev.job !== 'succeeded') parts.push('its job finished');
  if (!parts.length && snap.status && snap.status !== prev.status)
    parts.push(`state is ${snap.status}`);
  if (!parts.length) parts.push(`updated in ${snap.list || 'its list'}`);
  return `${who} ${parts.join('; ')}.`;
}

const DECISION_RE = /(?:^|\n)\s*(?:##\s+)?DECISION NEEDED\b[:\s-]*(.*)$/im;
const DECISION_LINE_RE = /decision needed:\s*(.+)/i;

/** The decision a human has to make, from a non-machine comment, else a list fallback. */
export function decisionNeeded(card, comments = [], { machineAuthors = null, detail = '' } = {}) {
  const rows = [...(comments || [])].filter(
    (row) =>
      row && row.shape !== 'SWEEP' && !(machineAuthors && isMachineComment(row, machineAuthors)),
  );
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const text = String(rows[i].text || '');
    const heading = DECISION_RE.exec(text);
    if (heading) {
      const rest = heading[1].trim();
      if (rest) return rest.slice(0, 180);
      const body = text
        .split('\n')
        .slice(1)
        .map((line) => line.trim())
        .find(Boolean);
      if (body) return body.slice(0, 180);
    }
    const line = DECISION_LINE_RE.exec(text);
    if (line) return line[1].trim().slice(0, 180);
  }
  if (detail) return String(detail).trim().slice(0, 180);
  const list = String(card?.list || '');
  if (list === 'Blockers') return 'unstick the blocker';
  if (reviewListKind(list) !== null) return 'a decision on this card';
  return `waiting in ${list || 'this list'}`;
}

export function waitingAgeMs(card, now) {
  const from = card?.listChangedAt || card?.createdAt || card?.updatedAt;
  const at = Date.parse(from || '');
  return Number.isFinite(at) ? Math.max(0, now - at) : 0;
}

/**
 * Due during the configured local hour on a weekday (default 08:00 America/Chicago),
 * and not again the same local date.
 */
export function digestDue(
  nowMs,
  { timeZone = 'America/Chicago', hour = 8, weekdays = true, lastDate = '' } = {},
) {
  const parts = zonedParts(nowMs, timeZone);
  const weekend = parts.weekday === 0 || parts.weekday === 6;
  const due = (!weekdays || !weekend) && parts.hour === hour && lastDate !== parts.date;
  return { due, date: parts.date, hour: parts.hour, weekday: parts.weekday };
}

export function renderDigest(human, items, { date }) {
  const rows = [...items].sort(
    (a, b) => (b.ageMs || 0) - (a.ageMs || 0) || String(a.cardId).localeCompare(String(b.cardId)),
  );
  const lines = [`@${human} — waiting on you (${rows.length}) — ${date}`];
  for (const item of rows) {
    lines.push(
      `- ${item.name} (${item.cardId}) — ${item.list} — ${ageLabel(item.ageMs)} — ${item.decision}`,
    );
  }
  return lines.join('\n');
}

/** One message per human. Cards with no human use `fallback`. */
export function digestMessages(entries, { date, fallback = 'casey' } = {}) {
  const byHuman = new Map();
  for (const entry of entries || []) {
    const human = username(entry.human) || fallback;
    const list = byHuman.get(human) || [];
    list.push(entry);
    byHuman.set(human, list);
  }
  return [...byHuman.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([human, items]) => ({
      human,
      text: renderDigest(human, items, { date }),
    }));
}

/** Stable stall anchor that ignores a bot comment's bump of updatedAt. */
export function stallAnchor(card, comments, rule, machineAuthors) {
  const rows = (comments?.[card?.id] || []).filter(
    (row) => row?.id && row.shape !== 'SWEEP' && !isMachineComment(row, machineAuthors),
  );
  if (rows.length) return String(rows[rows.length - 1].id);
  return String(card?.createdAt || rule || card?.id || '');
}

function mapBinding(row) {
  if (!row) return null;
  return {
    cardId: row.cardId || row.card_id,
    rootId: row.rootId || row.root_id,
    channelId: row.channelId || row.channel_id || '',
    channelName: row.channelName || row.channel_name || '',
    rule: row.rule || '',
    source: row.source || '',
    boundAt: row.boundAt || row.bound_at || null,
    lastSignature: row.lastSignature || row.last_signature || '',
    lastFollowupAt: row.lastFollowupAt || row.last_followup_at || null,
  };
}

export class MemoryThreadBindings {
  constructor() {
    this.rows = new Map();
    this.digests = new Map();
  }

  key(cardId, rootId) {
    return `${cardId}\0${rootId}`;
  }

  async remember(input) {
    const cardId = String(input.cardId || '');
    const rootId = String(input.rootId || '');
    if (!cardId || !ROOT_RE.test(rootId)) return { row: null, reused: false };
    const key = this.key(cardId, rootId);
    const prev = this.rows.get(key);
    if (prev) {
      if (!prev.channelId && input.channelId) prev.channelId = input.channelId;
      if (!prev.channelName && input.channelName) prev.channelName = input.channelName;
      return { row: prev, reused: true };
    }
    const row = {
      cardId,
      rootId,
      channelId: input.channelId || '',
      channelName: input.channelName || '',
      rule: input.rule || '',
      source: input.source || '',
      boundAt: new Date().toISOString(),
      lastSignature: '',
      lastFollowupAt: null,
    };
    this.rows.set(key, row);
    return { row, reused: false };
  }

  async forCard(cardId) {
    return [...this.rows.values()].filter((row) => row.cardId === String(cardId));
  }

  async note(cardId, rootId, signature, at) {
    const row = this.rows.get(this.key(cardId, rootId));
    if (!row) return null;
    row.lastSignature = signature || '';
    if (at) row.lastFollowupAt = at;
    return row;
  }

  async digestDate(human) {
    return this.digests.get(username(human)) || '';
  }

  async markDigest(human, date) {
    this.digests.set(username(human), date);
  }
}

export class PgThreadBindings {
  constructor({ pool }) {
    this.pool = pool;
  }

  async remember(input) {
    const cardId = String(input.cardId || '');
    const rootId = String(input.rootId || '');
    if (!cardId || !ROOT_RE.test(rootId)) return { row: null, reused: false };
    const existing = await this.pool.query(
      `SELECT card_id, root_id, channel_id, channel_name, rule, source, bound_at, last_signature, last_followup_at
         FROM card_thread_bindings WHERE card_id = $1 AND root_id = $2`,
      [cardId, rootId],
    );
    if (existing.rows[0]) {
      if (
        (!existing.rows[0].channel_id && input.channelId) ||
        (!existing.rows[0].channel_name && input.channelName)
      ) {
        await this.pool.query(
          `UPDATE card_thread_bindings
              SET channel_id = CASE WHEN channel_id = '' THEN $3 ELSE channel_id END,
                  channel_name = CASE WHEN channel_name = '' THEN $4 ELSE channel_name END
            WHERE card_id = $1 AND root_id = $2`,
          [cardId, rootId, input.channelId || '', input.channelName || ''],
        );
      }
      return { row: mapBinding(existing.rows[0]), reused: true };
    }
    const inserted = await this.pool.query(
      `INSERT INTO card_thread_bindings (card_id, root_id, channel_id, channel_name, rule, source)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (card_id, root_id) DO NOTHING
       RETURNING card_id, root_id, channel_id, channel_name, rule, source, bound_at, last_signature, last_followup_at`,
      [
        cardId,
        rootId,
        input.channelId || '',
        input.channelName || '',
        input.rule || '',
        input.source || '',
      ],
    );
    return { row: mapBinding(inserted.rows[0] || existing.rows[0]), reused: !inserted.rows[0] };
  }

  async forCard(cardId) {
    const res = await this.pool.query(
      `SELECT card_id, root_id, channel_id, channel_name, rule, source, bound_at, last_signature, last_followup_at
         FROM card_thread_bindings WHERE card_id = $1`,
      [String(cardId)],
    );
    return res.rows.map(mapBinding);
  }

  async note(cardId, rootId, signature, at) {
    const res = await this.pool.query(
      `UPDATE card_thread_bindings
          SET last_signature = $3, last_followup_at = COALESCE($4::timestamptz, last_followup_at)
        WHERE card_id = $1 AND root_id = $2
        RETURNING card_id, root_id, last_signature, last_followup_at`,
      [String(cardId), String(rootId), signature || '', at || null],
    );
    return mapBinding(res.rows[0]);
  }

  async digestDate(human) {
    const res = await this.pool.query(`SELECT sent_on FROM thread_loop_digest WHERE human = $1`, [
      username(human),
    ]);
    return res.rows[0]?.sent_on || '';
  }

  async markDigest(human, date) {
    await this.pool.query(
      `INSERT INTO thread_loop_digest (human, sent_on) VALUES ($1, $2)
       ON CONFLICT (human) DO UPDATE SET sent_on = EXCLUDED.sent_on, sent_at = now()`,
      [username(human), date],
    );
  }
}

/**
 * System post in a bound thread. Props mark it as an Axle follow-up so it is not a mention
 * reply and does not consume the one-reply-per-mention slot. The control-api bot is the author.
 */
export function createMattermostPoster({ url, token, team = '', fetchImpl = fetch }) {
  return async function post({ channelId = '', channelName = '', rootId = '', message }) {
    let channel = channelId;
    if (!channel && rootId) {
      const looked = await mattermostCall({
        url,
        token,
        method: 'GET',
        path: `/posts/${encodeURIComponent(rootId)}`,
        fetchImpl,
      });
      if (looked.ok) channel = String(looked.body?.channel_id || '');
    }
    if (!channel && channelName && team) {
      const looked = await mattermostCall({
        url,
        token,
        method: 'GET',
        path: `/teams/name/${encodeURIComponent(team)}/channels/name/${encodeURIComponent(channelName)}`,
        fetchImpl,
      });
      if (looked.ok) channel = String(looked.body?.id || '');
    }
    if (!channel) return { ok: false, reason: 'channel is unknown' };
    const posted = await mattermostCall({
      url,
      token,
      method: 'POST',
      path: '/posts',
      fetchImpl,
      body: {
        channel_id: channel,
        ...(rootId ? { root_id: rootId } : {}),
        message,
        props: { from_axle: true, axle_thread_followup: true },
      },
    });
    if (!posted.ok) return { ok: false, reason: posted.reason || 'post failed' };
    return { ok: true, id: String(posted.body?.id || '') };
  };
}
