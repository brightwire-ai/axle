// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import type { PlatformCapabilitiesResponse } from '@/lib/platform-capabilities';
import { GithubGovernanceView } from '../github-governance-view';
import { PlatformCapabilitiesCard } from '../platform-capabilities-card';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_DATA: PlatformCapabilitiesResponse = {
  fleetConfigured: true,
  fleetRepo: 'example-org/example-fleet',
  valuesPath: 'hub/values.yaml',
  capabilities: {
    partnerTelemetry: { enabled: false },
    reviewAllSources: { enabled: false, requireIndependentVerification: true },
    githubPlatformExtensions: { enabled: true, subIssuesLinkEnabled: false },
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
      clientCount: 2,
    },
    spokeHandoffs: { enabled: false, routeCount: 1 },
    githubGovernance: {
      enabled: false,
      trackedRepos: [],
      policyRepo: '',
      policyPath: '.github/maintainer-policy.yml',
      ownerEmails: [],
      stalledHours: 4,
    },
  },
};

const DISABLED_DASHBOARD: GithubGovernanceDashboard = {
  enabled: false,
  trackedRepos: [],
  canMutatePolicy: false,
  repos: [],
  rollup: {
    repoCount: 0,
    openIssues: { total: 0, byLabel: {} },
    openPulls: { total: 0, byLabel: {} },
    ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 0, blockedOnOwnerReview: 0 },
    velocity: {
      prsMerged24h: 0,
      prsMerged7d: 0,
      prsMergedPerDay: 0,
      medianTimeToMergeHours: null,
      issuesOpened7d: 0,
      issuesClosed7d: 0,
      mergeQueueThroughput7d: 0,
    },
    recentMerges: [],
  },
  policy: null,
};

let container: HTMLDivElement;
let root: Root;
const calls: { url: string; method: string; body: unknown }[] = [];

function setInputValue(input: HTMLInputElement, value: string) {
  const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  proto?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const flush = async () => {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  calls.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PlatformCapabilitiesCard (#2506)', () => {
  it('renders cleanly alongside disabled GitHub Governance dashboard with Active/Off badges', async () => {
    await act(async () => {
      root.render(
        createElement(
          'div',
          null,
          createElement(PlatformCapabilitiesCard, { data: BASE_DATA }),
          createElement(GithubGovernanceView, { dashboard: DISABLED_DASHBOARD }),
        ),
      );
    });

    expect(container.textContent).toContain('Platform capabilities & opt-ins');
    expect(container.textContent).toContain('GitHub governance is disabled');
    expect(container.textContent).toContain('Active');
    expect(container.textContent).toContain('Off');
    expect(container.textContent).toContain('example-org/example-fleet');

    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.textContent).toBe('Propose fleet PR');
    expect(submit.disabled).toBe(true);
  });

  it('validates required repos/emails when enabling GitHub Governance and submits a fleet PR with clickable link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(
          JSON.stringify({
            pr: {
              number: 42,
              url: 'https://github.com/example-org/example-fleet/pull/42',
              branch: 'capabilities/platform-opt-ins-20261219',
              draft: false,
              reused: false,
            },
            repo: 'example-org/example-fleet',
            path: 'hub/values.yaml',
            changes: [
              'partnerTelemetry.enabled: false -> true',
              'githubGovernance.enabled: false -> true',
            ],
            before: {},
            pending: {},
          }),
          { status: 200 },
        );
      }),
    );

    await act(async () => {
      root.render(createElement(PlatformCapabilitiesCard, { data: BASE_DATA }));
    });

    // Enable GitHub Governance without repos/emails -> inline validation blocks submit
    const govToggle = container.querySelector(
      'input[name="githubGovernance.enabled"]',
    ) as HTMLInputElement;
    await act(async () => {
      govToggle.click();
    });
    expect(container.textContent).toContain(
      'GitHub governance requires at least one tracked owner/repo.',
    );
    expect(container.textContent).toContain('GitHub governance requires at least one owner email.');
    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    // Fill required inputs + toggle partnerTelemetry + add reason
    const trackedInput = container.querySelector(
      'input[name="githubGovernance.trackedRepos"]',
    ) as HTMLInputElement;
    const ownerInput = container.querySelector(
      'input[name="githubGovernance.ownerEmails"]',
    ) as HTMLInputElement;
    const telemetryToggle = container.querySelector(
      'input[name="partnerTelemetry.enabled"]',
    ) as HTMLInputElement;
    const reasonInput = container.querySelector('input[name="reason"]') as HTMLInputElement;

    await act(async () => {
      setInputValue(trackedInput, 'example-org/example-platform');
      setInputValue(ownerInput, 'owner@example.test');
      telemetryToggle.click();
      setInputValue(reasonInput, 'Bootstrap governance and partner telemetry');
    });

    expect(submit.disabled).toBe(false);

    await act(async () => {
      submit.click();
    });
    await flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: '/api/hub/github/capabilities/propose-pr',
      method: 'POST',
      body: {
        capabilities: {
          partnerTelemetry: { enabled: true },
          githubGovernance: {
            enabled: true,
            trackedRepos: ['example-org/example-platform'],
            policyRepo: '',
            ownerEmails: ['owner@example.test'],
          },
        },
        reason: 'Bootstrap governance and partner telemetry',
      },
    });

    expect(container.textContent).toContain('Fleet PR #42 opened');
    const link = container.querySelector(
      'a[href="https://github.com/example-org/example-fleet/pull/42"]',
    );
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain('Review fleet PR #42 on GitHub');
  });

  it('disables subIssuesLinkEnabled when githubPlatformExtensions is toggled off and surfaces server errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'owner coreApproval required' }), { status: 403 }),
      ),
    );

    await act(async () => {
      root.render(createElement(PlatformCapabilitiesCard, { data: BASE_DATA }));
    });

    const gpeToggle = container.querySelector(
      'input[name="githubPlatformExtensions.enabled"]',
    ) as HTMLInputElement;
    const subToggle = container.querySelector(
      'input[name="githubPlatformExtensions.subIssuesLinkEnabled"]',
    ) as HTMLInputElement;
    expect(gpeToggle.checked).toBe(true);
    expect(subToggle.disabled).toBe(false);

    await act(async () => {
      subToggle.click();
    });
    expect(subToggle.checked).toBe(true);

    // Turning parent off clears and disables subIssuesLinkEnabled
    await act(async () => {
      gpeToggle.click();
    });
    expect(subToggle.checked).toBe(false);
    expect(subToggle.disabled).toBe(true);

    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await act(async () => {
      submit.click();
    });
    await flush();

    expect(container.textContent).toContain('owner coreApproval required');
  });
});
