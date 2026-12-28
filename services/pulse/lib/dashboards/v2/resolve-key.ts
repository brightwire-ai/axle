import type { DataSourceRef } from './types';

/** Stable lookup key for a dataSource (ref + canonical query). */
export function dataSourceKey(ds: DataSourceRef): string {
  return `${ds.ref}\u0000${JSON.stringify(ds.query)}`;
}
