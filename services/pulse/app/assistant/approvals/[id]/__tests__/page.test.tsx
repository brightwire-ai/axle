import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET_HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.DEEP_LINK_SECRET_TOKEN.sig';

const state = vi.hoisted(() => ({
  session: null as null | {
    user: { id: string; email?: string; roles: string[]; operator?: boolean; viewerOnly?: boolean };
    operator?: boolean;
  },
  caller: {
    viewer: true,
    admin: true,
    humanToken: 'eyJhbGciOiJSUzI1NiJ9.DEEP_LINK_SECRET_TOKEN.sig' as string | null,
    humanState: 'active' as 'active' | 'reauth' | 'retry' | 'none',
  },
}));

const loadApprovalByIdMock = vi.fn();

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('@/lib/auth', () => ({ auth: async () => state.session }));
vi.mock('@/lib/hub/human-token', () => ({ hubCaller: async () => state.caller }));
vi.mock('@/lib/hub/approvals', async () => {
  const actual = await vi.importActual<typeof import('@/lib/hub/approvals')>('@/lib/hub/approvals');
  return {
    ...actual,
    loadApprovalById: (...args: unknown[]) => loadApprovalByIdMock(...args),
  };
});

const { default: AssistantApprovalDetailPage } = await import('../page');

describe('AssistantApprovalDetailPage (/assistant/approvals/[id]) (#70)', () => {
  beforeEach(() => {
    process.env.PULSE_MODE = 'hub';
    state.session = {
      user: { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin'] },
    };
    state.caller = {
      viewer: true,
      admin: true,
      humanToken: SECRET_HUMAN_TOKEN,
      humanState: 'active',
    };
    loadApprovalByIdMock.mockReset();
    loadApprovalByIdMock.mockResolvedValue({
      ok: true,
      data: {
        approvalId: 'plan:abc-123',
        targetKind: 'plan',
        targetId: 'abc-123',
        requestId: null,
        planId: 'abc-123',
        turnId: 'turn-7',
        cardId: 'card-9',
        action: 'fleet.rollout',
        riskTier: 'high',
        tierCode: 'T3_VERIFIED',
        requiresConfirmationStep: true,
        scope: { tenant: 'acme', resource: 'plan:abc-123', target: 'rollout' },
        summary: 'Approve staged fleet rollout for acme',
        effect: 'Applies staged rollout and resumes paused HAA turn.',
        rollback: 'Revert commit on fleet repo.',
        payloadHash: 'sha256:abcdef0123456789',
        expiresAt: '2099-12-29T12:00:00Z',
        surfaceOrigin: 'openwebui',
        status: 'pending',
        auditId: null,
        decidedBy: null,
        decidedAt: null,
        surface: null,
        resumeStatus: null,
      },
    });
  });

  afterEach(() => {
    delete process.env.PULSE_MODE;
  });

  it('returns 404 on spokes without loading anything', async () => {
    process.env.PULSE_MODE = 'spoke';
    await expect(
      AssistantApprovalDetailPage({ params: Promise.resolve({ id: 'plan:abc-123' }) }),
    ).rejects.toThrow('NOT_FOUND');
    expect(loadApprovalByIdMock).not.toHaveBeenCalled();
  });

  it('redirects unauthenticated users with safe callbackUrl', async () => {
    state.session = null;
    await expect(
      AssistantApprovalDetailPage({ params: Promise.resolve({ id: 'plan:abc-123' }) }),
    ).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Fassistant%2Fapprovals%2Fplan%3Aabc-123',
    );
    expect(loadApprovalByIdMock).not.toHaveBeenCalled();
  });

  it('renders ADMIN_REQUIRED with zero Control API reads for viewers and operator sessions', async () => {
    state.session = { user: { id: 'v', roles: ['pulse-viewer'] } };
    const html = renderToStaticMarkup(
      await AssistantApprovalDetailPage({ params: Promise.resolve({ id: 'plan:abc-123' }) }),
    );
    expect(html).toContain('This page is for hub admins');
    expect(loadApprovalByIdMock).not.toHaveBeenCalled();
  });

  it('renders ApprovalActionCard with full context and never leaks the human token', async () => {
    const html = renderToStaticMarkup(
      await AssistantApprovalDetailPage({ params: Promise.resolve({ id: 'plan:abc-123' }) }),
    );
    expect(loadApprovalByIdMock).toHaveBeenCalledWith(
      { humanToken: SECRET_HUMAN_TOKEN },
      'plan:abc-123',
    );
    expect(html).toContain('data-testid="approval-card-plan:abc-123"');
    expect(html).toContain('High risk');
    expect(html).toContain('fleet.rollout');
    expect(html).toContain('Approve staged fleet rollout for acme');
    expect(html).toContain('Review &amp; Approve');
    expect(html).not.toContain(SECRET_HUMAN_TOKEN);
  });

  it('shows reauth banner without falling back to service token when humanToken is absent', async () => {
    state.caller = { viewer: true, admin: true, humanToken: null, humanState: 'reauth' };
    const html = renderToStaticMarkup(
      await AssistantApprovalDetailPage({ params: Promise.resolve({ id: 'plan:abc-123' }) }),
    );
    expect(loadApprovalByIdMock).not.toHaveBeenCalled();
    expect(html).toContain('Sign in again');
    expect(html).toContain('no service-token fallback');
  });
});
