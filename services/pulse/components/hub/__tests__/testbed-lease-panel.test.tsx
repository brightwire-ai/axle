import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TestbedLeasePanel } from '../testbed-lease-panel';

describe('TestbedLeasePanel', () => {
  it('renders nothing when disabled or on production hubs', () => {
    const prodHtml = renderToStaticMarkup(
      createElement(TestbedLeasePanel, {
        initialStatus: {
          enabled: false,
          deploymentTier: 'production',
          active: false,
          mode: null,
          leases: [],
        },
      }),
    );
    expect(prodHtml).toBe('');
  });

  it('renders active lease details and Force release control on testbed hubs', () => {
    const html = renderToStaticMarkup(
      createElement(TestbedLeasePanel, {
        initialStatus: {
          enabled: true,
          deploymentTier: 'testbed',
          active: true,
          mode: 'exclusive',
          leases: [
            {
              id: '11111111-2222-3333-4444-555555555555',
              hubSlug: 'hub',
              mode: 'exclusive',
              holderId: 'observer:obs-1',
              holderLabel: 'Release Conductor',
              reason: 'Cumulative train adoption',
              acquiredAt: '2026-12-19T20:00:00.000Z',
              renewedAt: null,
              expiresAt: '2026-12-19T20:30:00.000Z',
              remainingSeconds: 600,
            },
          ],
        },
      }),
    );
    expect(html).toContain('Testbed verification leases');
    expect(html).toContain('Exclusive lease active');
    expect(html).toContain('Release Conductor');
    expect(html).toContain('Cumulative train adoption');
    expect(html).toContain('Force release');
  });
});
