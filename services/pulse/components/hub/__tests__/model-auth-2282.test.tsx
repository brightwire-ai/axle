/**
 * Hub Pulse Models page renders all four model providers (xAI, OpenAI, Anthropic, Google)
 * from the shared provider registry on every spoke, the hub, and HAA — never hiding a provider — with
 * plain-language reasons and working fix actions for every unavailable state. Claude Code and Google
 * Antigravity are disabled on OpenClaw gateways (terms + no gateway OAuth) and remain active on HAA.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import {
  assistantModelAuthRows,
  type ConnectPreflightView,
  connectPreflightView,
  gatewayModelAuthRows,
  type ModelAuthTenant,
} from '@/lib/model-auth';
import { ConnectNetwork, ModelAuthView, modelAuthGate } from '../model-auth-view';

const NOW = Date.parse('2026-12-16T00:00:00Z');
const FRESH_AT = '2026-12-15T23:58:00Z';
const STALE_AT = '2026-12-15T22:00:00Z';

function renderRows(
  rows: ReturnType<typeof gatewayModelAuthRows>,
  opts: { admin?: boolean; humanState?: 'active' | 'reauth'; gatewayScope?: 'hub' | 'spoke' } = {},
) {
  const admin = opts.admin ?? true;
  return renderToStaticMarkup(
    createElement(ModelAuthView, {
      rows: { ok: true, data: rows },
      gate: modelAuthGate({ admin, humanState: opts.humanState ?? 'active' }),
      showTenant: false,
      showEmail: admin,
      gatewayScope: opts.gatewayScope ?? 'spoke',
    }),
  );
}

describe('every gateway always lists all four providers with explicit reasons and fix actions', () => {
  it('spoke with no report at all still shows all 4 providers: xAI/OpenAI expose Connect alongside sidecar-too-old upgrade link, Anthropic/Google unavailable on gateways', () => {
    const rows = gatewayModelAuthRows(null, {
      slug: 'spoke-silent',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'sidecar-too-old'],
      ['openai', 'sidecar-too-old'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    const html = renderRows(rows);
    expect(html).toContain('Sidecar too old / no capabilities report');
    expect(html).toContain('data-upgrade-sidecar="spoke-silent/xai"');
    expect(html).toContain('data-upgrade-sidecar="spoke-silent/openai"');
    expect(html).toContain('data-connect="spoke-silent/xai"');
    expect(html).toContain('Connect xAI');
    expect(html).toContain('data-connect="spoke-silent/openai"');
    expect(html).toContain('Connect OpenAI');
    expect(html).toContain('href="/admin/releases"');
    expect(html).toContain('Upgrade sidecar / chart');
    expect(html).toContain('Anthropic (Claude)');
    expect(html).toContain('Google (Gemini / Antigravity)');
    expect(html).toContain('Not available on OpenClaw gateways');
    expect(html).toContain('Hub Admin Assistant (HAA) or repo maintainer');
    expect(html).toContain('href="#hub-assistant"');
    expect(html).not.toContain('No subscription model sign-in reported for this spoke.');
    expect(html).not.toContain('data-default-model="spoke-silent/xai"');
    expect(html).not.toContain('data-default-model="spoke-silent/openai"');
    // Only one Refresh button per row (from ConnectActions, never duplicated).
    expect((html.match(/>Refresh</g) ?? []).length).toBe(2);
  });

  it('existing spoke with fresh report and capabilities: null exposes Connect for both providers and gates reauth cleanly', () => {
    const legacyTenant: ModelAuthTenant = {
      slug: 'spoke-legacy',
      reportedAt: FRESH_AT,
      stale: false,
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: null,
    };
    const rows = gatewayModelAuthRows(legacyTenant, {
      slug: 'spoke-legacy',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'sidecar-too-old'],
      ['openai', 'sidecar-too-old'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    const activeHtml = renderRows(rows, { admin: true, humanState: 'active' });
    expect(activeHtml).toContain('data-upgrade-sidecar="spoke-legacy/xai"');
    expect(activeHtml).toContain('data-upgrade-sidecar="spoke-legacy/openai"');
    expect(activeHtml).toContain('data-connect="spoke-legacy/xai"');
    expect(activeHtml).toContain('Connect xAI');
    expect(activeHtml).toContain('data-connect="spoke-legacy/openai"');
    expect(activeHtml).toContain('Connect OpenAI');
    expect(activeHtml).toContain('Upgrade sidecar / chart');
    expect((activeHtml.match(/>Refresh</g) ?? []).length).toBe(2);

    const reauthHtml = renderRows(rows, { admin: true, humanState: 'reauth' });
    expect(reauthHtml).toMatch(/<button type="button" disabled[^>]*>Connect xAI<\/button>/);
    expect(reauthHtml).toMatch(/<button type="button" disabled[^>]*>Connect OpenAI<\/button>/);
    expect(reauthHtml).toContain('Sign in again');
    expect(reauthHtml).not.toContain('data-connect=');
    const hintIds = [...reauthHtml.matchAll(/id="(ma-hint-[^"]+)"/g)].map((m) => m[1]);
    expect(hintIds.length).toBe(new Set(hintIds).size);

    const viewerHtml = renderRows(rows, { admin: false });
    expect(viewerHtml).not.toContain('<button');
  });

  it('preserves existing spoke sign-in while exposing configuration for the other provider', () => {
    const partialTenant: ModelAuthTenant = {
      slug: 'spoke-partial',
      reportedAt: FRESH_AT,
      stale: false,
      agents: [
        {
          agentId: 'main',
          chain: ['openai/gpt-5.6-sol', 'litellm/default'],
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok',
              accountEmail: 'spoke-owner@example.com',
            },
          ],
        },
      ],
      capabilities: null,
    };
    const rows = gatewayModelAuthRows(partialTenant, {
      slug: 'spoke-partial',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'sidecar-too-old'],
      ['openai-codex', 'connected'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    const html = renderRows(rows, { admin: true, humanState: 'active' });
    expect(html).toContain('spoke-owner@example.com');
    expect(html).toContain('>Sign in<');
    expect(html).toContain('>Sign out<');
    expect(html).toContain('data-connect="spoke-partial/xai"');
    expect(html).toContain('Connect xAI');
    expect(html).not.toContain('data-connect="spoke-partial/openai"');
  });

  it('newly provisioned spoke using defaults exposes Connect for both OpenAI and xAI', () => {
    const newSpoke: ModelAuthTenant = {
      slug: 'spoke-new',
      reportedAt: FRESH_AT,
      stale: false,
      agents: [{ agentId: 'main', chain: ['litellm/default'], providers: [] }],
      capabilities: [{ family: 'xai' }, { family: 'openai' }],
    };
    const rows = gatewayModelAuthRows(newSpoke, {
      slug: 'spoke-new',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'ready-to-connect'],
      ['openai', 'ready-to-connect'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    const html = renderRows(rows, { admin: true, humanState: 'active' });
    expect(html).toContain('data-connect="spoke-new/xai"');
    expect(html).toContain('Connect xAI');
    expect(html).toContain('data-connect="spoke-new/openai"');
    expect(html).toContain('Connect OpenAI');
  });

  it('distinguishes plugin-not-loaded, egress-blocked, ready-to-connect (unverified chart), and connected rows with their fix buttons', () => {
    const tenant: ModelAuthTenant = {
      slug: 'spoke-mixed',
      reportedAt: FRESH_AT,
      stale: false,
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [
        {
          family: 'openai',
          egress: {
            checkedAt: FRESH_AT,
            hosts: [
              { host: 'auth.openai.com', ok: false, reason: 'denied' },
              { host: 'chatgpt.com', ok: true },
            ],
          },
        },
      ],
    };
    const rows = gatewayModelAuthRows(tenant, {
      slug: 'spoke-mixed',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['xai', 'plugin-not-loaded'],
      ['openai', 'egress-blocked'],
      ['anthropic', 'unavailable-on-target'],
      ['google', 'unavailable-on-target'],
    ]);
    const html = renderRows(rows);
    expect(html).toContain('Plugin not loaded');
    expect(html).toContain('data-enable-plugin="spoke-mixed/xai"');
    expect(html).toContain('Enable xAI plugin');
    expect(html).toContain('Egress blocked');
    expect(html).toContain('Egress blocked for auth.openai.com.');
    expect(html).toContain('data-fix-egress="spoke-mixed/openai"');
    expect(html).toContain('Fix network access');
  });

  it('shows stale-report reason with Refresh + diagnostic link and unverified-egress note when spoke chart lacks live probe', () => {
    const staleTenant: ModelAuthTenant = {
      slug: 'spoke-stale',
      reportedAt: STALE_AT,
      stale: true,
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [{ family: 'xai' }, { family: 'openai' }],
    };
    const staleRows = gatewayModelAuthRows(staleTenant, {
      slug: 'spoke-stale',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    expect(staleRows[0].availability?.kind).toBe('stale-report');
    const staleHtml = renderRows(staleRows);
    expect(staleHtml).toContain('Stale report');
    expect(staleHtml).toContain('2026-12-15 22:00 UTC');
    expect(staleHtml).toContain('Run diagnostic');
    expect(staleHtml).toContain('href="/fleet/spoke-stale"');

    const unverifiedTenant: ModelAuthTenant = {
      slug: 'spoke-old-chart',
      reportedAt: FRESH_AT,
      stale: false,
      agents: [{ agentId: 'main', providers: [] }],
      capabilities: [{ family: 'openai' }],
    };
    const unverifiedRows = gatewayModelAuthRows(unverifiedTenant, {
      slug: 'spoke-old-chart',
      hubSlug: 'hub',
      includeEmail: true,
      now: NOW,
    });
    const openaiRow = unverifiedRows.find((r) => r.provider === 'openai');
    expect(openaiRow?.availability).toEqual({ kind: 'ready-to-connect', egressUnverified: true });
    const unverifiedHtml = renderRows(unverifiedRows);
    expect(unverifiedHtml).toContain('Egress unverified (chart too old for live probe)');
    expect(unverifiedHtml).toContain('Connect OpenAI');
  });

  it('ConnectNetwork distinguishes probeUnavailable (older chart, fleet allowlist ok) from blocked egress', () => {
    const pre = connectPreflightView({
      slug: 'spoke-exact',
      family: 'openai',
      target: 'spoke',
      supported: true,
      connection: 'not-connected',
      agentId: 'main',
      reportedAt: FRESH_AT,
      stale: false,
      egress: {
        state: 'unknown',
        required: ['.openai.com', '.chatgpt.com'],
        live: null,
        refused: [],
        failing: [],
        fleet: { path: 'spokes/spoke-exact/egress-allowlist.yaml', missing: [], exists: true },
        probeUnavailable: true,
        changeAvailable: false,
      },
      seats: null,
      ready: true,
    }) as ConnectPreflightView;
    expect(pre.ready).toBe(true);
    expect(pre.egress.probeUnavailable).toBe(true);
    const html = renderToStaticMarkup(createElement(ConnectNetwork, { view: pre, name: 'OpenAI' }));
    expect(html).toContain('Network access is unverified');
    expect(html).toContain('AXLE_EGRESS_PROXY_URL');
    expect(html).not.toContain('Network access is missing');
  });

  it('Hub Admin Assistant keeps Claude Code, Google Antigravity, Cursor, and Codex active while showing xAI as disabled with a plain reason', () => {
    const { rows, failoverOrder } = assistantModelAuthRows(null, { includeEmail: true, now: NOW });
    expect(failoverOrder).toEqual(['cursor', 'claude', 'codex', 'antigravity']);
    expect(rows.map((r) => [r.provider, r.availability?.kind])).toEqual([
      ['cursor', 'connected'],
      ['claude', 'connected'],
      ['codex', 'connected'],
      ['antigravity', 'connected'],
      ['xai', 'unavailable-on-target'],
    ]);
    const xai = rows.find((r) => r.provider === 'xai');
    expect(xai?.availability?.kind).toBe('unavailable-on-target');
    if (xai?.availability?.kind === 'unavailable-on-target') {
      expect(xai.availability.reason).toContain('Hub Admin VM');
      expect(xai.availability.alternateHref).toBe('#hub');
    }
  });

  it('viewers see all 4 providers and plain-language reasons with zero action buttons', () => {
    const rows = gatewayModelAuthRows(null, {
      slug: 'spoke-viewer',
      hubSlug: 'hub',
      includeEmail: false,
      now: NOW,
    });
    const html = renderRows(rows, { admin: false });
    expect(html).toContain('SuperGrok (xAI)');
    expect(html).toContain('ChatGPT (OpenAI)');
    expect(html).toContain('Anthropic (Claude)');
    expect(html).toContain('Google (Gemini / Antigravity)');
    expect(html).toContain('Sidecar too old / no capabilities report');
    expect(html).toContain('Not available on OpenClaw gateways');
    expect(html).not.toContain('<button');
  });
});
