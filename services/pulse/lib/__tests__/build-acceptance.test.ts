/**
 * Unit tests for Pulse build acceptance helpers, ControlApiClient methods, and
 * GET/POST /api/builds/[buildId]/acceptance proxy route (PL F9, Q5(c), unit L309).
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PulseUser } from '@/lib/auth-types';
import {
  acceptanceStatusBadge,
  decideBuildAcceptanceViewer,
  lineMarkBadge,
  normalizeBuildAcceptanceRecord,
  shortCommitSha,
} from '@/lib/build-acceptance';
import { ControlApiClient, ControlApiError } from '@/lib/control-api';

const SHA_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_V2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f98765432';
const REQUESTER = 'requester@example.com';

const routeState = vi.hoisted(() => ({
  user: null as PulseUser | null,
  accessToken: null as string | null,
  getCalls: [] as Array<{ buildId: string; currentCommitSha?: string | null }>,
  acceptCalls: [] as Array<{ buildId: string; input: Record<string, unknown> }>,
  getResult: null as Record<string, unknown> | Error | null,
  acceptResult: null as Record<string, unknown> | Error | null,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => (routeState.user ? { user: routeState.user } : null),
}));

vi.mock('@/lib/human/token', () => ({
  humanAccessFor: async () => ({
    token: routeState.accessToken,
    state: routeState.accessToken ? 'active' : 'none',
  }),
}));

vi.mock('@/lib/control-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/control-api')>();
  return {
    ...actual,
    controlApi: () => ({
      async getBuildAcceptance(buildId: string, opts: { currentCommitSha?: string | null } = {}) {
        routeState.getCalls.push({ buildId, currentCommitSha: opts.currentCommitSha });
        if (routeState.getResult instanceof Error) throw routeState.getResult;
        return actual.ControlApiClient.prototype
          ? normalizeBuildAcceptanceRecord(routeState.getResult, { slug: 'acme', buildId })
          : routeState.getResult;
      },
      async acceptBuild(buildId: string, input: Record<string, unknown>) {
        routeState.acceptCalls.push({ buildId, input });
        if (routeState.acceptResult instanceof Error) throw routeState.acceptResult;
        return normalizeBuildAcceptanceRecord(routeState.acceptResult, { slug: 'acme', buildId });
      },
    }),
  };
});

const { GET, POST } = await import('@/app/api/builds/[buildId]/acceptance/route');

function routeCtx(buildId: string) {
  return { params: Promise.resolve({ buildId }) };
}

beforeEach(() => {
  routeState.user = null;
  routeState.accessToken = null;
  routeState.getCalls = [];
  routeState.acceptCalls = [];
  routeState.getResult = {
    slug: 'acme',
    buildId: 'build-42',
    commitSha: SHA_V1,
    requester: REQUESTER,
    acceptedBy: null,
    verifiedVia: null,
    role: null,
    status: 'pending',
    accepted: false,
    voidedByCommit: null,
    target: 'dashboard',
    acceptanceLines: [
      { id: 'A1', text: 'Shows open cards by owner', status: 'pass', evidence: 'ci#1' },
    ],
    acceptedAt: null,
    updatedAt: null,
  };
  routeState.acceptResult = {
    slug: 'acme',
    buildId: 'build-42',
    commitSha: SHA_V1,
    requester: REQUESTER,
    acceptedBy: REQUESTER,
    verifiedVia: 'pulse_session',
    role: 'requester',
    status: 'accepted',
    accepted: true,
    voidedByCommit: null,
    target: 'dashboard',
    acceptanceLines: [
      { id: 'A1', text: 'Shows open cards by owner', status: 'pass', evidence: 'ci#1' },
    ],
    acceptedAt: '2026-12-10T19:00:00.000Z',
    updatedAt: '2026-12-10T19:00:00.000Z',
  };
});

describe('decideBuildAcceptanceViewer (PL F9 / Q5c)', () => {
  it('allows the named requester (case-insensitive email or id)', () => {
    const byEmail = decideBuildAcceptanceViewer(
      { id: 'kc-1', email: 'REQUESTER@EXAMPLE.COM', roles: ['spoke-user'] },
      REQUESTER,
    );
    expect(byEmail.canAccept).toBe(true);
    expect(byEmail.role).toBe('requester');

    const bySub = decideBuildAcceptanceViewer(
      { id: 'kc-req', email: 'other@example.com', roles: ['pulse-viewer'] },
      'kc-req',
    );
    expect(bySub.canAccept).toBe(true);
    expect(bySub.role).toBe('requester');
  });

  it('allows authorized tenant approvers (spoke-admin, hub-admin, or listed approver)', () => {
    const spokeAdmin = decideBuildAcceptanceViewer(
      { id: 'kc-2', email: 'admin@example.com', roles: ['spoke-admin'] },
      REQUESTER,
    );
    expect(spokeAdmin.canAccept).toBe(true);
    expect(spokeAdmin.role).toBe('tenant_approver');

    const hubAdmin = decideBuildAcceptanceViewer(
      { id: 'kc-3', email: 'hub@example.com', roles: ['/hub-admins'] },
      REQUESTER,
    );
    expect(hubAdmin.canAccept).toBe(true);
    expect(hubAdmin.role).toBe('tenant_approver');

    const listed = decideBuildAcceptanceViewer(
      { id: 'kc-4', email: 'approver@example.com', roles: ['pulse-viewer'] },
      REQUESTER,
      ['approver@example.com'],
    );
    expect(listed.canAccept).toBe(true);
    expect(listed.role).toBe('tenant_approver');
  });

  it('refuses other signed-in users, pulse-admin without approver role, and operator sessions', () => {
    for (const roles of [['spoke-user'], ['pulse-viewer'], ['pulse-admin'], []]) {
      const other = decideBuildAcceptanceViewer(
        { id: 'kc-9', email: 'other@example.com', roles },
        REQUESTER,
      );
      expect(other.canAccept).toBe(false);
      expect(other.role).toBeNull();
    }

    const operator = decideBuildAcceptanceViewer(
      { id: 'op-1', email: REQUESTER, roles: ['hub-admin'], operator: true },
      REQUESTER,
    );
    expect(operator.canAccept).toBe(false);
    expect(operator.role).toBeNull();

    expect(decideBuildAcceptanceViewer(undefined, REQUESTER).canAccept).toBe(false);
  });
});

describe('build acceptance display helpers', () => {
  it('maps status and line marks without ever showing not_run as pass', () => {
    expect(shortCommitSha(SHA_V1)).toBe('a1b2c3d4');
    expect(shortCommitSha(null)).toBe('—');
    expect(acceptanceStatusBadge('accepted')).toEqual({
      badgeStatus: 'healthy',
      label: 'Accepted',
    });
    expect(acceptanceStatusBadge('voided')).toEqual({
      badgeStatus: 'degraded',
      label: 'Voided by newer commit',
    });
    expect(acceptanceStatusBadge('pending')).toEqual({
      badgeStatus: 'unknown',
      label: 'Awaiting acceptance',
    });
    expect(lineMarkBadge('pass')).toEqual({ badgeStatus: 'healthy', label: 'Pass' });
    expect(lineMarkBadge('fail')).toEqual({ badgeStatus: 'down', label: 'Fail' });
    expect(lineMarkBadge('not_run')).toEqual({ badgeStatus: 'unknown', label: 'Not run' });
  });
});

describe('ControlApiClient build acceptance methods', () => {
  it('calls Control API L303 GET and POST routes bound to the exact commit SHA', async () => {
    const seen: Array<{ url: string; method: string; body: unknown }> = [];
    const client = new ControlApiClient({
      baseUrl: 'https://control.example.test',
      slug: 'acme',
      token: 'axt_acme_testtoken',
      fetchImpl: async (input, init) => {
        seen.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({
            slug: 'acme',
            buildId: 'build-42',
            commitSha: SHA_V1,
            requester: REQUESTER,
            acceptedBy: REQUESTER,
            verifiedVia: 'pulse_session',
            role: 'requester',
            status: 'accepted',
            accepted: true,
            voidedByCommit: null,
            target: 'dashboard',
            acceptanceLines: [],
            acceptedAt: '2026-12-10T19:00:00.000Z',
            updatedAt: '2026-12-10T19:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const fetched = await client.getBuildAcceptance('build-42', { currentCommitSha: SHA_V2 });
    expect(fetched.buildId).toBe('build-42');
    expect(seen[0].url).toBe(
      `https://control.example.test/api/tenants/acme/builds/build-42/acceptance?currentCommitSha=${SHA_V2}`,
    );
    expect(seen[0].method).toBe('GET');

    const accepted = await client.acceptBuild('build-42', {
      commitSha: SHA_V1,
      target: 'dashboard',
      actor: { email: REQUESTER, sub: 'kc-1', roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    });
    expect(accepted.accepted).toBe(true);
    expect(seen[1].url).toBe(
      'https://control.example.test/api/tenants/acme/builds/build-42/accept',
    );
    expect(seen[1].method).toBe('POST');
    expect(seen[1].body).toMatchObject({
      commitSha: SHA_V1,
      target: 'dashboard',
      actor: { email: REQUESTER, sub: 'kc-1', verifiedVia: 'pulse_session' },
    });
    expect(seen[1].body).not.toHaveProperty('requester');
  });
});

describe('Pulse API proxy /api/builds/[buildId]/acceptance', () => {
  it('returns 401 when unauthenticated', async () => {
    const res = await GET(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance'),
      routeCtx('build-42'),
    );
    expect(res.status).toBe(401);

    const postRes = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1, requester: REQUESTER }),
      }),
      routeCtx('build-42'),
    );
    expect(postRes.status).toBe(401);
  });

  it('GET returns acceptance status and viewer capability for requester vs other user', async () => {
    routeState.user = { id: 'kc-req', email: REQUESTER, roles: ['spoke-user'] };
    const reqRes = await GET(
      new NextRequest(
        `http://pulse.local/api/builds/build-42/acceptance?currentCommitSha=${SHA_V1}`,
      ),
      routeCtx('build-42'),
    );
    expect(reqRes.status).toBe(200);
    const reqJson = await reqRes.json();
    expect(reqJson.viewer.canAccept).toBe(true);
    expect(reqJson.viewer.role).toBe('requester');
    expect(routeState.getCalls[0]).toEqual({ buildId: 'build-42', currentCommitSha: SHA_V1 });

    routeState.user = { id: 'kc-other', email: 'other@example.com', roles: ['spoke-user'] };
    const otherRes = await GET(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance'),
      routeCtx('build-42'),
    );
    expect(otherRes.status).toBe(200);
    const otherJson = await otherRes.json();
    expect(otherJson.viewer.canAccept).toBe(false);
    expect(otherJson.viewer.role).toBeNull();
  });

  it('GET ignores ?requester= and uses the server-side acceptance requester', async () => {
    routeState.user = { id: 'kc-other', email: 'other@example.com', roles: ['spoke-user'] };
    const res = await GET(
      new NextRequest(
        `http://pulse.local/api/builds/build-42/acceptance?requester=${encodeURIComponent('other@example.com')}`,
      ),
      routeCtx('build-42'),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.viewer.canAccept).toBe(false);
    expect(json.acceptance.requester).toBe(REQUESTER);
  });

  it('POST refuses another signed-in user and operator session with 403 without calling Control API', async () => {
    routeState.user = { id: 'kc-other', email: 'other@example.com', roles: ['spoke-user'] };
    const refused = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({
          commitSha: SHA_V1,
          requester: 'other@example.com',
          // Attempted spoof in request body must be ignored.
          actor: { email: REQUESTER, roles: ['spoke-admin'] },
        }),
      }),
      routeCtx('build-42'),
    );
    expect(refused.status).toBe(403);
    expect(routeState.acceptCalls).toHaveLength(0);

    routeState.user = { id: 'op-1', email: REQUESTER, roles: ['hub-admin'], operator: true };
    const opRefused = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1, requester: REQUESTER }),
      }),
      routeCtx('build-42'),
    );
    expect(opRefused.status).toBe(403);
    expect(routeState.acceptCalls).toHaveLength(0);
  });

  it('POST submits verified requester acceptance bound to exact commit SHA', async () => {
    routeState.user = { id: 'kc-req', email: REQUESTER, roles: ['spoke-user'] };
    const res = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({
          commitSha: SHA_V1.toUpperCase(),
          requester: 'other@example.com',
          target: 'dashboard',
        }),
      }),
      routeCtx('build-42'),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.acceptance.accepted).toBe(true);
    expect(json.acceptance.commitSha).toBe(SHA_V1);
    expect(routeState.acceptCalls).toHaveLength(1);
    expect(routeState.acceptCalls[0].input).toMatchObject({
      commitSha: SHA_V1,
      target: 'dashboard',
      actor: {
        email: REQUESTER,
        sub: 'kc-req',
        roles: ['spoke-user'],
        verifiedVia: 'pulse_session',
      },
    });
    expect(routeState.acceptCalls[0].input).not.toHaveProperty('requester');
  });

  it('POST lets an approver accept from the stored requester and does not forward a body requester', async () => {
    routeState.user = { id: 'kc-admin', email: 'admin@example.com', roles: ['spoke-admin'] };
    const res = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({
          commitSha: SHA_V1,
          requester: 'admin@example.com',
        }),
      }),
      routeCtx('build-42'),
    );
    expect(res.status).toBe(200);
    expect(routeState.acceptCalls).toHaveLength(1);
    expect(routeState.acceptCalls[0].input).not.toHaveProperty('requester');
  });

  it('POST validates commitSha/buildId (400) and forwards Control API 403 cleanly', async () => {
    routeState.user = { id: 'kc-admin', email: 'admin@example.com', roles: ['spoke-admin'] };
    routeState.accessToken = 'eyJ.fake.access';

    const badSha = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: 'invalid', requester: REQUESTER }),
      }),
      routeCtx('build-42'),
    );
    expect(badSha.status).toBe(400);

    routeState.acceptResult = new ControlApiError(403, 'not authorized by control api', '/accept');
    const upstream403 = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1, requester: REQUESTER }),
      }),
      routeCtx('build-42'),
    );
    expect(upstream403.status).toBe(403);
    expect(await upstream403.json()).toEqual({ error: 'Request could not be completed' });
    expect(routeState.acceptCalls[0].input.accessToken).toBe('eyJ.fake.access');
  });

  it('POST keeps a safe Control API acceptance reason and hides unexpected errors', async () => {
    routeState.user = { id: 'kc-admin', email: 'admin@example.com', roles: ['spoke-admin'] };
    routeState.acceptResult = new ControlApiError(
      403,
      'only the build requester or an authorized tenant approver may accept this build',
      '/accept',
    );
    const refused = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1 }),
      }),
      routeCtx('build-42'),
    );
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: 'only the build requester or an authorized tenant approver may accept this build',
    });

    routeState.acceptResult = new ControlApiError(
      409,
      'build acceptance already recorded for this commit',
      '/accept',
    );
    const conflict = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1 }),
      }),
      routeCtx('build-42'),
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: 'build acceptance already recorded for this commit',
    });

    routeState.acceptResult = new ControlApiError(
      500,
      'internal path /var/secret leaked',
      '/accept',
    );
    const failed = await POST(
      new NextRequest('http://pulse.local/api/builds/build-42/acceptance', {
        method: 'POST',
        body: JSON.stringify({ commitSha: SHA_V1 }),
      }),
      routeCtx('build-42'),
    );
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'Control API request failed' });
  });
});
