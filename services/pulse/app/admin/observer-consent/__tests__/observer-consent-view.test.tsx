import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ObserverConsentView } from '../observer-consent-view';

describe('ObserverConsentView', () => {
  it('blocks testbed:verify on production hubs and renders Approve & Connect / Deny controls', () => {
    const prodHtml = renderToStaticMarkup(
      createElement(ObserverConsentView, {
        consumerCallback: 'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
        consumerOrigin: 'https://pulse.maint.example',
        state: 'state_12345678',
        initialLabel: 'Maintainer Read-Only',
        requestedScopes: ['tenants:read', 'testbed:verify'],
        deploymentTier: 'production',
        testbedVerifyEnabled: false,
        handoffEnabled: false,
      }),
    );
    expect(prodHtml).toContain('Authorize Axle Observer Access');
    expect(prodHtml).toContain('https://pulse.maint.example');
    expect(prodHtml).toContain('Blocked on production hubs');
    expect(prodHtml).toContain('Approve &amp; Connect');
    expect(prodHtml).toContain('Deny');

    const testbedHtml = renderToStaticMarkup(
      createElement(ObserverConsentView, {
        consumerCallback: 'https://pulse.maint.example/api/admin/integrations/remote-mcp/callback',
        consumerOrigin: 'https://pulse.maint.example',
        state: 'state_12345678',
        initialLabel: 'Testbed Verifier',
        requestedScopes: [
          'tenants:read',
          'testbed:verify',
          'repos:workflow-dispatch',
          'repos:write',
        ],
        deploymentTier: 'testbed',
        testbedVerifyEnabled: true,
        allowWorkflowDispatch: true,
        allowRepoWrites: true,
        handoffEnabled: true,
      }),
    );
    expect(testbedHtml).toContain('testbed');
    expect(testbedHtml).toContain('repos:workflow-dispatch');
    expect(testbedHtml).toContain('repos:write');
    expect(testbedHtml).not.toContain('Blocked on production hubs');
  });
});
