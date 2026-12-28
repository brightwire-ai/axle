import { describe, expect, it, vi } from 'vitest';
import { ControlApiClient, ControlApiError, PENDING_ACTIONS } from '../control-api';

function client(fetchImpl: typeof fetch, token = 'axt_sample_token') {
  return new ControlApiClient({
    baseUrl: 'http://control-api.test:8080/',
    slug: 'sample',
    token,
    fetchImpl,
  });
}

describe('ControlApiClient', () => {
  it('calls tenant-scoped routes with the bearer token', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('http://control-api.test:8080/api/tenants/sample/audit?limit=5');
      // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
      expect((init?.headers as Record<string, string>).authorization).toBe(
        'Bearer axt_sample_token',
      );
      return new Response(JSON.stringify([{ event: 'directive.done' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const events = await client(fetchImpl).listAudit({ limit: 5 });
    expect(events).toEqual([{ event: 'directive.done' }]);
  });

  it('posts requests with the PRD 12.1 kinds only', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        kind: 'budget',
        summary: 'raise to 200',
        payload: { monthlyUsd: 200 },
      });
      return new Response(JSON.stringify({ id: 'r1', status: 'open', ...body }), { status: 201 });
    }) as unknown as typeof fetch;
    const r = await client(fetchImpl).createRequest({
      kind: 'budget',
      summary: '  raise to 200 ',
      payload: { monthlyUsd: 200 },
    });
    expect(r.status).toBe('open');
    await expect(
      client(fetchImpl).createRequest({ kind: 'restart' as never, summary: 'x' }),
    ).rejects.toBeInstanceOf(ControlApiError);
  });

  it('surfaces upstream errors without the token', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }),
    ) as unknown as typeof fetch;
    const err = await client(fetchImpl)
      .getTenant()
      .catch((e) => e);
    expect(err).toBeInstanceOf(ControlApiError);
    expect(err.status).toBe(403);
    expect(err.message).toBe('forbidden');
    expect(JSON.stringify(err)).not.toContain('axt_sample_token');
  });

  it('refuses to call without a token', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const c = client(fetchImpl, '');
    expect(c.configured).toBe(false);
    await expect(c.getTenant()).rejects.toMatchObject({ status: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('names every former in-cluster write as a pending Control API action', () => {
    expect(Object.keys(PENDING_ACTIONS).sort()).toEqual([
      'gateway.restart',
      'integration.enable',
      'models.change',
      'secrets.manage',
    ]);
    const p = ControlApiClient.pending('models.change');
    expect(p.pending).toBe(true);
    expect(p.message).toMatch(/Coming via the Control API/);
  });
});

describe('site-review inventory waits longer than the default 10 s', () => {
  it('does not abort a 20 s inventory answer', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            const t = setTimeout(
              () =>
                resolve(
                  new Response(JSON.stringify({ rows: [] }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  }),
                ),
              20_000,
            );
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      );
      const p = client(fetchImpl as unknown as typeof fetch).getSiteReviewInventory([]);
      await vi.advanceTimersByTimeAsync(20_000);
      const inv = await p;
      expect(inv.rows).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
