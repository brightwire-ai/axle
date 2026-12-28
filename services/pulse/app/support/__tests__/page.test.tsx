import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let viewerAllowed = true;
let callerState: {
  admin: boolean;
  humanToken: string | null;
  humanState: 'active' | 'reauth' | 'retry' | 'none';
} = { admin: true, humanToken: 'eyJ.human.sig', humanState: 'active' };
const loadSupportMock = vi.fn();

vi.mock('@/lib/hub/gate', () => ({
  hubViewer: vi.fn(async () => viewerAllowed),
  VIEWER_REQUIRED: 'A Pulse viewer role is required to view this page.',
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: vi.fn(async () => callerState),
}));
vi.mock('@/lib/hub/support', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/support')>('@/lib/hub/support');
  return {
    ...actual,
    loadSupport: (...args: unknown[]) => loadSupportMock(...args),
  };
});

const { default: SupportPage } = await import('../page');

const EMPTY_MODEL = {
  now: Date.parse('2026-10-06T12:00:00Z'),
  tickets: {
    ok: true as const,
    data: {
      rows: [],
      metrics: {
        open: 0,
        needsHuman: 0,
        unanswered: 0,
        waitingOnOpenIssue: 0,
        linkedIssueCount: 0,
        unresolvedIssueCount: 0,
        oldestOpenHours: null,
        opened7d: 0,
        closed7d: 0,
        sample: 0,
      },
    },
  },
  platformRepo: null,
  issueLookupNotice: null,
  truncated: false,
};

describe('SupportPage (/support) RBAC and session handling', () => {
  beforeEach(() => {
    viewerAllowed = true;
    callerState = { admin: true, humanToken: 'eyJ.human.sig', humanState: 'active' };
    loadSupportMock.mockReset();
    loadSupportMock.mockResolvedValue(EMPTY_MODEL);
  });

  it('denies access with VIEWER_REQUIRED when hubViewer returns false', async () => {
    viewerAllowed = false;
    const html = renderToStaticMarkup(await SupportPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('A Pulse viewer role is required to view this page.');
    expect(loadSupportMock).not.toHaveBeenCalled();
  });

  it('reads as the human admin when active and as the service token for a viewer', async () => {
    await SupportPage({ searchParams: Promise.resolve({ filter: 'open' }) });
    expect(loadSupportMock).toHaveBeenCalledWith({ humanToken: 'eyJ.human.sig' });

    loadSupportMock.mockClear();
    callerState = { admin: false, humanToken: null, humanState: 'none' };
    await SupportPage({ searchParams: Promise.resolve({}) });
    expect(loadSupportMock).toHaveBeenCalledWith({});
  });

  it('shows the re-auth sign-in banner when an admin session expired', async () => {
    callerState = { admin: true, humanToken: null, humanState: 'reauth' };
    const html = renderToStaticMarkup(await SupportPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(html).toContain('Sign in again');
  });
});
