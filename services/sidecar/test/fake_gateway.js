// In-process test double for the OpenClaw gateway WebSocket RPC (protocol 4), shaped on
// OpenClaw 2026.9.5: `connect.challenge` event, `connect` request with shared-token auth, and the
// `agent` method answering twice on one request id (`status: "accepted"`, then the final
// `{ runId, status, summary, result: { payloads, meta } }`), plus `agent.wait`, `chat.abort` and
// `sessions.list` (stored `sessions` plus active runs, filtered by agentId and search), and `send`
// (operator.write; answers `messageAction(params)` -> { payload } | { error }, default a Teams-shaped send result).
// Pass `FakeGateway.socketClass()` as GatewayRpc's WebSocketImpl; every frame the client sends is
// recorded in `requests`.

export class FakeGateway {
  constructor({
    token = 'gw-token',
    agents = ['main', 'reviewer', 'owner-persona'],
    runMs = 5,
    final = null,
    onAgent = null,
    validateAgent = null,
    sessions = [],
    sessionsListError = null,
    messageAction = null,
    toolsEffective = null,
    toolEvents = null,
    crons = [],
    taskCounts = null,
    tasks = null,
    tasksKey = 'records',
    instanceStartedAt = null,
    uptimeMs = null,
    serverVersion = null,
  } = {}) {
    this.token = token;
    this.agents = agents;
    this.runMs = runMs;
    this.final = final;
    this.onAgent = onAgent;
    this.validateAgent = validateAgent;
    this.requests = [];
    this.connects = [];
    this.runs = new Map(); // idempotencyKey -> { runId, status, payload, timer }
    this.aborted = [];
    this.sessions = sessions; // stored session keys (idle, no active run) or { key, ... } rows
    this.sessionsListError = sessionsListError;
    this.messageAction = messageAction;
    this.messageActions = [];
    this.toolsEffective = toolsEffective;
    this.toolEvents = toolEvents;
    this.crons = crons;
    this.taskCounts = taskCounts || { running: 0, queued: 0 };
    this.tasks = tasks;
    this.tasksKey = tasksKey;
    this.instanceStartedAt = instanceStartedAt;
    this.uptimeMs = uptimeMs;
    this.serverVersion = serverVersion;
  }

  socketClass() {
    const gw = this;
    return class FakeSocket {
      constructor(url) {
        this.url = url;
        this.closed = false;
        this.scopes = [];
        this.caps = [];
        gw.lastSocket = this;
        setTimeout(() => {
          this.onopen?.();
          this.emit({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n-1' } });
        }, 0);
      }
      emit(frame) {
        if (!this.closed) setTimeout(() => this.onmessage?.({ data: JSON.stringify(frame) }), 0);
      }
      res(id, ok, payload, error) {
        this.emit({
          type: 'res',
          id,
          ok,
          ...(payload !== undefined ? { payload } : {}),
          ...(error ? { error } : {}),
        });
      }
      close() {
        this.closed = true;
      }
      send(raw) {
        const f = JSON.parse(raw);
        gw.requests.push(f);
        gw.handle(this, f);
      }
    };
  }

  handle(ws, f) {
    const { id, method, params } = f;
    if (method === 'connect') {
      this.connects.push(params);
      if (params?.auth?.token !== this.token)
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'unauthorized: gateway token mismatch',
        });
      ws.scopes =
        params.client?.id === 'gateway-client' && params.client?.mode === 'backend'
          ? params.scopes || []
          : [];
      // OpenClaw only registers tool-event observers when connect caps include tool-events.
      ws.caps = Array.isArray(params.caps) ? [...params.caps] : [];
      return ws.res(id, true, {
        type: 'hello-ok',
        protocol: 4,
        ...(this.serverVersion
          ? { server: { version: this.serverVersion, connId: 'conn-1' } }
          : {}),
        auth: { scopes: ws.scopes },
      });
    }
    if (method === 'agent') return this.agent(ws, id, params);
    if (method === 'sessions.list') {
      if (this.sessionsListError)
        return ws.res(id, false, undefined, {
          code: 'UNAVAILABLE',
          message: this.sessionsListError,
        });
      // agentId and search filter as the gateway does (agent id parsed from the key; substring search on the key).
      const active = [...this.runs.values()]
        .filter((r) => !r.payload)
        .map((r) => ({ key: r.params.sessionKey, hasActiveRun: true }));
      const stored = this.sessions.map((row) =>
        typeof row === 'string'
          ? { key: row, hasActiveRun: false }
          : row &&
              typeof row === 'object' &&
              !Object.hasOwn(row, 'hasActiveRun') &&
              Array.isArray(row.activeRunIds) &&
              row.activeRunIds.length > 0
            ? { ...row }
            : { hasActiveRun: false, ...row },
      );
      let rows = [...stored, ...active];
      if (params?.agentId)
        rows = rows.filter(
          (r) => typeof r.key === 'string' && r.key.split(':')[1] === params.agentId,
        );
      if (params?.search)
        rows = rows.filter(
          (r) =>
            typeof r.key === 'string' &&
            r.key.toLowerCase().includes(String(params.search).toLowerCase()),
        );
      return ws.res(id, true, { sessions: rows });
    }
    if (method === 'send') {
      if (!ws.scopes.includes('operator.write') && !ws.scopes.includes('operator.admin'))
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'missing scope: operator.write',
        });
      this.messageActions.push(params);
      const out = this.messageAction
        ? this.messageAction(params)
        : {
            payload: {
              ok: true,
              channel: params.channel,
              messageId: `msg-${this.messageActions.length}`,
              conversationId: '19:abc@thread.tacv2',
            },
          };
      if (out === null) return undefined; // never answers (timeout tests)
      if (out.error) return ws.res(id, false, undefined, out.error);
      return ws.res(id, true, out.payload);
    }
    if (method === 'tools.effective') {
      const spec = this.toolsEffective;
      const key = params?.sessionKey;
      // A payload with groups is the inventory for every session. A map is keyed by session key.
      const out =
        typeof spec === 'function'
          ? spec(params)
          : spec && Array.isArray(spec.groups)
            ? spec
            : spec && key
              ? spec[key]
              : null;
      if (!out)
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: `unknown session key "${key}"`,
        });
      if (out.error) return ws.res(id, false, undefined, out.error);
      return ws.res(id, true, out);
    }
    if (method === 'status')
      return ws.res(id, true, {
        ...(this.instanceStartedAt != null ? { startedAt: this.instanceStartedAt } : {}),
        ...(this.uptimeMs != null ? { uptimeMs: this.uptimeMs } : {}),
        tasks: {
          byStatus: {
            running: this.taskCounts?.running || 0,
            queued: this.taskCounts?.queued || 0,
          },
          ...(Array.isArray(this.tasks) ? { [this.tasksKey]: this.tasks } : {}),
        },
      });
    if (method === 'cron.list') return ws.res(id, true, { jobs: this.crons || [] });
    if (method === 'agent.wait') {
      const run = [...this.runs.values()].find((r) => r.runId === params.runId);
      if (!run) return ws.res(id, true, { runId: params.runId, status: 'timeout' });
      if (run.payload)
        return ws.res(id, true, {
          runId: run.runId,
          status: run.payload.status,
          startedAt: 1,
          endedAt: 2,
        });
      run.waiters.push((p) =>
        ws.res(id, true, { runId: run.runId, status: p.status, startedAt: 1, endedAt: 2 }),
      );
      return undefined;
    }
    if (method === 'chat.abort') {
      if (!ws.scopes.includes('operator.write') && !ws.scopes.includes('operator.admin'))
        return ws.res(id, false, undefined, {
          code: 'INVALID_REQUEST',
          message: 'missing scope: operator.write',
        });
      this.aborted.push(params);
      const run = [...this.runs.values()].find((r) => r.runId === params.runId);
      if (run && !run.payload) {
        clearTimeout(run.timer);
        run.payload = {
          runId: run.runId,
          status: 'timeout',
          summary: 'aborted',
          stopReason: 'aborted',
          result: { payloads: [], meta: {} },
        };
      }
      return ws.res(id, true, { ok: true, aborted: Boolean(run), runIds: run ? [run.runId] : [] });
    }
    return ws.res(id, false, undefined, {
      code: 'INVALID_REQUEST',
      message: `unknown method: ${method}`,
    });
  }

  agent(ws, id, params) {
    if (!ws.scopes.includes('operator.write') && !ws.scopes.includes('operator.admin'))
      return ws.res(id, false, undefined, {
        code: 'INVALID_REQUEST',
        message: 'missing scope: operator.write',
      });
    if (params.model && !ws.scopes.includes('operator.admin'))
      return ws.res(id, false, undefined, {
        code: 'INVALID_REQUEST',
        message: 'provider/model overrides are not authorized for this caller.',
      });
    if (params.agentId && !this.agents.includes(params.agentId))
      return ws.res(id, false, undefined, {
        code: 'INVALID_REQUEST',
        message: `invalid agent params: unknown agent id "${params.agentId}"`,
      });
    const invalid = this.validateAgent ? this.validateAgent(params) : null;
    if (invalid) return ws.res(id, false, undefined, invalid);
    const existing = this.runs.get(params.idempotencyKey);
    if (existing) {
      if (existing.payload) return ws.res(id, true, existing.payload);
      return ws.res(id, true, { runId: existing.runId, status: 'in_flight' });
    }
    const runId = `run-${this.runs.size + 1}`;
    const run = { runId, payload: null, waiters: [], params };
    this.runs.set(params.idempotencyKey, run);
    ws.res(id, true, {
      runId,
      status: 'accepted',
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      acceptedAt: Date.now(),
    });
    // Match OpenClaw: tool stream events only when the principal connected with TOOL_EVENTS.
    if (Array.isArray(this.toolEvents) && ws.caps.includes('tool-events')) {
      for (const ev of this.toolEvents) {
        ws.emit({
          type: 'event',
          event: 'agent',
          payload: { stream: 'tool', sessionKey: params.sessionKey, runId, data: ev },
        });
      }
    }
    this.onAgent?.(params, run);
    const final = this.final
      ? this.final(params, run)
      : {
          status: 'ok',
          summary: 'completed',
          result: {
            payloads: [{ text: '## REPORT progress\nrecovered', mediaUrl: null }],
            meta: { durationMs: 12, agentMeta: { usage: { input: 10, output: 5 } } },
          },
        };
    if (final === null) return undefined; // never finishes on its own (deadline tests)
    run.timer = setTimeout(() => {
      run.payload = { runId, ...final };
      ws.res(id, true, run.payload);
      for (const w of run.waiters) w(run.payload);
    }, this.runMs);
    return undefined;
  }

  /** Mark a run as still going on the gateway side (a sidecar restart mid-turn). */
  seedInFlight(idempotencyKey, { finishInMs = 5, status = 'ok' } = {}) {
    const run = { runId: 'run-seeded', payload: null, waiters: [], params: {} };
    this.runs.set(idempotencyKey, run);
    run.timer = setTimeout(() => {
      run.payload = {
        runId: run.runId,
        status,
        summary: status === 'ok' ? 'completed' : 'failed',
        result: { payloads: [], meta: {} },
      };
      for (const w of run.waiters) w(run.payload);
    }, finishInMs);
    return run;
  }
}
