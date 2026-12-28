import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pulseMode: vi.fn(() => 'hub'),
  requireRole: vi.fn(async () => ({ user: { email: 'owner@example.test', roles: ['admin'] } })),
  getHumanAccess: vi.fn(async () => ({ token: 'human-jwt', state: 'active' })),
  loadHubPlatformCapabilities: vi.fn(async () => ({
    ok: true as const,
    data: {
      fleetConfigured: true,
      fleetRepo: 'example-org/example-fleet',
      valuesPath: 'hub/values.yaml',
      capabilities: {
        partnerTelemetry: { enabled: false },
        reviewAllSources: { enabled: false, requireIndependentVerification: false },
        githubPlatformExtensions: { enabled: false, subIssuesLinkEnabled: false },
        antigravityDispatch: {
          enabled: false,
          allowedRepos: [],
          transport: 'webhook' as const,
          webhookConfigured: false,
        },
        agentProfiles: { enabled: false, gitPushEnabled: false, allowedRepos: [], clientCount: 0 },
        spokeHandoffs: { enabled: false, routeCount: 0 },
        githubGovernance: {
          enabled: false,
          trackedRepos: [],
          policyRepo: '',
          policyPath: '.github/maintainer-policy.yml',
          ownerEmails: [],
          stalledHours: 4,
        },
      },
    },
  })),
  proposeHubPlatformCapabilitiesPr: vi.fn(async () => ({
    ok: true as const,
    data: {
      pr: {
        number: 91,
        url: 'https://github.com/example-org/example-fleet/pull/91',
        branch: 'capabilities/platform-opt-ins-20261219',
        draft: false,
        reused: false,
      },
      repo: 'example-org/example-fleet',
      path: 'hub/values.yaml',
      changes: ['githubGovernance.enabled: false -> true'],
      before: {},
      pending: {},
    },
  })),
  getConfig: vi.fn(() => ({ tenant: { publicUrl: 'https://pulse.example.test' } })),
}));

vi.mock('@/lib/modules', () => ({ pulseMode: mocks.pulseMode }));
vi.mock('@/app/api/admin/_guard', () => ({ requireRole: mocks.requireRole }));
vi.mock('@/lib/hub/human-token', () => ({ getHumanAccess: mocks.getHumanAccess }));
vi.mock('@/lib/hub/platform-capabilities', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/platform-capabilities')>();
  return {
    ...actual,
    loadHubPlatformCapabilities: mocks.loadHubPlatformCapabilities,
    proposeHubPlatformCapabilitiesPr: mocks.proposeHubPlatformCapabilitiesPr,
  };
});
vi.mock('@/lib/config', () => ({ getConfig: mocks.getConfig }));

import { GET } from '../../route';
import { POST } from '../route';

function makePost(body: unknown, origin = 'https://pulse.example.test') {
  return new Request('https://pulse.example.test/api/hub/github/capabilities/propose-pr', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      'sec-fetch-site': origin === 'https://pulse.example.test' ? 'same-origin' : 'cross-site',
    },
    body: JSON.stringify(body),
  });
}

describe('HubPulse /api/hub/github/capabilities BFF routes (#2506)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pulseMode.mockReturnValue('hub');
    mocks.getHumanAccess.mockResolvedValue({ token: 'human-jwt', state: 'active' });
  });

  it('GET returns live capabilities for hub admin and 404s on spokes / 401s without human token', async () => {
    const okRes = await GET();
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ fleetRepo: 'example-org/example-fleet' });

    mocks.pulseMode.mockReturnValueOnce('spoke');
    expect((await GET()).status).toBe(404);

    mocks.getHumanAccess.mockResolvedValueOnce({ token: null, state: 'missing' } as never);
    expect((await GET()).status).toBe(401);
  });

  it('POST proposes a fleet PR for valid owner payload and validates malformed inputs fail closed', async () => {
    const okRes = await POST(
      makePost({
        capabilities: {
          githubGovernance: {
            enabled: true,
            trackedRepos: ['example-org/example-platform'],
            ownerEmails: ['owner@example.test'],
          },
        },
        reason: 'Bootstrap GitHub governance',
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ pr: { number: 91 } });
    expect(mocks.proposeHubPlatformCapabilitiesPr).toHaveBeenCalledTimes(1);

    // Unknown capability key -> 400
    expect((await POST(makePost({ capabilities: { bogus: { enabled: true } } }))).status).toBe(400);
    // subIssuesLinkEnabled without enabled -> 400
    expect(
      (
        await POST(
          makePost({
            capabilities: {
              githubPlatformExtensions: { enabled: false, subIssuesLinkEnabled: true },
            },
          }),
        )
      ).status,
    ).toBe(400);
    // Invalid repo -> 400
    expect(
      (
        await POST(
          makePost({
            capabilities: { antigravityDispatch: { enabled: true, allowedRepos: ['bad'] } },
          }),
        )
      ).status,
    ).toBe(400);
    // Invalid email -> 400
    expect(
      (
        await POST(
          makePost({
            capabilities: {
              githubGovernance: {
                enabled: true,
                trackedRepos: ['example-org/example-platform'],
                ownerEmails: ['not-an-email'],
              },
            },
          }),
        )
      ).status,
    ).toBe(400);
    // Cross-origin CSRF -> 403
    expect(
      (
        await POST(
          makePost(
            { capabilities: { partnerTelemetry: { enabled: true } } },
            'https://evil.example.test',
          ),
        )
      ).status,
    ).toBe(403);
    // Spoke mode -> 404
    mocks.pulseMode.mockReturnValueOnce('spoke');
    expect(
      (await POST(makePost({ capabilities: { partnerTelemetry: { enabled: true } } }))).status,
    ).toBe(404);
    // Non-admin -> 403
    mocks.requireRole.mockResolvedValueOnce({
      response: new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    } as never);
    expect(
      (await POST(makePost({ capabilities: { partnerTelemetry: { enabled: true } } }))).status,
    ).toBe(403);

    expect(mocks.proposeHubPlatformCapabilitiesPr).toHaveBeenCalledTimes(1);
  });
});
