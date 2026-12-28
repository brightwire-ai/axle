/** GET /api/wiki with a mocked docs bucket: ok, empty, not found, invalid path, bucket failure. */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  files: [] as { name: string; text: string }[],
  fail: null as Error | null,
  prefixes: [] as string[],
  writes: 0,
}));

vi.mock('@/lib/objects', () => ({
  withObjectRetry: <T>(fn: () => Promise<T>) => fn(),
  getBucket: () => {
    if (state.fail) throw state.fail;
    return {
      getFiles: async ({ prefix }: { prefix: string }) => {
        state.prefixes.push(prefix);
        return [
          state.files
            .filter((f) => f.name.startsWith(prefix))
            .map((f) => ({
              name: f.name,
              metadata: {},
              download: async () => [Buffer.from(f.text)],
              save: async () => {
                state.writes++;
              },
              delete: async () => {
                state.writes++;
              },
            })),
        ];
      },
      file: () => {
        state.writes++;
        throw new Error('unexpected single-object access');
      },
    };
  },
}));

const { GET } = await import('@/app/api/wiki/route');
const get = (qs = '') => GET(new NextRequest(`http://pulse.local/api/wiki${qs}`));

beforeEach(() => {
  state.files = [
    {
      name: 'documents/wiki/index.md',
      text: '---\ntitle: Overview\n---\n# Overview\n\n<script>alert(1)</script> [c](customers.md)\n',
    },
    { name: 'documents/wiki/customers.md', text: '# Customers\n' },
  ];
  state.fail = null;
  state.prefixes = [];
  state.writes = 0;
});

describe('GET /api/wiki', () => {
  it('returns the page list and the index page as sanitized HTML', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.pages.map((p: { title: string }) => p.title)).toEqual(['Overview', 'Customers']);
    expect(body.page.path).toBe('index.md');
    expect(body.page.html).not.toContain('<script');
    expect(body.page.html).toContain('href="/wiki/customers"');
    expect(state.prefixes).toEqual(['documents/wiki/']);
    expect(state.writes).toBe(0);
  });
  it('returns a requested page', async () => {
    const body = await (await get('?page=customers.md')).json();
    expect(body.page).toMatchObject({ path: 'customers.md', title: 'Customers' });
  });
  it('answers empty when documents/wiki/ has no pages', async () => {
    state.files = [];
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'empty', pages: [] });
  });
  it('404s a page that is not published', async () => {
    const res = await get('?page=missing.md');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Wiki page not found');
  });
  it('400s invalid paths before touching the bucket', async () => {
    for (const p of [
      '../secrets.md',
      '%2Findex.md',
      'index.html',
      'a/../../b.md',
      'documents/wiki/x.json',
    ]) {
      const res = await get(`?page=${encodeURIComponent(decodeURIComponent(p))}`);
      expect(res.status, p).toBe(400);
    }
    expect(state.prefixes).toEqual([]);
  });
  it('500s with the error when the bucket read fails', async () => {
    state.fail = new Error(
      'PULSE_DOCS_BUCKET is not configured (PageForge needs the tenant docs bucket)',
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await get();
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain('PULSE_DOCS_BUCKET');
  });
});
