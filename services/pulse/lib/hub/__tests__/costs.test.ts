import { describe, expect, it } from 'vitest';
import type { ModelAuthTenant } from '../../model-auth';
import {
  buildCostStory,
  burnOf,
  CHAIN_FALLBACK_NOTE,
  FALLBACK_NOTE,
  formatPct,
  isFallbackModel,
  PROXY_ALWAYS_NOTE,
  PROXY_SPEND_NOTE,
  projectCap,
  projectedText,
  utcDayList,
} from '../costs';
import { type FleetSpend, type FleetSpendDay, type HubKeyRow, parseSpendDays } from '../spend';

const UNTIL = '2026-10-06T12:00:00.000Z';
const SINCE = '2026-10-04T12:00:00.000Z';

function day(
  partial: Partial<FleetSpendDay> & Pick<FleetSpendDay, 'tenant' | 'day' | 'spendUsd'>,
): FleetSpendDay {
  return {
    keyAlias: 'tenant-example',
    model: 'gemini',
    persona: 'unattributed',
    requests: 1,
    ...partial,
  };
}

describe('daily burn and projected cap', () => {
  const days = utcDayList(SINCE, UNTIL);

  it('lists inclusive UTC days and leaves the open day out of the mean', () => {
    expect(days).toEqual(['2026-10-04', '2026-10-05', '2026-10-06']);
    const totals = new Map([
      ['2026-10-04', 10],
      ['2026-10-05', 20],
      ['2026-10-06', 100],
    ]);
    const burn = burnOf(totals, days);
    expect(burn).toMatchObject({
      usdPerDay: 15,
      sampleDays: 2,
      partialDayExcluded: true,
      onlyPartial: false,
      missing: false,
    });
    expect(burnOf(null, days).missing).toBe(true);
    expect(burnOf(new Map(), [days[2]])).toMatchObject({ usdPerDay: 0, onlyPartial: true });
  });

  it('projects the cap date from period spend, and stops at the reset', () => {
    const burn = burnOf(
      new Map([
        ['2026-10-04', 10],
        ['2026-10-05', 20],
      ]),
      days,
    );
    const hit = projectCap(100, 40, burn, UNTIL, '2026-10-20T00:00:00.000Z');
    expect(hit).toEqual({
      kind: 'date',
      iso: new Date(Date.parse(UNTIL) + (60 / 15) * 86_400_000).toISOString(),
    });
    expect(projectedText(hit)).toBe('Oct 10, 2026');
    expect(projectCap(100, 40, burn, UNTIL, '2026-10-08T00:00:00.000Z').kind).toBe('after-reset');
    expect(projectCap(100, 100, burn, UNTIL, null)).toEqual({ kind: 'over' });
    expect(projectCap(100, 40, burnOf(new Map(), days), UNTIL, null)).toEqual({ kind: 'no-burn' });
    expect(projectCap(null, 40, burn, UNTIL, null)).toEqual({ kind: 'no-cap' });
    expect(projectCap(100, null, burn, UNTIL, null).kind).toBe('unknown');
  });

  it('treats only the litellm default alias as the fallback model', () => {
    expect(isFallbackModel('default')).toBe(true);
    expect(isFallbackModel('LiteLLM/default')).toBe(true);
    expect(isFallbackModel('grok-4.5')).toBe(false);
    expect(isFallbackModel('gemini-3-flash')).toBe(false);
    expect(formatPct(0.75 * 100)).toBe('75%');
    expect(formatPct(8.54)).toBe('8.5%');
  });
});

describe('parseSpendDays', () => {
  it('accepts the row shape and rejects the summary object', () => {
    expect(
      parseSpendDays([
        {
          tenant: 'brightwire',
          day: '2026-10-05',
          key_alias: 'tenant-example',
          model: 'default',
          persona: 'santiago',
          spend_usd: 1.5,
          requests: 2,
        },
      ]),
    ).toEqual([
      {
        tenant: 'brightwire',
        day: '2026-10-05',
        keyAlias: 'tenant-example',
        model: 'default',
        persona: 'santiago',
        spendUsd: 1.5,
        requests: 2,
        tokens: 0,
      },
    ]);
    expect(parseSpendDays({ tenants: [] })).toBeNull();
    expect(parseSpendDays([{ tenant: 'brightwire', day: 'yesterday', spend_usd: 1 }])).toBeNull();
  });
});

describe('cost story', () => {
  const spend: FleetSpend = {
    since: SINCE,
    until: UNTIL,
    window: '7d',
    truncated: false,
    tenants: [
      {
        slug: 'brightwire',
        spendUsd: 130,
        requests: 9,
        budget: {
          monthlyUsd: 100,
          alertPercent: 80,
          softAlert: false,
          hardStop: false,
          budgetDuration: '30d',
          team: {
            maxBudget: 100,
            spend: 40,
            budgetDuration: '30d',
            budgetResetAt: '2026-10-20T00:00:00.000Z',
          },
          keys: [],
        },
      },
      {
        slug: 'tenant-a-energy',
        spendUsd: 5,
        requests: 1,
        budget: {
          monthlyUsd: 100,
          alertPercent: 80,
          softAlert: true,
          hardStop: true,
          team: { maxBudget: 100, spend: 101, budgetDuration: '30d', budgetResetAt: null },
          keys: [],
        },
      },
      {
        slug: 'hub',
        spendUsd: 40,
        requests: 4,
        byKey: { 'hub-agents': { spendUsd: 40, requests: 4 } },
        byModel: {},
        byPersona: {},
        budget: {
          monthlyUsd: 3000,
          alertPercent: 80,
          team: {
            maxBudget: 3000,
            spend: 80,
            budgetDuration: '30d',
            budgetResetAt: '2026-11-01T00:00:00.000Z',
          },
          keys: [],
        },
      },
      { slug: 'unattributed', spendUsd: 1, requests: 1 },
    ],
    groups: [
      {
        tenant: 'hub',
        keyAlias: 'hub-agents',
        model: 'default',
        persona: 'carlos',
        spendUsd: 30,
        requests: 3,
      },
      {
        tenant: 'hub',
        keyAlias: 'hub-agents',
        model: 'grok-4.5',
        persona: 'carlos',
        spendUsd: 10,
        requests: 1,
      },
      {
        tenant: 'hub',
        keyAlias: 'reviewer',
        model: 'gemini-2.5-pro',
        persona: 'reviewer',
        spendUsd: 9,
        requests: 1,
      },
    ],
  };
  const days: FleetSpendDay[] = [
    day({ tenant: 'brightwire', day: '2026-10-04', spendUsd: 10 }),
    day({ tenant: 'brightwire', day: '2026-10-05', spendUsd: 20 }),
    day({ tenant: 'brightwire', day: '2026-10-06', spendUsd: 100 }),
    day({
      tenant: 'hub',
      day: '2026-10-04',
      keyAlias: 'hub-agents',
      model: 'default',
      persona: 'carlos',
      spendUsd: 30,
    }),
    day({
      tenant: 'hub',
      day: '2026-10-05',
      keyAlias: 'hub-agents',
      model: 'grok-4.5',
      persona: 'carlos',
      spendUsd: 0,
    }),
  ];
  const keys: HubKeyRow[] = [
    {
      alias: 'hub-agents',
      count: 1,
      maxBudget: 3000,
      spend: 50,
      budgetDuration: '30d',
      budgetResetAt: '2026-11-01T00:00:00.000Z',
      blocked: false,
    },
  ];

  const story = buildCostStory({ spend, days, hubKeys: keys, hubSlug: 'hub' });

  it("keeps spokes, drops the hub and unattributed, and projects brightwire's cap", () => {
    expect(story.spokes.map((s) => s.slug)).toEqual(['tenant-a-energy', 'brightwire']);
    expect(story.windowSpendUsd).toBe(176);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const brightwire = story.spokes.find((s) => s.slug === 'brightwire')!;
    expect(brightwire.burn.usdPerDay).toBe(15);
    expect(brightwire.projected).toEqual({
      kind: 'date',
      iso: new Date(Date.parse(UNTIL) + 4 * 86_400_000).toISOString(),
    });
    expect(brightwire.daily.map((d) => d.spendUsd)).toEqual([10, 20, 100]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(story.spokes.find((s) => s.slug === 'tenant-a-energy')!.projected.kind).toBe('over');
    expect(story.fleetBurn.usdPerDay).toBe(30);
  });

  it('meters hub-agents against the key cap and counts only the default alias as fallback', () => {
    expect(story.hub.basis).toBe('key');
    expect(story.hub.meterSpendUsd).toBe(50);
    expect(story.hub.meterCapUsd).toBe(3000);
    expect(story.hub.pctOfCap).toBeCloseTo((50 / 3000) * 100, 5);
    expect(story.hub.breakdown).toBe('key');
    expect(story.hub.byPersona).toEqual([{ name: 'carlos', spendUsd: 40, requests: 4 }]);
    expect(story.hub.byModel.map((m) => m.name)).toEqual(['default', 'grok-4.5']);
    expect(story.hub.fallback).toMatchObject({
      fallbackUsd: 30,
      otherUsd: 10,
      totalUsd: 40,
      share: 0.75,
    });
    expect(story.hub.burn.usdPerDay).toBe(15);
    expect(story.hub.basisNote).toMatch(/own 30d cap/);
  });

  it('falls back to the hub team when the key has no cap, and says so', () => {
    const bare = buildCostStory({
      spend,
      days,
      hubSlug: 'hub',
      hubKeys: [{ ...keys[0], maxBudget: null }],
    });
    expect(bare.hub.basis).toBe('team');
    expect(bare.hub.meterSpendUsd).toBe(80);
    expect(bare.hub.meterCapUsd).toBe(3000);
    expect(bare.hub.basisNote).toMatch(/no key cap/);
    expect(bare.hub.burn.usdPerDay).toBe(15);
  });

  it('prefers a named tenant persona over unattributed key groups', () => {
    const named = buildCostStory({
      spend: {
        ...spend,
        tenants: spend.tenants.map((t) =>
          t.slug === 'hub' ? { ...t, byPersona: { main: { spendUsd: 40, requests: 4 } } } : t,
        ),
      },
      days,
      hubKeys: keys,
      hubSlug: 'hub',
    });
    expect(named.hub.byPersona).toEqual([{ name: 'main', spendUsd: 40, requests: 4 }]);
    expect(named.hub.byModel.map((m) => m.name)).toEqual(['default', 'grok-4.5']);
  });

  it('uses the whole hub tenant when per-key groups are missing', () => {
    const noGroups = buildCostStory({
      spend: {
        ...spend,
        groups: [],
        tenants: spend.tenants.map((t) =>
          t.slug === 'hub'
            ? {
                ...t,
                byModel: { default: { spendUsd: 3, requests: 1 } },
                byPersona: { unattributed: { spendUsd: 3, requests: 1 } },
              }
            : t,
        ),
      },
      days: null,
      hubKeys: keys,
      hubSlug: 'hub',
    });
    expect(noGroups.hub.breakdown).toBe('tenant');
    expect(noGroups.hub.fallback.share).toBe(1);
    expect(noGroups.hub.projected.kind).toBe('unknown');
  });
});

describe('subscription waterfall beside the LiteLLM dollars', () => {
  const cooling = Date.now() + 3_600_000;
  const auth = (slug: string): ModelAuthTenant => ({
    slug,
    reportedAt: '2026-10-05T12:00:00Z',
    stale: false,
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'xai',
            status: 'ok',
            health: { cooldownUntil: cooling },
            usage: {
              plan: 'SuperGrok',
              windows: [
                { label: '5h', usedPercent: 96, resetAt: Date.parse('2026-10-06T17:00:00Z') },
              ],
              fallbacks: 3,
            },
          },
          {
            provider: 'openai',
            status: 'ok',
            usage: {
              plan: 'plus',
              windows: [
                { label: 'Week', usedPercent: 12, resetAt: Date.parse('2026-10-12T00:00:00Z') },
              ],
            },
          },
        ],
      },
    ],
  });
  const spend: FleetSpend = {
    since: SINCE,
    until: UNTIL,
    window: '7d',
    truncated: false,
    tenants: [
      { slug: 'brightwire', spendUsd: 130, requests: 9 },
      { slug: 'hub', spendUsd: 40, requests: 4 },
    ],
  };

  it('states the chat chain and that the dollars are the LiteLLM key only', () => {
    expect(PROXY_SPEND_NOTE).toContain('LiteLLM key');
    expect(PROXY_SPEND_NOTE).toContain('xAI subscription');
    expect(PROXY_SPEND_NOTE).toContain('OpenAI subscription');
    expect(PROXY_SPEND_NOTE).toContain('litellm/default');
    expect(PROXY_ALWAYS_NOTE).toContain('Tool loops, subagents, compaction, and embeddings');
    expect(PROXY_ALWAYS_NOTE).toContain('proxy');
    expect(CHAIN_FALLBACK_NOTE).toContain('next hop in the chat chain');
    for (const note of [PROXY_SPEND_NOTE, PROXY_ALWAYS_NOTE, CHAIN_FALLBACK_NOTE, FALLBACK_NOTE]) {
      expect(note).not.toMatch(/proxy serves/i);
      expect(note).not.toMatch(/left the subscription for the LiteLLM default/i);
      expect(note).not.toMatch(/after an xAI or OpenAI subscription ran out/i);
    }
  });

  it("puts each provider with plan, state, percent and reset beside that tenant's proxy spend, inventing no price", () => {
    const story = buildCostStory({
      spend,
      days: null,
      hubKeys: [],
      hubSlug: 'hub',
      modelAuth: { brightwire: auth('brightwire') },
      hubModelAuth: auth('hub'),
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const brightwire = story.spokes.find((s) => s.slug === 'brightwire')!;
    expect(brightwire.windowSpendUsd).toBe(130);
    expect(brightwire.subscriptions.map((p) => p.provider)).toEqual(['xai', 'openai']);
    expect(brightwire.subscriptions[0]).toMatchObject({
      label: 'SuperGrok (xAI)',
      plan: 'SuperGrok',
      state: 'cooldown',
    });
    expect(brightwire.subscriptions[0].windows[0]).toMatchObject({ label: '5h', usedPercent: 96 });
    expect(brightwire.subscriptions[0].windows[0].resetAt).toBe(Date.parse('2026-10-06T17:00:00Z'));
    expect(brightwire.subscriptions[0].cooldownUntil).toBe(new Date(cooling).toISOString());
    expect(brightwire.subscriptions[1]).toMatchObject({
      label: 'ChatGPT (OpenAI)',
      plan: 'plus',
      state: 'ok',
    });
    expect(JSON.stringify(brightwire.subscriptions)).not.toMatch(/usd/i);
    expect(story.hub.subscriptions.map((p) => p.provider)).toEqual(['xai', 'openai']);
    expect(story.hub.subscriptions[0].state).toBe('cooldown');
    expect(JSON.stringify(story.hub.subscriptions)).not.toMatch(/usd/i);
  });

  it('shows no waterfall for a tenant that never reported a sign-in', () => {
    const story = buildCostStory({ spend, days: null, hubKeys: [], hubSlug: 'hub' });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(story.spokes.find((s) => s.slug === 'brightwire')!.subscriptions).toEqual([]);
    expect(story.hub.subscriptions).toEqual([]);
  });
});
