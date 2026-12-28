import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Env, isDashboardsV2Enabled, isHubMode } from '@/lib/modules';
import { type AnyDashboard, assertValidDashboardDocument } from './document';

export interface DefaultHubDashboardSpec {
  readonly section: string;
  readonly id: string;
  readonly relPath: string;
}

/**
 * Built-in shared Hub dashboards shipped in the Pulse image. Uploading an object
 * at `dashboards/shared/<section>/<id>.json` in PULSE_DASHBOARDS_BUCKET overrides
 * the corresponding built-in default.
 */
export const DEFAULT_HUB_DASHBOARDS: readonly DefaultHubDashboardSpec[] = [
  { section: 'ops', id: 'fleet-health', relPath: 'shared/ops/fleet-health.json' },
  { section: 'finance', id: 'cost-command', relPath: 'shared/finance/cost-command.json' },
] as const;

/**
 * Built-in Hub defaults are active only in Hub mode (`PULSE_MODE=hub`) when
 * `dashboardsV2` is enabled. Never affects spoke mode or private/public dashboards.
 */
export function areDefaultHubDashboardsEnabled(env: Env = process.env): boolean {
  return isHubMode(env) && isDashboardsV2Enabled(env);
}

/**
 * Resolve the directory holding the built-in Hub dashboard JSON files:
 *   1. `PULSE_DEFAULT_HUB_DASHBOARDS_DIR` (explicit override)
 *   2. `/app/default-hub-dashboards` (runtime container image)
 *   3. `<cwd>/default-hub-dashboards` (local container layout)
 *   4. `../../docs/templates/hub-content/dashboards` (monorepo fallback for tests)
 */
export function resolveDefaultHubDashboardsDir(env: Env = process.env): string | null {
  const explicit = (env.PULSE_DEFAULT_HUB_DASHBOARDS_DIR ?? '').trim();
  if (explicit) return explicit;
  const candidates = [
    '/app/default-hub-dashboards',
    join(/*turbopackIgnore: true*/ process.cwd(), 'default-hub-dashboards'),
    resolve(
      /*turbopackIgnore: true*/ process.cwd(),
      '..',
      '..',
      'docs',
      'templates',
      'hub-content',
      'dashboards',
    ),
  ];
  for (const dir of candidates) {
    if (
      DEFAULT_HUB_DASHBOARDS.some((entry) =>
        existsSync(/*turbopackIgnore: true*/ join(/*turbopackIgnore: true*/ dir, entry.relPath)),
      )
    ) {
      return dir;
    }
  }
  return null;
}

const cacheByDir = new Map<string, readonly AnyDashboard[]>();

/** Test hook: clear cached built-in Hub dashboard documents. */
export function resetDefaultHubDashboardsCacheForTests(): void {
  cacheByDir.clear();
}

function readAndValidateDefaults(dir: string, env: Env): AnyDashboard[] {
  const docs: AnyDashboard[] = [];
  for (const entry of DEFAULT_HUB_DASHBOARDS) {
    const filePath = join(/*turbopackIgnore: true*/ dir, entry.relPath);
    if (!existsSync(/*turbopackIgnore: true*/ filePath)) {
      console.warn(`[dashboards] built-in default missing: ${filePath}`);
      continue;
    }
    try {
      const raw = readFileSync(/*turbopackIgnore: true*/ filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      const doc = assertValidDashboardDocument(
        parsed,
        `default-hub-dashboards/${entry.relPath}`,
        env,
      );
      if (doc.visibility !== 'shared' || doc.section !== entry.section || doc.id !== entry.id) {
        console.warn(
          `[dashboards] built-in default ${entry.relPath} metadata mismatch (expected shared:${entry.section}/${entry.id})`,
        );
        continue;
      }
      docs.push(doc);
    } catch (e) {
      console.warn(
        `[dashboards] skipping invalid built-in default ${entry.relPath}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
  return docs;
}

/**
 * Load and validate the built-in Hub shared dashboards.
 * Returns an empty list outside Hub mode or when `dashboardsV2` is disabled.
 */
export function loadDefaultHubDashboards(env: Env = process.env): AnyDashboard[] {
  if (!areDefaultHubDashboardsEnabled(env)) return [];
  const dir = resolveDefaultHubDashboardsDir(env);
  if (!dir) {
    console.warn('[dashboards] built-in default hub dashboards directory not found');
    return [];
  }
  const hasExplicitDir = Boolean((env.PULSE_DEFAULT_HUB_DASHBOARDS_DIR ?? '').trim());
  if (hasExplicitDir) {
    return readAndValidateDefaults(dir, env);
  }
  let cached = cacheByDir.get(dir);
  if (!cached) {
    cached = readAndValidateDefaults(dir, env);
    cacheByDir.set(dir, cached);
  }
  return cached.map((doc) => structuredClone(doc));
}

/** Look up one built-in Hub shared dashboard by section and id, or null. */
export function getDefaultHubDashboard(
  section: string,
  id: string,
  env: Env = process.env,
): AnyDashboard | null {
  if (!areDefaultHubDashboardsEnabled(env)) return null;
  const hit = loadDefaultHubDashboards(env).find((d) => d.section === section && d.id === id);
  return hit ?? null;
}
