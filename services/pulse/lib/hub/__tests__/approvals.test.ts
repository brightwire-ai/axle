import { describe, expect, it } from 'vitest';
import {
  executeApprovalDecision,
  formatExpiryCountdown,
  isValidApprovalId,
  loadApprovalById,
  loadPendingApprovals,
  normalizePendingApproval,
  normalizeRiskTier,
  previewApprovalDecision,
  requiresTwoStepConfirmation,
} from '../approvals';
import { json } from './fixtures';

const HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.sig';
const CONFIRM_ID = 'cnf_0123456789abcdef0123456789abcdef';

function sampleApproval(overrides: Record<string, unknown> = {}) {
  return {
    approvalId: 'req:11111111-2222-3333-4444-555555555555',
    targetKind: 'request',
    targetId: '11111111-2222-3333-4444-555555555555',
    requestId: '11111111-2222-3333-4444-555555555555',
    action: 'support.resolve',
    riskTier: 'low',
    tierCode: 'T1',
    requiresConfirmationStep: false,
    scope: { tenant: 'acme', resource: 'request:11111111', target: 'support' },
    summary: 'Approve routine support disposition',
    effect: 'Marks support ticket approved and resumes agent.',
    payloadHash: 'sha256:abcdef0123456789',
    status: 'pending',
    expiresAt: '2099-12-29T12:00:00Z',
    surfaceOrigin: 'control-api',
    ...overrides,
  };
}

describe('approvals normalizers and fail-closed risk tiers (#95, #70)', () => {
  it('defaults unknown, missing, or malformed risk tiers to human-only with mandatory two-step confirmation', () => {
    expect(normalizeRiskTier('low')).toBe('low');
    expect(normalizeRiskTier('T1')).toBe('low');
    expect(normalizeRiskTier('medium')).toBe('medium');
    expect(normalizeRiskTier('T2')).toBe('medium');
    expect(normalizeRiskTier('high')).toBe('high');
    expect(normalizeRiskTier('T3_VERIFIED')).toBe('high');
    expect(normalizeRiskTier('human-only')).toBe('human-only');
    expect(normalizeRiskTier('T3_ATTENDED')).toBe('human-only');

    // Fail-closed defaults
    expect(normalizeRiskTier('unknown-tier')).toBe('human-only');
    expect(normalizeRiskTier('')).toBe('human-only');
    expect(normalizeRiskTier(undefined)).toBe('human-only');
    expect(normalizeRiskTier(null)).toBe('human-only');

    expect(requiresTwoStepConfirmation('low', false)).toBe(false);
    expect(requiresTwoStepConfirmation('medium', false)).toBe(false);
    expect(requiresTwoStepConfirmation('low', true)).toBe(true);
    expect(requiresTwoStepConfirmation('high', false)).toBe(true);
    expect(requiresTwoStepConfirmation('human-only', false)).toBe(true);

    const normalizedUnknown = normalizePendingApproval(
      sampleApproval({ riskTier: 'mystery', requiresConfirmationStep: false }),
    );
    expect(normalizedUnknown?.riskTier).toBe('human-only');
    expect(normalizedUnknown?.requiresConfirmationStep).toBe(true);
  });

  it('validates composite approval IDs and rejects traversal/malformed IDs', () => {
    expect(isValidApprovalId('plan:abc-123')).toBe(true);
    expect(isValidApprovalId('req:11111111-2222-3333-4444-555555555555')).toBe(true);
    expect(isValidApprovalId('apr_deadbeef')).toBe(true);
    expect(isValidApprovalId('../etc/passwd')).toBe(false);
    expect(isValidApprovalId('req:a/b')).toBe(false);
    expect(isValidApprovalId('req:a?b=1')).toBe(false);
    expect(isValidApprovalId('')).toBe(false);
  });

  it('formats expiry countdowns accurately', () => {
    const now = Date.parse('2026-12-29T12:00:00Z');
    expect(formatExpiryCountdown('2026-12-29T11:59:00Z', now)).toEqual({
      label: 'Expired',
      expired: true,
    });
    expect(formatExpiryCountdown('2026-12-29T12:00:45Z', now)).toEqual({
      label: '45s left',
      expired: false,
    });
    expect(formatExpiryCountdown('2026-12-29T12:15:00Z', now)).toEqual({
      label: '15m left',
      expired: false,
    });
    expect(formatExpiryCountdown('2026-12-29T14:30:00Z', now)).toEqual({
      label: '2h 30m left',
      expired: false,
    });
  });
});

describe('loadPendingApprovals and loadApprovalById', () => {
  it('requires humanToken (never falls back to service token) and deduplicates normalized items', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return json({ approvals: [] });
    }) as unknown as typeof fetch;

    const noHuman = await loadPendingApprovals({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_service',
      humanToken: null,
      fetchImpl,
    });
    expect(noHuman).toMatchObject({ ok: false, status: 401 });
    expect(called).toBe(false);

    const okFetch = (async (url: string, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)?.authorization).toBe(
        `Bearer ${HUMAN_TOKEN}`,
      );
      const u = new URL(url);
      if (u.pathname === '/api/hub/approvals') {
        return json({
          approvals: [
            sampleApproval({ secretPrompt: 'NEVER_LEAK' }),
            sampleApproval(), // duplicate id
          ],
        });
      }
      if (u.pathname.startsWith('/api/hub/approvals/')) {
        return json(sampleApproval({ auditId: 'aud_1', rawBody: 'NEVER_LEAK' }));
      }
      return json({}, 404);
    }) as unknown as typeof fetch;

    const list = await loadPendingApprovals({
      baseUrl: 'http://control-api:8080',
      humanToken: HUMAN_TOKEN,
      fetchImpl: okFetch,
    });
    expect(list.ok).toBe(true);
    if (!list.ok) throw new Error(list.notice);
    expect(list.data).toHaveLength(1);
    expect(JSON.stringify(list.data)).not.toContain('NEVER_LEAK');

    const detail = await loadApprovalById(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl: okFetch },
      'req:11111111-2222-3333-4444-555555555555',
    );
    expect(detail.ok).toBe(true);
    if (!detail.ok) throw new Error(detail.notice);
    expect(detail.data.effect).toContain('resumes agent');
    expect(JSON.stringify(detail.data)).not.toContain('NEVER_LEAK');
  });
});

describe('executeApprovalDecision and previewApprovalDecision', () => {
  it('executes 1-click approve for low-risk approval and returns auditId + auto-resume status', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ method: init?.method ?? 'GET', path: u.pathname, body });
      if (init?.method === 'POST' && u.pathname.endsWith('/approve')) {
        return json({
          ok: true,
          approvalId: 'req:11111111-2222-3333-4444-555555555555',
          decisionId: 'dec_1',
          status: 'approved',
          decidedBy: 'human:admin@example.test via pulse',
          decidedAt: '2026-12-29T12:01:00Z',
          surface: 'pulse-support',
          action: 'support.resolve',
          riskTier: 'low',
          tierCode: 'T1',
          auditId: 'aud_999',
          resume: { triggered: true, target: 'mention_queue', eventId: 'evt_42' },
        });
      }
      return json(sampleApproval());
    }) as unknown as typeof fetch;

    const res = await executeApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl },
      {
        id: 'req:11111111-2222-3333-4444-555555555555',
        action: 'approve',
        surface: 'pulse-support',
        payloadHash: 'sha256:abcdef0123456789',
      },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.notice);
    expect(res.data.auditId).toBe('aud_999');
    expect(res.data.resume).toEqual({
      triggered: true,
      target: 'mention_queue',
      eventId: 'evt_42',
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/hub/approvals/req%3A11111111-2222-3333-4444-555555555555',
      'POST /api/hub/approvals/req%3A11111111-2222-3333-4444-555555555555/approve',
    ]);
  });

  it('refuses 1-click approve without confirmationId for high/human-only/unknown tiers, and completes 2-step preview->accept->approve', async () => {
    const highApproval = sampleApproval({
      approvalId: 'plan:high-1',
      requestId: null,
      planId: 'high-1',
      action: 'fleet.rollout',
      riskTier: 'high',
      tierCode: 'T3_VERIFIED',
      requiresConfirmationStep: true,
    });
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      calls.push(`${init?.method ?? 'GET'} ${u.pathname}`);
      if (u.pathname === '/api/hub/approvals/plan%3Ahigh-1') return json(highApproval);
      if (u.pathname === '/api/confirmations') {
        return json({ id: CONFIRM_ID, expiresAt: Date.now() + 300_000 });
      }
      if (u.pathname === `/api/confirmations/${CONFIRM_ID}/accept`) return json({ ok: true });
      if (u.pathname === '/api/hub/approvals/plan%3Ahigh-1/approve') {
        return json({
          ok: true,
          approvalId: 'plan:high-1',
          status: 'approved',
          decidedBy: 'human:admin@example.test via pulse',
          surface: 'pulse-chat',
          action: 'fleet.rollout',
          riskTier: 'high',
          auditId: 'aud_high_1',
          resume: { triggered: true, target: 'turn', eventId: 'evt_turn_1' },
        });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    // Attempting 1-click approve without confirmationId fails closed (403).
    const refused = await executeApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl },
      {
        id: 'plan:high-1',
        action: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:abcdef0123456789',
      },
    );
    expect(refused).toMatchObject({ ok: false, status: 403, code: 'confirmation_required' });
    expect(calls).toEqual(['GET /api/hub/approvals/plan%3Ahigh-1']);

    calls.length = 0;
    const preview = await previewApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl },
      { id: 'plan:high-1', action: 'approve', payloadHash: 'sha256:abcdef0123456789' },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error(preview.notice);
    expect(preview.data.confirmationId).toBe(CONFIRM_ID);

    const confirmed = await executeApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl },
      {
        id: 'plan:high-1',
        action: 'approve',
        surface: 'pulse-chat',
        payloadHash: 'sha256:abcdef0123456789',
        confirmationId: CONFIRM_ID,
        note: 'Verified rollout window',
      },
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) throw new Error(confirmed.notice);
    expect(confirmed.data.auditId).toBe('aud_high_1');
    expect(calls).toEqual([
      'GET /api/hub/approvals/plan%3Ahigh-1',
      'POST /api/confirmations',
      'GET /api/hub/approvals/plan%3Ahigh-1',
      `POST /api/confirmations/${CONFIRM_ID}/accept`,
      'POST /api/hub/approvals/plan%3Ahigh-1/approve',
    ]);
  });

  it('surfaces 409 duplicate/already-decided and 410 expired cleanly', async () => {
    const dupFetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return json({ error: 'already decided', code: 'duplicate_approval' }, 409);
      }
      return json(sampleApproval());
    }) as unknown as typeof fetch;

    const dup = await executeApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl: dupFetch },
      {
        id: 'req:11111111-2222-3333-4444-555555555555',
        action: 'approve',
        surface: 'pulse-support',
        payloadHash: 'sha256:abcdef0123456789',
      },
    );
    expect(dup).toMatchObject({ ok: false, status: 409, code: 'duplicate_approval' });
    expect(!dup.ok && dup.notice).toMatch(/already decided/i);

    const expFetch = (async () =>
      json(
        sampleApproval({ status: 'expired', expiresAt: '2020-01-01T00:00:00Z' }),
      )) as unknown as typeof fetch;

    const exp = await executeApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl: expFetch },
      {
        id: 'req:11111111-2222-3333-4444-555555555555',
        action: 'approve',
        surface: 'pulse-support',
        payloadHash: 'sha256:abcdef0123456789',
      },
    );
    expect(exp).toMatchObject({ ok: false, status: 410, code: 'approval_expired' });
    expect(!exp.ok && exp.notice).toMatch(/expired/i);
  });

  it('sends plan.approve with planId for plan confirmations and normalizes string scopes defensively', async () => {
    let confirmPayload: Record<string, unknown> | null = null;
    const planFetch = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === '/api/confirmations') {
        confirmPayload = JSON.parse(String(init?.body || '{}'));
        return json({ id: CONFIRM_ID, expiresAt: Date.now() + 300_000 });
      }
      return json(
        sampleApproval({
          approvalId: 'plan:plan-99',
          targetKind: 'plan',
          targetId: 'plan-99',
          requestId: null,
          planId: 'plan-99',
          riskTier: 'high',
          tierCode: 'T3_VERIFIED',
          requiresConfirmationStep: true,
          scope: 'ns/dep',
        }),
      );
    }) as unknown as typeof fetch;

    const preview = await previewApprovalDecision(
      { baseUrl: 'http://control-api:8080', humanToken: HUMAN_TOKEN, fetchImpl: planFetch },
      { id: 'plan:plan-99', action: 'approve', payloadHash: 'sha256:abcdef0123456789' },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error(preview.notice);
    expect(confirmPayload).toEqual({
      action: 'plan.approve',
      planId: 'plan-99',
      approvalId: 'plan:plan-99',
    });
    expect(preview.data.scope.target).toBe('ns/dep');
  });
});
