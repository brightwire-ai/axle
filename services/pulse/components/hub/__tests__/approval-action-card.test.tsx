// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalDetail, PendingApprovalItem } from '@/lib/hub/approvals-model';
import { ApprovalActionCard } from '../approval-action-card';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
});

function mount(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return container;
}

function makeApproval(overrides: Partial<PendingApprovalItem> = {}): PendingApprovalItem {
  return {
    approvalId: 'req:tkt-101',
    targetKind: 'request',
    targetId: 'tkt-101',
    requestId: 'tkt-101',
    planId: null,
    turnId: 'turn-1',
    cardId: 'card-1',
    action: 'support.resolve',
    riskTier: 'low',
    tierCode: 'T1',
    requiresConfirmationStep: false,
    scope: { tenant: 'acme', resource: 'request:tkt-101', target: 'support' },
    summary: 'Approve routine support disposition',
    payloadHash: 'sha256:1234567890abcdef',
    expiresAt: '2099-12-29T12:00:00Z',
    surfaceOrigin: 'control-api',
    status: 'pending',
    ...overrides,
  };
}

describe('ApprovalActionCard (#95, #70)', () => {
  it('completes 1-click approval for low-risk item and renders auditId + auto-resume status', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            ok: true,
            approvalId: 'req:tkt-101',
            decisionId: 'dec_1',
            status: 'approved',
            decidedBy: 'human:admin@example.test via pulse',
            decidedAt: '2026-12-29T12:01:00Z',
            surface: 'pulse-support',
            action: 'support.resolve',
            riskTier: 'low',
            tierCode: 'T1',
            auditId: 'aud_one_click_1',
            resume: { triggered: true, target: 'mention_queue', eventId: 'evt_77' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onResolved = vi.fn();
    const el = mount();
    await act(async () => {
      root?.render(
        createElement(ApprovalActionCard, {
          approval: makeApproval(),
          surface: 'pulse-support',
          approverLabel: 'admin@example.test',
          onResolved,
        }),
      );
    });

    expect(el.textContent).toContain('Low risk');
    expect(el.textContent).toContain('chat text never approves actions');
    const approveBtn = el.querySelector<HTMLButtonElement>('[data-testid="approval-approve-btn"]');
    expect(approveBtn?.textContent).toBe('Approve');

    await act(async () => {
      approveBtn?.click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(reqInit.body))).toEqual({
      step: 'approve',
      action: 'approve',
      surface: 'pulse-support',
      payloadHash: 'sha256:1234567890abcdef',
    });
    expect(el.textContent).toContain('aud_one_click_1');
    expect(el.textContent).toContain('Auto-resume triggered (mention_queue)');
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it('requires two-step preview -> Confirm dialog for high/human-only items', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            approvalId: 'plan:high-1',
            action: 'approve',
            actionName: 'fleet.rollout',
            riskTier: 'high',
            tierCode: 'T3_VERIFIED',
            scope: { tenant: 'acme', resource: 'plan:high-1', target: 'rollout' },
            summary: 'Roll out update',
            effect: 'Deploys production change.',
            rollback: null,
            payloadHash: 'sha256:1234567890abcdef',
            confirmationId: 'cnf_0123456789abcdef0123456789abcdef',
            expiresAt: Date.now() + 300_000,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            approvalId: 'plan:high-1',
            status: 'approved',
            decidedBy: 'human:admin@example.test via pulse',
            surface: 'pulse-chat',
            action: 'fleet.rollout',
            riskTier: 'high',
            auditId: 'aud_two_step_2',
            resume: { triggered: true, target: 'turn', eventId: 'evt_88' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const el = mount();
    await act(async () => {
      root?.render(
        createElement(ApprovalActionCard, {
          approval: makeApproval({
            approvalId: 'plan:high-1',
            action: 'fleet.rollout',
            riskTier: 'high',
            tierCode: 'T3_VERIFIED',
            requiresConfirmationStep: true,
          }),
          surface: 'pulse-chat',
        }),
      );
    });

    const approveBtn = el.querySelector<HTMLButtonElement>('[data-testid="approval-approve-btn"]');
    expect(approveBtn?.textContent).toBe('Review & Approve');

    await act(async () => {
      approveBtn?.click();
    });

    expect(el.querySelector('[data-testid="approval-confirm-dialog"]')).not.toBeNull();
    expect(el.textContent).toContain('Two-step confirmation required');

    const confirmBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="approval-confirm-submit"]',
    );
    await act(async () => {
      confirmBtn?.click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('aud_two_step_2');
    expect(el.textContent).toContain('Auto-resume triggered (turn)');
  });

  it('handles 409 duplicate and 410 expired cleanly and locks buttons', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            error: 'This approval was already decided. No duplicate action was taken.',
            code: 'duplicate_approval',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const el = mount();
    await act(async () => {
      root?.render(
        createElement(ApprovalActionCard, {
          approval: makeApproval(),
          surface: 'pulse-assistant',
        }),
      );
    });

    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="approval-approve-btn"]')?.click();
    });

    expect(el.querySelector('[data-testid="approval-error"]')?.textContent).toContain(
      'already decided',
    );
    expect(
      el.querySelector<HTMLButtonElement>('[data-testid="approval-approve-btn"]')?.disabled,
    ).toBe(true);

    // Already-expired item renders expired notice with no approve buttons.
    await act(async () => {
      root?.render(
        createElement(ApprovalActionCard, {
          approval: makeApproval({
            status: 'expired',
            expiresAt: '2020-01-01T00:00:00Z',
          }) as ApprovalDetail,
          surface: 'pulse-chat',
        }),
      );
    });
    expect(el.querySelector('[data-testid="approval-expired-notice"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="approval-approve-btn"]')).toBeNull();
  });
});
