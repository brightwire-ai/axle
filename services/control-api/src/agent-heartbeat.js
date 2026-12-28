// Liveness alarm for tenant gateways. The probe runs in this process, not in the
// gateway: every interval it calls the sidecar's GET /agent-liveness, which
// reads the gateway state database (sessions.list) and does not start a model
// turn. A dead gateway cannot post, so the Mattermost notice and the
// axle.work.v1 wake are sent from here.
//
// The watch() timer is a separate loop. It does not call the gateway. If tick()
// stops writing last_probe_at, watch() raises the same alarm (dead-man's switch).

import { randomUUID } from 'node:crypto';
import { tenantNamespace } from './gateway-alerts.js';
import { log } from './log.js';

function blank(slug) {
  return {
    slug,
    consecutiveFailures: 0,
    incidentOpen: false,
    incidentId: null,
    openedAt: null,
    lastProbeAt: null,
    lastOk: null,
    lastCode: null,
    lastError: null,
    lastAlertAt: null,
    rootPostId: null,
    workPosted: false,
    recoveryNote: false,
    recoveryPosted: false,
  };
}

function ms(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.getTime();
  const n = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(n) ? n : null;
}

function stamp(value) {
  const n = ms(value);
  return n == null ? null : new Date(n).toISOString();
}

export function heartbeatAlertText({
  phase,
  slug,
  agent,
  code,
  error,
  failures,
  incidentId,
  mentions,
}) {
  const title =
    phase === 'open'
      ? '**Agent heartbeat failed**'
      : phase === 'reminder'
        ? '**Agent heartbeat still failing**'
        : '**Agent heartbeat recovered**';
  const lines = [title, `tenant: ${slug}`, `agent: ${agent}`, `code: ${code || 'unknown'}`];
  if (phase !== 'recovery') lines.push(`consecutive failures: ${failures}`);
  if (phase !== 'recovery' && error)
    lines.push(`detail: ${String(error).replace(/\s+/g, ' ').slice(0, 200)}`);
  if (incidentId) lines.push(`incident: ${incidentId}`);
  const tags = (mentions || []).map((name) => `@${name}`).join(' ');
  if (tags) lines.push(tags);
  return lines.join('\n');
}

export class MemoryHeartbeatStore {
  constructor() {
    this.rows = new Map();
  }

  async get(slug) {
    const row = this.rows.get(slug);
    return row ? { ...row } : null;
  }

  async put(row) {
    this.rows.set(row.slug, { ...row });
  }
}

function rowFromDb(row) {
  return {
    slug: row.slug,
    consecutiveFailures: Number(row.consecutive_failures) || 0,
    incidentOpen: row.incident_open === true,
    incidentId: row.incident_id || null,
    openedAt: ms(row.opened_at),
    lastProbeAt: ms(row.last_probe_at),
    lastOk: row.last_ok == null ? null : row.last_ok === true,
    lastCode: row.last_code || null,
    lastError: row.last_error || null,
    lastAlertAt: ms(row.last_alert_at),
    rootPostId: row.root_post_id || null,
    workPosted: row.work_posted === true,
    recoveryNote: row.recovery_note === true,
    recoveryPosted: row.recovery_posted === true,
  };
}

export class PgHeartbeatStore {
  constructor(pool) {
    this.pool = pool;
  }

  async get(slug) {
    const { rows } = await this.pool.query(
      `SELECT slug, consecutive_failures, incident_open, incident_id, opened_at, last_probe_at, last_ok,
              last_code, last_error, last_alert_at, root_post_id, work_posted, recovery_note, recovery_posted
         FROM agent_heartbeat WHERE slug = $1`,
      [slug],
    );
    return rows[0] ? rowFromDb(rows[0]) : null;
  }

  async put(row) {
    await this.pool.query(
      `INSERT INTO agent_heartbeat (
         slug, consecutive_failures, incident_open, incident_id, opened_at, last_probe_at, last_ok,
         last_code, last_error, last_alert_at, root_post_id, work_posted, recovery_note, recovery_posted, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
       ON CONFLICT (slug) DO UPDATE SET
         consecutive_failures = EXCLUDED.consecutive_failures,
         incident_open = EXCLUDED.incident_open,
         incident_id = EXCLUDED.incident_id,
         opened_at = EXCLUDED.opened_at,
         last_probe_at = EXCLUDED.last_probe_at,
         last_ok = EXCLUDED.last_ok,
         last_code = EXCLUDED.last_code,
         last_error = EXCLUDED.last_error,
         last_alert_at = EXCLUDED.last_alert_at,
         root_post_id = EXCLUDED.root_post_id,
         work_posted = EXCLUDED.work_posted,
         recovery_note = EXCLUDED.recovery_note,
         recovery_posted = EXCLUDED.recovery_posted,
         updated_at = now()`,
      [
        row.slug,
        row.consecutiveFailures,
        row.incidentOpen,
        row.incidentId,
        stamp(row.openedAt),
        stamp(row.lastProbeAt),
        row.lastOk,
        row.lastCode,
        row.lastError ? String(row.lastError).slice(0, 300) : null,
        stamp(row.lastAlertAt),
        row.rootPostId,
        row.workPosted,
        row.recoveryNote,
        row.recoveryPosted,
      ],
    );
  }
}

export class AgentHeartbeat {
  constructor({
    tenants,
    store,
    notifier = null,
    queue = null,
    audit = null,
    config,
    namespacePrefix = 'spoke-',
    sidecarUrlTemplate = 'http://gateway.{namespace}.svc.cluster.local:9090',
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 15_000,
    now = Date.now,
  }) {
    this.tenants = tenants;
    this.store = store;
    this.notifier = notifier;
    this.queue = queue;
    this.audit = audit;
    this.config = config;
    this.namespacePrefix = namespacePrefix;
    this.sidecarUrlTemplate = String(sidecarUrlTemplate || '').replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.startedAt = now();
    this.lanes = new Map();
    this.skipLogged = new Set();
  }

  enabledFor(tenant) {
    if (!this.config?.enabled) return false;
    if (!tenant?.slug || tenant.status === 'decommissioned') return false;
    const over = this.config.tenants?.[tenant.slug];
    if (over && over.enabled === false) return false;
    return true;
  }

  agentFor(tenant) {
    return this.config.tenants?.[tenant.slug]?.agent || this.config.agent || 'main';
  }

  sidecarUrl(tenant) {
    const namespace = tenantNamespace(tenant, this.namespacePrefix);
    return this.sidecarUrlTemplate
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', tenant.slug);
  }

  lane(slug, fn) {
    const prev = this.lanes.get(slug) || Promise.resolve();
    const run = prev.then(fn, fn);
    this.lanes.set(
      slug,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }

  async load(slug) {
    return (await this.store.get(slug)) || blank(slug);
  }

  async probe(tenant) {
    const agent = this.agentFor(tenant);
    const url = `${this.sidecarUrl(tenant)}/agent-liveness?agent=${encodeURIComponent(agent)}`;
    try {
      const res = await this.fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
      const text = await res.text();
      let body = {};
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        body = {};
      }
      if (res.status === 404) return { kind: 'skipped', agent, code: 'unsupported' };
      if (!res.ok || body.ok !== true) {
        return {
          kind: 'probe',
          ok: false,
          agent,
          code: String(body.code || `http-${res.status}`).slice(0, 80),
          error: String(body.error || `sidecar status ${res.status}`).slice(0, 300),
        };
      }
      return { kind: 'probe', ok: true, agent, code: 'ok' };
    } catch (err) {
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        kind: 'probe',
        ok: false,
        agent,
        code: timeout ? 'timeout' : 'unreachable',
        error: String(err?.message || 'probe failed').slice(0, 300),
      };
    }
  }

  async tick() {
    if (!this.config?.enabled) return { probed: 0, results: [] };
    const tenants = await this.tenants.list();
    const results = [];
    await Promise.all(
      (tenants || []).map(async (tenant) => {
        if (!this.enabledFor(tenant)) return;
        try {
          const sample = await this.probe(tenant);
          const result = await this.lane(tenant.slug, () => this.applyProbe(tenant, sample));
          results.push(result);
        } catch (err) {
          log.warn('agent heartbeat tenant probe failed', {
            slug: tenant.slug,
            error: err.message,
          });
        }
      }),
    );
    return { probed: results.length, results };
  }

  /** Dead-man's switch. Reads the probe ledger only. */
  async watch() {
    if (!this.config?.enabled) return { checked: 0, results: [] };
    const tenants = await this.tenants.list();
    const results = [];
    for (const tenant of tenants || []) {
      if (!this.enabledFor(tenant)) continue;
      try {
        results.push(await this.lane(tenant.slug, () => this.applyStale(tenant)));
      } catch (err) {
        log.warn('agent heartbeat watch failed', { slug: tenant.slug, error: err.message });
      }
    }
    return { checked: results.length, results };
  }

  async applyProbe(tenant, sample) {
    const row = await this.load(tenant.slug);
    const now = this.now();
    if (sample.kind === 'skipped') {
      row.lastProbeAt = now;
      if (!row.incidentOpen) row.lastCode = 'unsupported';
      let action = 'skipped';
      if (!this.skipLogged.has(tenant.slug)) {
        this.skipLogged.add(tenant.slug);
        log.info('agent heartbeat probe not installed on this sidecar yet', { slug: tenant.slug });
      }
      if (row.incidentOpen)
        action = await this.alarm(row, tenant, {
          agent: sample.agent,
          code: row.lastCode,
          error: row.lastError,
        });
      await this.store.put(row);
      return { slug: tenant.slug, action };
    }
    row.lastProbeAt = now;
    row.lastCode = sample.code;
    row.lastError = sample.ok ? null : sample.error || null;
    row.lastOk = sample.ok;
    let action;
    if (sample.ok) {
      row.consecutiveFailures = 0;
      action = row.incidentOpen
        ? (await this.recover(row, tenant, sample.agent))
          ? 'recovered'
          : 'open'
        : 'ok';
    } else {
      row.consecutiveFailures += 1;
      if (row.consecutiveFailures >= this.config.failureThreshold || row.incidentOpen)
        action = await this.alarm(row, tenant, sample);
      else action = 'failure';
      if (action === 'failure' || action === 'alerted') {
        log.warn('agent heartbeat probe failed', {
          slug: tenant.slug,
          agent: sample.agent,
          code: sample.code,
          failures: row.consecutiveFailures,
        });
      }
    }
    await this.store.put(row);
    return { slug: tenant.slug, action };
  }

  async applyStale(tenant) {
    const row = await this.load(tenant.slug);
    const now = this.now();
    const staleMs = this.config.staleAfterSeconds * 1000;
    if (row.lastProbeAt == null) {
      if (now - this.startedAt < staleMs) return { slug: tenant.slug, action: 'grace' };
    } else if (now - row.lastProbeAt < staleMs) {
      return { slug: tenant.slug, action: 'fresh' };
    }
    const agent = this.agentFor(tenant);
    row.lastOk = false;
    row.lastCode = 'probe-stale';
    row.lastError = 'heartbeat probe stopped reporting';
    row.consecutiveFailures = Math.max(row.consecutiveFailures, this.config.failureThreshold);
    const action = await this.alarm(row, tenant, {
      agent,
      code: 'probe-stale',
      error: row.lastError,
    });
    await this.store.put(row);
    return { slug: tenant.slug, action };
  }

  async alarm(row, tenant, sample) {
    const now = this.now();
    const opened = !row.incidentOpen;
    if (opened) {
      row.incidentOpen = true;
      row.incidentId = randomUUID();
      row.openedAt = now;
      row.workPosted = false;
      row.recoveryNote = false;
      row.recoveryPosted = false;
      row.rootPostId = null;
      row.lastAlertAt = null;
    }
    const agent = sample.agent || this.agentFor(tenant);
    const due =
      opened ||
      row.lastAlertAt == null ||
      now - row.lastAlertAt >= this.config.reminderSeconds * 1000;
    let action = 'open';
    if (due) {
      const posted = await this.deliver(
        row,
        heartbeatAlertText({
          phase: opened ? 'open' : 'reminder',
          slug: tenant.slug,
          agent,
          code: sample.code || row.lastCode,
          error: sample.error || row.lastError,
          failures: row.consecutiveFailures,
          incidentId: row.incidentId,
          mentions: this.config.mentions,
        }),
        { thread: !opened },
      );
      if (posted.ok) {
        row.lastAlertAt = now;
        if (opened && posted.postId) row.rootPostId = posted.postId;
        action = opened ? 'alerted' : 'reminded';
        await this.record(
          tenant.slug,
          opened ? 'agent.heartbeat.alerted' : 'agent.heartbeat.reminded',
          row,
          agent,
        );
      }
    }
    // One agent.unavailable wake per incident. Later passes call this only to
    // retry an enqueue that was refused. A reminder post does not add an event.
    if (!row.workPosted)
      row.workPosted = await this.enqueueWork(row, tenant, agent, 'agent.unavailable');
    return action;
  }

  async recover(row, tenant, agent) {
    if (!row.recoveryNote) {
      const posted = await this.deliver(
        row,
        heartbeatAlertText({
          phase: 'recovery',
          slug: tenant.slug,
          agent,
          code: 'ok',
          incidentId: row.incidentId,
          failures: 0,
          mentions: this.config.mentions,
        }),
        { thread: true },
      );
      if (!posted.ok) return false;
      row.recoveryNote = true;
    }
    // Default off. The recovery note is already in the thread; queueing
    // agent.recovered wakes the assistant with nothing left to do.
    if (this.config.wakeOnRecovery && !row.recoveryPosted) {
      row.recoveryPosted = await this.enqueueWork(row, tenant, agent, 'agent.recovered');
      if (!row.recoveryPosted) return false;
    }
    await this.record(tenant.slug, 'agent.heartbeat.recovered', row, agent);
    row.incidentOpen = false;
    row.incidentId = null;
    row.openedAt = null;
    row.rootPostId = null;
    row.lastAlertAt = null;
    row.workPosted = false;
    row.recoveryNote = false;
    row.recoveryPosted = false;
    row.consecutiveFailures = 0;
    row.lastError = null;
    return true;
  }

  async deliver(row, message, { thread }) {
    if (!this.notifier?.enabled) {
      log.warn('agent heartbeat alert not posted', { slug: row.slug, reason: 'notifier disabled' });
      return { ok: true, skipped: true };
    }
    if (thread && row.rootPostId && typeof this.notifier.postToRoot === 'function') {
      const threaded = await this.notifier.postToRoot(row.rootPostId, message);
      if (threaded?.ok) return threaded;
    }
    if (typeof this.notifier.post !== 'function')
      return { ok: false, reason: 'notifier has no post' };
    return this.notifier.post(message, { agent_heartbeat: true });
  }

  async enqueueWork(row, tenant, agent, event) {
    if (!this.queue?.enqueue) return true;
    const postId = `event:agent-heartbeat:${tenant.slug}:${row.incidentId}:${event === 'agent.recovered' ? 'recovered' : 'down'}`;
    const origin =
      row.rootPostId && /^[a-z0-9]{8,32}$/.test(row.rootPostId) ? { rootId: row.rootPostId } : null;
    try {
      const result = await this.queue.enqueue({
        id: randomUUID(),
        postId,
        rule: this.config.rule,
        mention: this.config.rule,
        rootId: origin?.rootId || postId,
        rootResolved: Boolean(origin),
        channelId: 'heartbeat',
        channelName: this.config.channel,
        userId: 'control-api',
        userName: 'agent-heartbeat',
        text: '',
        textTruncated: false,
        createdAt: new Date(this.now()).toISOString(),
        mode: 'responders',
        kind: 'event',
        caps: {
          event,
          slug: tenant.slug,
          agent,
          incidentId: row.incidentId,
          code: event === 'agent.recovered' ? 'ok' : row.lastCode,
          origin,
          merged: 1,
          eventIds: [postId],
          rule: this.config.rule,
        },
      });
      if (result?.status === 'full') return false;
      return true;
    } catch (err) {
      log.warn('agent heartbeat work event failed', { slug: tenant.slug, error: err.message });
      return false;
    }
  }

  async record(slug, event, row, agent) {
    if (!this.audit?.append) return;
    try {
      await this.audit.append({
        slug,
        event,
        actor: 'agent-heartbeat',
        subject: row.incidentId || slug,
        data: {
          agent,
          code: row.lastCode,
          incidentId: row.incidentId,
          consecutiveFailures: row.consecutiveFailures,
        },
      });
    } catch (err) {
      log.warn('agent heartbeat audit failed', { slug, error: err.message });
    }
  }
}
