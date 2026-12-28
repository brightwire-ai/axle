/**
 * Hub datasets (hub Pulse plan 4.5, HP05): `fleet-health`, `fleet-spend` and `fleet-projects`. The producers
 * (kind `rows`, fleet `hub/pulse-values.yaml`) copy the Control API `shape=rows` arrays into these manifests'
 * columns, so the column lists must equal the row shapes HP03 serves (`services/control-api/openapi.yaml`
 * FleetStatusRow, FleetSpendRow, FleetProjectRow) in the same order. This test pins each example manifest under
 * docs/templates/datasets/fleet-<name>/manifest.json to the Pulse validator, the JSON schema, that row contract,
 * and the no-card-text rule for fleet-projects.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import type { DatasetManifest } from '@/lib/datasets/manifest';
import { validateManifest } from '@/lib/datasets/manifest';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const schema = JSON.parse(
  readFileSync(`${repoRoot}schemas/pulse-dataset.v1.json`, 'utf8'),
) as object;
const openapi = readFileSync(`${repoRoot}services/control-api/openapi.yaml`, 'utf8');

type Column = { name: string; type: string; description?: string };
type Manifest = DatasetManifest & { columns: Column[] };

const load = (name: string): Manifest =>
  JSON.parse(
    readFileSync(`${repoRoot}docs/templates/datasets/${name}/manifest.json`, 'utf8'),
  ) as Manifest;

function schemaErrors(value: unknown): string[] {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  return validate(value)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
}

/** Property names of one `components.schemas` entry, in order (the openapi file keeps one property per line). */
function openapiProperties(schemaName: string): string[] {
  const lines = openapi.split('\n');
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const start = lines.findIndex((l) => l === `    ${schemaName}:`);
  if (start < 0) throw new Error(`${schemaName} not in openapi.yaml`);
  const props: string[] = [];
  let inProps = false;
  for (const l of lines.slice(start + 1)) {
    if (/^ {4}\S/.test(l)) break;
    if (/^ {6}properties:\s*$/.test(l)) {
      inProps = true;
      continue;
    }
    if (inProps && /^ {6}\S/.test(l)) break;
    const m = /^ {8}([a-z_][a-z0-9_]*):/.exec(l);
    if (inProps && m) props.push(m[1]);
  }
  return props;
}

const DATASETS = {
  'fleet-health': {
    row: 'FleetStatusRow',
    columns: [
      'kind',
      'slug',
      'component',
      'profile',
      'status',
      'pack_name',
      'pack_version',
      'pack_desired',
      'pack_pin',
      'pack_drift',
      'chart_version',
      'chart_pin',
      'chart_drift',
      'openclaw_version',
      'sidecar_version',
      'telemetry_at',
      'telemetry_age_seconds',
      'health',
      'drift',
      'drift_layers',
      'argo_apps',
      'argo_sync',
      'argo_health',
      'argo_error',
      'probe_ok',
      'snapshot_at',
    ],
    types: {
      pack_drift: 'boolean',
      chart_drift: 'boolean',
      drift: 'boolean',
      probe_ok: 'boolean',
      telemetry_at: 'timestamp',
      snapshot_at: 'timestamp',
      telemetry_age_seconds: 'bigint',
      argo_apps: 'integer',
    },
  },
  'fleet-spend': {
    row: 'FleetSpendRow',
    columns: [
      'tenant',
      'day',
      'key_alias',
      'model',
      'persona',
      'spend_usd',
      'requests',
      'tokens',
      'budget_usd',
      'budget_duration',
      'soft_alert_pct',
      'hard_stop',
      'snapshot_at',
    ],
    types: {
      day: 'date',
      spend_usd: 'double',
      requests: 'bigint',
      tokens: 'bigint',
      budget_usd: 'double',
      soft_alert_pct: 'double',
      hard_stop: 'boolean',
      snapshot_at: 'timestamp',
    },
  },
  'fleet-projects': {
    row: 'FleetProjectRow',
    columns: [
      'tenant',
      'board_id',
      'board_name',
      'project_id',
      'profile',
      'phase',
      'status',
      'mode',
      'swept_at',
      'cards',
      'cards_backlog',
      'cards_in_progress',
      'cards_qa',
      'cards_question',
      'cards_blockers',
      'cards_human_review',
      'cards_done',
      'cards_other',
      'list_counts',
      'waiting_on_human',
      'oldest_waiting_hours',
      'stalled',
      'findings',
      'over_estimate',
      'over_cap',
      'estimate_usd',
      'cap_usd',
      'window_spend_usd',
      'runners_in_flight',
      'snapshot_at',
    ],
    types: {
      swept_at: 'timestamp',
      snapshot_at: 'timestamp',
      cards: 'integer',
      cards_done: 'integer',
      waiting_on_human: 'integer',
      stalled: 'integer',
      findings: 'integer',
      runners_in_flight: 'integer',
      oldest_waiting_hours: 'double',
      estimate_usd: 'double',
      cap_usd: 'double',
      window_spend_usd: 'double',
      over_estimate: 'boolean',
      over_cap: 'boolean',
      list_counts: 'varchar',
    },
  },
} as const;

describe.each(Object.entries(DATASETS))(
  'hub dataset %s (docs/templates/datasets)',
  (name, spec) => {
    it('passes validateManifest() and schemas/pulse-dataset.v1.json', () => {
      expect(validateManifest(load(name))).toEqual([]);
      expect(schemaErrors(load(name))).toEqual([]);
    });

    it('is named after its directory, parquet, hourly and not public-safe', () => {
      const m = load(name);
      expect(m.name).toBe(name);
      expect(m.format).toBe('parquet');
      expect(m.refresh?.cadence).toBe('hourly');
      expect(m.publicSafe).toBe(false);
    });

    it('has exactly the Control API row columns, in order, each documented', () => {
      const cols = load(name).columns;
      expect(cols.map((c) => c.name)).toEqual([...spec.columns]);
      expect(openapiProperties(spec.row)).toEqual([...spec.columns]);
      for (const c of cols)
        expect(c.description, `column ${c.name} needs a description`).toBeTruthy();
    });

    it('types the flag, time, count and money columns', () => {
      const byName = Object.fromEntries(load(name).columns.map((c) => [c.name, c.type]));
      for (const [col, type] of Object.entries(spec.types)) expect(byName[col], col).toBe(type);
    });

    it('names no tenant, hostname, cloud project or secret', () => {
      const text = readFileSync(`${repoRoot}docs/templates/datasets/${name}/manifest.json`, 'utf8');
      expect(text).not.toMatch(
        /brightwire|tenant-a|tenant-b|tenant-c|tenant-d|tenant-e|tenant-f|canary/i,
      );
      expect(text).not.toMatch(/https?:\/\/|\.svc\b|\b[a-z0-9-]+\.(ai|com|net|org)\b/i);
      expect(text).not.toMatch(/axle-\d{6}|example-project-a|gs:\/\/|sha256:|secret/i);
    });
  },
);

describe('fleet-projects carries counts, never card text', () => {
  it('has no title, description, comment or card-level column', () => {
    const names = load('fleet-projects').columns.map((c) => c.name);
    for (const n of names)
      expect(n).not.toMatch(
        /title|description|comment|card_id|^card$|assignee|labels|finding_detail/,
      );
  });
});
