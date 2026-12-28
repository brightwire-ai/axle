/**
 * /website/publish/confirm: the publish roles are recomputed from the current ID and access tokens, not
 * only the session's sign-in snapshot (2026-11-01: a 14-day session can predate the group grant, and a
 * session without a publish role keeps no token to recheck). A spoke-admin or hub-admin session
 * whose stored token is missing or dead (refresh refused, or a transient refresh failure) is asked for an
 * ordinary Pulse re-sign-in that returns here — never /api/website/stepup/start, which (prompt=login,
 * max_age=0) cannot complete for an identity-provider-brokered Keycloak user. A session with no publish
 * role in any checked source — pulse-admin, spoke-users, viewers — is refused with a readable page once
 * current evidence was checked (a usable token or a fresh ID token); with only an old sign-in to go on it
 * gets one ordinary re-sign-in first. Never the step-up: a non-admin must not loop on Keycloak's login page. The page logs the
 * chosen path and the claim sources checked (names and types only), without token material.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'test-auth-secret-0123456789abcdef';
const CNF = 'conf-1';
const TOKEN = 'session-access-token-SIGNATURE';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; email?: string },
  access: { token: null, state: 'none' } as {
    token: string | null;
    state: 'none' | 'reauth' | 'retry' | 'active';
  },
  idClaims: null as Record<string, unknown> | null,
  cookie: '' as string,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'pulse_website_stepup' ? { value: state.cookie } : undefined),
  }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/human/token', () => ({
  humanAccessFor: async () => state.access,
  sessionIdTokenClaims: async () => state.idClaims,
}));
vi.mock('@/lib/modules', () => ({ isFeatureEnabled: () => true }));
vi.mock('@/app/website/publish/confirm/confirm-panel', async () => {
  const { createElement } = await import('react');
  return {
    // Stand-in for the client panel: surface the props the page chose.
    ConfirmPanel: (props: Record<string, unknown>) =>
      createElement('div', { 'data-panel': JSON.stringify(props) }),
  };
});

import { type StepupCookie, sealStepup } from '@/lib/website/stepup';
import ConfirmPage from '../page';

const CASEY = {
  id: 'kc-sub-1',
  roles: ['spoke-admin', 'pulse-viewer'],
  email: 'casey@example.test',
};

/** A decodable access token carrying `claims` (the page recomputes publish roles from it). */
function tokenWith(claims: Record<string, unknown>): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'RS256' })}.${b({ ...claims, exp: 1 })}.SIGNATURE-ACCESS`;
}

/** Signs in as `user` and seals this tab's confirmation cookie for that user (the page refuses a cookie sealed for another one). */
function signInAs(
  user: { id: string; roles: string[]; email?: string },
  extra: Partial<StepupCookie> = {},
) {
  state.user = user;
  state.cookie = sealStepup(
    {
      v: 1,
      confirmationId: CNF,
      requestId: 'req-1',
      nonce: 'n',
      action: 'approve',
      note: null,
      userId: user.id,
      summary: { host: null, sha: null, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
      exp: Date.now() + 60_000,
      ...extra,
    },
    SECRET,
  );
}

async function renderPage(sp: Record<string, string | string[] | undefined> = { c: CNF }) {
  const el = await ConfirmPage({ searchParams: Promise.resolve(sp) });
  return renderToStaticMarkup(el);
}

beforeEach(() => {
  process.env.PULSE_AUTH_SECRET = SECRET;
  state.user = CASEY;
  state.access = { token: null, state: 'none' };
  state.idClaims = null;
  const cookie: StepupCookie = {
    v: 1,
    confirmationId: CNF,
    requestId: 'req-1',
    nonce: 'nonce-abc',
    action: 'approve',
    note: null,
    userId: CASEY.id,
    summary: {
      host: 'www.sample.example.test',
      sha: 'a'.repeat(40),
      builtAt: '2026-10-30T21:00:00Z',
      changedRoutes: [],
      changedRoutesTotal: 0,
    },
    exp: Date.now() + 60_000,
  };
  state.cookie = sealStepup(cookie, SECRET);
});
afterEach(() => {
  delete process.env.PULSE_AUTH_SECRET;
});

describe('confirm page route choice', () => {
  it('a spoke-admin with a refused refresh (token reauth) is sent to an ordinary re-sign-in, never the step-up', async () => {
    state.access = { token: null, state: 'reauth' };
    const html = await renderPage();
    expect(html).toContain('Renew your sign-in to confirm');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(html).toContain(CASEY.email!);
    expect(html).toContain(
      `/auth/signin?callbackUrl=${encodeURIComponent(`/website/publish/confirm?c=${CNF}`)}`,
    );
    expect(html).not.toContain('/api/website/stepup/start');
    expect(html).not.toContain('Confirmation unavailable');
  });

  it('a spoke-admin with no stored token (state none) gets the same re-sign-in', async () => {
    state.access = { token: null, state: 'none' };
    const html = await renderPage();
    expect(html).toContain('Renew your sign-in to confirm');
    expect(html).toContain('/auth/signin?callbackUrl=');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('a spoke-admin with a transient refresh failure (state retry) is not sent to the step-up either', async () => {
    state.access = { token: null, state: 'retry' };
    const html = await renderPage();
    expect(html).toContain('Renew your sign-in to confirm');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('after the re-sign-in (a fresh token set) the decision confirms on the session path', async () => {
    state.access = { token: TOKEN, state: 'active' };
    const html = await renderPage();
    const panel = JSON.parse(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      /<div data-panel="([^"]*)"/.exec(html)![1].replace(/&quot;/g, '"'),
    ) as Record<string, unknown>;
    expect(panel.viaSession).toBe(true);
    expect(panel.signedInAs).toBe(CASEY.email);
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('recomputes the role at confirm time: a session frozen as pulse-viewer whose access token carries spoke-admins confirms on the session path', async () => {
    // The incident shape: the 14-day session snapshotted its roles before the spoke-admins grant.
    state.user = { id: 'kc-sub-1', roles: ['pulse-viewer'], email: 'casey@example.test' };
    state.access = { token: tokenWith({ groups: ['spoke-admins'] }), state: 'active' };
    const html = await renderPage();
    expect(html).toContain('data-panel');
    const panel = JSON.parse(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      /<div data-panel="([^"]*)"/.exec(html)![1].replace(/&quot;/g, '"'),
    ) as Record<string, unknown>;
    expect(panel.viaSession).toBe(true);
    expect(html).not.toContain('/api/website/stepup/start');
    expect(html).not.toContain('cannot confirm');
  });

  it('a role found only on the ID token (a /path string groups claim) with no usable token is an ordinary re-sign-in', async () => {
    state.user = { id: 'kc-sub-1', roles: ['pulse-viewer'], email: 'casey@example.test' };
    state.access = { token: null, state: 'none' };
    state.idClaims = { groups: '/spoke-admins' };
    const html = await renderPage();
    expect(html).toContain('Renew your sign-in to confirm');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('a pulse-admin session, even with a usable token, is refused readably and never sent to /api/website/stepup/start', async () => {
    signInAs({
      id: 'kc-sub-3',
      roles: ['pulse-admin', 'pulse-viewer'],
      email: 'lead@example.test',
    });
    state.access = { token: tokenWith({ groups: ['pulse-admins'] }), state: 'active' };
    state.idClaims = { groups: ['pulse-admins'] };
    const html = await renderPage();
    expect(html).toContain('This account cannot confirm this decision');
    expect(html).toContain('ask a spoke-admin or hub-admin');
    expect(html).toContain('/auth/signin?callbackUrl=');
    expect(html).not.toContain('/api/website/stepup/start');
    expect(html).not.toContain('data-panel');
    expect(html).not.toContain('Renew your sign-in');
  });

  it('a spoke-users session is refused the same way, with no step-up redirect', async () => {
    signInAs({ id: 'kc-sub-4', roles: ['spoke-user', 'pulse-viewer'], email: 'sam@example.test' });
    state.access = { token: TOKEN, state: 'active' };
    state.idClaims = { groups: 'spoke-users' };
    const html = await renderPage();
    expect(html).toContain('This account cannot confirm this decision');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('a session that predates the grant (no role anywhere, only sign-in-time evidence) gets one ordinary re-sign-in, not a refusal or the step-up', async () => {
    // A real spoke-admins member granted after a 14-day sign-in: the snapshot says pulse-viewer, no token was
    // kept for a viewer, and the sign-in ID token is old. Only a fresh sign-in can show the current groups.
    signInAs({ id: 'kc-sub-5', roles: ['pulse-viewer'], email: 'casey@example.test' });
    state.access = { token: null, state: 'none' };
    state.idClaims = { sub: 'kc-sub-5', iat: Math.floor(Date.now() / 1000) - 3 * 86_400 };
    const html = await renderPage();
    expect(html).toContain('Renew your sign-in to confirm');
    expect(html).toContain('may predate a recent grant');
    expect(html).toContain(
      `/auth/signin?callbackUrl=${encodeURIComponent(`/website/publish/confirm?c=${CNF}`)}`,
    );
    expect(html).not.toContain('This account cannot confirm');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('after that re-sign-in: the member confirms on the session path; a non-member is refused, never sent round again', async () => {
    const now = Math.floor(Date.now() / 1000);
    // Member: the fresh sign-in carries spoke-admins (the realm's default `groups` scope), so the session
    // roles include spoke-admin and a token is kept.
    signInAs({
      id: 'kc-sub-5',
      roles: ['spoke-admin', 'pulse-viewer'],
      email: 'casey@example.test',
    });
    state.access = { token: tokenWith({ groups: ['spoke-admins'] }), state: 'active' };
    state.idClaims = { groups: ['spoke-admins'], iat: now };
    let html = await renderPage();
    const panel = JSON.parse(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      /<div data-panel="([^"]*)"/.exec(html)![1].replace(/&quot;/g, '"'),
    ) as Record<string, unknown>;
    expect(panel.viaSession).toBe(true);
    // Non-member: still no role, no token kept for a viewer, but the ID token is fresh — current evidence.
    signInAs({ id: 'kc-sub-6', roles: ['pulse-viewer'], email: 'viewer@example.test' });
    state.access = { token: null, state: 'none' };
    state.idClaims = { groups: ['pulse-viewers'], iat: now };
    html = await renderPage();
    expect(html).toContain('This account cannot confirm this decision');
    expect(html).toContain('sign out and sign in again');
    expect(html).not.toContain('Renew your sign-in');
    expect(html).not.toContain('/api/website/stepup/start');
  });

  it('a completed step-up whose ID token carries no publish role is refused, not shown the confirm panel', async () => {
    const stepupId = tokenWith({ groups: ['pulse-viewers'], nonce: 'n' });
    signInAs(
      { id: 'kc-sub-7', roles: ['pulse-viewer'], email: 'viewer@example.test' },
      { idToken: stepupId },
    );
    state.access = { token: null, state: 'none' };
    const html = await renderPage();
    expect(html).toContain('This account cannot confirm this decision');
    expect(html).not.toContain('data-panel');
  });

  it('logs the chosen path, the reason and the claim sources checked (names and types only), with no token material', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    state.access = { token: null, state: 'reauth' };
    state.idClaims = { groups: '/spoke-admins' };
    await renderPage();
    state.access = { token: tokenWith({ groups: ['spoke-admins'] }), state: 'active' };
    await renderPage();
    signInAs({ id: 'kc-sub-2', roles: ['spoke-user'], email: 'sam@example.test' });
    state.idClaims = { groups: ['spoke-users'] };
    state.access = { token: tokenWith({ aud: 'pulse' }), state: 'active' };
    const html = await renderPage();
    expect(html).toContain('This account cannot confirm this decision');
    const lines = info.mock.calls.map((a) => String(a[0]));
    const joined = lines.join('\n');
    expect(joined).toMatch(
      /\[website-confirm\] c=conf-1 action=approve route=resign reason=token-reauth sources=session-roles,id-token:groups=string/,
    );
    expect(joined).toMatch(
      /\[website-confirm\] c=conf-1 action=approve route=session reason=ok sources=session-roles,id-token:groups=string,access-token:groups=array/,
    );
    expect(joined).toMatch(
      /\[website-confirm\] c=conf-1 action=approve route=refuse reason=role-missing sources=session-roles,id-token:groups=array,access-token:no-role-claims/,
    );
    for (const line of lines) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain('SIGNATURE-ACCESS');
      expect(line).not.toContain('spoke-admins');
      expect(line).not.toContain('example.test');
    }
    info.mockRestore();
  });

  it('a brokered step-up failure is shown as a readable message on the confirm page', async () => {
    const html = await renderPage({ c: CNF, error: 'brokered' });
    expect(html).toContain('identity provider');
    expect(html).toContain('spoke-admin or hub-admin confirms without it');
  });
});
