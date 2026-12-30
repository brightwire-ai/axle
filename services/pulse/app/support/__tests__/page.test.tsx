import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let adminAllowed = true;
let signedIn = true;
let callerState: {
  admin: boolean;
  humanToken: string | null;
  humanState: 'active' | 'reauth' | 'retry' | 'none';
} = { admin: true, humanToken: 'eyJ.human.sig', humanState: 'active' };
const loadOverviewMock = vi.fn();
const loadSettingsMock = vi.fn();

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock('@/lib/modules', () => ({ pulseMode: () => 'hub' }));
vi.mock('@/lib/auth', () => ({
  auth: async () =>
    signedIn
      ? { user: { id: 'u', roles: adminAllowed ? ['pulse-admin'] : ['pulse-viewer'] } }
      : null,
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: vi.fn(async () => callerState),
}));
vi.mock('@/lib/hub/support', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/support')>('@/lib/hub/support');
  return {
    ...actual,
    loadSupportOverview: (...args: unknown[]) => loadOverviewMock(...args),
  };
});
vi.mock('@/lib/hub/assistant-settings', () => ({
  loadAssistantSettings: (...args: unknown[]) => loadSettingsMock(...args),
}));

const { default: SupportPage } = await import('../page');

const EMPTY_OVERVIEW = {
  now: Date.parse('2026-10-06T12:00:00Z'),
  overview: {
    ok: true as const,
    data: {
      generatedAt: '2026-10-06T12:00:00Z',
      truncated: false,
      tickets: [],
      queues: { open: 0, inProgress: 0, needsAdmin: 0, resolved: 0, escalated: 0 },
      kpis: {
        openCount: 0,
        awaitingAdminApproval: 0,
        timeToFirstResponseMs: { median: null, p90: null, sample: 0 },
        timeToResolutionMs: { median: null, p90: null, sample: 0 },
        resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
        escalationRate: { escalated: 0, total: 0, ratio: null },
      },
    },
  },
};

describe('SupportPage (/support) RBAC and session handling', () => {
  beforeEach(() => {
    adminAllowed = true;
    signedIn = true;
    callerState = { admin: true, humanToken: 'eyJ.human.sig', humanState: 'active' };
    loadOverviewMock.mockReset();
    loadSettingsMock.mockReset();
    loadOverviewMock.mockResolvedValue(EMPTY_OVERVIEW);
    loadSettingsMock.mockResolvedValue({ ok: true, data: { needsAdminAutoMode: false } });
  });

  it('denies a viewer with the admin-required notice and loads no data', async () => {
    adminAllowed = false;
    const html = renderToStaticMarkup(await SupportPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('This page is for hub admins');
    expect(loadOverviewMock).not.toHaveBeenCalled();
    expect(loadSettingsMock).not.toHaveBeenCalled();
  });

  it('reads as the human admin when the token is active', async () => {
    await SupportPage({ searchParams: Promise.resolve({ filter: 'open' }) });
    expect(loadOverviewMock).toHaveBeenCalledWith({ humanToken: 'eyJ.human.sig' });
    expect(loadSettingsMock).toHaveBeenCalledWith({ humanToken: 'eyJ.human.sig' });
  });

  it('loads no Support data when the admin token is missing or expired', async () => {
    callerState = { admin: true, humanToken: null, humanState: 'reauth' };
    const html = renderToStaticMarkup(await SupportPage({ searchParams: Promise.resolve({}) }));
    expect(loadOverviewMock).not.toHaveBeenCalled();
    expect(loadSettingsMock).not.toHaveBeenCalled();
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(html).toContain('Sign in again');
  });
});
