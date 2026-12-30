/**
 * The hub subscription default-model Save control (Casey 2026-11-19): one selector per signed-in openai or xai row
 * in the Model sign-ins Actions cell, options from that spoke's reported subscription list, a Save button and no
 * restart button. Viewers get neither. The control fetches its own options in the browser (GET
 * /api/admin/model-auth/hub-default-model); the markup tests pass the picker directly.
 */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import {
  DefaultModelControl,
  HUB_DEFAULT_MODEL_URL,
  ModelAuthView,
  modelAuthColumns,
  modelAuthGate,
} from '@/components/hub/model-auth-view';
import {
  type ModelAuthTenant,
  modelAuthRows,
  type SubscriptionModelPicker,
} from '@/lib/model-auth';
import { isGatedPath } from '@/lib/modules';

const NOW = Date.parse('2026-11-19T12:00:00Z');
const TENANTS: ModelAuthTenant[] = [
  {
    slug: 'acme',
    reportedAt: '2026-11-19T11:55:00Z',
    stale: false,
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            status: 'ok',
            accountEmail: 'ops@acme.example',
            models: {
              ids: ['openai/gpt-5.6-sol', 'openai/gpt-6.1-sol', 'openai/gpt-5.5'],
              readAt: '2026-11-19T12:00:00.000Z',
            },
            gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
            defaultModel: 'openai/gpt-5.6-sol',
          },
          { provider: 'anthropic', status: 'static' },
        ],
      },
    ],
  },
];

const PICKER: SubscriptionModelPicker = {
  kind: 'openai',
  enabled: true,
  reason: null,
  current: 'openai/gpt-5.6-sol',
  options: [
    { id: 'openai/gpt-5.6-sol', current: true, submittable: true, reason: null },
    {
      id: 'openai/gpt-6.1-sol',
      current: false,
      submittable: false,
      reason: 'not available in this workspace yet',
    },
    { id: 'openai/gpt-5.5', current: false, submittable: true, reason: null },
  ],
};

const render = (
  admin: boolean,
  humanState: 'active' | 'reauth' = 'active',
  pickers?: Record<string, SubscriptionModelPicker | null>,
) =>
  renderToStaticMarkup(
    createElement(ModelAuthView, {
      rows: { ok: true, data: modelAuthRows(TENANTS, { includeEmail: admin, now: NOW }) },
      gate: modelAuthGate({ admin, humanState }),
      showTenant: true,
      showEmail: admin,
      ...(pickers ? { pickers } : {}),
    }),
  );

describe('DefaultModelControl (the hub Save)', () => {
  const mk = (picker?: SubscriptionModelPicker | null) =>
    renderToStaticMarkup(
      createElement(DefaultModelControl, {
        slug: 'acme',
        family: 'openai',
        ...(picker === undefined ? {} : { picker }),
      }),
    );

  it("shows one selector per signed-in family, options from that spoke's subscription list, the current default marked, an off-gateway id listed but not savable, and a Save button (no restart button)", () => {
    const html = mk(PICKER);
    expect(html).toContain('data-default-model="acme/openai"');
    expect(html).toContain('data-default-model-target="spoke"');
    expect(html).toContain('spokes/acme/values.yaml');
    expect(html).toContain('This does not change the hub gateway.');
    expect(html).toContain('aria-label="Default ChatGPT model for acme"');
    expect(html).toContain('>gpt-5.6-sol (current default)</option>');
    expect(html).toContain('>gpt-6.1-sol (not available in this workspace yet)</option>');
    expect(html).toContain('<option value="openai/gpt-5.5">gpt-5.5</option>');
    expect(html).toMatch(/<button type="button"[^>]*>Save<\/button>/);
    // The current default is selected first, so Save starts disabled.
    expect(html).toMatch(/<button type="button"[^>]*disabled=""[^>]*>Save<\/button>/);
    expect(html).not.toContain('>Restart');
    expect(html).not.toContain('@');
  });

  it('says the blocking condition and disables the control when the catalogue could not be read', () => {
    const reason =
      'The subscription model list could not be read (not-readable), so this default cannot be changed. Nothing is saved until a list is reported.';
    const html = mk({
      kind: 'openai',
      enabled: false,
      reason,
      current: 'openai/gpt-5.6-sol',
      options: [],
    });
    expect(html).toContain('could not be read (not-readable)');
    expect(html).toContain('aria-describedby="ma-default-reason-acme-openai"');
    expect(html).toContain('>gpt-5.6-sol (current default)</option>');
    expect(html).toContain('data-default-model-target="spoke"');
    expect(html).not.toContain('hub/agents-values.yaml');
    expect(html).not.toContain('>Save</button>');
  });

  it('names the hub gateway when the slug is the hub, and does not call that a spoke', () => {
    const html = renderToStaticMarkup(
      createElement(DefaultModelControl, {
        slug: 'hub',
        family: 'openai',
        scope: 'hub',
        picker: PICKER,
      }),
    );
    expect(html).toContain('data-default-model-target="hub"');
    expect(html).toContain('hub/agents-values.yaml');
    expect(html).toContain('This does not change a spoke.');
    expect(html).not.toContain('spokes/hub/values.yaml');
  });

  it('a family with no reported model list gets no selector', () => {
    const html = mk(null);
    expect(html).toContain('No ChatGPT model list reported.');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('>Save</button>');
  });

  it('without a picker the control loads its options in the browser (no fetch during the server render)', () => {
    const html = mk();
    expect(html).toContain('Loading the ChatGPT model list');
    expect(html).not.toContain('<select');
    expect(html).not.toContain('<button');
  });

  it('renders pending independent review with current vs requested model, PR link, and outstanding check (never Saved or Applied)', () => {
    const html = mk({
      ...PICKER,
      pendingSave: {
        family: 'openai',
        state: 'pending-review',
        applied: false,
        reconciled: false,
        merged: false,
        currentModel: 'openai/gpt-5.6-sol',
        requestedModel: 'openai/gpt-5.5',
        outstanding: ['axle/independent-review'],
        reason: 'checks are still pending on the head commit (axle/independent-review)',
        pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
      },
    });
    expect(html).toContain('data-default-model-pending="acme/openai"');
    expect(html).toContain('Pending independent review');
    expect(html).toContain('Current: gpt-5.6-sol → Requested: gpt-5.5.');
    expect(html).toContain('href="https://github.example/org/fleet/pull/41"');
    expect(html).toContain('fleet pull request #41');
    expect(html).toContain('Outstanding: axle/independent-review.');
    expect(html).not.toContain('Saved');
    expect(html).not.toContain('Applied');
  });

  it('renders merged-awaiting-reconcile without claiming the model is already applied', () => {
    const html = mk({
      ...PICKER,
      pendingSave: {
        family: 'openai',
        state: 'merged',
        applied: false,
        reconciled: false,
        merged: true,
        currentModel: 'openai/gpt-5.6-sol',
        requestedModel: 'openai/gpt-5.5',
        outstanding: [],
        reason: 'pull request merged; waiting for the gateway to reconcile',
        pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
      },
    });
    expect(html).toContain('Pull request merged (awaiting reconcile)');
    expect(html).toContain('Current: gpt-5.6-sol → Requested: gpt-5.5.');
    expect(html).toContain('not yet applied');
    expect(html).not.toContain('is now this spoke');
  });

  it('renders expired pending save visibly without claiming Saved, Applied, or continuing', () => {
    const html = mk({
      ...PICKER,
      pendingSave: {
        family: 'openai',
        state: 'expired',
        applied: false,
        reconciled: false,
        merged: false,
        currentModel: 'openai/gpt-5.6-sol',
        requestedModel: 'openai/gpt-5.5',
        outstanding: ['axle/independent-review'],
        reason: 'pending save expired while waiting for checks or review',
        pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
      },
    });
    expect(html).toContain('Pending save expired');
    expect(html).toContain('Current: gpt-5.6-sol → Requested: gpt-5.5.');
    expect(html).not.toContain('Saved');
    expect(html).not.toContain('Applied');
    expect(html).not.toContain('Merge continues automatically');
  });

  it('omits non-https PR links in PendingSaveStatus', () => {
    const html = mk({
      ...PICKER,
      pendingSave: {
        family: 'openai',
        state: 'pending-review',
        applied: false,
        reconciled: false,
        merged: false,
        currentModel: 'openai/gpt-5.6-sol',
        requestedModel: 'openai/gpt-5.5',
        outstanding: ['axle/independent-review'],
        reason: 'waiting for review',
        pr: { number: 41, url: 'http://github.example/org/fleet/pull/41' },
      },
    });
    expect(html).toContain('fleet pull request #41.');
    expect(html).not.toContain('<a href=');
  });
});

describe("ModelAuthView rows (the Save's place in the table)", () => {
  it('hub admins get the selector in the Actions cell for each signed-in openai or xai row, not for other providers', () => {
    const html = render(true, 'active', { 'acme/openai': PICKER, 'acme/xai': null });
    expect(html).toContain('data-default-model="acme/openai"');
    expect(html).toContain('>Save</button>');
    expect((html.match(/<select/g) ?? []).length).toBe(1);
  });

  it("without pickers the admin's control starts in its loading state (it fetches in the browser)", () => {
    const html = render(true);
    expect(html).toContain('Loading the ChatGPT model list');
    expect(html).not.toContain('>Save</button>');
  });

  it('viewers get no selector and no Save button', () => {
    const html = render(false, 'active', { 'acme/openai': PICKER });
    expect(html).not.toContain('Default model');
    expect(html).not.toContain('data-default-model');
    expect(html).not.toContain('>Save</button>');
    expect(html).not.toContain('openai/gpt-5.5');
  });

  it('an admin without a usable hub sign-in gets the disabled row actions and no Save control', () => {
    const html = render(true, 'reauth', { 'acme/openai': PICKER });
    expect(html).not.toContain('data-default-model');
    expect(html).not.toContain('>Save</button>');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Sign in<\/button>/);
  });

  it('the table columns are unchanged by the Save', () => {
    expect(modelAuthColumns({ showTenant: true, showEmail: true, actions: true })).toEqual([
      'Tenant',
      'Agents',
      'Provider',
      'State',
      'Expires',
      'Cooldown until',
      'Quota',
      'Account',
      'Reported',
      'Actions',
    ]);
    expect(modelAuthColumns({ showTenant: false, showEmail: false, actions: false })).toEqual([
      'Agents',
      'Provider',
      'State',
      'Expires',
      'Cooldown until',
      'Quota',
      'Reported',
    ]);
  });

  it('HUB_DEFAULT_MODEL_URL is admitted by hub middleware and 404-gated in spoke mode', () => {
    expect(HUB_DEFAULT_MODEL_URL).toBe('/api/hub/model-auth/default-model');
    expect(isGatedPath(HUB_DEFAULT_MODEL_URL, { PULSE_MODE: 'hub' })).toBe(false);
    expect(isGatedPath(HUB_DEFAULT_MODEL_URL, { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/api/admin/model-auth/hub-default-model', { PULSE_MODE: 'hub' })).toBe(
      true,
    );
  });

  it('warns and blocks DefaultModelControl when a gateway row has no working model auth', () => {
    const broken: ModelAuthTenant[] = [
      {
        slug: 'acme',
        reportedAt: '2026-11-19T11:55:00Z',
        stale: false,
        agents: [
          {
            agentId: 'main',
            providers: [
              { provider: 'openai-codex', status: 'expired' },
              {
                provider: 'xai',
                status: 'ok',
                health: {
                  cooldownUntil: new Date(NOW + 600_000).toISOString(),
                  disabledReason: 'rate_limit',
                },
              },
            ],
          },
        ],
      },
    ];
    const html = renderToStaticMarkup(
      createElement(ModelAuthView, {
        rows: { ok: true, data: modelAuthRows(broken, { includeEmail: true, now: NOW }) },
        gate: modelAuthGate({ admin: true, humanState: 'active' }),
        showTenant: false,
        showEmail: true,
        pickers: { 'acme/openai': PICKER, 'acme/xai': PICKER },
      }),
    );
    expect(html).not.toContain('data-default-model="acme/openai"');
    expect(html).not.toContain('data-default-model="acme/xai"');
    expect(html).toContain('data-default-model-blocked="acme/openai"');
    expect(html).toContain('data-default-model-blocked="acme/xai"');
    expect(html).toContain('No working ChatGPT sign-in on acme');
    expect(html).toContain('No working SuperGrok sign-in on acme');
  });
});
