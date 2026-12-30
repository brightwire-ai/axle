// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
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
            'Resolves the support ticket by marking it applied. The admin note is recorded as the decision.',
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
    expect(html).toContain('Resolves the support ticket by marking it applied');
    expect(html).toContain('>Resolve</button>');
    expect(html).toContain('Note');
    expect(html).not.toContain('Confirm resolve');
    expect(html).not.toContain('Approves support ticket');
  });

  it('needs two clicks on a gated row and does not decide before Confirm', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        calls.push(body);
        return new Response(JSON.stringify({ confirmationId: `cnf_${'c'.repeat(32)}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    act(() =>
      root.render(
        <SupportApproveButton
          approval={{
            requestId: 'tkt-1',
            kind: 'support',
            slug: 'acme',
            summary: 'support request tkt-1',
            effect:
              'Resolves the support ticket by marking it applied. The admin note is recorded as the decision.',
            auditStream: 'acme',
            payloadHash: 'a'.repeat(64),
            updatedAt: '2026-12-29T12:00:00.000Z',
            requiresConfirmationStep: true,
            riskTier: 'hard-limit',
            routingReason: 'hard_limit:delete',
            scope: { slug: 'acme', resource: 'request:tkt-1', target: 'acme:support' },
          }}
        />,
      ),
    );
    const note = host.querySelector('textarea');
    expect(note).not.toBeNull();
    act(() => {
      if (!note) return;
      const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      proto?.set?.call(note, 'Reviewed the hard-limit ticket and recorded the outcome.');
      note.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const resolve = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Resolve');
    expect(resolve).toBeTruthy();
    await act(async () => {
      resolve?.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(calls).toEqual([{ id: 'tkt-1', step: 'preview' }]);
    expect(host.textContent).toContain('Confirm resolve');
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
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
