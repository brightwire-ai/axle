import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertManagedDatasetUrl } from '@/lib/datasets/resolve';

describe('assertManagedDatasetUrl', () => {
  const OLD = process.env.PULSE_DATASETS_BUCKET;
  beforeEach(() => {
    process.env.PULSE_DATASETS_BUCKET = 'example-tenant-datasets';
  });
  afterEach(() => {
    if (OLD === undefined) delete process.env.PULSE_DATASETS_BUCKET;
    else process.env.PULSE_DATASETS_BUCKET = OLD;
  });

  it('accepts a managed spoke datasets-bucket object', () => {
    expect(() =>
      assertManagedDatasetUrl('gs://example-tenant-datasets/datasets/sa-weather-history/v1.csv'),
    ).not.toThrow();
  });

  it('rejects a foreign bucket', () => {
    expect(() => assertManagedDatasetUrl('gs://some-other-bucket/datasets/x/v1.csv')).toThrow(
      /refused/,
    );
  });

  it('rejects non-gs schemes (http/local file SSRF)', () => {
    expect(() => assertManagedDatasetUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      /refused/,
    );
    expect(() => assertManagedDatasetUrl('/etc/passwd')).toThrow(/refused/);
    expect(() => assertManagedDatasetUrl('file:///etc/passwd')).toThrow(/refused/);
  });

  it('rejects objects outside the datasets/ prefix', () => {
    expect(() =>
      assertManagedDatasetUrl('gs://example-tenant-datasets/dashboards/public/x.json'),
    ).toThrow(/refused/);
  });

  it('rejects path traversal', () => {
    expect(() =>
      assertManagedDatasetUrl('gs://example-tenant-datasets/datasets/../../etc/x.csv'),
    ).toThrow(/invalid path/);
  });
});
