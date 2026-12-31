/**
 * Structured-error reshaping tests — SPIKE (Pydantic AI Feature Eval, card 01).
 * Run: npm run build && npm test
 *
 * These prove the before/after quality difference that the spike is testing:
 * raw Twenty 400 bodies become structured, field-pointed, self-correctable
 * errors — without touching the already-working zod input validation path.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractOffendingFields,
  parseTwentyError,
  renderCrmError,
  reshapeCrmError,
  TwentyHttpError,
} from '../errors.js';

test('parseTwentyError extracts status + body from twenty.ts format', () => {
  const { status, body } = parseTwentyError(
    'Twenty HTTP 400 (alpha): {"messages":["Field \\"foo\\" does not exist"]}',
  );
  assert.equal(status, 400);
  assert.match(body, /does not exist/);
});

test('parseTwentyError passes through non-Twenty errors', () => {
  const { status, body } = parseTwentyError('fetch failed: ECONNRESET');
  assert.equal(status, undefined);
  assert.equal(body, 'fetch failed: ECONNRESET');
});

test('extractOffendingFields finds unknown-field names (REAL Twenty bodies, captured live 2026-06-29)', () => {
  // Twenty's actual dominant phrasing:
  assert.deepEqual(extractOffendingFields('Object person doesn\'t have any "emailz" field.'), [
    'emailz',
  ]);
  assert.deepEqual(extractOffendingFields('Invalid object value \'Bob Smith\' for field "name"'), [
    'name',
  ]);
  // other-backend / future phrasings still work:
  assert.deepEqual(extractOffendingFields('Field "phoneNumber" does not exist'), ['phoneNumber']);
  assert.deepEqual(extractOffendingFields('property emailz should not exist'), ['emailz']);
});

test('REAL captured Twenty 400 -> pointed field (the actual win, against live data)', () => {
  const raw = new Error(
    'Twenty HTTP 400 (alpha): {"statusCode":400,"error":"BadRequestException","messages":["Object person doesn\'t have any \\"emailz\\" field."]}',
  );
  const s = reshapeCrmError(raw, { object: 'people', knownFields: ['name', 'emails', 'phones'] });
  assert.equal(s.status, 400);
  assert.deepEqual(s.offendingFields, ['emailz']);
  assert.deepEqual(s.knownFields, ['name', 'emails', 'phones']);
});

test('REAL unknown-object 400 -> object hint, no field noise', () => {
  const raw = new Error(
    'Twenty HTTP 400 (alpha): {"statusCode":400,"messages":["object \'nonexistentobj\' not found. eg: companies"]}',
  );
  const s = reshapeCrmError(raw, { object: 'nonexistentobj' });
  assert.equal(s.status, 400);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /Unknown object 'nonexistentobj'/);
  assert.equal(s.offendingFields, undefined);
});

test('reshape 400 -> structured, field-pointed, with hint (the core win)', () => {
  const raw = new Error(
    'Twenty HTTP 400 (alpha): {"messages":["Field \\"emailz\\" does not exist"]}',
  );
  const s = reshapeCrmError(raw, { object: 'people', knownFields: ['name', 'emails', 'phones'] });
  assert.equal(s.status, 400);
  assert.equal(s.object, 'people');
  assert.deepEqual(s.offendingFields, ['emailz']);
  assert.deepEqual(s.knownFields, ['name', 'emails', 'phones']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /crm_list_objects/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /Do not retry the same payload unchanged/);
  // renders as single-line JSON for the MCP err() wrapper
  const line = renderCrmError(s);
  assert.doesNotMatch(line, /\n/);
  assert.match(line, /"offendingFields"/);
});

test('reshape 404 -> not-found hint, no field noise', () => {
  const s = reshapeCrmError(new Error('Twenty HTTP 404 (beta): not found'), {
    object: 'companies',
  });
  assert.equal(s.status, 404);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /not found/i);
  assert.equal(s.offendingFields, undefined);
});

test('reshape 401/403 -> says NOT payload-fixable (prevents blind retry)', () => {
  const s = reshapeCrmError(new Error('Twenty HTTP 403 (x): forbidden'));
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /not fixable by changing the payload/);
});

test('reshape network error (no status) -> retry-may-help hint', () => {
  const s = reshapeCrmError(new Error('fetch failed'));
  assert.equal(s.status, undefined);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(s.hint!, /network\/timeout/);
});

test('reshape TwentyHttpError keeps field names and omits the raw body', () => {
  const err = new TwentyHttpError(
    'Twenty',
    400,
    'alpha',
    '{"messages":["Field \\"emailz\\" does not exist"]}',
  );
  const s = reshapeCrmError(err, { object: 'people', knownFields: ['name', 'emails'] });
  assert.equal(s.status, 400);
  assert.equal(s.error, 'Twenty HTTP 400 (alpha)');
  assert.deepEqual(s.offendingFields, ['emailz']);
});

test('never throws on weird input', () => {
  assert.doesNotThrow(() => reshapeCrmError(null));
  assert.doesNotThrow(() => reshapeCrmError({ nope: true }));
  assert.doesNotThrow(() => reshapeCrmError(undefined));
});
