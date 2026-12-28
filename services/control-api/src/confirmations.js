// OP11a decision records. A confirmation is one use, bound to the person and
// the exact payload hash. It is not a bearer token and not a model boolean.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const FIVE_MINUTES = 5 * 60 * 1000;

export const RELEASE_ADOPT_ACTION = 'release.adopt';
export const RELEASE_MERGE_ACTION = 'release.merge';
export const RELEASE_AUTO_UPDATE_ACTION = 'release.auto-update.set';

/** Stable hash of the request a confirmation is bound to. */
export function requestPayloadHash(request) {
  const canonical = JSON.stringify({
    id: request.id,
    kind: request.kind ?? null,
    slug: request.slug ?? null,
    status: request.status ?? null,
    payload: request.payload ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function releaseAdoptPayloadHash({ repo, workflow, ref, version, digest, downgrade }) {
  const canonical = JSON.stringify({
    repo: String(repo || ''),
    workflow: String(workflow || ''),
    ref: String(ref || ''),
    version: String(version || ''),
    digest: digest ? String(digest).toLowerCase() : null,
    downgrade: downgrade === true,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function releaseAdoptResource(repo, version) {
  return `release-adopt:${repo}:${version}`;
}

export function releaseMergePayloadHash({ repo, number, sha }) {
  const canonical = JSON.stringify({
    repo: String(repo || ''),
    number: Number(number),
    sha: String(sha || '').toLowerCase(),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function releaseMergeResource(repo, number) {
  return `release-merge:${repo}#${Number(number)}`;
}

export function releaseAutoUpdatePayloadHash({ mode, autoMerge }) {
  const canonical = JSON.stringify({
    mode: String(mode || ''),
    autoMerge: autoMerge === true,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function releaseAutoUpdateResource(hubSlug = 'hub') {
  return `release-auto-update:${String(hubSlug || 'hub')}`;
}

export class ConfirmationStore {
  constructor({ now = Date.now, ttlMs = FIVE_MINUTES } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.rows = new Map();
  }

  /**
   * `nonce` (optional) makes a proof-bound confirmation for a non-human subject (WR05: `publisher:<slug>`): it is
   * never accepted in the browser, only consumed by consumeWithNonce with the same nonce (from a signed ID token).
   */
  create({ subject, action, payloadHash, resource, nonce = null }) {
    if (!subject || !action || !payloadHash || !resource)
      throw new Error('confirmation needs subject, action, payloadHash and resource');
    if (nonce !== null && (typeof nonce !== 'string' || nonce.length < 16))
      throw new Error('confirmation nonce must be a string of at least 16 characters');
    const id = `cnf_${randomBytes(16).toString('hex')}`;
    const row = {
      id,
      subject,
      action,
      payloadHash,
      resource,
      nonce,
      expiresAt: this.now() + this.ttlMs,
      used: false,
      confirmed: false,
    };
    this.rows.set(id, row);
    return {
      id,
      expiresAt: row.expiresAt,
      confirmationUrl: `/confirm?id=${id}`,
      ...(nonce ? { nonce } : {}),
    };
  }

  get(id) {
    const row = this.rows.get(id);
    if (!row) return null;
    return {
      id: row.id,
      action: row.action,
      resource: row.resource,
      expiresAt: row.expiresAt,
      confirmed: row.confirmed,
      used: row.used,
    };
  }

  accept({ id, subject }) {
    const row = this.rows.get(id);
    if (!row) throw Object.assign(new Error('unknown confirmation'), { status: 403 });
    if (row.subject !== subject)
      throw Object.assign(new Error('confirmation does not match this person'), { status: 403 });
    if (row.nonce)
      throw Object.assign(
        new Error('this confirmation is proven by an ID token nonce, not accepted in the browser'),
        { status: 403 },
      );
    if (row.used) throw Object.assign(new Error('confirmation already used'), { status: 403 });
    if (this.now() > row.expiresAt)
      throw Object.assign(new Error('confirmation expired'), { status: 403 });
    row.confirmed = true;
    return { id, confirmed: true };
  }

  consume({ id, subject, action, payloadHash, resource }) {
    const row = this.rows.get(id);
    if (!row) throw Object.assign(new Error('unknown confirmation'), { status: 403 });
    if (row.used) throw Object.assign(new Error('confirmation already used'), { status: 403 });
    if (this.now() > row.expiresAt)
      throw Object.assign(new Error('confirmation expired'), { status: 403 });
    if (
      row.subject !== subject ||
      row.action !== action ||
      row.payloadHash !== payloadHash ||
      row.resource !== resource
    ) {
      throw Object.assign(new Error('confirmation does not match this action'), { status: 403 });
    }
    if (!row.confirmed)
      throw Object.assign(new Error('confirmation has not been accepted in the browser'), {
        status: 403,
      });
    row.used = true;
    return { id, subject, action, resource };
  }

  /**
   * One use of a nonce-bound confirmation: subject, action and resource must match and `nonce` must equal the one
   * issued. Marks it used and returns the bound payloadHash for the caller to compare with the current state (so a
   * later state re-check that fails still burns the confirmation).
   */
  consumeWithNonce({ id, subject, action, resource, nonce }) {
    const row = this.rows.get(id);
    if (!row) throw Object.assign(new Error('unknown confirmation'), { status: 403 });
    if (!row.nonce)
      throw Object.assign(new Error('confirmation carries no nonce'), { status: 403 });
    if (row.used) throw Object.assign(new Error('confirmation already used'), { status: 403 });
    if (this.now() > row.expiresAt)
      throw Object.assign(new Error('confirmation expired'), { status: 403 });
    if (row.subject !== subject || row.action !== action || row.resource !== resource)
      throw Object.assign(new Error('confirmation does not match this action'), { status: 403 });
    const a = Buffer.from(String(nonce ?? ''));
    const b = Buffer.from(row.nonce);
    if (a.length !== b.length || !timingSafeEqual(a, b))
      throw Object.assign(new Error('ID token nonce does not match the confirmation'), {
        status: 403,
      });
    row.used = true;
    return { id, subject, action, resource, payloadHash: row.payloadHash };
  }
}
