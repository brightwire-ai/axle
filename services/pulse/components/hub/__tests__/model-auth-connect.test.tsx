/**
 * a subscription a gateway can serve and nobody has signed in to is a `Not connected` row with one
 * Connect action for hub admins and none for viewers; the preflight says what network access is missing before the
 * owner is asked to authorize; seats that keep their own model policy are named; and a spoke whose subscriptions
 * the hub manages gets a read-only tile.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { ModelSubscriptionsTile } from '@/components/model-subscriptions-tile';
import { loadUnifiedModels } from '@/lib/hub/model-auth';
import {
  type ConnectPreflightView,
  connectPreflightView,
  type ModelAuthTenant,
  modelAuthRows,
  seatSummary,
  spokeTile,
} from '@/lib/model-auth';
import { ConnectNetwork, ModelAuthView, modelAuthGate, SeatPolicyNote } from '../model-auth-view';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const BLOCKED = {
  checkedAt: '2026-12-10T11:59:00Z',
  hosts: [
    { host: 'auth.openai.com', ok: false, reason: 'denied' },
    { host: 'chatgpt.com', ok: false, reason: 'denied' },
  ],
};
/** A spoke that supports OpenAI, never connected a subscription, and whose proxy refuses the provider hosts. */
const NEVER: ModelAuthTenant = {
  slug: 'spoke-alpha',
  reportedAt: '2026-12-10T11:59:00Z',
  stale: false,
  agents: [
    { agentId: 'main', chain: ['litellm/default'], providers: [] },
    { agentId: 'engineering', chain: ['litellm/coding'], providers: [] },
  ],
  capabilities: [{ family: 'openai', egress: BLOCKED }],
  seats: [
    { agentId: 'main', policy: 'subscription', model: 'litellm/default' },
    { agentId: 'engineering', policy: 'coding', model: 'litellm/coding' },
  ],
  management: 'spoke',
};
const CONNECTED: ModelAuthTenant = {
  ...NEVER,
  agents: [
    {
      agentId: 'main',
      chain: ['openai/gpt-5.6-sol', 'litellm/default'],
      providers: [
        {
          provider: 'openai-codex',
          status: 'ok',
          expiresAt: NOW + 86_400_000,
          accountEmail: 'owner@example.com',
          defaultModel: 'openai/gpt-5.6-sol',
        },
      ],
    },
  ],
};

const view = (tenants: ModelAuthTenant[], admin: boolean, humanState: 'active' | 'reauth') =>
  renderToStaticMarkup(
    createElement(ModelAuthView, {
      rows: { ok: true, data: modelAuthRows(tenants, { includeEmail: admin, now: NOW }) },
      gate: modelAuthGate({ admin, humanState }),
      showTenant: false,
      showEmail: admin,
      gatewayScope: 'spoke',
    }),
  );

describe('Not connected rows', () => {
  it('a served family with no sign-in is one row; a connected or unserved family adds none', () => {
    const rows = modelAuthRows([NEVER], { includeEmail: true, now: NOW });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: 'spoke-alpha/openai',
      provider: 'openai',
      kind: 'openai',
      agents: ['main'],
      notConnected: true,
      accountEmail: null,
    });
    const connected = modelAuthRows([CONNECTED], { includeEmail: true, now: NOW });
    expect(connected.map((r) => [r.provider, r.notConnected ?? false])).toEqual([
      ['openai-codex', false],
    ]);
    // A gateway that does not report what it serves (an older sidecar) claims nothing.
    expect(
      modelAuthRows([{ ...NEVER, capabilities: null }], { includeEmail: true, now: NOW }),
    ).toEqual([]);
    // The assistant target never gets a gateway Connect row.
    expect(
      modelAuthRows([{ ...NEVER, slug: 'hub-assistant' }], { includeEmail: true, now: NOW }),
    ).toEqual([]);
  });

  it('a hub admin sees Not connected with a Connect OpenAI action and no Sign out or default-model control', () => {
    const html = view([NEVER], true, 'active');
    expect(html).toContain('Not connected');
    expect(html).toContain('data-connect="spoke-alpha/openai"');
    expect(html).toContain('Connect OpenAI');
    expect(html).not.toContain('Sign out');
    expect(html).toContain('Connect OpenAI on spoke-alpha before choosing its default model.');
    expect(html).not.toContain('data-default-model="spoke-alpha/openai"');
  });

  it('a viewer sees the row read-only; an admin without a usable hub sign-in sees the action disabled', () => {
    const viewer = view([NEVER], false, 'active');
    expect(viewer).toContain('Not connected');
    expect(viewer).not.toContain('<button');
    expect(viewer).not.toContain('Connect OpenAI');
    const stale = view([NEVER], true, 'reauth');
    expect(stale).toMatch(/<button type="button" disabled[^>]*>Connect OpenAI<\/button>/);
    expect(stale).toContain('Sign in again');
    expect(stale).not.toContain('data-connect=');
  });
});

const preflight = (over: Record<string, unknown> = {}, egress: Record<string, unknown> = {}) =>
  connectPreflightView({
    slug: 'spoke-alpha',
    family: 'openai',
    target: 'spoke',
    supported: true,
    connection: 'not-connected',
    agentId: 'main',
    reportedAt: '2026-12-10T11:59:00Z',
    stale: false,
    egress: {
      state: 'blocked',
      required: ['auth.openai.com', 'chatgpt.com'],
      live: BLOCKED,
      refused: ['auth.openai.com', 'chatgpt.com'],
      failing: [],
      fleet: {
        path: 'spokes/spoke-alpha/egress-allowlist.yaml',
        missing: ['.openai.com', '.chatgpt.com'],
        exists: true,
      },
      changeAvailable: true,
      ...egress,
    },
    seats: { source: 'reported', inherits: ['main'], separate: [] },
    management: 'spoke',
    ready: false,
    ...over,
  }) as ConnectPreflightView;

const network = (v: ConnectPreflightView) =>
  renderToStaticMarkup(createElement(ConnectNetwork, { view: v, name: 'OpenAI' }));

describe('Connect preflight', () => {
  it('names the refused hosts and the scoped fleet change before the owner is asked to authorize', () => {
    const v = preflight();
    expect(v.ready).toBe(false);
    const html = network(v);
    expect(html).toContain('data-egress-state="blocked"');
    expect(html).toContain('this spoke cannot reach auth.openai.com, chatgpt.com');
    expect(html).toContain('add .openai.com, .chatgpt.com to');
    expect(html).toContain('spokes/spoke-alpha/egress-allowlist.yaml');
    expect(html).toContain('changes only that file');
  });

  it('says when the change is merged and not rolled out, and when access is confirmed', () => {
    const pending = preflight(
      {},
      {
        state: 'rollout-pending',
        fleet: { path: 'spokes/spoke-alpha/egress-allowlist.yaml', missing: [], exists: true },
        changeAvailable: false,
      },
    );
    expect(pending.ready).toBe(false);
    expect(network(pending)).toContain('has not rolled out to the spoke yet');
    const ok = preflight({ ready: true }, { state: 'ok', refused: [], changeAvailable: false });
    expect(ok.ready).toBe(true);
    expect(network(ok)).toContain('this gateway reaches the OpenAI sign-in hosts');
    expect(
      network(preflight({ ready: true }, { state: 'unknown', live: null, refused: [] })),
    ).toContain('has not been checked');
  });

  it('fails closed: a blocked state is never ready, and a malformed answer is no preflight', () => {
    expect(preflight({ ready: true }).ready).toBe(false);
    expect(preflight({ ready: 'yes' }, { state: 'ok' }).ready).toBe(false);
    // A stale report proves nothing about the network now.
    expect(preflight({ ready: true, stale: true }, { state: 'ok', refused: [] }).ready).toBe(false);
    expect(preflight({}, { state: 'made-up' }).egress.state).toBe('unknown');
    expect(preflight({}, { required: ['auth.openai.com', '<script>', 7] }).egress.required).toEqual(
      ['auth.openai.com'],
    );
    expect(connectPreflightView(null)).toBeNull();
    expect(
      connectPreflightView({ slug: 'spoke-alpha', family: 'anthropic', egress: {} }),
    ).toBeNull();
    expect(connectPreflightView({ slug: 'spoke-alpha', family: 'openai' })).toBeNull();
  });
});

describe('seat policy', () => {
  it('names the seats that take the default and those with a separate policy', () => {
    const seats = seatSummary(NEVER);
    expect(seats).toEqual({
      inherits: ['main'],
      separate: [
        {
          agentId: 'engineering',
          policy: 'coding',
          note: 'coding seat; stays on the coding alias',
          model: 'litellm/coding',
        },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(SeatPolicyNote, { seats, target: 'spoke-alpha' }),
    );
    expect(html).toContain('data-seat-policy="spoke-alpha"');
    expect(html).toContain('Agents that use the subscription default model: main.');
    expect(html).toContain('engineering (coding seat; stays on the coding alias; litellm/coding)');
    expect(seatSummary({ ...NEVER, seats: null })).toBeNull();
    expect(renderToStaticMarkup(createElement(SeatPolicyNote, { seats: null, target: 'x' }))).toBe(
      '',
    );
  });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('loadUnifiedModels for a viewer', () => {
  it('reads the redacted overview with the service token and marks the page read-only', async () => {
    const calls: { path: string; bearer: string }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push({
        path,
        bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
          /^Bearer /,
          '',
        ),
      });
      return path === '/api/fleet/model-auth/overview'
        ? json({ tenants: [NEVER, { ...CONNECTED, slug: 'spoke-beta' }] })
        : json({ error: 'not found' }, 404);
    }) as typeof fetch;
    const data = await loadUnifiedModels({
      baseUrl: 'http://control-api.test:8080',
      token: 'service-token',
      humanToken: 'human-token-of-a-viewer',
      includeEmail: false,
      now: NOW,
      fetchImpl,
    });
    expect(calls).toEqual([{ path: '/api/fleet/model-auth/overview', bearer: 'service-token' }]);
    expect(data.error).toBeNull();
    expect(data.readOnly).toBe(true);
    expect(data.spokeGroups?.map((g) => g.slug)).toEqual(['spoke-alpha', 'spoke-beta']);
    expect(data.spokeGroups?.[0]).toMatchObject({
      reportsCapabilities: true,
      seats: { inherits: ['main'] },
    });
    expect(data.spokeGroups?.[0]?.rows.map((r) => [r.key, r.availability?.kind])).toEqual([
      ['spoke-alpha/xai', 'plugin-not-loaded'],
      ['spoke-alpha/openai', 'egress-blocked'],
      ['spoke-alpha/anthropic', 'unavailable-on-target'],
      ['spoke-alpha/google', 'unavailable-on-target'],
    ]);
    // The loader never keeps an account, whatever the upstream sent.
    expect(JSON.stringify(data)).not.toContain('owner@example.com');
  });

  it('falls back to the admins-only notice when the overview is not served', async () => {
    const fetchImpl = (async () => json({ error: 'not found' }, 404)) as typeof fetch;
    const data = await loadUnifiedModels({
      baseUrl: 'http://control-api.test:8080',
      token: 'service-token',
      includeEmail: false,
      fetchImpl,
    });
    expect(data.error).toMatchObject({ ok: false, status: 403 });
    expect(data.readOnly).toBeUndefined();
  });
});

describe('Spoke Pulse tile once hub admins manage subscriptions', () => {
  const tile = (t: ModelAuthTenant, admin: boolean) =>
    renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, {
        tile: spokeTile(t, NOW, { admin }),
        isAdmin: admin,
        pickers: true,
      }),
    );

  it('is read-only for the spoke admin and still shows health and the effective default model', () => {
    const managed = spokeTile({ ...CONNECTED, management: 'hub' }, NOW, { admin: true });
    expect(managed).toMatchObject({ canManage: false, managedByHub: true });
    expect(managed?.lines[0]).toMatchObject({
      connected: true,
      picker: null,
      defaultModel: 'openai/gpt-5.6-sol',
    });
    const html = tile({ ...CONNECTED, management: 'hub' }, true);
    expect(html).toContain('data-managed-by-hub');
    expect(html).toContain('Signed in');
    expect(html).toContain('Default model: openai/gpt-5.6-sol');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<select');
    // A never-connected spoke still says so, without a Sign in button.
    const never = tile({ ...NEVER, management: 'hub' }, true);
    expect(never).toContain('not connected');
    expect(never).not.toContain('<button');
  });

  it('keeps the actions while the spoke manages its own subscriptions', () => {
    expect(spokeTile(CONNECTED, NOW, { admin: true })).toMatchObject({ canManage: true });
    expect(spokeTile(CONNECTED, NOW, { admin: true })?.managedByHub).toBeUndefined();
    const html = tile(CONNECTED, true);
    expect(html).toContain('Sign out');
    expect(html).not.toContain('data-managed-by-hub');
    // A not-connected row from the capability report never becomes a "connected" tile line.
    expect(spokeTile(NEVER, NOW, { admin: true })?.lines.map((l) => [l.kind, l.connected])).toEqual(
      [
        ['openai', false],
        ['xai', false],
      ],
    );
    expect(spokeTile(NEVER, NOW, { admin: false })).toBeNull();
  });
});
