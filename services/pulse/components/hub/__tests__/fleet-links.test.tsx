import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FLEET_STATUS } from '@/lib/hub/__tests__/fixtures';
import type { FleetStatus } from '@/lib/hub/fleet';
import { FleetView, TenantLink } from '../fleet-view';

describe('Fleet row links to /fleet/<slug>', () => {
  it('links each tenant row in the full table', () => {
    const status = {
      ...FLEET_STATUS,
      tenants: [...FLEET_STATUS.tenants, { ...FLEET_STATUS.tenants[0], slug: 'brightwire' }],
    } as FleetStatus;
    const html = renderToStaticMarkup(<FleetView model={{ source: 'status', status }} />);
    expect(html).toMatch(/<a [^>]*href="\/fleet\/tenant-a-energy"[^>]*>tenant-a-energy<\/a>/);
    expect(html).toMatch(/<a [^>]*href="\/fleet\/brightwire"[^>]*>brightwire<\/a>/);
    // Hub components are not tenants and get no detail link.
    expect(html).not.toContain('href="/fleet/control-api"');
  });

  it("links the basic table's tenant names", () => {
    const html = renderToStaticMarkup(
      <FleetView
        model={{
          source: 'basic',
          notice: 'x',
          rows: [
            {
              slug: 'canary',
              name: 'Canary',
              profile: 'standard',
              packVersion: '0.2',
              health: 'ok',
              drift: false,
              reportedAt: null,
            },
          ],
        }}
      />,
    );
    expect(html).toMatch(/<a [^>]*href="\/fleet\/canary"[^>]*>Canary<\/a>/);
  });

  it('leaves a slug the Control API would refuse as plain text', () => {
    for (const slug of ['Bad Slug', '../hub', 'javascript:alert(1)']) {
      const html = renderToStaticMarkup(<TenantLink slug={slug} />);
      expect(html).not.toContain('<a');
    }
  });
});

describe('Fleet row Open Pulse link (#2165)', () => {
  it('renders Open Pulse from tenantLinks.pulse when showPulseLinks is true', () => {
    const status = {
      ...FLEET_STATUS,
      tenants: [...FLEET_STATUS.tenants, { ...FLEET_STATUS.tenants[0], slug: 'brightwire' }],
    } as FleetStatus;
    const html = renderToStaticMarkup(
      <FleetView
        model={{ source: 'status', status }}
        showPulseLinks
        tenantLinks={{ pulse: 'https://{slug}-pulse.axle.example' }}
      />,
    );
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/tenant-a-energy-pulse\.axle\.example"[^>]*>Open Pulse<\/a>/,
    );
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/brightwire-pulse\.axle\.example"[^>]*>Open Pulse<\/a>/,
    );
  });

  it('renders Open Pulse in the basic table when showPulseLinks and tenantLinks.pulse are set', () => {
    const html = renderToStaticMarkup(
      <FleetView
        model={{
          source: 'basic',
          notice: 'x',
          rows: [
            {
              slug: 'canary',
              name: 'Canary',
              profile: 'standard',
              packVersion: '0.2',
              health: 'ok',
              drift: false,
              reportedAt: null,
            },
          ],
        }}
        showPulseLinks
        tenantLinks={{ pulse: 'https://{slug}-pulse.axle.example' }}
      />,
    );
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/canary-pulse\.axle\.example"[^>]*>Open Pulse<\/a>/,
    );
  });

  it('renders spoke registration pulseUrl when showPulseLinks is true, and suppresses disabled/hub/unsafe rows', () => {
    const status: FleetStatus = {
      ...FLEET_STATUS,
      tenants: [
        {
          ...FLEET_STATUS.tenants[0],
          slug: 'alpha-spoke',
          pulseUrl: 'https://alpha-custom.example.test',
          pulseEnabled: true,
        },
        {
          ...FLEET_STATUS.tenants[0],
          slug: 'beta-disabled',
          pulseUrl: null,
          pulseEnabled: false,
        },
        {
          ...FLEET_STATUS.tenants[0],
          slug: 'hub',
          profile: 'hub',
          pulseUrl: 'https://hub-pulse.example.test',
        },
        {
          ...FLEET_STATUS.tenants[0],
          slug: 'gamma-unsafe',
          pulseUrl: 'http://insecure.example.test',
        },
      ],
    };
    const html = renderToStaticMarkup(
      <FleetView
        model={{ source: 'status', status }}
        showPulseLinks
        tenantLinks={{ pulse: 'https://{slug}-pulse.example.test' }}
      />,
    );
    expect(html).toMatch(
      /<a [^>]*href="https:\/\/alpha-custom\.example\.test"[^>]*>Open Pulse<\/a>/,
    );
    expect(html).not.toContain('beta-disabled-pulse.example.test');
    expect(html).not.toContain('https://hub-pulse.example.test');
    expect(html).not.toContain('http://insecure.example.test');
  });

  it('omits all Open Pulse links when showPulseLinks is false (viewer role)', () => {
    const status: FleetStatus = {
      ...FLEET_STATUS,
      tenants: [
        {
          ...FLEET_STATUS.tenants[0],
          slug: 'alpha-spoke',
          pulseUrl: 'https://alpha-custom.example.test',
          pulseEnabled: true,
        },
      ],
    };
    const html = renderToStaticMarkup(
      <FleetView
        model={{ source: 'status', status }}
        showPulseLinks={false}
        tenantLinks={{ pulse: 'https://{slug}-pulse.example.test' }}
      />,
    );
    expect(html).not.toContain('Open Pulse');
    expect(html).not.toContain('alpha-custom.example.test');
  });
});
