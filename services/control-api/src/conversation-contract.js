// D4.1 conversation contract: typed conversation.brief / conversation.result
// envelopes and grant validation for hub<->spoke agent messages.
// Pure module: no I/O, no imports, no globals. Secret-free by construction —
// envelopes carry identifiers and metadata only, never credential material.
// Card 1878559416165336147 (Hub Operations); slice 1 of N — contract only.

export const MESSAGE_TYPES = Object.freeze({
  BRIEF: 'conversation.brief',
  RESULT: 'conversation.result',
});

export const REFUSAL_CODES = Object.freeze({
  INVALID_SCHEMA: 'invalid_schema',
  SECRET_FIELD: 'secret_field',
  GRANT_EXPIRED: 'grant_expired',
  GRANT_REVOKED: 'grant_revoked',
  GRANT_UNBOUND: 'grant_unbound',
  KILL_SWITCH: 'kill_switch',
});

function refusal(code, detail) {
  return { ok: false, code, detail };
}

function accept(value) {
  return { ok: true, value };
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIdentifier(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

function isIsoDate(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

const SECRET_KEY = /(secret|token|password|credential|private[-_]?key|api[-_]?key|bearer)/i;

function findSecretKey(value, path) {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (SECRET_KEY.test(key)) return path ? `${path}.${key}` : key;
    if (isPlainObject(value[key])) {
      const nested = findSecretKey(value[key], path ? `${path}.${key}` : key);
      if (nested) return nested;
    }
  }
  return null;
}

function checkEnvelope(input, required, allowed) {
  if (!isPlainObject(input))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'envelope must be an object');
  const secretPath = findSecretKey(input);
  if (secretPath) return refusal(REFUSAL_CODES.SECRET_FIELD, `secret-shaped field ${secretPath}`);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) return refusal(REFUSAL_CODES.INVALID_SCHEMA, `unknown field ${key}`);
  }
  for (const field of required) {
    if (!(field in input)) return refusal(REFUSAL_CODES.INVALID_SCHEMA, `missing field ${field}`);
  }
  return null;
}

const BRIEF_REQUIRED = [
  'type',
  'id',
  'actor',
  'fromSlug',
  'fromPersona',
  'toSlug',
  'toPersona',
  'ticketId',
  'grantId',
  'expiresAt',
  'message',
];
const BRIEF_ALLOWED = new Set(BRIEF_REQUIRED);
const RESULT_REQUIRED = [
  'type',
  'id',
  'actor',
  'fromSlug',
  'fromPersona',
  'toSlug',
  'toPersona',
  'ticketId',
  'grantId',
  'expiresAt',
  'briefId',
  'status',
  'summary',
];
const RESULT_ALLOWED = new Set(RESULT_REQUIRED);
const RESULT_STATUSES = new Set(['succeeded', 'failed', 'refused']);

function checkParties(input) {
  for (const field of [
    'actor',
    'fromSlug',
    'fromPersona',
    'toSlug',
    'toPersona',
    'ticketId',
    'grantId',
    'id',
  ]) {
    if (!isIdentifier(input[field]))
      return refusal(REFUSAL_CODES.INVALID_SCHEMA, `${field} must be a lowercase identifier`);
  }
  if (!isIsoDate(input.expiresAt))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'expiresAt must be an ISO timestamp');
  return null;
}

export function validateBrief(input) {
  const envelope = checkEnvelope(input, BRIEF_REQUIRED, BRIEF_ALLOWED);
  if (envelope) return envelope;
  if (input.type !== MESSAGE_TYPES.BRIEF)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, `type must be ${MESSAGE_TYPES.BRIEF}`);
  const parties = checkParties(input);
  if (parties) return parties;
  if (typeof input.message !== 'string' || input.message.length === 0)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'message must be a non-empty string');
  return accept(Object.freeze({ ...input }));
}

export function validateResult(input) {
  const envelope = checkEnvelope(input, RESULT_REQUIRED, RESULT_ALLOWED);
  if (envelope) return envelope;
  if (input.type !== MESSAGE_TYPES.RESULT)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, `type must be ${MESSAGE_TYPES.RESULT}`);
  const parties = checkParties(input);
  if (parties) return parties;
  if (!isIdentifier(input.briefId))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'briefId must be a lowercase identifier');
  if (!RESULT_STATUSES.has(input.status))
    return refusal(
      REFUSAL_CODES.INVALID_SCHEMA,
      `status must be one of ${[...RESULT_STATUSES].join(', ')}`,
    );
  if (typeof input.summary !== 'string' || input.summary.length === 0)
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'summary must be a non-empty string');
  return accept(Object.freeze({ ...input }));
}

const PUBLIC_FIELDS = [
  'type',
  'id',
  'actor',
  'fromSlug',
  'fromPersona',
  'toSlug',
  'toPersona',
  'ticketId',
  'grantId',
  'expiresAt',
  'briefId',
  'status',
];

export function publicView(envelope) {
  const view = {};
  for (const field of PUBLIC_FIELDS) {
    if (field in envelope) view[field] = envelope[field];
  }
  return Object.freeze(view);
}

export function checkGrant(grant, { now, caller, killSwitch } = {}) {
  if (!isPlainObject(grant)) return refusal(REFUSAL_CODES.GRANT_UNBOUND, 'grant missing');
  if (grant.revoked === true) return refusal(REFUSAL_CODES.GRANT_REVOKED, 'grant revoked');
  const instant = now === undefined ? Date.now() : Date.parse(now);
  if (Number.isNaN(instant))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'now must be an ISO timestamp');
  const expiry = Date.parse(grant.expiresAt);
  if (Number.isNaN(expiry))
    return refusal(REFUSAL_CODES.INVALID_SCHEMA, 'grant.expiresAt must be an ISO timestamp');
  if (expiry <= instant) return refusal(REFUSAL_CODES.GRANT_EXPIRED, 'grant expired');
  if (!isPlainObject(caller)) return refusal(REFUSAL_CODES.GRANT_UNBOUND, 'caller missing');
  const binding = { actor: grant.actor, slug: grant.slug, persona: grant.persona };
  const actual = { actor: caller.actor, slug: caller.slug, persona: caller.persona };
  if (
    binding.actor !== actual.actor ||
    binding.slug !== actual.slug ||
    binding.persona !== actual.persona
  ) {
    return refusal(REFUSAL_CODES.GRANT_UNBOUND, 'grant not bound to caller actor/slug/persona');
  }
  if (killSwitch === true)
    return refusal(REFUSAL_CODES.KILL_SWITCH, 'per-spoke kill switch engaged');
  return { ok: true };
}
