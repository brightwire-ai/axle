/**
 * Hub content skeleton (hub Pulse plan 4.4, 6; card HP05): every document under
 * docs/templates/hub-content/dashboards must
 *  - validate against schemas/pulse-dashboard.v2.json and the authoring rules (validateDashboardV2),
 *  - sit at dashboards/shared/<section>/<id>.json (the bucket key the publish workflow writes),
 *  - bind only the three hub datasets, and only columns their manifests declare,
 *  - use only blocks the server renderer draws itself (zero `vega` fallbacks, no `embed`),
 * fleet-health carries the dataset-freshness section (amendment G5); project-command reads board names and
 * counts only (no card text).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Block, DashboardDocV2, DataSourceRef } from '@/lib/dashboards/v2/types';
import { walkBlocks } from '@/lib/dashboards/v2/types';
import { extractDatasetRefsV2, validateDashboardV2 } from '@/lib/dashboards/v2/validate';
import type { StructuredQuery } from '@/lib/datasets/duck';
import { validateAgainstSchema } from '@/lib/schema';

const repoRoot = fileURLToPath(new URL('../../../../../../', import.meta.url));
const dashRoot = join(repoRoot, 'docs/templates/hub-content/dashboards');
const DATASETS = ['fleet-health', 'fleet-spend', 'fleet-projects'] as const;
type Manifest = { name: string; columns: { name: string; type: string }[] };
const queryOf = (ds: DataSourceRef) => ds.query as unknown as StructuredQuery;
const manifests = Object.fromEntries(
  DATASETS.map((n) => [
    n,
    JSON.parse(
      readFileSync(join(repoRoot, 'docs/templates/datasets', n, 'manifest.json'), 'utf8'),
    ) as Manifest,
  ]),
) as Record<(typeof DATASETS)[number], Manifest>;

function listJson(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? listJson(p) : n.endsWith('.json') ? [p] : [];
  });
}
const files = listJson(dashRoot).sort();
const docs = files.map((f) => ({
  file: relative(dashRoot, f),
  doc: JSON.parse(readFileSync(f, 'utf8')) as DashboardDocV2,
}));
// biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
const byId = (id: string) => docs.find((d) => d.doc.id === id)!.doc;

/** Column names a dataSource yields (aliases win), plus the two a fold transform adds. */
function outputs(ds: DataSourceRef, block?: Block): Set<string> {
  const out = new Set<string>(queryOf(ds).select.map((s) => s.as ?? s.col));
  const fold = block && block.type === 'chart' ? block.transform?.fold : undefined;
  if (fold) {
    for (const c of fold.columns) out.delete(c);
    out.add(fold.as[0]);
    out.add(fold.as[1]);
  }
  return out;
}

function sources(
  doc: DashboardDocV2,
): { ds: DataSourceRef; block?: Block; fields: string[]; where: string }[] {
  const out: { ds: DataSourceRef; block?: Block; fields: string[]; where: string }[] = [];
  if (doc.asOf)
    out.push({ ds: doc.asOf.dataSource, fields: [doc.asOf.field ?? 'as_of'], where: 'asOf' });
  for (const b of walkBlocks(doc.blocks)) {
    if (b.type === 'kpis')
      for (const t of b.tiles)
        if (t.dataSource)
          out.push({ ds: t.dataSource, fields: [t.field ?? 'value'], where: `${b.id}.${t.id}` });
    if (b.type === 'table')
      out.push({ ds: b.dataSource, block: b, fields: b.columns.map((c) => c.field), where: b.id });
    if (b.type === 'chart') {
      const c = b.chart as unknown as Record<string, unknown>;
      const fields = ['x', 'y', 'series', 'category', 'value']
        .map((k) => c[k])
        .filter((v): v is string => typeof v === 'string');
      out.push({ ds: b.dataSource, block: b, fields, where: b.id });
    }
  }
  return out;
}

describe('hub-content dashboards (docs/templates/hub-content/dashboards)', () => {
  it('holds the three HP05 documents at their bucket keys', () => {
    expect(docs.map((d) => d.file)).toEqual([
      'shared/finance/cost-command.json',
      'shared/ops/fleet-health.json',
      'shared/ops/project-command.json',
    ]);
  });

  it.each(docs.map((d) => [d.file, d.doc] as const))(
    '%s validates (schema + authoring rules) and matches its path',
    (file, doc) => {
      expect(validateAgainstSchema('pulse-dashboard.v2', doc)).toEqual([]);
      expect(validateDashboardV2(doc)).toEqual([]);
      expect(doc.visibility).toBe('shared');
      expect(file).toBe(`shared/${doc.section}/${doc.id}.json`);
    },
  );

  it.each(docs.map((d) => [d.file, d.doc] as const))(
    '%s follows the kiosk standard',
    (_file, doc) => {
      expect(doc.eyebrow).toBeTruthy();
      expect(doc.summary).toBeTruthy();
      expect(doc.asOf?.dataSource).toBeTruthy();
      expect(doc.footer).toMatch(/^\*\*Sources:\*\*/);
      expect(doc.blocks[0].type).toBe('kpis');
      expect(doc.blocks.some((b) => b.type === 'section')).toBe(true);
      const blocks = [...walkBlocks(doc.blocks)];
      expect(
        blocks.some((b) => b.type === 'table'),
        'at least one explicit table',
      ).toBe(true);
      for (const b of blocks) {
        expect(['vega', 'embed'], `${b.id} must render natively`).not.toContain(b.type);
        if (b.type === 'chart') {
          expect(['bar', 'line', 'strip', 'sparklines']).toContain(b.chart.kind);
          expect(b.title, `${b.id} needs a title`).toBeTruthy();
        }
      }
    },
  );

  it.each(docs.map((d) => [d.file, d.doc] as const))(
    '%s binds only hub datasets and declared columns',
    (_file, doc) => {
      for (const ref of extractDatasetRefsV2(doc))
        expect(DATASETS as readonly string[]).toContain(ref);
      for (const { ds, block, fields, where } of sources(doc)) {
        const declared = new Set(
          manifests[ds.ref as keyof typeof manifests].columns.map((c) => c.name),
        );
        const q = queryOf(ds);
        for (const s of q.select)
          if (s.col !== '*')
            expect(declared.has(s.col), `${where}: ${ds.ref} has no column ${s.col}`).toBe(true);
        for (const w of q.where ?? [])
          expect(declared.has(w.col), `${where}: where ${w.col}`).toBe(true);
        for (const g of q.groupBy ?? [])
          expect(declared.has(g), `${where}: groupBy ${g}`).toBe(true);
        const out = outputs(ds, block);
        for (const o of q.orderBy ?? [])
          expect(out.has(o.col) || declared.has(o.col), `${where}: orderBy ${o.col}`).toBe(true);
        for (const f of fields)
          expect(out.has(f), `${where}: field ${f} is not selected`).toBe(true);
        // Aggregated queries group by every plain column they select.
        if (q.select.some((s) => s.agg))
          for (const s of q.select.filter((x) => !x.agg))
            expect(q.groupBy ?? [], `${where}: group by ${s.col}`).toContain(s.col);
      }
    },
  );

  it('fleet-health has the dataset-freshness section over all three datasets (G5) and the hub strip (G2)', () => {
    const doc = byId('fleet-health');
    const fresh = doc.blocks.find((b) => b.id === 'freshness');
    expect(fresh?.type).toBe('section');
    const refs = new Set(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      [...walkBlocks([fresh!])].flatMap((b) => (b.type === 'table' ? [b.dataSource.ref] : [])),
    );
    expect([...refs].sort()).toEqual([...DATASETS].sort());
    const hub = doc.blocks.find((b) => b.id === 'hub');
    expect(JSON.stringify(hub)).toContain('"value":"hub"');
  });

  it('project-command reads board names and counts only', () => {
    const cols = new Set(
      sources(byId('project-command')).flatMap(({ ds }) => queryOf(ds).select.map((s) => s.col)),
    );
    expect(cols.has('board_name')).toBe(true);
    for (const c of cols)
      expect(c).not.toMatch(/title|description|comment|^card$|card_id|assignee|labels/);
  });
});
