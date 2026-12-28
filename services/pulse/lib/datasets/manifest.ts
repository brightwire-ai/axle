/**
 * Dataset manifest schema (pulse.dataset.v1) + validator.
 *
 * The manifest is the UNIFORM metadata envelope every dataset carries, no matter
 * what columns/semantics the customer brings. It is what lets the renderer and
 * agents introspect any dataset through one contract (anti-patchwork).
 */

export type ColumnType =
  | 'varchar'
  | 'double'
  | 'bigint'
  | 'integer'
  | 'boolean'
  | 'timestamp'
  | 'date';

export type DatasetFormat = 'parquet' | 'csv' | 'json';

export interface DatasetColumn {
  name: string;
  type: ColumnType;
}

export type DatasetAudienceScope = 'all_signed_in' | 'groups';

export interface DatasetAudienceAllSignedIn {
  scope: 'all_signed_in';
}

export interface DatasetAudienceGroups {
  scope: 'groups';
  groups?: string[];
  roles?: string[];
}

export type DatasetAudience = DatasetAudienceAllSignedIn | DatasetAudienceGroups;

export interface DatasetManifest {
  schema: 'pulse.dataset.v1';
  name: string; // slug, unique per spoke
  title: string;
  source?: string;
  format: DatasetFormat;
  latestVersion: string;
  columns: DatasetColumn[];
  rowCount?: number;
  refresh?: { cadence?: string; lastUpdated?: string };
  /**
   * Explicit opt-in: dataset may be bound to a public dashboard.
   * undefined/false = NOT public-safe (default). Only non-PII / pre-aggregated.
   * Cannot be true when `audience` is restricted (`scope: "groups"`).
   */
  publicSafe?: boolean;
  /**
   * Optional per-dataset audience policy (PL Q8).
   * Omitted defaults to `{ scope: "all_signed_in" }`.
   */
  audience?: DatasetAudience;
  createdAt?: string;
  updatedAt?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const FORMATS: DatasetFormat[] = ['parquet', 'csv', 'json'];
const COLUMN_TYPES: ColumnType[] = [
  'varchar',
  'double',
  'bigint',
  'integer',
  'boolean',
  'timestamp',
  'date',
];
// biome-ignore lint/suspicious/noControlCharactersInRegex: control-character rejection is intentional
const GROUP_ENTRY_RE = /^[^\u0000-\u001f\u007f]*[^\s/\u0000-\u001f\u007f][^\u0000-\u001f\u007f]*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control-character rejection is intentional
const ROLE_ENTRY_RE = /^[^\u0000-\u001f\u007f]*[^\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]*$/;

function validateAudience(audience: unknown, publicSafe: unknown, errors: string[]): void {
  if (audience === undefined) return;
  if (typeof audience !== 'object' || audience === null || Array.isArray(audience)) {
    errors.push('audience must be an object when present');
    return;
  }
  const a = audience as Record<string, unknown>;
  const scope = a.scope;
  if (scope === 'all_signed_in') {
    const extraKeys = Object.keys(a).filter((k) => k !== 'scope');
    if (extraKeys.length > 0) {
      errors.push(
        `audience with scope "all_signed_in" must not include extra fields (${extraKeys.join(', ')})`,
      );
    }
    return;
  }
  if (scope !== 'groups') {
    errors.push('audience.scope must be "all_signed_in" or "groups"');
    return;
  }

  const extraKeys = Object.keys(a).filter((k) => k !== 'scope' && k !== 'groups' && k !== 'roles');
  if (extraKeys.length > 0) {
    errors.push(`audience with scope "groups" has unknown fields (${extraKeys.join(', ')})`);
  }

  const hasGroups = a.groups !== undefined;
  const hasRoles = a.roles !== undefined;
  if (!hasGroups && !hasRoles) {
    errors.push('audience with scope "groups" must specify at least one of groups or roles');
  }

  if (hasGroups) {
    if (!Array.isArray(a.groups) || a.groups.length === 0) {
      errors.push('audience.groups must be a non-empty array when present');
    } else if (a.groups.length > 100) {
      errors.push('audience.groups must contain at most 100 entries');
    } else {
      a.groups.forEach((entry, i) => {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > 128 ||
          !GROUP_ENTRY_RE.test(entry)
        ) {
          errors.push(`audience.groups[${i}] must be a non-empty group name`);
        }
      });
    }
  }

  if (hasRoles) {
    if (!Array.isArray(a.roles) || a.roles.length === 0) {
      errors.push('audience.roles must be a non-empty array when present');
    } else if (a.roles.length > 50) {
      errors.push('audience.roles must contain at most 50 entries');
    } else {
      a.roles.forEach((entry, i) => {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > 128 ||
          !ROLE_ENTRY_RE.test(entry)
        ) {
          errors.push(`audience.roles[${i}] must be a non-empty role name`);
        }
      });
    }
  }

  if (publicSafe === true) {
    errors.push('publicSafe cannot be true when audience is restricted');
  }
}

export function validateManifest(input: unknown): string[] {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) {
    return ['manifest must be an object'];
  }
  const m = input as Partial<DatasetManifest> & Record<string, unknown>;

  if (m.schema !== 'pulse.dataset.v1') {
    errors.push('schema must be "pulse.dataset.v1"');
  }
  if (typeof m.name !== 'string' || !SLUG_RE.test(m.name)) {
    errors.push('name must be a slug (lowercase letters, digits, hyphens)');
  }
  if (typeof m.title !== 'string' || !m.title) {
    errors.push('title is required');
  }
  if (typeof m.format !== 'string' || !FORMATS.includes(m.format as DatasetFormat)) {
    errors.push(`format must be one of ${FORMATS.join(', ')}`);
  }
  if (typeof m.latestVersion !== 'string' || !m.latestVersion) {
    errors.push('latestVersion is required');
  }
  if (!Array.isArray(m.columns) || m.columns.length === 0) {
    errors.push('columns must be a non-empty array');
  } else {
    m.columns.forEach((c, i) => {
      const col = c as Partial<DatasetColumn>;
      if (!col || typeof col.name !== 'string' || !col.name) {
        errors.push(`columns[${i}].name is required`);
      }
      if (!col || !COLUMN_TYPES.includes(col.type as ColumnType)) {
        errors.push(`columns[${i}].type must be one of ${COLUMN_TYPES.join(', ')}`);
      }
    });
  }
  if (m.rowCount !== undefined && typeof m.rowCount !== 'number') {
    errors.push('rowCount must be a number when present');
  }
  if (m.publicSafe !== undefined && typeof m.publicSafe !== 'boolean') {
    errors.push('publicSafe must be a boolean when present');
  }
  validateAudience(m.audience, m.publicSafe, errors);

  return errors;
}
