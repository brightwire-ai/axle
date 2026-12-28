/**
 * /fleet/<slug>/specialists (hub Pulse, spoke without a spoke-admins group): the same seat identity summary as the
 * spoke page, from the shared helper, before the hub admin's decision buttons.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { expectSeatSummaries, SEAT_ROWS } from '@/lib/__tests__/specialist-planka-seat-fixtures';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/lib/hub/gate', () => ({
  hubViewer: async () => true,
  VIEWER_REQUIRED: 'viewer required',
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({ admin: true, humanToken: 'h' }),
}));
vi.mock('@/lib/hub/control-api', () => ({
  SLUG_RE: /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/,
  hubClient: () => ({
    read: async () => ({
      ok: true,
      data: { specialists: SEAT_ROWS, approvalSurface: { approver: 'hub-admin', relay: 'r' } },
    }),
  }),
}));
vi.mock('@/components/specialists/decision-buttons', () => ({
  SpecialistDecision: ({ id }: { id: string }) => (
    <form data-decision={id}>
      {/** biome-ignore lint/a11y/useButtonType: default button type is existing behavior */}
      <button>Approve</button>
    </form>
  ),
}));

import HubSpecialistsPage from '../page';

describe('/fleet/<slug>/specialists seat identity proposals', () => {
  it('shows exact boards, added and removed scope and the ask before each decision; never a secret slot', async () => {
    const html = renderToStaticMarkup(
      await HubSpecialistsPage({ params: Promise.resolve({ slug: 'acme' }) }),
    );
    expectSeatSummaries(html, expect as never);
  });
});
