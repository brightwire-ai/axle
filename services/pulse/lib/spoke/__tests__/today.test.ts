import { describe, expect, it, vi } from 'vitest';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { ControlApiError } from '@/lib/control-api';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';
import { SPOKE_PLAIN } from '@/lib/shared/notices';
import { loadSpokeToday, spokeTileError, spokeTodaySubtitle } from '../today';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const TECH =
  /`|\b[a-z-]+:(?:read|write|approve)\b|CONTROL_API_TOKEN|HUB_ROUTES|\/api\/|\b(?:401|403|404|5\d\d)\b/;

function makeLoaders(overrides: Partial<Parameters<typeof loadSpokeToday>[0]['loaders']> = {}) {
  return {
    getTenant: vi.fn(async () => ({
      slug: 'acme',
      displayName: 'Acme Corp',
      profile: 'standard',
      packVersion: '0.4.2',
      status: 'active',
    })),
    listRequests: vi.fn(async () => [
      {
        id: 'req-closed-0001',
        slug: 'acme',
        kind: 'support' as const,
        summary: 'Already closed',
        status: 'applied' as const,
        createdAt: '2026-10-01T00:00:00Z',
        payload: { secret: 'MUST_NOT_APPEAR' },
      },
      {
        id: 'req-new-0002',
        slug: 'acme',
        kind: 'integration' as const,
        summary: 'Add integration',
        status: 'open' as const,
        createdAt: '2026-10-08T10:00:00Z',
        payload: { token: 'SECRET_PAYLOAD' },
      },
      {
        id: 'req-old-0003',
        slug: 'acme',
        kind: 'budget' as const,
        summary: 'Increase cap',
        status: 'needs-human' as const,
        createdAt: '2026-10-06T12:00:00Z',
        payload: { secret: 'DO_NOT_EXPOSE' },
      },
    ]),
    listSpecialists: vi.fn(async () => ({
      specialists: [
        {
          id: 'ops',
          status: 'active',
          spec: { name: 'Ops' },
          proposal: { extraTools: ['search'] },
        },
        { id: 'docs', status: 'active', spec: { name: 'Docs' }, proposal: null },
      ],
      approvalSurface: { approver: 'spoke-admin' },
    })),
    getSpend: vi.fn(async () => ({
      since: '2026-10-07T12:00:00Z',
      windowSpendUsd: 18.75,
      requests: 34,
      truncated: false,
    })),
    getModelAuth: vi.fn(async () => ({
      slug: 'acme',
      reportedAt: '2026-10-08T11:30:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok' as const,
              accountEmail: 'private@example.test',
              usage: {
                plan: 'plus',
                windows: [{ label: '5h', usedPercent: 85 }],
                fallbacks: 0,
              },
            },
          ],
        },
      ],
    })),
    listDashboards: vi.fn(async () => ({
      items: [
        {
          id: 'ops',
          section: 'operations',
          title: 'Ops Board',
          visibility: 'shared' as const,
          schema: 'pulse.dashboard.v2' as const,
          updatedAt: '2026-10-08T09:00:00Z',
        },
        {
          id: 'draft',
          section: 'personal',
          title: 'My Draft',
          visibility: 'private' as const,
          schema: 'pulse.dashboard.v2' as const,
          updatedAt: '2026-10-08T11:00:00Z',
        },
      ],
      sections: ['operations', 'personal'],
    })),
    getSiteReviewStatus: vi.fn(async () => normalizeSiteReviewStatus(STATUS_FIXTURE)),
    ...overrides,
  };
}

describe('loadSpokeToday', () => {
  it('loads all enabled tiles in parallel, omits payloads and account emails, and gates quota warnings by role', async () => {
    const loaders = makeLoaders();
    const adminModel = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 3,
      controlApiConfigured: true,
      userId: 'u-1',
      userRoles: ['pulse-admin'],
      dashboardsEnabled: true,
      websiteEnabled: true,
      loaders,
    });

    expect(adminModel.waiting.requests.ok).toBe(true);
    if (adminModel.waiting.requests.ok) {
      expect(adminModel.waiting.requests.data.open).toBe(2);
      expect(adminModel.waiting.requests.data.needsAdmin).toBe(1);
      expect(adminModel.waiting.requests.data.oldestHours).toBe(48);
      expect(adminModel.waiting.requests.data.top.map((r) => r.id)).toEqual([
        'req-old-0003',
        'req-new-0002',
      ]);
    }
    expect(adminModel.waiting.specialists).toEqual({
      ok: true,
      data: {
        pendingProposals: 1,
      },
    });
    expect(adminModel.workspace).toEqual({
      ok: true,
      data: { status: 'active', profile: 'standard', packVersion: '0.4.2', moduleCount: 3 },
    });
    expect(adminModel.modelUsage.spend).toEqual({
      ok: true,
      data: { spend24h: 18.75, requests: 34, truncated: false },
    });
    expect(adminModel.modelUsage.subscriptions.ok).toBe(true);
    if (adminModel.modelUsage.subscriptions.ok) {
      expect(adminModel.modelUsage.subscriptions.data.warnings.length).toBe(1);
    }
    expect(adminModel.dashboards?.ok && adminModel.dashboards.data).toMatchObject({
      shared: 1,
      privateCount: 1,
    });
    expect(adminModel.dashboards?.ok && adminModel.dashboards.data.recent[0].id).toBe('draft');
    expect(adminModel.website?.ok).toBe(true);

    const serialized = JSON.stringify(adminModel);
    expect(serialized).not.toContain('SECRET_PAYLOAD');
    expect(serialized).not.toContain('DO_NOT_EXPOSE');
    expect(serialized).not.toContain('private@example.test');

    // Viewers never receive admin quota warnings.
    const viewerModel = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 3,
      controlApiConfigured: true,
      userId: 'u-2',
      userRoles: ['pulse-viewer'],
      dashboardsEnabled: true,
      websiteEnabled: true,
      loaders: makeLoaders(),
    });
    expect(
      viewerModel.modelUsage.subscriptions.ok && viewerModel.modelUsage.subscriptions.data.warnings,
    ).toEqual([]);
  });

  it('handles empty workspace states cleanly', async () => {
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 0,
      controlApiConfigured: true,
      userId: 'u-1',
      userRoles: ['pulse-viewer'],
      dashboardsEnabled: true,
      websiteEnabled: false,
      loaders: makeLoaders({
        listRequests: async () => [],
        listSpecialists: async () => ({ specialists: [], approvalSurface: null }),
        getSpend: async () => ({ windowSpendUsd: 0, requests: 0, truncated: false }),
        getModelAuth: async () => ({ slug: 'acme', reportedAt: null, stale: false, agents: [] }),
        listDashboards: async () => ({ items: [], sections: [] }),
      }),
    });

    expect(model.waiting.requests.ok && model.waiting.requests.data.open).toBe(0);
    expect(model.waiting.specialists.ok && model.waiting.specialists.data.pendingProposals).toBe(0);
    expect(model.dashboards?.ok && model.dashboards.data).toEqual({
      shared: 0,
      privateCount: 0,
      recent: [],
    });
    expect(model.website).toBeNull();
  });

  it('makes zero Control API calls when unconfigured while still loading bucket dashboards', async () => {
    const loaders = makeLoaders();
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 1,
      controlApiConfigured: false,
      userId: 'u-1',
      userRoles: ['pulse-viewer'],
      dashboardsEnabled: true,
      websiteEnabled: true,
      loaders,
    });

    expect(loaders.getTenant).not.toHaveBeenCalled();
    expect(loaders.listRequests).not.toHaveBeenCalled();
    expect(loaders.listSpecialists).not.toHaveBeenCalled();
    expect(loaders.getSpend).not.toHaveBeenCalled();
    expect(loaders.getModelAuth).not.toHaveBeenCalled();
    expect(loaders.getSiteReviewStatus).not.toHaveBeenCalled();
    expect(loaders.listDashboards).toHaveBeenCalledWith('u-1');

    expect(model.waiting.requests.ok).toBe(false);
    if (!model.waiting.requests.ok) {
      expect(model.waiting.requests.notice).not.toMatch(TECH);
      expect(model.waiting.requests.detail).toBe(SPOKE_PLAIN.controlApiNotConfigured.detail);
    }
    expect(model.website?.ok).toBe(false);
    expect(model.dashboards?.ok).toBe(true);
  });

  it('degrades each failing tile independently with plain notices', async () => {
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 2,
      controlApiConfigured: true,
      userId: 'u-1',
      userRoles: ['pulse-admin'],
      dashboardsEnabled: true,
      websiteEnabled: true,
      loaders: makeLoaders({
        getSpend: async () => {
          throw new ControlApiError(502, 'Control API: scope cost:read required', '/spend');
        },
        getSiteReviewStatus: async () => {
          throw new Error('Unexpected response (HTTP 503)');
        },
      }),
    });

    expect(model.waiting.requests.ok).toBe(true);
    expect(model.workspace.ok).toBe(true);
    expect(model.dashboards?.ok).toBe(true);

    expect(model.modelUsage.spend.ok).toBe(false);
    if (!model.modelUsage.spend.ok) {
      expect(model.modelUsage.spend.notice).not.toMatch(TECH);
      expect(model.modelUsage.spend.detail).toContain('cost:read');
    }
    expect(model.website?.ok).toBe(false);
    if (model.website && !model.website.ok) {
      expect(model.website.notice).not.toMatch(TECH);
      expect(model.website.detail).toBe('Unexpected response (HTTP 503)');
    }
  });

  it('skips dashboards and website fetches when disabled', async () => {
    const loaders = makeLoaders();
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 2,
      controlApiConfigured: true,
      userId: 'u-1',
      dashboardsEnabled: false,
      websiteEnabled: false,
      loaders,
    });
    expect(loaders.listDashboards).not.toHaveBeenCalled();
    expect(loaders.getSiteReviewStatus).not.toHaveBeenCalled();
    expect(model.dashboards).toBeNull();
    expect(model.website).toBeNull();
  });

  it('assigns distinct non-identifying keys when two accounts share a provider', async () => {
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 1,
      controlApiConfigured: true,
      userId: 'u-1',
      userRoles: ['pulse-viewer'],
      dashboardsEnabled: false,
      websiteEnabled: false,
      loaders: makeLoaders({
        getModelAuth: async () => ({
          slug: 'acme',
          reportedAt: '2026-10-08T11:30:00Z',
          stale: false,
          agents: [
            {
              agentId: 'main',
              providers: [
                { provider: 'openai-codex', status: 'ok', accountEmail: 'one@example.test' },
                { provider: 'openai-codex', status: 'ok', accountEmail: 'two@example.test' },
              ],
            },
          ],
        }),
      }),
    });
    expect(model.modelUsage.subscriptions.ok).toBe(true);
    if (model.modelUsage.subscriptions.ok) {
      const providers = model.modelUsage.subscriptions.data.providers;
      expect(providers).toHaveLength(2);
      expect(providers[0].label).toBe(providers[1].label);
      expect(providers.map((p) => p.key)).toEqual(['openai|0', 'openai|1']);
    }
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain('one@example.test');
    expect(serialized).not.toContain('two@example.test');
  });

  it('degrades non-overridden tiles instead of rejecting on partial loader overrides', async () => {
    const model = await loadSpokeToday({
      now: NOW,
      tenantName: 'Acme Corp',
      profile: 'standard',
      moduleCount: 2,
      controlApiConfigured: true,
      userId: 'u-1',
      userRoles: ['pulse-viewer'],
      dashboardsEnabled: false,
      websiteEnabled: true,
      loaders: {
        getTenant: async () => ({
          slug: 'acme',
          displayName: 'Acme Corp',
          profile: 'standard',
          packVersion: '0.4.2',
          status: 'active',
        }),
      },
    });
    expect(model.workspace.ok).toBe(true);
    expect(model.waiting.requests.ok).toBe(false);
    expect(model.waiting.specialists.ok).toBe(false);
    expect(model.modelUsage.spend.ok).toBe(false);
    expect(model.modelUsage.subscriptions.ok).toBe(false);
    expect(model.website?.ok).toBe(false);
  });

  it('translates ControlApiError(0) to SPOKE_PLAIN and formats subtitles', () => {
    const err = spokeTileError('Audit', new ControlApiError(0, 'CONTROL_API_TOKEN missing', '/x'));
    expect(err.notice).not.toMatch(TECH);
    expect(err.detail).toContain('CONTROL_API_TOKEN');
    expect(spokeTodaySubtitle('Acme', { dashboards: false, website: false })).toBe(
      'Acme workspace: what is waiting, workspace status and model usage at a glance.',
    );
    expect(spokeTodaySubtitle('Acme', { dashboards: true, website: true })).toBe(
      'Acme workspace: what is waiting, workspace status, model usage, dashboards and website at a glance.',
    );
  });
});
