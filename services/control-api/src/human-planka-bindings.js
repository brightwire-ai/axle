// Per-hub-admin Planka bindings (docs/runbooks/axle-mcp-hub-planka.md).
// A binding ties one Keycloak subject and verified email to that person's
// Planka API-key secret. It never names int--planka--<slug>--API_KEY.
// Unbound and mismatched identities fail closed: no write is attempted.

import { humanPlankaSecretName } from './hub-planka-contract.js';

const SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function fail(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  throw err;
}

export function normalizeHumanPlankaBinding(row, index = 0, slug = 'hub') {
  if (!row || typeof row !== 'object' || Array.isArray(row))
    fail(`binding ${index} must be an object`);
  const subject = String(row.subject || '').trim();
  const email = String(row.email || '')
    .trim()
    .toLowerCase();
  if (!SUBJECT_RE.test(subject)) fail(`binding ${index} subject is not a Keycloak subject`);
  let secretId;
  try {
    secretId = humanPlankaSecretName(email, slug);
  } catch (err) {
    fail(`binding ${index} ${err.message}`);
  }
  if (secretId.endsWith('--API_KEY')) fail(`binding ${index} must not use the hub tenant API key`);
  const plankaUserId =
    row.plankaUserId == null || row.plankaUserId === '' ? '' : String(row.plankaUserId);
  if (plankaUserId && !USER_ID_RE.test(plankaUserId))
    fail(`binding ${index} plankaUserId is not a Planka user id`);
  return { subject, email, plankaUserId, secretId };
}

/** HUB_PLANKA_HUMAN_BINDINGS: a JSON array of { subject, email, plankaUserId? }. Empty is none. */
export function parseHumanPlankaBindings(raw, slug = 'hub') {
  if (raw == null || String(raw).trim() === '') return [];
  let doc;
  try {
    doc = JSON.parse(String(raw));
  } catch {
    fail('must be JSON');
  }
  if (!Array.isArray(doc)) fail('must be a JSON array');
  return doc.map((row, index) => normalizeHumanPlankaBinding(row, index, slug));
}

export function unboundHumanPlankaMessage(principal, slug = 'hub') {
  const email =
    typeof principal?.email === 'string' && principal.email ? principal.email : 'unknown';
  const subject =
    typeof principal?.subject === 'string' && principal.subject ? principal.subject : 'unknown';
  let secret = 'a per-person Planka API key';
  try {
    secret = humanPlankaSecretName(email, slug);
  } catch {
    /* email is not usable; the sentence still says nothing was modified */
  }
  return `hub admin ${email} is not bound to a Planka user (Keycloak subject ${subject}; expected secret ${secret}); nothing was modified`;
}

export function humanCredentialNotLoadedMessage(email) {
  return `hub admin ${email} is bound, but the per-person Planka credential is not loaded (HUB_PLANKA_HUMAN_WRITES); nothing was modified`;
}

export class HumanPlankaBindings {
  constructor(rows = [], { slug = 'hub' } = {}) {
    this.slug = slug || 'hub';
    this.bySubject = new Map();
    this.byEmail = new Map();
    for (const row of rows) {
      const binding = normalizeHumanPlankaBinding(row, this.bySubject.size, this.slug);
      if (binding.secretId !== humanPlankaSecretName(binding.email, this.slug))
        fail('binding secret does not match the hub admin email');
      if (this.bySubject.has(binding.subject)) fail(`duplicate subject ${binding.subject}`);
      if (this.byEmail.has(binding.email)) fail(`duplicate email ${binding.email}`);
      this.bySubject.set(binding.subject, binding);
      this.byEmail.set(binding.email, binding);
    }
  }

  /**
   * Match the OIDC subject and the verified email together. A hit on only one
   * of them is a mismatch, not a bind. Returns { ok, binding?, message }.
   */
  resolve(principal) {
    const subject = typeof principal?.subject === 'string' ? principal.subject.trim() : '';
    const email = typeof principal?.email === 'string' ? principal.email.trim().toLowerCase() : '';
    const bySubject = subject ? this.bySubject.get(subject) : undefined;
    const byEmail = email ? this.byEmail.get(email) : undefined;
    if (bySubject && byEmail && bySubject === byEmail) return { ok: true, binding: bySubject };
    if (bySubject && (!byEmail || bySubject !== byEmail)) {
      return {
        ok: false,
        message: `Keycloak subject ${subject} is bound to a different email; nothing was modified`,
      };
    }
    if (byEmail && (!bySubject || bySubject !== byEmail)) {
      return {
        ok: false,
        message: `hub admin ${email} is bound to a different Keycloak subject; nothing was modified`,
      };
    }
    return { ok: false, message: unboundHumanPlankaMessage(principal, this.slug) };
  }
}
