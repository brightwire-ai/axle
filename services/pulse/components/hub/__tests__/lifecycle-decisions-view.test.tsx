import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LifecycleDecisionsView } from '../lifecycle-decisions-view';

const pending = {
  id: '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01',
  hubSlug: 'hub',
  spokeSlug: 'acme',
  spokeId: 'spoke-acme-1',
  direction: 'commission' as const,
  source: 'api' as const,
  requester: 'hub',
  reason: 'new spoke',
  planRevision: 1,
  planHash: 'a'.repeat(64),
  expectedCosts: { monthlyUsd: 12 },
  affectedResources: ['namespace/spoke-acme'],
  checks: { access: 'ok', readiness: 'ok' },
  evidence: {},
  status: 'pending',
  decisionActor: '',
  decisionAt: null,
  decisionReason: '',
  decisionPlanHash: '',
};

describe('lifecycle decisions view', () => {
  it('shows pending separately from approved and keeps retired spokes in history', () => {
    const html = renderToStaticMarkup(
      <LifecycleDecisionsView
        decisions={[
          pending,
          { ...pending, id: 'approved-1', status: 'approved', direction: 'decommission' },
        ]}
        retired={[
          {
            slug: 'retired',
            status: 'decommissioned',
            updatedAt: '2026-12-31T00:00:00.000Z',
            decisionIds: ['approved-1'],
          },
        ]}
        canDecide={true}
      />,
    );
    expect(html).toContain('Pending');
    expect(html).toContain('Approved');
    expect(html).toContain('Executing');
    expect(html).toContain('Blocked');
    expect(html).toContain('Verified');
    expect(html).toContain('spoke-acme-1');
    expect(html).toContain('retired');
    expect(html).toContain('approve');
  });
});
