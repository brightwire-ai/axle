/**
 * The `projects` dataset (spoke project workflow PRD v0.2 7.1, 5.9; plan C05): one row per card and
 * one per board, written by the sweep or the dataset-producer CronJob. This test pins the example
 * manifest under docs/templates/datasets/projects/manifest.json to both contracts it must satisfy:
 * the TypeScript validator the Pulse framework runs before any query (validateManifest) and the JSON
 * schema producers are validated against (schemas/pulse-dataset.v1.json). It also keeps the column
 * set complete (every field the PRD names) and free of tenant or business content.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import type { DatasetManifest } from '@/lib/datasets/manifest';
import { validateManifest } from '@/lib/datasets/manifest';

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const manifestPath = `${repoRoot}docs/templates/datasets/projects/manifest.json`;
const schemaPath = `${repoRoot}schemas/pulse-dataset.v1.json`;

function schemaErrors(schema: object, value: unknown): string[] {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  return validate(value)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim());
}

const load = () =>
  JSON.parse(readFileSync(manifestPath, 'utf8')) as DatasetManifest & {
    columns: { name: string; type: string; description?: string }[];
  };

// PRD 7.1 fields (one row per card, one per board) and the 5.9 metrics, as columns.
const REQUIRED_COLUMNS = [
  'row_kind',
  'board',
  'board_type',
  'card',
  'archetype',
  'phase',
  'list',
  'status',
  'days_in_list',
  'assignee',
  'due_date',
  'labels',
  'last_report_author',
  'last_report_age_h',
  'last_report_kind',
  'owner',
  'human',
  'risk_class',
  'tier',
  'owner_type',
  'topology',
  'estimate_usd',
  'cap_usd',
  'window_spend_usd',
  'run_cost_monthly_usd',
  'runner_id',
  'runner_state',
  'pr_url',
  'sweep_rule',
  'sweep_fired_at',
  'sweep_findings_open',
  // derived metrics (PRD 5.9)
  'cycle_time_h',
  'phase_cycle_time_h',
  'cost_variance_usd',
  'cost_variance_pct',
  'human_interventions',
  'review_rounds',
  'review_reason_mix',
  'rework_by_tier',
  'stall_rate',
  'recovery_success',
  'sweep_overhead_pct',
  'snapshot_at',
];

describe('projects dataset example manifest (docs/templates/datasets/projects/manifest.json)', () => {
  it('passes validateManifest()', () => {
    expect(validateManifest(load())).toEqual([]);
  });

  it('validates against schemas/pulse-dataset.v1.json', () => {
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as object;
    expect(schemaErrors(schema, load())).toEqual([]);
  });

  it('is the projects dataset, parquet, not public-safe', () => {
    const m = load();
    expect(m.name).toBe('projects');
    expect(m.format).toBe('parquet');
    expect(m.publicSafe).toBe(false);
  });

  it('carries every PRD 7.1 field and 5.9 metric as a documented column, each once', () => {
    const cols = load().columns;
    const names = cols.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of REQUIRED_COLUMNS) expect(names, `missing column ${c}`).toContain(c);
    for (const c of cols)
      expect(c.description, `column ${c.name} needs a description`).toBeTruthy();
  });

  it('types the money, time and flag columns as the framework expects', () => {
    const byName = Object.fromEntries(load().columns.map((c) => [c.name, c.type]));
    for (const c of [
      'estimate_usd',
      'cap_usd',
      'window_spend_usd',
      'run_cost_monthly_usd',
      'cost_variance_usd',
      'cost_variance_pct',
      'stall_rate',
      'sweep_overhead_pct',
      'last_report_age_h',
      'cycle_time_h',
      'phase_cycle_time_h',
    ])
      expect(byName[c], c).toBe('double');
    for (const c of ['days_in_list', 'human_interventions', 'review_rounds', 'sweep_findings_open'])
      expect(byName[c], c).toBe('integer');
    for (const c of ['sweep_fired_at', 'snapshot_at']) expect(byName[c], c).toBe('timestamp');
    expect(byName.due_date).toBe('date');
    expect(byName.recovery_success).toBe('boolean');
  });

  it('names no tenant, hostname, cloud project, secret or business content', () => {
    const text = readFileSync(manifestPath, 'utf8');
    expect(text).not.toMatch(
      /brightwire|tenant-a|tenant-b|tenant-c|tenant-d|tenant-e|tenant-f|canary/i,
    );
    expect(text).not.toMatch(
      /https?:\/\/|\.[a-z]{2,3}\/|\.svc\b|\b[a-z0-9-]+\.(ai|com|net|org)\b/i,
    );
    expect(text).not.toMatch(/axle-\d{6}|example-project-a|gs:\/\/|sha256:|secret/i);
  });
});
