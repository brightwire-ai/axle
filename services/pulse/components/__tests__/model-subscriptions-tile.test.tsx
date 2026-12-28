/** MS04b: the spoke "Model subscriptions" tile with actions for the spoke's own pulse-admins. */

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { directiveView, type ModelAuthTenant, spokeTile } from '@/lib/model-auth';
import { PHISHING_WARNING } from '../model-auth-device-code';
import { ModelSubscriptionsTile, SpokeActionProgress } from '../model-subscriptions-tile';

const NOW = Date.parse('2026-10-08T12:00:00Z');
const REPORT: ModelAuthTenant = {
  slug: 'sample',
  reportedAt: '2026-10-08T11:55:00Z',
  stale: false,
  agents: [
    {
      agentId: 'main',
      providers: [
        { provider: 'openai-codex', status: 'ok', accountEmail: 'owner@sample.example' },
        { provider: 'xai', status: 'expired' },
      ],
    },
  ],
};
// Words tenant users should never read on this tile.
const JARGON = /directive|gateway|sidecar|control api|oauth|lane/i;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ');

describe('ModelSubscriptionsTile for a pulse-admin', () => {
  it('shows the account email and Sign in again / Sign out / Refresh per provider, in plain words', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: spokeTile(REPORT, NOW, { admin: true }) }),
    );
    expect(html).toContain('Account: owner@sample.example');
    expect(html).toContain('Connect your ChatGPT or SuperGrok subscription.');
    expect(html).toContain(
      'Your assistant uses your subscription first and falls back to Brightwire&#x27;s pay-as-you-go models when it&#x27;s used up.',
    );
    expect(html.match(/>Sign in again<\/button>/g)).toHaveLength(2);
    expect(html.match(/>Sign out<\/button>/g)).toHaveLength(2);
    expect(html.match(/>Refresh<\/button>/g)).toHaveLength(2);
    expect(html).toContain('Sign-in needed. Sign in again to keep using your subscription.');
    expect(text(html)).not.toMatch(JARGON);
  });
  it('offers Sign in (no Sign out) for a provider that is not connected', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, {
        tile: spokeTile({ ...REPORT, agents: [] }, NOW, { admin: true }),
      }),
    );
    expect(html.match(/>Sign in<\/button>/g)).toHaveLength(2);
    expect(html).not.toContain('>Sign out</button>');
    expect(html).toContain('not connected');
  });
  it('stays read-only for viewers: no buttons, no email', () => {
    const html = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: spokeTile(REPORT, NOW) }),
    );
    expect(html).not.toContain('<button');
    expect(html).not.toContain('@');
    expect(html).toContain('Sign-in needed. Ask your Pulse admin to sign in again.');
  });
});

describe('SpokeActionProgress', () => {
  it('shows the device code with the phishing warning while it runs', () => {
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
    const html = renderToStaticMarkup(createElement(SpokeActionProgress, { view, kind: 'openai' }));
    expect(PHISHING_WARNING).toBe(
      "Only enter this code on the provider's own sign-in page. Brightwire will never ask you for it.",
    );
    expect(html).toContain(PHISHING_WARNING.replace("'", '&#x27;'));
    expect(html).toContain('>ABCD-1234</code>');
    expect(html).toContain(
      'href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer"',
    );
    expect(html).toContain('Code expires in');
    // A link to any other host is never shown.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const evil = directiveView({
      id: 'd1',
      type: 'model-auth-login',
      status: 'dispatched',
      progress: {
        stage: 'device-code',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://openai.com.evil.example/device',
      },
    })!;
    expect(
      renderToStaticMarkup(createElement(SpokeActionProgress, { view: evil, kind: 'openai' })),
    ).not.toContain('<a ');
  });
  it('says done, signed out, cancelled and failed in plain words', () => {
    const render = (d: Record<string, unknown>, kind: 'openai' | 'xai' = 'openai') =>
      text(
        renderToStaticMarkup(
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          createElement(SpokeActionProgress, { view: directiveView({ id: 'd1', ...d })!, kind }),
        ),
      );
    expect(
      render({
        type: 'model-auth-login',
        status: 'done',
        result: { status: 'ok', accountEmail: 'owner@sample.example' },
      }),
    ).toContain(
      'Connected as owner@sample.example. Your assistant now uses your ChatGPT subscription first.',
    );
    expect(render({ type: 'model-auth-logout', status: 'done', result: {} }, 'xai')).toContain(
      'Signed out of SuperGrok.',
    );
    expect(
      render({
        type: 'model-auth-login',
        status: 'failed',
        result: { error: 'cancelled', cancelled: true },
      }),
    ).toContain('Cancelled.');
    expect(render({ type: 'model-auth-login', status: 'timed-out' })).toContain(
      'That did not work: The sign-in timed out before it finished.',
    );
    expect(
      render({ type: 'model-auth-login', status: 'dispatched', progress: { stage: 'starting' } }),
    ).toContain('Getting a sign-in code');
    for (const stage of ['starting', 'waiting', 'saving'])
      expect(
        render({ type: 'model-auth-login', status: 'dispatched', progress: { stage } }),
      ).not.toMatch(JARGON);
  });
});

describe('ModelSubscriptionsTile load errors (2026-10-08)', () => {
  it('shows a visible error to admins instead of hiding, and stays hidden for viewers', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ModelSubscriptionsTile } = await import('@/components/model-subscriptions-tile');
    const admin = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: null, loadError: 'HTTP 502', isAdmin: true }),
    );
    expect(admin).toContain('AI model subscriptions');
    expect(admin).toContain('could not be loaded');
    const viewer = renderToStaticMarkup(
      createElement(ModelSubscriptionsTile, { tile: null, loadError: 'HTTP 502', isAdmin: false }),
    );
    expect(viewer).toBe('');
  });
});
