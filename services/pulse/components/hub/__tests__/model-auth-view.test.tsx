import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { ModelSubscriptionsTile } from '@/components/model-subscriptions-tile';
import { directiveView, type ModelAuthTenant, modelAuthRows, spokeTile } from '@/lib/model-auth';
import {
  BrowserLinkStep,
  CodePasteStep,
  DefaultModelControl,
  DeviceCodeStep,
  DirectiveProgress,
  FailoverOrderControl,
  LINK_SECURITY_WARNING,
  MODEL_AUTH_REAUTH_HINT,
  ModelAuthView,
  modelAuthColumns,
  modelAuthGate,
  PHISHING_WARNING,
} from '../model-auth-view';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const TENANTS: ModelAuthTenant[] = [
  {
    slug: 'brightwire',
    reportedAt: '2026-10-08T11:00:00Z',
    stale: true,
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            status: 'ok',
            expiresAt: NOW + 86_400_000,
            accountEmail: 'ops@brightwire.example',
          },
          { provider: 'anthropic', status: 'static' },
        ],
      },
    ],
  },
];

const render = (admin: boolean, humanState: 'active' | 'retry' | 'reauth' | 'none' = 'active') =>
  renderToStaticMarkup(
    createElement(ModelAuthView, {
      rows: { ok: true, data: modelAuthRows(TENANTS, { includeEmail: admin, now: NOW }) },
      gate: modelAuthGate({ admin, humanState }),
      showTenant: true,
      showEmail: admin,
    }),
  );

describe('ModelAuthView (MS03)', () => {
  it('viewers see the table, no actions and no account column', () => {
    const html = render(false);
    expect(html).toContain('ChatGPT (OpenAI)');
    expect(html).toContain('Stale (60 min old)');
    expect(html).toContain('href="/fleet/brightwire"');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('ops@brightwire.example');
    expect(html).not.toContain('>Account</th>');
    expect(html).not.toContain('>Actions</th>');
  });

  it('hub admins get the account and Sign in / Sign out / Refresh; Refresh only for providers without browser sign-in', () => {
    const html = render(true);
    expect(html).toContain('ops@brightwire.example');
    expect(html.match(/>Sign in<\/button>/g)).toHaveLength(1);
    expect(html.match(/>Sign out<\/button>/g)).toHaveLength(1);
    expect(html.match(/>Refresh<\/button>/g)).toHaveLength(2);
  });

  it('an admin without a usable hub sign-in sees disabled actions and the sign-in link', () => {
    const html = render(true, 'reauth');
    expect(html).toContain(MODEL_AUTH_REAUTH_HINT);
    expect(html).toContain('/auth/signin?callbackUrl=%2Fmodels');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*>Sign in<\/button>/);
  });

  it('columns follow the caller', () => {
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

  it('renders a refused read as a notice', () => {
    const html = renderToStaticMarkup(
      createElement(ModelAuthView, {
        rows: { ok: false, status: 503, notice: 'Not available: test (503).' },
        gate: { actions: 'none' },
        showTenant: true,
        showEmail: false,
      }),
    );
    expect(html).toContain('Model sign-ins: Not available right now: test.');
    expect(html).toContain('title="Not available: test (503)."');
  });
});

describe('sign-in dialog body', () => {
  it('shows the code large with a copy button, the provider link in a new tab and the phishing warning', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const view = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'device-code',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://auth.openai.com/codex/device',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    })!;
    const html = renderToStaticMarkup(createElement(DeviceCodeStep, { view }));
    expect(html).toContain(PHISHING_WARNING.replace("'", '&#x27;'));
    expect(html).toContain('data-testid="user-code"');
    expect(html).toContain('>ABCD-1234</code>');
    expect(html).toContain('>Copy code</button>');
    expect(html).toContain(
      'href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain('Code expires in');
  });
  it('shows done and the safe failure message', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const done = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'done',
      result: { provider: 'openai', status: 'ok', accountEmail: 'ops@brightwire.example' },
    })!;
    expect(renderToStaticMarkup(createElement(DirectiveProgress, { view: done }))).toContain(
      'Done: ok as ops@brightwire.example.',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const failed = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'failed',
      result: { message: 'The device code expired.' },
    })!;
    expect(renderToStaticMarkup(createElement(DirectiveProgress, { view: failed }))).toContain(
      'Failed: The device code expired.',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const waiting = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: { stage: 'waiting' },
    })!;
    expect(renderToStaticMarkup(createElement(DirectiveProgress, { view: waiting }))).toContain(
      'Waiting for the provider to confirm',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const cancelled = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'failed',
      result: { error: 'cancelled', cancelled: true },
    })!;
    const html = renderToStaticMarkup(createElement(DirectiveProgress, { view: cancelled }));
    expect(html).toContain('Cancelled.');
    expect(html).not.toContain('Failed');
    expect(html).not.toContain('role="alert"');
  });
});

describe('ModelSubscriptionsTile (MS04)', () => {
  it('is read-only, has no email and no buttons, and is hidden without providers', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: spokeTile(TENANTS[0], NOW) }),
    );
    expect(html).toContain('AI model subscriptions');
    expect(html).toContain('Signed in');
    expect(html).toContain('This status may be out of date');
    expect(html).not.toContain('@');
    expect(html).not.toContain('<button');
    expect(renderToStaticMarkup(createElement(ModelSubscriptionsTile, { tile: null }))).toBe('');
  });
});

describe('unified sign-in dialog modes (device-code, browser-link, code-paste)', () => {
  it('renders browser-link mode with Open sign-in page button, verified host, and waiting spinner (Cursor Agent)', () => {
    // biome-ignore lint/style/noNonNullAssertion: test fixture
    const view = directiveView({
      id: 'd-cursor',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'browser-link',
        verificationUrl: 'https://cursor.com/loginDeepControl?challenge=abc123',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    })!;
    const html = renderToStaticMarkup(createElement(DirectiveProgress, { view }));
    expect(html).toContain('data-testid="browser-link-step"');
    expect(html).toContain(LINK_SECURITY_WARNING.replace("'", '&#x27;'));
    expect(html).toContain('href="https://cursor.com/loginDeepControl?challenge=abc123"');
    expect(html).toContain('>Open sign-in page</a>');
    expect(html).toContain('data-testid="signin-spinner"');
    expect(html).toContain('Waiting for sign-in to complete on cursor.com');
    expect(renderToStaticMarkup(createElement(BrowserLinkStep, { view }))).toContain('cursor.com');
  });

  it('renders code-paste (awaiting-code) mode with Open sign-in page button, one-time code input, and Submit button (Claude Code)', () => {
    // biome-ignore lint/style/noNonNullAssertion: test fixture
    const view = directiveView({
      id: 'd-claude',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://claude.ai/oauth/authorize?code_challenge=xyz',
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      },
    })!;
    const html = renderToStaticMarkup(
      createElement(DirectiveProgress, {
        view,
        onSubmitCode: async () => ({ ok: true as const }),
      }),
    );
    expect(html).toContain('data-testid="code-paste-step"');
    expect(html).toContain('href="https://claude.ai/oauth/authorize?code_challenge=xyz"');
    expect(html).toContain('>Open sign-in page</a>');
    expect(html).toContain('data-testid="auth-code-input"');
    expect(html).toContain('Paste one-time confirmation code');
    expect(html).toContain('>Submit</button>');
    expect(renderToStaticMarkup(createElement(CodePasteStep, { view }))).toContain('claude.ai');
  });

  it('renders code-paste mode with accounts.google.com and single-admin hub licensing note for Google Antigravity', () => {
    // biome-ignore lint/style/noNonNullAssertion: test fixture
    const view = directiveView({
      id: 'd-antigravity',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test',
        expiresAt: new Date(Date.now() + 180_000).toISOString(),
      },
    })!;
    const html = renderToStaticMarkup(
      createElement(DirectiveProgress, {
        view,
        onSubmitCode: async () => ({ ok: true as const }),
      }),
    );
    expect(html).toContain('data-testid="code-paste-step"');
    expect(html).toContain('href="https://accounts.google.com/o/oauth2/v2/auth?state=test"');
    expect(html).toContain('accounts.google.com');
    expect(html).toContain('single-admin hubs only');
    expect(html).toContain('GEMINI_API_KEY');
  });
});

describe('hub-assistant FailoverOrderControl, Clear cooldown, and DefaultModelControl', () => {
  it('renders Clear cooldown button on cooldown rows and FailoverOrderControl with Up/Down + Save failover order for hub admins', () => {
    const assistantTenants: ModelAuthTenant[] = [
      {
        slug: 'hub-assistant',
        reportedAt: '2026-10-08T11:55:00Z',
        stale: false,
        failoverOrder: ['claude', 'cursor', 'codex'],
        agents: [
          {
            agentId: 'main',
            providers: [
              { provider: 'claude', status: 'ok', accountEmail: 'ops@example.test' },
              {
                provider: 'cursor',
                status: 'cooldown',
                cooldownUntil: new Date(NOW + 600_000).toISOString(),
              },
              { provider: 'codex', status: 'signin-required' },
            ],
          },
        ],
      },
    ];
    const html = renderToStaticMarkup(
      createElement(ModelAuthView, {
        rows: { ok: true, data: modelAuthRows(assistantTenants, { includeEmail: true, now: NOW }) },
        gate: modelAuthGate({ admin: true, humanState: 'active' }),
        showTenant: false,
        showEmail: true,
        failover: { order: ['claude', 'cursor', 'codex'] },
        pickers: {
          'hub-assistant/claude': {
            kind: 'claude',
            enabled: true,
            reason: null,
            current: 'claude-sonnet-4-5',
            options: [
              { id: 'claude-sonnet-4-5', current: true, submittable: true, reason: null },
              { id: 'claude-opus-4-5', current: false, submittable: true, reason: null },
            ],
          },
        },
      }),
    );
    expect(html).toContain('Claude Code');
    expect(html).toContain('Cursor Agent');
    expect(html).toContain('OpenAI Codex');
    expect(html).toContain('>Clear cooldown</button>');
    expect(html).toContain('data-testid="failover-order-control"');
    expect(html).toContain('>Save failover order</button>');
    expect(html).toContain('aria-label="Move Cursor Agent up"');
    expect(html).toContain('aria-label="Move Claude Code down"');
    expect(html).toContain('aria-label="Default Claude Code model for hub-assistant"');
    expect(html).toContain('>claude-opus-4-5</option>');
  });

  it('renders FailoverOrderControl read-only with zero buttons for viewers and shows OpenAI Codex label on hub-assistant picker', () => {
    const viewerHtml = renderToStaticMarkup(
      createElement(FailoverOrderControl, {
        order: ['cursor', 'claude', 'codex'],
        gate: { actions: 'none' },
      }),
    );
    expect(viewerHtml).toContain('Cursor Agent');
    expect(viewerHtml).toContain('Claude Code');
    expect(viewerHtml).toContain('OpenAI Codex');
    expect(viewerHtml).not.toContain('<button');

    const codexPickerHtml = renderToStaticMarkup(
      createElement(DefaultModelControl, {
        slug: 'hub-assistant',
        family: 'openai',
        picker: {
          kind: 'openai',
          enabled: true,
          reason: null,
          current: 'gpt-5.4',
          options: [
            { id: 'gpt-5.4', current: true, submittable: true, reason: null },
            { id: 'o3', current: false, submittable: true, reason: null },
          ],
        },
      }),
    );
    expect(codexPickerHtml).toContain('aria-label="Default OpenAI Codex model for hub-assistant"');
    expect(codexPickerHtml).toContain('>gpt-5.4 (current default)</option>');
    expect(codexPickerHtml).toContain('>o3</option>');
  });
});
