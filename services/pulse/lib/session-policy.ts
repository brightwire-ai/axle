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
  const idleSeconds = parseOneSafe(
    env,
    'PULSE_SESSION_IDLE_SECONDS',
    DEFAULT_SESSION_IDLE_SECONDS,
  );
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

  const iatSec = finiteNumber(token.iat);
  const iatMs = iatSec !== null ? iatSec * 1000 : null;
  const maxExpiresAt =
    finiteNumber(token.sessionMaxExpiresAt) ??
    (iatMs !== null ? iatMs + opts.maxSeconds * 1000 : null);
  const lastActivityAt = finiteNumber(token.lastActivityAt) ?? iatMs;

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

/** Clear Auth.js session cookies (and optionally CSRF cookies) on a NextResponse. */
export function clearPulseSessionCookies(
  res: NextResponse,
  opts: { includeCsrf?: boolean } = {},
): NextResponse {
  const names: readonly string[] = opts.includeCsrf
    ? [...PULSE_SESSION_COOKIES, ...PULSE_CSRF_COOKIES]
    : PULSE_SESSION_COOKIES;
  for (const name of names) {
    res.cookies.set(name, '', {
      expires: new Date(0),
      maxAge: 0,
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: name.startsWith('__Secure-') || name.startsWith('__Host-'),
    });
  }
  return res;
}

/** True when a raw Cookie header carries either Auth.js session cookie name. */
export function hasSessionCookieHeader(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return cookieHeader
    .split(';')
    .map((part) => part.trim())
    .some((part) => PULSE_SESSION_COOKIES.some((name) => part.startsWith(`${name}=`)));
}
