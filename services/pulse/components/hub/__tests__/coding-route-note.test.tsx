import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { codingRouteView } from '@/lib/model-auth';
import { CodingRouteNote } from '../model-auth-view';

describe('coding route notice', () => {
  it('names the subscription a healthy coding job uses', () => {
    const html = renderToStaticMarkup(
      createElement(CodingRouteNote, {
        target: 'spoke-a',
        route: codingRouteView({
          route: 'subscription',
          model: 'openai/gpt-5.6-terra',
          apiCharge: false,
          reason: 'healthy',
          notices: [],
        }),
      }),
    );
    expect(html).toContain('data-coding-route="spoke-a"');
    expect(html).toContain('openai/gpt-5.6-terra');
    expect(html).not.toContain('API charges');
  });

  it('says when the harness cannot use the subscription and the existing alias can bill the API', () => {
    const html = renderToStaticMarkup(
      createElement(CodingRouteNote, {
        target: 'spoke-a',
        route: codingRouteView({
          route: 'litellm',
          model: 'coder',
          apiCharge: true,
          reason: 'exhausted',
          notices: [
            'Subscription quota is exhausted, so a coding job cannot use the subscription. The existing coder alias can incur API charges.',
          ],
        }),
      }),
    );
    expect(html).toContain('data-coding-route-reason="fallback"');
    expect(html).toContain('cannot use the subscription');
    expect(html).toContain('can incur API charges');
    expect(codingRouteView(null)).toBeNull();
    expect(codingRouteView({ route: 'nope' })).toBeNull();
  });

  it('keeps the capabilities-missing reason and shows its notice', () => {
    const route = codingRouteView({
      route: 'litellm',
      model: 'coder',
      apiCharge: true,
      reason: 'capabilities-missing',
      notices: [
        "This gateway's sidecar did not report its capabilities, so a coding job cannot use the subscription. The existing coder alias can incur API charges.",
      ],
    });
    expect(route?.reason).toBe('capabilities-missing');
    const html = renderToStaticMarkup(createElement(CodingRouteNote, { target: 'spoke-a', route }));
    expect(html).toContain('data-coding-route-reason="fallback"');
    expect(html).toContain('did not report its capabilities');
    expect(html).toContain('can incur API charges');
  });
});
