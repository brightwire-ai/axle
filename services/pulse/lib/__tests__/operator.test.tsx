/**
 * MS11 hub-admin operator sign-in: the axle-operator provider's authorize() (happy, expired, replayed, malformed,
 * unconfigured), the 15-minute viewer-only session in the jwt/session callbacks, the read-only gates (isAdmin,
 * requireRole("admin"), the middleware's method rule), next-path validation and the banner.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authMock = vi.hoisted(() => ({
  session: null as unknown,
  signIn: vi.fn(async (...args: unknown[]) => (args.length ? undefined : undefined)),
}));
vi.mock('next-auth', () => ({
  default: () => ({
    handlers: {},
    auth: async () => authMock.session,
    signIn: (...a: unknown[]) => authMock.signIn(...a),
    signOut: async () => undefined,
  }),
}));
vi.mock('next-auth/providers/keycloak', () => ({
  default: (o: Record<string, unknown>) => ({ id: 'keycloak', type: 'oidc', ...o }),
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: (o: Record<string, unknown>) => ({ type: 'credentials', ...o }),
}));

import { NextRequest } from 'next/server';
import { requireRole } from '@/app/api/admin/_guard';
import { GET as operatorRoute } from '@/app/auth/operator/route';
import { OperatorBanner } from '@/components/operator-banner';
import { buildAuthConfig } from '../auth';
import { isAdmin, isViewer, type PulseUser } from '../auth-types';
import { resetConfigForTests } from '../config';
import {
  authorizeOperator,
  OPERATOR_BANNER,
  OPERATOR_PROVIDER_ID,
  OPERATOR_SESSION_SECONDS,
  operatorMayRequest,
  operatorProviderEnabled,
  safeNextPath,
} from '../operator';

const TICKET = 'A'.repeat(43);
const ENV = {
  PULSE_TENANT_SLUG: 'acme',
  PULSE_MODE: 'spoke',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'client-acme',
  CONTROL_API_URL: 'http://control-api.platform.svc:8080',
  CONTROL_API_TOKEN: 'axt_acme_test-token-value',
  PULSE_DASHBOARDS_BUCKET: 'acme-dashboards',
  PULSE_DATASETS_BUCKET: 'acme-datasets',
  PULSE_PUBLIC_URL: 'https://acme-pulse.example.test',
  PULSE_ADMIN_GROUP: 'pulse-admins',
  PULSE_VIEWER_GROUP: 'pulse-viewers',
  PULSE_OIDC_CLIENT_SECRET: 'client-secret',
  PULSE_AUTH_SECRET: 'x'.repeat(32),
};

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  resetConfigForTests();
  authMock.session = null;
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfigForTests();
  vi.useRealTimers();
});

/** A fake Control API consume route with single-use tickets. */
function controlApi(state: Record<string, 'fresh' | 'used' | 'expired'>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const { ticket } = JSON.parse(String(init.body));
    const s = state[ticket];
    if (!s)
      return new Response(JSON.stringify({ error: 'unknown operator ticket' }), { status: 404 });
    if (s !== 'fresh')
      return new Response(JSON.stringify({ error: `operator ticket ${s}` }), { status: 410 });
    state[ticket] = 'used';
    return new Response(
      JSON.stringify({ email: 'casey@example.test', role: 'viewer', path: '/website' }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('authorizeOperator', () => {
  it("consumes the ticket with this Pulse's Control API token and returns a viewer-only operator user", async () => {
    const api = controlApi({ [TICKET]: 'fresh' });
    const user = await authorizeOperator({ ticket: TICKET }, { fetchImpl: api.fetchImpl });
    expect(user).toEqual({
      id: 'operator:casey@example.test',
      email: 'casey@example.test',
      name: 'Brightwire hub admin',
      roles: ['pulse-viewer'],
      operator: true,
    });
    expect(api.calls[0].url).toBe(
      'http://control-api.platform.svc:8080/api/tenants/acme/pulse/operator-tickets/consume',
    );
    expect(api.calls[0].init.method).toBe('POST');
    expect((api.calls[0].init.headers as Record<string, string>).authorization).toBe(
      'Bearer axt_acme_test-token-value',
    );
  });

  it('refuses a replayed, expired, unknown or malformed ticket', async () => {
    const api = controlApi({ [TICKET]: 'fresh', ['B'.repeat(43)]: 'expired' });
    expect(
      await authorizeOperator({ ticket: TICKET }, { fetchImpl: api.fetchImpl }),
    ).not.toBeNull();
    expect(await authorizeOperator({ ticket: TICKET }, { fetchImpl: api.fetchImpl })).toBeNull();
    expect(
      await authorizeOperator({ ticket: 'B'.repeat(43) }, { fetchImpl: api.fetchImpl }),
    ).toBeNull();
    expect(
      await authorizeOperator({ ticket: 'C'.repeat(43) }, { fetchImpl: api.fetchImpl }),
    ).toBeNull();
    const before = api.calls.length;
    expect(await authorizeOperator({ ticket: 'short' }, { fetchImpl: api.fetchImpl })).toBeNull();
    expect(await authorizeOperator(undefined, { fetchImpl: api.fetchImpl })).toBeNull();
    expect(api.calls.length).toBe(before);
  });

  it('refuses a reply that is not a viewer grant, and a network failure', async () => {
    const admin = (async () =>
      new Response(JSON.stringify({ email: 'x@example.test', role: 'admin' }), {
        status: 200,
      })) as unknown as typeof fetch;
    expect(await authorizeOperator({ ticket: TICKET }, { fetchImpl: admin })).toBeNull();
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await authorizeOperator({ ticket: TICKET }, { fetchImpl: down })).toBeNull();
  });

  it('is off without a Control API', async () => {
    delete process.env.CONTROL_API_TOKEN;
    expect(operatorProviderEnabled()).toBe(false);
    expect(await authorizeOperator({ ticket: TICKET })).toBeNull();
    const ids = (buildAuthConfig().providers as unknown as { id?: string }[]).map((p) => p.id);
    expect(ids).not.toContain(OPERATOR_PROVIDER_ID);
    process.env.CONTROL_API_TOKEN = ENV.CONTROL_API_TOKEN;
    expect(
      (buildAuthConfig().providers as unknown as { id?: string }[]).map((p) => p.id),
    ).toContain(OPERATOR_PROVIDER_ID);
  });
});

type Cb = Required<ReturnType<typeof buildAuthConfig>>['callbacks'];
const cbs = () => buildAuthConfig().callbacks as Cb;
const operatorUser = {
  id: 'operator:casey@example.test',
  email: 'casey@example.test',
  name: 'Brightwire hub admin',
  roles: ['pulse-viewer'],
  operator: true,
};

describe('operator session', () => {
  it('is viewer only, carries operator: true, holds no Keycloak token and ends after 15 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-08T12:00:00Z'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const token = (await cbs().jwt!({
      token: { hub: { accessToken: 'stale' }, idToken: 'old' },
      account: { provider: OPERATOR_PROVIDER_ID, type: 'credentials', providerAccountId: 'x' },
      user: operatorUser,
    } as never)) as Record<string, unknown>;
    expect(token.roles).toEqual(['pulse-viewer']);
    expect(token.operator).toBe(true);
    expect(token.hub).toBeUndefined();
    expect(token.idToken).toBeUndefined();
    expect(token.operatorExpiresAt).toBe(Date.now() + OPERATOR_SESSION_SECONDS * 1000);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const session = (await cbs().session!({
      session: { user: { email: 'casey@example.test' }, expires: '2026-10-22T12:00:00Z' },
      token,
    } as never)) as unknown as Record<string, unknown>;
    expect(session.operator).toBe(true);
    expect((session.user as Record<string, unknown>).operator).toBe(true);
    expect((session.user as Record<string, unknown>).roles).toEqual(['pulse-viewer']);
    expect(session.expires).toBe('2026-10-08T12:15:00.000Z');
    expect(session.humanPrincipal).toBe('none');
    // A later request inside the window keeps it (and cannot pick up admin roles); after it, the session is gone.
    vi.setSystemTime(new Date('2026-10-08T12:14:59Z'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const again = (await cbs().jwt!({
      token: { ...token, roles: ['pulse-admin'] },
    } as never)) as Record<string, unknown>;
    expect(again.roles).toEqual(['pulse-viewer']);
    vi.setSystemTime(new Date('2026-10-08T12:15:00Z'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(await cbs().jwt!({ token } as never)).toBeNull();
  });

  it('an operator sign-in without an operator user is refused', async () => {
    expect(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      await cbs().jwt!({
        token: {},
        account: { provider: OPERATOR_PROVIDER_ID, type: 'credentials', providerAccountId: 'x' },
        user: { id: 'u', email: 'x@example.test' },
      } as never),
    ).toBeNull();
  });
});

describe('read-only gates', () => {
  const op: PulseUser = {
    id: 'operator:casey@example.test',
    email: 'casey@example.test',
    roles: ['pulse-viewer', 'pulse-admin'],
    operator: true,
  };
  it('isAdmin is false for an operator whatever its roles', () => {
    expect(isAdmin(op)).toBe(false);
    expect(isViewer(op)).toBe(true);
    expect(isAdmin({ ...op, operator: false })).toBe(true);
  });

  it("requireRole('admin') rejects an operator session; viewer passes", async () => {
    authMock.session = { user: op, expires: 'x', operator: true };
    const admin = await requireRole('admin');
    expect('response' in admin && admin.response.status).toBe(403);
    const viewer = await requireRole('viewer');
    expect('user' in viewer).toBe(true);
  });

  it('the middleware rule admits reads only', () => {
    expect(operatorMayRequest('GET', '/website')).toBe(true);
    expect(operatorMayRequest('HEAD', '/')).toBe(true);
    expect(operatorMayRequest('POST', '/api/datasets/fleet-spend/query')).toBe(true);
    expect(operatorMayRequest('POST', '/api/website/publish/prepare')).toBe(false);
    expect(operatorMayRequest('POST', '/api/admin/requests')).toBe(false);
    expect(operatorMayRequest('POST', '/website')).toBe(false); // server actions
    expect(operatorMayRequest('PUT', '/api/pageforge/documents/a')).toBe(false);
    expect(operatorMayRequest('DELETE', '/api/dashboards/doc/shared/a/b')).toBe(false);
  });
});

describe('safeNextPath', () => {
  it('keeps same-origin paths and query strings', () => {
    expect(safeNextPath('/website')).toBe('/website');
    expect(safeNextPath('/admin?tab=models')).toBe('/admin?tab=models');
    expect(safeNextPath('/')).toBe('/');
  });
  it('rejects absolute, protocol-relative and odd URLs', () => {
    for (const bad of [
      'https://evil.example/',
      '//evil.example/x',
      '/\\evil.example',
      'javascript:alert(1)',
      'evil',
      '',
      '/auth/operator?ticket=x',
      '/api/auth/signout',
      '/a\nb',
      null,
      42,
      `/${'a'.repeat(600)}`,
    ]) {
      expect(safeNextPath(bad)).toBe('/');
    }
  });
});

describe('banner', () => {
  it('renders the read-only notice only for operator sessions', () => {
    expect(renderToStaticMarkup(<OperatorBanner show />)).toContain(OPERATOR_BANNER);
    expect(OPERATOR_BANNER).toBe('Viewing as Brightwire hub admin (read-only)');
    expect(renderToStaticMarkup(<OperatorBanner show={false} />)).toBe('');
  });

  it('renders viewer-only render copy instead of hub-admin copy when viewerOnly is true (#2296)', () => {
    const html = renderToStaticMarkup(<OperatorBanner show viewerOnly />);
    expect(html).not.toContain(OPERATOR_BANNER);
    expect(html).toContain('read-only');
  });
});

describe('/auth/operator', () => {
  const hit = (qs: string) =>
    operatorRoute(new NextRequest(`http://pulse.test/auth/operator?${qs}`));
  it('signs in with the operator provider and redirects to the same-origin next path', async () => {
    authMock.signIn.mockResolvedValueOnce(undefined);
    const res = await hit(`ticket=${TICKET}&next=${encodeURIComponent('/website?tab=pages')}`);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/website?tab=pages');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(authMock.signIn).toHaveBeenCalledWith(OPERATOR_PROVIDER_ID, {
      ticket: TICKET,
      redirect: false,
      redirectTo: '/website?tab=pages',
    });
  });
  it('never redirects off-origin', async () => {
    authMock.signIn.mockResolvedValueOnce(undefined);
    const res = await hit(`ticket=${TICKET}&next=${encodeURIComponent('https://evil.example/')}`);
    expect(res.headers.get('location')).toBe('/');
  });
  it('answers 401 when the ticket is refused and 400 without one', async () => {
    authMock.signIn.mockRejectedValueOnce(new Error('CredentialsSignin'));
    expect((await hit(`ticket=${TICKET}`)).status).toBe(401);
    expect((await hit('next=/')).status).toBe(400);
  });
});
