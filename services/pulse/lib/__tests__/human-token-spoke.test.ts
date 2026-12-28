/**
 * lib/human/token.ts humanAccessFor and the Integrations credential gate: a spoke hands out the person's token only to
 * a Pulse admin or spoke admin (never a viewer or an operator session, even if a token sits in the JWT), and the hub
 * accessor stays hub-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  jwt: null as null | Record<string, unknown>,
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next-auth/jwt', () => ({ getToken: async () => state.jwt }));
vi.mock('@/lib/auth', () => ({
  auth: async () => (state.user ? { user: state.user } : null),
  authSecret: () => 'x'.repeat(32),
  refreshDeps: () => ({
    tokenUrl: 'https://auth.example.test/realms/client-acme/protocol/openid-connect/token',
    clientId: 'pulse',
    clientSecret: 's',
  }),
}));

import { getHumanAccess } from '../hub/human-token';
import { humanAccessFor, sessionIdentityProvider } from '../human/token';
import { CREDENTIALS_VIEWER_NOTICE } from '../integrations/credential-catalog';
import {
  CREDENTIALS_REAUTH_NOTICE,
  CREDENTIALS_SPOKE_ADMIN_NOTICE,
  credentialGate,
} from '../integrations/credential-gate';

const ACCESS = 'eyJhbGciOiJSUzI1NiJ9.lead.SIGNATURE-HUMAN';
const ADMIN = { id: 'lead', roles: ['pulse-admin', 'pulse-viewer', 'spoke-admin'] };

beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  state.user = ADMIN;
  state.jwt = { hub: { accessToken: ACCESS, expiresAt: Date.now() + 300_000, refreshToken: 'r' } };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('humanAccessFor', () => {
  it('spoke: a Pulse admin, spoke admin or tenant-realm hub admin gets the token; the hub accessor gets nothing on a spoke', async () => {
    expect(await humanAccessFor('spoke')).toEqual({ token: ACCESS, state: 'active' });
    state.user = { id: 'sa', roles: ['spoke-admin'] };
    expect((await humanAccessFor('spoke')).token).toBe(ACCESS);
    // A tenant-realm hub admin approves this spoke's production publish (sitepublish.js), so their session
    // keeps the token that approval forwards (2026-10-29: no second Keycloak login).
    state.user = { id: 'ha', roles: ['hub-admin', 'pulse-viewer'] };
    expect((await humanAccessFor('spoke')).token).toBe(ACCESS);
    expect(await getHumanAccess()).toEqual({ token: null, state: 'none' });
    expect(await humanAccessFor('hub')).toEqual({ token: null, state: 'none' });
  });

  it('spoke: a viewer, an operator session or no session gets nothing, even with a token in the JWT', async () => {
    for (const user of [
      { id: 'v', roles: ['pulse-viewer'] },
      { id: 'u', roles: ['spoke-user', 'pulse-viewer'] },
      { ...ADMIN, operator: true },
      null,
    ]) {
      state.user = user;
      expect(await humanAccessFor('spoke'), JSON.stringify(user)).toEqual({
        token: null,
        state: 'none',
      });
    }
  });

  it('hub mode: the hub accessor works as before and the spoke accessor gets nothing', async () => {
    process.env.PULSE_MODE = 'hub';
    expect((await getHumanAccess()).token).toBe(ACCESS);
    expect(await humanAccessFor('spoke')).toEqual({ token: null, state: 'none' });
  });

  it('no token kept or a refused refresh: fail closed', async () => {
    state.jwt = {};
    expect(await humanAccessFor('spoke')).toEqual({ token: null, state: 'none' });
    state.jwt = { hub: { error: 'refresh-failed' } };
    expect(await humanAccessFor('spoke')).toEqual({ token: null, state: 'reauth' });
  });
});

describe('sessionIdentityProvider', () => {
  const idToken = (claims: Record<string, unknown>) =>
    `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  it('returns the idp alias of a brokered sign-in and null for a realm login, no claim or no session', async () => {
    state.jwt = { idToken: idToken({ sub: 'kc-1', idp: 'google' }) };
    expect(await sessionIdentityProvider()).toBe('google');
    state.jwt = { idToken: idToken({ sub: 'kc-1' }) };
    expect(await sessionIdentityProvider()).toBeNull();
    state.jwt = { idToken: idToken({ idp: '' }) };
    expect(await sessionIdentityProvider()).toBeNull();
    state.jwt = { idToken: 'not-a-jwt' };
    expect(await sessionIdentityProvider()).toBeNull();
    state.jwt = {};
    expect(await sessionIdentityProvider()).toBeNull();
    state.jwt = null;
    expect(await sessionIdentityProvider()).toBeNull();
    // No token material is returned, only the alias.
    state.jwt = {
      idToken: idToken({ idp: 'google', access: ACCESS }),
      hub: { accessToken: ACCESS },
    };
    expect(await sessionIdentityProvider()).toBe('google');
  });
});

describe('credentialGate', () => {
  it('enabled only for a Pulse admin in spoke-admins with a usable token; the gate carries no token', async () => {
    const on = await credentialGate(ADMIN);
    expect(on).toEqual({ enabled: true });
    expect(JSON.stringify(on)).not.toContain('SIGNATURE');
    expect(await credentialGate({ id: 'v', roles: ['pulse-viewer', 'spoke-admin'] })).toEqual({
      enabled: false,
      reason: CREDENTIALS_VIEWER_NOTICE,
    });
    expect(await credentialGate(undefined)).toEqual({
      enabled: false,
      reason: CREDENTIALS_VIEWER_NOTICE,
    });
    expect(await credentialGate({ id: 'pa', roles: ['pulse-admin'] })).toEqual({
      enabled: false,
      reason: CREDENTIALS_SPOKE_ADMIN_NOTICE,
    });
    state.jwt = {};
    expect(await credentialGate(ADMIN)).toEqual({
      enabled: false,
      reason: CREDENTIALS_REAUTH_NOTICE,
      signIn: '/auth/signin?callbackUrl=%2Fadmin',
    });
  });
});
