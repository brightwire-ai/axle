import { clampGrid, DEFAULT_COLS } from '../layout';
import type { DashboardSpec, KpiMetric, Panel, VegaLitePanel } from '../types';
import { humanize } from './format';
import type {
  Block,
  ChartBlock,
  ChartSpec,
  ChartTransform,
  DashboardDocV2,
  KpisBlock,
  KpiTile,
  ValueFormat,
} from './types';
import { DASHBOARD_V2_SCHEMA } from './types';

/**
 * Convert a pulse.dashboard.v1 grid into a pulse.dashboard.v2 document.
 *
 * The grid is read as a page: panels sorted by row then column; panels that
 * share a row band become `columns`; full-width markdown panels that are only
 * a heading (plus an optional one-liner) become `section` headers and own the
 * blocks that follow; single-value Vega text marks become KPI tiles and
 * neighbouring tiles merge into one KPI band; simple Vega bar/line/area
 * encodings become native charts; anything the small chart layer cannot
 * express stays a `vega` block so nothing is lost. Tables and kiosk panels map
 * 1:1. The result is deterministic and idempotent for a given input.
 */

type Grid = { x: number; y: number; w: number; h: number };
type Placed = { panel: Panel; grid: Grid };

const HEADING_RE = /^\s*#{1,4}\s+([^\n]+)\n?([\s\S]*)$/;

function headingOnly(content: string): { title: string; subtitle?: string } | null {
  const m = HEADING_RE.exec(content);
  if (!m) return null;
  const rest = m[2].trim();
  if (rest.length > 220 || rest.split('\n').filter((l) => l.trim()).length > 2) return null;
  return { title: m[1].trim(), subtitle: rest ? stripInline(rest) : undefined };
}

function stripInline(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** d3-format-ish string -> ValueFormat. */
export function formatFromD3(fmt: unknown, fallback: ValueFormat = 'number'): ValueFormat {
  if (typeof fmt !== 'string') return fallback;
  if (fmt.includes('$')) return 'usd';
  if (fmt.endsWith('%')) return 'ratio';
  if (fmt.includes('s')) return 'compact';
  if (/\.0f$/.test(fmt) || fmt === 'd') return 'integer';
  return 'number';
}

function fieldOf(enc: unknown): string | null {
  if (typeof enc !== 'object' || enc === null) return null;
  const f = (enc as { field?: unknown }).field;
  return typeof f === 'string' ? f : null;
}
function typeOf(enc: unknown): string | null {
  if (typeof enc !== 'object' || enc === null) return null;
  const t = (enc as { type?: unknown }).type;
  return typeof t === 'string' ? t : null;
}
function sortOf(enc: unknown): string[] | undefined {
  if (typeof enc !== 'object' || enc === null) return undefined;
  const s = (enc as { sort?: unknown }).sort;
  return Array.isArray(s) && s.every((x) => typeof x === 'string') ? (s as string[]) : undefined;
}
function domainOf(enc: unknown): string[] | undefined {
  if (typeof enc !== 'object' || enc === null) return undefined;
  const scale = (enc as { scale?: { domain?: unknown } }).scale;
  const d = scale?.domain;
  return Array.isArray(d) && d.every((x) => typeof x === 'string') ? (d as string[]) : undefined;
}
function markType(spec: Record<string, unknown>): string | null {
  const m = spec.mark;
  if (typeof m === 'string') return m;
  if (typeof m === 'object' && m !== null)
    return typeof (m as { type?: unknown }).type === 'string' ? (m as { type: string }).type : null;
  return null;
}

/** A Vega text mark bound to a single row = a KPI tile in disguise. */
export function vegaTextTile(panel: VegaLitePanel): KpiTile | null {
  const spec = panel.spec;
  if (markType(spec) !== 'text' || !panel.dataSource) return null;
  const enc = (spec.encoding ?? {}) as Record<string, unknown>;
  const field = fieldOf(enc.text);
  if (!field) return null;
  const limit = (panel.dataSource.query as { limit?: unknown }).limit;
  if (limit !== undefined && limit !== 1) return null;
  const textEnc = enc.text as { format?: unknown; type?: unknown };
  if (textEnc.type === 'nominal' || textEnc.type === 'ordinal') return null; // a label, not a figure
  return {
    id: panel.id,
    label: panel.title ?? humanize(field),
    format: formatFromD3(textEnc.format),
    dataSource: panel.dataSource,
    field,
  };
}

/** Parse the two transform shapes the chart layer supports; null = unsupported transform present. */
function transformOf(
  spec: Record<string, unknown>,
): { ok: true; transform?: ChartTransform; labels?: Record<string, string> } | { ok: false } {
  const list = spec.transform;
  if (!Array.isArray(list) || list.length === 0) return { ok: true };
  const out: ChartTransform = {};
  const labels: Record<string, string> = {};
  for (const t of list as Record<string, unknown>[]) {
    if (typeof t.filter === 'string') {
      // datum.metric === 'a' || datum.metric === 'b'
      const parts = t.filter.split('||').map((p) => p.trim());
      const cols = new Set<string>();
      const values: string[] = [];
      for (const p of parts) {
        const m = /^datum\.([A-Za-z_][A-Za-z0-9_]*)\s*===?\s*'([^']*)'$/.exec(p);
        if (!m) return { ok: false };
        cols.add(m[1]);
        values.push(m[2]);
      }
      if (cols.size !== 1) return { ok: false };
      out.filterIn = { col: [...cols][0], values };
    } else if (Array.isArray(t.fold)) {
      const as =
        Array.isArray(t.as) && t.as.length === 2
          ? (t.as as [string, string])
          : (['key', 'value'] as [string, string]);
      out.fold = { columns: t.fold as string[], as };
    } else if (typeof t.calculate === 'string' && typeof t.as === 'string') {
      // datum.series === 'lz' ? 'Load Zone' : 'Hub'  -> labels for the fold
      const m =
        /^datum\.([A-Za-z_][A-Za-z0-9_]*)\s*===?\s*'([^']*)'\s*\?\s*'([^']*)'\s*:\s*'([^']*)'$/.exec(
          t.calculate.trim(),
        );
      if (!m) return { ok: false };
      labels[m[2]] = m[3];
      labels.__else = m[4];
      labels.__as = t.as;
    } else {
      return { ok: false };
    }
  }
  if (out.fold && Object.keys(labels).length) {
    const cols = out.fold.columns;
    out.fold.labels = Object.fromEntries(
      cols.map((c) => [c, labels[c] ?? labels.__else ?? humanize(c)]),
    );
  }
  return { ok: true, transform: Object.keys(out).length ? out : undefined, labels };
}

/** Map a simple Vega-Lite panel to a native chart; null when it needs the vega escape hatch. */
export function vegaToChart(
  panel: VegaLitePanel,
): { chart: ChartSpec; transform?: ChartTransform; seriesField?: string } | null {
  const spec = panel.spec;
  if (!panel.dataSource) return null;
  for (const k of ['layer', 'hconcat', 'vconcat', 'repeat', 'params', 'selection'])
    if (k in spec) return null;
  const tr = transformOf(spec);
  if (!tr.ok) return null;
  const enc = (spec.encoding ?? {}) as Record<string, unknown>;
  const mark = markType(spec);

  // Faceted small multiples (one sparkline per series)
  const facet = spec.facet as Record<string, unknown> | undefined;
  const facetField = facet
    ? (fieldOf(facet) ?? fieldOf(facet.row) ?? fieldOf(facet.column))
    : (fieldOf(spec.column) ?? fieldOf(spec.row));
  const inner = (spec.spec ?? spec) as Record<string, unknown>;
  const innerEnc = (inner.encoding ?? enc) as Record<string, unknown>;
  if (facetField && ['line', 'area'].includes(markType(inner) ?? '')) {
    const x = fieldOf(innerEnc.x),
      y = fieldOf(innerEnc.y);
    if (!x || !y) return null;
    return {
      chart: {
        kind: 'sparklines',
        x,
        y,
        series: facetField,
        seriesOrder: sortOf(facet ?? spec.column),
      },
      transform: tr.transform,
    };
  }
  if (!mark) return null;

  const x = fieldOf(enc.x),
    y = fieldOf(enc.y);
  const xType = typeOf(enc.x),
    yType = typeOf(enc.y);
  const series = fieldOf(enc.color) ?? undefined;
  const yFormat = formatFromD3((enc.y as { axis?: { format?: unknown } })?.axis?.format, 'number');
  const seriesOrder = domainOf(enc.color) ?? sortOf(enc.color);
  // A fold renames the series column; keep the folded alias.
  const foldedSeries = tr.transform?.fold ? tr.transform.fold.as[0] : undefined;
  const effSeries = series && tr.labels?.__as === series ? foldedSeries : series;

  if (mark === 'bar') {
    const stackX = (enc.x as { stack?: unknown })?.stack;
    // one proportional strip: quantitative x, no category axis, color = category
    if (
      !y &&
      x &&
      xType === 'quantitative' &&
      series &&
      (stackX === 'normalize' || stackX === true)
    ) {
      return {
        chart: { kind: 'strip', category: series, value: x, sort: seriesOrder, format: yFormat },
        transform: tr.transform,
      };
    }
    if (!x || !y) return null;
    const horizontal = yType === 'nominal' || yType === 'ordinal';
    const cat = horizontal ? y : x,
      val = horizontal ? x : y;
    const catEnc = horizontal ? enc.y : enc.x;
    const stack = horizontal
      ? (enc.x as { stack?: unknown })?.stack
      : (enc.y as { stack?: unknown })?.stack;
    const chart: ChartSpec = {
      kind: 'bar',
      x: cat,
      y: val,
      orient: horizontal ? 'horizontal' : 'vertical',
      xType: typeOf(catEnc) === 'temporal' ? 'time' : 'category',
      format: formatFromD3(
        (horizontal
          ? (enc.x as { axis?: { format?: unknown } })
          : (enc.y as { axis?: { format?: unknown } })
        )?.axis?.format,
        'number',
      ),
      sort: sortOf(catEnc),
    };
    if (effSeries && effSeries !== cat) {
      chart.series = effSeries;
      chart.seriesOrder = seriesOrder;
      if (stack === 'normalize') chart.stack = 'normalize';
      else if (stack !== null && stack !== false) chart.stack = true;
    }
    if (chart.sort === undefined && chart.xType === 'category') {
      const cats = (spec.encoding as Record<string, { sort?: unknown }>)[horizontal ? 'y' : 'x']
        ?.sort;
      if (Array.isArray(cats)) chart.sort = cats.map(String);
    }
    return { chart, transform: tr.transform };
  }
  if (mark === 'line' || mark === 'area' || mark === 'point' || mark === 'trail') {
    if (!x || !y) return null;
    return {
      chart: {
        kind: 'line',
        x,
        y,
        series: effSeries,
        area: mark === 'area',
        format: yFormat,
        seriesOrder,
        xType: xType === 'temporal' ? 'time' : 'category',
      },
      transform: tr.transform,
    };
  }
  return null;
}

function kpiMetricToTile(m: KpiMetric): KpiTile {
  const tile: KpiTile = { id: m.key, label: m.label };
  if (m.unit) tile.unit = m.unit;
  if (m.unit === 'USD' || m.unit === '$') {
    tile.format = 'usd';
    delete tile.unit;
  }
  if ('value' in m && m.value !== undefined) tile.value = m.value;
  if (m.dataSource) tile.dataSource = m.dataSource;
  if (typeof m.delta === 'number') tile.delta = m.delta;
  if (m.sense) tile.sense = m.sense;
  if (typeof m.target === 'number') tile.target = m.target;
  if (Array.isArray(m.sparkline)) tile.sparkline = m.sparkline;
  return tile;
}

/** Convert one panel into a block (or a KPI tile to be merged). */
function panelToBlock(panel: Panel): { block: Block } | { tile: KpiTile } {
  switch (panel.type) {
    case 'markdown': {
      // some agent-authored grids carry `markdown` instead of `content`
      const md =
        typeof panel.content === 'string'
          ? panel.content
          : (((panel as { markdown?: unknown }).markdown as string | undefined) ?? '');
      return {
        block: {
          type: 'text',
          id: panel.id,
          markdown: md,
          ...(panel.description ? { note: panel.description } : {}),
        },
      };
    }
    case 'kpi':
      return {
        block: {
          type: 'kpis',
          id: panel.id,
          ...(panel.title ? { title: panel.title } : {}),
          tiles: panel.metrics.map(kpiMetricToTile),
          ...(panel.description ? { note: panel.description } : {}),
        },
      };
    case 'table':
      return {
        block: {
          type: 'table',
          id: panel.id,
          ...(panel.title ? { title: panel.title } : {}),
          columns: panel.columns.map((c) => ({
            field: c.field,
            label: c.label,
            ...(c.format ? { format: c.format === 'mono' ? ('text' as const) : c.format } : {}),
            ...(c.format && c.format !== 'text' && c.format !== 'mono'
              ? { align: 'right' as const }
              : {}),
          })),
          dataSource: panel.dataSource,
          ...(panel.emptyMessage ? { emptyMessage: panel.emptyMessage } : {}),
          ...(panel.description ? { note: panel.description } : {}),
        },
      };
    case 'html-kiosk':
      return {
        block: {
          type: 'embed',
          id: panel.id,
          ...(panel.title ? { title: panel.title } : {}),
          bundleId: panel.bundleId,
          ...(panel.bundleSha ? { bundleSha: panel.bundleSha } : {}),
          datasets: panel.datasets,
          ...(panel.refreshMs ? { refreshMs: panel.refreshMs } : {}),
        },
      };
    case 'vega-lite': {
      const tile = vegaTextTile(panel);
      if (tile) return { tile };
      const native = vegaToChart(panel);
      if (native && panel.dataSource) {
        const block: ChartBlock = {
          type: 'chart',
          id: panel.id,
          ...(panel.title ? { title: panel.title } : {}),
          chart: native.chart,
          dataSource: panel.dataSource,
          ...(native.transform ? { transform: native.transform } : {}),
          ...(panel.description ? { note: panel.description } : {}),
        };
        return { block };
      }
      return {
        block: {
          type: 'vega',
          id: panel.id,
          ...(panel.title ? { title: panel.title } : {}),
          spec: panel.spec,
          dataSource: panel.dataSource ?? { ref: 'missing', query: { select: [{ col: 'value' }] } },
          ...(panel.description ? { note: panel.description } : {}),
        },
      };
    }
    default:
      return {
        block: {
          type: 'callout',
          id: (panel as Panel).id,
          tone: 'warning',
          markdown: `Panel type \`${(panel as Panel).type}\` is not supported by the document renderer.`,
        },
      };
  }
}

/** Group placed panels into visual rows: panels whose y ranges overlap the row's band. */
function groupRows(placed: Placed[]): Placed[][] {
  const sorted = [...placed].sort((a, b) => a.grid.y - b.grid.y || a.grid.x - b.grid.x);
  const rows: Placed[][] = [];
  let current: Placed[] = [];
  let bandEnd = -1;
  for (const p of sorted) {
    if (current.length && p.grid.y >= bandEnd) {
      rows.push(current);
      current = [];
    }
    if (!current.length) bandEnd = p.grid.y + p.grid.h;
    else bandEnd = Math.max(bandEnd, p.grid.y + p.grid.h);
    current.push(p);
  }
  if (current.length) rows.push(current);
  // a row is "one visual row" only if its members do not stack vertically; split stacked columns into sequence
  return rows.flatMap((row) => {
    if (row.length <= 1) return [row];
    const y0 = row[0].grid.y;
    const sameTop = row.filter((p) => p.grid.y === y0);
    const later = row.filter((p) => p.grid.y !== y0);
    return later.length ? [sameTop, ...groupRows(later)] : [row];
  });
}

const FOOTER_TITLES = /^(source|sources|notes?|about|footer|attribution|credits)$/i;
const LEDE_TITLES = /^(about|takeaway|intro|introduction|welcome|summary|overview)$/i;

export function convertV1ToV2(
  spec: DashboardSpec,
  opts: { now?: () => string; id?: string } = {},
): DashboardDocV2 {
  const cols = spec.layout?.cols || DEFAULT_COLS;
  const placed: Placed[] = spec.panels.map((panel) => ({
    panel,
    grid: clampGrid(panel.grid, cols).grid,
  }));
  const rows = groupRows(placed);

  const doc: DashboardDocV2 = {
    schema: DASHBOARD_V2_SCHEMA,
    id: opts.id ?? spec.id,
    section: spec.section,
    title: spec.title,
    visibility: spec.visibility,
    ...(spec.owner ? { owner: spec.owner } : {}),
    ...(spec.shareToken ? { shareToken: spec.shareToken } : {}),
    ...(spec.publicMeta ? { publicMeta: spec.publicMeta } : {}),
    ...(spec.createdAt ? { createdAt: spec.createdAt } : {}),
    ...(spec.updatedAt ? { updatedAt: spec.updatedAt } : {}),
    eyebrow: humanize(spec.section),
    blocks: [],
    migratedFrom: {
      schema: 'pulse.dashboard.v1',
      id: spec.id,
      section: spec.section,
      convertedAt: (opts.now ?? (() => new Date().toISOString()))(),
    },
  };
  const desc = (spec as { description?: string }).description;
  if (desc) doc.summary = desc;

  const top: Block[] = [];
  let currentSection: Block[] | null = null;
  const target = () => currentSection ?? top;

  const pushBlockOrTile = (
    list: Block[],
    item: { block: Block } | { tile: KpiTile },
    title?: string,
  ) => {
    if ('block' in item) {
      list.push(item.block);
      return;
    }
    const last = list[list.length - 1];
    if (last && last.type === 'kpis' && last.id.startsWith('kpis-')) {
      last.tiles.push(item.tile);
      return;
    }
    const kpis: KpisBlock = {
      type: 'kpis',
      id: `kpis-${item.tile.id}`,
      tiles: [item.tile],
      ...(title ? { title } : {}),
    };
    list.push(kpis);
  };

  rows.forEach((row, ri) => {
    const isFirst = ri === 0;
    const isLast = ri === rows.length - 1;
    if (row.length === 1) {
      const { panel, grid } = row[0];
      const fullWidth = grid.w >= cols;
      if (panel.type === 'markdown' && fullWidth) {
        const content =
          typeof panel.content === 'string'
            ? panel.content
            : (((panel as { markdown?: unknown }).markdown as string | undefined) ?? '');
        const h = headingOnly(content);
        if (
          isFirst &&
          !doc.summary &&
          (LEDE_TITLES.test(panel.title ?? '') || (h && grid.h <= 3))
        ) {
          // lede: a leading heading becomes the eyebrow, the rest the summary
          const lead = HEADING_RE.exec(content);
          if (lead) {
            doc.eyebrow = lead[1].trim();
            const rest = stripInline(lead[2]);
            if (rest) doc.summary = rest;
          } else doc.summary = stripInline(content);
          return;
        }
        if (isLast && FOOTER_TITLES.test(panel.title ?? '')) {
          doc.footer = content.trim();
          return;
        }
        if (h && !isFirst) {
          const sec: Block = {
            type: 'section',
            id: panel.id,
            title: h.title,
            ...(h.subtitle ? { subtitle: h.subtitle } : {}),
            blocks: [],
          };
          top.push(sec);
          currentSection = sec.blocks;
          return;
        }
        target().push({
          type: 'text',
          id: panel.id,
          markdown: content,
          tone: isFirst ? 'takeaway' : 'default',
          ...(panel.title && !h ? { title: panel.title } : {}),
        });
        return;
      }
      if (
        panel.type === 'vega-lite' &&
        panel.title &&
        /refreshed|as of|updated/i.test(panel.title) &&
        vegaTextTile(panel) === null &&
        panel.dataSource
      ) {
        const enc = (panel.spec.encoding ?? {}) as Record<string, unknown>;
        const field = fieldOf(enc.text);
        const selectCols = (
          (panel.dataSource.query as { select?: { col: string }[] }).select ?? []
        ).map((s) => s.col);
        const stamp =
          selectCols.find((c) => /_ts$|timestamp|updated|refreshed/i.test(c)) ??
          field ??
          selectCols[0];
        if (stamp) {
          doc.asOf = { dataSource: panel.dataSource, field: stamp, label: 'Data refreshed' };
          return;
        }
      }
      pushBlockOrTile(target(), panelToBlock(panel), panel.title);
      return;
    }
    // side by side
    const items = row.map(({ panel }) => panelToBlock(panel));
    if (items.every((i) => 'tile' in i)) {
      // one KPI band per visual row (rows stay rows; the band lays its tiles out)
      const tiles = items.map((i) => (i as { tile: KpiTile }).tile);
      target().push({ type: 'kpis', id: `kpis-${tiles[0].id}`, tiles });
      return;
    }
    const children: Block[] = [];
    const ratio: number[] = [];
    items.forEach((item, i) => {
      const before = children.length;
      pushBlockOrTile(children, item, row[i].panel.title);
      if (children.length > before) ratio.push(row[i].grid.w);
      else ratio[ratio.length - 1] += row[i].grid.w; // tile merged into the previous band
    });
    if (children.length === 1) {
      target().push(children[0]);
      return;
    }
    target().push({ type: 'columns', id: `row-${row[0].panel.id}`, ratio, blocks: children });
  });

  doc.blocks = top;
  if (doc.blocks.length === 0)
    doc.blocks.push({
      type: 'text',
      id: 'empty',
      markdown: '_This dashboard has no content yet._',
    });
  return doc;
}
