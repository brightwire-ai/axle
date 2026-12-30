import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideApproval } from '../approvals';

const HUMAN = 'human-token';
const CNF = `cnf_${'a'.repeat(32)}`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('decideApproval confirmation step', () => {
  it('one call never accepts a confirmation, including a T3 request', async () => {
    vi.stubEnv('CONTROL_API_URL', 'https://control.example.test');
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        calls.push(path);
        if (path === '/api/hub/approvals/req%3Ar1/approve') {
          return new Response(
            JSON.stringify({
              error: 'confirmation required',
              confirmationId: CNF,
              confirmationUrl: `/confirm?id=${CNF}`,
            }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
      }),
    );
    const result = await decideApproval(
      'req:r1',
      'approve',
      { payloadHash: 'abc' },
      { humanToken: HUMAN },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.details?.confirmationId).toBe(CNF);
    }
    expect(calls).toEqual(['/api/hub/approvals/req%3Ar1/approve']);
    expect(calls.some((path) => path.includes('/accept'))).toBe(false);
  });
});
