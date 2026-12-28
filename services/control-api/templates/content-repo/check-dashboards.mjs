#!/usr/bin/env node
// Axle content-repo dashboard validator (Spoke Build Lane L209, PL F6 / Phase 2).
// Source of truth: services/control-api/templates/content-repo/check-dashboards.mjs.
//
// Validates both pulse.dashboard.v1 and pulse.dashboard.v2 documents under dashboards/,
// enforcing schemas/pulse-dashboard.v1.json and schemas/pulse-dashboard.v2.json rules,
// content-repo visibility/uniqueness rules, and column-binding checks against every
// dataset schema declared locally under datasets/.
//
// If a v2 dashboard references a dataset not declared locally in datasets/, emits a
// clean warning and skips column checks for that dataset. If a dataset IS declared
// locally and a v2 dashboard references a column missing from it, fails hard (exit 1).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isProducerFile, validateDatasetProducers } from './check-dataset-producers.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATASET_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BLOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/;

const V1_ALLOWED_TOP_KEYS = new Set([
  'schema',
  'id',
  'section',
  'title',
  'description',
  'visibility',
  'owner',
  'shareToken',
  'publicMeta',
  'createdAt',
  'updatedAt',
  'dataSources',
  'layout',
  'panels',
]);

const V2_ALLOWED_TOP_KEYS = new Set([
  'schema',
  'id',
  'section',
  'title',
  'visibility',
  'owner',
  'shareToken',
  'publicMeta',
  'createdAt',
  'updatedAt',
  'eyebrow',
  'summary',
  'asOf',
  'theme',
  'blocks',
  'footer',
  'migratedFrom',
]);

const AGG_OPS = new Set(['avg', 'sum', 'min', 'max', 'count']);
const WHERE_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const ORDER_DIRS = new Set(['asc', 'desc']);
const V2_FORMATS = new Set([
  'text',
  'integer',
  'number',
  'compact',
  'usd',
  'percent',
  'ratio',
  'date',
  'datetime',
]);
const V1_TABLE_FORMATS = new Set(['text', 'mono', 'number', 'percent', 'usd']);
const V1_PANEL_TYPES = new Set(['kpi', 'markdown', 'vega-lite', 'table', 'html-kiosk']);
const V2_BLOCK_TYPES = new Set([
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
const MAX_V2_BLOCKS = 200;
const MAX_V2_DEPTH = 3;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/**
 * Parse columns from a local dataset YAML declaration (datasets/<name>.yaml).
 * Supports both top-level `columns:` and `manifest:\n  columns:` shapes without external deps.
 */
function parseDatasetYaml(text, fallbackName) {
  const lines = String(text).split(/\r?\n/);
  let name = fallbackName;
  let inManifest = false;
  let inColumns = false;
  let columnsIndent = -1;
  const columns = new Set();

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;

    if (indent === 0) {
      inManifest = /^manifest:\s*$/.test(line);
      inColumns = false;
      columnsIndent = -1;
      const topName = /^name:\s*["']?([a-z0-9][a-z0-9_-]{0,63})["']?\s*$/.exec(line);
      if (topName) name = topName[1];
    } else if (inManifest && indent === 2) {
      const mName = /^ {2}name:\s*["']?([a-z0-9][a-z0-9_-]{0,63})["']?\s*$/.exec(line);
      if (mName) name = mName[1];
    }

    if (/^ *columns:\s*$/.test(line)) {
      inColumns = true;
      columnsIndent = indent;
      continue;
    }

    if (inColumns) {
      if (indent <= columnsIndent) {
        inColumns = false;
        columnsIndent = -1;
        continue;
      }
      const listItem = /^ *- +name:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/.exec(line);
      if (listItem) {
        columns.add(listItem[1]);
        continue;
      }
      const bareItem = /^ *- +["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/.exec(line);
      if (bareItem) {
        columns.add(bareItem[1]);
        continue;
      }
      const propName = /^ +name:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/.exec(line);
      if (propName) columns.add(propName[1]);
    }
  }

  return { name, columns };
}

/**
 * Load all locally declared dataset schemas under `datasetsDir`.
 * Supports:
 *   - datasets/<name>/manifest.json (pulse.dataset.v1)
 *   - datasets/<name>.json
 *   - datasets/<name>.yaml / .yml
 *   - datasets/<name>/producer.{json,yaml,yml} and datasets/<name>.producer.json (pulse.dataset-producer.v1)
 */
export function loadDeclaredDatasets(datasetsDir, { root } = {}) {
  const datasets = new Map();
  const errors = [];
  if (!datasetsDir || !existsSync(datasetsDir)) return { datasets, errors };

  for (const file of walkFiles(datasetsDir)) {
    const rel = relative(datasetsDir, file).replaceAll('\\', '/');
    if (isProducerFile(rel)) continue;

    if (file.endsWith('.json')) {
      const isManifestLocation =
        rel === 'manifest.json' || rel.endsWith('/manifest.json') || !rel.includes('/');
      if (!isManifestLocation) continue;

      let parsed;
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'));
      } catch (err) {
        errors.push({ file: rel, message: `invalid JSON in dataset manifest: ${err.message}` });
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      if (typeof parsed.name !== 'string' || !DATASET_SLUG_RE.test(parsed.name)) {
        if (parsed.schema === 'pulse.dataset.v1') {
          errors.push({ file: rel, message: 'dataset manifest name must be a valid slug' });
        }
        continue;
      }
      if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) {
        if (parsed.schema === 'pulse.dataset.v1') {
          errors.push({ file: rel, message: 'dataset manifest columns must be a non-empty array' });
        }
        continue;
      }
      const cols = new Set();
      for (const c of parsed.columns) {
        if (typeof c === 'string' && IDENT_RE.test(c)) cols.add(c);
        else if (isPlainObject(c) && typeof c.name === 'string' && IDENT_RE.test(c.name)) {
          cols.add(c.name);
        } else {
          errors.push({
            file: rel,
            message: `invalid column declaration in dataset "${parsed.name}"`,
          });
        }
      }
      datasets.set(parsed.name, { name: parsed.name, columns: cols, source: rel });
    } else if (file.endsWith('.yaml') || file.endsWith('.yml')) {
      const base = rel
        .replace(/\.(yaml|yml)$/, '')
        .split('/')
        .pop();
      const parsed = parseDatasetYaml(readFileSync(file, 'utf8'), base);
      if (parsed.name && DATASET_SLUG_RE.test(parsed.name) && parsed.columns.size > 0) {
        if (!datasets.has(parsed.name)) {
          datasets.set(parsed.name, {
            name: parsed.name,
            columns: parsed.columns,
            source: rel,
          });
        }
      }
    }
  }

  // Also register tenant-declared dataset producers (pulse.dataset-producer.v1, PRD Q14)
  // so dashboards referencing them automatically receive full column-existence checks.
  const effectiveRoot = root ? resolve(root) : dirname(resolve(datasetsDir));
  const producerResult = validateDatasetProducers(effectiveRoot, {
    datasetsDir,
    existingManifestDatasets: datasets,
  });
  for (const err of producerResult.errors) {
    errors.push({ file: err.file, field: err.field, message: err.message });
  }
  for (const [name, entry] of producerResult.datasets.entries()) {
    if (!datasets.has(name)) {
      datasets.set(name, entry);
    }
  }

  return { datasets, errors };
}

function validateStructuredQuery(query, tag, errors, { allowStar = false } = {}) {
  if (!isPlainObject(query)) {
    errors.push(`${tag}.query must be an object`);
    return;
  }
  const allowedKeys = new Set(['select', 'where', 'groupBy', 'orderBy', 'limit']);
  for (const k of Object.keys(query)) {
    if (!allowedKeys.has(k)) errors.push(`${tag}.query has unknown property "${k}"`);
  }
  if (!Array.isArray(query.select) || query.select.length === 0) {
    errors.push(`${tag}.query.select must be a non-empty array`);
  } else {
    query.select.forEach((item, idx) => {
      const itemTag = `${tag}.query.select[${idx}]`;
      if (!isPlainObject(item)) {
        errors.push(`${itemTag} must be an object`);
        return;
      }
      for (const k of Object.keys(item)) {
        if (!['col', 'agg', 'as'].includes(k)) {
          errors.push(`${itemTag} has unknown property "${k}"`);
        }
      }
      const validCol =
        typeof item.col === 'string' &&
        (IDENT_RE.test(item.col) || (allowStar && item.col === '*'));
      if (!validCol) {
        errors.push(
          `${itemTag}.col must be a valid column identifier${allowStar ? ' or "*"' : ''}`,
        );
      }
      if (item.agg !== undefined && !AGG_OPS.has(item.agg)) {
        errors.push(`${itemTag}.agg "${String(item.agg)}" is not a valid aggregation`);
      }
      if (item.as !== undefined && (typeof item.as !== 'string' || !IDENT_RE.test(item.as))) {
        errors.push(`${itemTag}.as must be a valid identifier`);
      }
    });
  }
  if (query.where !== undefined) {
    if (!Array.isArray(query.where)) errors.push(`${tag}.query.where must be an array`);
    else {
      query.where.forEach((w, idx) => {
        const wTag = `${tag}.query.where[${idx}]`;
        if (!isPlainObject(w)) {
          errors.push(`${wTag} must be an object`);
          return;
        }
        if (typeof w.col !== 'string' || !IDENT_RE.test(w.col)) {
          errors.push(`${wTag}.col must be a valid identifier`);
        }
        if (typeof w.op !== 'string' || !WHERE_OPS.has(w.op)) {
          errors.push(`${wTag}.op "${String(w.op)}" is invalid`);
        }
        if (!['string', 'number', 'boolean'].includes(typeof w.value)) {
          errors.push(`${wTag}.value must be a string, number, or boolean`);
        }
      });
    }
  }
  if (query.groupBy !== undefined) {
    if (!Array.isArray(query.groupBy)) errors.push(`${tag}.query.groupBy must be an array`);
    else {
      query.groupBy.forEach((g, idx) => {
        if (typeof g !== 'string' || !IDENT_RE.test(g)) {
          errors.push(`${tag}.query.groupBy[${idx}] must be a valid identifier`);
        }
      });
    }
  }
  if (query.orderBy !== undefined) {
    if (!Array.isArray(query.orderBy)) errors.push(`${tag}.query.orderBy must be an array`);
    else {
      query.orderBy.forEach((o, idx) => {
        const oTag = `${tag}.query.orderBy[${idx}]`;
        if (!isPlainObject(o)) {
          errors.push(`${oTag} must be an object`);
          return;
        }
        if (typeof o.col !== 'string' || !IDENT_RE.test(o.col)) {
          errors.push(`${oTag}.col must be a valid identifier`);
        }
        if (o.dir !== undefined && !ORDER_DIRS.has(o.dir)) {
          errors.push(`${oTag}.dir must be "asc" or "desc"`);
        }
      });
    }
  }
  if (query.limit !== undefined) {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 50000) {
      errors.push(`${tag}.query.limit must be an integer between 1 and 50000`);
    }
  }
}

function validateDataSource(ds, tag, errors, { allowStar = false } = {}) {
  if (!isPlainObject(ds)) {
    errors.push(`${tag}.dataSource must be an object`);
    return;
  }
  for (const k of Object.keys(ds)) {
    if (k !== 'ref' && k !== 'query') {
      errors.push(`${tag}.dataSource has unknown property "${k}"`);
    }
  }
  if (typeof ds.ref !== 'string' || !DATASET_SLUG_RE.test(ds.ref)) {
    errors.push(`${tag}.dataSource.ref must be a valid dataset slug`);
  }
  validateStructuredQuery(ds.query, `${tag}.dataSource`, errors, { allowStar });
}

export function validateDashboardV1(doc) {
  const errors = [];
  if (!isPlainObject(doc)) return ['dashboard must be an object'];
  for (const k of Object.keys(doc)) {
    if (!V1_ALLOWED_TOP_KEYS.has(k)) errors.push(`unknown top-level property "${k}"`);
  }
  if (doc.schema !== 'pulse.dashboard.v1') errors.push('schema must be "pulse.dashboard.v1"');
  if (typeof doc.id !== 'string' || !SLUG_RE.test(doc.id)) errors.push('id must be a valid slug');
  if (typeof doc.section !== 'string' || !SLUG_RE.test(doc.section)) {
    errors.push('section must be a valid slug');
  }
  if (typeof doc.title !== 'string' || !doc.title || doc.title.length > 200) {
    errors.push('title must be a non-empty string (<= 200 chars)');
  }
  if (!['shared', 'private', 'public'].includes(doc.visibility)) {
    errors.push('visibility must be shared, private, or public');
  }
  if (doc.visibility === 'private' && typeof doc.owner !== 'string') {
    errors.push('private dashboards require owner');
  }
  if (
    doc.visibility === 'public' &&
    (typeof doc.shareToken !== 'string' || !SHARE_TOKEN_RE.test(doc.shareToken))
  ) {
    errors.push('public dashboards require a valid shareToken');
  }
  if (
    !isPlainObject(doc.layout) ||
    !Number.isInteger(doc.layout.cols) ||
    doc.layout.cols < 1 ||
    doc.layout.cols > 24
  ) {
    errors.push('layout.cols must be an integer between 1 and 24');
  }
  if (!Array.isArray(doc.panels) || doc.panels.length > 60) {
    errors.push('panels must be an array (max 60)');
    return errors;
  }

  doc.panels.forEach((panel, idx) => {
    const tag = `panels[${idx}]`;
    if (!isPlainObject(panel)) {
      errors.push(`${tag} must be an object`);
      return;
    }
    if (typeof panel.id !== 'string' || !SLUG_RE.test(panel.id)) {
      errors.push(`${tag}.id must be a valid slug`);
    }
    if (typeof panel.type !== 'string' || !V1_PANEL_TYPES.has(panel.type)) {
      errors.push(`${tag}.type "${String(panel.type)}" is invalid`);
      return;
    }
    if (
      !isPlainObject(panel.grid) ||
      typeof panel.grid.x !== 'number' ||
      panel.grid.x < 0 ||
      typeof panel.grid.y !== 'number' ||
      panel.grid.y < 0 ||
      typeof panel.grid.w !== 'number' ||
      panel.grid.w < 1 ||
      typeof panel.grid.h !== 'number' ||
      panel.grid.h < 1
    ) {
      errors.push(`${tag}.grid requires numeric x>=0, y>=0, w>=1, h>=1`);
    }
    switch (panel.type) {
      case 'kpi':
        if (
          !Array.isArray(panel.metrics) ||
          panel.metrics.length < 1 ||
          panel.metrics.length > 12
        ) {
          errors.push(`${tag}.metrics must have 1-12 items`);
        } else {
          panel.metrics.forEach((m, j) => {
            if (!isPlainObject(m)) {
              errors.push(`${tag}.metrics[${j}] must be an object`);
              return;
            }
            if (typeof m.key !== 'string' || !m.key) {
              errors.push(`${tag}.metrics[${j}].key is required`);
            }
            if (typeof m.label !== 'string' || !m.label) {
              errors.push(`${tag}.metrics[${j}].label is required`);
            }
            if (m.dataSource !== undefined) {
              validateDataSource(m.dataSource, `${tag}.metrics[${j}]`, errors);
            }
          });
        }
        break;
      case 'markdown':
        if (typeof panel.content !== 'string' || panel.content.length > 20000) {
          errors.push(`${tag}.content must be a string (<= 20000 chars)`);
        }
        break;
      case 'vega-lite':
        validateDataSource(panel.dataSource, tag, errors);
        if (!isPlainObject(panel.spec)) {
          errors.push(`${tag}.spec must be an object`);
        } else if (isPlainObject(panel.spec.data) && 'values' in panel.spec.data) {
          errors.push(`${tag}.spec.data.values must not be present (inline data forbidden)`);
        }
        break;
      case 'table':
        validateDataSource(panel.dataSource, tag, errors);
        if (!Array.isArray(panel.columns) || panel.columns.length < 1) {
          errors.push(`${tag}.columns must be a non-empty array`);
        } else {
          panel.columns.forEach((c, j) => {
            if (!isPlainObject(c)) {
              errors.push(`${tag}.columns[${j}] must be an object`);
              return;
            }
            if (typeof c.field !== 'string' || !IDENT_RE.test(c.field)) {
              errors.push(`${tag}.columns[${j}].field must be a valid identifier`);
            }
            if (typeof c.label !== 'string' || !c.label) {
              errors.push(`${tag}.columns[${j}].label is required`);
            }
            if (c.format !== undefined && !V1_TABLE_FORMATS.has(c.format)) {
              errors.push(`${tag}.columns[${j}].format "${String(c.format)}" is invalid`);
            }
          });
        }
        break;
      case 'html-kiosk':
        if (typeof panel.bundleId !== 'string' || !SLUG_RE.test(panel.bundleId)) {
          errors.push(`${tag}.bundleId must be a valid slug`);
        }
        if (
          panel.bundleSha !== undefined &&
          (typeof panel.bundleSha !== 'string' || !HEX_SHA_RE.test(panel.bundleSha))
        ) {
          errors.push(`${tag}.bundleSha must be 7-64 lowercase hex characters`);
        }
        if (
          !Array.isArray(panel.datasets) ||
          panel.datasets.length < 1 ||
          !panel.datasets.every((s) => typeof s === 'string' && DATASET_SLUG_RE.test(s))
        ) {
          errors.push(`${tag}.datasets must be a non-empty array of dataset slugs`);
        }
        break;
    }
  });
  return errors;
}

export function validateDashboardV2(doc) {
  const errors = [];
  if (!isPlainObject(doc)) return ['dashboard must be an object'];
  for (const k of Object.keys(doc)) {
    if (!V2_ALLOWED_TOP_KEYS.has(k)) errors.push(`unknown top-level property "${k}"`);
  }
  if (doc.schema !== 'pulse.dashboard.v2') errors.push('schema must be "pulse.dashboard.v2"');
  if (typeof doc.id !== 'string' || !SLUG_RE.test(doc.id)) errors.push('id must be a valid slug');
  if (typeof doc.section !== 'string' || !SLUG_RE.test(doc.section)) {
    errors.push('section must be a valid slug');
  }
  if (typeof doc.title !== 'string' || !doc.title || doc.title.length > 200) {
    errors.push('title must be a non-empty string (<= 200 chars)');
  }
  if (!['shared', 'private', 'public'].includes(doc.visibility)) {
    errors.push('visibility must be shared, private, or public');
  }
  if (doc.visibility === 'private' && !doc.owner) {
    errors.push('private dashboards require an owner');
  }
  if (
    doc.visibility === 'public' &&
    (typeof doc.shareToken !== 'string' || !SHARE_TOKEN_RE.test(doc.shareToken))
  ) {
    errors.push('public dashboards require a valid shareToken');
  }
  if (doc.asOf !== undefined) {
    if (!isPlainObject(doc.asOf)) errors.push('asOf must be an object');
    else {
      validateDataSource(doc.asOf.dataSource, 'asOf', errors, { allowStar: true });
      if (
        doc.asOf.field !== undefined &&
        (typeof doc.asOf.field !== 'string' || !IDENT_RE.test(doc.asOf.field))
      ) {
        errors.push('asOf.field must be a valid identifier');
      }
    }
  }
  if (doc.theme !== undefined) {
    if (!isPlainObject(doc.theme)) errors.push('theme must be an object');
    else {
      if (doc.theme.width !== undefined && !['reading', 'wide', 'full'].includes(doc.theme.width)) {
        errors.push('theme.width must be reading, wide, or full');
      }
      if (
        doc.theme.density !== undefined &&
        !['comfortable', 'compact'].includes(doc.theme.density)
      ) {
        errors.push('theme.density must be comfortable or compact');
      }
    }
  }
  if (!Array.isArray(doc.blocks) || doc.blocks.length === 0) {
    errors.push('blocks must be a non-empty array');
    return errors;
  }

  const ids = new Set();
  let count = 0;

  const visit = (blocks, depth, path) => {
    if (depth > MAX_V2_DEPTH) {
      errors.push(`${path}: nesting deeper than ${MAX_V2_DEPTH}`);
      return;
    }
    blocks.forEach((b, idx) => {
      count += 1;
      const tag = `${path}[${idx}]`;
      if (!isPlainObject(b)) {
        errors.push(`${tag} must be an object`);
        return;
      }
      if (typeof b.id !== 'string' || !BLOCK_ID_RE.test(b.id) || b.id.length > 64) {
        errors.push(`${tag}.id must be a valid block id`);
      } else if (ids.has(b.id)) {
        errors.push(`${tag}.id "${b.id}" is duplicated`);
      } else {
        ids.add(b.id);
      }
      if (typeof b.type !== 'string' || !V2_BLOCK_TYPES.has(b.type)) {
        errors.push(`${tag}.type "${String(b.type)}" is not a valid block type`);
        return;
      }
      switch (b.type) {
        case 'section':
          if (typeof b.title !== 'string' || !b.title) errors.push(`${tag}: section needs a title`);
          if (!Array.isArray(b.blocks)) errors.push(`${tag}: section needs blocks`);
          else visit(b.blocks, depth + 1, `${tag}.blocks`);
          break;
        case 'columns':
          if (!Array.isArray(b.blocks) || b.blocks.length < 1 || b.blocks.length > 6) {
            errors.push(`${tag}: columns needs 1-6 blocks`);
          } else {
            if (b.ratio !== undefined) {
              if (!Array.isArray(b.ratio) || b.ratio.length !== b.blocks.length) {
                errors.push(`${tag}: ratio must match blocks length`);
              }
            }
            visit(b.blocks, depth + 1, `${tag}.blocks`);
          }
          break;
        case 'text':
          if (typeof b.markdown !== 'string' || b.markdown.length > 20000) {
            errors.push(`${tag}.markdown must be a string (<= 20000 chars)`);
          }
          if (b.tone !== undefined && !['default', 'takeaway', 'note'].includes(b.tone)) {
            errors.push(`${tag}.tone "${String(b.tone)}" is invalid`);
          }
          break;
        case 'callout':
          if (!['info', 'good', 'warning', 'critical'].includes(b.tone)) {
            errors.push(`${tag}.tone must be info, good, warning, or critical`);
          }
          if (typeof b.markdown !== 'string' || b.markdown.length > 20000) {
            errors.push(`${tag}.markdown must be a string (<= 20000 chars)`);
          }
          break;
        case 'kpis':
          if (!Array.isArray(b.tiles) || b.tiles.length < 1 || b.tiles.length > 12) {
            errors.push(`${tag}.tiles must have 1-12 items`);
          } else {
            b.tiles.forEach((tile, j) => {
              const tTag = `${tag}.tiles[${j}]`;
              if (!isPlainObject(tile)) {
                errors.push(`${tTag} must be an object`);
                return;
              }
              if (typeof tile.id !== 'string' || !tile.id) errors.push(`${tTag}.id is required`);
              if (typeof tile.label !== 'string' || !tile.label) {
                errors.push(`${tTag}.label is required`);
              }
              if (tile.format !== undefined && !V2_FORMATS.has(tile.format)) {
                errors.push(`${tTag}.format "${String(tile.format)}" is invalid`);
              }
              if (tile.dataSource !== undefined) {
                validateDataSource(tile.dataSource, tTag, errors, { allowStar: true });
              }
              if (
                tile.field !== undefined &&
                (typeof tile.field !== 'string' || !IDENT_RE.test(tile.field))
              ) {
                errors.push(`${tTag}.field must be a valid column identifier`);
              }
            });
          }
          break;
        case 'chart': {
          validateDataSource(b.dataSource, tag, errors, { allowStar: true });
          const c = b.chart;
          if (!isPlainObject(c)) {
            errors.push(`${tag}.chart must be an object`);
            break;
          }
          if (!['bar', 'line', 'strip', 'sparklines'].includes(c.kind)) {
            errors.push(`${tag}.chart.kind "${String(c.kind)}" is invalid`);
          } else {
            const need =
              c.kind === 'strip'
                ? ['category', 'value']
                : c.kind === 'sparklines'
                  ? ['x', 'y', 'series']
                  : ['x', 'y'];
            for (const field of need) {
              if (typeof c[field] !== 'string' || !IDENT_RE.test(c[field])) {
                errors.push(`${tag}.chart.${field} must be a valid column identifier`);
              }
            }
            if (
              c.series !== undefined &&
              (typeof c.series !== 'string' || !IDENT_RE.test(c.series))
            ) {
              errors.push(`${tag}.chart.series must be a valid column identifier`);
            }
            if (c.format !== undefined && !V2_FORMATS.has(c.format)) {
              errors.push(`${tag}.chart.format "${String(c.format)}" is invalid`);
            }
          }
          if (b.transform !== undefined) {
            if (!isPlainObject(b.transform)) {
              errors.push(`${tag}.transform must be an object`);
            } else {
              if (b.transform.filterIn !== undefined) {
                const fi = b.transform.filterIn;
                if (
                  !isPlainObject(fi) ||
                  typeof fi.col !== 'string' ||
                  !IDENT_RE.test(fi.col) ||
                  !Array.isArray(fi.values) ||
                  fi.values.length < 1
                ) {
                  errors.push(`${tag}.transform.filterIn needs col and non-empty values`);
                }
              }
              if (b.transform.fold !== undefined) {
                const fo = b.transform.fold;
                if (
                  !isPlainObject(fo) ||
                  !Array.isArray(fo.columns) ||
                  fo.columns.length < 1 ||
                  !fo.columns.every((col) => typeof col === 'string' && IDENT_RE.test(col)) ||
                  !Array.isArray(fo.as) ||
                  fo.as.length !== 2 ||
                  !fo.as.every((col) => typeof col === 'string' && IDENT_RE.test(col))
                ) {
                  errors.push(`${tag}.transform.fold needs columns[] and as[2]`);
                }
              }
            }
          }
          break;
        }
        case 'vega':
          validateDataSource(b.dataSource, tag, errors, { allowStar: true });
          if (!isPlainObject(b.spec)) errors.push(`${tag}.spec must be an object`);
          else if ('data' in b.spec) {
            errors.push(`${tag}.spec must not include "data" (rows are injected by the renderer)`);
          }
          break;
        case 'table':
          validateDataSource(b.dataSource, tag, errors, { allowStar: true });
          if (!Array.isArray(b.columns) || b.columns.length < 1 || b.columns.length > 24) {
            errors.push(`${tag}.columns must have 1-24 items`);
          } else {
            b.columns.forEach((col, j) => {
              const cTag = `${tag}.columns[${j}]`;
              if (!isPlainObject(col)) {
                errors.push(`${cTag} must be an object`);
                return;
              }
              if (typeof col.field !== 'string' || !IDENT_RE.test(col.field)) {
                errors.push(`${cTag}.field must be a valid column identifier`);
              }
              if (typeof col.label !== 'string' || !col.label) {
                errors.push(`${cTag}.label is required`);
              }
              if (col.format !== undefined && !V2_FORMATS.has(col.format)) {
                errors.push(`${cTag}.format "${String(col.format)}" is invalid`);
              }
            });
          }
          break;
        case 'embed':
          if (typeof b.bundleId !== 'string' || !SLUG_RE.test(b.bundleId)) {
            errors.push(`${tag}.bundleId must be a valid slug`);
          }
          if (
            b.bundleSha !== undefined &&
            (typeof b.bundleSha !== 'string' || !HEX_SHA_RE.test(b.bundleSha))
          ) {
            errors.push(`${tag}.bundleSha must be 7-64 lowercase hex characters`);
          }
          if (
            !Array.isArray(b.datasets) ||
            b.datasets.length < 1 ||
            !b.datasets.every((s) => typeof s === 'string' && DATASET_SLUG_RE.test(s))
          ) {
            errors.push(`${tag}.datasets must be a non-empty array of dataset slugs`);
          }
          break;
      }
    });
  };

  visit(doc.blocks, 1, 'blocks');
  if (count > MAX_V2_BLOCKS) errors.push(`too many blocks (${count} > ${MAX_V2_BLOCKS})`);
  return errors;
}

function walkV2Blocks(blocks, out = []) {
  for (const b of blocks || []) {
    if (!isPlainObject(b)) continue;
    out.push(b);
    if (Array.isArray(b.blocks)) walkV2Blocks(b.blocks, out);
  }
  return out;
}

/**
 * Verify every column referenced by a pulse.dashboard.v2 document against locally declared datasets.
 * Warns cleanly if a dataset is not declared locally; fails hard when a declared dataset lacks a column.
 */
export function checkV2ColumnBindings(doc, datasets, fileLabel = '') {
  const errors = [];
  const warnings = [];
  const warnedDatasets = new Set();

  const checkBinding = ({ dataSource, context, outputFields = [], transform = null }) => {
    if (!isPlainObject(dataSource) || typeof dataSource.ref !== 'string') return;
    const ref = dataSource.ref;
    const ds = datasets.get(ref);
    if (!ds) {
      if (!warnedDatasets.has(ref)) {
        warnedDatasets.add(ref);
        warnings.push({
          file: fileLabel,
          dataset: ref,
          message: `dataset "${ref}" is not declared in datasets/; skipping column check`,
        });
      }
      return;
    }

    const query = dataSource.query;
    if (!isPlainObject(query) || !Array.isArray(query.select)) return;

    const selectAliases = new Set();
    const queryOutputCols = new Set();
    let hasUnaggregatedStar = false;

    for (const item of query.select) {
      if (!isPlainObject(item) || typeof item.col !== 'string') continue;
      if (item.col === '*') {
        if (!item.agg) hasUnaggregatedStar = true;
        if (item.as) {
          selectAliases.add(item.as);
          queryOutputCols.add(item.as);
        }
      } else {
        if (!ds.columns.has(item.col)) {
          errors.push({
            file: fileLabel,
            dataset: ref,
            column: item.col,
            message: `${context}: select column "${item.col}" does not exist in declared dataset "${ref}"`,
          });
        }
        if (item.as) {
          selectAliases.add(item.as);
          queryOutputCols.add(item.as);
        } else {
          queryOutputCols.add(item.col);
        }
      }
    }

    for (const w of query.where || []) {
      if (isPlainObject(w) && typeof w.col === 'string' && !ds.columns.has(w.col)) {
        errors.push({
          file: fileLabel,
          dataset: ref,
          column: w.col,
          message: `${context}: where column "${w.col}" does not exist in declared dataset "${ref}"`,
        });
      }
    }

    for (const col of query.groupBy || []) {
      if (typeof col === 'string' && !ds.columns.has(col)) {
        errors.push({
          file: fileLabel,
          dataset: ref,
          column: col,
          message: `${context}: groupBy column "${col}" does not exist in declared dataset "${ref}"`,
        });
      }
    }

    for (const o of query.orderBy || []) {
      if (
        isPlainObject(o) &&
        typeof o.col === 'string' &&
        !ds.columns.has(o.col) &&
        !selectAliases.has(o.col)
      ) {
        errors.push({
          file: fileLabel,
          dataset: ref,
          column: o.col,
          message: `${context}: orderBy column "${o.col}" does not exist in declared dataset "${ref}"`,
        });
      }
    }

    const availableAfterQuery = hasUnaggregatedStar
      ? new Set([...ds.columns, ...queryOutputCols])
      : new Set(queryOutputCols);

    const availableAfterTransform = new Set(availableAfterQuery);
    if (isPlainObject(transform)) {
      if (isPlainObject(transform.filterIn) && typeof transform.filterIn.col === 'string') {
        const col = transform.filterIn.col;
        if (!availableAfterQuery.has(col)) {
          errors.push({
            file: fileLabel,
            dataset: ref,
            column: col,
            message: `${context}: transform.filterIn column "${col}" is not produced by query on dataset "${ref}"`,
          });
        }
      }
      if (isPlainObject(transform.fold)) {
        for (const col of transform.fold.columns || []) {
          if (typeof col === 'string' && !availableAfterQuery.has(col)) {
            errors.push({
              file: fileLabel,
              dataset: ref,
              column: col,
              message: `${context}: transform.fold column "${col}" is not produced by query on dataset "${ref}"`,
            });
          }
        }
        for (const alias of transform.fold.as || []) {
          if (typeof alias === 'string') availableAfterTransform.add(alias);
        }
      }
    }

    for (const { label, field } of outputFields) {
      if (typeof field !== 'string') continue;
      if (!availableAfterTransform.has(field)) {
        errors.push({
          file: fileLabel,
          dataset: ref,
          column: field,
          message: `${context}: ${label} "${field}" is not produced by query on declared dataset "${ref}"`,
        });
      }
    }
  };

  if (isPlainObject(doc.asOf) && isPlainObject(doc.asOf.dataSource)) {
    checkBinding({
      dataSource: doc.asOf.dataSource,
      context: 'asOf',
      outputFields: doc.asOf.field ? [{ label: 'asOf.field', field: doc.asOf.field }] : [],
    });
  }

  for (const b of walkV2Blocks(doc.blocks)) {
    const ctx = `block "${b.id || b.type}"`;
    if (b.type === 'kpis' && Array.isArray(b.tiles)) {
      for (const tile of b.tiles) {
        if (!isPlainObject(tile) || !isPlainObject(tile.dataSource)) continue;
        checkBinding({
          dataSource: tile.dataSource,
          context: `${ctx}.tile "${tile.id || tile.label}"`,
          outputFields: tile.field ? [{ label: 'field', field: tile.field }] : [],
        });
      }
    } else if (b.type === 'chart' && isPlainObject(b.dataSource)) {
      const c = isPlainObject(b.chart) ? b.chart : {};
      const fields = [];
      for (const key of ['x', 'y', 'series', 'category', 'value']) {
        if (typeof c[key] === 'string') fields.push({ label: `chart.${key}`, field: c[key] });
      }
      checkBinding({
        dataSource: b.dataSource,
        context: ctx,
        outputFields: fields,
        transform: b.transform,
      });
    } else if (b.type === 'vega' && isPlainObject(b.dataSource)) {
      checkBinding({ dataSource: b.dataSource, context: ctx });
    } else if (b.type === 'table' && isPlainObject(b.dataSource)) {
      const fields = Array.isArray(b.columns)
        ? b.columns
            .filter((col) => isPlainObject(col) && typeof col.field === 'string')
            .map((col) => ({ label: 'column.field', field: col.field }))
        : [];
      checkBinding({ dataSource: b.dataSource, context: ctx, outputFields: fields });
    } else if (b.type === 'embed' && Array.isArray(b.datasets)) {
      for (const ref of b.datasets) {
        if (typeof ref === 'string' && !datasets.has(ref) && !warnedDatasets.has(ref)) {
          warnedDatasets.add(ref);
          warnings.push({
            file: fileLabel,
            dataset: ref,
            message: `dataset "${ref}" is not declared in datasets/; skipping column check`,
          });
        }
      }
    }
  }

  return { errors, warnings };
}

/**
 * Validate all dashboard documents in a content repository directory.
 */
export function checkDashboards({
  root = process.cwd(),
  dashboardsDir = join(root, 'dashboards'),
  datasetsDir = join(root, 'datasets'),
  requireSharedVisibility = true,
} = {}) {
  const { datasets, errors: datasetErrors } = loadDeclaredDatasets(datasetsDir, { root });
  const errors = [...datasetErrors];
  const warnings = [];
  const checked = [];
  const seenKeys = new Set();

  const files = walkFiles(dashboardsDir).filter((f) => f.endsWith('.json'));
  for (const abs of files) {
    const rel = relative(root, abs).replaceAll('\\', '/');
    let doc;
    try {
      doc = JSON.parse(readFileSync(abs, 'utf8'));
    } catch (err) {
      errors.push({ file: rel, message: `invalid JSON: ${err.message}` });
      continue;
    }

    if (!isPlainObject(doc)) {
      errors.push({ file: rel, message: 'dashboard document must be a JSON object' });
      continue;
    }

    let docErrors;
    if (doc.schema === 'pulse.dashboard.v1') {
      docErrors = validateDashboardV1(doc);
    } else if (doc.schema === 'pulse.dashboard.v2') {
      docErrors = validateDashboardV2(doc);
    } else {
      errors.push({ file: rel, message: `unknown schema ${JSON.stringify(doc.schema)}` });
      continue;
    }

    for (const msg of docErrors) errors.push({ file: rel, message: msg });

    if (requireSharedVisibility && doc.visibility !== 'shared') {
      errors.push({
        file: rel,
        message: 'content repo dashboards must have visibility="shared"',
      });
    }

    if (typeof doc.section === 'string' && typeof doc.id === 'string') {
      const key = `${doc.section}/${doc.id}`;
      if (seenKeys.has(key)) {
        errors.push({ file: rel, message: `duplicate dashboard key "${key}"` });
      }
      seenKeys.add(key);
    }

    if (doc.schema === 'pulse.dashboard.v2' && docErrors.length === 0) {
      const binding = checkV2ColumnBindings(doc, datasets, rel);
      errors.push(...binding.errors);
      warnings.push(...binding.warnings);
    }

    checked.push({
      file: rel,
      schema: doc.schema,
      key:
        typeof doc.section === 'string' && typeof doc.id === 'string'
          ? `${doc.section}/${doc.id}`
          : null,
    });
  }

  return {
    ok: errors.length === 0,
    checkedCount: checked.length,
    declaredDatasets: [...datasets.keys()].sort(),
    checked,
    warnings,
    errors,
  };
}

function parseCliArgs(argv) {
  const opts = {
    root: process.cwd(),
    dashboardsDir: null,
    datasetsDir: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] || '');
    else if (a === '--dashboards') opts.dashboardsDir = resolve(argv[++i] || '');
    else if (a === '--datasets') opts.datasetsDir = resolve(argv[++i] || '');
    else if (a === '--json') opts.json = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return {
    root: opts.root,
    dashboardsDir: opts.dashboardsDir || join(opts.root, 'dashboards'),
    datasetsDir: opts.datasetsDir || join(opts.root, 'datasets'),
    json: opts.json,
  };
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = checkDashboards(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const w of result.warnings) {
      console.warn(`::warning file=${w.file}::${w.message}`);
    }
    for (const e of result.errors) {
      console.error(`::error file=${e.file}::${e.message}`);
    }
    if (result.ok) {
      console.log(
        `dashboards ok (${result.checkedCount} checked, ${result.warnings.length} warnings)`,
      );
    }
  }
  process.exit(result.ok ? 0 : 1);
}
