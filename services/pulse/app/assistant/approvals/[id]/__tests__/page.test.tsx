import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: 'u1', roles: ['pulse-admin'] } }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/lib/modules', () => ({ pulseMode: () => 'hub' }));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({ humanToken: 'token', admin: true }),
}));
vi.mock('@/lib/hub/approvals', () => ({
  loadApproval: async () => ({
    item: {
      approvalId: 'card:15',
      targetKind: 'card',
      targetId: '15',
      action: 'support',
      riskTier: 'low',
      tierCode: 'T1',
      requiresConfirmationStep: false,
      summary: 'Card 15',
      status: 'pending',
      expiresAt: null,
      payloadHash: '',
      cardId: '15',
    },
    notice: null,
  }),
}));

describe('/assistant/approvals/[id]', () => {
  it('renders the verified approval card for a hub admin', async () => {
    const { default: Page } = await import('../page');
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: 'card:15' }) }));
    expect(html).toContain('Pending Approvals');
    expect(html).toContain('Card 15');
    expect(html).toContain('Chat text alone never approves');
  });
});
