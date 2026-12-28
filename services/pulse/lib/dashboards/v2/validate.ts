import type { Block, DashboardDocV2, DataSourceRef } from './types';
import { DASHBOARD_V2_SCHEMA, walkBlocks } from './types';

/**
 * Authoring rules for pulse.dashboard.v2 beyond what JSON Schema expresses:
 * unique block ids, dataset refs are slugs, series caps, transform shapes.
 * Returns human-readable errors (empty = valid).
 */

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCK_TYPES = new Set([
  'section',
  'text',
  'kpis',
  'chart',
  'vega',
  'table',
  'columns',
  'embed',
  'callout',
]);
export const MAX_BLOCKS = 200;
export const MAX_DEPTH = 3;

function checkDataSource(ds: unknown, tag: string, errors: string[]) {
  if (typeof ds !== 'object' || ds === null) {
    errors.push(`${tag}.dataSource is required`);
    return;
  }
  const d = ds as Partial<DataSourceRef>;
  if (typeof d.ref !== 'string' || !SLUG_RE.test(d.ref))
    errors.push(`${tag}.dataSource.ref must be a dataset slug`);
  if (
    typeof d.query !== 'object' ||
    d.query === null ||
    !Array.isArray((d.query as { select?: unknown }).select)
  ) {
    errors.push(`${tag}.dataSource.query.select is required`);
  }
}

export function validateDashboardV2(doc: unknown): string[] {
  const errors: string[] = [];
  if (typeof doc !== 'object' || doc === null) return ['dashboard must be an object'];
  const d = doc as Partial<DashboardDocV2> & Record<string, unknown>;
  if (d.schema !== DASHBOARD_V2_SCHEMA) errors.push(`schema must be "${DASHBOARD_V2_SCHEMA}"`);
  for (const f of ['id', 'section', 'title', 'visibility'] as const) {
    if (!d[f] || typeof d[f] !== 'string') errors.push(`${f} is required`);
  }
  if (typeof d.id === 'string' && !SLUG_RE.test(d.id)) errors.push('id must be a slug');
  if (typeof d.section === 'string' && !SLUG_RE.test(d.section))
    errors.push('section must be a slug');
  if (d.visibility && !['shared', 'private', 'public'].includes(d.visibility))
    errors.push('visibility must be shared, private or public');
  if (d.visibility === 'private' && !d.owner) errors.push('private dashboards require an owner');
  if (
    d.visibility === 'public' &&
    !(typeof d.shareToken === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(d.shareToken))
  ) {
    errors.push('public dashboards require a shareToken (20–64 url-safe chars)');
  }
  if (d.asOf) checkDataSource((d.asOf as { dataSource?: unknown }).dataSource, 'asOf', errors);
  if (!Array.isArray(d.blocks)) {
    errors.push('blocks must be an array');
    return errors;
  }
  if (d.blocks.length === 0) errors.push('blocks must not be empty');

  const ids = new Set<string>();
  let count = 0;
  const visit = (blocks: unknown[], depth: number, path: string) => {
    if (depth > MAX_DEPTH) {
      errors.push(`${path}: nesting deeper than ${MAX_DEPTH}`);
      return;
    }
    blocks.forEach((raw, i) => {
      count += 1;
      const tag = `${path}[${i}]`;
      if (typeof raw !== 'object' || raw === null) {
        errors.push(`${tag} must be an object`);
        return;
      }
      const b = raw as Partial<Block> & Record<string, unknown>;
      if (typeof b.id !== 'string' || !b.id) errors.push(`${tag}.id is required`);
      else if (ids.has(b.id)) errors.push(`${tag}.id "${b.id}" is duplicated`);
      else ids.add(b.id);
      if (typeof b.type !== 'string' || !BLOCK_TYPES.has(b.type)) {
        errors.push(`${tag}.type "${String(b.type)}" is not a block type`);
        return;
      }
      switch (b.type) {
        case 'section':
          if (typeof b.title !== 'string' || !b.title) errors.push(`${tag}: section needs a title`);
          if (!Array.isArray(b.blocks)) errors.push(`${tag}: section needs blocks`);
          else visit(b.blocks, depth + 1, `${tag}.blocks`);
          break;
        case 'columns':
          if (!Array.isArray(b.blocks) || b.blocks.length < 1)
            errors.push(`${tag}: columns needs blocks`);
          else {
            if (Array.isArray(b.ratio) && b.ratio.length !== b.blocks.length)
              errors.push(`${tag}: ratio must have one entry per child`);
            visit(b.blocks, depth + 1, `${tag}.blocks`);
          }
          break;
        case 'text':
        case 'callout':
          if (typeof b.markdown !== 'string') errors.push(`${tag}: markdown is required`);
          break;
        case 'kpis': {
          const tiles = (b as { tiles?: unknown }).tiles;
          if (!Array.isArray(tiles) || tiles.length === 0) {
            errors.push(`${tag}: tiles is required`);
            break;
          }
          if (tiles.length > 12) errors.push(`${tag}: at most 12 tiles`);
          tiles.forEach((t, j) => {
            const tile = t as Record<string, unknown>;
            if (typeof tile.id !== 'string' || !tile.id)
              errors.push(`${tag}.tiles[${j}].id is required`);
            if (typeof tile.label !== 'string' || !tile.label)
              errors.push(`${tag}.tiles[${j}].label is required`);
            if (tile.dataSource !== undefined)
              checkDataSource(tile.dataSource, `${tag}.tiles[${j}]`, errors);
            if (
              tile.field !== undefined &&
              (typeof tile.field !== 'string' || !IDENT_RE.test(tile.field))
            )
              errors.push(`${tag}.tiles[${j}].field must be a column name`);
          });
          break;
        }
        case 'chart': {
          checkDataSource(b.dataSource, tag, errors);
          const c = (b as { chart?: Record<string, unknown> }).chart;
          if (!c || typeof c !== 'object') {
            errors.push(`${tag}.chart is required`);
            break;
          }
          const kind = c.kind;
          if (!['bar', 'line', 'strip', 'sparklines'].includes(String(kind)))
            errors.push(`${tag}.chart.kind "${String(kind)}" unknown`);
          const need =
            kind === 'strip'
              ? ['category', 'value']
              : kind === 'sparklines'
                ? ['x', 'y', 'series']
                : ['x', 'y'];
          for (const k of need)
            if (typeof c[k] !== 'string' || !IDENT_RE.test(c[k] as string))
              errors.push(`${tag}.chart.${k} must be a column name`);
          for (const k of ['series'] as const)
            if (c[k] !== undefined && (typeof c[k] !== 'string' || !IDENT_RE.test(c[k] as string)))
              errors.push(`${tag}.chart.${k} must be a column name`);
          const t = (b as { transform?: Record<string, unknown> }).transform;
          if (t) {
            const fi = t.filterIn as { col?: unknown; values?: unknown } | undefined;
            if (fi && (typeof fi.col !== 'string' || !Array.isArray(fi.values)))
              errors.push(`${tag}.transform.filterIn needs col and values`);
            const fo = t.fold as { columns?: unknown; as?: unknown } | undefined;
            if (fo && (!Array.isArray(fo.columns) || !Array.isArray(fo.as) || fo.as.length !== 2))
              errors.push(`${tag}.transform.fold needs columns and as[2]`);
          }
          break;
        }
        case 'vega':
          checkDataSource(b.dataSource, tag, errors);
          if (typeof (b as { spec?: unknown }).spec !== 'object')
            errors.push(`${tag}.spec is required`);
          break;
        case 'table': {
          checkDataSource(b.dataSource, tag, errors);
          const cols = (b as { columns?: unknown }).columns;
          if (!Array.isArray(cols) || cols.length === 0) errors.push(`${tag}.columns is required`);
          else
            cols.forEach((c, j) => {
              const col = c as Record<string, unknown>;
              if (typeof col.field !== 'string' || !IDENT_RE.test(col.field))
                errors.push(`${tag}.columns[${j}].field must be a column name`);
              if (typeof col.label !== 'string' || !col.label)
                errors.push(`${tag}.columns[${j}].label is required`);
            });
          break;
        }
        case 'embed': {
          const e = b as { bundleId?: unknown; bundleSha?: unknown; datasets?: unknown };
          if (typeof e.bundleId !== 'string' || !SLUG_RE.test(e.bundleId))
            errors.push(`${tag}.bundleId must be a bundle slug`);
          if (
            e.bundleSha !== undefined &&
            !(typeof e.bundleSha === 'string' && /^[0-9a-f]{7,64}$/.test(e.bundleSha))
          )
            errors.push(`${tag}.bundleSha must be hex`);
          if (
            !Array.isArray(e.datasets) ||
            e.datasets.length === 0 ||
            !e.datasets.every((s) => typeof s === 'string' && SLUG_RE.test(s))
          )
            errors.push(`${tag}.datasets must list dataset slugs`);
          break;
        }
      }
    });
  };
  visit(d.blocks, 1, 'blocks');
  if (count > MAX_BLOCKS) errors.push(`too many blocks (${count} > ${MAX_BLOCKS})`);
  return errors;
}

/** Dataset refs a v2 document binds (public allowlist, preflight). */
export function extractDatasetRefsV2(doc: DashboardDocV2): Set<string> {
  const refs = new Set<string>();
  if (doc.asOf?.dataSource?.ref) refs.add(doc.asOf.dataSource.ref);
  for (const b of walkBlocks(doc.blocks)) {
    if (b.type === 'chart' || b.type === 'vega' || b.type === 'table') refs.add(b.dataSource.ref);
    if (b.type === 'kpis')
      for (const t of b.tiles) if (t.dataSource?.ref) refs.add(t.dataSource.ref);
    if (b.type === 'embed') for (const s of b.datasets) refs.add(s);
  }
  return refs;
}
