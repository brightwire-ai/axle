// Durable chat/board identity enrollment (`chat_identities`) and live hub-admin author
// resolution (AX0, PRD hub-admin-assistant-kit section 9.4).
//
// Enrollments map immutable provider user ids (Mattermost user id, Teams (tid, oid), Planka
// user id) to a hub-realm Keycloak subject. Never matches by username, display name, or email.
// Every authorization check reads Keycloak membership live (uncached) and fails closed on
// unenrolled, foreign tenant, disabled, duplicate, group-overage, or directory-down states.

import { extractVerifiedEntraIds, hasGroupOverage } from './hub-admins.js';
import { log } from './log.js';
import {
  HUB_ADMIN_GROUP,
  SPOKE_ADMIN_GROUP,
  SPOKE_USER_GROUP,
  tokenGroupNames,
} from './site-roles.js';

export const CHAT_IDENTITY_PROVIDERS = Object.freeze(['mattermost', 'teams', 'planka']);

const PROVIDER_USER_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,}$/;
const MAX_TURN_GROUPS = 64;

/**
 * Subject for a pending shared-board grant. Uses the identity Control API already
 * resolved on the authenticated principal. A raw request header is ignored.
 */
export function verifiedPendingGrantSubject(principal) {
  if (principal?.kind !== 'human') return '';
  const subject = String(principal.subject || '').trim();
  return SUBJECT_RE.test(subject) ? subject : '';
}

export function recordPendingSharedBoardGrant({
  enabled = false,
  store,
  principal,
  tenant,
  boardId,
  projectId,
  headerSubject = '',
} = {}) {
  if (enabled !== true || !store || typeof store.record !== 'function') return false;
  const subject = verifiedPendingGrantSubject(principal);
  if (!subject) return false;
  if (headerSubject && String(headerSubject).trim() !== subject) return false;
  return store.record({
    tenant: String(tenant || '').trim(),
    subject,
    boardId: String(boardId || '').trim(),
    projectId: String(projectId || '').trim(),
    role: 'editor',
  });
}

function normalizeProvider(provider) {
  const clean = String(provider || '')
    .trim()
    .toLowerCase();
  return CHAT_IDENTITY_PROVIDERS.includes(clean) ? clean : '';
}

function normalizeTenantId(provider, tenantId) {
  const clean = String(tenantId || '')
    .trim()
    .toLowerCase();
  if (provider === 'teams') return clean;
  return '';
}

function normalizeProviderUserId(provider, providerUserId) {
  const clean = String(providerUserId || '').trim();
  if (!PROVIDER_USER_RE.test(clean)) return '';
  return provider === 'teams' ? clean.toLowerCase() : clean;
}

const MATTERMOST_USER_RE = /^[a-z0-9]{26}$/;

/**
 * KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS: a JSON array of { subject, mattermostUserId }.
 * Fleet-declared (reviewed in git) hub-admin Mattermost bindings. Used only when the Mattermost
 * API hides `auth_service`/`auth_data` from the reader (non-system-admin bot tokens see them blank).
 * A binding never grants admin by itself: the subject is still checked live against Keycloak
 * hub-admins on every resolve. Empty is none. Invalid or duplicate entries throw (fail closed).
 */
export function parseMattermostBindings(raw) {
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return [];
  let doc = raw;
  if (typeof raw === 'string') {
    try {
      doc = JSON.parse(raw);
    } catch {
      throw new Error('KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS must be JSON');
    }
  }
  if (!Array.isArray(doc))
    throw new Error('KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS must be a JSON array');
  const byUser = new Set();
  const bySubject = new Set();
  return doc.map((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS[${i}] must be an object`);
    }
    const subject = String(row.subject || '').trim();
    const mattermostUserId = String(row.mattermostUserId || '').trim();
    if (!SUBJECT_RE.test(subject)) {
      throw new Error(
        `KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS[${i}].subject is not a Keycloak subject`,
      );
    }
    if (!MATTERMOST_USER_RE.test(mattermostUserId)) {
      throw new Error(
        `KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS[${i}].mattermostUserId is not a Mattermost user id`,
      );
    }
    if (byUser.has(mattermostUserId)) {
      throw new Error(
        `KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS duplicate mattermostUserId ${mattermostUserId}`,
      );
    }
    if (bySubject.has(subject)) {
      throw new Error(`KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS duplicate subject ${subject}`);
    }
    byUser.add(mattermostUserId);
    bySubject.add(subject);
    return { subject, mattermostUserId };
  });
}

/**
 * Subject of a Mattermost user from visible OpenID fields, or from a fleet binding when
 * those fields are blank. SSO fields win when either is present. Never reads username,
 * display name, or email.
 */
export function linkedMattermostSubject(user, { authService, boundSubject = '' } = {}) {
  const seenService = String(user?.auth_service || '')
    .trim()
    .toLowerCase();
  const ssoSubject = String(user?.auth_data || '').trim();
  const bound = String(boundSubject || '').trim();
  if (seenService || ssoSubject) {
    if (seenService !== authService || !SUBJECT_RE.test(ssoSubject)) {
      return { ok: false, reason: 'not_sso_linked' };
    }
    if (bound && bound !== ssoSubject) return { ok: false, reason: 'binding_mismatch' };
    return { ok: true, subject: ssoSubject, verifiedBy: 'mattermost_openid_sso' };
  }
  if (bound && SUBJECT_RE.test(bound)) {
    return { ok: true, subject: bound, verifiedBy: 'mattermost_fleet_binding' };
  }
  return { ok: false, reason: 'not_sso_linked' };
}

function mapRow(r) {
  if (!r) return null;
  return {
    provider: r.provider,
    providerUserId: r.provider_user_id ?? r.providerUserId,
    tenantId: r.tenant_id ?? r.tenantId ?? '',
    keycloakRealm: r.keycloak_realm ?? r.keycloakRealm,
    keycloakSubject: r.keycloak_subject ?? r.keycloakSubject,
    verifiedBy: r.verified_by ?? r.verifiedBy,
    verifiedAt:
      r.verified_at instanceof Date
        ? r.verified_at.toISOString()
        : String(r.verified_at ?? r.verifiedAt ?? ''),
  };
}

export class MemoryChatIdentitiesStore {
  constructor() {
    this.rows = new Map();
  }

  #key(provider, tenantId, providerUserId) {
    return `${provider}\0${tenantId}\0${providerUserId}`;
  }

  async findByProviderUser({ provider, tenantId = '', providerUserId }) {
    const row = this.rows.get(this.#key(provider, tenantId, providerUserId));
    return row ? { ...row } : null;
  }

  async findBySubject({ provider, tenantId = '', keycloakRealm, keycloakSubject }) {
    const out = [];
    for (const row of this.rows.values()) {
      if (
        row.provider === provider &&
        row.tenantId === tenantId &&
        row.keycloakRealm === keycloakRealm &&
        row.keycloakSubject === keycloakSubject
      ) {
        out.push({ ...row });
      }
    }
    return out;
  }

  async upsert(entry) {
    const existingByUser = await this.findByProviderUser(entry);
    if (
      existingByUser &&
      (existingByUser.keycloakSubject !== entry.keycloakSubject ||
        existingByUser.keycloakRealm !== entry.keycloakRealm)
    ) {
      return { ok: false, reason: 'duplicate_mapping' };
    }
    const existingBySubject = await this.findBySubject(entry);
    if (existingBySubject.some((r) => r.providerUserId !== entry.providerUserId)) {
      return { ok: false, reason: 'duplicate_mapping' };
    }
    const saved = { ...entry };
    this.rows.set(this.#key(saved.provider, saved.tenantId, saved.providerUserId), saved);
    return { ok: true, identity: { ...saved } };
  }

  async list({ provider = '', keycloakSubject = '' } = {}) {
    const out = [];
    for (const row of this.rows.values()) {
      if (provider && row.provider !== provider) continue;
      if (keycloakSubject && row.keycloakSubject !== keycloakSubject) continue;
      out.push({ ...row });
    }
    return out.sort((a, b) => a.verifiedAt.localeCompare(b.verifiedAt));
  }

  async remove({ provider, tenantId = '', providerUserId }) {
    return this.rows.delete(this.#key(provider, tenantId, providerUserId));
  }
}

export class PgChatIdentitiesStore {
  constructor(pool) {
    this.pool = pool;
  }

  async findByProviderUser({ provider, tenantId = '', providerUserId }) {
    const res = await this.pool.query(
      `SELECT provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at
         FROM chat_identities
        WHERE provider = $1 AND tenant_id = $2 AND provider_user_id = $3`,
      [provider, tenantId, providerUserId],
    );
    return mapRow(res.rows[0]);
  }

  async findBySubject({ provider, tenantId = '', keycloakRealm, keycloakSubject }) {
    const res = await this.pool.query(
      `SELECT provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at
         FROM chat_identities
        WHERE provider = $1 AND tenant_id = $2 AND keycloak_realm = $3 AND keycloak_subject = $4`,
      [provider, tenantId, keycloakRealm, keycloakSubject],
    );
    return res.rows.map(mapRow);
  }

  async upsert(entry) {
    const existingByUser = await this.findByProviderUser(entry);
    if (
      existingByUser &&
      (existingByUser.keycloakSubject !== entry.keycloakSubject ||
        existingByUser.keycloakRealm !== entry.keycloakRealm)
    ) {
      return { ok: false, reason: 'duplicate_mapping' };
    }
    const existingBySubject = await this.findBySubject(entry);
    if (existingBySubject.some((r) => r.providerUserId !== entry.providerUserId)) {
      return { ok: false, reason: 'duplicate_mapping' };
    }
    const res = await this.pool.query(
      `INSERT INTO chat_identities
         (provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (provider, tenant_id, provider_user_id)
       DO UPDATE SET verified_by = EXCLUDED.verified_by, verified_at = EXCLUDED.verified_at
        WHERE chat_identities.keycloak_realm = EXCLUDED.keycloak_realm
          AND chat_identities.keycloak_subject = EXCLUDED.keycloak_subject
       RETURNING provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at`,
      [
        entry.provider,
        entry.providerUserId,
        entry.tenantId,
        entry.keycloakRealm,
        entry.keycloakSubject,
        entry.verifiedBy,
        entry.verifiedAt,
      ],
    );
    if (!res.rows[0]) return { ok: false, reason: 'duplicate_mapping' };
    return { ok: true, identity: mapRow(res.rows[0]) };
  }

  async list({ provider = '', keycloakSubject = '' } = {}) {
    const clauses = [];
    const args = [];
    if (provider) {
      args.push(provider);
      clauses.push(`provider = $${args.length}`);
    }
    if (keycloakSubject) {
      args.push(keycloakSubject);
      clauses.push(`keycloak_subject = $${args.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT provider, provider_user_id, tenant_id, keycloak_realm, keycloak_subject, verified_by, verified_at
         FROM chat_identities
         ${where}
        ORDER BY verified_at ASC`,
      args,
    );
    return res.rows.map(mapRow);
  }

  async remove({ provider, tenantId = '', providerUserId }) {
    const res = await this.pool.query(
      `DELETE FROM chat_identities
        WHERE provider = $1 AND tenant_id = $2 AND provider_user_id = $3`,
      [provider, tenantId, providerUserId],
    );
    return (res.rowCount || 0) > 0;
  }
}

export class ChatIdentities {
  constructor({
    store,
    directory = null,
    realm = 'hub',
    allowedEntraTenantId = '',
    mattermostAuthService = 'openid',
    mattermostUser = null,
    mattermostBindings = [],
    audit = null,
    slug = 'hub',
    now = Date.now,
    pendingBoardMembershipEnabled = false,
    pendingBoardMembershipReconciler = null,
  } = {}) {
    if (!store) throw new Error('ChatIdentities requires a store');
    this.store = store;
    this.directory = directory;
    this.realm = String(realm || 'hub');
    this.allowedEntraTenantId = String(allowedEntraTenantId || '')
      .trim()
      .toLowerCase();
    this.mattermostAuthService = String(mattermostAuthService || 'openid')
      .trim()
      .toLowerCase();
    this.mattermostUser = typeof mattermostUser === 'function' ? mattermostUser : null;
    this.mattermostBindings = new Map(
      parseMattermostBindings(mattermostBindings).map((b) => [b.mattermostUserId, b.subject]),
    );
    this.audit = audit;
    this.slug = slug || 'hub';
    this.now = now;
    this.pendingBoardMembershipEnabled = pendingBoardMembershipEnabled === true;
    this.pendingBoardMembershipReconciler =
      typeof pendingBoardMembershipReconciler === 'function'
        ? pendingBoardMembershipReconciler
        : null;
  }

  async #audit(event, subject, data = {}) {
    if (!this.audit) return;
    try {
      await this.audit.append({
        slug: this.slug,
        event,
        actor: 'control-api',
        subject: String(subject || ''),
        data,
      });
    } catch (err) {
      log.warn('chat_identities audit failed', { event, error: err.message });
    }
  }

  /**
   * Enroll a Mattermost user strictly via their OpenID SSO link (`auth_service: openid`,
   * `auth_data: <keycloak_sub>`). Never matches by username, display name, or email.
   */
  async enrollFromMattermostSso({ providerUserId }) {
    const cleanId = normalizeProviderUserId('mattermost', providerUserId);
    if (!cleanId) return { ok: false, reason: 'invalid_provider_user' };
    if (!this.mattermostUser) return { ok: false, reason: 'mattermost_reader_unavailable' };
    if (!this.directory) return { ok: false, reason: 'directory_unavailable' };

    let user;
    try {
      user = await this.mattermostUser(cleanId);
    } catch {
      return { ok: false, reason: 'mattermost_reader_unavailable' };
    }
    if (!user || typeof user !== 'object' || String(user.id || '') !== cleanId) {
      return { ok: false, reason: 'not_found' };
    }
    if (user.is_bot === true) return { ok: false, reason: 'bot_user' };
    if (Number(user.delete_at || 0) > 0) return { ok: false, reason: 'disabled' };
    // SSO fields stay first. A fleet binding is only the fallback when both are blank.
    const linked = linkedMattermostSubject(user, {
      authService: this.mattermostAuthService,
      boundSubject: this.mattermostBindings.get(cleanId) || '',
    });
    if (!linked.ok) return linked;
    const { subject, verifiedBy } = linked;

    const authz = await this.directory.isHubAdminSubject(subject);
    if (!authz.ok) return { ok: false, reason: authz.reason };

    const saved = await this.store.upsert({
      provider: 'mattermost',
      providerUserId: cleanId,
      tenantId: '',
      keycloakRealm: this.realm,
      keycloakSubject: subject,
      verifiedBy,
      verifiedAt: new Date(this.now()).toISOString(),
    });
    if (!saved.ok) return saved;
    await this.#audit('chat_identity.enrolled', subject, {
      provider: 'mattermost',
      providerUserId: cleanId,
      verifiedBy,
    });
    return saved;
  }

  /**
   * Enroll a Teams (tid, oid) mapping from a verified hub-realm human sign-in through the
   * Entra broker (PRD hub-admin-assistant-kit 9.4). Reads oid/tid strictly from Keycloak
   * read-only user attributes (and rejects any mismatch with verified broker token claims).
   * Never reads oid/tid from request bodies, username, display name, or email.
   */
  async enrollFromTeamsSignIn(principal, { claims = null } = {}) {
    if (
      principal?.kind !== 'human' ||
      principal.binding !== 'hub' ||
      principal.role !== 'hub-admin' ||
      !SUBJECT_RE.test(String(principal.subject || ''))
    ) {
      return { ok: false, reason: 'not_hub_admin' };
    }
    if (principal.groupOverage === true || hasGroupOverage(claims)) {
      return { ok: false, reason: 'group_overage' };
    }
    if (!this.allowedEntraTenantId || !UUID_RE.test(this.allowedEntraTenantId)) {
      return { ok: false, reason: 'wrong_tenant' };
    }
    if (!this.directory) return { ok: false, reason: 'directory_unavailable' };

    const authz = await this.directory.isHubAdminSubject(principal.subject);
    if (!authz.ok) return { ok: false, reason: authz.reason };

    const extracted = extractVerifiedEntraIds(authz.user);
    if (!extracted.ok) return { ok: false, reason: extracted.reason };

    // If the verified OIDC token also carried broker oid/tid claims, they must match Keycloak.
    if (principal.entraOid && principal.entraOid.toLowerCase() !== extracted.oid) {
      return { ok: false, reason: 'entra_claim_mismatch' };
    }
    if (principal.entraTid && principal.entraTid.toLowerCase() !== extracted.tid) {
      return { ok: false, reason: 'entra_claim_mismatch' };
    }

    if (extracted.tid !== this.allowedEntraTenantId) {
      return { ok: false, reason: 'wrong_tenant' };
    }

    const saved = await this.store.upsert({
      provider: 'teams',
      providerUserId: extracted.oid,
      tenantId: extracted.tid,
      keycloakRealm: this.realm,
      keycloakSubject: principal.subject,
      verifiedBy: 'keycloak_entra_broker',
      verifiedAt: new Date(this.now()).toISOString(),
    });
    if (!saved.ok) return saved;
    await this.#audit('chat_identity.enrolled', principal.subject, {
      provider: 'teams',
      providerUserId: extracted.oid,
      tenantId: extracted.tid,
      verifiedBy: 'keycloak_entra_broker',
    });
    return saved;
  }

  /**
   * Enroll a verified Planka user id from a HumanPlankaBindings entry (subject + plankaUserId),
   * verified live against Keycloak hub-admins.
   */
  async enrollFromPlankaBinding(binding) {
    const subject = String(binding?.subject || '').trim();
    const plankaUserId = normalizeProviderUserId('planka', binding?.plankaUserId);
    if (!SUBJECT_RE.test(subject) || !plankaUserId) {
      return { ok: false, reason: 'invalid_binding' };
    }
    if (!this.directory) return { ok: false, reason: 'directory_unavailable' };

    const authz = await this.directory.isHubAdminSubject(subject);
    if (!authz.ok) return { ok: false, reason: authz.reason };

    const saved = await this.store.upsert({
      provider: 'planka',
      providerUserId: plankaUserId,
      tenantId: '',
      keycloakRealm: this.realm,
      keycloakSubject: subject,
      verifiedBy: 'planka_human_binding',
      verifiedAt: new Date(this.now()).toISOString(),
    });
    if (!saved.ok) return saved;
    await this.#audit('chat_identity.enrolled', subject, {
      provider: 'planka',
      providerUserId: plankaUserId,
      verifiedBy: 'planka_human_binding',
    });
    await this.#reconcilePendingPlankaBoardMembership({
      subject,
      plankaUserId,
      enrolledSubject: saved.identity?.keycloakSubject,
    });
    return saved;
  }

  /**
   * Apply pending shared-board grants for a verified Planka identity.
   * Default off. Fails closed on identity mismatch, missing enrollment, duplicate
   * mapping, directory failure, or a disabled flag. Never matches display name.
   */
  async reconcilePendingPlankaBoardMembership({ subject, plankaUserId } = {}) {
    if (!this.pendingBoardMembershipEnabled) return { ok: false, reason: 'disabled' };
    return this.#reconcilePendingPlankaBoardMembership({
      subject,
      plankaUserId,
      enrolledSubject: subject,
    });
  }

  async #reconcilePendingPlankaBoardMembership({ subject, plankaUserId, enrolledSubject }) {
    if (!this.pendingBoardMembershipEnabled) return { ok: false, reason: 'disabled' };
    const cleanSubject = String(subject || '').trim();
    const cleanUser = normalizeProviderUserId('planka', plankaUserId);
    const cleanEnrolled = String(enrolledSubject || '').trim();
    if (!SUBJECT_RE.test(cleanSubject) || !cleanUser) {
      return { ok: false, reason: 'invalid_identity' };
    }
    if (!cleanEnrolled || cleanEnrolled !== cleanSubject) {
      return { ok: false, reason: 'identity_mismatch' };
    }
    const row = await this.store.findByProviderUser({
      provider: 'planka',
      tenantId: '',
      providerUserId: cleanUser,
    });
    if (!row) return { ok: false, reason: 'not_enrolled' };
    if (row.keycloakSubject !== cleanSubject) {
      return { ok: false, reason: 'identity_mismatch' };
    }
    const siblings = await this.store.findBySubject({
      provider: 'planka',
      tenantId: '',
      keycloakRealm: row.keycloakRealm,
      keycloakSubject: row.keycloakSubject,
    });
    if (siblings.length !== 1 || siblings[0].providerUserId !== cleanUser) {
      return { ok: false, reason: 'duplicate_mapping' };
    }
    if (!this.directory) return { ok: false, reason: 'directory_unavailable' };
    const authz = await this.directory.isHubAdminSubject(cleanSubject);
    if (!authz.ok) return { ok: false, reason: authz.reason };
    if (!this.pendingBoardMembershipReconciler) {
      return { ok: false, reason: 'reconciler_unavailable' };
    }
    try {
      const result = await this.pendingBoardMembershipReconciler({
        subject: cleanSubject,
        plankaUserId: cleanUser,
        enrolledSubject: row.keycloakSubject,
        tenant: this.slug,
      });
      if (result?.ok !== true) {
        return { ok: false, reason: result?.reason || 'reconcile_failed' };
      }
      return { ok: true, granted: Number(result.granted) || 0 };
    } catch {
      return { ok: false, reason: 'reconcile_failed' };
    }
  }

  /**
   * Resolve a Mattermost user id to a verified Keycloak email without granting hub-admin.
   * An enrolled row is authoritative for the subject. Otherwise the same SSO-or-binding
   * read as enrollment is used, and nothing is stored. Email comes only from the live
   * Keycloak user (`emailVerified`), never from the Mattermost profile. `hubAdmin` is the
   * live hub-admins check. A linked non-admin still returns ok with `hubAdmin: false`.
   * Missing link, unverified email, directory failure, and every other anomaly fail closed.
   */
  async resolveLinkedMattermostAuthor({ providerUserId }) {
    const cleanId = normalizeProviderUserId('mattermost', providerUserId);
    if (!cleanId) return { ok: false, reason: 'invalid_provider_user' };
    const directory = this.directory;
    if (
      typeof directory?.getUser !== 'function' ||
      typeof directory?.isHubAdminSubject !== 'function'
    ) {
      return { ok: false, reason: 'directory_unavailable' };
    }

    let subject = '';
    const row = await this.store.findByProviderUser({
      provider: 'mattermost',
      tenantId: '',
      providerUserId: cleanId,
    });
    if (row) {
      if (
        row.verifiedBy === 'mattermost_fleet_binding' &&
        this.mattermostBindings.get(cleanId) !== row.keycloakSubject
      ) {
        return { ok: false, reason: 'binding_revoked' };
      }
      const siblings = await this.store.findBySubject({
        provider: 'mattermost',
        tenantId: '',
        keycloakRealm: row.keycloakRealm,
        keycloakSubject: row.keycloakSubject,
      });
      if (siblings.length !== 1 || siblings[0].providerUserId !== cleanId) {
        return { ok: false, reason: 'duplicate_mapping' };
      }
      subject = row.keycloakSubject;
    } else {
      if (!this.mattermostUser) return { ok: false, reason: 'not_enrolled' };
      let user;
      try {
        user = await this.mattermostUser(cleanId);
      } catch {
        return { ok: false, reason: 'mattermost_reader_unavailable' };
      }
      if (!user || typeof user !== 'object' || String(user.id || '') !== cleanId) {
        return { ok: false, reason: 'not_found' };
      }
      if (user.is_bot === true) return { ok: false, reason: 'bot_user' };
      if (Number(user.delete_at || 0) > 0) return { ok: false, reason: 'disabled' };
      const linked = linkedMattermostSubject(user, {
        authService: this.mattermostAuthService,
        boundSubject: this.mattermostBindings.get(cleanId) || '',
      });
      if (!linked.ok) return linked;
      const siblings = await this.store.findBySubject({
        provider: 'mattermost',
        tenantId: '',
        keycloakRealm: this.realm,
        keycloakSubject: linked.subject,
      });
      if (siblings.length > 0) return { ok: false, reason: 'duplicate_mapping' };
      subject = linked.subject;
    }
    if (!SUBJECT_RE.test(subject)) return { ok: false, reason: 'not_sso_linked' };

    let userRes;
    try {
      userRes = await this.directory.getUser(subject);
    } catch {
      return { ok: false, reason: 'directory_unavailable' };
    }
    if (!userRes?.ok || !userRes.user || typeof userRes.user !== 'object') {
      return { ok: false, reason: userRes?.reason || 'directory_unavailable' };
    }
    const kc = userRes.user;
    if (kc.serviceAccountClientId) return { ok: false, reason: 'service_account' };
    if (kc.enabled !== true) return { ok: false, reason: 'disabled' };
    if (kc.emailVerified !== true) return { ok: false, reason: 'email_unverified' };
    const email = String(kc.email || '')
      .trim()
      .toLowerCase();
    if (!email) return { ok: false, reason: 'invalid_email' };

    let authz;
    try {
      authz = await this.directory.isHubAdminSubject(subject);
    } catch {
      return { ok: false, reason: 'directory_unavailable' };
    }
    if (!authz || typeof authz.ok !== 'boolean') {
      return { ok: false, reason: 'directory_unavailable' };
    }
    if (!authz.ok && authz.reason !== 'not_hub_admin') {
      return { ok: false, reason: authz.reason || 'directory_unavailable' };
    }
    return { ok: true, subject, email, hubAdmin: authz.ok === true };
  }

  /**
   * Resolve a provider author id to a currently-enabled Keycloak hub-admin subject.
   * Always checks Keycloak membership live (uncached) and fails closed on every anomaly.
   */
  async resolveHubAdminAuthor({
    provider,
    providerUserId,
    tenantId = '',
    autoEnrollMattermost = false,
  }) {
    const cleanProvider = normalizeProvider(provider);
    if (!cleanProvider) return { ok: false, reason: 'invalid_provider' };
    const cleanUser = normalizeProviderUserId(cleanProvider, providerUserId);
    if (!cleanUser) return { ok: false, reason: 'invalid_provider_user' };
    const cleanTenant = normalizeTenantId(cleanProvider, tenantId);

    if (cleanProvider === 'teams') {
      if (
        !this.allowedEntraTenantId ||
        !UUID_RE.test(cleanTenant) ||
        cleanTenant !== this.allowedEntraTenantId
      ) {
        return { ok: false, reason: 'wrong_tenant' };
      }
    }

    let row = await this.store.findByProviderUser({
      provider: cleanProvider,
      tenantId: cleanTenant,
      providerUserId: cleanUser,
    });
    if (!row && cleanProvider === 'mattermost' && autoEnrollMattermost && this.mattermostUser) {
      const enrolled = await this.enrollFromMattermostSso({ providerUserId: cleanUser });
      if (!enrolled.ok) return { ok: false, reason: enrolled.reason };
      row = enrolled.identity;
    }
    if (!row) return { ok: false, reason: 'not_enrolled' };
    if (
      row.verifiedBy === 'mattermost_fleet_binding' &&
      this.mattermostBindings.get(cleanUser) !== row.keycloakSubject
    ) {
      // The fleet binding that enrolled this row was removed or changed: fail closed.
      return { ok: false, reason: 'binding_revoked' };
    }

    // Fail closed if duplicate provider ids exist for the same Keycloak subject.
    const siblings = await this.store.findBySubject({
      provider: cleanProvider,
      tenantId: cleanTenant,
      keycloakRealm: row.keycloakRealm,
      keycloakSubject: row.keycloakSubject,
    });
    if (siblings.length !== 1 || siblings[0].providerUserId !== cleanUser) {
      return { ok: false, reason: 'duplicate_mapping' };
    }

    if (!this.directory) return { ok: false, reason: 'directory_unavailable' };
    const authz = await this.directory.isHubAdminSubject(row.keycloakSubject);
    if (!authz.ok) return { ok: false, reason: authz.reason };

    return {
      ok: true,
      provider: row.provider,
      providerUserId: row.providerUserId,
      tenantId: row.tenantId,
      keycloakRealm: row.keycloakRealm,
      keycloakSubject: row.keycloakSubject,
      verifiedBy: row.verifiedBy,
    };
  }

  /**
   * Resolve a Teams `(entraTid, entraOid)` turn caller to a live, verified human identity
   * for `axle.actor.v1` turn-token minting on `tenant`.
   *
   * Fails closed on invalid UUIDs, wrong Entra tenant id, unenrolled user, duplicate mappings,
   * cross-tenant realm mismatch, disabled/service-account user, missing verified email,
   * group overage (> 64), or directory outage.
   */
  async resolveTeamsTurnActor({ entraOid, entraTid, tenant }) {
    const cleanOid = String(entraOid || '')
      .trim()
      .toLowerCase();
    const cleanTid = String(entraTid || '')
      .trim()
      .toLowerCase();
    if (!UUID_RE.test(cleanOid) || !UUID_RE.test(cleanTid)) {
      return { ok: false, status: 400, reason: 'invalid_entra_id' };
    }
    if (!this.allowedEntraTenantId || cleanTid !== this.allowedEntraTenantId) {
      return { ok: false, status: 403, reason: 'wrong_tenant' };
    }

    const row = await this.store.findByProviderUser({
      provider: 'teams',
      tenantId: cleanTid,
      providerUserId: cleanOid,
    });
    if (!row) return { ok: false, status: 403, reason: 'not_enrolled' };

    const siblings = await this.store.findBySubject({
      provider: 'teams',
      tenantId: cleanTid,
      keycloakRealm: row.keycloakRealm,
      keycloakSubject: row.keycloakSubject,
    });
    if (siblings.length !== 1 || siblings[0].providerUserId !== cleanOid) {
      return { ok: false, status: 403, reason: 'duplicate_mapping' };
    }

    const expectedTenantRealm = `client-${tenant}`;
    const isHubRealm = row.keycloakRealm === 'hub';
    if (!isHubRealm && row.keycloakRealm !== expectedTenantRealm) {
      return { ok: false, status: 403, reason: 'tenant_mismatch' };
    }

    if (!this.directory) {
      return { ok: false, status: 503, reason: 'directory_unavailable' };
    }

    let authz;
    if (isHubRealm) {
      authz = await this.directory.isHubAdminSubject(row.keycloakSubject);
    } else if (
      typeof this.directory.getUserWithGroups === 'function' &&
      this.directory.realm === row.keycloakRealm
    ) {
      authz = await this.directory.getUserWithGroups(row.keycloakSubject);
    } else {
      return { ok: false, status: 403, reason: 'realm_mismatch' };
    }

    if (!authz.ok) {
      const status = authz.reason === 'directory_unavailable' ? 503 : 403;
      return { ok: false, status, reason: authz.reason };
    }

    const email = String(authz.user?.email || '')
      .trim()
      .toLowerCase();
    if (!EMAIL_RE.test(email) || authz.user?.emailVerified === false) {
      return { ok: false, status: 403, reason: 'missing_verified_email' };
    }

    const groups = [];
    for (const raw of Array.isArray(authz.groups) ? authz.groups : []) {
      if (typeof raw !== 'string') continue;
      const clean = raw.startsWith('/') ? raw.slice(1) : raw;
      if (clean && !groups.includes(clean)) groups.push(clean);
      if (groups.length > MAX_TURN_GROUPS) {
        return { ok: false, status: 403, reason: 'group_overage' };
      }
    }

    const lastSegments = tokenGroupNames(groups);
    const roles = [];
    if (isHubRealm) {
      roles.push(HUB_ADMIN_GROUP);
    } else {
      if (lastSegments.includes(SPOKE_ADMIN_GROUP)) roles.push(SPOKE_ADMIN_GROUP);
      if (lastSegments.includes(SPOKE_USER_GROUP)) roles.push(SPOKE_USER_GROUP);
      if (!roles.length) {
        return { ok: false, status: 403, reason: 'no_spoke_role' };
      }
    }

    return {
      ok: true,
      realm: row.keycloakRealm,
      human: {
        sub: row.keycloakSubject,
        email,
        idp: 'entra',
        entraOid: cleanOid,
        entraTid: cleanTid,
      },
      groups,
      roles,
    };
  }

  async list(filter = {}) {
    return this.store.list(filter);
  }
}
