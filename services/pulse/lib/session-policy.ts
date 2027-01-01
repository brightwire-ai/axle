import type { NextResponse } from 'next/server';

/**
 * Edge-safe session timeout and cookie-clearing policy for Pulse (axle #98).
 * Pure module with zero `node:*` imports so `middleware.ts`, `lib/auth.ts`,
 * `lib/config.ts`, and API route handlers all enforce one policy.
 *
 * Defaults match the Keycloak `hub` realm SSO timeouts (`charts/axle-hub/values.yaml`):
 *   - 12 h idle (`ssoSessionIdleTimeout: 43200`)
 *   - 24 h max lifespan (`ssoSessionMaxLifespan: 86400`)
 */

export const DEFAULT_SESSION_IDLE_SECONDS = 43_200;
export const DEFAULT_SESSION_MAX_SECONDS = 86_400;
export const MIN_SESSION_SECONDS = 300;
export const MAX_SESSION_SECONDS = 86_400;

/** Slide `lastActivityAt` at most once every 5 minutes so normal browsing does not re-encrypt every request. */
export const ACTIVITY_TOUCH_INTERVAL_MS = 300_000;

export const PULSE_SESSION_COOKIES = [
  '__Secure-authjs.session-token',
  'authjs.session-token',
] as const;

export const PULSE_CSRF_COOKIES = ['__Host-authjs.csrf-token', 'authjs.csrf-token'] as const;

/** Auth.js splits a session cookie at 4096 - 160 bytes (`@auth/core` SessionStore). */
export const AUTHJS_SESSION_CHUNK_SIZE = 3936;

const SESSION_COOKIE_ATTRS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/',
};

const CHUNK_INDEX_RE = /^[0-9]+$/;

export type SessionEnv = Record<string, string | undefined>;

export interface SessionTimeouts {
  idleSeconds: number;
  maxSeconds: number;
}

const INT_RE = /^[0-9]+$/;

function parseOneStrict(env: SessionEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!INT_RE.test(trimmed)) {
    throw new Error(
      `pulse config: ${name} must be an integer between ${MIN_SESSION_SECONDS} and ${MAX_SESSION_SECONDS} seconds (got ${raw})`,
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < MIN_SESSION_SECONDS || value > MAX_SESSION_SECONDS) {
    throw new Error(
      `pulse config: ${name} must be between ${MIN_SESSION_SECONDS} and ${MAX_SESSION_SECONDS} seconds (got ${value})`,
    );
  }
  return value;
}

/**
 * Strict parser for `buildConfig()` / startup validation: fails closed on non-integer,
 * out-of-range, or inconsistent (`PULSE_SESSION_MAX_SECONDS < PULSE_SESSION_IDLE_SECONDS`) values.
 */
export function parseSessionTimeoutsStrict(env: SessionEnv = process.env): SessionTimeouts {
  const idleSeconds = parseOneStrict(
    env,
    'PULSE_SESSION_IDLE_SECONDS',
    DEFAULT_SESSION_IDLE_SECONDS,
  );
  const maxSeconds = parseOneStrict(env, 'PULSE_SESSION_MAX_SECONDS', DEFAULT_SESSION_MAX_SECONDS);
  if (maxSeconds < idleSeconds) {
    throw new Error(
      `pulse config: PULSE_SESSION_MAX_SECONDS (${maxSeconds}) must be >= PULSE_SESSION_IDLE_SECONDS (${idleSeconds})`,
    );
  }
  return { idleSeconds, maxSeconds };
}

function parseOneSafe(env: SessionEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? '').trim();
  if (!raw || !INT_RE.test(raw)) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < MIN_SESSION_SECONDS || value > MAX_SESSION_SECONDS) {
    return fallback;
  }
  return value;
}

/**
 * Non-throwing parser for Edge middleware: reads valid overrides and falls back to the
 * 12h / 24h defaults, clamping `maxSeconds >= idleSeconds`.
 */
export function sessionTimeoutsFromEnv(env: SessionEnv = process.env): SessionTimeouts {
  const idleSeconds = parseOneSafe(env, 'PULSE_SESSION_IDLE_SECONDS', DEFAULT_SESSION_IDLE_SECONDS);
  const rawMax = parseOneSafe(env, 'PULSE_SESSION_MAX_SECONDS', DEFAULT_SESSION_MAX_SECONDS);
  return { idleSeconds, maxSeconds: Math.max(rawMax, idleSeconds) };
}

export type SessionInvalidReason =
  | 'operator-expired'
  | 'hub-refresh-failed'
  | 'missing-timestamps'
  | 'max-lifespan'
  | 'idle-timeout';

export type SessionEvaluation =
  | { valid: false; reason: SessionInvalidReason }
  | {
      valid: true;
      operator: boolean;
      lastActivityAt: number;
      maxExpiresAt: number;
      effectiveExpiresAt: number;
      needsActivityTouch: boolean;
    };

export interface EvaluateSessionOptions {
  mode: 'hub' | 'spoke';
  idleSeconds: number;
  maxSeconds: number;
  now?: number;
  /** True in middleware (fail closed on missing timestamps); false in unit tests with synthetic JWTs. */
  requireTimestamps?: boolean;
}

function finiteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * Decide whether an Auth.js JWT session token is still live.
 * Enforces operator 15m expiry, permanent hub refresh failure, absolute max lifespan, and idle timeout.
 */
export function evaluateSession(
  token: Record<string, unknown> | null | undefined,
  opts: EvaluateSessionOptions,
): SessionEvaluation {
  if (!token || typeof token !== 'object') {
    return { valid: false, reason: 'missing-timestamps' };
  }
  const now = opts.now ?? Date.now();

  if (token.operator === true) {
    const exp = finiteNumber(token.operatorExpiresAt);
    if (exp === null || now >= exp) {
      return { valid: false, reason: 'operator-expired' };
    }
    return {
      valid: true,
      operator: true,
      lastActivityAt: now,
      maxExpiresAt: exp,
      effectiveExpiresAt: exp,
      needsActivityTouch: false,
    };
  }

  const hub = token.hub;
  if (
    opts.mode === 'hub' &&
    hub &&
    typeof hub === 'object' &&
    (hub as { error?: unknown }).error === 'refresh-failed'
  ) {
    return { valid: false, reason: 'hub-refresh-failed' };
  }

  // Spoke Pulse keeps the previous Auth.js lifetime. Idle, absolute, and
  // missing-timestamp enforcement apply only to Hub Pulse.
  if (opts.mode === 'spoke') {
    return {
      valid: true,
      operator: false,
      lastActivityAt: finiteNumber(token.lastActivityAt) ?? now,
      maxExpiresAt: finiteNumber(token.sessionMaxExpiresAt) ?? now + opts.maxSeconds * 1000,
      effectiveExpiresAt: now + opts.maxSeconds * 1000,
      needsActivityTouch: false,
    };
  }

  const maxExpiresAt = finiteNumber(token.sessionMaxExpiresAt);
  const lastActivityAt = finiteNumber(token.lastActivityAt);

  if (maxExpiresAt === null || lastActivityAt === null) {
    if (opts.requireTimestamps) {
      return { valid: false, reason: 'missing-timestamps' };
    }
    return {
      valid: true,
      operator: false,
      lastActivityAt: now,
      maxExpiresAt: now + opts.maxSeconds * 1000,
      effectiveExpiresAt: now + opts.idleSeconds * 1000,
      needsActivityTouch: false,
    };
  }

  if (now >= maxExpiresAt) {
    return { valid: false, reason: 'max-lifespan' };
  }

  const idleExpiresAt = lastActivityAt + opts.idleSeconds * 1000;
  if (now >= idleExpiresAt) {
    return { valid: false, reason: 'idle-timeout' };
  }

  return {
    valid: true,
    operator: false,
    lastActivityAt,
    maxExpiresAt,
    effectiveExpiresAt: Math.min(maxExpiresAt, idleExpiresAt),
    needsActivityTouch: now - lastActivityAt >= ACTIVITY_TOUCH_INTERVAL_MS,
  };
}

function cookieSecure(name: string): boolean {
  return name.startsWith('__Secure-') || name.startsWith('__Host-');
}

function expireCookie(res: NextResponse, name: string): void {
  res.cookies.set(name, '', {
    expires: new Date(0),
    maxAge: 0,
    ...SESSION_COOKIE_ATTRS,
    secure: cookieSecure(name),
  });
}

/** Cookie names from a raw `Cookie` header, in request order. */
export function cookieNamesFromHeader(cookieHeader: string | null | undefined): string[] {
  if (!cookieHeader) return [];
  const names: string[] = [];
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    names.push(eq === -1 ? trimmed : trimmed.slice(0, eq));
  }
  return names;
}

/** True for a Pulse session cookie base name or an Auth.js chunk (`<name>.N`). */
export function isPulseSessionCookieName(name: string): boolean {
  return PULSE_SESSION_COOKIES.some((base) => {
    if (name === base) return true;
    if (!name.startsWith(`${base}.`)) return false;
    return CHUNK_INDEX_RE.test(name.slice(base.length + 1));
  });
}

function sessionCookieNamesForBase(base: string, cookieHeader?: string | null): string[] {
  const names = new Set<string>([base]);
  for (const name of cookieNamesFromHeader(cookieHeader)) {
    if (
      name === base ||
      (name.startsWith(`${base}.`) && CHUNK_INDEX_RE.test(name.slice(base.length + 1)))
    ) {
      names.add(name);
    }
  }
  return [...names];
}

/** Clear Auth.js session cookies (and optionally CSRF cookies) on a NextResponse. */
export function clearPulseSessionCookies(
  res: NextResponse,
  opts: { includeCsrf?: boolean; cookieHeader?: string | null } = {},
): NextResponse {
  const names = new Set<string>(
    opts.includeCsrf
      ? [...PULSE_SESSION_COOKIES, ...PULSE_CSRF_COOKIES]
      : [...PULSE_SESSION_COOKIES],
  );
  for (const name of cookieNamesFromHeader(opts.cookieHeader)) {
    if (isPulseSessionCookieName(name)) names.add(name);
  }
  for (const name of names) expireCookie(res, name);
  return res;
}

/**
 * Write a re-encoded session using the Auth.js chunking scheme.
 * Clears the base cookie and any stale `<name>.N` chunks from the request.
 */
export function writePulseSessionCookie(
  res: NextResponse,
  opts: {
    cookieName: string;
    value: string;
    secure: boolean;
    maxAge: number;
    cookieHeader?: string | null;
  },
): NextResponse {
  const chunkCount = Math.max(1, Math.ceil(opts.value.length / AUTHJS_SESSION_CHUNK_SIZE));
  const nextNames = new Set<string>();
  if (chunkCount === 1) nextNames.add(opts.cookieName);
  else {
    for (let i = 0; i < chunkCount; i++) nextNames.add(`${opts.cookieName}.${i}`);
  }
  for (const name of sessionCookieNamesForBase(opts.cookieName, opts.cookieHeader)) {
    if (!nextNames.has(name)) expireCookie(res, name);
  }
  if (chunkCount > 1) expireCookie(res, opts.cookieName);

  const attrs = { ...SESSION_COOKIE_ATTRS, secure: opts.secure, maxAge: opts.maxAge };
  if (chunkCount === 1) {
    res.cookies.set(opts.cookieName, opts.value, attrs);
  } else {
    for (let i = 0; i < chunkCount; i++) {
      const start = i * AUTHJS_SESSION_CHUNK_SIZE;
      res.cookies.set(
        `${opts.cookieName}.${i}`,
        opts.value.slice(start, start + AUTHJS_SESSION_CHUNK_SIZE),
        attrs,
      );
    }
  }
  return res;
}

/** True when a raw Cookie header carries a Pulse session cookie or one of its chunks. */
export function hasSessionCookieHeader(cookieHeader: string | null | undefined): boolean {
  return cookieNamesFromHeader(cookieHeader).some(isPulseSessionCookieName);
}
