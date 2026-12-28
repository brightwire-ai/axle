/**
 * Render a pulse.dashboard.v2 document to a standalone HTML file with demo rows,
 * for design review and screenshots without a running Pulse:
 *
 *   npx tsx scripts/preview-document.tsx <doc.json> <rows.json> <out.html> [--dark] [--brand '#331956']
 *
 * rows.json maps dataset name -> array of rows; the structured query's `where`
 * (=, !=, <, <=, >, >=), `orderBy` and `limit` are applied in memory so the
 * preview matches what DuckDB would return (aggregates are not). The output
 * inlines app/dashboard-document.css and the brand tokens, so what you see is
 * the framework's server output, not a mock.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { DashboardDocument } from '../components/dashboards/v2/document';
import { dataMapToObject, resolveDocumentData } from '../lib/dashboards/v2/resolve';
import type { DashboardDocV2 } from '../lib/dashboards/v2/types';

const args = process.argv.slice(2);
const dark = args.includes('--dark');
const brandIdx = args.indexOf('--brand');
const brand = brandIdx >= 0 ? args.splice(brandIdx, 2)[1] : '#331956';
const [docPath, rowsPath, outPath] = args.filter((a) => a !== '--dark');
if (!docPath || !rowsPath || !outPath) {
  console.error(
    'usage: preview-document.tsx <doc.json> <rows.json> <out.html> [--dark] [--brand #hex]',
  );
  process.exit(2);
}
const doc = JSON.parse(readFileSync(docPath, 'utf8')) as DashboardDocV2;
const rows = JSON.parse(readFileSync(rowsPath, 'utf8')) as Record<
  string,
  Record<string, unknown>[]
>;

type Q = {
  where?: { col: string; op: string; value: string | number | boolean }[];
  orderBy?: { col: string; dir?: string }[];
  limit?: number;
};
function applyQuery(all: Record<string, unknown>[], q: Q): Record<string, unknown>[] {
  let out = all;
  for (const w of q.where ?? []) {
    out = out.filter((r) => {
      const a = r[w.col] as string | number | boolean | null | undefined;
      const b = w.value;
      switch (w.op) {
        case '=':
          return String(a) === String(b);
        case '!=':
          return String(a) !== String(b);
        case '<':
          return Number(a) < Number(b);
        case '<=':
          return Number(a) <= Number(b);
        case '>':
          return Number(a) > Number(b);
        case '>=':
          return Number(a) >= Number(b);
        default:
          return true;
      }
    });
  }
  for (const o of [...(q.orderBy ?? [])].reverse()) {
    out = [...out].sort((x, y) => {
      const a = x[o.col] as string | number,
        b = y[o.col] as string | number;
      const c = a < b ? -1 : a > b ? 1 : 0;
      return o.dir === 'desc' ? -c : c;
    });
  }
  if (q.limit) out = out.slice(0, q.limit);
  return out;
}
async function main() {
  const data = await resolveDocumentData(doc, {
    runner: async (name, query) =>
      name in rows
        ? { ok: true as const, rows: applyQuery(rows[name], query as Q) }
        : { ok: false as const, notFound: true as const },
  });
  const body = renderToStaticMarkup(
    <DashboardDocument
      doc={doc}
      data={dataMapToObject(data)}
      options={{ mode: dark ? 'dark' : 'light', brandPrimary: brand }}
    />,
  );
  const css = readFileSync(join(__dirname, '..', 'app', 'dashboard-document.css'), 'utf8');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${doc.title} · preview</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">
<style>
:root{--color-brand-purple:${brand};--color-brand-gold:#fdc65c;--color-brand-surface:#fef7fe;--color-brand-surface-low:#f8f2f8;--color-brand-surface-mid:#efe5ef;--color-brand-border:#e8dce8;--color-brand-ink:#1a0d2b;--color-brand-ink-soft:#4a3a5c;--color-brand-muted:#7a6a8a;}
html,body{margin:0;background:${dark ? '#0d0d0d' : '#fef7fe'};color:#1a0d2b;font-family:Manrope,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{padding:2rem 2.5rem}
${css}
</style></head><body><main>${body}</main></body></html>`;
  writeFileSync(outPath, html);
  console.error(`wrote ${outPath}`);
}
void main();
