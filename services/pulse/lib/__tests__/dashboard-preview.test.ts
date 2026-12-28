/**
 * PL F7 / Q6 (Phase 3 L302): Pulse read-only dashboard PR preview & single-path-scoped viewer sessions.
 *
 * Covers:
 *   1. `validateDashboardPreviewDoc`: accepts valid `pulse.dashboard.v2` documents and refuses
 *      `embed` blocks (top-level & nested), `html-kiosk` panels, `visibility: "public"`, v1
 *      documents, unknown schemas, and malformed inputs.
 *   2. `consumeDashboardPreview`: consumes a single-use token from Control API with Pulse's own
 *      service token, re-validates fail-closed, refuses malformed/replayed/expired/wrong-tenant
 *      tokens, and never echoes the token.
 *   3. Scoped viewer-only operator sessions (`authorizeOperator`, `operatorMayRequest`,
 *      `buildAuthConfig` jwt/session callbacks, `isAdmin`): enforces `role: "viewer"`, zero admin
 *      roles, exact single `allowedPath` under `/dashboards/...`, refuses `/admin`, `/website`,
 *      `/`, other dashboards, `/kiosk-api/...`, and all writes.
 *   4. `POST /api/dashboards/preview` route handler: validates and resolves data read-only for
 *      signed-in viewers, refuses unauthenticated (401), out-of-scope viewerOnly session (403),
 *      disabled feature (404), and `embed`/`html-kiosk`/`public`/v1 documents (422).
 */

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authMock = vi.hoisted(() => ({
  session: null as unknown,
  resolveDocumentData: vi.fn(async () => new Map()),
}));

vi.mock('next-auth', () => ({
  default: () => ({
    handlers: {},
    auth: async () => authMock.session,
    signIn: async () => undefined,
    signOut: async () => undefined,
  }),
}));
vi.mock('next-auth/providers/keycloak', () => ({
  default: (o: Record<string, unknown>) => ({ id: 'keycloak', type: 'oidc', ...o }),
}));
vi.mock('next-auth/providers/credentials', () => ({
  default: (o: Record<string, unknown>) => ({ type: 'credentials', ...o }),
}));
vi.mock('@/lib/dashboards/v2/resolve', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    resolveDocumentData: (...args: unknown[]) =>
      (authMock.resolveDocumentData as (...a: unknown[]) => Promise<Map<string, unknown>>)(...args),
  };
});

import { POST as previewApiPost } from '@/app/api/dashboards/preview/route';
import { buildAuthConfig } from '../auth';
import { isAdmin, type PulseUser } from '../auth-types';
import { resetConfigForTests } from '../config';
import {
  consumeDashboardPreview,
  DASHBOARD_PREVIEW_PATH,
  isValidPreviewToken,
  previewMayProceed,
  validateDashboardPreviewDoc,
} from '../dashboard-preview';
import {
  authorizeOperator,
  isDashboardScopedPath,
  OPERATOR_PROVIDER_ID,
  operatorMayRequest,
} from '../operator';

const TICKET = 'T'.repeat(43);
const PREVIEW_TOKEN = 'P'.repeat(43);
const SERVICE_TOKEN = ['tok', 'acme', 'pulse', 'test'].join('_');

const VALID_V2_DOC = {
  schema: 'pulse.dashboard.v2',
  id: 'fleet-health',
  section: 'ops',
  title: 'Fleet Health Overview',
  visibility: 'shared',
  blocks: [
    { id: 'intro', type: 'text', markdown: 'Live status overview.' },
    {
      id: 'cards',
      type: 'table',
      dataSource: {
        ref: 'open-cards',
        query: { select: [{ col: 'owner' }, { col: 'count' }] },
      },
      columns: [
        { field: 'owner', label: 'Owner' },
        { field: 'count', label: 'Open' },
      ],
    },
  ],
};

const ENV: Record<string, string> = {
  PULSE_TENANT_SLUG: 'acme',
  PULSE_MODE: 'spoke',
  FEATURE_DASHBOARDS: 'true',
  FEATURE_DASHBOARDS_V2: 'true',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'client-acme',
  CONTROL_API_URL: 'http://control-api.platform.svc:8080',
  CONTROL_API_TOKEN: SERVICE_TOKEN,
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
  authMock.resolveDocumentData.mockReset();
  authMock.resolveDocumentData.mockResolvedValue(new Map());
});

afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfigForTests();
  vi.useRealTimers();
});

describe('validateDashboardPreviewDoc', () => {
  it('accepts a valid pulse.dashboard.v2 document', () => {
    const res = validateDashboardPreviewDoc(VALID_V2_DOC);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.doc.id).toBe('fleet-health');
      expect(res.doc.schema).toBe('pulse.dashboard.v2');
    }
  });

  it('refuses embed blocks (top-level and nested), html-kiosk panels, public visibility, and v1 schemas', () => {
    const topEmbed = validateDashboardPreviewDoc({
      ...VALID_V2_DOC,
      blocks: [
        ...VALID_V2_DOC.blocks,
        { id: 'k1', type: 'embed', bundleId: 'my-bundle', datasets: ['open-cards'] },
      ],
    });
    expect(topEmbed.ok).toBe(false);

    const nestedEmbed = validateDashboardPreviewDoc({
      ...VALID_V2_DOC,
      blocks: [
        {
          id: 's1',
          type: 'section',
          title: 'Nested',
          blocks: [{ id: 'k2', type: 'embed', bundleId: 'my-bundle', datasets: ['open-cards'] }],
        },
      ],
    });
    expect(nestedEmbed.ok).toBe(false);

    const htmlKiosk = validateDashboardPreviewDoc({
      ...VALID_V2_DOC,
      blocks: [{ id: 'legacy', type: 'html-kiosk', bundleId: 'b1' }],
    });
    expect(htmlKiosk.ok).toBe(false);

    const publicDoc = validateDashboardPreviewDoc({
      ...VALID_V2_DOC,
      visibility: 'public',
      shareToken: 's'.repeat(24),
    });
    expect(publicDoc.ok).toBe(false);

    const v1Doc = validateDashboardPreviewDoc({
      schema: 'pulse.dashboard.v1',
      id: 'old',
      section: 'ops',
      title: 'Old Dashboard',
      visibility: 'shared',
      panels: [],
    });
    expect(v1Doc.ok).toBe(false);

    expect(validateDashboardPreviewDoc(null).ok).toBe(false);
    expect(validateDashboardPreviewDoc([]).ok).toBe(false);
  });
});

describe('consumeDashboardPreview', () => {
  it('consumes a single-use token from Control API and re-validates the document', async () => {
    let used = false;
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (used) return new Response(JSON.stringify({ error: 'already used' }), { status: 410 });
      used = true;
      return new Response(
        JSON.stringify({
          document: VALID_V2_DOC,
          meta: {
            repo: 'org/acme-content',
            path: 'dashboards/ops/fleet-health.json',
            sha: 'a'.repeat(40),
            pr: 42,
            theme: 'light',
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const first = await consumeDashboardPreview(PREVIEW_TOKEN, { fetchImpl });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.doc.id).toBe('fleet-health');
      expect(first.meta.pr).toBe(42);
    }
    expect(calls[0].url).toBe(
      'http://control-api.platform.svc:8080/api/tenants/acme/pulse/dashboard-previews/consume',
    );
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SERVICE_TOKEN}`,
    );

    const replay = await consumeDashboardPreview(PREVIEW_TOKEN, { fetchImpl });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.status).toBe(410);
      expect(replay.error).not.toContain(PREVIEW_TOKEN);
    }
  });

  it('fails closed if Control API returns an embed or public document, or on malformed token', async () => {
    expect(isValidPreviewToken('short')).toBe(false);
    const badToken = await consumeDashboardPreview('short');
    expect(badToken.ok).toBe(false);
    if (!badToken.ok) expect(badToken.status).toBe(400);

    const hostileFetch = (async () =>
      new Response(
        JSON.stringify({
          document: {
            ...VALID_V2_DOC,
            blocks: [{ id: 'e1', type: 'embed', bundleId: 'x', datasets: ['open-cards'] }],
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const rejected = await consumeDashboardPreview(PREVIEW_TOKEN, { fetchImpl: hostileFetch });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.status).toBe(422);
  });
});

describe('scoped viewer-only render session enforcement', () => {
  it('authorizeOperator accepts valid viewerOnly grant and rejects missing or non-dashboard allowedPath', async () => {
    const okFetch = (async () =>
      new Response(
        JSON.stringify({
          email: 'dashboard-renderer@axle.invalid',
          role: 'viewer',
          path: '/dashboards/ops/fleet-health',
          viewerOnly: true,
          allowedPath: '/dashboards/ops/fleet-health',
          scope: 'dashboard-render',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const user = await authorizeOperator({ ticket: TICKET }, { fetchImpl: okFetch });
    expect(user).toEqual({
      id: 'operator:dashboard-renderer@axle.invalid',
      email: 'dashboard-renderer@axle.invalid',
      name: 'Dashboard renderer',
      roles: ['pulse-viewer'],
      operator: true,
      viewerOnly: true,
      allowedPath: '/dashboards/ops/fleet-health',
      scope: 'dashboard-render',
    });
    expect(isAdmin(user ?? undefined)).toBe(false);

    // viewerOnly targeting /admin must fail closed.
    const adminPathFetch = (async () =>
      new Response(
        JSON.stringify({
          email: 'dashboard-renderer@axle.invalid',
          role: 'viewer',
          path: '/admin',
          viewerOnly: true,
          allowedPath: '/admin',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    expect(await authorizeOperator({ ticket: TICKET }, { fetchImpl: adminPathFetch })).toBeNull();

    // viewerOnly with missing allowedPath must fail closed.
    const missingPathFetch = (async () =>
      new Response(
        JSON.stringify({
          email: 'dashboard-renderer@axle.invalid',
          role: 'viewer',
          viewerOnly: true,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    expect(await authorizeOperator({ ticket: TICKET }, { fetchImpl: missingPathFetch })).toBeNull();
  });

  it('isDashboardScopedPath and operatorMayRequest confine viewerOnly sessions to their exact dashboard path', () => {
    expect(isDashboardScopedPath('/dashboards/ops/fleet-health')).toBe(true);
    expect(isDashboardScopedPath('/dashboards/preview')).toBe(true);
    expect(isDashboardScopedPath('/admin')).toBe(false);
    expect(isDashboardScopedPath('/dashboards/../admin')).toBe(false);
    expect(isDashboardScopedPath('/dashboards/%2e%2e/admin')).toBe(false);
    expect(isDashboardScopedPath('/website')).toBe(false);
    expect(isDashboardScopedPath('/kiosk/bundle')).toBe(false);

    const scope = { viewerOnly: true, allowedPath: '/dashboards/ops/fleet-health' };
    expect(operatorMayRequest('GET', '/dashboards/ops/fleet-health', scope)).toBe(true);
    expect(operatorMayRequest('GET', '/dashboards/ops/other-dash', scope)).toBe(false);
    expect(operatorMayRequest('GET', '/admin', scope)).toBe(false);
    expect(operatorMayRequest('GET', '/website', scope)).toBe(false);
    expect(operatorMayRequest('GET', '/', scope)).toBe(false);
    expect(operatorMayRequest('POST', '/api/datasets/open-cards/query', scope)).toBe(true);
    expect(operatorMayRequest('POST', '/api/auth/signout', scope)).toBe(true);
    expect(operatorMayRequest('POST', '/kiosk-api/bundle', scope)).toBe(false);
    expect(operatorMayRequest('POST', '/api/admin/requests', scope)).toBe(false);
    expect(operatorMayRequest('DELETE', '/api/dashboards/doc/shared/ops/fleet-health', scope)).toBe(
      false,
    );

    // Fail closed if viewerOnly has invalid allowedPath.
    expect(operatorMayRequest('GET', '/admin', { viewerOnly: true, allowedPath: '/admin' })).toBe(
      false,
    );
  });

  it('auth jwt and session callbacks preserve viewerOnly and allowedPath and refuse admin escalation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
    type Cb = Required<ReturnType<typeof buildAuthConfig>>['callbacks'];
    const cbs = buildAuthConfig().callbacks as Cb;

    // biome-ignore lint/style/noNonNullAssertion: callback is defined in buildAuthConfig
    const token = (await cbs.jwt!({
      token: { hub: { accessToken: 'stale' } },
      account: { provider: OPERATOR_PROVIDER_ID, type: 'credentials', providerAccountId: 'x' },
      user: {
        id: 'operator:dashboard-renderer@axle.invalid',
        email: 'dashboard-renderer@axle.invalid',
        name: 'Dashboard renderer',
        roles: ['pulse-viewer'],
        operator: true,
        viewerOnly: true,
        allowedPath: DASHBOARD_PREVIEW_PATH,
      },
    } as never)) as Record<string, unknown>;

    expect(token.roles).toEqual(['pulse-viewer']);
    expect(token.viewerOnly).toBe(true);
    expect(token.allowedPath).toBe(DASHBOARD_PREVIEW_PATH);
    expect(token.hub).toBeUndefined();

    // biome-ignore lint/style/noNonNullAssertion: callback is defined in buildAuthConfig
    const session = (await cbs.session!({
      session: { user: { email: 'dashboard-renderer@axle.invalid' }, expires: 'x' },
      token,
    } as never)) as unknown as { user: PulseUser };

    expect(session.user.viewerOnly).toBe(true);
    expect(session.user.allowedPath).toBe(DASHBOARD_PREVIEW_PATH);
    expect(isAdmin({ ...session.user, roles: ['pulse-admin'] })).toBe(false);
    expect(previewMayProceed(session.user, DASHBOARD_PREVIEW_PATH).ok).toBe(true);
    expect(previewMayProceed(session.user, '/dashboards/ops/other').ok).toBe(false);

    // Tampering allowedPath to /admin invalidates the JWT on next turn.
    // biome-ignore lint/style/noNonNullAssertion: callback is defined in buildAuthConfig
    const tampered = await cbs.jwt!({
      token: { ...token, allowedPath: '/admin' },
    } as never);
    expect(tampered).toBeNull();
  });
});

describe('POST /api/dashboards/preview route', () => {
  const makeReq = (body: unknown) =>
    new NextRequest('https://acme-pulse.example.test/api/dashboards/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  it('refuses unauthenticated callers (401) and disabled feature (404)', async () => {
    const unauth = await previewApiPost(makeReq({ document: VALID_V2_DOC }));
    expect(unauth.status).toBe(401);

    process.env.FEATURE_DASHBOARDS = 'false';
    const disabled = await previewApiPost(makeReq({ document: VALID_V2_DOC }));
    expect(disabled.status).toBe(404);
  });

  it('validates and resolves a valid v2 dashboard read-only, and refuses embed/kiosk/public/v1 with 422', async () => {
    authMock.session = {
      user: {
        id: 'u1',
        email: 'viewer@acme.example',
        roles: ['pulse-viewer'],
        operator: true,
        viewerOnly: true,
        allowedPath: DASHBOARD_PREVIEW_PATH,
      },
      expires: '2026-12-10T13:00:00.000Z',
    };

    const ok = await previewApiPost(makeReq({ document: VALID_V2_DOC }));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      valid: boolean;
      readOnly: boolean;
      dashboard: { id: string; schema: string };
      datasets: string[];
    };
    expect(body.valid).toBe(true);
    expect(body.readOnly).toBe(true);
    expect(body.dashboard.id).toBe('fleet-health');
    expect(body.datasets).toEqual(['open-cards']);

    // Out-of-scope viewerOnly session is refused with 403.
    authMock.session = {
      user: {
        id: 'u1',
        email: 'dashboard-renderer@axle.invalid',
        roles: ['pulse-viewer'],
        operator: true,
        viewerOnly: true,
        allowedPath: '/dashboards/ops/fleet-health',
      },
      expires: '2026-12-10T13:00:00.000Z',
    };
    const wrongScope = await previewApiPost(makeReq({ document: VALID_V2_DOC }));
    expect(wrongScope.status).toBe(403);

    // Reset to valid viewer session and check 422 refusals.
    authMock.session = {
      user: { id: 'u2', email: 'viewer@acme.example', roles: ['pulse-viewer'] },
      expires: '2026-12-10T13:00:00.000Z',
    };
    for (const badDoc of [
      {
        ...VALID_V2_DOC,
        blocks: [{ id: 'e1', type: 'embed', bundleId: 'b1', datasets: ['open-cards'] }],
      },
      {
        ...VALID_V2_DOC,
        blocks: [{ id: 'k1', type: 'html-kiosk', bundleId: 'b1' }],
      },
      {
        ...VALID_V2_DOC,
        visibility: 'public',
        shareToken: 's'.repeat(24),
      },
      {
        schema: 'pulse.dashboard.v1',
        id: 'old',
        section: 'ops',
        title: 'Old',
        visibility: 'shared',
        panels: [],
      },
    ]) {
      const res = await previewApiPost(makeReq({ document: badDoc }));
      expect(res.status).toBe(422);
    }
  });
});
