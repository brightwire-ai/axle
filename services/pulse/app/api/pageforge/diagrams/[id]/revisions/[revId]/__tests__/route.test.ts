import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authz = vi.hoisted(() => ({ authorizePageforge: vi.fn() }));
vi.mock('@/lib/pageforge/authz', () => ({
  authorizePageforge: authz.authorizePageforge,
  pageforgeErrorResponse: (err: unknown) =>
    new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}));

const store = vi.hoisted(() => ({ readRevisionBlob: vi.fn() }));
vi.mock('@/lib/pageforge/store', () => ({
  getPageforgeStore: () => store,
  PageforgeError: class PageforgeError extends Error {},
}));

import { GET } from '../route';

function ctx(id = 'diag-one', revId = 'rev-one') {
  return { params: Promise.resolve({ id, revId }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  authz.authorizePageforge.mockResolvedValue({ id: 'user-1', label: 'user-1' });
});

describe('GET /api/pageforge/diagrams/[id]/revisions/[revId]', () => {
  it('serves diagram XML with nosniff, a sandbox CSP, and attachment disposition', async () => {
    store.readRevisionBlob.mockResolvedValue(Buffer.from('<mxfile/>'));
    const res = await GET(
      new NextRequest(
        'http://pulse.test/api/pageforge/diagrams/diag-one/revisions/rev-one?format=drawio&download=0',
      ),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
  });

  it('keeps PNG inline when download=0 and still sends nosniff plus a sandbox CSP', async () => {
    store.readRevisionBlob.mockResolvedValue(Buffer.from('png'));
    const res = await GET(
      new NextRequest(
        'http://pulse.test/api/pageforge/diagrams/diag-one/revisions/rev-one?format=png&download=0',
      ),
      ctx(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(res.headers.get('content-disposition')).toMatch(/^inline;/);
  });
});
