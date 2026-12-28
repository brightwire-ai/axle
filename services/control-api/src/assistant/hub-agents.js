// Hub Chat -> Hub Agent brokered chat (Option A1: control-api -> hub sidecar :9090 -> loopback GatewayRpc).
//
// Security invariants preserved:
//   - Opt-in and fail-closed: disabled unless assistantQueue.enabled && door.enabled && door.hubAgents.enabled.
//   - PRD N13: accepts the door's confined OIDC token (clientId + door audience, never control-api) only on
//     GET /api/hub/chat-agents and POST /api/hub/chat-agents/turns; MFA and hub-admins group enforced by OidcVerifier.
//   - PRD N12: refuses non-humans, spoke bindings, and assistantAccounts.
//   - Server-side persona allowlist: configured door.hubAgents.personas intersected with active hub-agent tokens.
//   - Deterministic per-admin, per-chat session key derived from verified OIDC subject (never Open WebUI __user__).
//   - PRD N3: audit events record metadata only (persona, sessionKeyHash, byte counts, duration, usage, outcome),
//     never message text or reply text.
//   - PRD N2 / N5: daily caps reuse Postgres `assistant_rate` (scope `hub_agent_chat.daily`), plus in-memory per-minute cap.

import { createHash } from 'node:crypto';
import { actorOf, PERSONA_RE } from '../auth.js';
import { HttpError } from '../http.js';
import { TURN_ID_RE, TURN_TOKEN_VIA } from '../jwt.js';
import { log } from '../log.js';
import { humanActor } from './envelope.js';
import { TurnLimits } from './limits.js';

export const HUB_CHAT_AGENTS_PATH = '/api/hub/chat-agents';
export const HUB_CHAT_AGENTS_TURNS_PATH = '/api/hub/chat-agents/turns';
export const HUB_CHAT_DAILY_SCOPE = 'hub_agent_chat.daily';

export const DEFAULT_HUB_AGENT_LIMITS = Object.freeze({
  turnsPerMinute: 12,
  turnsPerDay: 200,
  maxTurnSeconds: 600,
  maxTextChars: 8000,
});

const DOOR_RE = /^[a-z][a-z0-9-]{0,40}$/;
const MAX_IDENTIFIER_CHARS = 512;
const ALLOWED_TURN_FIELDS = new Set(['persona', 'conversationId', 'messageId', 'replyId', 'text']);

const sha256Hex = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex');

/**
 * Deterministic, collision-resistant OpenClaw session key for a hub admin's chat
 * with a hub persona. Derived strictly from verified OIDC `subject` + chat id.
 */
export function hubChatSessionKey(persona, subject, conversationId) {
  if (!PERSONA_RE.test(persona)) throw new TypeError('invalid persona');
  const subHash = sha256Hex(subject).slice(0, 16);
  const chatHash = sha256Hex(conversationId).slice(0, 16);
  return `agent:${persona}:hubchat:${subHash}:${chatHash}`;
}

function identifier(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_IDENTIFIER_CHARS) {
    throw new HttpError(400, `invalid ${name}`);
  }
  return value.trim();
}

function parseSseMeta(buffer, state) {
  const parts = buffer.split(/\r?\n\r?\n/);
  const remainder = parts.pop() ?? '';
  for (const block of parts) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    let parsed;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      continue;
    }
    if (event === 'status' && typeof parsed?.runId === 'string' && parsed.runId) {
      state.runId = parsed.runId;
    } else if (event === 'delta' && typeof parsed?.text === 'string') {
      state.deltaBytes += Buffer.byteLength(parsed.text, 'utf8');
    } else if (event === 'done') {
      if (typeof parsed?.runId === 'string' && parsed.runId) state.runId = parsed.runId;
      if (typeof parsed?.text === 'string') {
        state.finalBytes = Buffer.byteLength(parsed.text, 'utf8');
      }
      if (parsed?.usage && typeof parsed.usage === 'object') state.usage = parsed.usage;
      if (typeof parsed?.aborted === 'boolean') state.aborted = parsed.aborted;
      state.done = true;
    } else if (event === 'error') {
      state.errorCode = typeof parsed?.code === 'string' ? parsed.code : 'gateway_error';
    }
  }
  return remainder;
}

export class HubAgentChat {
  constructor({
    config,
    pool = null,
    knownHubPersonas = null,
    audit = null,
    hubSlug = 'hub',
    tenantJwt = null,
    sidecarUrlTemplate = 'http://gateway.{namespace}.svc.cluster.local:9090',
    namespaceOf = async (slug) => slug,
    fetchImpl = globalThis.fetch,
    now = Date.now,
  } = {}) {
    this.config = config || { enabled: false, rules: [], assistantAccounts: [] };
    this.pool = pool;
    this.knownHubPersonas = knownHubPersonas;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.tenantJwt = tenantJwt;
    this.sidecarUrlTemplate = String(sidecarUrlTemplate || '').replace(/\/$/, '');
    this.namespaceOf = namespaceOf;
    this.fetch = fetchImpl;
    this.now = now;
    this.limits = new TurnLimits();
    this.memoryDaily = new Map();
    this.inFlightSessions = new Set();
  }

  get enabled() {
    return (
      this.config?.enabled === true &&
      (this.config.rules || []).some((rule) => rule.hubAgents?.enabled === true)
    );
  }

  /** Return the enabled door rule only when hubAgents is also enabled on that door. */
  resolveDoor(name) {
    if (typeof name !== 'string' || !DOOR_RE.test(name) || this.config?.enabled !== true) {
      return null;
    }
    const rule = (this.config.rules || []).find((r) => r.door === name) || null;
    return rule?.hubAgents?.enabled === true ? rule : null;
  }

  door(name) {
    const rule = this.resolveDoor(name);
    if (!rule) throw new HttpError(404, 'not found');
    return rule;
  }

  assertDoorPrincipal(principal, rule) {
    if (
      !rule.clientId ||
      !rule.audience ||
      principal?.kind !== 'human' ||
      principal.binding !== 'hub' ||
      principal.role !== 'hub-admin' ||
      principal.authorizedParty !== rule.clientId ||
      !principal.audiences?.includes(rule.audience)
    ) {
      throw new HttpError(403, 'hub agent chat identity refused');
    }
    const actor = humanActor(principal);
    if ((this.config.assistantAccounts || []).some((account) => account.toLowerCase() === actor)) {
      throw new HttpError(403, 'assistant account cannot start a hub agent chat turn');
    }
  }

  async activeHubPersonas() {
    if (typeof this.knownHubPersonas === 'function') {
      const list = await this.knownHubPersonas();
      return new Set(
        (Array.isArray(list) ? list : [])
          .map((p) => String(p || '').trim())
          .filter((p) => PERSONA_RE.test(p)),
      );
    }
    if (!this.pool) return new Set();
    const { rows } = await this.pool.query(
      `SELECT persona FROM tokens WHERE kind = $1 AND slug = $2 AND revoked_at IS NULL`,
      ['hub-agent', this.hubSlug],
    );
    return new Set(
      rows.map((r) => String(r.persona || '').trim()).filter((p) => PERSONA_RE.test(p)),
    );
  }

  async dailyCount(key, day) {
    if (!this.pool) return this.memoryDaily.get(`${day}:${key}`) || 0;
    const result = await this.pool.query(
      'SELECT count FROM assistant_rate WHERE scope = $1 AND key = $2 AND window_start = $3',
      [HUB_CHAT_DAILY_SCOPE, key, `${day}T00:00:00.000Z`],
    );
    return Number(result.rows[0]?.count || 0);
  }

  async incrementDaily(key, day) {
    if (!this.pool) {
      this.memoryDaily.set(`${day}:${key}`, (await this.dailyCount(key, day)) + 1);
      return;
    }
    await this.pool.query(
      `INSERT INTO assistant_rate (scope, key, window_start, count) VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, key, window_start) DO UPDATE SET count = assistant_rate.count + 1`,
      [HUB_CHAT_DAILY_SCOPE, key, `${day}T00:00:00.000Z`],
    );
  }

  async recordAudit(event, principal, subject, data) {
    if (!this.audit) return;
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event,
        actor: principal ? actorOf(principal) : 'unknown',
        ...(subject ? { subject } : {}),
        data,
      });
    } catch {
      // An audit outage must not mask an active refusal or completed stream.
    }
  }

  async refused(principal, doorName, reason, extra = {}) {
    await this.recordAudit('hub.agent_chat.refused', principal, null, {
      ...(typeof doorName === 'string' && DOOR_RE.test(doorName) ? { door: doorName } : {}),
      reason,
      ...extra,
    });
  }

  /**
   * GET /api/hub/chat-agents: return the allowlisted, active hub personas for Hub Chat.
   * Accepts either the confined door token (with x-assistant-door) or a standard hub/hub-admin principal.
   */
  async list(principal, doorName) {
    let rule;
    if (typeof doorName === 'string' && doorName.trim()) {
      rule = this.door(doorName.trim());
      if (principal?.kind !== 'hub') {
        const isDoorToken =
          principal?.kind === 'human' &&
          rule.audience &&
          principal.matchedAudience === rule.audience;
        if (isDoorToken) {
          this.assertDoorPrincipal(principal, rule);
        } else if (
          principal?.kind !== 'human' ||
          principal.binding !== 'hub' ||
          principal.role !== 'hub-admin'
        ) {
          throw new HttpError(403, 'hub-admin principal required');
        }
      }
    } else {
      const allowed =
        principal?.kind === 'hub' ||
        (principal?.kind === 'human' &&
          principal.binding === 'hub' &&
          principal.role === 'hub-admin');
      if (!allowed) throw new HttpError(403, 'hub-admin principal required');
      rule =
        (this.config?.rules || []).find(
          (r) => r.door === 'openwebui' && r.hubAgents?.enabled === true,
        ) ||
        (this.config?.rules || []).find((r) => r.hubAgents?.enabled === true) ||
        null;
      if (!this.config?.enabled || !rule) throw new HttpError(404, 'not found');
    }

    const active = await this.activeHubPersonas();
    const personas = (rule.hubAgents.personas || [])
      .filter((entry) => active.has(entry.id))
      .map((entry) => ({
        id: entry.id,
        name: entry.name || entry.id,
        description: entry.description || `In-cluster Hub Agent (${entry.id})`,
      }));

    return {
      enabled: true,
      door: rule.door,
      personas,
    };
  }

  /**
   * POST /api/hub/chat-agents/turns: validate door token + persona allowlist + rate limits,
   * then stream SSE from the hub sidecar's POST /hub-chat/turn directly to `res`.
   */
  async streamTurn(principal, body, doorName, req, res) {
    let rule;
    try {
      rule = this.door(doorName);
      this.assertDoorPrincipal(principal, rule);
    } catch (err) {
      const reason = err.status === 404 ? 'disabled' : 'auth';
      if (principal?.kind === 'human') await this.refused(principal, doorName, reason);
      throw err;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    for (const key of Object.keys(body)) {
      if (!ALLOWED_TURN_FIELDS.has(key)) {
        throw new HttpError(400, `unknown hub agent chat field: ${key}`);
      }
    }

    const limits = { ...DEFAULT_HUB_AGENT_LIMITS, ...(rule.hubAgents.limits || {}) };
    const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
    if (!PERSONA_RE.test(persona)) {
      throw new HttpError(400, 'invalid persona');
    }
    const conversationId = identifier(body.conversationId, 'conversationId');
    const messageId = identifier(body.messageId, 'messageId');
    const replyId = identifier(body.replyId, 'replyId');
    if (typeof body.text !== 'string' || !body.text.trim()) {
      throw new HttpError(400, 'hub agent chat turn needs text');
    }
    if (body.text.length > limits.maxTextChars) {
      throw new HttpError(413, `message exceeds ${limits.maxTextChars} characters`);
    }
    const text = body.text;

    const configured = (rule.hubAgents.personas || []).some((p) => p.id === persona);
    const active = configured ? await this.activeHubPersonas() : new Set();
    if (!configured || !active.has(persona)) {
      await this.refused(principal, rule.door, 'persona', { persona });
      throw new HttpError(403, `hub agent ${persona} is not enabled for Hub Chat`, {
        reason: 'persona',
      });
    }

    const now = this.now();
    const rateKey = humanActor(principal);
    const day = new Date(now).toISOString().slice(0, 10);
    try {
      this.limits.check(rateKey, limits.turnsPerMinute, now);
    } catch (err) {
      await this.refused(principal, rule.door, 'rate', { persona });
      throw err;
    }
    if ((await this.dailyCount(rateKey, day)) >= limits.turnsPerDay) {
      await this.refused(principal, rule.door, 'daily_cap', { persona });
      throw new HttpError(429, 'hub agent chat daily limit reached', { reason: 'daily_cap' });
    }

    if (!this.sidecarUrlTemplate) {
      throw new HttpError(503, 'hub sidecar URL is not configured', {
        reason: 'gateway_unavailable',
      });
    }
    const namespace = await this.namespaceOf(this.hubSlug);
    const sidecarBase = this.sidecarUrlTemplate
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', this.hubSlug)
      .replace(/\/$/, '');
    const sessionKey = hubChatSessionKey(persona, principal.subject, conversationId);
    const sessionKeyHash = sha256Hex(sessionKey).slice(0, 16);
    if (this.inFlightSessions.has(sessionKey)) {
      await this.refused(principal, rule.door, 'session_busy', { persona, sessionKeyHash });
      throw new HttpError(409, 'another message is still running in this chat', {
        reason: 'session_busy',
      });
    }
    this.inFlightSessions.add(sessionKey);

    const idempotencyKey = `hubchat:${sha256Hex(`${rule.door}:${principal.subject}:${conversationId}:${replyId}`).slice(0, 32)}`;
    const inputBytes = Buffer.byteLength(text, 'utf8');

    const startedAt = this.now();
    const meta = {
      runId: null,
      deltaBytes: 0,
      finalBytes: 0,
      usage: null,
      aborted: false,
      done: false,
      errorCode: null,
    };

    let timeoutTimer = null;
    let onClientClose = null;

    try {
      let turnToken = null;
      if (this.tenantJwt && principal?.kind === 'human') {
        const via = TURN_TOKEN_VIA.includes(rule.door) ? rule.door : 'openwebui';
        const msgId = TURN_ID_RE.test(messageId)
          ? messageId
          : `msg:${sha256Hex(messageId).slice(0, 32)}`;
        const realm =
          principal.realm || (principal.binding === 'hub' ? 'hub' : `client-${principal.slug}`);
        const roles =
          Array.isArray(principal.roles) && principal.roles.length
            ? principal.roles
            : ['hub-admins'];
        const groups = Array.isArray(principal.groups) ? principal.groups : [];
        let minted;
        try {
          minted = this.tenantJwt.mintTurnToken({
            tenant: this.hubSlug,
            realm,
            persona,
            human: {
              sub: principal.subject,
              email: principal.email,
              idp: 'keycloak',
              ...(principal.entraOid ? { entraOid: principal.entraOid } : {}),
              ...(principal.entraTid ? { entraTid: principal.entraTid } : {}),
            },
            groups,
            roles,
            turnId: idempotencyKey,
            msgId,
            via,
            ttlSeconds: Math.min(1800, Math.max(60, limits.maxTurnSeconds + 60)),
          });
        } catch (err) {
          await this.refused(principal, rule.door, 'turn_token', { persona });
          throw new HttpError(403, `hub agent chat turn identity invalid: ${err.message}`, {
            reason: 'auth',
          });
        }
        turnToken = minted.token;
        await this.recordAudit('token.turn.issued', principal, minted.jti, {
          persona,
          via,
          turnId: idempotencyKey,
          realm,
          actorKind: 'human',
          expiresAt: minted.expiresAt,
        });
      }

      const controller = new AbortController();
      const upstreamTimeoutMs = (limits.maxTurnSeconds + 60) * 1000;
      timeoutTimer = setTimeout(() => controller.abort(), upstreamTimeoutMs);
      timeoutTimer.unref?.();
      onClientClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClientClose);
      req.on?.('aborted', onClientClose);

      let upstream;
      try {
        upstream = await this.fetch(`${sidecarBase}/hub-chat/turn`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify({
            persona,
            sessionKey,
            message: text,
            timeoutSeconds: limits.maxTurnSeconds,
            idempotencyKey,
            ...(turnToken ? { turnToken } : {}),
          }),
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(timeoutTimer);
        res.off?.('close', onClientClose);
        req.off?.('aborted', onClientClose);
        log.warn('hub agent chat sidecar unreachable', {
          persona,
          error: String(err?.message || err).slice(0, 160),
        });
        await this.recordAudit('hub.agent_chat.failed', principal, sessionKeyHash, {
          door: rule.door,
          persona,
          sessionKeyHash,
          durationMs: Math.max(0, this.now() - startedAt),
          code: 'gateway_unavailable',
        });
        throw new HttpError(503, 'hub gateway is unreachable', { reason: 'gateway_unavailable' });
      }

      if (!upstream.ok) {
        clearTimeout(timeoutTimer);
        res.off?.('close', onClientClose);
        req.off?.('aborted', onClientClose);
        let errBody = {};
        try {
          errBody = await upstream.json();
        } catch {
          errBody = {};
        }
        if (upstream.status === 409) {
          await this.refused(principal, rule.door, 'session_busy', { persona, sessionKeyHash });
          throw new HttpError(409, 'another message is still running in this chat', {
            reason: 'session_busy',
          });
        }
        if (upstream.status === 404) {
          await this.refused(principal, rule.door, 'disabled', { persona });
          throw new HttpError(503, 'hub gateway chat is not enabled on the hub sidecar', {
            reason: 'gateway_unavailable',
          });
        }
        await this.recordAudit('hub.agent_chat.failed', principal, sessionKeyHash, {
          door: rule.door,
          persona,
          sessionKeyHash,
          durationMs: Math.max(0, this.now() - startedAt),
          code: `upstream_${upstream.status}`,
        });
        throw new HttpError(
          upstream.status >= 500 ? 503 : 502,
          typeof errBody?.error === 'string' && errBody.error.length <= 200
            ? errBody.error
            : 'hub gateway rejected the turn',
          { reason: errBody?.reason || 'gateway_unavailable' },
        );
      }

      this.limits.record(rateKey, now);
      await this.incrementDaily(rateKey, day);
      await this.recordAudit('hub.agent_chat.started', principal, sessionKeyHash, {
        door: rule.door,
        persona,
        sessionKeyHash,
        replyId,
        messageId,
        inputBytes,
      });

      req.setTimeout?.(0);
      res.setTimeout?.(upstreamTimeoutMs + 30_000);
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();

      let sseBuf = '';
      const decoder = new TextDecoder();

      try {
        if (upstream.body && typeof upstream.body.getReader === 'function') {
          const reader = upstream.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            const chunkText = decoder.decode(value, { stream: true });
            sseBuf = parseSseMeta(sseBuf + chunkText, meta);
            if (!res.writableEnded && !res.destroyed) {
              res.write(Buffer.from(value));
            }
          }
          const tail = decoder.decode();
          if (tail) sseBuf = parseSseMeta(sseBuf + tail, meta);
        } else {
          const textBody = await upstream.text();
          parseSseMeta(`${textBody}\n\n`, meta);
          if (!res.writableEnded && !res.destroyed) res.write(textBody);
        }
        if (sseBuf.trim()) parseSseMeta(`${sseBuf}\n\n`, meta);
      } catch (err) {
        if (controller.signal.aborted) {
          meta.aborted = true;
        } else {
          meta.errorCode = 'stream_error';
          log.warn('hub agent chat stream error', {
            persona,
            error: String(err?.message || err).slice(0, 160),
          });
          if (!res.writableEnded && !res.destroyed) {
            res.write(
              `event: error\ndata: ${JSON.stringify({ code: 'stream_error', message: 'stream interrupted' })}\n\n`,
            );
          }
        }
      } finally {
        clearTimeout(timeoutTimer);
        res.off?.('close', onClientClose);
        req.off?.('aborted', onClientClose);
        if (!res.writableEnded) res.end();
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (onClientClose) {
        res.off?.('close', onClientClose);
        req.off?.('aborted', onClientClose);
      }
      this.inFlightSessions.delete(sessionKey);
    }

    const durationMs = Math.max(0, this.now() - startedAt);
    const outputBytes = meta.finalBytes || meta.deltaBytes;
    if (meta.errorCode) {
      await this.recordAudit('hub.agent_chat.failed', principal, sessionKeyHash, {
        door: rule.door,
        persona,
        sessionKeyHash,
        ...(meta.runId ? { runId: meta.runId } : {}),
        durationMs,
        outputBytes,
        code: meta.errorCode,
      });
    } else {
      await this.recordAudit('hub.agent_chat.completed', principal, sessionKeyHash, {
        door: rule.door,
        persona,
        sessionKeyHash,
        ...(meta.runId ? { runId: meta.runId } : {}),
        durationMs,
        outputBytes,
        aborted: meta.aborted,
        ...(meta.usage ? { usage: meta.usage } : {}),
      });
    }
  }
}
