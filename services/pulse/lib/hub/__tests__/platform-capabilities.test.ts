import { describe, expect, it } from 'vitest';
import {
  buildCapabilitiesProposal,
  draftFromCapabilities,
  type PlatformCapabilitiesState,
} from '../../platform-capabilities';
import {
  loadHubPlatformCapabilities,
  proposeHubPlatformCapabilitiesPr,
} from '../platform-capabilities';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-owner.sig';

const LIVE_CAPS: PlatformCapabilitiesState = {
  partnerTelemetry: { enabled: false },
  reviewAllSources: { enabled: false, requireIndependentVerification: true },
  githubPlatformExtensions: { enabled: false, subIssuesLinkEnabled: false },
  antigravityDispatch: {
    enabled: false,
    allowedRepos: [],
    transport: 'webhook',
    webhookConfigured: false,
  },
  agentProfiles: {
    enabled: false,
    gitPushEnabled: false,
    allowedRepos: [],
    clientCount: 0,
  },
  spokeHandoffs: { enabled: false, routeCount: 0 },
  githubGovernance: {
    enabled: false,
    trackedRepos: [],
    policyRepo: '',
    policyPath: '.github/maintainer-policy.yml',
    ownerEmails: [],
    stalledHours: 4,
  },
};

describe('Hub Pulse Platform Capabilities BFF & diff helpers (#2506)', () => {
  it('loads GET /api/hub/github/capabilities with human token only and refuses missing human token', async () => {
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: String((init?.headers as Record<string, string> | undefined)?.authorization || ''),
      });
      return json({
        fleetConfigured: true,
        fleetRepo: 'example-org/example-fleet',
        valuesPath: 'hub/values.yaml',
        capabilities: LIVE_CAPS,
      });
    }) as unknown as typeof fetch;

    const loaded = await loadHubPlatformCapabilities({
      baseUrl: 'https://control.example.test',
      humanToken: HUMAN,
      fetchImpl,
    });
    expect(loaded.ok).toBe(true);
    expect(calls[0]).toEqual({
      url: 'https://control.example.test/api/hub/github/capabilities',
      auth: `Bearer ${HUMAN}`,
    });

    const noHumanRead = await loadHubPlatformCapabilities({
      baseUrl: 'https://control.example.test',
      humanToken: null,
      token: 'axh_pulse_service',
      fetchImpl,
    });
    expect(noHumanRead.ok).toBe(false);
    if (!noHumanRead.ok) expect(noHumanRead.status).toBe(401);

    const noHumanWrite = await proposeHubPlatformCapabilitiesPr(
      { baseUrl: 'https://control.example.test', humanToken: null },
      { capabilities: { partnerTelemetry: { enabled: true } } },
    );
    expect(noHumanWrite.ok).toBe(false);
    if (!noHumanWrite.ok) expect(noHumanWrite.status).toBe(401);
  });

  it('builds minimal dirty diffs and validates repos/emails when enabling capabilities', () => {
    const baseDraft = draftFromCapabilities(LIVE_CAPS);
    expect(buildCapabilitiesProposal(LIVE_CAPS, baseDraft)).toEqual({
      patch: {},
      errors: [],
      hasChanges: false,
    });

    const missingInputs = buildCapabilitiesProposal(LIVE_CAPS, {
      ...baseDraft,
      antigravityDispatchEnabled: true,
      githubGovernanceEnabled: true,
    });
    expect(missingInputs.hasChanges).toBe(true);
    expect(missingInputs.errors).toContain(
      'Antigravity spoke bridge requires at least one allowed owner/repo.',
    );
    expect(missingInputs.errors).toContain(
      'GitHub governance requires at least one tracked owner/repo.',
    );
    expect(missingInputs.errors).toContain('GitHub governance requires at least one owner email.');

    const valid = buildCapabilitiesProposal(LIVE_CAPS, {
      ...baseDraft,
      partnerTelemetryEnabled: true,
      githubGovernanceEnabled: true,
      governanceTrackedReposText: 'example-org/example-platform',
      governanceOwnerEmailsText: 'Owner@Example.Test',
    });
    expect(valid.errors).toEqual([]);
    expect(valid.patch).toEqual({
      partnerTelemetry: { enabled: true },
      githubGovernance: {
        enabled: true,
        trackedRepos: ['example-org/example-platform'],
        policyRepo: '',
        ownerEmails: ['owner@example.test'],
      },
    });
  });
});
