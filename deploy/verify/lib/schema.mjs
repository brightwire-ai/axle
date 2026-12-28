import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export const resultSchema = JSON.parse(
  readFileSync(new URL('../result.schema.json', import.meta.url), 'utf8'),
);

export function validateAgainst(schema, value, path = '') {
  const errors = [];
  const where = path || '/';
  const fail = (msg) => errors.push(`${where} ${msg}`);
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      fail('must be an object');
      return errors;
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(props, key)) fail(`unexpected property ${key}`);
      }
    }
    for (const key of schema.required || []) {
      if (value[key] === undefined) fail(`missing ${key}`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (value[key] !== undefined)
        errors.push(...validateAgainst(sub, value[key], `${path}/${key}`));
    }
    return errors;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      fail('must be an array');
      return errors;
    }
    if (schema.minItems != null && value.length < schema.minItems)
      fail(`must have at least ${schema.minItems} items`);
    if (schema.maxItems != null && value.length > schema.maxItems)
      fail(`must have at most ${schema.maxItems} items`);
    if (schema.items)
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      value.forEach((item, i) =>
        errors.push(...validateAgainst(schema.items, item, `${path}/${i}`)),
      );
    return errors;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      fail('must be a string');
      return errors;
    }
    if (schema.minLength != null && value.length < schema.minLength) fail('is too short');
    if (schema.maxLength != null && value.length > schema.maxLength) fail('is too long');
    if (schema.enum && !schema.enum.includes(value))
      fail(`must be one of ${schema.enum.join(', ')}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      fail(`must match ${schema.pattern}`);
    if (
      schema.format === 'date-time' &&
      (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))
    ) {
      fail('must be an RFC3339 UTC timestamp');
    }
    if (schema.const != null && value !== schema.const) fail(`must be ${schema.const}`);
    return errors;
  }
  fail('unsupported schema type');
  return errors;
}

export function validateResult(result) {
  const errors = validateAgainst(resultSchema, result);
  if (
    result &&
    (result.status === 'fail' || result.status === 'skip') &&
    (typeof result.reason !== 'string' || !result.reason.trim())
  ) {
    errors.push('/reason is required when status is fail or skip');
  }
  return errors;
}

export const schemaPath = fileURLToPath(new URL('../result.schema.json', import.meta.url));
