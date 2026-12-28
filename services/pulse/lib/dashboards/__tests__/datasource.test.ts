import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchDataSourceRows } from '@/lib/dashboards/datasource';
import type { DataSourceRef } from '@/lib/dashboards/types';

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('fetchDataSourceRows', () => {
  it('POSTs the query to the dataset query API and returns rows', async () => {
    const rows = [{ d: '2026-01-01', avg_temp: 70 }];
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ rows }) });
    vi.stubGlobal('fetch', fetchMock);

    const ds: DataSourceRef = {
      ref: 'sa-weather',
      query: { select: [{ col: 'd' }], limit: 10 },
    };
    const result = await fetchDataSourceRows(ds);

    expect(result).toEqual(rows);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/datasets/sa-weather/query',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.select).toEqual([{ col: 'd' }]);
  });

  it('uses public API + share token header when publicToken is set', async () => {
    const rows = [{ day: '2026-01-01' }];
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ rows }) });
    vi.stubGlobal('fetch', fetchMock);

    const ds: DataSourceRef = {
      ref: 'sa-weather-history',
      query: { select: [{ col: 'day' }] },
    };
    const result = await fetchDataSourceRows(ds, {
      publicToken: 'tok_abcdefghijklmnopqrst',
    });

    expect(result).toEqual(rows);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/public/datasets/sa-weather-history/query',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-pulse-share-token': 'tok_abcdefghijklmnopqrst',
        }),
      }),
    );
  });

  it('throws with the API error message on failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid identifier' }),
      }),
    );
    await expect(
      fetchDataSourceRows({ ref: 'x', query: { select: [{ col: 'bad;' }] } }),
    ).rejects.toThrow(/invalid identifier/);
  });
});
