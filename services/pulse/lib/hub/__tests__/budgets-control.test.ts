import { describe, expect, it } from 'vitest';
import { applyBudgetPolicy, loadBudgetPlan, reconcileBudgets } from '@/lib/hub/budgets-control';

const HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.sig';

function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
  const calls: { url: string; method: string; auth: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init?.method ?? 'GET', auth, body });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('budgets-control client', () => {
  it('refuses reads and writes without a human admin token', async () => {
    const readRes = await loadBudgetPlan({ humanToken: null });
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) expect(readRes.status).toBe(403);

    const writeRes = await applyBudgetPolicy(
      { humanToken: null, baseUrl: 'http://control-api.test' },
      { targetKind: 'spoke', slug: 'acme', monthlyUsd: 500 },
    );
    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) expect(writeRes.status).toBe(401);
  });

  it('posts hybrid budget policy and reconcile calls to Control API with the human bearer token', async () => {
    const { calls, fetchImpl } = mockFetch((url) => {
      if (url.endsWith('/api/llm-proxy/budgets/policy')) {
        return new Response(
          JSON.stringify({
            ok: true,
            target: { targetKind: 'agent', slug: 'hub', principalId: 'main' },
            policy: {
              monthlyUsd: 150,
              budgetDuration: '30d',
              alertPercent: 80,
              hardStop: true,
              onExhaustion: 'block',
            },
            enforcement: {
              applied: true,
              method: '/key/update',
              entity: 'hub-main',
              maxBudget: 150,
              softBudget: 120,
              budgetDuration: '30d',
            },
            gitops: { status: 'pr_opened', path: 'hub/agents-values.yaml', prNumber: 77 },
            at: '2026-10-06T12:00:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          dryRun: false,
          syncMode: 'manual',
          teams: [],
          keys: [],
          skipped: [],
          checked: 3,
          changed: 1,
          failed: 0,
          at: '2026-10-06T12:00:00Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const policyRes = await applyBudgetPolicy(
      { humanToken: HUMAN_TOKEN, baseUrl: 'http://control-api.test', fetchImpl },
      {
        targetKind: 'agent',
        slug: 'hub',
        principalId: 'main',
        monthlyUsd: 150,
        alertPercent: 80,
        onExhaustion: 'block',
      },
    );
    expect(policyRes.ok).toBe(true);
    if (policyRes.ok) {
      expect(policyRes.data.enforcement.entity).toBe('hub-main');
      expect(policyRes.data.gitops.prNumber).toBe(77);
    }

    const recRes = await reconcileBudgets(
      { humanToken: HUMAN_TOKEN, baseUrl: 'http://control-api.test', fetchImpl },
      { dryRun: false },
    );
    expect(recRes.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'http://control-api.test/api/llm-proxy/budgets/policy',
      auth: `Bearer ${HUMAN_TOKEN}`,
    });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: 'http://control-api.test/api/llm-proxy/budgets/reconcile',
      auth: `Bearer ${HUMAN_TOKEN}`,
    });
  });
});
