// In-memory store for short-lived `axle.actor.v1` turn tokens (Phase 3B, D4).
//
// Security invariants:
//   - Memory-only: NEVER writes tokens to disk, NEVER logs token strings, NEVER exposes
//     tokens to the OpenClaw gateway / LLM container.
//   - Keyed strictly by `(persona, turnId)` with optional `sessionKey` cleanup.
//   - Bounded capacity (default 256 active turns) and automatic expiry sweep.
//   - Fail-closed lookup: expired, missing, or persona-mismatched turns yield null
//     (McpProxy sends no `X-Axle-Turn-Token`, so governed-gateway runs `autonomous`).

export const DEFAULT_MAX_TURN_TOKENS = 256;
export const DEFAULT_TURN_TOKEN_TTL_MS = 15 * 60_000;
export const MAX_TURN_TOKEN_TTL_MS = 30 * 60_000;
export const MAX_TURN_TOKEN_BYTES = 8192;

export const TURN_TOKEN_JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const TURN_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;
const TURN_HEADER_RE = /^v1;[A-Za-z0-9._:@=;-]{1,560}$/;

const ALLOWED_TURN_HEADER_VIA = new Set([
  'channel',
  'delegated',
  'pulse',
  'openwebui',
  'mattermost',
  'teams',
  'hubchat',
]);

export const TURN_TOKEN_AUDIENCE = 'axle.actor.v1';

/**
 * Structurally inspect an `axle.actor.v1` JWT payload for local expiry, audience, and persona
 * consistency. Cryptographic signature verification happens in `governed-gateway`; the sidecar
 * only trusts tokens injected by Control API over the cluster-internal `/hub-chat/turn` path.
 */
export function decodeTurnTokenClaims(token) {
  if (
    typeof token !== 'string' ||
    token.length === 0 ||
    token.length > MAX_TURN_TOKEN_BYTES ||
    !TURN_TOKEN_JWT_RE.test(token)
  ) {
    return null;
  }
  const parts = token.split('.');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const aud = typeof payload.aud === 'string' ? payload.aud : null;
  const exp = typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : null;
  const rawPersona =
    typeof payload.persona === 'string' ? payload.persona.trim().toLowerCase() : '';
  const persona = PERSONA_RE.test(rawPersona) ? rawPersona : null;
  return { aud, exp, persona };
}

/**
 * Parse `X-Axle-Turn: v1;via=<via>;persona=<persona>;turn=<turnId>[;msg=<msgId>][;exp=<unix-ms>]`.
 * Rejects malformed headers, duplicate keys, expired `exp`, and autonomous/scheduled `via`
 * (`cron`, `heartbeat`, or any unknown value).
 */
export function parseTurnHeader(raw, nowMs = Date.now()) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 600 || !TURN_HEADER_RE.test(trimmed)) return null;
  const parts = trimmed.split(';');
  if (parts[0] !== 'v1') return null;
  const kv = new Map();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    if (kv.has(key)) return null;
    kv.set(key, part.slice(eq + 1));
  }
  const via = (kv.get('via') || '').toLowerCase();
  if (!ALLOWED_TURN_HEADER_VIA.has(via)) return null;
  const persona = (kv.get('persona') || '').toLowerCase();
  if (!PERSONA_RE.test(persona)) return null;
  const turn = kv.get('turn') || '';
  if (!TURN_ID_RE.test(turn)) return null;
  const msg = kv.get('msg');
  if (msg !== undefined && !TURN_ID_RE.test(msg)) return null;
  let exp = null;
  if (kv.has('exp')) {
    const expRaw = kv.get('exp') || '';
    if (!/^\d{1,15}$/.test(expRaw)) return null;
    exp = Number(expRaw);
    if (!Number.isFinite(exp) || exp <= nowMs) return null;
  }
  return { via, persona, turn, msg: msg || null, exp };
}

export class TurnTokenStore {
  constructor({
    maxEntries = DEFAULT_MAX_TURN_TOKENS,
    defaultTtlMs = DEFAULT_TURN_TOKEN_TTL_MS,
    maxTtlMs = MAX_TURN_TOKEN_TTL_MS,
    sweepIntervalMs = 30_000,
    now = Date.now,
  } = {}) {
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_MAX_TURN_TOKENS));
    this.defaultTtlMs = Math.max(1000, Number(defaultTtlMs) || DEFAULT_TURN_TOKEN_TTL_MS);
    this.maxTtlMs = Math.max(1000, Number(maxTtlMs) || MAX_TURN_TOKEN_TTL_MS);
    this.sweepIntervalMs = Math.max(100, Number(sweepIntervalMs) || 30_000);
    this.now = now;
    this.entries = new Map();
    this._timer = null;
  }

  #key(persona, turnId) {
    return `${persona}\0${turnId}`;
  }

  get size() {
    return this.entries.size;
  }

  set(persona, turnId, token, { sessionKey = null, expMs = null } = {}) {
    const normPersona = String(persona || '')
      .trim()
      .toLowerCase();
    const normTurnId = String(turnId || '').trim();
    if (!PERSONA_RE.test(normPersona) || !TURN_ID_RE.test(normTurnId)) return false;
    const claims = decodeTurnTokenClaims(token);
    if (!claims) return false;
    if (claims.aud !== TURN_TOKEN_AUDIENCE || claims.persona !== normPersona) return false;

    const nowMs = this.now();
    const jwtExpMs = claims.exp !== null ? claims.exp * 1000 : null;
    let expiresAtMs;
    if (typeof expMs === 'number' && Number.isFinite(expMs)) {
      expiresAtMs = jwtExpMs !== null ? Math.min(expMs, jwtExpMs) : expMs;
    } else if (jwtExpMs !== null) {
      expiresAtMs = jwtExpMs;
    } else {
      expiresAtMs = nowMs + this.defaultTtlMs;
    }
    expiresAtMs = Math.min(expiresAtMs, nowMs + this.maxTtlMs);

    const key = this.#key(normPersona, normTurnId);
    if (expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return false;
    }

    this.sweep();
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }

    this.entries.set(key, {
      token,
      persona: normPersona,
      turnId: normTurnId,
      tokenPersona: claims.persona,
      sessionKey: typeof sessionKey === 'string' && sessionKey ? sessionKey : null,
      expMs: expiresAtMs,
    });
    return true;
  }

  get(persona, turnId) {
    const normPersona = String(persona || '')
      .trim()
      .toLowerCase();
    const normTurnId = String(turnId || '').trim();
    if (!PERSONA_RE.test(normPersona) || !TURN_ID_RE.test(normTurnId)) return null;
    const key = this.#key(normPersona, normTurnId);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expMs <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    if (entry.persona !== normPersona || entry.tokenPersona !== normPersona) return null;
    return entry.token;
  }

  delete(persona, turnId) {
    const normPersona = String(persona || '')
      .trim()
      .toLowerCase();
    const normTurnId = String(turnId || '').trim();
    if (!normPersona || !normTurnId) return false;
    return this.entries.delete(this.#key(normPersona, normTurnId));
  }

  deleteBySession(sessionKey) {
    if (typeof sessionKey !== 'string' || !sessionKey) return 0;
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.sessionKey === sessionKey) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  sweep() {
    const nowMs = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expMs <= nowMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.sweep(), this.sweepIntervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  clear() {
    this.entries.clear();
  }
}
