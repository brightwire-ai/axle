import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SupportApproveButton } from '../support-approve-button';
import { SupportAutoModePanel } from '../support-auto-mode';

describe('SupportApproveButton', () => {
  it('shows effect, audit stream, and scope before the click', () => {
    const html = renderToStaticMarkup(
      <SupportApproveButton
        approval={{
          requestId: 'tkt-1',
          kind: 'support',
          slug: 'acme',
          summary: 'support request tkt-1',
          effect:
            'Marks the support ticket applied after the hub admin records that the work is done.',
          auditStream: 'acme',
          payloadHash: 'a'.repeat(64),
          updatedAt: '2026-12-29T12:00:00.000Z',
          requiresConfirmationStep: true,
          riskTier: 'hard-limit',
          routingReason: 'hard_limit:delete',
          scope: { slug: 'acme', resource: 'request:tkt-1', target: 'acme:support' },
        }}
      />,
    );
    expect(html).toContain('Effect:');
    expect(html).toContain('Audit stream: acme');
    expect(html).toContain('acme:support');
    expect(html).toContain('>Approve</button>');
    expect(html).not.toContain('Confirm approve');
  });
});

describe('SupportAutoModePanel', () => {
  it('renders the current Auto mode and a toggle', () => {
    const html = renderToStaticMarkup(
      <SupportAutoModePanel
        initialResult={{
          ok: true,
          data: {
            deploymentId: 'hub',
            needsAdminAutoMode: false,
            effectiveMode: 'off',
            configured: false,
            source: 'default',
            defaultMode: 'off',
            updatedBy: null,
            updatedAt: null,
            behavior: { off: 'off', on: 'on', permissionsNote: 'note' },
          },
        }}
      />,
    );
    expect(html).toContain('Auto mode');
    expect(html).toContain('Turn Auto mode on');
    expect(html).toContain('Current: Off');
  });
});
