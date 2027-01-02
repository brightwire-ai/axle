import { NextResponse } from 'next/server';
import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_TOUCH_INTERVAL_MS,
  clearPulseSessionCookies,
  DEFAULT_SESSION_IDLE_SECONDS,
  DEFAULT_SESSION_MAX_SECONDS,
  evaluateSession,
  hasSessionCookieHeader,
  parseSessionTimeoutsStrict,
  sessionTimeoutsFromEnv,
} from '../session-policy';

const NOW = Date.parse('2026-12-31T12:00:00Z');

describe('parseSessionTimeoutsStrict', () => {
  it('defaults to 12h idle and 24h max', () => {
    expect(parseSessionTimeoutsStrict({})).toEqual({
      idleSeconds: DEFAULT_SESSION_IDLE_SECONDS,
      maxSeconds: DEFAULT_SESSION_MAX_SECONDS,
    });
    expect(parseSessionTimeoutsStrict({})).toEqual({
      idleSeconds: 43_200,
      maxSeconds: 86_400,
    });
  });

  it('accepts valid integer overrides', () => {
    expect(
      parseSessionTimeoutsStrict({
        PULSE_SESSION_IDLE_SECONDS: '3600',
        PULSE_SESSION_MAX_SECONDS: '14400',
      }),
    ).toEqual({ idleSeconds: 3600, maxSeconds: 14_400 });
  });

  it('rejects non-integers, out-of-range values, and max < idle', () => {
    expect(() => parseSessionTimeoutsStrict({ PULSE_SESSION_IDLE_SECONDS: '12h' })).toThrow(
      /PULSE_SESSION_IDLE_SECONDS/,
    );
    expect(() => parseSessionTimeoutsStrict({ PULSE_SESSION_IDLE_SECONDS: '60' })).toThrow(
      /between 300 and 86400/,
    );
    expect(() => parseSessionTimeoutsStrict({ PULSE_SESSION_MAX_SECONDS: '90000' })).toThrow(
      /between 300 and 86400/,
    );
    expect(() =>
      parseSessionTimeoutsStrict({
        PULSE_SESSION_IDLE_SECONDS: '7200',
        PULSE_SESSION_MAX_SECONDS: '3600',
      }),
    ).toThrow(/PULSE_SESSION_MAX_SECONDS.*>=.*PULSE_SESSION_IDLE_SECONDS/);
  });
});

describe('sessionTimeoutsFromEnv', () => {
  it('uses the same strict parser as startup', () => {
    expect(sessionTimeoutsFromEnv({})).toEqual(parseSessionTimeoutsStrict({}));
    expect(() => sessionTimeoutsFromEnv({ PULSE_SESSION_IDLE_SECONDS: 'bad' })).toThrow(
      /PULSE_SESSION_IDLE_SECONDS/,
    );
    expect(() =>
      sessionTimeoutsFromEnv({
        PULSE_SESSION_IDLE_SECONDS: '10800',
        PULSE_SESSION_MAX_SECONDS: '7200',
      }),
    ).toThrow(/PULSE_SESSION_MAX_SECONDS.*>=.*PULSE_SESSION_IDLE_SECONDS/);
  });
});

describe('evaluateSession', () => {
  const base = { mode: 'hub' as const, idleSeconds: 3600, maxSeconds: 7200, now: NOW };

  it('accepts an active session and requests activity touch after 5 minutes', () => {
    const fresh = evaluateSession(
      { sessionMaxExpiresAt: NOW + 7_200_000, lastActivityAt: NOW - 60_000 },
      base,
    );
    expect(fresh).toEqual({
      valid: true,
      operator: false,
      lastActivityAt: NOW - 60_000,
      maxExpiresAt: NOW + 7_200_000,
      effectiveExpiresAt: NOW + 3_540_000,
      needsActivityTouch: false,
    });

    const slide = evaluateSession(
      {
        sessionMaxExpiresAt: NOW + 7_200_000,
        lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS,
      },
      base,
    );
    expect(slide.valid).toBe(true);
    if (slide.valid) expect(slide.needsActivityTouch).toBe(true);
  });

  it('rejects idle-expired and max-lifespan-expired sessions', () => {
    expect(
      evaluateSession(
        { sessionMaxExpiresAt: NOW + 3_600_000, lastActivityAt: NOW - 3_600_000 },
        base,
      ),
    ).toEqual({ valid: false, reason: 'idle-timeout' });

    expect(
      evaluateSession({ sessionMaxExpiresAt: NOW, lastActivityAt: NOW - 1_000 }, base),
    ).toEqual({ valid: false, reason: 'max-lifespan' });
  });

  it('does not use iat for idle or max lifespan and fails closed when timestamps are required', () => {
    const iatSec = Math.floor((NOW - 1_000) / 1000);
    expect(evaluateSession({ iat: iatSec }, { ...base, requireTimestamps: true })).toEqual({
      valid: false,
      reason: 'missing-timestamps',
    });
    expect(evaluateSession({}, { ...base, requireTimestamps: true })).toEqual({
      valid: false,
      reason: 'missing-timestamps',
    });
    expect(evaluateSession({ iat: iatSec }, { ...base, requireTimestamps: false }).valid).toBe(
      true,
    );
  });

  it('does not apply idle, max, or missing-timestamp enforcement in spoke mode', () => {
    const spoke = { ...base, mode: 'spoke' as const, requireTimestamps: true };
    expect(evaluateSession({ iat: Math.floor((NOW - 1_000) / 1000) }, spoke).valid).toBe(true);
    expect(
      evaluateSession(
        { sessionMaxExpiresAt: NOW + 3_600_000, lastActivityAt: NOW - 13 * 3_600_000 },
        spoke,
      ).valid,
    ).toBe(true);
  });

  it('rejects hub refresh-failed sessions in hub mode only', () => {
    const t = {
      hub: { error: 'refresh-failed' },
      sessionMaxExpiresAt: NOW + 3_600_000,
      lastActivityAt: NOW - 1_000,
    };
    expect(evaluateSession(t, { ...base, mode: 'hub' })).toEqual({
      valid: false,
      reason: 'hub-refresh-failed',
    });
    expect(evaluateSession(t, { ...base, mode: 'spoke' }).valid).toBe(true);
  });

  it('enforces operator 15m expiry without activity sliding', () => {
    expect(evaluateSession({ operator: true, operatorExpiresAt: NOW + 10_000 }, base)).toEqual({
      valid: true,
      operator: true,
      lastActivityAt: NOW,
      maxExpiresAt: NOW + 10_000,
      effectiveExpiresAt: NOW + 10_000,
      needsActivityTouch: false,
    });
    expect(evaluateSession({ operator: true, operatorExpiresAt: NOW }, base)).toEqual({
      valid: false,
      reason: 'operator-expired',
    });
  });
});

describe('cookie helpers', () => {
  it('clears session cookies (and CSRF cookies when requested)', () => {
    const res = clearPulseSessionCookies(NextResponse.next(), { includeCsrf: true });
    const names = res.cookies.getAll().map((c) => c.name);
    expect(names).toEqual([
      '__Secure-authjs.session-token',
      'authjs.session-token',
      '__Host-authjs.csrf-token',
      'authjs.csrf-token',
    ]);
    for (const c of res.cookies.getAll()) {
      expect(c.maxAge).toBe(0);
      expect(c.value).toBe('');
    }
  });

  it('clears chunked Auth.js session cookies present on the request', () => {
    const res = clearPulseSessionCookies(NextResponse.next(), {
      cookieHeader:
        '__Secure-authjs.session-token.0=aaa; __Secure-authjs.session-token.1=bbb; authjs.session-token.0=ccc',
    });
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token.0')?.maxAge).toBe(0);
  });

  it('detects Auth.js session cookies in raw headers', () => {
    expect(hasSessionCookieHeader('foo=bar; __Secure-authjs.session-token=abc')).toBe(true);
    expect(hasSessionCookieHeader('authjs.session-token=abc')).toBe(true);
    expect(hasSessionCookieHeader('__Secure-authjs.session-token.0=aaa')).toBe(true);
    expect(hasSessionCookieHeader('authjs.session-token.1=bbb')).toBe(true);
    expect(hasSessionCookieHeader('foo=bar; other-authjs.session-token=abc')).toBe(false);
    expect(hasSessionCookieHeader('__Secure-authjs.session-token.x=abc')).toBe(false);
    expect(hasSessionCookieHeader(null)).toBe(false);
  });
});
