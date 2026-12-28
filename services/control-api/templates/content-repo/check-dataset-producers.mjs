#!/usr/bin/env node
// Axle content-repo dataset producer validator (Spoke Build Lane Phase 6, PRD Q14).
// Source of truth: services/control-api/templates/content-repo/check-dataset-producers.mjs.
//
// Validates tenant-declared dataset producers (`pulse.dataset-producer.v1`) under datasets/:
//   - datasets/<name>/producer.json
//   - datasets/<name>/producer.yaml
//   - datasets/<name>/producer.yml
//   - datasets/<name>.producer.json (and .yaml / .yml)
//
// Enforces schemas/pulse-dataset-producer.v1.json rules, fails closed on unknown fields,
// embedded credentials, path traversal / symlink escapes, publicSafe + restricted audience,
// CSV/JSON data column mismatches, manifest column conflicts, and derived-query cycles.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PRODUCER_SCHEMA_VERSION = 'pulse.dataset-producer.v1';

export const ALLOWED_PRODUCER_KINDS = new Set([
  'static-csv',
  'static-json',
  'derived-query',
  'scheduled-export',
]);

export const ALLOWED_COLUMN_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'date',
  'datetime',
]);

const DATASET_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AUDIENCE_MEMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const RECORDS_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const ALLOWED_TOP_KEYS = new Set([
  'schemaVersion',
  'name',
  'title',
  'description',
  'kind',
  'source',
  'schedule',
  'publicSafe',
  'audience',
  'columns',
]);

const ALLOWED_COLUMN_KEYS = new Set(['name', 'type', 'nullable', 'description']);
const ALLOWED_AUDIENCE_KEYS = new Set(['scope', 'groups', 'roles']);
const ALLOWED_AUDIENCE_SCOPES = new Set(['all_signed_in', 'groups']);
const ALLOWED_CSV_DELIMITERS = new Set([',', '\t', ';', '|']);
const ALLOWED_EXPORT_FORMATS = new Set(['parquet', 'csv', 'json']);
const ALLOWED_AGG_OPS = new Set(['avg', 'sum', 'min', 'max', 'count']);
const ALLOWED_WHERE_OPS = new Set(['=', '!=', '<', '<=', '>', '>=']);
const ALLOWED_ORDER_DIRS = new Set(['asc', 'desc']);

const SECRET_KEY_RE =
  /^(api[-_]?key|token|secret|password|passwd|pwd|credential|credentials|auth|authorization|connection[-_]?string|private[-_]?key|access[-_]?key|bearer|webhook[-_]?url)$/i;

const CREDENTIAL_VALUE_PATTERNS = [
  { label: 'Bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { label: 'Basic auth credential', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/i },
  { label: 'API key prefix', re: /\bsk-[A-Za-z0-9_-]{12,}/ },
  { label: 'GitHub token prefix', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/ },
  { label: 'GitHub PAT prefix', re: /\bgithub_pat_[A-Za-z0-9_]{16,}/ },
  { label: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    label: 'URL with embedded credentials',
    re: /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/,
  },
];

const CRON_FIELD_BOUNDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

/**
 * Match a path relative to `datasets/` against producer declaration filename conventions.
 * Returns `{ expectedSlug, validLocation }` or `null` if not a producer file.
 */
export function matchProducerPath(relFromDatasets) {
  const norm = String(relFromDatasets || '').replaceAll('\\', '/');
  const dirMatch = /^([^/]+)\/producer\.(json|ya?ml)$/.exec(norm);
  if (dirMatch) {
    return { expectedSlug: dirMatch[1], ext: dirMatch[2], validLocation: true };
  }
  const flatMatch = /^([^/]+)\.producer\.(json|ya?ml)$/.exec(norm);
  if (flatMatch) {
    return { expectedSlug: flatMatch[1], ext: flatMatch[2], validLocation: true };
  }
  if (/(?:^|\/)producer\.(json|ya?ml)$/.test(norm) || /\.producer\.(json|ya?ml)$/.test(norm)) {
    return { expectedSlug: null, ext: norm.split('.').pop(), validLocation: false };
  }
  return null;
}

export function isProducerFile(relFromDatasets) {
  return matchProducerPath(relFromDatasets) !== null;
}

/**
 * Validate a standard 5-field UTC cron expression without allowing shell metacharacters.
 */
export function isValidCronExpression(expr) {
  if (typeof expr !== 'string') return false;
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > 100) return false;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return false;

  for (let i = 0; i < 5; i++) {
    const field = fields[i];
    const { min, max } = CRON_FIELD_BOUNDS[i];
    if (!/^[0-9*,/-]+$/.test(field)) return false;

    for (const part of field.split(',')) {
      if (!part) return false;
      const slashParts = part.split('/');
      if (slashParts.length > 2) return false;

      const [rangePart, stepPart] = slashParts;
      if (stepPart !== undefined) {
        if (!/^\d+$/.test(stepPart)) return false;
        const step = Number(stepPart);
        if (!Number.isInteger(step) || step < 1 || step > max) return false;
      }

      if (rangePart === '*') {
        continue;
      }

      const dashParts = rangePart.split('-');
      if (dashParts.length > 2) return false;
      if (dashParts.length === 1) {
        if (!/^\d+$/.test(dashParts[0])) return false;
        const n = Number(dashParts[0]);
        if (!Number.isInteger(n) || n < min || n > max) return false;
      } else {
        if (!/^\d+$/.test(dashParts[0]) || !/^\d+$/.test(dashParts[1])) return false;
        const start = Number(dashParts[0]);
        const end = Number(dashParts[1]);
        if (start < min || end > max || start > end) return false;
      }
    }
  }
  return true;
}

/**
 * Strip an unquoted trailing YAML comment (# ...) while preserving # inside quotes.
 */
function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitFlowElements(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  let depth = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      cur += ch;
      if (ch === "'" && inner[i + 1] === "'") {
        cur += inner[++i];
      } else if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '') parts.push(cur.trim());
  return parts;
}

function findUnquotedColon(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
    } else if (ch === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

function parseYamlScalar(raw, lineNo) {
  const s = raw.trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;

  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new SyntaxError(`line ${lineNo}: unterminated double-quoted string`);
    }
    return JSON.parse(s);
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new SyntaxError(`line ${lineNo}: unterminated single-quoted string`);
    }
    return s.slice(1, -1).replaceAll("''", "'");
  }
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) {
      throw new SyntaxError(`line ${lineNo}: unterminated YAML flow sequence`);
    }
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowElements(inner).map((el) => parseYamlScalar(el, lineNo));
  }
  if (s.startsWith('{')) {
    if (!s.endsWith('}')) {
      throw new SyntaxError(`line ${lineNo}: unterminated YAML flow mapping`);
    }
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitFlowElements(inner)) {
      const idx = findUnquotedColon(pair);
      if (idx === -1) throw new SyntaxError(`line ${lineNo}: invalid flow mapping entry`);
      const k = parseYamlScalar(pair.slice(0, idx), lineNo);
      const v = parseYamlScalar(pair.slice(idx + 1), lineNo);
      obj[String(k)] = v;
    }
    return obj;
  }
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

/**
 * Zero-dependency YAML parser for declarative producer manifests.
 * Supports nested mappings, sequences of scalars/objects, comments, quotes, and flow syntax.
 */
export function parseProducerYaml(text) {
  const rawLines = String(text)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  const tokens = [];
  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripYamlComment(rawLines[i]);
    if (!cleaned.trim()) continue;
    const lineNo = i + 1;
    if (/^\t/.test(cleaned)) {
      throw new SyntaxError(`line ${lineNo}: tabs are not allowed for YAML indentation`);
    }
    const indent = cleaned.match(/^ */)[0].length;
    tokens.push({ indent, text: cleaned.slice(indent).trimEnd(), lineNo });
  }

  if (tokens.length === 0) return {};

  let pos = 0;

  function parseBlock(minIndent) {
    const tok = tokens[pos];
    if (!tok || tok.indent < minIndent) return {};
    if (tok.text === '-' || tok.text.startsWith('- ')) {
      return parseSeq(tok.indent);
    }
    return parseMap(tok.indent);
  }

  function parseSeq(seqIndent) {
    const arr = [];
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.indent < seqIndent) break;
      if (tok.indent > seqIndent) {
        throw new SyntaxError(`line ${tok.lineNo}: unexpected indentation in YAML sequence`);
      }
      if (!(tok.text === '-' || tok.text.startsWith('- '))) break;

      const rest = tok.text.slice(1).trim();
      pos += 1;

      if (!rest) {
        if (pos < tokens.length && tokens[pos].indent > seqIndent) {
          arr.push(parseBlock(tokens[pos].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colonIdx = findUnquotedColon(rest);
      if (colonIdx !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
        const key = String(parseYamlScalar(rest.slice(0, colonIdx), tok.lineNo));
        const valText = rest.slice(colonIdx + 1).trim();
        const obj = {};
        if (valText !== '') {
          obj[key] = parseYamlScalar(valText, tok.lineNo);
        } else if (pos < tokens.length && tokens[pos].indent > seqIndent + 2) {
          obj[key] = parseBlock(tokens[pos].indent);
        } else {
          obj[key] = null;
        }
        if (pos < tokens.length && tokens[pos].indent > seqIndent) {
          const itemIndent = tokens[pos].indent;
          const extra = parseMap(itemIndent);
          Object.assign(obj, extra);
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(rest, tok.lineNo));
      }
    }
    return arr;
  }

  function parseMap(mapIndent) {
    const obj = {};
    while (pos < tokens.length) {
      const tok = tokens[pos];
      if (tok.indent < mapIndent) break;
      if (tok.indent > mapIndent) {
        throw new SyntaxError(`line ${tok.lineNo}: unexpected indentation in YAML mapping`);
      }
      if (tok.text === '-' || tok.text.startsWith('- ')) break;

      const colonIdx = findUnquotedColon(tok.text);
      if (colonIdx === -1) {
        throw new SyntaxError(`line ${tok.lineNo}: expected "key: value" in YAML mapping`);
      }
      const key = String(parseYamlScalar(tok.text.slice(0, colonIdx), tok.lineNo));
      const valText = tok.text.slice(colonIdx + 1).trim();
      pos += 1;

      if (valText !== '') {
        obj[key] = parseYamlScalar(valText, tok.lineNo);
      } else if (pos < tokens.length && tokens[pos].indent > mapIndent) {
        obj[key] = parseBlock(tokens[pos].indent);
      } else if (
        pos < tokens.length &&
        tokens[pos].indent === mapIndent &&
        (tokens[pos].text === '-' || tokens[pos].text.startsWith('- '))
      ) {
        obj[key] = parseSeq(mapIndent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  return parseBlock(tokens[0].indent);
}

/**
 * Parse the header row of a CSV file (RFC-4180 quotes, UTF-8 BOM safe).
 */
export function parseCsvHeader(text, delimiter = ',') {
  const clean = String(text).replace(/^\uFEFF/, '');
  const firstLineEnd = clean.search(/\r?\n/);
  const headerLine = firstLineEnd === -1 ? clean : clean.slice(0, firstLineEnd);
  if (!headerLine.trim()) return { columns: [], error: 'CSV file is empty or missing header row' };

  const fields = [];
  let cur = '';
  let inQuotes = false;

  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (inQuotes) {
      if (ch === '"') {
        if (headerLine[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQuotes) {
    return { columns: [], error: 'unterminated quoted column in CSV header' };
  }
  fields.push(cur.trim());

  const seen = new Set();
  for (const col of fields) {
    if (!col) return { columns: [], error: 'CSV header contains an empty column name' };
    if (seen.has(col)) {
      return { columns: [], error: `CSV header contains duplicate column "${col}"` };
    }
    seen.add(col);
  }
  return { columns: fields, error: null };
}

function validateSafeRelativePath(pathVal, field, file, errors) {
  if (typeof pathVal !== 'string' || !pathVal.trim()) {
    errors.push({ file, field, message: `${field} must be a non-empty relative path` });
    return false;
  }
  if (pathVal.length > 256) {
    errors.push({ file, field, message: `${field} exceeds maximum length of 256` });
    return false;
  }
  if (pathVal.includes('\0')) {
    errors.push({ file, field, message: `${field} contains invalid null byte` });
    return false;
  }
  if (/[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(pathVal)) {
    errors.push({
      file,
      field,
      message: `${field} must be a repo-relative path, not an external URL or protocol`,
    });
    return false;
  }
  if (pathVal.includes('\\')) {
    errors.push({ file, field, message: `${field} must use forward slashes (no backslashes)` });
    return false;
  }
  if (isAbsolute(pathVal) || pathVal.startsWith('/') || pathVal.startsWith('~')) {
    errors.push({
      file,
      field,
      message: `${field} must be a repo-relative path (absolute paths are forbidden)`,
    });
    return false;
  }
  const segments = pathVal.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      errors.push({
        file,
        field,
        message: `${field} contains forbidden path traversal or empty segment ("${seg}")`,
      });
      return false;
    }
    if (!SAFE_PATH_SEGMENT_RE.test(seg)) {
      errors.push({
        file,
        field,
        message: `${field} contains unsupported characters in path segment "${seg}"`,
      });
      return false;
    }
  }
  return true;
}

function scanForCredentials(value, fieldPath, file, errors) {
  if (typeof value === 'string') {
    for (const { label, re } of CREDENTIAL_VALUE_PATTERNS) {
      if (re.test(value)) {
        errors.push({
          file,
          field: fieldPath,
          message: `embedded secret/credential pattern (${label}) is forbidden in ${fieldPath}`,
        });
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let idx = 0; idx < value.length; idx++) {
      scanForCredentials(value[idx], `${fieldPath}[${idx}]`, file, errors);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const childPath = fieldPath ? `${fieldPath}.${k}` : k;
      if (SECRET_KEY_RE.test(k)) {
        errors.push({
          file,
          field: childPath,
          message: `secret-like field "${k}" is forbidden in dataset producer declarations`,
        });
      }
      scanForCredentials(v, childPath, file, errors);
    }
  }
}

function validateAudience(audience, file, errors) {
  if (!isPlainObject(audience)) {
    errors.push({ file, field: 'audience', message: 'audience must be an object' });
    return;
  }
  for (const k of Object.keys(audience)) {
    if (!ALLOWED_AUDIENCE_KEYS.has(k)) {
      errors.push({ file, field: `audience.${k}`, message: `unknown property "audience.${k}"` });
    }
  }
  if (typeof audience.scope !== 'string' || !ALLOWED_AUDIENCE_SCOPES.has(audience.scope)) {
    errors.push({
      file,
      field: 'audience.scope',
      message: 'audience.scope must be "all_signed_in" or "groups"',
    });
    return;
  }

  for (const listKey of ['groups', 'roles']) {
    if (audience[listKey] !== undefined) {
      if (!Array.isArray(audience[listKey]) || audience[listKey].length === 0) {
        errors.push({
          file,
          field: `audience.${listKey}`,
          message: `audience.${listKey} must be a non-empty array of strings`,
        });
      } else {
        const seen = new Set();
        audience[listKey].forEach((entry, idx) => {
          if (typeof entry !== 'string' || !AUDIENCE_MEMBER_RE.test(entry)) {
            errors.push({
              file,
              field: `audience.${listKey}[${idx}]`,
              message: `audience.${listKey}[${idx}] is not a valid group/role identifier`,
            });
          } else if (seen.has(entry)) {
            errors.push({
              file,
              field: `audience.${listKey}[${idx}]`,
              message: `duplicate entry "${entry}" in audience.${listKey}`,
            });
          } else {
            seen.add(entry);
          }
        });
      }
    }
  }

  if (audience.scope === 'groups' && !audience.groups && !audience.roles) {
    errors.push({
      file,
      field: 'audience',
      message: 'audience.scope="groups" requires at least one of groups or roles',
    });
  }
  if (audience.scope === 'all_signed_in' && (audience.groups || audience.roles)) {
    errors.push({
      file,
      field: 'audience',
      message: 'audience.scope="all_signed_in" must not specify groups or roles',
    });
  }
}

function validateSource(kind, source, file, errors) {
  if (!isPlainObject(source)) {
    errors.push({ file, field: 'source', message: 'source must be an object' });
    return;
  }

  if (kind === 'static-csv') {
    for (const k of Object.keys(source)) {
      if (k !== 'path' && k !== 'delimiter') {
        errors.push({
          file,
          field: `source.${k}`,
          message: `unknown property "source.${k}" for static-csv producer`,
        });
      }
    }
    validateSafeRelativePath(source.path, 'source.path', file, errors);
    if (source.delimiter !== undefined && !ALLOWED_CSV_DELIMITERS.has(source.delimiter)) {
      errors.push({
        file,
        field: 'source.delimiter',
        message: 'source.delimiter must be one of ",", "\\t", ";", or "|"',
      });
    }
  } else if (kind === 'static-json') {
    for (const k of Object.keys(source)) {
      if (k !== 'path' && k !== 'recordsPath') {
        errors.push({
          file,
          field: `source.${k}`,
          message: `unknown property "source.${k}" for static-json producer`,
        });
      }
    }
    validateSafeRelativePath(source.path, 'source.path', file, errors);
    if (
      source.recordsPath !== undefined &&
      (typeof source.recordsPath !== 'string' ||
        source.recordsPath.length > 128 ||
        !RECORDS_PATH_RE.test(source.recordsPath))
    ) {
      errors.push({
        file,
        field: 'source.recordsPath',
        message: 'source.recordsPath must be a valid dot-separated identifier path',
      });
    }
  } else if (kind === 'derived-query') {
    const allowed = new Set(['fromDataset', 'select', 'where', 'groupBy', 'orderBy', 'limit']);
    for (const k of Object.keys(source)) {
      if (!allowed.has(k)) {
        errors.push({
          file,
          field: `source.${k}`,
          message: `unknown property "source.${k}" for derived-query producer`,
        });
      }
    }
    if (typeof source.fromDataset !== 'string' || !DATASET_SLUG_RE.test(source.fromDataset)) {
      errors.push({
        file,
        field: 'source.fromDataset',
        message: 'source.fromDataset must be a valid dataset slug',
      });
    }
    if (source.select !== undefined) {
      if (
        !Array.isArray(source.select) ||
        source.select.length === 0 ||
        source.select.length > 200
      ) {
        errors.push({
          file,
          field: 'source.select',
          message: 'source.select must be an array with 1-200 items',
        });
      } else {
        source.select.forEach((item, idx) => {
          const field = `source.select[${idx}]`;
          if (!isPlainObject(item)) {
            errors.push({ file, field, message: `${field} must be an object` });
            return;
          }
          for (const k of Object.keys(item)) {
            if (!['col', 'agg', 'as'].includes(k)) {
              errors.push({
                file,
                field: `${field}.${k}`,
                message: `unknown property "${field}.${k}"`,
              });
            }
          }
          if (typeof item.col !== 'string' || !IDENT_RE.test(item.col)) {
            errors.push({
              file,
              field: `${field}.col`,
              message: `${field}.col must be a valid identifier`,
            });
          }
          if (item.agg !== undefined && !ALLOWED_AGG_OPS.has(item.agg)) {
            errors.push({ file, field: `${field}.agg`, message: `${field}.agg is invalid` });
          }
          if (item.as !== undefined && (typeof item.as !== 'string' || !IDENT_RE.test(item.as))) {
            errors.push({
              file,
              field: `${field}.as`,
              message: `${field}.as must be a valid identifier`,
            });
          }
        });
      }
    }
    if (source.where !== undefined) {
      if (!Array.isArray(source.where) || source.where.length > 50) {
        errors.push({
          file,
          field: 'source.where',
          message: 'source.where must be an array (<= 50)',
        });
      } else {
        source.where.forEach((w, idx) => {
          const field = `source.where[${idx}]`;
          if (!isPlainObject(w)) {
            errors.push({ file, field, message: `${field} must be an object` });
            return;
          }
          for (const k of Object.keys(w)) {
            if (!['col', 'op', 'value'].includes(k)) {
              errors.push({
                file,
                field: `${field}.${k}`,
                message: `unknown property "${field}.${k}"`,
              });
            }
          }
          if (typeof w.col !== 'string' || !IDENT_RE.test(w.col)) {
            errors.push({
              file,
              field: `${field}.col`,
              message: `${field}.col must be a valid identifier`,
            });
          }
          if (typeof w.op !== 'string' || !ALLOWED_WHERE_OPS.has(w.op)) {
            errors.push({ file, field: `${field}.op`, message: `${field}.op is invalid` });
          }
          if (!['string', 'number', 'boolean'].includes(typeof w.value)) {
            errors.push({
              file,
              field: `${field}.value`,
              message: `${field}.value must be a string, number, or boolean`,
            });
          }
        });
      }
    }
    if (source.groupBy !== undefined) {
      if (!Array.isArray(source.groupBy) || source.groupBy.length > 20) {
        errors.push({
          file,
          field: 'source.groupBy',
          message: 'source.groupBy must be an array (<= 20)',
        });
      } else {
        source.groupBy.forEach((g, idx) => {
          if (typeof g !== 'string' || !IDENT_RE.test(g)) {
            errors.push({
              file,
              field: `source.groupBy[${idx}]`,
              message: `source.groupBy[${idx}] must be a valid identifier`,
            });
          }
        });
      }
    }
    if (source.orderBy !== undefined) {
      if (!Array.isArray(source.orderBy) || source.orderBy.length > 10) {
        errors.push({
          file,
          field: 'source.orderBy',
          message: 'source.orderBy must be an array (<= 10)',
        });
      } else {
        source.orderBy.forEach((o, idx) => {
          const field = `source.orderBy[${idx}]`;
          if (!isPlainObject(o)) {
            errors.push({ file, field, message: `${field} must be an object` });
            return;
          }
          for (const k of Object.keys(o)) {
            if (!['col', 'dir'].includes(k)) {
              errors.push({
                file,
                field: `${field}.${k}`,
                message: `unknown property "${field}.${k}"`,
              });
            }
          }
          if (typeof o.col !== 'string' || !IDENT_RE.test(o.col)) {
            errors.push({
              file,
              field: `${field}.col`,
              message: `${field}.col must be a valid identifier`,
            });
          }
          if (o.dir !== undefined && !ALLOWED_ORDER_DIRS.has(o.dir)) {
            errors.push({
              file,
              field: `${field}.dir`,
              message: `${field}.dir must be "asc" or "desc"`,
            });
          }
        });
      }
    }
    if (source.limit !== undefined) {
      if (!Number.isInteger(source.limit) || source.limit < 1 || source.limit > 50000) {
        errors.push({
          file,
          field: 'source.limit',
          message: 'source.limit must be an integer between 1 and 50000',
        });
      }
    }
  } else if (kind === 'scheduled-export') {
    const allowed = new Set(['fromDataset', 'readModel', 'path', 'format']);
    for (const k of Object.keys(source)) {
      if (!allowed.has(k)) {
        errors.push({
          file,
          field: `source.${k}`,
          message: `unknown property "source.${k}" for scheduled-export producer`,
        });
      }
    }
    const present = ['fromDataset', 'readModel', 'path'].filter((k) => source[k] !== undefined);
    if (present.length !== 1) {
      errors.push({
        file,
        field: 'source',
        message:
          'scheduled-export source must specify exactly one of fromDataset, readModel, or path',
      });
    }
    if (
      source.fromDataset !== undefined &&
      (typeof source.fromDataset !== 'string' || !DATASET_SLUG_RE.test(source.fromDataset))
    ) {
      errors.push({
        file,
        field: 'source.fromDataset',
        message: 'source.fromDataset must be a valid dataset slug',
      });
    }
    if (
      source.readModel !== undefined &&
      (typeof source.readModel !== 'string' || !DATASET_SLUG_RE.test(source.readModel))
    ) {
      errors.push({
        file,
        field: 'source.readModel',
        message: 'source.readModel must be a valid read-model slug',
      });
    }
    if (source.path !== undefined) {
      validateSafeRelativePath(source.path, 'source.path', file, errors);
    }
    if (source.format !== undefined && !ALLOWED_EXPORT_FORMATS.has(source.format)) {
      errors.push({
        file,
        field: 'source.format',
        message: 'source.format must be "parquet", "csv", or "json"',
      });
    }
  }
}

/**
 * Validate a parsed dataset producer declaration object against schemas/pulse-dataset-producer.v1.json.
 */
export function validateProducerDocument(
  doc,
  { expectedSlug = null, file = 'producer.json' } = {},
) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return [{ file, field: '$', message: 'producer declaration must be a JSON/YAML object' }];
  }

  scanForCredentials(doc, '', file, errors);

  for (const k of Object.keys(doc)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      errors.push({ file, field: k, message: `unknown top-level property "${k}"` });
    }
  }

  if (doc.schemaVersion !== PRODUCER_SCHEMA_VERSION) {
    errors.push({
      file,
      field: 'schemaVersion',
      message: `schemaVersion must be "${PRODUCER_SCHEMA_VERSION}"`,
    });
  }

  if (typeof doc.name !== 'string' || !DATASET_SLUG_RE.test(doc.name)) {
    errors.push({
      file,
      field: 'name',
      message: 'name must match ^[a-z0-9][a-z0-9_-]{0,62}$',
    });
  } else if (expectedSlug && doc.name !== expectedSlug) {
    errors.push({
      file,
      field: 'name',
      message: `producer path slug "${expectedSlug}" does not match declared name "${doc.name}"`,
    });
  }

  if (
    doc.title !== undefined &&
    (typeof doc.title !== 'string' || !doc.title.trim() || doc.title.length > 200)
  ) {
    errors.push({
      file,
      field: 'title',
      message: 'title must be a non-empty string (<= 200 chars)',
    });
  }

  if (
    doc.description !== undefined &&
    (typeof doc.description !== 'string' || doc.description.length > 1000)
  ) {
    errors.push({
      file,
      field: 'description',
      message: 'description must be a string (<= 1000 chars)',
    });
  }

  if (typeof doc.kind !== 'string' || !ALLOWED_PRODUCER_KINDS.has(doc.kind)) {
    errors.push({
      file,
      field: 'kind',
      message: `kind must be one of ${[...ALLOWED_PRODUCER_KINDS].join(', ')}`,
    });
  } else {
    validateSource(doc.kind, doc.source, file, errors);
  }

  if (doc.schedule !== undefined) {
    if (doc.kind && doc.kind !== 'scheduled-export') {
      errors.push({
        file,
        field: 'schedule',
        message: `schedule is only allowed for kind="scheduled-export", not "${doc.kind}"`,
      });
    } else if (!isValidCronExpression(doc.schedule)) {
      errors.push({
        file,
        field: 'schedule',
        message: `invalid cron expression "${String(doc.schedule)}" (must be valid 5-field UTC cron)`,
      });
    }
  }

  if (doc.publicSafe !== undefined && typeof doc.publicSafe !== 'boolean') {
    errors.push({ file, field: 'publicSafe', message: 'publicSafe must be a boolean' });
  }

  if (doc.audience !== undefined) {
    validateAudience(doc.audience, file, errors);
  }

  const isRestrictedAudience =
    isPlainObject(doc.audience) &&
    (doc.audience.scope === 'groups' ||
      (Array.isArray(doc.audience.groups) && doc.audience.groups.length > 0) ||
      (Array.isArray(doc.audience.roles) && doc.audience.roles.length > 0));
  if (doc.publicSafe === true && isRestrictedAudience) {
    errors.push({
      file,
      field: 'publicSafe',
      message: 'publicSafe cannot be true when audience is restricted',
    });
  }

  if (!Array.isArray(doc.columns) || doc.columns.length === 0 || doc.columns.length > 500) {
    errors.push({
      file,
      field: 'columns',
      message: 'columns must be a non-empty array (1-500 items)',
    });
  } else {
    const seenCols = new Set();
    doc.columns.forEach((col, idx) => {
      const field = `columns[${idx}]`;
      if (!isPlainObject(col)) {
        errors.push({ file, field, message: `${field} must be an object` });
        return;
      }
      for (const k of Object.keys(col)) {
        if (!ALLOWED_COLUMN_KEYS.has(k)) {
          errors.push({
            file,
            field: `${field}.${k}`,
            message: `unknown property "${field}.${k}"`,
          });
        }
      }
      if (typeof col.name !== 'string' || col.name.length > 128 || !IDENT_RE.test(col.name)) {
        errors.push({
          file,
          field: `${field}.name`,
          message: `${field}.name must be a valid column identifier`,
        });
      } else if (seenCols.has(col.name)) {
        errors.push({
          file,
          field: `${field}.name`,
          message: `duplicate column "${col.name}"`,
        });
      } else {
        seenCols.add(col.name);
      }
      if (typeof col.type !== 'string' || !ALLOWED_COLUMN_TYPES.has(col.type)) {
        errors.push({
          file,
          field: `${field}.type`,
          message: `${field}.type must be one of ${[...ALLOWED_COLUMN_TYPES].join(', ')}`,
        });
      }
      if (col.nullable !== undefined && typeof col.nullable !== 'boolean') {
        errors.push({
          file,
          field: `${field}.nullable`,
          message: `${field}.nullable must be a boolean`,
        });
      }
      if (
        col.description !== undefined &&
        (typeof col.description !== 'string' || col.description.length > 500)
      ) {
        errors.push({
          file,
          field: `${field}.description`,
          message: `${field}.description must be a string (<= 500 chars)`,
        });
      }
    });
  }

  return errors;
}

function resolveContainedFile(root, relPath, file, errors) {
  const abs = resolve(root, relPath);
  const relFromRoot = relative(root, abs);
  if (relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    errors.push({
      file,
      field: 'source.path',
      message: `source.path "${relPath}" resolves outside the repository root`,
    });
    return null;
  }
  if (!existsSync(abs)) {
    errors.push({
      file,
      field: 'source.path',
      message: `referenced data file "${relPath}" does not exist`,
    });
    return null;
  }
  let stat;
  try {
    stat = statSync(abs);
  } catch (err) {
    errors.push({
      file,
      field: 'source.path',
      message: `unable to stat "${relPath}": ${err.message}`,
    });
    return null;
  }
  if (!stat.isFile()) {
    errors.push({
      file,
      field: 'source.path',
      message: `referenced data path "${relPath}" is not a regular file`,
    });
    return null;
  }

  const realRoot = realpathSync(root);
  const realAbs = realpathSync(abs);
  if (realAbs !== realRoot && !realAbs.startsWith(`${realRoot}${sep}`)) {
    errors.push({
      file,
      field: 'source.path',
      message: `referenced data file "${relPath}" escapes repository root via symlink`,
    });
    return null;
  }
  return abs;
}

function verifyStaticCsvData(absFile, producer, file, errors) {
  let content;
  try {
    content = readFileSync(absFile, 'utf8');
  } catch (err) {
    errors.push({ file, field: 'source.path', message: `failed to read CSV: ${err.message}` });
    return;
  }
  const delimiter = producer.source.delimiter || ',';
  const { columns: actualCols, error } = parseCsvHeader(content, delimiter);
  if (error) {
    errors.push({ file, field: 'source.path', message: error });
    return;
  }
  const actualSet = new Set(actualCols);
  const declaredCols = producer.columns.map((c) => c.name);
  const declaredSet = new Set(declaredCols);

  const missingInFile = declaredCols.filter((c) => !actualSet.has(c));
  const undeclaredInFile = actualCols.filter((c) => !declaredSet.has(c));
  if (missingInFile.length > 0) {
    errors.push({
      file,
      field: 'columns',
      message: `declared column(s) missing from CSV header (${producer.source.path}): ${missingInFile.join(', ')}`,
    });
  }
  if (undeclaredInFile.length > 0) {
    errors.push({
      file,
      field: 'columns',
      message: `CSV header (${producer.source.path}) has undeclared column(s): ${undeclaredInFile.join(', ')}`,
    });
  }
}

function verifyStaticJsonData(absFile, producer, file, errors) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(absFile, 'utf8'));
  } catch (err) {
    errors.push({
      file,
      field: 'source.path',
      message: `invalid JSON in data file (${producer.source.path}): ${err.message}`,
    });
    return;
  }

  let rows;
  if (producer.source.recordsPath) {
    let cur = parsed;
    for (const seg of producer.source.recordsPath.split('.')) {
      if (!isPlainObject(cur) || !(seg in cur)) {
        errors.push({
          file,
          field: 'source.recordsPath',
          message: `recordsPath "${producer.source.recordsPath}" not found in ${producer.source.path}`,
        });
        return;
      }
      cur = cur[seg];
    }
    rows = cur;
  } else if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed.rows)) {
    rows = parsed.rows;
  } else {
    errors.push({
      file,
      field: 'source.path',
      message: `JSON data file (${producer.source.path}) must be an array of objects or { "rows": [...] }`,
    });
    return;
  }

  if (!Array.isArray(rows)) {
    errors.push({
      file,
      field: 'source.recordsPath',
      message: `records at "${producer.source.recordsPath}" must be an array of objects`,
    });
    return;
  }

  if (rows.length === 0) return;

  const actualSet = new Set();
  const nonNullable = producer.columns.filter((c) => c.nullable === false).map((c) => c.name);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isPlainObject(row)) {
      errors.push({
        file,
        field: 'source.path',
        message: `JSON row[${i}] in ${producer.source.path} must be an object`,
      });
      return;
    }
    for (const k of Object.keys(row)) actualSet.add(k);
    for (const col of nonNullable) {
      if (row[col] === undefined || row[col] === null) {
        errors.push({
          file,
          field: 'columns',
          message: `non-nullable column "${col}" is null/missing at row[${i}] in ${producer.source.path}`,
        });
        break;
      }
    }
  }

  const declaredCols = producer.columns.map((c) => c.name);
  const declaredSet = new Set(declaredCols);
  const missingInFile = declaredCols.filter((c) => !actualSet.has(c));
  const undeclaredInFile = [...actualSet].filter((c) => !declaredSet.has(c));
  if (missingInFile.length > 0) {
    errors.push({
      file,
      field: 'columns',
      message: `declared column(s) missing from JSON records (${producer.source.path}): ${missingInFile.join(', ')}`,
    });
  }
  if (undeclaredInFile.length > 0) {
    errors.push({
      file,
      field: 'columns',
      message: `JSON records (${producer.source.path}) contain undeclared column(s): ${undeclaredInFile.join(', ')}`,
    });
  }
}

function loadManifestDatasets(datasetsDir) {
  const manifests = new Map();
  if (!existsSync(datasetsDir)) return manifests;
  for (const abs of walkFiles(datasetsDir)) {
    const rel = relative(datasetsDir, abs).replaceAll('\\', '/');
    if (isProducerFile(rel)) continue;
    if (abs.endsWith('.json')) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(abs, 'utf8'));
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      if (typeof parsed.name !== 'string' || !DATASET_SLUG_RE.test(parsed.name)) continue;
      if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) continue;
      const cols = new Set();
      for (const c of parsed.columns) {
        if (typeof c === 'string' && IDENT_RE.test(c)) cols.add(c);
        else if (isPlainObject(c) && typeof c.name === 'string' && IDENT_RE.test(c.name)) {
          cols.add(c.name);
        }
      }
      if (cols.size > 0) {
        manifests.set(parsed.name, { name: parsed.name, columns: cols, source: rel });
      }
    } else if (abs.endsWith('.yaml') || abs.endsWith('.yml')) {
      try {
        const parsed = parseProducerYaml(readFileSync(abs, 'utf8'));
        const target = isPlainObject(parsed.manifest) ? parsed.manifest : parsed;
        const fallback = rel
          .replace(/\.(yaml|yml)$/, '')
          .split('/')
          .pop();
        const name = typeof target.name === 'string' ? target.name : fallback;
        if (!DATASET_SLUG_RE.test(name) || !Array.isArray(target.columns)) continue;
        const cols = new Set();
        for (const c of target.columns) {
          if (typeof c === 'string' && IDENT_RE.test(c)) cols.add(c);
          else if (isPlainObject(c) && typeof c.name === 'string' && IDENT_RE.test(c.name)) {
            cols.add(c.name);
          }
        }
        if (cols.size > 0 && !manifests.has(name)) {
          manifests.set(name, { name, columns: cols, source: rel });
        }
      } catch {
        // Non-producer YAML errors are left to the dashboard validator.
      }
    }
  }
  return manifests;
}

/**
 * Discover and validate every tenant-declared dataset producer in a content repository.
 */
export function validateDatasetProducers(repoRoot = process.cwd(), options = {}) {
  let rootInput = repoRoot;
  let opts = options;
  if (isPlainObject(repoRoot)) {
    opts = repoRoot;
    rootInput = repoRoot.root || process.cwd();
  }

  const root = resolve(rootInput || process.cwd());
  const datasetsDir = resolve(opts.datasetsDir || join(root, 'datasets'));
  const errors = [];
  const producers = [];
  const producerByName = new Map();
  const dataFilePaths = new Set();

  if (!existsSync(datasetsDir)) {
    return {
      ok: true,
      schema: PRODUCER_SCHEMA_VERSION,
      checkedCount: 0,
      producers: [],
      datasets: new Map(),
      dataFilePaths,
      errors: [],
    };
  }

  const manifests = opts.existingManifestDatasets || loadManifestDatasets(datasetsDir);

  for (const abs of walkFiles(datasetsDir)) {
    const relFromDatasets = relative(datasetsDir, abs).replaceAll('\\', '/');
    const match = matchProducerPath(relFromDatasets);
    if (!match) continue;

    const fileLabel = relative(root, abs).replaceAll('\\', '/');
    if (!match.validLocation) {
      errors.push({
        file: fileLabel,
        field: '$',
        message:
          'producer declaration must live at datasets/<name>/producer.{json,yaml,yml} or datasets/<name>.producer.json',
      });
      continue;
    }

    let raw;
    let doc;
    try {
      raw = readFileSync(abs, 'utf8');
      doc = match.ext === 'json' ? JSON.parse(raw) : parseProducerYaml(raw);
    } catch (err) {
      errors.push({
        file: fileLabel,
        field: '$',
        message: `failed to parse ${match.ext.toUpperCase()} producer declaration: ${err.message}`,
      });
      continue;
    }

    const docErrors = validateProducerDocument(doc, {
      expectedSlug: match.expectedSlug,
      file: fileLabel,
    });
    for (const { label, re } of CREDENTIAL_VALUE_PATTERNS) {
      if (re.test(raw) && !docErrors.some((e) => e.message.includes(label))) {
        docErrors.push({
          file: fileLabel,
          field: '$',
          message: `embedded secret/credential pattern (${label}) is forbidden in producer file`,
        });
      }
    }
    errors.push(...docErrors);

    if (typeof doc.name === 'string' && DATASET_SLUG_RE.test(doc.name)) {
      if (producerByName.has(doc.name)) {
        errors.push({
          file: fileLabel,
          field: 'name',
          message: `duplicate dataset producer name "${doc.name}" (already declared in ${producerByName.get(doc.name).file})`,
        });
        continue;
      }

      const cols = new Set();
      if (Array.isArray(doc.columns)) {
        for (const c of doc.columns) {
          if (isPlainObject(c) && typeof c.name === 'string' && IDENT_RE.test(c.name)) {
            cols.add(c.name);
          }
        }
      }

      // Check manifest.json conflict when same dataset is also declared as a manifest.
      if (manifests.has(doc.name) && cols.size > 0) {
        const manifest = manifests.get(doc.name);
        const missingInManifest = [...cols].filter((c) => !manifest.columns.has(c));
        const missingInProducer = [...manifest.columns].filter((c) => !cols.has(c));
        if (missingInManifest.length > 0 || missingInProducer.length > 0) {
          errors.push({
            file: fileLabel,
            field: 'columns',
            message: `producer "${doc.name}" conflicts with manifest (${manifest.source}): mismatched columns`,
          });
        }
      }

      const entry = {
        name: doc.name,
        kind: doc.kind,
        file: fileLabel,
        doc,
        columns: cols,
        publicSafe: doc.publicSafe === true,
        audience: doc.audience || { scope: 'all_signed_in' },
      };
      producerByName.set(doc.name, entry);
      producers.push(entry);

      if (docErrors.length === 0) {
        if (doc.kind === 'static-csv') {
          const absData = resolveContainedFile(root, doc.source.path, fileLabel, errors);
          if (absData) {
            dataFilePaths.add(absData);
            verifyStaticCsvData(absData, doc, fileLabel, errors);
          }
        } else if (doc.kind === 'static-json') {
          const absData = resolveContainedFile(root, doc.source.path, fileLabel, errors);
          if (absData) {
            dataFilePaths.add(absData);
            verifyStaticJsonData(absData, doc, fileLabel, errors);
          }
        } else if (doc.kind === 'scheduled-export' && doc.source.path) {
          const absData = resolveContainedFile(root, doc.source.path, fileLabel, errors);
          if (absData) dataFilePaths.add(absData);
        }
      }
    }
  }

  // Verify upstream dataset references and detect cycles for derived-query / scheduled-export.
  const allKnownDatasets = new Map();
  for (const [k, v] of manifests.entries()) allKnownDatasets.set(k, v);
  for (const [k, v] of producerByName.entries()) allKnownDatasets.set(k, v);

  const deps = new Map();
  for (const entry of producers) {
    const fromDs =
      isPlainObject(entry.doc.source) && typeof entry.doc.source.fromDataset === 'string'
        ? entry.doc.source.fromDataset
        : null;
    if (!fromDs) continue;

    if (fromDs === entry.name) {
      errors.push({
        file: entry.file,
        field: 'source.fromDataset',
        message: `dataset "${entry.name}" cannot reference itself (cycle)`,
      });
      continue;
    }

    const upstream = allKnownDatasets.get(fromDs);
    if (!upstream) {
      errors.push({
        file: entry.file,
        field: 'source.fromDataset',
        message: `referenced upstream dataset "${fromDs}" is not declared in datasets/`,
      });
      continue;
    }

    deps.set(entry.name, fromDs);

    if (entry.kind === 'derived-query' && upstream.columns.size > 0) {
      const src = entry.doc.source;
      const selectOutputs = new Set();
      const selectAliases = new Set();

      if (Array.isArray(src.select)) {
        for (const item of src.select) {
          if (!isPlainObject(item) || typeof item.col !== 'string') continue;
          if (!upstream.columns.has(item.col)) {
            errors.push({
              file: entry.file,
              field: 'source.select',
              message: `derived-query select column "${item.col}" does not exist in upstream dataset "${fromDs}"`,
            });
          }
          if (item.as) {
            selectAliases.add(item.as);
            selectOutputs.add(item.as);
          } else {
            selectOutputs.add(item.col);
          }
        }
        const missingOut = [...entry.columns].filter((c) => !selectOutputs.has(c));
        const extraOut = [...selectOutputs].filter((c) => !entry.columns.has(c));
        if (missingOut.length > 0 || extraOut.length > 0) {
          errors.push({
            file: entry.file,
            field: 'columns',
            message: `derived-query declared columns do not match source.select outputs`,
          });
        }
      }

      for (const w of src.where || []) {
        if (isPlainObject(w) && typeof w.col === 'string' && !upstream.columns.has(w.col)) {
          errors.push({
            file: entry.file,
            field: 'source.where',
            message: `derived-query where column "${w.col}" does not exist in upstream dataset "${fromDs}"`,
          });
        }
      }

      for (const g of src.groupBy || []) {
        if (typeof g === 'string' && !upstream.columns.has(g)) {
          errors.push({
            file: entry.file,
            field: 'source.groupBy',
            message: `derived-query groupBy column "${g}" does not exist in upstream dataset "${fromDs}"`,
          });
        }
      }

      for (const o of src.orderBy || []) {
        if (
          isPlainObject(o) &&
          typeof o.col === 'string' &&
          !upstream.columns.has(o.col) &&
          !selectAliases.has(o.col)
        ) {
          errors.push({
            file: entry.file,
            field: 'source.orderBy',
            message: `derived-query orderBy column "${o.col}" does not exist in upstream dataset "${fromDs}"`,
          });
        }
      }
    }
  }

  // DFS cycle detection across producer dependency graph.
  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const reportedCycles = new Set();
  for (const name of deps.keys()) {
    if (state.get(name) === 2) continue;
    const trail = [];
    let cur = name;
    while (cur && deps.has(cur)) {
      if (state.get(cur) === 1) {
        const cycleStart = trail.indexOf(cur);
        const cycle = [...trail.slice(cycleStart), cur];
        const key = [...cycle].sort().join('->');
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          const owner = producerByName.get(cycle[0]);
          errors.push({
            file: owner ? owner.file : `datasets/${cycle[0]}`,
            field: 'source.fromDataset',
            message: `derived dataset dependency cycle detected: ${cycle.join(' -> ')}`,
          });
        }
        break;
      }
      if (state.get(cur) === 2) break;
      state.set(cur, 1);
      trail.push(cur);
      cur = deps.get(cur);
    }
    for (const node of trail) state.set(node, 2);
  }

  const datasets = new Map();
  for (const entry of producers) {
    if (entry.columns.size > 0) {
      datasets.set(entry.name, {
        name: entry.name,
        columns: entry.columns,
        source: entry.file,
        kind: entry.kind,
        publicSafe: entry.publicSafe,
        audience: entry.audience,
      });
    }
  }

  return {
    ok: errors.length === 0,
    schema: PRODUCER_SCHEMA_VERSION,
    checkedCount: producers.length,
    producers: producers.map((p) => ({
      name: p.name,
      kind: p.kind,
      file: p.file,
      columns: [...p.columns],
      publicSafe: p.publicSafe,
      audience: p.audience,
    })),
    datasets,
    dataFilePaths,
    errors,
  };
}

function parseCliArgs(argv) {
  const opts = {
    root: process.cwd(),
    datasetsDir: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') opts.root = resolve(argv[++i] || '');
    else if (a === '--datasets') opts.datasetsDir = resolve(argv[++i] || '');
    else if (a === '--json') opts.json = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return {
    root: opts.root,
    datasetsDir: opts.datasetsDir || join(opts.root, 'datasets'),
    json: opts.json,
  };
}

const isDirect =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = validateDatasetProducers(opts.root, { datasetsDir: opts.datasetsDir });
  const printable = {
    ok: result.ok,
    schema: result.schema,
    checkedCount: result.checkedCount,
    producers: result.producers,
    errors: result.errors,
  };
  if (opts.json) {
    console.log(JSON.stringify(printable, null, 2));
  } else {
    for (const e of result.errors) {
      const loc = e.field && e.field !== '$' ? ` (${e.field})` : '';
      console.error(`::error file=${e.file}::${e.message}${loc}`);
    }
    if (result.ok) {
      console.log(`dataset producers ok (${result.checkedCount} checked)`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
