/**
 * Pulse dashboards, document model (pulse.dashboard.v2).
 *
 * A v2 dashboard is a *document*, not a grid of boxes: a header (eyebrow, title,
 * lede, as-of), then blocks in reading order. Sections carry the structure;
 * KPI bands, charts, tables and prose sit inside them. Everything renders to
 * HTML on the server from rows the framework resolves through the unchanged
 * dataset contract (pulse.dataset.v1, structured queries, bucket read-only).
 *
 * The schema published in axle/schemas/pulse-dashboard.v2.json is the source of
 * truth for tenant content; these types mirror it for the renderer/converter.
 */

import type { DataSourceRef, KpiDeltaSense } from '../types';

export type { DataSourceRef, KpiDeltaSense };

export const DASHBOARD_V2_SCHEMA = 'pulse.dashboard.v2' as const;

/** Value formats shared by KPI tiles, charts and tables. */
export type ValueFormat =
  | 'text'
  | 'integer'
  | 'number'
  | 'compact'
  | 'usd'
  | 'percent' // value already in percent units (12.5 -> 12.5%)
  | 'ratio' // 0..1 -> percent (0.125 -> 12.5%)
  | 'date'
  | 'datetime';

export interface KpiTile {
  id: string;
  label: string;
  unit?: string;
  format?: ValueFormat;
  /** Static value; wins when no dataSource. */
  value?: number | null;
  /** Row[0] of the query; `field` picks the column (default: `value`, else first numeric). */
  dataSource?: DataSourceRef;
  field?: string;
  delta?: number;
  sense?: KpiDeltaSense;
  target?: number;
  sparkline?: number[];
  /** One-line context under the value (e.g. "vs. 30 days ago"). */
  note?: string;
}

/** Post-query, server-side shaping (kept tiny on purpose; pipelines pre-shape data). */
export interface ChartTransform {
  /** Keep rows whose `col` is one of `values`. */
  filterIn?: { col: string; values: (string | number | boolean)[] };
  /** Widen-to-long: turn columns into (series, value) rows. */
  fold?: { columns: string[]; as: [string, string]; labels?: Record<string, string> };
}

export interface BarChart {
  kind: 'bar';
  /** Category (or time) column. */
  x: string;
  /** Measure column. */
  y: string;
  /** Optional series column (grouped/stacked). */
  series?: string;
  stack?: boolean | 'normalize';
  orient?: 'vertical' | 'horizontal';
  xType?: 'category' | 'time';
  format?: ValueFormat;
  /** Fixed category or series order (also fixes color assignment). */
  sort?: string[];
  seriesOrder?: string[];
  /** Direct labels: none, the extremes/ends, or every bar (small n only). */
  labels?: 'none' | 'ends' | 'all';
}

export interface LineChart {
  kind: 'line';
  x: string;
  y: string;
  series?: string;
  area?: boolean;
  format?: ValueFormat;
  seriesOrder?: string[];
  xType?: 'time' | 'category';
}

/** One proportional 100% bar (part-to-whole "strip"), with a legend. */
export interface StripChart {
  kind: 'strip';
  category: string;
  value: string;
  sort?: string[];
  format?: ValueFormat;
}

/** Small multiples: one sparkline per series. */
export interface SparklinesChart {
  kind: 'sparklines';
  x: string;
  y: string;
  series: string;
  seriesOrder?: string[];
  format?: ValueFormat;
}

export type ChartSpec = BarChart | LineChart | StripChart | SparklinesChart;

export interface TableColumnV2 {
  field: string;
  label: string;
  format?: ValueFormat;
  align?: 'left' | 'right';
}

interface BlockBase {
  id: string;
  title?: string;
  /** Short line under the title. */
  subtitle?: string;
  /** Plain-English caption under the body (inline markdown subset). */
  note?: string;
}

export interface SectionBlock extends BlockBase {
  type: 'section';
  title: string;
  blocks: Block[];
}

export interface TextBlock extends BlockBase {
  type: 'text';
  markdown: string;
  /** takeaway = lede/emphasis; note = small print. */
  tone?: 'default' | 'takeaway' | 'note';
}

export interface KpisBlock extends BlockBase {
  type: 'kpis';
  tiles: KpiTile[];
}

export interface ChartBlock extends BlockBase {
  type: 'chart';
  chart: ChartSpec;
  dataSource: DataSourceRef;
  transform?: ChartTransform;
  /** Plot height in px (default per kind). */
  height?: number;
}

/** Escape hatch: a Vega-Lite spec rendered client-side (legacy path). */
export interface VegaBlock extends BlockBase {
  type: 'vega';
  spec: Record<string, unknown>;
  dataSource: DataSourceRef;
}

export interface TableBlock extends BlockBase {
  type: 'table';
  columns: TableColumnV2[];
  dataSource: DataSourceRef;
  emptyMessage?: string;
}

export interface ColumnsBlock extends BlockBase {
  type: 'columns';
  /** Relative widths, one per child (defaults to equal). */
  ratio?: number[];
  blocks: Block[];
}

/** Sandboxed tenant kiosk bundle (legacy html-kiosk panels). */
export interface EmbedBlock extends BlockBase {
  type: 'embed';
  bundleId: string;
  bundleSha?: string;
  datasets: string[];
  refreshMs?: number;
}

export interface CalloutBlock extends BlockBase {
  type: 'callout';
  tone: 'info' | 'good' | 'warning' | 'critical';
  markdown: string;
}

export type Block =
  | SectionBlock
  | TextBlock
  | KpisBlock
  | ChartBlock
  | VegaBlock
  | TableBlock
  | ColumnsBlock
  | EmbedBlock
  | CalloutBlock;

export type BlockType = Block['type'];

export interface DashboardTheme {
  /** reading ~ 880px, wide ~ 1400px (default), full = no max-width. */
  width?: 'reading' | 'wide' | 'full';
  density?: 'comfortable' | 'compact';
}

export interface AsOfRef {
  dataSource: DataSourceRef;
  /** Column carrying the timestamp (default: `as_of`). */
  field?: string;
  label?: string;
}

export interface DashboardDocV2 {
  schema: typeof DASHBOARD_V2_SCHEMA;
  id: string;
  section: string;
  title: string;
  visibility: 'shared' | 'private' | 'public';
  owner?: string;
  shareToken?: string;
  publicMeta?: { mintedBy?: string; mintedAt?: string };
  createdAt?: string;
  updatedAt?: string;
  /** Small caps line above the title ("Contemporary Arts Museum Houston · ERCOT"). */
  eyebrow?: string;
  /** Lede under the title (inline markdown subset). */
  summary?: string;
  asOf?: AsOfRef;
  theme?: DashboardTheme;
  blocks: Block[];
  /** Source attribution / small print at the end (inline markdown subset). */
  footer?: string;
  /** Provenance when produced by the v1 converter. */
  migratedFrom?: { schema: 'pulse.dashboard.v1'; id: string; section: string; convertedAt: string };
}

export function isDashboardV2(doc: unknown): doc is DashboardDocV2 {
  return (
    typeof doc === 'object' &&
    doc !== null &&
    (doc as { schema?: unknown }).schema === DASHBOARD_V2_SCHEMA
  );
}

/** Depth-first walk over blocks (sections and columns included). */
export function* walkBlocks(blocks: Block[]): Generator<Block> {
  for (const b of blocks) {
    yield b;
    if (b.type === 'section' || b.type === 'columns') yield* walkBlocks(b.blocks);
  }
}
