// @vitest-environment jsdom
/**
 * Hub Pulse code review (2026-10-07), view side: an unknown budget is "Unknown" with its reason, a capped key is
 * not a team hard stop, a truncated queue says so, a transient sign-in failure says "try again", the Admin audit
 * hides machine events with a Show all toggle, and the decision control manages focus and announcements (L6).
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubAdminModel } from '@/lib/hub/admin';
import type { QueueModel } from '@/lib/hub/queue';
import type { FleetSpend, SpendModel } from '@/lib/hub/spend';
import { HubAdminView, MACHINE_EVENTS_NOTE } from '../admin-view';
import { DecisionControl } from '../decision-control';
import {
  decisionGate,
  NEEDS_HUMAN_TRUNCATED,
  QueueView,
  RETRY_DECISION_HINT,
  RUNNERS_TRUNCATED,
} from '../queue-view';
import { SpendView, STATE_LABEL } from '../spend-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Spend view: honest budget state', () => {
  const tenants: FleetSpend['tenants'] = [
    {
      slug: 'acme',
      spendUsd: 1,
      budget: {
        monthlyUsd: 100,
        alertPercent: 80,
        softAlertUsd: 80,
        softAlert: null,
        hardStop: null,
        keyCapped: [],
        budgetUnknown: 'LiteLLM team axle-tenant-acme unreadable: llm-proxy unavailable',
        team: null,
        keys: [],
      },
    },
    {
      slug: 'beta',
      spendUsd: 2,
      budget: {
        monthlyUsd: 100,
        alertPercent: 80,
        softAlertUsd: 80,
        softAlert: false,
        hardStop: false,
        keyCapped: ['tenant-beta-chat'],
        budgetUnknown: null,
        team: { maxBudget: 100, spend: 10 },
        keys: [],
      },
    },
  ];
  const model: SpendModel = {
    window: '24h',
    spend: {
      ok: true,
      data: { tenants, unavailable: { team: { acme: 'llm-proxy unavailable' } } },
    },
    hubKeys: { ok: true, data: [] },
  };
  const html = renderToStaticMarkup(<SpendView model={model} />);
  const budgetTable = () => html.slice(html.indexOf('Spend vs budget'));
  const row = (slug: string) => {
    const table = budgetTable();
    const i = table.indexOf(`>${slug}<`);
    return table.slice(i, table.indexOf('</tr>', i));
  };
  it('shows Unknown with the reason, never Within budget, for a failed budget read', () => {
    const acme = row('acme');
    expect(acme).toContain(`>${STATE_LABEL.unknown}<`);
    expect(acme).toContain('LiteLLM team axle-tenant-acme unreadable');
    expect(acme).not.toContain(STATE_LABEL.within);
    expect(html).toContain('Partly available: team acme: llm-proxy unavailable.');
    expect(html).not.toContain('[object Object]');
  });
  it('labels a capped key apart from a team hard stop', () => {
    const beta = row('beta');
    expect(beta).toContain('Key capped: LiteLLM refuses that key');
    expect(STATE_LABEL['key-capped']).toMatch(/^Key capped/);
    expect(beta).toContain('Capped: tenant-beta-chat');
    expect(beta).not.toContain('Hard stop');
  });
});

describe('Queue view: truncation and transient sign-in failures', () => {
  const base: QueueModel = {
    now: Date.parse('2026-10-07T12:00:00Z'),
    needsHuman: { ok: true, data: [] },
    tickets: {
      ok: true,
      data: {
        rows: [],
        metrics: { open: 0, oldestOpenHours: null, opened7d: 0, closed7d: 0, sample: 0 },
      },
    },
    reviews: { ok: true, data: [] },
    runners: { ok: true, data: [] },
    breakglass: { ok: true, data: [] },
  };
  it('says when a list came back at its limit', () => {
    const full = renderToStaticMarkup(
      <QueueView
        model={{ ...base, truncated: { needsHuman: true, runners: true } }}
        view="waiting"
      />,
    );
    expect(full).toContain(NEEDS_HUMAN_TRUNCATED);
    expect(full).toContain(RUNNERS_TRUNCATED);
    const partial = renderToStaticMarkup(
      <QueueView
        model={{ ...base, truncated: { needsHuman: false, runners: false } }}
        view="waiting"
      />,
    );
    expect(partial).not.toContain(NEEDS_HUMAN_TRUNCATED);
    expect(partial).not.toContain(RUNNERS_TRUNCATED);
  });
  it('disables decisions with try again (no sign-in link) while the sign-in refresh is failing transiently', () => {
    expect(decisionGate({ admin: true, humanState: 'retry' })).toEqual({
      enabled: false,
      reason: RETRY_DECISION_HINT,
    });
    expect(RETRY_DECISION_HINT).toMatch(/try again/);
  });
});

describe('Admin view: machine events', () => {
  const model = (o: Partial<HubAdminModel>): HubAdminModel => ({
    prefix: '',
    slug: 'hub',
    showAll: false,
    hiddenNoise: 0,
    now: 0,
    audit: { ok: true, data: [] },
    tenants: { ok: true, data: [] },
    breakglass: { ok: true, data: [] },
    releases: { ok: true, data: [] },
    adopts: { ok: true, data: [] },
    pods: [],
    argo: { ok: true, data: [] },
    ...o,
  });
  it('default view names what is hidden and links Show all; Show all links back', () => {
    const def = renderToStaticMarkup(
      <HubAdminView model={model({ hiddenNoise: 7 })} serviceUrls={{}} />,
    );
    expect(def).toContain(MACHINE_EVENTS_NOTE);
    expect(def).toContain('7 hidden.');
    expect(def).toContain('href="/admin?all=1"');
    const all = renderToStaticMarkup(
      <HubAdminView model={model({ showAll: true })} serviceUrls={{}} />,
    );
    expect(all).not.toContain(MACHINE_EVENTS_NOTE);
    expect(all).toContain('Hide machine events');
    const prefixed = renderToStaticMarkup(
      <HubAdminView model={model({ prefix: 'token.' })} serviceUrls={{}} />,
    );
    expect(prefixed).toContain('filtered by the Control API');
  });
});

describe('DecisionControl focus and announcements (L6)', () => {
  let host: HTMLDivElement;
  let root: Root;
  const PREVIEW = {
    requestId: 'req-1',
    action: 'approve',
    slug: 'acme',
    kind: 'pack-pin',
    summary: '',
    status: 'needs-human',
    effect: 'Approves.',
    auditEvent: 'request.approved',
    auditStream: 'acme',
    pr: null,
    sha: null,
    confirmationId: `cnf_${'a'.repeat(32)}`,
    expiresAt: Date.parse('2026-10-07T12:05:00Z'),
  };
  let resolveFetch: ((r: Response) => void) | null = null;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((r) => {
            resolveFetch = r;
          }),
      ),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  const button = (name: string) =>
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    [...host.querySelectorAll('button')].find((b) => b.textContent === name)!;
  const flush = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  };

  it('is aria-busy while busy, focuses the preview heading, returns focus on Cancel, announces the result', async () => {
    act(() => root.render(<DecisionControl requestId="req-1" gate={{ enabled: true }} />));
    const live = () => host.querySelector('[aria-live="polite"]');
    expect(live()).not.toBeNull();
    act(() => button('Reject').click());
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(live()?.textContent).toMatch(/Working on the rejection/);
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      resolveFetch!(
        new Response(JSON.stringify({ ...PREVIEW, action: 'reject' }), { status: 200 }),
      );
    });
    await flush();
    const heading = host.querySelector("p[tabindex='-1']");
    expect(heading?.textContent).toMatch(/^Reject pack-pin for acme\?/);
    expect(document.activeElement).toBe(heading);
    act(() => button('Cancel').click());
    expect(document.activeElement).toBe(button('Reject'));
    expect(host.querySelector('[aria-busy="true"]')).toBeNull();

    act(() => button('Approve').click());
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      resolveFetch!(new Response(JSON.stringify(PREVIEW), { status: 200 }));
    });
    await flush();
    act(() => button('Confirm approve').click());
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      resolveFetch!(
        new Response(
          JSON.stringify({
            requestId: 'req-1',
            action: 'approve',
            status: 'approved',
            decidedBy: null,
            auditEvent: 'request.approved',
            auditId: 'aud-1',
            pr: null,
          }),
          { status: 200 },
        ),
      );
    });
    await flush();
    expect(live()?.textContent).toBe('Approved: request is approved.');
  });
});
