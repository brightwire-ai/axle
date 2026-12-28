/**
 * Pulse Dashboards — shared types (spike).
 *
 * The production schema (pulse.dashboard.v1) is defined in docs/dashboards-plan.md.
 * For the spike we implement the panel union + a minimal dashboard envelope so the
 * renderer is already shaped for the production build.
 */

export type PanelType =
  | 'kpi'
  | 'vega-lite'
  | 'echarts'
  | 'plotly'
  | 'markdown'
  | 'table'
  /** Sandboxed HTML kiosk panel (TENANT_B canary; fleet decision deferred). */
  | 'html-kiosk';

export interface GridPos {
  x: number;
  y: number;
  w: number; // out of layout.cols
  h: number;
}

export interface BasePanel {
  id: string;
  type: PanelType;
  title?: string;
  /**
   * Optional plain-English caption rendered **inside the same panel card**
   * below the chart/table body (not a separate grid panel).
   * Supports the same lightweight markdown subset as markdown panels
   * (bold, code, safe links).
   */
  description?: string;
  grid: GridPos;
}

/**
 * Delta semantic for KPI v2.
 * - `up-good`: increase is healthy (revenue, conversion)
 * - `up-bad`: increase is unhealthy (churn, error rate, cost)
 */
export type KpiDeltaSense = 'up-good' | 'up-bad';

/**
 * Single KPI metric.
 *
 * **Legacy (v1):** `{ key, label, unit? }` — value from bound demo payload
 * `data.kpis[key]`. Still fully supported.
 *
 * **v2:** optional `value` (static) and/or `dataSource` (structured query),
 * plus `delta`, `sense`, `target`, `sparkline`. Missing v2 fields degrade
 * cleanly (no broken layout).
 *
 * **dataSource aggregate contract:** query must resolve to rows where the
 * scalar is taken from `row[0]` — prefer field `value`, else first finite
 * numeric field on that row (see `extractKpiScalar` in `lib/dashboards/kpi.ts`).
 */
export interface KpiMetric {
  /** Stable id; also legacy lookup key into `data.kpis`. */
  key: string;
  label: string;
  unit?: string;
  /** Static scalar (v2). Wins over demo payload when set (including null). */
  value?: number | null;
  /**
   * Named dataset + structured query (v2). Resolves via
   * `fetchDataSourceRows` (authed or public token path).
   * No raw SQL — same contract as table/vega panels.
   */
  dataSource?: DataSourceRef;
  /**
   * Change vs prior period (v2). Authoring convention: percent change
   * (e.g. `12.5` → "▲ 12.5%"). Sign indicates direction (positive = up).
   */
  delta?: number;
  /** Semantic coloring for delta; default `up-good`. */
  sense?: KpiDeltaSense;
  /** Goal value (v2) — small progress bar value/target. */
  target?: number;
  /** Inline history (v2) — mini SVG polyline. */
  sparkline?: number[];
}

export interface KpiPanel extends BasePanel {
  type: 'kpi';
  metrics: KpiMetric[];
}

/**
 * How a panel gets its data. Either:
 * - dataKey: read from the dashboard's single bound payload (spike/demo path), or
 * - dataSource: query a named dataset via the query API (production path).
 */
export interface DataSourceRef {
  /** dataset name (pulse.dataset.v1) within the spoke's datasets bucket */
  ref: string;
  /** structured query sent to /api/datasets/<ref>/query */
  query: Record<string, unknown>;
}

export interface VegaLitePanel extends BasePanel {
  type: 'vega-lite';
  /** Vega-Lite spec; `data.values` is injected by the renderer */
  spec: Record<string, unknown>;
  /** demo/spike path: read from the dashboard's single bound payload */
  dataKey?: 'hourly' | 'daily';
  /** production path: query a named dataset */
  dataSource?: DataSourceRef;
}

export interface EChartsPanel extends BasePanel {
  type: 'echarts';
  /** Builder id — renderer maps to an ECharts option built from data */
  builder: 'temp-heatmap';
}

export interface PlotlyPanel extends BasePanel {
  type: 'plotly';
  builder: 'temp-precip-combo';
}

export interface MarkdownPanel extends BasePanel {
  type: 'markdown';
  content: string;
}

export interface TableColumn {
  /** row field key */
  field: string;
  /** header label */
  label: string;
  /** optional monospace / muted styling hint */
  format?: 'text' | 'mono' | 'number' | 'percent' | 'usd';
}

/**
 * Simple HTML table bound to a named dataset query.
 * Prefer this over vega-lite bars for assignment maps and small leaderboards.
 */
export interface TablePanel extends BasePanel {
  type: 'table';
  columns: TableColumn[];
  dataSource: DataSourceRef;
  /** optional empty-state copy */
  emptyMessage?: string;
}

/**
 * Sandboxed HTML kiosk panel.
 *
 * Renders a tenant kiosk bundle served from the tenant dashboards bucket
 * (`/kiosk/<bundleId>[@<sha>]/`) inside a sandboxed iframe. Data reaches the bundle only via postMessage after the
 * parent resolves structured dataset queries (authed or public-token path).
 *
 * Security constraints (enforced in validate + renderer):
 * - bundleId is a tight slug; no remote script URLs in the panel spec
 * - iframe sandbox = allow-scripts only (no same-origin, no top-nav)
 * - datasets must be listed; public mint still requires publicSafe
 */
export interface HtmlKioskPanel extends BasePanel {
  type: 'html-kiosk';
  /** Tenant bundle published to gs://<tenant>-dashboards/kiosk/<bundleId>@<sha>/ by the content repo CI. */
  bundleId: string;
  /** Pinned revision; when omitted the framework follows kiosk/<bundleId>/current. */
  bundleSha?: string;
  /**
   * Named datasets the bundle may request. Parent only fulfills refs in this
   * list (and public path still requires publicSafe + extractDatasetRefs).
   */
  datasets: string[];
  /** Optional poll interval for the parent refresh loop (ms). Default 30000. */
  refreshMs?: number;
}

export type Panel =
  | KpiPanel
  | VegaLitePanel
  | EChartsPanel
  | PlotlyPanel
  | MarkdownPanel
  | TablePanel
  | HtmlKioskPanel;

export interface PublicDashboardMeta {
  /** Keycloak sub (or email) of the admin who minted the public link */
  mintedBy?: string;
  /** ISO timestamp when the public link was minted */
  mintedAt?: string;
}

export interface DashboardSpec {
  schema: 'pulse.dashboard.v1';
  id: string;
  section: string;
  title: string;
  /** Optional one-paragraph description (authored by agents; shown by the document renderer as the lede). */
  description?: string;
  visibility: 'shared' | 'private' | 'public';
  /** required when visibility=private; the Keycloak sub of the author */
  owner?: string;
  /** required when visibility=public; unguessable share token (20–64 url-safe chars) */
  shareToken?: string;
  /** Audit metadata for public mint (non-authoritative) */
  publicMeta?: PublicDashboardMeta;
  createdAt?: string;
  updatedAt?: string;
  layout: { cols: number };
  panels: Panel[];
}

export interface WeatherDemoData {
  schema: string;
  location: string;
  units: { temp: string; precip: string; wind: string };
  fetchedAt: string;
  kpis: {
    currentTemp: number | null;
    todayHigh: number | null;
    todayLow: number | null;
    precipTotal: number | null;
  };
  hourly: { time: string; temp: number; precip: number; wind: number }[];
  daily: { date: string; tmin: number; tmax: number; precip: number }[];
}
