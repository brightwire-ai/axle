import type { CSSProperties } from 'react';
import { kpiDeltaTone } from '@/lib/dashboards/kpi';
import { sparklinePath } from '@/lib/dashboards/v2/charts';
import { formatDelta, formatValue, humanize, toNumber } from '@/lib/dashboards/v2/format';
import type { Resolved } from '@/lib/dashboards/v2/resolve';
import { dataSourceKey } from '@/lib/dashboards/v2/resolve-key';
import type {
  Block,
  DashboardDocV2,
  DataSourceRef,
  KpiTile,
  TableBlock,
} from '@/lib/dashboards/v2/types';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { type ChartTheme, ChartView, TableTwin, themeFromBrand } from './charts';
import { EmbedBlockView, VegaBlockView } from './client-blocks';
import { ChartHoverLayer } from './hover';
import { Markdown, renderInline } from './markdown';

/**
 * The document renderer (pulse.dashboard.v2). A server component: it receives
 * the document and the rows already resolved for every dataSource and returns
 * HTML. The only client code is the hover layer and the two legacy wrappers
 * (Vega escape hatch, kiosk embed).
 */

export type DataLookup = Record<string, Resolved>;

export interface DocumentOptions {
  mode?: 'light' | 'dark';
  /** Brand primary hex for the single-series accent. */
  brandPrimary?: string;
  /** Rendered as a banner above the document (e.g. "converted preview"). */
  banner?: React.ReactNode;
}

function rowsFor(
  data: DataLookup,
  ds?: DataSourceRef,
): { rows: Record<string, unknown>[] } | { error: string } | null {
  if (!ds) return null;
  const r = data[dataSourceKey(ds)];
  if (!r) return { error: 'no data resolved for this source' };
  return r;
}

function Unavailable({ error }: { error: string }) {
  return (
    <p className="dv2-unavailable" role="note">
      Data unavailable: {error}
    </p>
  );
}

function tileValue(
  tile: KpiTile,
  data: DataLookup,
): { value: number | null; error?: string; asOf?: string } {
  if (tile.dataSource) {
    const r = rowsFor(data, tile.dataSource);
    if (!r) return { value: null };
    if ('error' in r) return { value: null, error: r.error };
    const row = r.rows[0];
    if (!row) return { value: null };
    const field = tile.field ?? 'value';
    let v = toNumber(row[field]);
    if (v === null && !tile.field)
      for (const x of Object.values(row)) {
        v = toNumber(x);
        if (v !== null) break;
      }
    const asOfRaw = row.as_of ?? row.as_of_ts ?? row.ts;
    return { value: v, asOf: typeof asOfRaw === 'string' ? asOfRaw : undefined };
  }
  return { value: tile.value ?? null };
}

function KpiBand({
  tiles,
  data,
  theme,
}: {
  tiles: KpiTile[];
  data: DataLookup;
  theme: ChartTheme;
}) {
  return (
    <div
      className="dv2-kpis"
      style={{ ['--dv2-kpi-count' as string]: String(Math.min(tiles.length, 6)) }}
    >
      {tiles.map((t) => {
        const { value, error } = tileValue(t, data);
        const tone = typeof t.delta === 'number' ? kpiDeltaTone(t.delta, t.sense) : 'neutral';
        const spark =
          Array.isArray(t.sparkline) && t.sparkline.length >= 2
            ? sparklinePath(t.sparkline, 96, 28)
            : null;
        const progress =
          value !== null && typeof t.target === 'number' && t.target > 0
            ? Math.max(0, Math.min(1, value / t.target))
            : null;
        return (
          <div className="dv2-kpi" key={t.id}>
            <div className="dv2-kpi-label">{t.label}</div>
            <div className="dv2-kpi-value">
              {error ? (
                <span className="dv2-kpi-missing" title={error}>
                  —
                </span>
              ) : (
                formatValue(value, t.format)
              )}
              {!error &&
              value !== null &&
              t.unit &&
              t.format !== 'usd' &&
              t.format !== 'percent' &&
              t.format !== 'ratio' ? (
                <span className="dv2-kpi-unit">{t.unit}</span>
              ) : null}
            </div>
            {typeof t.delta === 'number' || t.note ? (
              <div className="dv2-kpi-meta">
                {typeof t.delta === 'number' ? (
                  <span className={`dv2-delta dv2-delta-${tone}`}>{formatDelta(t.delta)}</span>
                ) : null}
                {t.note ? <span>{t.note}</span> : null}
              </div>
            ) : null}
            {progress !== null ? (
              // biome-ignore lint/a11y/useSemanticElements: element choice is existing markup
              <div
                className="dv2-meter"
                role="meter"
                aria-valuemin={0}
                aria-valuemax={t.target}
                aria-valuenow={value ?? undefined}
                aria-label={`${t.label} toward target ${formatValue(t.target, t.format, t.unit)}`}
              >
                <div
                  className="dv2-meter-fill"
                  style={{ width: `${progress * 100}%`, background: theme.accent }}
                />
              </div>
            ) : null}
            {/** biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior */}
            {spark && spark.d ? (
              <svg viewBox="0 0 96 28" className="dv2-kpi-spark" aria-hidden="true">
                <path
                  d={spark.d}
                  fill="none"
                  stroke={theme.accent}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {spark.last ? (
                  <circle cx={spark.last.x} cy={spark.last.y} r={2.5} fill={theme.accent} />
                ) : null}
              </svg>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function TableView({ block, data }: { block: TableBlock; data: DataLookup }) {
  const r = rowsFor(data, block.dataSource);
  if (!r) return null;
  if ('error' in r) return <Unavailable error={r.error} />;
  if (!r.rows.length) return <p className="dv2-empty">{block.emptyMessage ?? 'No rows.'}</p>;
  return (
    <div className="dv2-table-wrap">
      <table className="dv2-table">
        <thead>
          <tr>
            {block.columns.map((c) => (
              <th key={c.field} scope="col" className={c.align === 'right' ? 'dv2-num' : ''}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {r.rows.slice(0, 500).map((row, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            <tr key={i}>
              {block.columns.map((c) => (
                <td
                  key={c.field}
                  className={
                    c.align === 'right' ||
                    (c.format &&
                      c.format !== 'text' &&
                      c.format !== 'date' &&
                      c.format !== 'datetime')
                      ? 'dv2-num'
                      : ''
                  }
                >
                  {formatValue(row[c.field], c.format ?? 'text')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {r.rows.length > 500 ? (
        <p className="dv2-note">Showing the first 500 of {r.rows.length} rows.</p>
      ) : null}
    </div>
  );
}

function Frame({
  block,
  children,
  kind,
}: {
  block: Block;
  children: React.ReactNode;
  kind: string;
}) {
  const titled = 'title' in block && block.title;
  return (
    <figure className={`dv2-block dv2-frame dv2-frame-${kind}`} id={`b-${block.id}`}>
      {titled || ('subtitle' in block && block.subtitle) ? (
        <figcaption className="dv2-block-head">
          {titled ? <h3>{block.title}</h3> : null}
          {'subtitle' in block && block.subtitle ? (
            <p>{renderInline(block.subtitle, `st-${block.id}`)}</p>
          ) : null}
        </figcaption>
      ) : null}
      {children}
      {'note' in block && block.note ? (
        <p className="dv2-note">{renderInline(block.note, `n-${block.id}`)}</p>
      ) : null}
    </figure>
  );
}

/** Nominal pixel width the block will be drawn at; sizes SVG viewBoxes so text keeps its size. */
const FULL_WIDTH = 1200;

function BlockView({
  block,
  data,
  theme,
  depth,
  width = FULL_WIDTH,
}: {
  block: Block;
  data: DataLookup;
  theme: ChartTheme;
  depth: number;
  width?: number;
}) {
  switch (block.type) {
    case 'section':
      return (
        <section className="dv2-section" id={`s-${block.id}`} aria-labelledby={`sh-${block.id}`}>
          <header className="dv2-section-head">
            <h2 id={`sh-${block.id}`}>{block.title}</h2>
            {block.subtitle ? <p>{renderInline(block.subtitle, `ss-${block.id}`)}</p> : null}
          </header>
          <Blocks blocks={block.blocks} data={data} theme={theme} depth={depth + 1} width={width} />
        </section>
      );
    case 'columns': {
      const ratio =
        block.ratio && block.ratio.length === block.blocks.length
          ? block.ratio
          : block.blocks.map(() => 1);
      const style: CSSProperties = {
        ['--dv2-cols' as string]: ratio.map((r) => `minmax(0, ${r}fr)`).join(' '),
      };
      const sum = ratio.reduce((a, b) => a + b, 0) || 1;
      return (
        <div className="dv2-columns" style={style}>
          {block.blocks.map((b, i) => (
            <div className="dv2-col" key={b.id}>
              <BlockView
                block={b}
                data={data}
                theme={theme}
                depth={depth + 1}
                width={Math.round((width * ratio[i]) / sum)}
              />
            </div>
          ))}
        </div>
      );
    }
    case 'text':
      return (
        <div
          className={`dv2-block dv2-text dv2-text-${block.tone ?? 'default'}`}
          id={`b-${block.id}`}
        >
          {block.title ? <h3 className="dv2-text-title">{block.title}</h3> : null}
          <Markdown source={block.markdown} className="dv2-prose" />
          {block.note ? (
            <p className="dv2-note">{renderInline(block.note, `n-${block.id}`)}</p>
          ) : null}
        </div>
      );
    case 'callout':
      return (
        <aside className={`dv2-block dv2-callout dv2-callout-${block.tone}`} id={`b-${block.id}`}>
          <span className="dv2-callout-icon" aria-hidden="true">
            {block.tone === 'good'
              ? '✓'
              : block.tone === 'warning'
                ? '!'
                : block.tone === 'critical'
                  ? '✕'
                  : 'i'}
          </span>
          <div>
            {block.title ? (
              <strong className="dv2-callout-title">{block.title}</strong>
            ) : (
              <span className="dv2-sr">{block.tone}</span>
            )}
            <Markdown source={block.markdown} className="dv2-prose" />
          </div>
        </aside>
      );
    case 'kpis':
      return (
        <Frame block={block} kind="kpis">
          <KpiBand tiles={block.tiles} data={data} theme={theme} />
        </Frame>
      );
    case 'chart': {
      const r = rowsFor(data, block.dataSource);
      return (
        <Frame block={block} kind="chart">
          {!r ? null : 'error' in r ? (
            <Unavailable error={r.error} />
          ) : (
            <ChartView block={block} rows={r.rows} theme={theme} width={width} />
          )}
        </Frame>
      );
    }
    case 'table':
      return (
        <Frame block={block} kind="table">
          <TableView block={block} data={data} />
        </Frame>
      );
    case 'vega':
      return (
        <Frame block={block} kind="vega">
          <VegaBlockView block={block} />
        </Frame>
      );
    case 'embed':
      return (
        <Frame block={block} kind="embed">
          <EmbedBlockView block={block} />
        </Frame>
      );
  }
}

function Blocks({
  blocks,
  data,
  theme,
  depth,
  width = FULL_WIDTH,
}: {
  blocks: Block[];
  data: DataLookup;
  theme: ChartTheme;
  depth: number;
  width?: number;
}) {
  return (
    <>
      {blocks.map((b) => (
        <BlockView key={b.id} block={b} data={data} theme={theme} depth={depth} width={width} />
      ))}
    </>
  );
}

function asOfText(doc: DashboardDocV2, data: DataLookup): string | null {
  if (!doc.asOf) return null;
  const r = rowsFor(data, doc.asOf.dataSource);
  if (!r || 'error' in r || !r.rows[0]) return null;
  const row = r.rows[0];
  const v = row[doc.asOf.field ?? 'as_of'] ?? row.as_of ?? row.as_of_ts ?? row.ts;
  if (v === undefined || v === null) return null;
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? formatValue(s, 'datetime') : s;
}

export function DashboardDocument({
  doc,
  data,
  options = {},
}: {
  doc: DashboardDocV2;
  data: DataLookup;
  options?: DocumentOptions;
}) {
  const mode = options.mode ?? 'light';
  const theme = themeFromBrand(options.brandPrimary, mode);
  const asOf = asOfText(doc, data);
  const width = doc.theme?.width ?? 'wide';
  return (
    <article
      className={`dv2-root dv2-width-${width} dv2-density-${doc.theme?.density ?? 'comfortable'}`}
      data-theme={mode}
      data-schema={doc.schema}
      lang="en"
    >
      {options.banner ? <div className="dv2-banner">{options.banner}</div> : null}
      <header className="dv2-header">
        <div className="dv2-titleblock">
          <p className="dv2-eyebrow">{doc.eyebrow ?? humanize(doc.section)}</p>
          <h1 className="dv2-title">{doc.title}</h1>
          {doc.summary ? <p className="dv2-summary">{renderInline(doc.summary, 'sum')}</p> : null}
        </div>
        {asOf || doc.updatedAt ? (
          <div className="dv2-asof">
            <span className="dv2-asof-label">
              {doc.asOf?.label ?? (asOf ? 'As of' : 'Updated')}
            </span>
            <span className="dv2-asof-value">{asOf ?? formatValue(doc.updatedAt, 'datetime')}</span>
          </div>
        ) : null}
      </header>
      <div className="dv2-body">
        <Blocks blocks={doc.blocks} data={data} theme={theme} depth={0} />
      </div>
      {doc.footer ? (
        <footer className="dv2-footer">
          <Markdown source={doc.footer} className="dv2-prose" />
        </footer>
      ) : null}
      <ChartHoverLayer />
    </article>
  );
}
