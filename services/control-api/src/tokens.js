// `tokens`: Control API tokens (PRD 12.2). Random, hashed at rest, returned in
// plaintext exactly once and only when the caller asks for it (`return: true`);
// the default path writes the plaintext as a new version of a Secret Manager
// secret so an ExternalSecret can sync it and no human ever sees it.
//
//   kind tenant     axt_<slug>_...     scoped to one slug (sidecars);
//                   Secret Manager tenant--<slug>--CONTROL_API_TOKEN
//   kind hub-agent  axh_<persona>_...  one per hub persona with a role -> scopes
//                   (scopes.js); row slug = the hub tenant; Secret Manager
//                   platform--hub-agents--CONTROL_API_TOKEN_<PERSONA>

import { randomUUID } from 'node:crypto';
import {
  actorOf,
  mintHubAgentToken,
  mintModuleToken,
  mintObserverToken,
  mintPartnerTelemetryToken,
  mintTenantToken,
  PERSONA_RE,
} from './auth.js';
import { HttpError } from './http.js';
import {
  HUB_GRANTED_SCOPES,
  MODULE_RENDER_SCOPES,
  OBSERVER_ROLE,
  PARTNER_TELEMETRY_ROLE,
  ROLE_NAMES,
  resolveObserverScopes,
  resolvePartnerTelemetryScopes,
  resolveScopes,
} from './scopes.js';
import { OBSERVER_TESTBED_WRITE_SCOPES_ALL } from './testbed-verification.js';

export const TOKEN_KINDS = Object.freeze([
  'tenant',
  'hub-agent',
  'module',
  'observer',
  'partner-telemetry',
]);
export const OBSERVER_MIN_TTL_DAYS = 1;
export const OBSERVER_MAX_TTL_DAYS = 90;
export const OBSERVER_DEFAULT_TTL_DAYS = 30;
export const SECRET_NAME_RE = /^(platform|tenant)--[a-z0-9-]+--[A-Z0-9_]+$/;

const TOKEN_COLUMNS = `id, slug, kind, role, persona, scopes, label, created_by AS "createdBy", created_at AS "createdAt",
              expires_at AS "expiresAt", revoked_at AS "revokedAt", last_used_at AS "lastUsedAt"`;

const OBSERVER_INPUT_KEYS = new Set(['label', 'expiresInDays', 'scopes']);

function validateScopedTokenMetadata(body, tokenLabel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, `${tokenLabel} body must be a JSON object`);
  }
  for (const key of Object.keys(body)) {
    if (!OBSERVER_INPUT_KEYS.has(key)) {
      throw new HttpError(400, `unexpected field ${key}`);
    }
  }
  const rawLabel = typeof body.label === 'string' ? body.label : '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars from user labels
  const label = rawLabel.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!label || label.length > 80) {
    throw new HttpError(400, 'label is required and must be 1 to 80 characters');
  }
  let expiresInDays = OBSERVER_DEFAULT_TTL_DAYS;
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    if (
      typeof body.expiresInDays !== 'number' ||
      !Number.isInteger(body.expiresInDays) ||
      body.expiresInDays < OBSERVER_MIN_TTL_DAYS ||
      body.expiresInDays > OBSERVER_MAX_TTL_DAYS
    ) {
      throw new HttpError(
        400,
        `expiresInDays must be an integer from ${OBSERVER_MIN_TTL_DAYS} to ${OBSERVER_MAX_TTL_DAYS}`,
      );
    }
    expiresInDays = body.expiresInDays;
  }
  return { label, expiresInDays };
}

/** Validate a read-only observer MCP token mint request. */
export function validateObserverTokenInput(
  body,
  {
    handoffEnabled = false,
    testbedVerifyEnabled = false,
    allowWorkflowDispatch = false,
    allowRepoWrites = false,
  } = {},
) {
  const { label, expiresInDays } = validateScopedTokenMetadata(body, 'observer token');
  let scopes;
  try {
    scopes = resolveObserverScopes(body.scopes, {
      handoffEnabled,
      testbedVerifyEnabled,
      allowWorkflowDispatch,
      allowRepoWrites,
    });
  } catch (err) {
    const status = /testbed:verify|repos:workflow-dispatch|repos:write/.test(err.message)
      ? 403
      : 400;
    throw new HttpError(status, err.message);
  }
  return { label, expiresInDays, scopes };
}

/** Validate a telemetry-only partner MCP token mint request. */
export function validatePartnerTelemetryTokenInput(body) {
  const { label, expiresInDays } = validateScopedTokenMetadata(body, 'partner telemetry token');
  let scopes;
  try {
    scopes = resolvePartnerTelemetryScopes(body.scopes);
  } catch (err) {
    const status = /is not permitted on a partner telemetry token/.test(err.message) ? 403 : 400;
    throw new HttpError(status, err.message);
  }
  return { label, expiresInDays, scopes };
}

/** Validate a hub-agent mint request (never touches the token value). */
export function validateHubAgentTokenInput(body) {
  if (body.kind !== 'hub-agent') throw new HttpError(400, 'kind must be hub-agent');
  const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
  if (!PERSONA_RE.test(persona))
    throw new HttpError(400, 'persona must match ^[a-z][a-z0-9-]{0,40}$');
  const role = typeof body.role === 'string' ? body.role.trim() : '';
  if (!ROLE_NAMES.includes(role))
    throw new HttpError(400, `role must be one of ${ROLE_NAMES.join(', ')}`);
  let scopes;
  try {
    scopes = resolveScopes(role, body.scopes);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  if (!scopes.length) throw new HttpError(400, 'token would carry no scopes');
  const grantMint = body.grantMint === true;
  if (grantMint) {
    if (role !== 'admin') throw new HttpError(400, 'grantMint requires role admin');
    scopes.push(...HUB_GRANTED_SCOPES);
  }
  const label = String(body.label || persona).slice(0, 80);
  const wantPlaintext = body.return === true;
  const storeInSecretManager = body.storeInSecretManager !== false;
  if (!wantPlaintext && !storeInSecretManager)
    throw new HttpError(400, 'token must be returned or stored in Secret Manager');
  let secretName = null;
  if (body.secretName !== undefined && body.secretName !== null && body.secretName !== '') {
    secretName = String(body.secretName);
    if (!SECRET_NAME_RE.test(secretName) || secretName.length > 255) {
      throw new HttpError(400, 'secretName must match ^(platform|tenant)--[a-z0-9-]+--[A-Z0-9_]+$');
    }
  }
  return {
    persona,
    role,
    scopes,
    label,
    wantPlaintext,
    storeInSecretManager,
    secretName,
    grantMint,
  };
}

/**
 * True when a token row's scopes are all held by `principal` and it carries no hub-granted scope:
 * the rows a delegating hub-agent may replace or revoke.
 */
function withinReach(principal, scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  return list.every((s) => principal.scopes.includes(s) && !HUB_GRANTED_SCOPES.includes(s));
}

/**
 * Guard for a hub-agent minting through tokens:mint (the hub token skips it). A delegated token is
 * never broader than the caller's, never carries tokens:mint, is never for the caller's own persona,
 * goes to the persona's default Secret Manager secret only (no plaintext, no custom secretName), and
 * never replaces a persona whose live token outranks the caller.
 */
export function assertCanDelegate(principal, input, existing = []) {
  if (input.grantMint) throw new HttpError(403, 'only the hub token grants tokens:mint');
  if (input.persona === principal.persona)
    throw new HttpError(403, 'a hub-agent cannot mint for its own persona');
  if (input.wantPlaintext)
    throw new HttpError(
      403,
      'delegated tokens are stored in Secret Manager only (return: true is hub-only)',
    );
  if (!input.storeInSecretManager)
    throw new HttpError(403, 'delegated tokens must be stored in Secret Manager');
  if (input.secretName)
    throw new HttpError(403, 'secretName is hub-only; delegated tokens use the persona default');
  const missing = input.scopes.filter((s) => !principal.scopes.includes(s));
  if (missing.length)
    throw new HttpError(403, `cannot delegate scopes you do not hold: ${missing.join(', ')}`);
  if (existing.some((row) => !withinReach(principal, row.scopes))) {
    throw new HttpError(
      403,
      `persona ${input.persona} holds a token with scopes you do not hold; hub token required`,
    );
  }
}

export class Tokens {
  constructor({
    pool,
    audit,
    gcp,
    secretTemplate,
    tenants = null,
    hubSlug = 'hub',
    hubAgentSecretTemplate = 'platform--hub-agents--CONTROL_API_TOKEN_{PERSONA}',
  }) {
    this.pool = pool;
    this.audit = audit;
    this.gcp = gcp;
    this.secretTemplate = secretTemplate;
    this.tenants = tenants;
    this.hubSlug = hubSlug;
    this.hubAgentSecretTemplate = hubAgentSecretTemplate;
  }

  secretNameFor(slug) {
    return this.secretTemplate.replaceAll('{slug}', slug);
  }

  hubAgentSecretNameFor(persona) {
    return this.hubAgentSecretTemplate.replaceAll(
      '{PERSONA}',
      persona.toUpperCase().replaceAll('-', '_'),
    );
  }

  /** Resolve a token hash to its row (kind, role, persona, scopes, label) or null. */
  async lookup(hash) {
    const { rows } = await this.pool.query(
      `SELECT id, slug, kind, role, persona, scopes, label FROM tokens WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [hash],
    );
    if (!rows[0]) return null;
    // Fire-and-forget usage stamp; failures are irrelevant to auth.
    this.pool
      .query(`UPDATE tokens SET last_used_at = now() WHERE id = $1`, [rows[0].id])
      .catch(() => {});
    return rows[0];
  }

  async storeSecret(name, token, labels) {
    if (!(await this.gcp.secretExists(name))) await this.gcp.createSecret(name, labels);
    const version = await this.gcp.addSecretVersion(name, token);
    return { name, version };
  }

  /** Tenant token (kind tenant) for `slug`. */
  async mint(slug, body, principal) {
    const label = String(body.label || 'sidecar').slice(0, 80);
    const wantPlaintext = body.return === true;
    const storeInSecretManager = body.storeInSecretManager !== false;
    if (!wantPlaintext && !storeInSecretManager) {
      throw new HttpError(400, 'token must be returned or stored in Secret Manager');
    }
    if (storeInSecretManager && !this.gcp)
      throw new HttpError(503, 'secret manager not configured');

    const { token, hash } = mintTenantToken(slug);
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO tokens (id, slug, token_hash, label, created_by, kind) VALUES ($1,$2,$3,$4,$5,'tenant')`,
      [id, slug, hash, label, principal.kind],
    );
    let secret = null;
    if (storeInSecretManager) {
      secret = await this.storeSecret(this.secretNameFor(slug), token, {
        'axle-component': 'control-api',
        'axle-tenant': slug,
        'axle-managed-by': 'control-api',
      });
    }
    await this.audit.append({
      slug,
      event: 'token.minted',
      actor: principal.kind,
      subject: id,
      data: { kind: 'tenant', label, storedIn: secret?.name || null, returned: wantPlaintext },
    });
    const out = { id, slug, kind: 'tenant', label, secret };
    if (wantPlaintext) out.token = token;
    return out;
  }

  /** Hub-only provisioning: plaintext is delivered to GSM, never returned to the caller. */
  async mintModule(slug, body, principal) {
    if (principal.kind !== 'hub') throw new HttpError(403, 'hub token required');
    if (Object.keys(body).some((k) => !['label'].includes(k)))
      throw new HttpError(
        400,
        'module token accepts label only; credentials are stored in Secret Manager',
      );
    if (!this.gcp) throw new HttpError(503, 'secret manager not configured');
    const label = String(body.label || 'akaunting-render').slice(0, 80);
    const { token, hash } = mintModuleToken(slug);
    const id = randomUUID();
    const scopes = [...MODULE_RENDER_SCOPES];
    await this.pool.query(
      `INSERT INTO tokens (id, slug, token_hash, label, created_by, kind, scopes) VALUES ($1,$2,$3,$4,$5,'module',$6)`,
      [id, slug, hash, label, actorOf(principal), JSON.stringify(scopes)],
    );
    let secret;
    try {
      secret = await this.storeSecret(`tenant--${slug}--RENDER_MODULE_TOKEN`, token, {
        'axle-component': 'control-api',
        'axle-tenant': slug,
        'axle-managed-by': 'control-api',
      });
    } catch {
      await this.pool.query(
        `UPDATE tokens SET revoked_at = now() WHERE slug = $1 AND id = $2 AND revoked_at IS NULL`,
        [slug, id],
      );
      throw new HttpError(503, 'module credential delivery failed; token revoked');
    }
    await this.audit.append({
      slug,
      event: 'token.minted',
      actor: actorOf(principal),
      subject: id,
      data: { kind: 'module', scopes, label, storedIn: secret.name, returned: false },
    });
    return { id, slug, kind: 'module', scopes, label, secret };
  }

  /** Hub-agent token (kind hub-agent): persona + role -> scopes; row slug = hub tenant. */
  async mintHubAgent(body, principal) {
    const input = validateHubAgentTokenInput(body);
    if (principal.kind === 'hub-agent') {
      const { rows } = await this.pool.query(
        `SELECT id, scopes FROM tokens WHERE kind = 'hub-agent' AND persona = $1 AND revoked_at IS NULL`,
        [input.persona],
      );
      assertCanDelegate(principal, input, rows);
    } else if (principal.kind !== 'hub') {
      throw new HttpError(403, 'hub token or scope tokens:mint required');
    }
    if (input.storeInSecretManager && !this.gcp)
      throw new HttpError(503, 'secret manager not configured');
    const hubTenant = this.tenants ? await this.tenants.get(this.hubSlug) : null;
    if (!hubTenant) {
      throw new HttpError(
        409,
        `hub tenant "${this.hubSlug}" is not registered; add it to the roster (namespace: hub) or POST /api/tenants before minting hub-agent tokens`,
      );
    }
    const { token, hash } = mintHubAgentToken(input.persona);
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO tokens (id, slug, token_hash, label, created_by, kind, role, persona, scopes) VALUES ($1,$2,$3,$4,$5,'hub-agent',$6,$7,$8)`,
      [
        id,
        this.hubSlug,
        hash,
        input.label,
        actorOf(principal),
        input.role,
        input.persona,
        JSON.stringify(input.scopes),
      ],
    );
    let secret = null;
    if (input.storeInSecretManager) {
      const name = input.secretName || this.hubAgentSecretNameFor(input.persona);
      secret = await this.storeSecret(name, token, {
        'axle-component': 'control-api',
        'axle-persona': input.persona,
        'axle-managed-by': 'control-api',
      });
    }
    await this.audit.append({
      slug: this.hubSlug,
      event: 'token.minted',
      actor: actorOf(principal),
      subject: id,
      data: {
        kind: 'hub-agent',
        persona: input.persona,
        role: input.role,
        scopes: input.scopes,
        label: input.label,
        storedIn: secret?.name || null,
        returned: input.wantPlaintext,
      },
    });
    const out = {
      id,
      slug: this.hubSlug,
      kind: 'hub-agent',
      persona: input.persona,
      role: input.role,
      scopes: input.scopes,
      label: input.label,
      secret,
    };
    if (input.wantPlaintext) out.token = token;
    return out;
  }

  async list(slug) {
    const { rows } = await this.pool.query(
      `SELECT ${TOKEN_COLUMNS} FROM tokens WHERE slug = $1 ORDER BY created_at DESC`,
      [slug],
    );
    return rows;
  }

  /** Metadata of every token of a kind (hub-agent listing). */
  async listByKind(kind) {
    if (!TOKEN_KINDS.includes(kind))
      throw new HttpError(400, `kind must be one of ${TOKEN_KINDS.join(', ')}`);
    const { rows } = await this.pool.query(
      `SELECT ${TOKEN_COLUMNS} FROM tokens WHERE kind = $1 ORDER BY created_at DESC`,
      [kind],
    );
    return rows;
  }

  async revoke(slug, id, principal) {
    const { rowCount } = await this.pool.query(
      `UPDATE tokens SET revoked_at = now() WHERE slug = $1 AND id = $2 AND revoked_at IS NULL`,
      [slug, id],
    );
    if (!rowCount) throw new HttpError(404, 'unknown or already revoked token');
    await this.audit.append({
      slug,
      event: 'token.revoked',
      actor: principal.kind,
      subject: id,
      data: {},
    });
  }

  /**
   * Revoke by id regardless of slug (DELETE /api/tokens/:id). The hub revokes anything; a hub-agent
   * holding tokens:mint only hub-agent tokens within its reach (withinReach), never its own.
   */
  async revokeById(id, principal) {
    if (principal.kind === 'hub-agent') {
      const { rows: found } = await this.pool.query(
        `SELECT id, kind, persona, scopes FROM tokens WHERE id = $1 AND revoked_at IS NULL`,
        [id],
      );
      const row = found[0];
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (!row || row.kind !== 'hub-agent')
        throw new HttpError(404, 'unknown or already revoked token');
      if (row.id === principal.tokenId || row.persona === principal.persona)
        throw new HttpError(403, 'a hub-agent cannot revoke its own persona');
      if (!withinReach(principal, row.scopes))
        throw new HttpError(403, 'token holds scopes you do not hold; hub token required');
    } else if (principal.kind !== 'hub') {
      throw new HttpError(403, 'hub token or scope tokens:mint required');
    }
    const { rows } = await this.pool.query(
      `UPDATE tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING slug, kind, persona`,
      [id],
    );
    if (!rows[0]) throw new HttpError(404, 'unknown or already revoked token');
    await this.audit.append({
      slug: rows[0].slug,
      event: 'token.revoked',
      actor: actorOf(principal),
      subject: id,
      data: { kind: rows[0].kind, persona: rows[0].persona || undefined },
    });
    return rows[0];
  }

  async #mintHubScopedToken({ kind, role, input, mintFn, auditEvent, principal }) {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    const hubTenant = this.tenants ? await this.tenants.get(this.hubSlug) : null;
    if (!hubTenant) {
      throw new HttpError(
        409,
        `hub tenant "${this.hubSlug}" is not registered; register it before minting ${kind} tokens`,
      );
    }
    const { token, hash } = mintFn();
    const id = randomUUID();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000);
    const createdBy = actorOf(principal);
    await this.pool.query(
      `INSERT INTO tokens (id, slug, token_hash, label, created_by, kind, role, persona, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'',$8,$9)`,
      [
        id,
        this.hubSlug,
        hash,
        input.label,
        createdBy,
        kind,
        role,
        JSON.stringify(input.scopes),
        expiresAt.toISOString(),
      ],
    );
    await this.audit.append({
      slug: this.hubSlug,
      event: auditEvent,
      actor: createdBy,
      subject: id,
      data: {
        kind,
        role,
        label: input.label,
        scopes: input.scopes,
        expiresAt: expiresAt.toISOString(),
      },
    });
    return {
      id,
      slug: this.hubSlug,
      kind,
      role,
      label: input.label,
      scopes: input.scopes,
      createdBy,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      revokedAt: null,
      lastUsedAt: null,
      token,
    };
  }

  async #revokeHubScopedToken({ kind, id, auditEvent, notFoundMessage, principal }) {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    const { rows } = await this.pool.query(
      `UPDATE tokens SET revoked_at = now() WHERE id = $1 AND kind = $2 AND revoked_at IS NULL RETURNING slug, label, revoked_at AS "revokedAt"`,
      [id, kind],
    );
    if (!rows[0]) throw new HttpError(404, notFoundMessage);
    await this.audit.append({
      slug: rows[0].slug,
      event: auditEvent,
      actor: actorOf(principal),
      subject: id,
      data: { kind, label: rows[0].label || '' },
    });
    return { id, revoked: true, revokedAt: rows[0].revokedAt };
  }

  /**
   * Read-only observer MCP token (`kind = 'observer'`, prefix `axo_`).
   * Minted only by a hub-realm hub-admin human (or the hub token), returned in plaintext once,
   * hashed at rest with a bounded TTL (1–90 days), and immediately revocable.
   */
  async mintObserver(
    body,
    principal,
    {
      handoffEnabled = false,
      testbedVerifyEnabled = false,
      allowWorkflowDispatch = false,
      allowRepoWrites = false,
    } = {},
  ) {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    const input = validateObserverTokenInput(body, {
      handoffEnabled,
      testbedVerifyEnabled,
      allowWorkflowDispatch,
      allowRepoWrites,
    });
    return this.#mintHubScopedToken({
      kind: 'observer',
      role: OBSERVER_ROLE,
      input,
      mintFn: mintObserverToken,
      auditEvent: 'observer-token.minted',
      principal,
    });
  }

  /** Metadata of every read-only observer token (never hashes or plaintext). */
  async listObserver() {
    return this.listByKind('observer');
  }

  /** Revoke a read-only observer token by id (hub-realm hub-admin human or hub token only). */
  async revokeObserver(id, principal) {
    return this.#revokeHubScopedToken({
      kind: 'observer',
      id,
      auditEvent: 'observer-token.revoked',
      notFoundMessage: 'unknown or already revoked observer token',
      principal,
    });
  }

  /**
   * Revoke every active observer token holding any testbed write/verify scope
   * (`OBSERVER_TESTBED_WRITE_SCOPES_ALL`). Read-only observer tokens stay intact.
   */
  async revokeObserverTestbedWriteTokens(principal) {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    const { rows } = await this.pool.query(
      `SELECT id, scopes FROM tokens WHERE kind = 'observer' AND revoked_at IS NULL`,
    );
    const targetIds = [];
    for (const row of rows || []) {
      const scopes = Array.isArray(row.scopes)
        ? row.scopes
        : typeof row.scopes === 'string'
          ? (() => {
              try {
                const parsed = JSON.parse(row.scopes);
                return Array.isArray(parsed) ? parsed : [];
              } catch {
                return [];
              }
            })()
          : [];
      if (
        scopes.some(
          (scope) => typeof scope === 'string' && OBSERVER_TESTBED_WRITE_SCOPES_ALL.includes(scope),
        )
      ) {
        targetIds.push(row.id);
      }
    }
    const revokedIds = [];
    for (const id of targetIds) {
      const res = await this.pool.query(
        `UPDATE tokens SET revoked_at = now() WHERE id = $1 AND kind = 'observer' AND revoked_at IS NULL RETURNING id`,
        [id],
      );
      if (res.rowCount || (Array.isArray(res.rows) && res.rows.length > 0)) {
        revokedIds.push(id);
      }
    }
    const actor = actorOf(principal);
    await this.audit.append({
      slug: this.hubSlug,
      event: 'observer_token.testbed_writes_revoked',
      actor,
      subject: 'observer-testbed-writes',
      data: {
        actor,
        revokedCount: revokedIds.length,
        revokedIds,
      },
    });
    return { revokedCount: revokedIds.length, revokedIds };
  }

  /**
   * Telemetry-only partner MCP token (`kind = 'partner-telemetry'`, prefix `axp_`).
   * Strictly isolated from observer/testbed scopes, returned in plaintext once,
   * hashed at rest with a bounded TTL (1–90 days), and immediately revocable.
   */
  async mintPartnerTelemetry(body, principal) {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    const input = validatePartnerTelemetryTokenInput(body);
    return this.#mintHubScopedToken({
      kind: 'partner-telemetry',
      role: PARTNER_TELEMETRY_ROLE,
      input,
      mintFn: mintPartnerTelemetryToken,
      auditEvent: 'partner-telemetry-token.minted',
      principal,
    });
  }

  /** Metadata of every partner telemetry token (never hashes or plaintext). */
  async listPartnerTelemetry() {
    return this.listByKind('partner-telemetry');
  }

  /** Revoke a partner telemetry token by id (hub-realm hub-admin human or hub token only). */
  async revokePartnerTelemetry(id, principal) {
    return this.#revokeHubScopedToken({
      kind: 'partner-telemetry',
      id,
      auditEvent: 'partner-telemetry-token.revoked',
      notFoundMessage: 'unknown or already revoked partner telemetry token',
      principal,
    });
  }
}
