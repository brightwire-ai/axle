/**
 * /specialists (spoke Pulse): a Planka seat identity proposal shows its boards, the change against the live grant
 * and the user's words before the approve button, also for an already-active seat.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { expectSeatSummaries, SEAT_ROWS } from '@/lib/__tests__/specialist-planka-seat-fixtures';

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: 'ada', roles: ['spoke-admin'] } }),
}));
vi.mock('@/lib/modules', () => ({ pulseMode: () => 'spoke' }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('@/lib/auth-types', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-types')>()),
  hasRole: () => true,
}));
vi.mock('@/components/specialists/decision-buttons', () => ({
  SpecialistDecision: ({ id }: { id: string }) => (
    <form data-decision={id}>
      {/** biome-ignore lint/a11y/useButtonType: default button type is existing behavior */}
      <button>Approve</button>
    </form>
  ),
}));
vi.mock('@/lib/control-api', () => ({
  ControlApiError: class extends Error {},
  controlApi: () => ({
    listSpecialists: async () => ({
      specialists: SEAT_ROWS,
      approvalSurface: { approver: 'spoke-admin', relay: 'r' },
    }),
  }),
}));

import SpecialistsPage from '../page';

describe('/specialists seat identity proposals', () => {
  it('shows exact boards, added and removed scope and the ask before each decision; never a secret slot', async () => {
    const html = renderToStaticMarkup(await SpecialistsPage());
    expectSeatSummaries(html, expect as never);
  });
});
