// 1-click Axle-to-Axle Observer Consent (PRD remote-mcp-integrations, U7).
// Flow:
//   1. Target Hub Admin clicks "Approve & Connect" on /admin/observer-consent.
//      POST /api/observer-tokens/consent-approve validates scopes (refusing `testbed:verify`
//      with 403 on production hubs!), stores sha256(code) with 60s single-use TTL, and returns
//      a redirect URL carrying ONLY the opaque one-time `code` + `state` (NEVER `axo_...`).
//   2. Consumer Control API exchanges `code` server-to-server via
//      POST /api/observer-tokens/consent-exchange, which atomically consumes `code_hash`, mints
//      the scoped `axo_...` token right then, and returns it over HTTPS (Cache-Control: no-store).
//   3. Consumer stores `axo_...` in Secret Manager and pins `allowedPersonas: ['testbed-verifier']`
//      whenever the exchanged token carries `testbed:verify` (so `main` stays read-only).

import { createHash, randomBytes } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { validateObserverTokenInput } from './tokens.js';

const CONSENT_CODE_TTL_MS = 60 * 1000;
const STATE_RE = /^[A-Za-z0-9._-]{8,128}$/;

export function hashConsentCode(code) {
  return createHash('sha256').update(String(code)).digest('hex');
}

/**
 * Determine allowed personas on the consumer connector from the granted observer scopes.
 * Connectors carrying `testbed:verify` MUST be restricted to `testbed-verifier` so `main`
 * cannot invoke verification mutations.
 */
const TESTBED_MUTATION_SCOPES = new Set([
  'testbed:verify',
  'repos:workflow-dispatch',
  'repos:write',
]);

export function personasForObserverScopes(scopes = []) {
  return Array.isArray(scopes) && scopes.some((s) => TESTBED_MUTATION_SCOPES.has(s))
    ? ['testbed-verifier']
    : ['main'];
}

function parseHttpsCallback(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new HttpError(400, 'consumerCallback must be a valid HTTPS URL');
  }
  if (u.protocol !== 'https:') {
    throw new HttpError(400, 'consumerCallback must use https://');
  }
  if (u.username || u.password) {
    throw new HttpError(400, 'consumerCallback must not contain credentials');
  }
  return u;
}

export class ObserverConsent {
  constructor({ pool, tokens, audit, config = {}, now = Date.now }) {
    this.pool = pool;
    this.tokens = tokens;
    this.audit = audit;
    this.config = {
      enabled: Boolean(config.enabled),
      handoffEnabled: Boolean(config.handoffEnabled),
      deploymentTier: config.deploymentTier === 'testbed' ? 'testbed' : 'production',
      testbedVerifyEnabled: Boolean(config.testbedVerifyEnabled),
      allowWorkflowDispatch: Boolean(config.allowWorkflowDispatch),
      allowRepoWrites: Boolean(config.allowRepoWrites),
    };
    this.now = now;
  }

  assertEnabled() {
    if (!this.config.enabled) {
      throw new HttpError(404, 'observer tokens are disabled on this hub');
    }
  }

  /**
   * Called by Target Hub Pulse when a signed-in Hub Admin clicks "Approve & Connect".
   * Returns a 60-second single-use `code` and `redirectUrl` (never an `axo_...` token).
   */
  async approve(body, principal) {
    this.assertEnabled();
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'consent approval body must be a JSON object');
    }
    const callback = parseHttpsCallback(body.consumerCallback);
    const state = typeof body.state === 'string' ? body.state.trim() : '';
    if (!STATE_RE.test(state)) {
      throw new HttpError(400, 'state must be 8 to 128 URL-safe characters');
    }
    const input = validateObserverTokenInput(
      {
        label: body.label,
        expiresInDays: body.expiresInDays,
        scopes: body.scopes,
      },
      {
        handoffEnabled: this.config.handoffEnabled,
        testbedVerifyEnabled: this.config.testbedVerifyEnabled,
        allowWorkflowDispatch: this.config.allowWorkflowDispatch,
        allowRepoWrites: this.config.allowRepoWrites,
      },
    );

    const code = `axc_${randomBytes(32).toString('hex')}`;
    const codeHash = hashConsentCode(code);
    const expiresAt = new Date(this.now() + CONSENT_CODE_TTL_MS).toISOString();
    const approvedBy = actorOf(principal);

    await this.pool.query(
      `INSERT INTO observer_consent_codes
         (code_hash, label, scopes, expires_in_days, consumer_origin, approved_by, expires_at)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7)`,
      [
        codeHash,
        input.label,
        JSON.stringify(input.scopes),
        input.expiresInDays,
        callback.origin,
        approvedBy,
        expiresAt,
      ],
    );

    await this.audit.append({
      slug: null,
      event: 'observer_consent.approved',
      actor: approvedBy,
      subject: input.label,
      data: {
        consumerOrigin: callback.origin,
        scopes: input.scopes,
        deploymentTier: this.config.deploymentTier,
      },
    });

    const redirect = new URL(callback.toString());
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', state);
    return {
      code,
      expiresAt,
      redirectUrl: redirect.toString(),
      deploymentTier: this.config.deploymentTier,
      scopes: input.scopes,
    };
  }

  /**
   * Server-to-server exchange of a single-use 60s consent code for a freshly minted `axo_...` token.
   * Atomically consumes `code_hash` so replays always fail with 400.
   */
  async exchange(body) {
    this.assertEnabled();
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    if (!/^axc_[a-f0-9]{64}$/.test(code)) {
      throw new HttpError(400, 'invalid consent code');
    }
    const codeHash = hashConsentCode(code);
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.pool.query(
      `UPDATE observer_consent_codes
          SET consumed_at = $2
        WHERE code_hash = $1
          AND consumed_at IS NULL
          AND expires_at > $2
      RETURNING *`,
      [codeHash, nowIso],
    );
    const row = rows[0];
    if (!row) {
      throw new HttpError(400, 'consent code is expired, unknown, or already used');
    }
    const scopes = Array.isArray(row.scopes) ? row.scopes : [];
    const minted = await this.tokens.mintObserver(
      {
        label: row.label,
        expiresInDays: row.expires_in_days,
        scopes,
      },
      {
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
        actor: row.approved_by,
      },
      {
        handoffEnabled: this.config.handoffEnabled,
        testbedVerifyEnabled: this.config.testbedVerifyEnabled,
        allowWorkflowDispatch: this.config.allowWorkflowDispatch,
        allowRepoWrites: this.config.allowRepoWrites,
      },
    );
    await this.audit.append({
      slug: null,
      event: 'observer_consent.exchanged',
      actor: row.approved_by,
      subject: minted.id,
      data: {
        tokenId: minted.id,
        label: row.label,
        consumerOrigin: row.consumer_origin,
        scopes: minted.scopes,
        deploymentTier: this.config.deploymentTier,
      },
    });
    return {
      token: minted.token,
      tokenId: minted.id,
      label: row.label,
      scopes: minted.scopes,
      expiresAt: minted.expiresAt,
      deploymentTier: this.config.deploymentTier,
      allowedPersonas: personasForObserverScopes(minted.scopes),
    };
  }
}
