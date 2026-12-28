// Hub admin routine scheduler (PRD hub-admin-kit 6.3, F5, F8; ADR-015). A minute loop in the Control API: it reads
// the hub-admin routines from the platform repo (docs proxy, cached) and the hub's policies/hub-admin.yaml, and for
// each cron routine whose slot is due:
//   shadow  audits routine.scheduled (shadow: true) and wakes nothing;
//   live    enqueues one `kind: routine` row on the mention queue (post_id routine:<hash of name and slot>, so the
//           UNIQUE post_id dedupes a slot) for the responders rule, audits routine.scheduled, and leaves dispatch to
//           the responders ladder (webhook POST by the mention router sweep, pull by /mentions/wait). A row nobody
//           took is marked missed: routine.missed and one line from the control bot in the ops channel.
// Off unless ASSISTANT_SCHEDULER_ENABLED; mode defaults to shadow. No retry inside a slot: the next slot is the next run.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYamlDoc } from 'yaml';
import { repoRole } from './digest.js';
import { loadKitAssets } from './hub-admin-policy.js';
import { log } from './log.js';
import { isRoutinePostId } from './mention-queue.js';
import { nextResponderAction } from './mention-responders.js';

export const ROUTINE_SCHEMA = 'hub-admin-routine.v1';
const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Parse one cron field (`*`, `a`, `a-b`, `*\/n`, `a-b/n`, lists) into a Set; throws on a bad field. */
function cronField(text, [lo, hi]) {
  const out = new Set();
  for (const part of String(text).split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`bad cron field ${text}`);
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === '*' ? lo : Number(m[2]);
    const to = m[1] === '*' ? hi : m[3] != null ? Number(m[3]) : m[4] ? hi : from;
    if (step < 1 || from < lo || to > hi || from > to) throw new Error(`bad cron field ${text}`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/** Five-field cron. Day of month and day of week combine with OR when both are restricted, as in cron(8). */
export function parseCron(expr) {
  const fields = String(expr || '')
    .trim()
    .split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron needs five fields: ${expr}`);
  const [minute, hour, dom, month, dow] = fields.map((f, i) => cronField(f, FIELD_RANGES[i]));
  if (dow.has(7)) dow.add(0);
  return { minute, hour, dom, month, dow, domAny: fields[2] === '*', dowAny: fields[4] === '*' };
}

export function cronMatches(cron, p) {
  if (!cron.minute.has(p.minute) || !cron.hour.has(p.hour) || !cron.month.has(p.month))
    return false;
  const domOk = cron.dom.has(p.day);
  const dowOk = cron.dow.has(p.weekday);
  if (cron.domAny && cron.dowAny) return true;
  if (cron.domAny) return dowOk;
  if (cron.dowAny) return domOk;
  return domOk || dowOk;
}

/** Wall-clock fields of an instant in an IANA time zone. */
export function zonedParts(ms, timeZone) {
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

function policyValue(policy, ref) {
  return String(ref)
    .replace(/^policy\./, '')
    .split('.')
    .reduce((v, key) => (v && typeof v === 'object' ? v[key] : undefined), policy);
}

/**
 * The cron string for a routine on this hub: policy.routines.overrides.<name>.schedule, else the routine's
 * schedule. `policy.hours.day_start` ("HH:MM") becomes a daily slot, weekdays only when hours.weekdays_only.
 * Returns '' when it cannot be resolved.
 */
export function resolveSchedule(routine, policy) {
  const override = policy?.routines?.overrides?.[routine.name]?.schedule;
  let schedule = override || routine.schedule || '';
  if (typeof schedule === 'string' && schedule.startsWith('policy.')) {
    const value = policyValue(policy, schedule);
    if (typeof value !== 'string') return '';
    const clock = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
    schedule = clock
      ? `${Number(clock[2])} ${Number(clock[1])} * * ${policy?.hours?.weekdays_only ? '1-5' : '*'}`
      : value;
  }
  try {
    parseCron(schedule);
    return schedule;
  } catch {
    return '';
  }
}

export function resolveTimezone(routine, policy) {
  const tz =
    typeof routine.timezone === 'string' && routine.timezone.startsWith('policy.')
      ? policyValue(policy, routine.timezone)
      : routine.timezone;
  const zone = (typeof tz === 'string' && tz) || policy?.hours?.timezone || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return '';
  }
}

/** Caps for a run: the policy's routines.caps.<name> over the routine's own caps. */
export function resolveCaps(routine, policy) {
  const caps = { ...(routine.caps || {}), ...(policy?.routines?.caps?.[routine.name] || {}) };
  return Object.keys(caps).length ? caps : null;
}

/** Deterministic 32-character post_id for a (routine, slot) pair. */
export function routinePostId(name, slotIso) {
  return `routine:${createHash('sha256').update(`${name}|${slotIso}`).digest('hex').slice(0, 24)}`;
}

export function routineFrontMatter(text) {
  const s = String(text || '');
  if (!s.startsWith('---\n')) return null;
  const end = s.indexOf('\n---\n', 4);
  if (end < 0) return null;
  try {
    const doc = parseYamlDoc(s.slice(4, end));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
}

export class AssistantScheduler {
  /**
   * @param {object} o
   * @param {{ list: Function, read: Function, repos?: string[] } | null} o.docs platform-repo docs proxy (repos may list the fleet repo first)
   * @param {{ current(): Promise<object|null> } | null} o.policy HubAdminPolicy
   * @param {object|null} o.queue mention queue store (enqueue, listForSweep, get, healthMap, markMissed)
   * @param {{ append: Function }} o.audit
   * @param {{ post(message: string): Promise<object> } | null} o.notifier control bot in the ops channel
   * @param {object[]} o.rules mentionRouter rules (the responders ladder)
   */
  constructor({
    docs = null,
    policy = null,
    queue = null,
    audit,
    notifier = null,
    rules = [],
    config = {},
    hubSlug = 'hub',
    now = Date.now,
  }) {
    this.docs = docs;
    this.policy = policy;
    this.queue = queue;
    this.audit = audit;
    this.notifier = notifier;
    this.rules = rules;
    this.hubSlug = hubSlug;
    this.now = now;
    this.config = {
      enabled: config.enabled === true,
      mode: config.mode === 'live' ? 'live' : 'shadow',
      rule: config.rule || 'hub-admin-assistant',
      repo:
        config.repo ||
        (docs?.repos || []).find((r) => repoRole(r) === 'platform') ||
        docs?.repos?.[0] ||
        '',
      path: config.path || 'docs/routines/hub-admin',
      ref: config.ref || 'main',
      useKitRoutines: config.useKitRoutines === true,
      kitDir: config.kitDir || '',
      missAfterSeconds: config.missAfterSeconds ?? 1800,
      missNotice: config.missNotice !== false,
      routinesCacheSeconds: config.routinesCacheSeconds ?? 300,
    };
    this.lastMinute = null;
    this.routinesCache = null;
    this.shadowSeen = new Map();
    this.warned = new Set();
    this.driverSlots = null;
  }

  get enabled() {
    if (!this.config.enabled || !this.policy) return false;
    // AX7 (PRD 9.11, A20): when assistantKit.enabled is true, routines come from the baked /kit
    // directory in the container image with zero runtime dependency on the platform GitHub repo.
    if (this.config.useKitRoutines) return true;
    return Boolean(this.docs && this.config.repo);
  }

  warnOnce(key, message, data = {}) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    log.warn(message, data);
  }

  resolveKitRoutinesDir() {
    if (this.config.kitDir) return path.join(this.config.kitDir, 'routines');
    return path.join(loadKitAssets().dir, 'routines');
  }

  /** Startup check: warn once when the routines directory is missing from the chosen source. Never throws. */
  async checkRoutinesPath() {
    if (!this.enabled) return;
    if (this.config.useKitRoutines) {
      const dir = this.resolveKitRoutinesDir();
      if (!existsSync(dir)) {
        this.warnOnce(
          'routines-path',
          'assistant scheduler: baked kit routines directory missing',
          {
            dir,
          },
        );
      }
      return;
    }
    if (!this.docs?.list) return;
    try {
      await this.docs.list({
        repo: this.config.repo,
        path: this.config.path,
        ref: this.config.ref,
      });
    } catch (err) {
      this.warnOnce('routines-path', 'assistant scheduler: cannot read the routines directory', {
        repo: this.config.repo,
        path: this.config.path,
        ref: this.config.ref,
        error: err.message,
      });
    }
  }

  async record(event, subject, data) {
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event,
        actor: 'assistant-scheduler',
        subject,
        data,
      });
    } catch (err) {
      log.error('assistant scheduler audit failed', { event, error: err.message });
    }
  }

  /** Cron routines from baked /kit (when useKitRoutines) or platform repo, cached routinesCacheSeconds. */
  async routines() {
    if (this.routinesCache && this.routinesCache.exp > this.now()) return this.routinesCache.list;
    const list = [];
    if (this.config.useKitRoutines) {
      const dir = this.resolveKitRoutinesDir();
      if (existsSync(dir)) {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
          const text = readFileSync(path.join(dir, entry.name), 'utf8');
          const fm = routineFrontMatter(text);
          if (!fm || fm.schema !== ROUTINE_SCHEMA || typeof fm.name !== 'string') continue;
          list.push({
            name: fm.name,
            version: fm.version || '',
            trigger: fm.trigger,
            schedule: fm.schedule,
            timezone: fm.timezone,
            caps: fm.caps || null,
            path: `routines/${entry.name}`,
          });
        }
      }
      this.routinesCache = { list, exp: this.now() + this.config.routinesCacheSeconds * 1000 };
      return list;
    }
    const listing = await this.docs.list({
      repo: this.config.repo,
      path: this.config.path,
      ref: this.config.ref,
    });
    for (const entry of listing.entries || []) {
      if (entry.type !== 'file' || !entry.name.endsWith('.md')) continue;
      const file = await this.docs.read({
        repo: this.config.repo,
        path: entry.path,
        ref: this.config.ref,
      });
      const fm = routineFrontMatter(file.text);
      if (!fm || fm.schema !== ROUTINE_SCHEMA || typeof fm.name !== 'string') continue;
      list.push({
        name: fm.name,
        version: fm.version || '',
        trigger: fm.trigger,
        schedule: fm.schedule,
        timezone: fm.timezone,
        caps: fm.caps || null,
        path: entry.path,
      });
    }
    this.routinesCache = { list, exp: this.now() + this.config.routinesCacheSeconds * 1000 };
    return list;
  }

  /** Minute instants (ms, floored) to evaluate this tick: every minute since the last tick, at most five. */
  dueMinutes() {
    const current = Math.floor(this.now() / 60_000) * 60_000;
    const from =
      this.lastMinute == null ? current : Math.max(this.lastMinute + 60_000, current - 4 * 60_000);
    this.lastMinute = current;
    const out = [];
    for (let m = from; m <= current; m += 60_000) out.push(m);
    return out;
  }

  /** One scheduler pass. Returns { fired: [{ routine, slot, postId, inserted }], missed: [postId] }. Never throws. */
  async tick() {
    const result = { fired: [], missed: [] };
    if (!this.enabled) return result;
    try {
      const policy = await this.policy.current();
      if (!policy) {
        this.warnOnce(
          'policy',
          'assistant scheduler: no valid hub admin policy; nothing scheduled',
        );
        this.dueMinutes();
        return result;
      }
      const rule = this.rules.find((r) => r.name === this.config.rule);
      if (this.config.mode === 'live' && !rule?.responders?.length) {
        this.warnOnce(
          'rule',
          'assistant scheduler: live mode needs a mentionRouter rule with responders',
          { rule: this.config.rule },
        );
      }
      const disabled = new Set(policy.routines?.disabled || []);
      const minutes = this.dueMinutes();
      for (const routine of await this.routines()) {
        if (routine.trigger !== 'cron' || disabled.has(routine.name)) continue;
        // Runtime/docs land before fleet activation: no implicit default launch.
        if (routine.name === 'project-driver' && !policy.routines?.overrides?.['project-driver'])
          continue;
        const schedule = resolveSchedule(routine, policy);
        const timezone = resolveTimezone(routine, policy);
        if (!schedule || !timezone) {
          this.warnOnce(
            `bad:${routine.name}`,
            'assistant scheduler: routine schedule or timezone does not resolve',
            { routine: routine.name },
          );
          continue;
        }
        const cron = parseCron(schedule);
        for (const minute of minutes) {
          if (!cronMatches(cron, zonedParts(minute, timezone))) continue;
          const fired = await this.fire(routine, new Date(minute).toISOString(), {
            schedule,
            timezone,
            caps: resolveCaps(routine, policy),
            rule,
            policy,
          });
          if (fired) result.fired.push(fired);
        }
      }
      if (this.config.mode === 'live' && rule?.responders?.length)
        result.missed = await this.sweepMissed(rule, policy);
    } catch (err) {
      this.warnOnce(`tick:${err.message}`, 'assistant scheduler tick failed', {
        error: err.message,
      });
    }
    return result;
  }

  async fire(routine, slot, { schedule, timezone, caps, rule, policy = null }) {
    const postId = routinePostId(routine.name, slot);
    const base = {
      routine: routine.name,
      version: routine.version,
      slot,
      schedule,
      timezone,
      postId,
    };
    if (this.config.mode === 'shadow') {
      if (this.shadowSeen.has(postId)) return null;
      this.shadowSeen.set(postId, this.now());
      for (const [id, at] of this.shadowSeen)
        if (this.now() - at > 86_400_000) this.shadowSeen.delete(id);
      await this.record('routine.scheduled', postId, { ...base, shadow: true });
      return { routine: routine.name, slot, postId, inserted: false, shadow: true };
    }
    const isOperatorLocal = this.config.useKitRoutines && caps?.execution === 'operator-local';
    if ((!rule?.responders?.length && !isOperatorLocal) || !this.queue?.enqueue) return null;
    if (routine.name === 'project-driver') {
      // A long pass retains ownership; don't dispatch another full-board writer.
      if (!this.queue.activeRoutine) return null;
      const active = await this.queue.activeRoutine(routine.name);
      if (active) {
        await this.record('routine.deferred', postId, {
          ...base,
          reason: 'driver already active',
          activePostId: active.postId,
        });
        return null;
      }
    }
    let slotCaps = caps;
    if (this.config.useKitRoutines) {
      const granted = policy?.routines?.authority?.[routine.name];
      slotCaps = {
        ...(slotCaps || {}),
        authority: Array.isArray(granted) ? [...granted] : [],
      };
    }
    if (routine.name === 'project-driver' && this.driverSlots) {
      const gated = await this.gateProjectDriver(base, { timezone, caps: slotCaps, policy, rule });
      if (gated.done) return gated.result;
      slotCaps = gated.caps;
    }
    const runId = randomUUID();
    const queued = await this.queue.enqueue({
      id: randomUUID(),
      postId,
      rule: rule?.name || this.config.rule,
      mention: rule?.mention || '',
      rootId: postId,
      channelId: '',
      channelName: '',
      userId: 'assistant-scheduler',
      userName: 'assistant-scheduler',
      text: '',
      mode: 'responders',
      kind: 'routine',
      routine: routine.name,
      runId,
      slot,
      caps: slotCaps,
    });
    if (!queued.inserted) {
      if (queued.status === 'full')
        log.warn('assistant scheduler: mention queue full', { routine: routine.name, slot });
      return null;
    }
    await this.record('routine.scheduled', postId, {
      ...base,
      runId,
      caps: slotCaps,
      shadow: false,
    });
    return { routine: routine.name, slot, postId, inserted: true };
  }

  /**
   * Fingerprint the In Progress board before a scheduled project-driver wake.
   * A skip is already handled and is not delivered. An unreadable board is not
   * enqueued; the next slot tries again.
   */
  async gateProjectDriver(base, { timezone, caps, policy, rule }) {
    let decision;
    try {
      const live = policy || (this.policy?.current ? await this.policy.current() : null);
      decision = await this.driverSlots.decide({ timezone, policy: live });
    } catch (err) {
      await this.record('driver.slot.inventory_unavailable', base.postId, {
        ...base,
        cause: String(err.message || err).slice(0, 200),
      });
      return { done: true, result: null };
    }
    if (decision.action === 'unavailable') {
      await this.record('driver.slot.inventory_unavailable', base.postId, {
        ...base,
        cause: decision.cause || 'inventory unreadable',
      });
      return { done: true, result: null };
    }
    if (decision.action === 'skip') {
      if (!this.queue.recordServerHandled) return { done: true, result: null };
      const runId = randomUUID();
      const recorded = await this.queue.recordServerHandled({
        id: randomUUID(),
        postId: base.postId,
        rule: rule?.name || '',
        mention: rule?.mention || '',
        rootId: base.postId,
        channelId: '',
        channelName: '',
        userId: 'assistant-scheduler',
        userName: 'assistant-scheduler',
        text: '',
        mode: 'responders',
        kind: 'routine',
        routine: base.routine,
        runId,
        slot: base.slot,
        caps: null,
        ackKind: decision.reason,
      });
      if (!recorded.inserted) return { done: true, result: null };
      await this.record(decision.reason, base.postId, {
        ...base,
        runId,
        reason: decision.reason,
        fingerprint: decision.fingerprint,
        cards: decision.cards,
        fromCache: decision.fromCache === true,
        ...(decision.wakes != null ? { wakes: decision.wakes, cap: decision.cap } : {}),
      });
      return {
        done: true,
        result: {
          routine: base.routine,
          slot: base.slot,
          postId: base.postId,
          inserted: false,
          skipped: decision.reason,
        },
      };
    }
    return { done: false, caps: { ...(caps || {}), changedCardIds: decision.changedCardIds } };
  }

  /**
   * Pending routine rows nobody can take any more (the ladder has no next responder and two minutes passed since
   * the slot) or older than missAfterSeconds: mark handled/missed, audit routine.missed, one ops line.
   */
  async sweepMissed(rule, policy) {
    const missed = [];
    if (!this.queue?.listForSweep || !this.queue.markMissed) return missed;
    const rows = await this.queue.listForSweep({ limit: 200, rule: rule.name });
    const health = this.queue.healthMap ? await this.queue.healthMap() : {};
    for (const row of rows) {
      if (row.status !== 'pending' || !isRoutinePostId(row.postId) || row.kind !== 'routine')
        continue;
      const age = this.now() - (Date.parse(row.slot || row.receivedAt || '') || this.now());
      const action = nextResponderAction(rule, row, health, this.now());
      const stuck = action.action === 'none' && age >= 120_000;
      if (!stuck && age < this.config.missAfterSeconds * 1000) continue;
      const { changed } = await this.queue.markMissed(row.postId);
      if (!changed) continue;
      missed.push(row.postId);
      const reason = stuck ? 'no responder' : 'not claimed in time';
      await this.record('routine.missed', row.postId, {
        routine: row.routine,
        runId: row.runId,
        slot: row.slot,
        reason,
        attempts: row.attempts || {},
      });
      if (this.config.missNotice && this.notifier?.post) {
        const tz = policy?.hours?.timezone || 'UTC';
        const day = row.slot ? zonedParts(Date.parse(row.slot), tz).date : '';
        await this.notifier.post(`${row.routine} ${day} was not run: ${reason}`, {
          axle_routine_missed: true,
        });
      }
    }
    return missed;
  }
}
