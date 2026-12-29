import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HubAssistantModel } from '@/lib/hub/assistant';
import {
  type AssistantAvailability,
  buildHaaSubscriptions,
  safeChatUrl,
  sanitizeAssistantStatus,
} from '@/lib/hub/assistant-model';
import { HubAssistantView } from '../assistant-view';

const NOW = Date.parse('2026-12-08T15:00:00.000Z');
const FUTURE_COOLDOWN = new Date(NOW + 15 * 60_000).toISOString();

function sampleModel(availability: AssistantAvailability = 'online'): HubAssistantModel {
  const status = sanitizeAssistantStatus({
    enabled: true,
    availability,
    reportedAt: new Date(NOW - 5_000).toISOString(),
    failoverOrder: ['cursor', 'claude', 'codex'],
    defaultModels: { cursor: 'composer-2', claude: 'claude-sonnet-4-5' },
    responders: [
      {
        name: 'hub-vm',
        routeType: 'queue',
        status: availability,
        activeClaims: availability === 'working' ? 1 : 0,
        reportedAt: new Date(NOW - 5_000).toISOString(),
        cooldownUntil: availability === 'quota-cooldown' ? FUTURE_COOLDOWN : null,
        kinds: ['turn'],
      },
    ],
    turns: [
      {
        id: '11111111-2222-3333-4444-555555555555',
        postId: 'turn:abc',
        kind: 'turn',
        door: 'open-webui',
        rule: 'haa-open-webui',
        status: 'acked',
        responder: 'hub-vm',
        createdAt: new Date(NOW - 400_000).toISOString(),
        ackedAt: new Date(NOW - 350_000).toISOString(),
        progress: 'Checking pod health',
        stuck: true,
      },
      {
        id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        postId: 'turn:def',
        kind: 'turn',
        door: 'open-webui',
        rule: 'haa-open-webui',
        status: 'handled',
        responder: 'hub-vm',
        createdAt: new Date(NOW - 900_000).toISOString(),
        replyState: 'collected',
        stuck: false,
      },
    ],
    subscriptions: [
      { provider: 'cursor', status: 'connected', cooldownUntil: null, accountEmail: null },
    ],
  });
  if (!status) throw new Error('sample status invalid');
  const subscriptions = buildHaaSubscriptions({
    now: NOW,
    status,
    modelAuth: {
      slug: 'hub-assistant',
      reportedAt: new Date(NOW - 10_000).toISOString(),
      stale: false,
      failoverOrder: ['cursor', 'claude', 'codex'],
      defaultModels: { cursor: 'composer-2', claude: 'claude-sonnet-4-5' },
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'cursor',
              status: 'ok',
              defaultModel: 'composer-2',
              accountEmail: 'ops@example.test',
            },
            {
              provider: 'claude',
              status: 'cooldown',
              cooldownUntil: FUTURE_COOLDOWN,
              defaultModel: 'claude-sonnet-4-5',
            },
            {
              provider: 'codex',
              status: 'signin-required',
            },
          ],
        },
      ],
    },
  });
  return {
    hubSlug: 'hub',
    status: { ok: true, data: status },
    subscriptions,
    modelAuthReportedAt: new Date(NOW - 10_000).toISOString(),
    modelAuthStale: false,
    modelAuthNotice: null,
  };
}

describe('HubAssistantView', () => {
  it('renders a full-screen Open WebUI launch button without an embedded iframe and rejects unsafe URLs', () => {
    const html = renderToStaticMarkup(
      <HubAssistantView
        initialModel={sampleModel('online')}
        chatUrl="https://hub-chat.example.test"
        pulsePublicUrl="https://hub-pulse.example.test"
        gate={{ actions: 'enabled' }}
      />,
    );
    expect(html).not.toContain('<iframe');
    expect(html).toContain('href="https://hub-chat.example.test/"');
    expect(html).toContain('Open full screen');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');

    // Unsafe URLs are stripped and fall back to the unconfigured state.
    expect(safeChatUrl('javascript:alert(1)')).toBeNull();
    expect(safeChatUrl('http://insecure.example.test')).toBeNull();
    const unsafeHtml = renderToStaticMarkup(
      <HubAssistantView
        initialModel={sampleModel('online')}
        chatUrl="javascript:alert(1)"
        gate={{ actions: 'enabled' }}
      />,
    );
    expect(unsafeHtml).not.toContain('<iframe');
    expect(unsafeHtml).not.toContain('javascript:');
  });

  it.each<AssistantAvailability>(['online', 'working', 'quota-cooldown', 'offline'])(
    'renders responder availability badge for %s',
    (availability) => {
      const html = renderToStaticMarkup(
        <HubAssistantView
          initialModel={sampleModel(availability)}
          chatUrl="https://hub-chat.example.test"
          gate={{ actions: 'enabled' }}
        />,
      );
      expect(html).toContain(`data-testid="responder-availability"`);
      expect(html).toContain(availability);
    },
  );

  it('renders responders, active/recent turns, and Release only for claimed turns', () => {
    const html = renderToStaticMarkup(
      <HubAssistantView
        initialModel={sampleModel('working')}
        chatUrl="https://hub-chat.example.test"
        gate={{ actions: 'enabled' }}
      />,
    );
    expect(html).toContain('hub-vm');
    expect(html).toContain('11111111…');
    expect(html).toContain('stuck');
    expect(html).toContain('Checking pod health');
    expect(html).toContain('aaaaaaaa…');
    // One claimed turn -> exactly one Release button.
    expect(html.match(/>Release</g)).toHaveLength(1);
  });

  it('renders Pending Approvals (Verified Session) panel with ApprovalActionCard and chat-text refusal notice (#70)', () => {
    const model = sampleModel('online');
    model.pendingApprovals = {
      ok: true,
      data: [
        {
          approvalId: 'plan:turn-9',
          targetKind: 'plan',
          targetId: 'turn-9',
          requestId: null,
          planId: 'turn-9',
          turnId: 'turn-9',
          cardId: null,
          action: 'tenant.reconcile',
          riskTier: 'medium',
          tierCode: 'T2',
          requiresConfirmationStep: false,
          scope: { tenant: 'acme', resource: 'plan:turn-9', target: 'reconcile' },
          summary: 'Reconcile gateway config for acme',
          payloadHash: 'sha256:1111222233334444',
          expiresAt: '2099-12-29T12:00:00Z',
          surfaceOrigin: 'openwebui',
          status: 'pending',
        },
      ],
    };
    const html = renderToStaticMarkup(
      <HubAssistantView
        initialModel={model}
        chatUrl="https://hub-chat.example.test"
        gate={{ actions: 'enabled' }}
        approverLabel="admin@example.test"
      />,
    );
    expect(html).toContain('Pending Approvals (Verified Session)');
    expect(html).toContain('Chat messages never approve actions');
    expect(html).toContain('data-testid="approval-card-plan:turn-9"');
    expect(html).toContain('Reconcile gateway config for acme');
    expect(html).toContain('>Approve</button>');
  });

  it('renders Panel 3 as a compact read-only AI Model Subscriptions summary linking to /models#hub-assistant', () => {
    const html = renderToStaticMarkup(
      <HubAssistantView
        initialModel={sampleModel('online')}
        chatUrl="https://hub-chat.example.test"
        gate={{ actions: 'enabled' }}
      />,
    );
    expect(html).toContain('data-testid="assistant-subscriptions-summary"');
    expect(html).toContain('data-testid="active-primary-provider"');
    expect(html).toContain('Cursor Agent');
    expect(html).toContain('data-testid="active-primary-model"');
    expect(html).toContain('composer-2');
    expect(html).toContain('data-testid="subscription-cursor"');
    expect(html).toContain('data-testid="subscription-claude"');
    expect(html).toContain('data-testid="subscription-codex"');
    expect(html).toContain('connected');
    expect(html).toContain('quota-cooldown');
    expect(html).toContain('auth-missing');
    expect(html).toContain('data-testid="active-cooldowns"');
    expect(html).toContain('data-testid="cooldown-countdown"');
    expect(html).toContain('href="/models#hub-assistant"');
    expect(html).toContain('Manage subscriptions, models &amp; failover →');
    expect(html).toContain('OAuth tokens stay strictly on the responder host or gateway');
    // Duplicated bespoke subscription management & YAML preview are gone.
    expect(html).not.toContain('failover-policy-preview');
    expect(html).not.toContain('sudo -u axle-runtime');
    expect(html).not.toContain('>Connect<');
    expect(html).not.toContain('>Disconnect<');
  });

  it('strips secrets, OAuth tokens, and prompt/reply content from untrusted upstream payloads', () => {
    const poisonedStatus = sanitizeAssistantStatus({
      enabled: true,
      availability: 'online',
      accessToken: 'SECRET_ACCESS_TOKEN_123',
      refreshToken: 'SECRET_REFRESH_TOKEN_456',
      responders: [
        {
          name: 'hub-vm',
          status: 'online',
          token: 'SECRET_RESPONDER_TOKEN_789',
        },
      ],
      turns: [
        {
          id: 'turn-1',
          status: 'acked',
          text: 'SECRET_USER_PROMPT_XYZ',
          replyBody: 'SECRET_REPLY_BODY_XYZ',
          handleHash: 'SECRET_HANDLE_HASH_XYZ',
          envelope: { text: 'SECRET_ENVELOPE_TEXT_XYZ' },
        },
      ],
      subscriptions: [
        {
          provider: 'cursor',
          status: 'connected',
          accessToken: 'SECRET_SUB_ACCESS_TOKEN',
          refreshToken: 'SECRET_SUB_REFRESH_TOKEN',
          apiKey: 'SECRET_API_KEY_000',
        },
      ],
    });
    const poisonedModelAuth = {
      slug: 'hub-assistant',
      reportedAt: new Date(NOW).toISOString(),
      stale: false,
      accessToken: 'SECRET_MA_ACCESS',
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'codex',
              status: 'ok',
              accountEmail: 'ops@example.test',
              accessToken: 'SECRET_PROVIDER_ACCESS',
              refreshToken: 'SECRET_PROVIDER_REFRESH',
              idToken: 'SECRET_PROVIDER_ID',
            },
          ],
        },
      ],
    };
    if (!poisonedStatus) throw new Error('expected sanitized status');
    const subs = buildHaaSubscriptions({
      modelAuth: poisonedModelAuth,
      status: poisonedStatus,
      now: NOW,
    });
    const html = renderToStaticMarkup(
      <HubAssistantView
        initialModel={{
          hubSlug: 'hub',
          status: { ok: true, data: poisonedStatus },
          subscriptions: subs,
          modelAuthReportedAt: new Date(NOW).toISOString(),
          modelAuthStale: false,
          modelAuthNotice: null,
        }}
        chatUrl="https://hub-chat.example.test"
        gate={{ actions: 'enabled' }}
      />,
    );
    const combined = JSON.stringify({ poisonedStatus, subs }) + html;
    for (const secret of [
      'SECRET_ACCESS_TOKEN_123',
      'SECRET_REFRESH_TOKEN_456',
      'SECRET_RESPONDER_TOKEN_789',
      'SECRET_USER_PROMPT_XYZ',
      'SECRET_REPLY_BODY_XYZ',
      'SECRET_HANDLE_HASH_XYZ',
      'SECRET_ENVELOPE_TEXT_XYZ',
      'SECRET_SUB_ACCESS_TOKEN',
      'SECRET_SUB_REFRESH_TOKEN',
      'SECRET_API_KEY_000',
      'SECRET_MA_ACCESS',
      'SECRET_PROVIDER_ACCESS',
      'SECRET_PROVIDER_REFRESH',
      'SECRET_PROVIDER_ID',
    ]) {
      expect(combined).not.toContain(secret);
    }
  });
});
