import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const requireRoleMock = vi.fn();
const humanAccessForMock = vi.fn();
const pulseModeMock = vi.fn(() => 'spoke');
const isFeatureEnabledMock = vi.fn(() => true);

vi.mock('@/app/api/admin/_guard', () => ({
  requireRole: (...args: unknown[]) => requireRoleMock(...args),
}));
vi.mock('@/lib/human/token', () => ({
  humanAccessFor: (...args: unknown[]) => humanAccessForMock(...args),
}));
vi.mock('@/lib/modules', () => ({
  pulseMode: () => pulseModeMock(),
  isFeatureEnabled: () => isFeatureEnabledMock(),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { slug: 'acme', publicUrl: 'https://pulse.acme.example' },
    controlApi: { url: 'http://control-api.test', token: 'svc-token' },
  }),
}));

import { POST as ACTIVATE } from '../activate/route';
import { POST as DISABLE } from '../disable/route';
import { POST as ROUND_TRIP } from '../round-trip/route';
import { GET, PUT } from '../route';
import { POST as VERIFY } from '../verify/route';

const BASE = 'https://pulse.acme.example/api/admin/integrations/outlook-agent-mailbox';
const SAME_ORIGIN_HEADERS = {
  origin: 'https://pulse.acme.example',
  'content-type': 'application/json',
};

const VALID_EVIDENCE = {
  inboundTurnOnIntendedSpoke: true,
  specialistUnderForwarderAuthority: true,
  reviewerApproved: true,
  singleReplyInOriginalThreadAndSentItems: true,
  blockedReviewYieldedNoReply: true,
  duplicateNotificationSuppressed: true,
  crossSpokeIsolationVerified: true,
};

function apiPayload(overrides: Record<string, unknown> = {}) {
  return {
    slug: 'acme',
    configured: true,
    overallStatus: 'draft',
    ready: false,
    activationState: 'inactive',
    mode: 'existing',
    mailbox: {
      address: 'agent@example.com',
      displayName: 'Assistant',
      objectId: null,
      verified: false,
    },
    identity: {
      tenantId: '22222222-2222-2222-2222-222222222222',
      appId: '33333333-3333-3333-3333-333333333333',
      servicePrincipalObjectId: '44444444-4444-4444-4444-444444444444',
      appDisplayName: 'Axle Outlook agent email (acme)',
      dedicatedAppPerSpoke: true,
      canaryDeniedMailbox: null,
    },
    collision: { hasCollision: false, kind: 'none', detail: null },
    channelAvailability: {
      status: 'draft',
      ready: false,
      activationState: 'inactive',
      summary: 'Draft saved.',
      separateFromMailboxAccess: true,
    },
    mailboxCapabilities: {
      calendarAccess: 'separate',
      inboxReadAccess: 'separate',
      draftAccess: 'separate',
      note: 'Separate from calendar, Inbox read, and draft access.',
    },
    nextAction: 'Hand off script.',
    nextActor: 'microsoft_admin',
    lastVerifiedAt: null,
    tenantPrerequisites: [],
    spokeScope: {
      managementScopeName: 'axle-email-acme',
      readWriteAssignmentName: 'axle-email-acme-readwrite',
      sendAssignmentName: 'axle-email-acme-send',
      inboundRuleName: 'axle-agent-no-external-in-acme',
      outboundRuleName: 'axle-agent-no-external-out-acme',
      multiSpokeNote: 'Isolated per spoke.',
    },
    handoff: {
      scriptVersion: '1.0.0',
      requiredRole: 'Exchange Administrator',
      credentialsPolicy: 'No Microsoft admin credentials in Pulse.',
      powerShellScript: 'Connect-ExchangeOnline',
      manualSteps: [],
    },
    checks: [],
    liveRoundTrip: {
      status: 'not_run',
      checkedAt: null,
      readyRequirementNotice: 'Ready requires live round trip.',
      evidence: {
        inboundTurnOnIntendedSpoke: false,
        specialistUnderForwarderAuthority: false,
        reviewerApproved: false,
        singleReplyInOriginalThreadAndSentItems: false,
        blockedReviewYieldedNoReply: false,
        duplicateNotificationSuppressed: false,
        crossSpokeIsolationVerified: false,
      },
    },
    updatedAt: '2026-12-31T12:00:00.000Z',
    activatedAt: null,
    disabledAt: null,
    ...overrides,
  };
}

function allowSpokeAdmin() {
  requireRoleMock.mockResolvedValue({
    user: { email: 'admin@acme.example', roles: ['admin', 'spoke-admin'] },
  });
  humanAccessForMock.mockResolvedValue({ token: 'human-jwt', state: 'ok' });
}

describe('Spoke Pulse Outlook agent email BFF routes', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    requireRoleMock.mockReset();
    humanAccessForMock.mockReset();
    pulseModeMock.mockReturnValue('spoke');
    isFeatureEnabledMock.mockReturnValue(true);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('returns 404 when pulseMode is hub or integrations feature is disabled', async () => {
    pulseModeMock.mockReturnValue('hub');
    expect((await GET()).status).toBe(404);
    expect(
      (
        await PUT(
          new Request(BASE, {
            method: 'PUT',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({ mode: 'existing' }),
          }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await VERIFY(
          new Request(`${BASE}/verify`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await ROUND_TRIP(
          new Request(`${BASE}/round-trip`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await ACTIVATE(
          new Request(`${BASE}/activate`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await DISABLE(
          new Request(`${BASE}/disable`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(404);

    pulseModeMock.mockReturnValue('spoke');
    isFeatureEnabledMock.mockReturnValue(false);
    expect((await GET()).status).toBe(404);
    expect(
      (
        await VERIFY(
          new Request(`${BASE}/verify`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(404);
  });

  it('allows viewer GET and sets Cache-Control: no-store', async () => {
    const prevTok = process.env.CONTROL_API_TOKEN;
    process.env.CONTROL_API_TOKEN = 'svc-fallback-token';
    try {
      requireRoleMock.mockResolvedValue({ user: { email: 'v@acme.example', roles: ['viewer'] } });
      humanAccessForMock.mockResolvedValue({ token: null, state: 'missing' });
      let seenUrl = '';
      let seenAuth = '';
      globalThis.fetch = vi.fn(async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
        return new Response(JSON.stringify(apiPayload()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const res = await GET();
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(seenUrl).toBe(
        'http://control-api.test/api/tenants/acme/integrations/outlook-agent-mailbox',
      );
      expect(seenAuth).toBe('Bearer svc-fallback-token');
      const json = await res.json();
      expect(json.enabled).toBe(true);
      expect(json.mailbox.slug).toBe('acme');
    } finally {
      if (prevTok === undefined) delete process.env.CONTROL_API_TOKEN;
      else process.env.CONTROL_API_TOKEN = prevTok;
    }
  });

  it('refuses viewer PUT/POST and admins missing spoke-admin role with 403', async () => {
    requireRoleMock.mockResolvedValue({
      response: new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    });
    expect(
      (
        await PUT(
          new Request(BASE, {
            method: 'PUT',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({ mode: 'existing' }),
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await VERIFY(
          new Request(`${BASE}/verify`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(403);

    // Admin without spoke-admin group
    requireRoleMock.mockResolvedValue({ user: { email: 'a@acme.example', roles: ['admin'] } });
    expect(
      (
        await PUT(
          new Request(BASE, {
            method: 'PUT',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({ mode: 'existing' }),
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await ACTIVATE(
          new Request(`${BASE}/activate`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await DISABLE(
          new Request(`${BASE}/disable`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await ROUND_TRIP(
          new Request(`${BASE}/round-trip`, {
            method: 'POST',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({ passed: true, evidence: VALID_EVIDENCE }),
          }),
        )
      ).status,
    ).toBe(403);
  });

  it('rejects CSRF cross-origin requests, query strings, credential fields, and oversized bodies', async () => {
    allowSpokeAdmin();
    // Cross-origin
    expect(
      (
        await PUT(
          new Request(BASE, {
            method: 'PUT',
            headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'existing' }),
          }),
        )
      ).status,
    ).toBe(403);

    // Query string
    expect(
      (
        await PUT(
          new Request(`${BASE}?clientSecret=abc`, {
            method: 'PUT',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({ mode: 'existing' }),
          }),
        )
      ).status,
    ).toBe(400);

    // Credential fields rejected
    for (const key of [
      'clientSecret',
      'password',
      'token',
      'bearer',
      'cookie',
      'accessToken',
      'refreshToken',
    ]) {
      const res = await PUT(
        new Request(BASE, {
          method: 'PUT',
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({ mode: 'existing', [key]: 'super-secret' }),
        }),
      );
      expect(res.status, key).toBe(400);
    }

    // Oversized body (> 32 KiB)
    const huge = await PUT(
      new Request(BASE, {
        method: 'PUT',
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ mailboxDisplayName: 'a'.repeat(33 * 1024) }),
      }),
    );
    expect(huge.status).toBe(413);
  });

  it('executes happy paths for PUT, verify, round-trip, activate, and disable with human token', async () => {
    allowSpokeAdmin();
    const calls: { url: string; method: string; auth: string; body: string }[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({
        url: String(url),
        method: String(init?.method ?? 'GET'),
        auth: String((init?.headers as Record<string, string>)?.authorization ?? ''),
        body: String(init?.body ?? ''),
      });
      const u = String(url);
      if (u.endsWith('/activate')) {
        return new Response(
          JSON.stringify(
            apiPayload({
              overallStatus: 'ready',
              ready: true,
              activationState: 'enabled',
              channelAvailability: {
                status: 'ready',
                ready: true,
                activationState: 'enabled',
                summary: 'Ready.',
                separateFromMailboxAccess: true,
              },
              liveRoundTrip: {
                status: 'passed',
                checkedAt: '2026-12-31T12:05:00.000Z',
                readyRequirementNotice: 'Ready requires live round trip.',
                evidence: VALID_EVIDENCE,
              },
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.endsWith('/disable')) {
        return new Response(
          JSON.stringify(
            apiPayload({
              overallStatus: 'disabled',
              ready: false,
              activationState: 'disabled',
            }),
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(apiPayload()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const putRes = await PUT(
      new Request(BASE, {
        method: 'PUT',
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({
          mode: 'new',
          mailboxAddress: 'agent@example.com',
          mailboxDisplayName: 'Assistant',
          mailboxObjectId: '11111111-1111-1111-1111-111111111111',
          tenantId: '22222222-2222-2222-2222-222222222222',
          appId: '33333333-3333-3333-3333-333333333333',
          servicePrincipalObjectId: '44444444-4444-4444-4444-444444444444',
          canaryDeniedMailbox: 'other-mailbox@example.com',
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get('cache-control')).toBe('no-store');

    expect(
      (
        await VERIFY(
          new Request(`${BASE}/verify`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
        )
      ).status,
    ).toBe(200);

    // Invalid non-boolean round-trip rejected
    expect(
      (
        await ROUND_TRIP(
          new Request(`${BASE}/round-trip`, {
            method: 'POST',
            headers: SAME_ORIGIN_HEADERS,
            body: JSON.stringify({
              passed: 'true',
              evidence: VALID_EVIDENCE,
            }),
          }),
        )
      ).status,
    ).toBe(400);

    const rtRes = await ROUND_TRIP(
      new Request(`${BASE}/round-trip`, {
        method: 'POST',
        headers: SAME_ORIGIN_HEADERS,
        body: JSON.stringify({ passed: true, evidence: VALID_EVIDENCE }),
      }),
    );
    expect(rtRes.status).toBe(200);

    const actRes = await ACTIVATE(
      new Request(`${BASE}/activate`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
    );
    expect(actRes.status).toBe(200);
    expect((await actRes.json()).mailbox.ready).toBe(true);

    const disRes = await DISABLE(
      new Request(`${BASE}/disable`, { method: 'POST', headers: SAME_ORIGIN_HEADERS }),
    );
    expect(disRes.status).toBe(200);
    expect((await disRes.json()).mailbox.overallStatus).toBe('disabled');

    expect(calls.every((c) => c.auth === 'Bearer human-jwt')).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['PUT', 'POST', 'POST', 'POST', 'POST']);
  });

  it('uses service token for viewer GET and surfaces human-readable message on 409 collision', async () => {
    const seenAuth: string[] = [];
    humanAccessForMock.mockResolvedValue({ token: 'spoke-user-oidc-jwt', state: 'ok' });
    requireRoleMock.mockResolvedValue({
      user: { id: 'viewer-1', email: 'v@example.com', roles: ['viewer'] },
    });
    const origEnv = process.env.CONTROL_API_TOKEN;
    process.env.CONTROL_API_TOKEN = 'service-token-fixture';
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuth.push(headers.get('authorization') ?? '');
      return new Response(JSON.stringify(apiPayload()), { status: 200 });
    }) as typeof fetch;

    try {
      const getRes = await GET();
      expect(getRes.status).toBe(200);
      expect(seenAuth).toEqual(['Bearer service-token-fixture']);

      requireRoleMock.mockResolvedValue({
        user: { id: 'admin-1', email: 'a@example.com', roles: ['admin', 'spoke-admin'] },
      });
      humanAccessForMock.mockResolvedValue({ token: 'human-jwt', state: 'ok' });
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'mailbox_collision',
            kind: 'bound_to_other_spoke',
            message: 'Mailbox agent@example.com is already bound to another active spoke.',
          }),
          { status: 409 },
        )) as typeof fetch;

      const putRes = await PUT(
        new Request(BASE, {
          method: 'PUT',
          headers: SAME_ORIGIN_HEADERS,
          body: JSON.stringify({
            mode: 'existing',
            mailboxAddress: 'agent@example.com',
            mailboxObjectId: null,
            canaryDeniedMailbox: null,
          }),
        }),
      );
      expect(putRes.status).toBe(409);
      expect((await putRes.json()).error).toBe(
        'Mailbox agent@example.com is already bound to another active spoke.',
      );
    } finally {
      if (origEnv === undefined) delete process.env.CONTROL_API_TOKEN;
      else process.env.CONTROL_API_TOKEN = origEnv;
    }
  });
});
