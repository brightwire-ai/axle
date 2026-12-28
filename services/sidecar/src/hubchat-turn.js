// Hub Chat -> Hub Agent streaming turn handler on the hub sidecar (:9090).
//
// `POST /hub-chat/turn` is active only when AXLE_HUB_CHAT_ENABLED=true AND
// AXLE_TENANT_SLUG === 'hub'. It refuses loopback callers (the gateway container
// shares this pod's network namespace) and is admitted only from platform/control-api
// by NetworkPolicy/sidecar-ingress-from-control-api.
//
// Each turn runs over the loopback OpenClaw WebSocket `agent` RPC with:
//   - scopes: ['operator.write'] (no operator.admin; persona uses its own model chain)
//   - deliver: false and disableMessageTool: true (cannot post to Mattermost/Teams channels)
//   - server-derived sessionKey: agent:<persona>:hubchat:<adminHash16>:<chatHash16>
//   - SSE progress/delta/done/error stream + 15s keepalives + chat.abort on disconnect.

import { readBodyCapped } from './controlproxy.js';
import { MESSAGE_SCOPES } from './gateway.js';
import { log } from './log.js';
import { MAX_TURN_TOKEN_BYTES, TURN_TOKEN_JWT_RE } from './turn-tokens.js';

export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const HUBCHAT_SESSION_KEY_RE =
  /^agent:([a-z][a-z0-9-]{0,40}):hubchat:[0-9a-f]{16}:[0-9a-f]{16}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const MAX_HUB_CHAT_MESSAGE_CHARS = 8000;
export const MAX_HUB_CHAT_BODY_BYTES = 64 * 1024;
export const DEFAULT_HUB_CHAT_TIMEOUT_SECONDS = 600;
export const MAX_HUB_CHAT_TIMEOUT_SECONDS = 900;
export const DEFAULT_HUB_CHAT_GRACE_SECONDS = 30;
export const DEFAULT_KEEPALIVE_MS = 15_000;

const ALLOWED_FIELDS = new Set([
  'persona',
  'sessionKey',
  'message',
  'timeoutSeconds',
  'idempotencyKey',
  'turnToken',
]);

function isLoopback(remoteAddress) {
  const addr = String(remoteAddress || '');
  return addr.startsWith('127.') || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function scrub(text, secret) {
  const value = String(text ?? '');
  if (!secret) return value;
  return value.split(secret).join('[redacted]');
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(data);
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function extractFinalText(payload) {
  const payloads = payload?.result?.payloads;
  if (Array.isArray(payloads)) {
    const parts = payloads
      .map((item) => (typeof item?.text === 'string' ? item.text : ''))
      .filter((text) => text.length > 0);
    if (parts.length) return parts.join('\n\n');
  }
  if (typeof payload?.result?.reply === 'string' && payload.result.reply)
    return payload.result.reply;
  if (typeof payload?.reply === 'string' && payload.reply) return payload.reply;
  return '';
}

function extractUsage(payload) {
  const raw = payload?.result?.meta?.agentMeta?.usage || payload?.result?.meta?.usage || null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of [
    'input',
    'output',
    'total',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
  ]) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key]) && raw[key] >= 0) {
      out[key] = raw[key];
    }
  }
  return Object.keys(out).length ? out : null;
}

export function validateHubChatTurnBody(body, maxTimeoutSeconds = MAX_HUB_CHAT_TIMEOUT_SECONDS) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'request body must be a JSON object' };
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) return { error: `unexpected field ${key}` };
  }
  const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
  if (!PERSONA_RE.test(persona)) return { error: 'invalid persona' };

  const sessionKey = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : '';
  const keyMatch = HUBCHAT_SESSION_KEY_RE.exec(sessionKey);
  if (!keyMatch) return { error: 'invalid hubchat sessionKey' };
  if (keyMatch[1] !== persona) {
    return { error: `sessionKey belongs to persona ${keyMatch[1]}, not ${persona}` };
  }

  const message = typeof body.message === 'string' ? body.message : '';
  if (!message.trim()) return { error: 'message is required' };
  if (message.length > MAX_HUB_CHAT_MESSAGE_CHARS) {
    return { error: `message exceeds ${MAX_HUB_CHAT_MESSAGE_CHARS} characters` };
  }

  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) return { error: 'invalid idempotencyKey' };

  const cap = Math.min(
    MAX_HUB_CHAT_TIMEOUT_SECONDS,
    Math.max(
      10,
      Number.isInteger(maxTimeoutSeconds) ? maxTimeoutSeconds : DEFAULT_HUB_CHAT_TIMEOUT_SECONDS,
    ),
  );
  let timeoutSeconds = Math.min(DEFAULT_HUB_CHAT_TIMEOUT_SECONDS, cap);
  if (body.timeoutSeconds !== undefined) {
    if (
      typeof body.timeoutSeconds !== 'number' ||
      !Number.isInteger(body.timeoutSeconds) ||
      body.timeoutSeconds < 10 ||
      body.timeoutSeconds > cap
    ) {
      return { error: `timeoutSeconds must be an integer between 10 and ${cap}` };
    }
    timeoutSeconds = body.timeoutSeconds;
  }

  let turnToken = null;
  if (body.turnToken !== undefined && body.turnToken !== null) {
    if (
      typeof body.turnToken !== 'string' ||
      body.turnToken.length === 0 ||
      body.turnToken.length > MAX_TURN_TOKEN_BYTES ||
      !TURN_TOKEN_JWT_RE.test(body.turnToken)
    ) {
      return { error: 'invalid turnToken' };
    }
    turnToken = body.turnToken;
  }

  return { persona, sessionKey, message, idempotencyKey, timeoutSeconds, turnToken };
}

/**
 * Translate one OpenClaw WebSocket event frame into a hub-chat SSE event
 * (`status` or `delta`), or null if unrelated.
 */
export function translateGatewayEvent(frame, { sessionKey, runId = null, emittedText = '' } = {}) {
  if (frame?.type !== 'event') return null;
  if (frame.event !== 'agent' && frame.event !== 'tool') return null;
  const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
  const data = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const frameSession = payload.sessionKey || data.sessionKey || '';
  if (frameSession && sessionKey && frameSession.toLowerCase() !== sessionKey.toLowerCase()) {
    return null;
  }
  const frameRun = payload.runId || data.runId || '';
  if (frameRun && runId && frameRun !== runId) return null;

  const stream = String(payload.stream || data.stream || '').toLowerCase();
  if (frame.event === 'tool' || stream === 'tool') {
    const tool = String(data.name || data.toolName || data.tool || '').trim();
    if (!tool) return null;
    const rawPhase = String(data.phase || data.state || data.status || '').toLowerCase();
    const phase =
      rawPhase === 'end' || rawPhase === 'result' || rawPhase === 'done' || rawPhase === 'completed'
        ? 'tool_end'
        : 'tool_start';
    return {
      event: 'status',
      data: { phase, tool, ...(frameRun ? { runId: frameRun } : {}) },
    };
  }

  if (stream === 'assistant' || stream === 'text' || stream === 'delta') {
    if (typeof data.delta === 'string' && data.delta.length > 0) {
      return { event: 'delta', data: { text: data.delta } };
    }
    if (typeof data.text === 'string' && data.text.length > 0) {
      if (emittedText && data.text.startsWith(emittedText)) {
        const suffix = data.text.slice(emittedText.length);
        return suffix ? { event: 'delta', data: { text: suffix } } : null;
      }
      if (!emittedText) {
        return { event: 'delta', data: { text: data.text } };
      }
    }
  }
  return null;
}

export class HubChatTurn {
  constructor({
    enabled = false,
    slug = '',
    rpc = null,
    turnTokens = null,
    maxTimeoutSeconds = DEFAULT_HUB_CHAT_TIMEOUT_SECONDS,
    graceSeconds = DEFAULT_HUB_CHAT_GRACE_SECONDS,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
    now = Date.now,
  } = {}) {
    this.enabled = enabled === true;
    this.slug = String(slug || '');
    this.rpc = rpc;
    this.turnTokens = turnTokens;
    this.maxTimeoutSeconds = Math.min(
      MAX_HUB_CHAT_TIMEOUT_SECONDS,
      Math.max(10, Number(maxTimeoutSeconds) || DEFAULT_HUB_CHAT_TIMEOUT_SECONDS),
    );
    this.graceSeconds = Math.min(
      120,
      Math.max(5, Number(graceSeconds) || DEFAULT_HUB_CHAT_GRACE_SECONDS),
    );
    this.keepaliveMs = Math.max(50, Number(keepaliveMs) || DEFAULT_KEEPALIVE_MS);
    this.now = now;
    this.inFlightSessions = new Set();
    this.stats = { started: 0, completed: 0, aborted: 0, errors: 0 };
  }

  get active() {
    return this.enabled && this.slug === 'hub';
  }

  async handle(req, res, { readBody = readBodyCapped } = {}) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    if (isLoopback(req.socket?.remoteAddress)) {
      return sendJson(res, 403, { error: 'hub chat turn is for the Control API' });
    }
    if (!this.active) {
      return sendJson(res, 404, { error: 'hub chat turn is not enabled' });
    }
    if (!this.rpc?.enabled || typeof this.rpc.runTurn !== 'function') {
      return sendJson(res, 503, {
        error: 'gateway rpc is not configured',
        reason: 'gateway_unavailable',
      });
    }

    let parsed;
    try {
      const raw = await readBody(req, MAX_HUB_CHAT_BODY_BYTES);
      parsed = raw ? JSON.parse(raw) : {};
    } catch (err) {
      const status = /too large/i.test(err?.message || '') ? 413 : 400;
      return sendJson(res, status, {
        error: status === 413 ? 'body too large' : 'invalid JSON body',
      });
    }

    const input = validateHubChatTurnBody(parsed, this.maxTimeoutSeconds);
    if (input.error) {
      return sendJson(res, 400, { error: input.error });
    }

    if (this.inFlightSessions.has(input.sessionKey)) {
      return sendJson(res, 409, {
        error: 'a turn is already running in this chat',
        reason: 'session_busy',
      });
    }
    this.inFlightSessions.add(input.sessionKey);

    try {
      if (typeof this.rpc.sessionActivity === 'function') {
        try {
          const activity = await this.rpc.sessionActivity(input.sessionKey, input.persona);
          if (activity === 'active') {
            return sendJson(res, 409, {
              error: 'a turn is already running in this chat',
              reason: 'session_busy',
            });
          }
        } catch (err) {
          log.warn('hub chat session activity check failed', {
            persona: input.persona,
            error: scrub(err?.message, this.rpc.token),
          });
          return sendJson(res, 503, {
            error: 'hub gateway unreachable',
            reason: 'gateway_unavailable',
          });
        }
      }

      const waitMs = (input.timeoutSeconds + this.graceSeconds) * 1000;
      req.setTimeout?.(0);
      res.setTimeout?.(waitMs + 30_000);

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();

      this.stats.started += 1;
      const startedAt = this.now();
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);
      req.on('aborted', onClose);

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
      }, this.keepaliveMs);
      keepalive.unref?.();

      let runId = null;
      let emittedText = '';
      const token = this.rpc.token || '';
      const registeredTurnIds = new Set();
      const registerTurnToken = (turnId) => {
        if (!input.turnToken || !this.turnTokens || !turnId) return;
        if (
          this.turnTokens.set(input.persona, turnId, input.turnToken, {
            sessionKey: input.sessionKey,
            expMs: this.now() + waitMs,
          })
        ) {
          registeredTurnIds.add(turnId);
        }
      };
      // Register before dispatching the turn so McpProxy can attach X-Axle-Turn-Token
      // immediately without ever exposing the signed JWT to the OpenClaw gateway container.
      registerTurnToken(input.idempotencyKey);

      try {
        const outcome = await this.rpc.runTurn({
          params: {
            message: input.message,
            agentId: input.persona,
            sessionKey: input.sessionKey,
            timeout: input.timeoutSeconds,
            deliver: false,
            disableMessageTool: true,
            idempotencyKey: input.idempotencyKey,
          },
          waitMs,
          scopes: MESSAGE_SCOPES,
          signal: controller.signal,
          onAccepted: (accepted) => {
            runId = accepted?.runId || null;
            if (runId && runId !== input.idempotencyKey) {
              registerTurnToken(runId);
            }
            writeSse(res, 'status', {
              phase: 'accepted',
              persona: input.persona,
              ...(runId ? { runId } : {}),
            });
          },
          onEvent: (frame) => {
            const ev = translateGatewayEvent(frame, {
              sessionKey: input.sessionKey,
              runId,
              emittedText,
            });
            if (!ev) return;
            if (ev.event === 'delta') {
              const safeDelta = scrub(ev.data.text, token);
              emittedText += safeDelta;
              writeSse(res, 'delta', { text: safeDelta });
            } else {
              writeSse(res, ev.event, ev.data);
            }
          },
        });

        const durationMs = Math.max(0, this.now() - startedAt);
        if (outcome.aborted) {
          this.stats.aborted += 1;
          writeSse(res, 'done', {
            text: emittedText,
            ...(runId ? { runId } : {}),
            durationMs,
            aborted: true,
          });
          return;
        }
        if (outcome.deadline) {
          this.stats.errors += 1;
          writeSse(res, 'error', {
            code: 'timeout',
            message: 'hub agent turn timed out',
          });
          return;
        }

        const payload = outcome.payload || {};
        const finalRunId = payload.runId || runId || null;
        const finalText = scrub(extractFinalText(payload) || emittedText, token);
        const usage = extractUsage(payload);
        if (payload.status && payload.status !== 'ok' && !finalText) {
          this.stats.errors += 1;
          writeSse(res, 'error', {
            code: 'turn_failed',
            message: scrub(payload.summary || 'hub agent turn failed', token).slice(0, 200),
          });
          return;
        }
        this.stats.completed += 1;
        writeSse(res, 'done', {
          text: finalText,
          ...(finalRunId ? { runId: finalRunId } : {}),
          durationMs,
          ...(usage ? { usage } : {}),
          aborted: false,
        });
      } catch (err) {
        this.stats.errors += 1;
        const msg = scrub(err?.message || 'hub agent turn failed', token).slice(0, 200);
        log.warn('hub chat turn failed', { persona: input.persona, error: msg });
        writeSse(res, 'error', { code: 'gateway_error', message: msg });
      } finally {
        if (this.turnTokens) {
          for (const turnId of registeredTurnIds) {
            this.turnTokens.delete(input.persona, turnId);
          }
          this.turnTokens.deleteBySession(input.sessionKey);
        }
        clearInterval(keepalive);
        res.off?.('close', onClose);
        req.off?.('aborted', onClose);
        if (!res.writableEnded) res.end();
      }
    } finally {
      this.inFlightSessions.delete(input.sessionKey);
    }
  }
}
