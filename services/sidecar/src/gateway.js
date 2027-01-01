// Local gateway (OpenClaw) interaction. The sidecar shares the pod: HTTP on
// 127.0.0.1:<port>, the gateway's WebSocket RPC on the same port, and (with
// shareProcessNamespace) the gateway's PID.
//
// Restart mechanism (v1): SIGUSR1 to the gateway process. OpenClaw 2026.9.5
// treats an external SIGUSR1 as a restart request and performs its own drain.
// The sidecar adds an outer idle gate (waitForIdle): it asks the gateway's RPC
// for sessions with a live controller (sessions.list -> hasActiveRun / activeRunIds)
// and for running tasks (status -> tasks.byStatus) and waits until both are zero,
// bounded by a deadline (directive params.idleWaitSeconds, default from env).
// If the RPC is unavailable the gate degrades to health-only and says so.
//
// Bounded turns (run-turn, plan C21) use the same RPC: the `agent` method with `deliver: false`
// (one opt-in RESULT turn may deliver, ADR-019), the message tool disabled, a run timeout and a
// sidecar deadline (GatewayRpc.runTurn). A turn that names a parked session (TK02) first checks
// it still exists (GatewayRpc.sessionExists).
//
// Fallback mechanism: restart.mode=pod-delete deletes the pod through the API.

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import {
  createDrainDiagnosticDeduper,
  extractRpcTaskRows,
  readPersistedTaskSnapshot,
  resolveInstanceStartedAt,
  summarizeDrainTasks,
} from './drain-tasks.js';
import { log } from './log.js';
import { normalizeOpenclawVersion, readGatewayVersionStamp } from './openclaw-version.js';

// A bounded turn needs operator.write for the `agent` method and operator.admin for the run's
// provider/model override (the gateway's resolveAllowModelOverrideFromClient); `openclaw agent
// --model` asks for the same admin scope on the same loopback backend identity. The connection
// lives for one turn and calls only `agent`, `agent.wait` and `chat.abort`.
export const TURN_SCOPES = Object.freeze(['operator.write', 'operator.admin']);

// OpenClaw 2026.9.5: resolveAgentTurnRunObserver registers tool-event recipients only when the
// connect frame's caps include GatewayClientCaps.TOOL_EVENTS. Requested only by runTurn when an
// onEvent observer is provided (verify-turn); not an exec-approval or admin grant.
export const TOOL_EVENTS_CAP = 'tool-events';

// A channel send (hub-notice, plan HA08) is the gateway `send` method (`message.action` refuses action send for msteams), which the 2026.9.5 method-scope
// table puts under operator.write (the same as `send`). No admin: senderIsOwner and model overrides are not needed.
export const MESSAGE_SCOPES = Object.freeze(['operator.write']);

const PER_TURN_TOOL_ALLOWLIST_UNSUPPORTED = Object.freeze({
  supported: false,
  reason: 'installed gateway does not enforce a per-turn tool allowlist',
});

/**
 * Capability check for per-turn tool allowlist enforcement on the gateway `agent` RPC.
 * Pinned openclaw@2026.10.35 (and lower bound 2026.9.5) AgentParamsSchema is a closed object
 * (`additionalProperties: false`) with no per-turn tool allowlist field, and no in-repo gateway
 * patch adds one. Reports unsupported in production; 'gateway-per-turn' enforcement is reserved
 * for future gateway support.
 */
export function gatewayPerTurnToolAllowlistCapability() {
  return PER_TURN_TOOL_ALLOWLIST_UNSUPPORTED;
}

/**
 * One-shot WebSocket RPC client for the OpenClaw gateway protocol v4
 * (connect challenge -> connect -> requests). Loopback backend clients
 * (client.id gateway-client, mode backend) need no device identity.
 */
export class GatewayRpc {
  constructor({
    url,
    token,
    timeoutMs = 8000,
    WebSocketImpl = globalThis.WebSocket,
    clientVersion = '0.0.0-sidecar',
    stateDir = '',
    stateDbPath = '',
    gatewayVersionFile = '',
    procRoot = '/proc',
    readTaskRegistry = null,
    findGatewayPid = null,
    now = Date.now,
  }) {
    this.url = url.replace(/^http/, 'ws');
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.WebSocket = WebSocketImpl;
    this.clientVersion = clientVersion;
    this.stateDir = stateDir;
    this.stateDbPath = stateDbPath;
    this.gatewayVersionFile = gatewayVersionFile;
    this.procRoot = procRoot;
    this.readTaskRegistry = readTaskRegistry;
    this.findGatewayPid = findGatewayPid;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.token && this.WebSocket);
  }

  /**
   * Open, connect, run `fn(call)`, close. `scopes` is what the connect frame asks for (the loopback
   * shared-token backend path keeps requested scopes); `lifetimeMs` bounds the whole session.
   * `call(method, params, { expectFinal, timeoutMs, onAccepted })`: with expectFinal the first
   * `status: "accepted"` response is reported to onAccepted and the call resolves on the final
   * response for the same request id (the gateway `agent` method answers twice); timeoutMs null
   * leaves the call to the session lifetime.
   *
   * `onEvent(frame)` receives every event frame other than `connect.challenge` (long-lived sessions,
   * see longSession). Optional `caps` is included on the connect frame when non-empty (OpenClaw
   * registers tool-event observers only for TOOL_EVENTS). When the socket closes or errors, or the
   * lifetime passes, every pending call rejects with that error, so `fn` unwinds instead of waiting
   * on a dead connection.
   */
  async session(
    fn,
    {
      scopes = ['operator.read'],
      lifetimeMs = this.timeoutMs * 3,
      onEvent = null,
      caps = null,
    } = {},
  ) {
    if (!this.enabled) throw new Error('gateway rpc disabled (no token or WebSocket)');
    const ws = new this.WebSocket(this.url);
    const pending = new Map();
    let connected = false;
    let settle;
    const done = new Promise((res, rej) => {
      settle = { res, rej };
    });
    let failure = null;
    const failAll = (err) => {
      failure = failure || err;
      for (const [id, p] of pending) {
        pending.delete(id);
        p.rej(err);
      }
      settle.rej(err);
    };
    const timer = setTimeout(() => failAll(new Error('gateway rpc timeout')), lifetimeMs);
    const call = (
      method,
      params = {},
      { expectFinal = false, timeoutMs = this.timeoutMs, onAccepted = null } = {},
    ) =>
      new Promise((res, rej) => {
        if (failure) return rej(failure);
        const id = randomUUID();
        pending.set(id, { res, rej, expectFinal, onAccepted });
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
        if (timeoutMs !== null) {
          setTimeout(() => {
            if (pending.delete(id)) rej(new Error(`gateway rpc ${method} timeout`));
          }, timeoutMs).unref?.();
        }
      });
    const connect = async () => {
      if (connected) return;
      connected = true;
      try {
        const hello = await call('connect', {
          minProtocol: 4,
          maxProtocol: 4,
          client: {
            id: 'gateway-client',
            mode: 'backend',
            version: this.clientVersion,
            platform: 'linux',
            displayName: 'axle-sidecar',
          },
          role: 'operator',
          scopes,
          ...(Array.isArray(caps) && caps.length ? { caps } : {}),
          auth: { token: this.token },
        });
        settle.res(await fn(call, hello));
      } catch (err) {
        settle.rej(err);
      }
    };
    ws.onmessage = (m) => {
      let f;
      try {
        f = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8'));
      } catch {
        return;
      }
      if (f.type === 'event') {
        if (f.event === 'connect.challenge') connect();
        else if (onEvent) {
          try {
            onEvent(f);
          } catch {
            /* observer only */
          }
        }
        return;
      }
      if (f.type === 'res') {
        const p = pending.get(f.id);
        if (!p) return;
        if (f.ok && p.expectFinal && f.payload?.status === 'accepted') {
          try {
            p.onAccepted?.(f.payload);
          } catch {
            /* observer only */
          }
          return;
        }
        pending.delete(f.id);
        if (f.ok) p.res(f.payload);
        else {
          const e = new Error(f.error?.message || 'gateway rpc error');
          e.code = f.error?.code;
          e.payload = f.payload;
          p.rej(e);
        }
      }
    };
    ws.onopen = () => setTimeout(connect, 1500).unref?.();
    ws.onerror = () => failAll(new Error('gateway websocket error'));
    ws.onclose = () => failAll(new Error('gateway websocket closed'));
    try {
      return await done;
    } finally {
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* closed */
      }
    }
  }

  /**
   * Long-lived session (model-auth lane): the caller states the lifetime explicitly, may observe
   * event frames, and keeps request/response correlation by id across many calls (a wizard is
   * driven over one connection because the gateway binds the login session to it; closing the
   * socket cancels the login). Same connect handshake as session().
   */
  async longSession(fn, { scopes, lifetimeMs, onEvent = null }) {
    if (!Array.isArray(scopes) || !scopes.length)
      throw new Error('longSession needs explicit scopes');
    if (!Number.isFinite(lifetimeMs) || lifetimeMs <= 0)
      throw new Error('longSession needs an explicit lifetimeMs');
    return this.session(fn, { scopes, lifetimeMs, onEvent });
  }

  /**
   * One bounded agent turn over the gateway `agent` method (the endpoint `openclaw agent` itself
   * calls): accepted -> final on one request id. `waitMs` is the sidecar's own deadline on top of
   * the run's `timeout`; past it the run is aborted with `chat.abort` (sessionKey + runId) and
   * `{ deadline: true }` comes back. A duplicate idempotency key answers `in_flight`; the turn is
   * then awaited with `agent.wait` for the remaining time instead of being started twice.
   * Resolves `{ accepted, payload }` (payload = the final gateway response) or `{ deadline, accepted,
   * abort }`; a gateway error rejects with `err.accepted` set when the run had been accepted.
   */
  async runTurn({
    params,
    waitMs,
    onAccepted = null,
    onEvent = null,
    scopes = TURN_SCOPES,
    signal = null,
  }) {
    const DEADLINE = Symbol('deadline');
    const ABORTED = Symbol('aborted');
    if (signal?.aborted)
      return { aborted: true, accepted: null, abort: { ok: true, aborted: false } };
    return this.session(
      async (call) => {
        const started = Date.now();
        let accepted = null;
        let timer;
        const deadline = new Promise((res) => {
          timer = setTimeout(() => res(DEADLINE), waitMs);
        });
        let onAbort = null;
        const aborted = signal
          ? new Promise((res) => {
              if (signal.aborted) return res(ABORTED);
              onAbort = () => res(ABORTED);
              signal.addEventListener('abort', onAbort, { once: true });
            })
          : null;
        const race = (p) =>
          Promise.race([
            p.then(
              (payload) => ({ payload }),
              (err) => ({ err }),
            ),
            deadline,
            ...(aborted ? [aborted] : []),
          ]);
        const abort = async () => {
          const runId = accepted?.runId || params.idempotencyKey;
          try {
            const r = await call('chat.abort', {
              sessionKey: accepted?.sessionKey || params.sessionKey,
              runId,
              ...(accepted?.agentId ? { agentId: accepted.agentId } : {}),
            });
            return { ok: true, runId, aborted: r?.aborted ?? null };
          } catch (err) {
            return { ok: false, runId, error: err.message };
          }
        };
        try {
          let r = await race(
            call('agent', params, {
              expectFinal: true,
              timeoutMs: null,
              onAccepted: (p) => {
                accepted = p;
                onAccepted?.(p);
              },
            }),
          );
          if (r === ABORTED) return { aborted: true, accepted, abort: await abort() };
          if (r === DEADLINE) return { deadline: true, accepted, abort: await abort() };
          if (r.err) {
            r.err.accepted = accepted;
            throw r.err;
          }
          if (r.payload?.status === 'in_flight') {
            accepted = accepted || {
              runId: r.payload.runId || params.idempotencyKey,
              sessionKey: params.sessionKey,
              duplicate: true,
            };
            const left = Math.max(1000, waitMs - (Date.now() - started));
            r = await race(
              call('agent.wait', { runId: accepted.runId, timeoutMs: left }, { timeoutMs: null }),
            );
            if (r === ABORTED) return { aborted: true, accepted, abort: await abort() };
            if (r === DEADLINE) return { deadline: true, accepted, abort: await abort() };
            if (r.err) {
              r.err.accepted = accepted;
              throw r.err;
            }
            if (r.payload?.status === 'timeout' || r.payload?.status === 'pending')
              return { deadline: true, accepted, abort: await abort() };
            return { accepted, payload: { ...r.payload, waited: true } };
          }
          return { accepted, payload: r.payload };
        } finally {
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        }
      },
      {
        scopes,
        lifetimeMs: waitMs + 30_000,
        onEvent,
        ...(typeof onEvent === 'function' ? { caps: [TOOL_EVENTS_CAP] } : {}),
      },
    );
  }

  /**
   * One `send` request (OpenClaw 2026.9.5 SendParamsSchema: { to, message, channel, accountId?, idempotencyKey, ... },
   * operator.write) on a write-scoped loopback session. With no agent runtime identity the gateway sends as the
   * channel's own bot account. The gateway dedupes on idempotencyKey, so a re-dispatched directive does not post twice.
   */
  async channelSend(params, { timeoutMs = 30_000 } = {}) {
    return this.session((call) => call('send', params, { timeoutMs }), {
      scopes: MESSAGE_SCOPES,
      lifetimeMs: timeoutMs + 10_000,
    });
  }

  /**
   * Whether the gateway's session store holds `key` for `agentId` (run-turn session override,
   * tickets plan TK02). Read-only: `sessions.list` filtered by agent and searched by the key, then an
   * exact (case-insensitive, as the gateway canonicalises keys) match on `key`; `sessions.resolve`
   * would also answer but can migrate a legacy store key as a side effect. Rejects on RPC failure.
   */
  /** Channel sessions for one agent (`sessions.list`). Rows are the gateway's own objects. */
  async listSessions(agentId) {
    return this.session(
      async (call) => {
        const list = await call('sessions.list', { agentId, limit: 200 });
        return Array.isArray(list?.sessions) ? list.sessions : [];
      },
      { lifetimeMs: 20_000 },
    );
  }

  /** tools.effective for one existing session. Rejects when the gateway has no such session. */
  async toolsEffective(sessionKey, agentId) {
    return this.session(
      async (call) =>
        call(
          'tools.effective',
          { sessionKey, ...(agentId ? { agentId } : {}) },
          { timeoutMs: 20_000 },
        ),
      { lifetimeMs: 25_000 },
    );
  }

  async sessionExists(key, agentId) {
    const activity = await this.sessionActivity(key, agentId);
    return activity === 'idle' || activity === 'active';
  }

  /**
   * `missing` when the gateway has no such session, `active` when a turn is
   * already in flight on it, `idle` when it exists and can take a RESULT post.
   */
  async sessionActivity(key, agentId) {
    return this.session(async (call) => {
      const list = await call('sessions.list', { agentId, search: key, limit: 50 });
      const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
      const want = key.toLowerCase();
      const row = sessions.find((s) => typeof s?.key === 'string' && s.key.toLowerCase() === want);
      if (!row) return 'missing';
      return row.hasActiveRun === true ? 'active' : 'idle';
    });
  }

  /**
   * True when main has a session in this chat conversation, which proves the spoke's one bot is in it and has
   * received a message there. A runtime specialist's channel is bound only after this (runtime-specialists-plan
   * D10). Keys look like `agent:main:<provider>:<kind>:<peer id>[:thread:...]`; ids are compared lower-case.
   */
  async channelSeen(provider, peerId) {
    const want = String(peerId || '').toLowerCase();
    const marker = `:${String(provider || '').toLowerCase()}:`;
    if (!want || marker === '::') return false;
    return this.session(
      async (call) => {
        const list = await call('sessions.list', { agentId: 'main', search: peerId, limit: 50 });
        const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
        return sessions.some((s) => {
          const key = typeof s?.key === 'string' ? s.key.toLowerCase() : '';
          const at = key.indexOf(marker);
          if (at < 0) return false;
          const rest = key.slice(at + marker.length).split(':');
          // <kind>:<peer id...>; a Teams id itself contains ':' (19:...@thread.tacv2), so rejoin and match the prefix.
          const peer = rest.slice(1).join(':');
          return peer === want || peer.startsWith(`${want}:`);
        });
      },
      { lifetimeMs: 20_000 },
    );
  }

  /**
   * Read task counts/rows from `status` (falling back to the read-only state
   * SQLite task registry when `status` carries no row list) and classify stale
   * rows from earlier gateway instances out of the live drain count.
   */
  async readDrainSummary(call, hello, sessions) {
    let st = null;
    try {
      st = await call('status', {});
    } catch {
      /* status optional */
    }
    const rawRunning = Number(st?.tasks?.byStatus?.running);
    const rawQueued = Number(st?.tasks?.byStatus?.queued);
    const reportedRunning = Number.isFinite(rawRunning) && rawRunning > 0 ? rawRunning : 0;
    const reportedQueued = Number.isFinite(rawQueued) && rawQueued > 0 ? rawQueued : 0;
    const reportedTotal = reportedRunning + reportedQueued;
    const rpcTasks = extractRpcTaskRows(st, sessions);
    const shouldReadPersisted =
      reportedTotal > 0 &&
      (rpcTasks === null || rpcTasks.length === 0) &&
      Boolean(this.readTaskRegistry || this.stateDbPath || this.stateDir);
    let persisted = null;
    let registryUnavailableReason = null;
    if (shouldReadPersisted) {
      const result = this.readTaskRegistry
        ? await this.readTaskRegistry({ sessions })
        : await readPersistedTaskSnapshot({
            stateDir: this.stateDir,
            stateDbPath: this.stateDbPath,
            sessions,
          });
      if (result && typeof result === 'object') {
        persisted = result;
        if (result.tasks === null && typeof result.reason === 'string') {
          registryUnavailableReason = result.reason;
        }
      }
    }
    const usedPersisted =
      shouldReadPersisted &&
      !(rpcTasks !== null && rpcTasks.length > 0) &&
      Array.isArray(persisted?.tasks);
    const taskRows =
      rpcTasks !== null && (rpcTasks.length > 0 || reportedTotal === 0)
        ? rpcTasks
        : usedPersisted
          ? persisted.tasks
          : (rpcTasks ?? []);
    const nowMs = this.now();
    let versionStamp = null;
    if (this.gatewayVersionFile && (taskRows.length > 0 || reportedTotal > 0)) {
      const gatewayPid = this.findGatewayPid ? await this.findGatewayPid().catch(() => null) : null;
      versionStamp = await readGatewayVersionStamp(this.gatewayVersionFile, {
        procRoot: this.procRoot,
        gatewayPid,
      });
    }
    const instanceStartedAt = resolveInstanceStartedAt({
      statusPayload: st,
      helloPayload: hello,
      bootStartedAt: persisted?.instanceStartedAt ?? null,
      versionStamp,
      nowMs,
    });
    return summarizeDrainTasks({
      tasks: taskRows,
      instanceStartedAt,
      reportedRunning,
      reportedQueued,
      registryUnavailableReason,
      tasksFromPersisted: usedPersisted,
      nowMs,
    });
  }

  /** { activeRuns, runningTasks, queuedTasks, drainCount, staleTasks, sessions } from sessions.list + status. */
  async activity() {
    return this.session(async (call, hello) => {
      const list = await call('sessions.list', { activeMinutes: 60, limit: 200 });
      const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
      const active = sessions.filter((s) => sessionHasLiveRun(s));
      const summary = await this.readDrainSummary(call, hello, sessions);
      return {
        activeRuns: active.length,
        activeKeys: active.map((s) => s.key),
        runningTasks: summary.runningTasks,
        queuedTasks: summary.queuedTasks,
        reportedRunningTasks: summary.reportedRunning,
        reportedQueuedTasks: summary.reportedQueued,
        drainCount: summary.drainCount,
        staleTasks: summary.staleTasks,
        staleTaskIds: summary.staleTaskIds,
        staleTasksOnly: summary.staleOnly,
        drainDiagnostic: summary.diagnostic,
        unclassifiedDiagnostic: summary.unclassifiedDiagnostic,
        sessions: sessions.length,
      };
    });
  }

  /**
   * Sessions, classified task counters, and cron jobs for the idle view. Same
   * reads as activity() plus cron.list. The caller decides idle; this method
   * only fetches and classifies.
   */
  async idleSnapshot() {
    return this.session(async (call, hello) => {
      const list = await call('sessions.list', { activeMinutes: 60, limit: 200 });
      const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
      const summary = await this.readDrainSummary(call, hello, sessions);
      const tasks = {
        running: summary.runningTasks,
        queued: summary.queuedTasks,
        reportedRunning: summary.reportedRunning,
        reportedQueued: summary.reportedQueued,
        drainCount: summary.drainCount,
        staleTasks: summary.staleTasks,
        staleTaskIds: summary.staleTaskIds,
        staleOnly: summary.staleOnly,
        diagnostic: summary.diagnostic,
        unclassifiedDiagnostic: summary.unclassifiedDiagnostic,
      };
      let crons = [];
      try {
        const listed = await call('cron.list', {});
        crons = Array.isArray(listed?.jobs) ? listed.jobs : Array.isArray(listed) ? listed : [];
      } catch {
        /* cron optional; nextCronAt stays null */
      }
      return { sessions, tasks, crons };
    });
  }

  /**
   * Agents in the running gateway's roster. `agents.list` reflects hybrid hot
   * reloads within seconds (live finding 2026-09-21); `health.agents` keeps the
   * boot-time roster and is only a fallback when agents.list is unavailable.
   */
  async agents() {
    return this.session(async (call) => {
      try {
        const l = await call('agents.list', {});
        if (Array.isArray(l?.agents))
          return l.agents.map((a) => ({ id: a.id, name: a.name, source: 'agents.list' }));
      } catch {
        /* fall back */
      }
      const h = await call('health', {});
      return (h?.agents || []).map((a) => ({ id: a.agentId, name: a.name, source: 'health' }));
    });
  }

  /**
   * Read-only runtime version from the live gateway handshake (`hello-ok` `server.version`),
   * falling back to `status` version fields if `hello-ok` omits `server.version`. Never falls back
   * to chart metadata.
   */
  async serverInfo() {
    return this.session(async (call, hello) => {
      const server = hello?.server && typeof hello.server === 'object' ? hello.server : {};
      let version =
        normalizeOpenclawVersion(server.version) ||
        normalizeOpenclawVersion(hello?.version) ||
        null;
      let source = version ? 'gateway-rpc' : null;
      if (!version) {
        try {
          const st = await call('status', {});
          version =
            normalizeOpenclawVersion(st?.server?.version) ||
            normalizeOpenclawVersion(st?.runtime?.version) ||
            normalizeOpenclawVersion(st?.openclawVersion) ||
            normalizeOpenclawVersion(st?.version) ||
            null;
          if (version) source = 'gateway-rpc';
        } catch {
          /* status optional */
        }
      }
      return {
        version,
        source,
        protocol: typeof hello?.protocol === 'number' ? hello.protocol : null,
        connId: typeof server.connId === 'string' ? server.connId : null,
      };
    });
  }
}

/**
 * A session row is a live turn only when the gateway reports a live controller.
 *
 * OpenClaw 2026.9.5 `projectGatewaySessionActiveRun` sets `hasActiveRun` from the
 * in-memory abort controller and otherwise keeps the stored `status`. A row killed
 * mid-run (pod roll, aborted turn) stays `status: "running"` with `hasActiveRun`
 * false or omitted. Cron rows (`agent:<id>:cron:<job>`) and compaction rewrites
 * refresh `updatedAt` inside the `activeMinutes` window, so that stored flag never
 * ages out. Counting it made the idle gate look busy forever. `activeMinutes` is
 * recency, not liveness, and the session count is not a busy signal.
 * `activeOnly` is not a 2026.9.5 sessions.list parameter.
 */
export function sessionHasLiveRun(session) {
  if (!session || typeof session !== 'object') return false;
  if (session.hasActiveRun === true) return true;
  if (session.hasActiveRun === false) return false;
  return Array.isArray(session.activeRunIds) && session.activeRunIds.length > 0;
}

function asList(value) {
  return Array.isArray(value) ? value : [];
}

function pluginIds(plugins) {
  const list = Array.isArray(plugins) ? plugins : asList(plugins?.loaded);
  return list.map((p) => (typeof p === 'string' ? p : p?.id || p?.name)).filter(Boolean);
}

/** Stable facts from the gateway health/cron RPCs. Missing shapes become empty lists, never a throw. */
export function summarizeSurface(health, agents, crons) {
  const plugins = pluginIds(health?.plugins);
  const channels = [];
  const rawChannels = health?.channels;
  if (rawChannels && typeof rawChannels === 'object' && !Array.isArray(rawChannels)) {
    for (const [channel, value] of Object.entries(rawChannels)) {
      const accounts = Array.isArray(value)
        ? value
        : asList(value?.accounts).length
          ? value.accounts
          : [value];
      for (const account of asList(accounts)) {
        if (!account || typeof account !== 'object') continue;
        const connected =
          account.connected === true ||
          account.running === true ||
          account.status === 'connected' ||
          account.status === 'running';
        channels.push({
          channel,
          account: account.accountId || account.id || account.name || null,
          connected,
        });
      }
    }
  }
  const jobs = asList(crons?.jobs || crons);
  const cron = jobs
    .map((job) => ({
      id: job?.id || job?.name || null,
      consecutiveErrors: Number(job?.state?.consecutiveErrors ?? job?.consecutiveErrors ?? 0) || 0,
    }))
    .filter((job) => job.id);
  return {
    agents: asList(agents)
      .map((a) => ({ id: a?.id || a?.agentId || null, name: a?.name || null }))
      .filter((a) => a.id),
    plugins,
    channels,
    cron,
  };
}

export const DEFAULT_GATEWAY_PROCESS_MATCH = 'openclaw gateway';

const GATEWAY_WRAPPER_ARGV0 = /(^|\/)(tini|sh|bash|dash|ash)$/;

/** True when argv[0] is a PID-1 wrapper or shell (e.g. the boot-sync wait shell or tini). */
export function isGatewayWrapperArgv0(bin) {
  return typeof bin === 'string' && GATEWAY_WRAPPER_ARGV0.test(bin);
}

/** True when argv is the OpenClaw gateway process rather than a waiter script or helper CLI. */
export function isOpenClawGatewayArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const [bin, ...rest] = argv;
  if (isGatewayWrapperArgv0(bin)) return false;
  if (/(^|\/)openclaw-gateway$/.test(bin)) return true;
  const isOpenClaw = /(^|\/)openclaw$/.test(bin) || bin.endsWith('openclaw.mjs');
  const nodeRunsOpenClaw =
    /(^|\/)node$/.test(bin) &&
    rest.some((arg) => arg.endsWith('openclaw.mjs') || /(^|\/)openclaw$/.test(arg));
  if (!isOpenClaw && !nodeRunsOpenClaw) return false;
  return rest.includes('gateway') || (isOpenClaw && rest.length === 0);
}

/**
 * Match a /proc/<pid>/cmdline argv array against AXLE_GATEWAY_PROCESS_MATCH.
 * Always skips shell and tini wrappers so the boot-stamp wait script (whose
 * text contains `openclaw gateway`) is never treated as the running gateway.
 */
export function matchesGatewayArgv(argv, processMatch = DEFAULT_GATEWAY_PROCESS_MATCH) {
  if (!Array.isArray(argv) || argv.length === 0 || isGatewayWrapperArgv0(argv[0])) return false;
  const tokens = String(processMatch ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const joined = argv.join(' ');
  if (!tokens.every((token) => joined.includes(token))) return false;
  if (tokens.join(' ') === DEFAULT_GATEWAY_PROCESS_MATCH) return isOpenClawGatewayArgv(argv);
  return true;
}

export class Gateway {
  constructor({
    url,
    processMatch = DEFAULT_GATEWAY_PROCESS_MATCH,
    fetchImpl = fetch,
    procRoot = '/proc',
    rpc = null,
  }) {
    this.url = url;
    this.processMatch = processMatch ?? DEFAULT_GATEWAY_PROCESS_MATCH;
    this.fetch = fetchImpl;
    this.procRoot = procRoot;
    this.rpc = rpc;
  }

  async probe(path, timeoutMs = 3000) {
    try {
      const res = await this.fetch(`${this.url}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { ok: res.ok, status: res.status, body };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        error: err.name === 'TimeoutError' ? 'timeout' : err.code || err.message,
      };
    }
  }

  /** "ok" | "degraded" | "down" from /healthz and /readyz. */
  async health() {
    const [live, ready] = await Promise.all([this.probe('/healthz'), this.probe('/readyz')]);
    let health = 'down';
    if (live.ok && ready.ok) health = 'ok';
    else if (live.ok) health = 'degraded';
    return { health, live, ready };
  }

  async findPid() {
    let entries;
    try {
      entries = await fs.readdir(this.procRoot);
    } catch {
      return null;
    }
    for (const e of entries) {
      if (!/^\d+$/.test(e) || Number(e) === process.pid) continue;
      let cmd;
      try {
        cmd = (await fs.readFile(`${this.procRoot}/${e}/cmdline`, 'utf8'))
          .split('\0')
          .filter(Boolean);
      } catch {
        continue;
      }
      if (matchesGatewayArgv(cmd, this.processMatch)) return Number(e);
    }
    return null;
  }

  /**
   * Session-aware idle gate. Polls the gateway RPC until no session has an
   * active run and no task is running/queued, or the deadline passes
   * (idleWaitSeconds). Returns what it saw so the directive result explains
   * whether the restart went ahead idle or on deadline.
   */
  async waitForIdle({
    idleWaitSeconds,
    pollMs = 5000,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    logger = log,
    diagnosticDeduper = createDrainDiagnosticDeduper(),
  }) {
    const started = now();
    const deadline = started + Math.max(0, idleWaitSeconds) * 1000;
    let last = await this.health();
    let rpcError = null;
    let polls = 0;
    let lastActivity = null;
    for (;;) {
      polls++;
      if (last.health !== 'down' && this.rpc?.enabled) {
        try {
          lastActivity = await this.rpc.activity();
          rpcError = null;
          const blockingTasks =
            typeof lastActivity.drainCount === 'number'
              ? lastActivity.drainCount
              : (Number(lastActivity.runningTasks) || 0) + (Number(lastActivity.queuedTasks) || 0);
          diagnosticDeduper.emit(
            {
              diagnostic: lastActivity.drainDiagnostic,
              unclassifiedDiagnostic: lastActivity.unclassifiedDiagnostic,
              drainCount: blockingTasks,
              staleOnly: Boolean(lastActivity.staleTasksOnly),
            },
            { logger, context: 'wait-for-idle' },
          );
          if (lastActivity.activeRuns === 0 && blockingTasks === 0) {
            return {
              idle: true,
              source: 'sessions.list',
              health: last.health,
              waitedMs: now() - started,
              polls,
              activity: lastActivity,
              ...(lastActivity.drainDiagnostic ? { diagnostic: lastActivity.drainDiagnostic } : {}),
              ...(lastActivity.unclassifiedDiagnostic
                ? { unclassifiedDiagnostic: lastActivity.unclassifiedDiagnostic }
                : {}),
            };
          }
        } catch (err) {
          rpcError = err.message;
        }
      } else if (last.health !== 'down' && !this.rpc?.enabled) {
        return {
          idle: true,
          source: 'health-only',
          health: last.health,
          waitedMs: now() - started,
          polls,
          note: 'gateway rpc not configured',
        };
      }
      if (now() >= deadline) break;
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      last = await this.health();
    }
    if (rpcError)
      return {
        idle: last.health !== 'down',
        source: 'health-only',
        health: last.health,
        waitedMs: now() - started,
        polls,
        rpcError,
      };
    return {
      idle: false,
      source: 'sessions.list',
      health: last.health,
      waitedMs: now() - started,
      polls,
      activity: lastActivity,
      timedOut: true,
      ...(lastActivity?.drainDiagnostic ? { diagnostic: lastActivity.drainDiagnostic } : {}),
      ...(lastActivity?.unclassifiedDiagnostic
        ? { unclassifiedDiagnostic: lastActivity.unclassifiedDiagnostic }
        : {}),
    };
  }

  async signalRestart(pid, signal = 'SIGUSR1') {
    process.kill(pid, signal);
  }

  /** Wait until /healthz answers again (or timeout). */
  async waitHealthy({
    timeoutSeconds,
    pollMs = 2000,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }) {
    const deadline = now() + timeoutSeconds * 1000;
    let sawDown = false;
    while (now() < deadline) {
      const h = await this.health();
      if (h.health === 'down') sawDown = true;
      else if (h.health === 'ok') return { healthy: true, sawDown };
      await sleep(pollMs);
    }
    return { healthy: false, sawDown };
  }

  /** Roster, plugins, channels and cron error counts from the gateway RPC. Never throws. */
  async surface() {
    const empty = { agents: [], plugins: [], channels: [], cron: [] };
    if (!this.rpc?.enabled) return { ...empty, error: 'gateway rpc disabled' };
    try {
      return await this.rpc.session(async (call) => {
        let agents = [];
        try {
          const listed = await call('agents.list', {});
          agents = Array.isArray(listed?.agents) ? listed.agents : [];
        } catch {
          /* health fallback below */
        }
        let health = {};
        try {
          health = (await call('health', {})) || {};
        } catch {
          health = {};
        }
        if (!agents.length) agents = asList(health?.agents);
        let crons = [];
        try {
          crons = (await call('cron.list', {})) || [];
        } catch {
          crons = [];
        }
        return summarizeSurface(health, agents, crons);
      });
    } catch (err) {
      return { ...empty, error: err.message };
    }
  }
}
