import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET_HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.SUPER_SECRET_SUPPORT_TOKEN.sig';

const state = vi.hoisted(() => ({
  session: null as null | {
    user: { id: string; email?: string; roles: string[]; operator?: boolean; viewerOnly?: boolean };
    operator?: boolean;
  },
  caller: {
    viewer: true,
    admin: true,
    humanToken: 'eyJhbGciOiJSUzI1NiJ9.SUPER_SECRET_SUPPORT_TOKEN.sig' as string | null,
    humanState: 'active' as 'active' | 'reauth' | 'retry' | 'none',
  },
}));

const loadSupportOverviewMock = vi.fn();
const loadAssistantSettingsMock = vi.fn();

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('@/lib/auth', () => ({
  auth: async () => state.session,
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: vi.fn(async () => state.caller),
}));
vi.mock('@/lib/hub/support', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/support')>('@/lib/hub/support');
  return {
    ...actual,
    loadSupportOverview: (...args: unknown[]) => loadSupportOverviewMock(...args),
  };
});
vi.mock('@/lib/hub/assistant-settings', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/assistant-settings')>(
    '@/lib/hub/assistant-settings',
  );
  return {
    ...actual,
    loadAssistantSettings: (...args: unknown[]) => loadAssistantSettingsMock(...args),
  };
});

const { default: SupportPage } = await import('../page');

const EMPTY_OVERVIEW = {
  now: Date.parse('2026-12-29T12:00:00Z'),
  generatedAt: '2026-12-29T12:00:00Z',
  overview: {
    ok: true as const,
    data: {
      rows: [],
      kpis: {
        openCount: 0,
        awaitingAdminApproval: 0,
        inProgressCount: 0,
        resolvedCount: 0,
        escalatedCount: 0,
        timeToFirstResponseMs: { median: null, p95: null, sample: 0 },
        timeToResolutionMs: { median: null, p95: null, sample: 0 },
        resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
        escalationRate: { escalated: 0, total: 0, ratio: null },
      },
    },
  },
  platformRepo: 'example-org/axle',
  issueLookupNotice: null,
  truncated: false,
};

const DEFAULT_SETTINGS = {
  ok: true as const,
  data: {
    deploymentId: 'hub',
    needsAdminAutoMode: false,
    effectiveMode: 'off' as const,
    configured: false,
    source: 'default' as const,
    defaultMode: 'off' as const,
    updatedBy: null,
    updatedAt: null,
    behavior: {
      off: 'Wait for explicit approval.',
      on: 'Handle routine items.',
      permissionsNote: 'High-risk gates stay enforced.',
    },
  },
};

describe('SupportPage (/support) strict hub-admin fail-closed gating (#95)', () => {
  beforeEach(() => {
    process.env.PULSE_MODE = 'hub';
    state.session = {
      user: { id: 'admin-1', email: 'admin@example.test', roles: ['pulse-admin'] },
    };
    state.caller = {
      viewer: true,
      admin: true,
      humanToken: SECRET_HUMAN_TOKEN,
      humanState: 'active',
    };
    loadSupportOverviewMock.mockReset();
    loadSupportOverviewMock.mockResolvedValue(EMPTY_OVERVIEW);
    loadAssistantSettingsMock.mockReset();
    loadAssistantSettingsMock.mockResolvedValue(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    delete process.env.PULSE_MODE;
  });

  it('returns 404 (notFound) on spokes without reading Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    await expect(SupportPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NOT_FOUND');
    expect(loadSupportOverviewMock).not.toHaveBeenCalled();
    expect(loadAssistantSettingsMock).not.toHaveBeenCalled();
  });

  it('redirects unauthenticated users to /auth/signin?callbackUrl=%2Fsupport', async () => {
    state.session = null;
    await expect(SupportPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Fsupport',
    );
    expect(loadSupportOverviewMock).not.toHaveBeenCalled();
    expect(loadAssistantSettingsMock).not.toHaveBeenCalled();
  });

  it('renders ADMIN_REQUIRED with zero Control API reads for pulse-viewer, operator, and viewerOnly sessions', async () => {
    const deniedSessions = [
      { user: { id: 'v1', roles: ['pulse-viewer'] } },
      { user: { id: 'op1', roles: ['pulse-admin'], operator: true }, operator: true },
      { user: { id: 'vo1', roles: ['pulse-admin'], viewerOnly: true } },
    ];
    for (const sess of deniedSessions) {
      state.session = sess;
      const html = renderToStaticMarkup(await SupportPage({ searchParams: Promise.resolve({}) }));
      expect(html).toContain('role="alert"');
      expect(html).toContain('This page is for hub admins');
      expect(html).not.toContain('data-testid="auto-mode-toggle"');
      expect(html).not.toContain('Support KPIs');
    }
    expect(loadSupportOverviewMock).not.toHaveBeenCalled();
    expect(loadAssistantSettingsMock).not.toHaveBeenCalled();
  });

  it('loads overview and assistant settings in parallel with humanToken for active hub admins and never leaks the token', async () => {
    const html = renderToStaticMarkup(
      await SupportPage({ searchParams: Promise.resolve({ filter: 'needs-human' }) }),
    );
    expect(loadSupportOverviewMock).toHaveBeenCalledWith({ humanToken: SECRET_HUMAN_TOKEN });
    expect(loadAssistantSettingsMock).toHaveBeenCalledWith({ humanToken: SECRET_HUMAN_TOKEN });
    expect(html).toContain('Auto mode: Off (default)');
    expect(html).toContain('href="/support?filter=needs-admin" aria-current="page"');
    expect(html).not.toContain(SECRET_HUMAN_TOKEN);
  });

  it('never falls back to the service token on reauth or retry and shows sign-in / retry guidance', async () => {
    state.caller = { viewer: true, admin: true, humanToken: null, humanState: 'reauth' };
    const reauthHtml = renderToStaticMarkup(
      await SupportPage({ searchParams: Promise.resolve({}) }),
    );
    expect(loadSupportOverviewMock).not.toHaveBeenCalled();
    expect(loadAssistantSettingsMock).not.toHaveBeenCalled();
    expect(reauthHtml).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(reauthHtml).toContain('Sign in again');

    state.caller = { viewer: true, admin: true, humanToken: null, humanState: 'retry' };
    const retryHtml = renderToStaticMarkup(
      await SupportPage({ searchParams: Promise.resolve({}) }),
    );
    expect(loadSupportOverviewMock).not.toHaveBeenCalled();
    expect(loadAssistantSettingsMock).not.toHaveBeenCalled();
    expect(retryHtml).toContain('could not be refreshed just now');
  });
});
