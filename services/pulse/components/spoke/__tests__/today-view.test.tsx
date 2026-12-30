import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SpokeTodayModel } from '@/lib/spoke/today';
import { SpokeTodayView, type SpokeWorkspaceCard } from '../today-view';

const NOW = Date.parse('2026-10-08T12:34:00Z');

const CARDS: SpokeWorkspaceCard[] = [
  {
    title: 'Dashboards',
    description: 'Data dashboards authored by your team and agents.',
    icon: 'monitoring',
    href: '/dashboards',
    action: 'Open Dashboards',
  },
  {
    title: 'Admin',
    description: 'Tenant status, audit stream and change requests.',
    icon: 'admin_panel_settings',
    href: '/admin',
    action: 'Open Admin',
  },
];

const FULL_MODEL: SpokeTodayModel = {
  now: NOW,
  tenantName: 'Acme Corp',
  features: { dashboards: true, website: true },
  waiting: {
    requests: {
      ok: true,
      data: {
        open: 2,
        needsAdmin: 1,
        oldestHours: 48,
        top: [
          {
            id: 'req-old-0001',
            kind: 'budget',
            summary: 'Increase cap',
            status: 'needs-human',
            ageHours: 48,
          },
        ],
      },
    },
    specialists: {
      ok: true,
      data: {
        total: 2,
        pendingProposals: 1,
        approver: 'spoke-admin',
        proposals: [{ id: 'ops', name: 'Ops' }],
      },
    },
  },
  workspace: {
    ok: true,
    data: { status: 'active', profile: 'standard', packVersion: '0.4.2', moduleCount: 3 },
  },
  modelUsage: {
    spend: { ok: true, data: { spend24h: 12.5, requests: 20, truncated: false } },
    subscriptions: {
      ok: true,
      data: {
        total: 1,
        connected: 1,
        stale: true,
        warnings: ['ChatGPT (OpenAI) is at 5h 85%.'],
        providers: [{ label: 'ChatGPT (OpenAI)', state: 'warning', connected: true }],
      },
    },
  },
  dashboards: {
    ok: true,
    data: {
      shared: 2,
      privateCount: 1,
      recent: [{ id: 'ops', section: 'operations', title: 'Ops Board', visibility: 'shared' }],
    },
  },
  website: {
    ok: true,
    data: {
      liveSha: 'aaaaaaa',
      devSha: 'bbbbbbb',
      changedCount: 3,
      pendingStatus: null,
      hasActivePublish: false,
    },
  },
};

function tile(html: string, id: string): string {
  const start = html.indexOf(`data-tile="${id}"`);
  if (start < 0) throw new Error(`missing tile ${id}`);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
}

describe('SpokeTodayView', () => {
  it('renders single-column mobile tiles with no tables and touch-target links', () => {
    const html = renderToStaticMarkup(<SpokeTodayView model={FULL_MODEL} cards={CARDS} />);
    expect(html).toContain('<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">');
    expect(html).not.toContain('<table');

    expect(tile(html, 'waiting')).toContain('2 open requests');
    expect(tile(html, 'waiting')).toContain('Needs Admin');
    expect(tile(html, 'waiting')).toContain('1 specialist proposal waiting');
    expect(tile(html, 'workspace')).toContain('active');
    expect(tile(html, 'workspace')).toContain('0.4.2');
    expect(tile(html, 'model-usage')).toContain('$12.50');
    expect(tile(html, 'model-usage')).toContain('ChatGPT (OpenAI) is at 5h 85%.');
    expect(tile(html, 'model-usage')).toContain('stale');
    expect(tile(html, 'dashboards')).toContain('Ops Board');
    expect(tile(html, 'website')).toContain('3 changes ready to review');

    // Subscriptions never contain dollar signs
    const subsIdx = tile(html, 'model-usage').indexOf('Subscription providers');
    expect(tile(html, 'model-usage').slice(subsIdx)).not.toContain('$');

    // All links carry touch-target
    for (const m of html.matchAll(/<a [^>]*class="([^"]*)"/g)) {
      expect(m[1]).toContain('touch-target');
    }
  });

  it('renders empty and unavailable states with shared Notices and Details disclosures', () => {
    const empty: SpokeTodayModel = {
      now: NOW,
      tenantName: 'Acme Corp',
      features: { dashboards: true, website: true },
      waiting: {
        requests: {
          ok: true,
          data: { open: 0, needsAdmin: 0, oldestHours: null, top: [] },
        },
        specialists: {
          ok: true,
          data: { total: 0, pendingProposals: 0, approver: 'spoke-admin', proposals: [] },
        },
      },
      workspace: {
        ok: false,
        notice: 'Workspace status: Not available: Pulse is not connected to the hub yet.',
        detail: 'CONTROL_API_TOKEN is not configured for this Pulse.',
      },
      modelUsage: {
        spend: { ok: true, data: { spend24h: 0, requests: 0, truncated: false } },
        subscriptions: {
          ok: true,
          data: { total: 0, connected: 0, stale: false, warnings: [], providers: [] },
        },
      },
      dashboards: { ok: true, data: { shared: 0, privateCount: 0, recent: [] } },
      website: {
        ok: true,
        data: {
          liveSha: 'aaaaaaa',
          devSha: 'aaaaaaa',
          changedCount: 0,
          pendingStatus: null,
          hasActivePublish: false,
        },
      },
    };
    const html = renderToStaticMarkup(<SpokeTodayView model={empty} cards={[]} />);
    expect(tile(html, 'waiting')).toContain('Nothing waiting');
    expect(tile(html, 'waiting')).toContain('No specialist proposals waiting.');
    expect(tile(html, 'workspace')).toContain('role="status"');
    expect(tile(html, 'workspace')).toContain(
      '<summary class="touch-target cursor-pointer">Details</summary>',
    );
    expect(tile(html, 'workspace')).toContain('CONTROL_API_TOKEN');
    expect(tile(html, 'dashboards')).toContain('No dashboards yet');
    expect(tile(html, 'website')).toContain('Up to date');
  });
});
