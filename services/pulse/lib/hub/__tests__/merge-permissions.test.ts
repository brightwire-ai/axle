import { describe, expect, it } from 'vitest';
import { loadMergePermissions, proposeMergePermissionsPr } from '../merge-permissions';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';

describe('loadMergePermissions (AX13)', () => {
  it('reads GET /api/hub/merge-permissions with the human token and surfaces stale + protectedPaths', async () => {
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: String((init?.headers as Record<string, string> | undefined)?.authorization || ''),
      });
      return json(
        {
          columns: [{ id: 'class_a', label: 'Class A / green' }],
          rows: [
            {
              id: 'assistant_unattended',
              label: 'Hub admin assistant (unattended)',
              cells: {
                class_a: {
                  mode: 'plan',
                  label: 'Plan + human approve',
                  enforcement: 'enforced',
                  locked: false,
                  source: { file: 'policies/hub-admin.yaml', symbol: 'assistant_merge.class_a' },
                },
              },
            },
          ],
          protectedPaths: ['.github/workflows/**', 'kit/**'],
          resolvedSha: 'sha256:resolved-abc',
          mergeClassesSha: 'mc-commit-1',
          kitVersion: '1.0.0',
          securityFloorVersion: 'v1',
          stale: true,
          readAt: '2026-12-10T18:00:00.000Z',
          sources: {
            mergeClassesPath: 'policies/merge-classes.yaml',
            adminPolicyPath: 'policies/hub-admin.yaml',
            serverRule: 'services/control-api/src/repomerge.js#assertCanMerge',
          },
        },
        200,
      );
    }) as unknown as typeof fetch;

    const res = await loadMergePermissions({
      baseUrl: 'https://control.example.test',
      humanToken: HUMAN,
      fetchImpl,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(calls[0]?.url).toBe('https://control.example.test/api/hub/merge-permissions');
    expect(calls[0]?.auth).toBe(`Bearer ${HUMAN}`);
    expect(res.data.stale).toBe(true);
    expect(res.data.resolvedSha).toBe('sha256:resolved-abc');
    expect(res.data.protectedPaths).toEqual(['.github/workflows/**', 'kit/**']);
  });

  it('returns an inline notice when no human token is present (human-only route)', async () => {
    const res = await loadMergePermissions({
      baseUrl: 'https://control.example.test',
      token: 'axh_pulse_service',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(401);
  });
});

describe('proposeMergePermissionsPr (AX13 v2)', () => {
  it('posts to POST /api/hub/merge-permissions/propose-pr with human token and returns draft PR metadata', async () => {
    const calls: { url: string; method: string; auth: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: String(init?.method || 'GET'),
        auth: String((init?.headers as Record<string, string> | undefined)?.authorization || ''),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return json(
        {
          pr: {
            number: 42,
            url: 'https://github.com/example-org/example-fleet/pull/42',
            branch: 'policy/merge-permissions-20261211',
            draft: true,
            reused: false,
          },
          before: { class_a: 'never', class_b: 'never' },
          pending: { class_a: 'plan', class_b: 'plan_own' },
          resolvedSha: 'sha256:before',
          proposedResolvedSha: 'sha256:after',
        },
        200,
      );
    }) as unknown as typeof fetch;

    const res = await proposeMergePermissionsPr(
      { baseUrl: 'https://control.example.test', humanToken: HUMAN, fetchImpl },
      { class_a: 'plan', class_b: 'plan_own', reason: 'Pilot rollout' },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(calls[0]?.url).toBe('https://control.example.test/api/hub/merge-permissions/propose-pr');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.auth).toBe(`Bearer ${HUMAN}`);
    expect(calls[0]?.body).toEqual({
      class_a: 'plan',
      class_b: 'plan_own',
      reason: 'Pilot rollout',
    });
    expect(res.data.pr.draft).toBe(true);
    expect(res.data.pr.number).toBe(42);
  });

  it('refuses without a human token (human-only write)', async () => {
    const res = await proposeMergePermissionsPr(
      { baseUrl: 'https://control.example.test', humanToken: null },
      { class_a: 'plan', class_b: 'plan_own' },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.status).toBe(401);
  });
});
