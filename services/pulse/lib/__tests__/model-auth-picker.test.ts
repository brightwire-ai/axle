/** C90.1: the subscription default-model picker view model (Admin -> Integrations). */
import { describe, expect, it } from 'vitest';
import {
  defaultModelScope,
  defaultModelTargetLine,
  hubDefaultSavedText,
  type ModelAuthTenant,
  PICKER_NOT_ON_GATEWAY,
  PICKER_UNCONFIRMED,
  PICKER_UNREADABLE,
  spokeTile,
  subscriptionModelPicker,
  unreadableCatalogueReason,
} from '@/lib/model-auth';

const NOW = Date.parse('2026-11-06T12:00:00Z');
const SUB = ['openai/gpt-5.6-sol', 'openai/gpt-6.1-sol', 'openai/gpt-5.5'];
const GATEWAY = ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-4.1'];
const report = (
  openai: Record<string, unknown> = {},
  xai: Record<string, unknown> = {},
): ModelAuthTenant => ({
  slug: 'sample',
  reportedAt: '2026-11-06T11:55:00Z',
  stale: false,
  agents: [
    {
      agentId: 'main',
      providers: [
        {
          provider: 'openai-codex',
          status: 'ok',
          accountEmail: 'owner@sample.example',
          models: { ids: SUB, readAt: '2026-11-06T11:55:00Z' },
          gatewayModels: { ids: GATEWAY },
          defaultModel: 'openai/gpt-5.6-sol',
          ...openai,
        },
        {
          provider: 'xai',
          status: 'ok',
          models: { error: 'not-readable' },
          gatewayModels: { ids: ['xai/grok-4.7'] },
          defaultModel: 'xai/grok-4.7',
          ...xai,
        },
      ],
    },
  ],
});

describe('subscriptionModelPicker', () => {
  it('turns the subscription list into options, marks the current default, and keeps the gateway catalog out', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = subscriptionModelPicker(report(), 'openai', NOW)!;
    expect(p.enabled).toBe(true);
    expect(p.current).toBe('openai/gpt-5.6-sol');
    expect(p.options.map((o) => o.id)).toEqual(SUB);
    expect(p.options.find((o) => o.id === 'openai/gpt-5.6-sol')).toEqual({
      id: 'openai/gpt-5.6-sol',
      current: true,
      submittable: true,
      reason: null,
    });
    expect(p.options.find((o) => o.id === 'openai/gpt-5.5')).toEqual({
      id: 'openai/gpt-5.5',
      current: false,
      submittable: true,
      reason: null,
    });
    expect(p.options.some((o) => o.id === 'openai/gpt-4.1')).toBe(false);
  });
  it('shows an id the running gateway image does not know, but does not let it be submitted', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = subscriptionModelPicker(report(), 'openai', NOW)!;
    expect(p.options.find((o) => o.id === 'openai/gpt-6.1-sol')).toEqual({
      id: 'openai/gpt-6.1-sol',
      current: false,
      submittable: false,
      reason: PICKER_NOT_ON_GATEWAY,
    });
    // Unreadable gateway list: everything is shown, nothing can be submitted.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const blind = subscriptionModelPicker(
      report({ gatewayModels: { error: 'not-readable' } }),
      'openai',
      NOW,
    )!;
    expect(blind.options).toHaveLength(3);
    expect(blind.options.every((o) => !o.submittable && o.reason === PICKER_UNCONFIRMED)).toBe(
      true,
    );
  });
  it('names the reported error when the catalogue is unreadable, and does not invent a list', () => {
    expect(unreadableCatalogueReason('not-readable')).toBe(PICKER_UNREADABLE);
    expect(unreadableCatalogueReason('upstream-timeout')).toContain('(upstream-timeout)');
    expect(unreadableCatalogueReason('bad reason!')).toContain('(not-readable)');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = subscriptionModelPicker(report(), 'xai', NOW)!;
    expect(p).toEqual({
      kind: 'xai',
      enabled: false,
      reason: PICKER_UNREADABLE,
      current: 'xai/grok-4.7',
      options: [],
    });
  });
  it('adds a current default that is outside the subscription list, marked current', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = subscriptionModelPicker(report({ defaultModel: 'openai/gpt-4.1' }), 'openai', NOW)!;
    expect(p.options.at(-1)).toEqual({
      id: 'openai/gpt-4.1',
      current: true,
      submittable: true,
      reason: null,
    });
  });
  it('is null without a signed-in subscription or without picker fields; ignores malformed ids', () => {
    expect(subscriptionModelPicker(report({ status: 'expired' }), 'openai', NOW)).toBeNull();
    expect(subscriptionModelPicker(report({ models: undefined }), 'openai', NOW)).toBeNull();
    expect(subscriptionModelPicker({ ...report(), agents: [] }, 'openai', NOW)).toBeNull();
    expect(subscriptionModelPicker(null, 'openai', NOW)).toBeNull();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const odd = subscriptionModelPicker(
      report({ models: { ids: ['openai/gpt-5.5', 'gpt-x', 7, 'openai/bad id'] } }),
      'openai',
      NOW,
    )!;
    expect(odd.options.map((o) => o.id)).toEqual(['openai/gpt-5.5', 'openai/gpt-5.6-sol']);
  });
  it('reaches the tile for pulse-admins only', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const admin = spokeTile(report(), NOW, { admin: true })!;
    expect(admin.lines.find((l) => l.kind === 'openai')?.picker?.enabled).toBe(true);
    expect(admin.lines.find((l) => l.kind === 'xai')?.picker?.enabled).toBe(false);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const viewer = spokeTile(report(), NOW)!;
    expect(viewer.lines.every((l) => !l.picker)).toBe(true);
  });
  it('names the hub gateway and a spoke gateway, and does not treat a spoke slug as the hub', () => {
    expect(defaultModelScope('hub')).toBe('hub');
    expect(defaultModelScope('hub-assistant')).toBe('assistant');
    expect(defaultModelScope('acme')).toBe('spoke');
    expect(defaultModelScope('acme', 'hub')).toBe('hub');
    expect(defaultModelTargetLine('hub', 'hub')).toContain('hub/agents-values.yaml');
    expect(defaultModelTargetLine('hub', 'hub')).toContain('does not change a spoke');
    expect(defaultModelTargetLine('acme', 'spoke')).toContain('spokes/acme/values.yaml');
    expect(defaultModelTargetLine('acme', 'spoke')).toContain('egress allowlist');
    expect(defaultModelTargetLine('acme', 'spoke')).toContain('does not change the hub gateway');
    expect(defaultModelTargetLine('hub-assistant', 'assistant')).toBeNull();
  });

  it('names the hub fleet file and the seats a Save affects, and keeps the fallback in the sentence', () => {
    expect(
      hubDefaultSavedText({
        model: 'openai/gpt-6-astra',
        path: 'hub/agents-values.yaml',
        seats: ['main', 'sonya-support'],
        unchanged: ['engineering (coding seat; stays on the coding alias)'],
      }),
    ).toBe(
      'gpt-6-astra is now the hub default for main, sonya-support. Fleet file hub/agents-values.yaml. The LiteLLM fallback tail is unchanged. Unchanged: engineering (coding seat; stays on the coding alias).',
    );
  });

  it('builds hub-assistant pickers with bare model IDs, defaultModels override, and all models submittable', () => {
    const assistantTenant: ModelAuthTenant = {
      slug: 'hub-assistant',
      reportedAt: '2026-12-08T15:00:00Z',
      stale: false,
      failoverOrder: ['claude', 'cursor', 'codex'],
      defaultModels: { claude: 'claude-opus-4-5' },
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'claude',
              status: 'ok',
              models: { ids: ['claude-sonnet-4-5', 'claude-opus-4-5'] },
              defaultModel: 'claude-sonnet-4-5',
            },
            {
              provider: 'cursor',
              status: 'cooldown',
              models: { ids: ['composer-2', 'gpt-5.4'] },
              defaultModel: 'composer-2',
            },
            {
              provider: 'codex',
              status: 'ok',
              models: { ids: ['gpt-5.4', 'o3'] },
              defaultModel: 'gpt-5.4',
            },
          ],
        },
      ],
    };
    const claude = subscriptionModelPicker(assistantTenant, 'claude', NOW);
    expect(claude).toEqual({
      kind: 'claude',
      enabled: true,
      reason: null,
      current: 'claude-opus-4-5',
      options: [
        { id: 'claude-sonnet-4-5', current: false, submittable: true, reason: null },
        { id: 'claude-opus-4-5', current: true, submittable: true, reason: null },
      ],
    });
    const cursor = subscriptionModelPicker(assistantTenant, 'cursor', NOW);
    expect(cursor?.enabled).toBe(true);
    expect(cursor?.options.every((o) => o.submittable)).toBe(true);
    const codex = subscriptionModelPicker(assistantTenant, 'openai', NOW);
    expect(codex?.current).toBe('gpt-5.4');
    expect(codex?.options.map((o) => o.id)).toEqual(['gpt-5.4', 'o3']);
  });

  it('surfaces active pendingSave with applied=false and clears it once current matches requestedModel', () => {
    const baseTenant: ModelAuthTenant = {
      slug: 'acme',
      reportedAt: '2026-12-30T00:00:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok',
              defaultModel: 'openai/gpt-5.6-sol',
              models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
              gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
            },
          ],
        },
      ],
      pendingSaves: {
        openai: {
          family: 'openai',
          state: 'pending-review',
          // Even if a payload attempted to send true, the view model enforces false before reconciliation.
          applied: true as unknown as false,
          reconciled: false,
          merged: false,
          currentModel: 'openai/gpt-5.6-sol',
          requestedModel: 'openai/gpt-5.5',
          outstanding: ['axle/independent-review'],
          reason: 'checks are still pending on the head commit (axle/independent-review)',
          pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
        },
      },
    };
    const pending = subscriptionModelPicker(baseTenant, 'openai', NOW);
    expect(pending?.pendingSave).toEqual({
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
    });

    // An open unmerged PR stays visible even if the gateway already reports requestedModel.
    const unmergedMatchingTenant: ModelAuthTenant = {
      ...baseTenant,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              ...baseTenant.agents[0].providers[0],
              defaultModel: 'openai/gpt-5.5',
            },
          ],
        },
      ],
    };
    const stillTracked = subscriptionModelPicker(unmergedMatchingTenant, 'openai', NOW);
    expect(stillTracked?.pendingSave?.pr.number).toBe(41);
    expect(stillTracked?.pendingSave?.merged).toBe(false);

    // Once merged AND gateway reports requestedModel, pendingSave clears.
    const reconciledTenant: ModelAuthTenant = {
      ...unmergedMatchingTenant,
      pendingSaves: {
        openai: {
          // biome-ignore lint/style/noNonNullAssertion: test fixture defines pendingSaves.openai
          ...baseTenant.pendingSaves!.openai!,
          state: 'merged',
          merged: true,
        },
      },
    };
    const reconciled = subscriptionModelPicker(reconciledTenant, 'openai', NOW);
    expect(reconciled?.pendingSave).toBeUndefined();
  });

  it('accepts expired pendingSave with applied=false and reconciled=false', () => {
    const expiredTenant: ModelAuthTenant = {
      slug: 'acme',
      reportedAt: '2026-12-30T00:00:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok',
              defaultModel: 'openai/gpt-5.6-sol',
              models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
              gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'] },
            },
          ],
        },
      ],
      pendingSaves: {
        openai: {
          family: 'openai',
          state: 'expired',
          applied: true as unknown as false,
          reconciled: false,
          merged: false,
          currentModel: 'openai/gpt-5.6-sol',
          requestedModel: 'openai/gpt-5.5',
          outstanding: ['axle/independent-review'],
          reason: 'pending save expired while waiting for checks or review',
          pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
        },
      },
    };
    const picker = subscriptionModelPicker(expiredTenant, 'openai', NOW);
    expect(picker?.pendingSave?.state).toBe('expired');
    expect(picker?.pendingSave?.applied).toBe(false);
    expect(picker?.pendingSave?.reconciled).toBe(false);
  });
});
