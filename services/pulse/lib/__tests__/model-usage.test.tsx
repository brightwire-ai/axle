import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MeteredSpendSection, SubscriptionSection } from '@/components/model-usage-view';
import type { ModelAuthTenant } from '../model-auth';
import {
  formatPercent,
  formatReset,
  maySeeQuotaWarning,
  meteredFromTenantSpend,
  quotaWarnings,
  subscriptionAccounts,
  waterfallProviders,
} from '../model-usage';

const TENANT: ModelAuthTenant = {
  slug: 'acme',
  reportedAt: '2026-10-13T12:00:00Z',
  stale: false,
  agents: [
    {
      agentId: 'main',
      providers: [
        {
          provider: 'openai-codex',
          status: 'ok',
          accountEmail: 'ada@example.test',
          usage: {
            plan: 'plus',
            windows: [
              { label: '5h', usedPercent: 82, resetAt: Date.parse('2026-10-13T17:00:00Z') },
              { label: 'Week', usedPercent: 10 },
            ],
            fallbacks: 2,
            tokensByAgent: [
              { agentId: 'main', prompt: 100, completion: 20, total: 120 },
              { agentId: 'research', prompt: 5, completion: 5, total: 10 },
            ],
          },
        },
      ],
    },
    {
      agentId: 'research',
      providers: [
        {
          provider: 'openai-codex',
          status: 'ok',
          accountEmail: 'ada@example.test',
          usage: {
            plan: 'plus',
            windows: [{ label: '5h', usedPercent: 40 }],
            fallbacks: 4,
            tokensByAgent: [{ agentId: 'main', prompt: 80, completion: 40, total: 90 }],
          },
        },
      ],
    },
    {
      agentId: 'main',
      providers: [
        {
          provider: 'xai',
          status: 'ok',
          usage: { exhausted: true, windows: [], fallbacks: 1 },
        },
      ],
    },
  ],
};

describe('subscription accounts', () => {
  it('keeps the higher percent and the max tokens and fallbacks for one shared account', () => {
    const rows = subscriptionAccounts(TENANT, { includeEmail: true });
    const openai = rows.find((r) => r.label.startsWith('ChatGPT'));
    expect(openai?.email).toBe('ada@example.test');
    expect(openai?.plan).toBe('plus');
    expect(openai?.windows.find((w) => w.label === '5h')?.usedPercent).toBe(82);
    expect(openai?.fallbacks).toBe(4);
    expect(openai?.tokensByAgent.find((t) => t.agentId === 'main')).toEqual({
      agentId: 'main',
      prompt: 100,
      completion: 40,
      total: 120,
    });
    expect(openai?.warn).toBe(true);
    const xai = rows.find((r) => r.label.startsWith('SuperGrok'));
    expect(xai?.windows).toEqual([]);
    expect(xai?.exhausted).toBe(true);
    expect(xai?.warn).toBe(true);
    expect(formatReset(null)).toBe('Reset time not reported');
    expect(formatPercent(82)).toBe('82%');
  });

  it('strips the account email and the warning for a viewer', () => {
    const rows = subscriptionAccounts(TENANT, { includeEmail: false });
    expect(rows.every((r) => r.email === null)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('ada@example.test');
    expect(maySeeQuotaWarning(['pulse-viewer'], 'spoke')).toBe(false);
    expect(maySeeQuotaWarning(['spoke-admin'], 'spoke')).toBe(true);
    expect(maySeeQuotaWarning(['pulse-admin'], 'spoke')).toBe(true);
    expect(maySeeQuotaWarning(['hub-admin'], 'hub')).toBe(true);
    expect(maySeeQuotaWarning(['hub-admin'], 'spoke')).toBe(false);
    expect(quotaWarnings(rows, ['pulse-viewer'], 'spoke')).toEqual([]);
    expect(quotaWarnings(rows, ['spoke-admin'], 'spoke').length).toBe(2);
  });
});

describe('subscription waterfall', () => {
  it('orders the chain xai then openai, keeps the worst state and the higher percent for one account', () => {
    const tenant: ModelAuthTenant = {
      slug: 'acme',
      reportedAt: '2026-10-13T12:00:00Z',
      stale: true,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai',
              status: 'ok',
              accountEmail: 'ada@example.test',
              usage: { plan: 'plus', windows: [{ label: 'Week', usedPercent: 10 }], fallbacks: 2 },
            },
            {
              provider: 'xai',
              status: 'ok',
              accountEmail: 'casey@example.test',
              usage: {
                plan: 'SuperGrok',
                windows: [{ label: '5h', usedPercent: 96, resetAt: 1 }],
                fallbacks: 7,
              },
            },
          ],
        },
        {
          agentId: 'research',
          providers: [
            {
              provider: 'xai',
              status: 'expiring',
              accountEmail: 'casey@example.test',
              usage: {
                plan: 'SuperGrok',
                windows: [{ label: '5h', usedPercent: 40 }],
                fallbacks: 1,
              },
            },
          ],
        },
      ],
    };
    const rows = waterfallProviders(tenant);
    expect(rows.map((r) => r.provider)).toEqual(['xai', 'openai']);
    expect(rows[0]).toMatchObject({
      label: 'SuperGrok (xAI)',
      plan: 'SuperGrok',
      state: 'expiring',
      fallbacks: 7,
    });
    expect(rows[0].windows.find((w) => w.label === '5h')?.usedPercent).toBe(96);
    expect(rows[1]).toMatchObject({ label: 'ChatGPT (OpenAI)', plan: 'plus', state: 'ok' });
    expect(waterfallProviders(null)).toEqual([]);
    expect(waterfallProviders({ ...TENANT, agents: [] })).toEqual([]);
  });

  it('marks a billing cooldown and carries no dollar price', () => {
    const cooling = Date.now() + 3_600_000;
    const tenant: ModelAuthTenant = {
      slug: 'acme',
      reportedAt: null,
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'xai',
              status: 'ok',
              health: { cooldownUntil: cooling, disabledReason: 'billing' },
              usage: { plan: 'SuperGrok', windows: [{ label: '5h', usedPercent: 100 }] },
            },
          ],
        },
      ],
    };
    const [row] = waterfallProviders(tenant);
    expect(row.state).toBe('cooldown');
    expect(row.cooldownUntil).toBe(new Date(cooling).toISOString());
    expect(JSON.stringify(row)).not.toMatch(/usd/i);
  });

  it('says a fallback is the next hop in the chain, not a jump to the LiteLLM default', () => {
    const html = renderToStaticMarkup(
      <SubscriptionSection
        accounts={subscriptionAccounts(TENANT, { includeEmail: false })}
        warnings={[]}
        stale={false}
        notice={null}
      />,
    );
    expect(html).toContain('next hop in the chat chain');
    expect(html).not.toContain('left the subscription for the LiteLLM default');
  });
});

describe('metered spend', () => {
  it('reads persona buckets as agents and keeps dollars off the subscription section', () => {
    const spend = meteredFromTenantSpend({
      since: '2026-10-12T21:00:00.000Z',
      windowSpendUsd: 1.25,
      byPersona: { main: { spendUsd: 1, requests: 3 }, research: { spendUsd: 0.25, requests: 1 } },
      byModel: { default: { spendUsd: 1.25, requests: 4 } },
    });
    expect(spend.byAgent.map((r) => r.name)).toEqual(['main', 'research']);
    expect(spend.windowSpendUsd).toBe(1.25);
    const html = renderToStaticMarkup(
      <>
        <MeteredSpendSection spend={spend} notice={null} />
        <SubscriptionSection
          accounts={subscriptionAccounts(TENANT, { includeEmail: false })}
          warnings={quotaWarnings(
            subscriptionAccounts(TENANT, { includeEmail: false }),
            ['spoke-admin'],
            'spoke',
          )}
          stale
          notice={null}
        />
      </>,
    );
    expect(html).toContain('LiteLLM spend');
    expect(html).toContain('<summary class="touch-target">Table view</summary>');
    expect(html).toContain('$1.25');
    expect(html).toContain('82%');
    expect(html).toContain('Reset time not reported');
    expect(html).toContain('Quota-exhausted fallbacks');
    expect(html).toContain('stale');
    expect(html).toContain('is at 5h 82%');
    expect(html).not.toContain('ada@example.test');
    const subs = html.slice(html.indexOf('Subscriptions'));
    expect(subs).not.toContain('$');
  });
});
