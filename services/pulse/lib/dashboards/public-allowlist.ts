import type { DashboardSpec, Panel } from './types';
import { type DashboardDocV2, isDashboardV2 } from './v2/types';
import { extractDatasetRefsV2 } from './v2/validate';

type Specish = DashboardSpec | DashboardDocV2 | { panels?: Panel[] };

/**
 * Dataset refs a public dashboard is allowed to query.
 * v1: vega-lite / table bind dataSource.ref; html-kiosk lists datasets[].
 * v2: chart / vega / table / kpi tiles / embed / asOf (see extractDatasetRefsV2).
 */
export function extractDatasetRefs(spec: Specish): Set<string> {
  if (isDashboardV2(spec)) return extractDatasetRefsV2(spec);
  const refs = new Set<string>();
  const panels = Array.isArray((spec as { panels?: Panel[] }).panels)
    ? (spec as { panels: Panel[] }).panels
    : [];
  for (const panel of panels) {
    if (!panel || typeof panel !== 'object') continue;
    if (panel.type === 'vega-lite' || panel.type === 'table') {
      const ref = panel.dataSource?.ref;
      if (typeof ref === 'string' && ref) refs.add(ref);
    }
    if (panel.type === 'html-kiosk') {
      const list = (panel as { datasets?: unknown }).datasets;
      if (Array.isArray(list)) {
        for (const name of list) {
          if (typeof name === 'string' && name) refs.add(name);
        }
      }
    }
  }
  return refs;
}

/** True when `name` is among the dashboard's bound dataset refs. */
export function isDatasetAllowed(spec: Specish, name: string): boolean {
  return extractDatasetRefs(spec).has(name);
}
