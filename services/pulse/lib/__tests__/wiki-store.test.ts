import { describe, expect, it } from 'vitest';
import { loadWiki, MAX_PAGE_BYTES, type WikiBucket, type WikiFile } from '../wiki/store';

function file(name: string, text: string, metadata: WikiFile['metadata'] = {}): WikiFile {
  return { name, metadata, download: async () => [Buffer.from(text, 'utf-8')] };
}

function bucket(files: WikiFile[], calls: string[] = []): WikiBucket {
  return {
    getFiles: async ({ prefix }) => {
      calls.push(prefix);
      return [files.filter((f) => f.name.startsWith(prefix))];
    },
  };
}

const PUBLISHED = [
  file('documents/wiki/_category_.json', '{}'),
  file('documents/wiki/README.md', '# Spoke wiki — style guide'),
  file(
    'documents/wiki/people.md',
    '---\ntitle: People & decisions\nsidebar_position: 8\n---\n# People\n',
  ),
  file(
    'documents/wiki/customers.md',
    '---\ntitle: Customers & pipeline\nsidebar_position: 3\n---\n# Customers\nSee [people](people.md).\n',
  ),
  file(
    'documents/wiki/index.md',
    '---\ntitle: Overview & priorities\nsidebar_position: 1\n---\n# Example — state of the spoke\n\nSee [customers](customers.md).\n',
    { updated: '2026-10-07T12:00:00Z' },
  ),
  file('documents/wiki/sales/pricing.md', '# Pricing\n\nBack to [overview](../index.md).\n'),
  file('documents/wiki/notes.txt', 'not a page'),
  file('documents/other/index.md', '# Not the wiki'),
];

describe('loadWiki (mocked bucket)', () => {
  it('lists .md pages under documents/wiki/ only, index first, then sidebar order, folders after the root', async () => {
    const calls: string[] = [];
    const res = await loadWiki(undefined, bucket(PUBLISHED, calls));
    expect(calls).toEqual(['documents/wiki/']);
    expect(res.status).toBe('ok');
    if (res.status !== 'ok') return;
    expect(res.pages.map((p) => [p.path, p.title, p.folder, p.href])).toEqual([
      ['index.md', 'Overview & priorities', '', '/wiki'],
      ['customers.md', 'Customers & pipeline', '', '/wiki/customers'],
      ['people.md', 'People & decisions', '', '/wiki/people'],
      ['sales/pricing.md', 'Pricing', 'sales', '/wiki/sales/pricing'],
    ]);
    expect(res.page.path).toBe('index.md');
    expect(res.page.updated).toBe('2026-10-07T12:00:00Z');
    expect(res.page.html).toContain('<a href="/wiki/customers">customers</a>');
    expect(JSON.stringify(res)).not.toContain('style guide');
  });
  it('renders a requested page, nested links resolved', async () => {
    const res = await loadWiki('sales/pricing.md', bucket(PUBLISHED));
    expect(res.status).toBe('ok');
    if (res.status === 'ok') expect(res.page.html).toContain('<a href="/wiki">overview</a>');
  });
  it('falls back to the first page when there is no index.md', async () => {
    const res = await loadWiki(
      undefined,
      bucket([file('documents/wiki/b.md', '# B'), file('documents/wiki/a.md', '# A')]),
    );
    expect(res.status === 'ok' && res.page.path).toBe('a.md');
  });
  it('is empty when nothing is published (or only non-pages)', async () => {
    expect(await loadWiki(undefined, bucket([]))).toEqual({ status: 'empty', pages: [] });
    expect(
      await loadWiki(
        undefined,
        bucket([
          file('documents/wiki/_category_.json', '{}'),
          file('documents/wiki/README.md', '# x'),
        ]),
      ),
    ).toEqual({ status: 'empty', pages: [] });
  });
  it('answers not-found for unknown, hidden or invalid paths', async () => {
    for (const p of ['missing.md', 'README.md', '../index.md', '/index.md']) {
      const res = await loadWiki(p, bucket(PUBLISHED));
      expect(res.status, p).toBe('not-found');
    }
  });
  it('does not download oversized pages', async () => {
    let downloaded = false;
    const big: WikiFile = {
      name: 'documents/wiki/big.md',
      metadata: { size: String(MAX_PAGE_BYTES + 1) },
      download: async () => {
        downloaded = true;
        return [Buffer.from('# Big')];
      },
    };
    const res = await loadWiki('big.md', bucket([big]));
    expect(res.status).toBe('too-large');
    expect(downloaded).toBe(false);
  });
  it('propagates bucket errors (the caller shows the error state)', async () => {
    const failing: WikiBucket = {
      getFiles: async () => {
        throw Object.assign(new Error('Permission denied on bucket'), { code: 403 });
      },
    };
    await expect(loadWiki(undefined, failing)).rejects.toThrow('Permission denied');
  });
});
