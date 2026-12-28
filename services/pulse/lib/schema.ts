/**
 * JSON Schema validation for tenant content and runtime config (PRD 22.1:
 * "the framework validates content against the schema at load").
 *
 * The schemas are published in the axle repository under schemas/ and copied
 * into the image at /app/schemas by the build. In the monorepo checkout (unit
 * tests, local dev) they are resolved from ../../schemas. PULSE_SCHEMA_DIR
 * overrides both.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';

export type SchemaName =
  | 'pulse-dashboard.v1'
  | 'pulse-dashboard.v2'
  | 'pulse-dataset.v1'
  | 'pulse-config';

const CANDIDATE_DIRS = [
  process.env.PULSE_SCHEMA_DIR,
  join(process.cwd(), 'schemas'),
  resolve(process.cwd(), '..', '..', 'schemas'),
].filter((d): d is string => Boolean(d));

export function schemaDir(): string {
  for (const d of CANDIDATE_DIRS) {
    if (existsSync(join(d, 'pulse-dashboard.v1.json'))) return d;
  }
  throw new Error(
    `pulse schemas not found (looked in ${CANDIDATE_DIRS.join(', ')}); set PULSE_SCHEMA_DIR`,
  );
}

let ajv: Ajv2020 | null = null;
const compiled = new Map<SchemaName, ValidateFunction>();

function getAjv(): Ajv2020 {
  if (!ajv) {
    ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
    addFormats(ajv);
  }
  return ajv;
}

export function getValidator(name: SchemaName): ValidateFunction {
  let v = compiled.get(name);
  if (!v) {
    const raw = readFileSync(join(schemaDir(), `${name}.json`), 'utf8');
    v = getAjv().compile(JSON.parse(raw));
    compiled.set(name, v);
  }
  return v;
}

function formatError(e: ErrorObject): string {
  const where = e.instancePath ? e.instancePath.replace(/^\//, '').replace(/\//g, '.') : '(root)';
  const extra =
    e.keyword === 'additionalProperties' && typeof e.params?.additionalProperty === 'string'
      ? ` (${e.params.additionalProperty})`
      : '';
  return `${where}: ${e.message ?? e.keyword}${extra}`;
}

/** Validate `doc` against a published schema; returns human-readable errors (empty = valid). */
export function validateAgainstSchema(name: SchemaName, doc: unknown): string[] {
  const validate = getValidator(name);
  if (validate(doc)) return [];
  const errs = validate.errors ?? [];
  // oneOf on the panel union produces one error per branch; keep the specific ones.
  const specific = errs.filter(
    (e) => e.keyword !== 'oneOf' && e.keyword !== 'if' && e.keyword !== 'const',
  );
  return [...new Set((specific.length ? specific : errs).map(formatError))].slice(0, 25);
}

export class ContentValidationError extends Error {
  constructor(
    public readonly schema: SchemaName,
    public readonly errors: string[],
    public readonly objectName?: string,
  ) {
    super(
      `${schema} validation failed${objectName ? ` for ${objectName}` : ''}: ${errors.slice(0, 5).join('; ')}`,
    );
    this.name = 'ContentValidationError';
  }
}
