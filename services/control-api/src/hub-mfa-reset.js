// Hub-admin second-factor reset. One hub admin files a needs-human request.
// A different hub admin approves it. The approver cannot be the requester or
// the target, by user id or email. Approval writes identity.mfa_reset, naming
// both people, before it deletes OTP, WebAuthn and recovery-code credentials,
// then ends the user's sessions. A missing client or a failed audit write
// removes nothing. If a later step fails after a credential was removed, the
// route still ends the sessions. Mail failure is recorded and does not undo
// the reset. The needs-human row is held in memory, expires after one hour,
// and is dropped on restart.

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { ConfigError } from './config.js';
import { HttpError } from './http.js';

const USER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,62}$/;
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REALM_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CLIENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Credential types a reset removes. Password and federated-identity links stay. */
export const SECOND_FACTOR_TYPES = Object.freeze([
  'otp',
  'webauthn',
  'webauthn-passwordless',
  'recovery-authn-codes',
]);

/** Credential createdDate (epoch ms, or a decimal string of the same) as ISO-8601. Anything else is null. */
export function factorCreatedAt(value) {
  const ms =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Required actions Keycloak asks for on the next sign-in. */
export const ENROLL_ACTIONS = Object.freeze([
  'CONFIGURE_TOTP',
  'CONFIGURE_RECOVERY_AUTHN_CODES',
  'webauthn-register',
]);

/** Required actions included in a new hub admin's onboarding invite email. */
export const INVITE_ACTIONS = Object.freeze(['CONFIGURE_TOTP', 'CONFIGURE_RECOVERY_AUTHN_CODES']);

/** Any of these still on the user means enrollment is not finished. */
export const PENDING_ACTIONS = Object.freeze([
  'CONFIGURE_TOTP',
  'CONFIGURE_RECOVERY_AUTHN_CODES',
  'webauthn-register',
]);

/** A filed reset can be approved for this long. After that it expires. */
export const RESET_TTL_MS = 60 * 60 * 1000;

/** In-memory needs-human requests. Tests use this. A process restart drops them. */
export class MemoryResetStore {
  constructor() {
    this.rows = new Map();
  }

  async put(row) {
    this.rows.set(row.id, { ...row });
    return { ...this.rows.get(row.id) };
  }

  async get(id) {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async update(id, patch) {
    const row = this.rows.get(id);
    if (!row) return null;
    Object.assign(row, patch);
    return { ...row };
  }

  /** Move from → to only when the row is still in from. One approval wins. */
  async claim(id, from, to) {
    const row = this.rows.get(id);
    if (!row || row.status !== from) return null;
    row.status = to;
    return { ...row };
  }
}

/**
 * Client-credentials config for the hub-realm admin client. No secret means the
 * route stays dark (503). A secret with a bad URL refuses to start, so the
 * secret is never sent to an unexpected host.
 */
export function keycloakAdminFromEnv(env = process.env) {
  const baseUrl = String(env.KEYCLOAK_ADMIN_BASE_URL || '').trim();
  const realm = String(env.KEYCLOAK_ADMIN_REALM || '').trim();
  const clientId = String(env.KEYCLOAK_ADMIN_CLIENT_ID || '').trim();
  const clientSecret = String(env.KEYCLOAK_ADMIN_CLIENT_SECRET || '').trim();
  const group = String(env.KEYCLOAK_ADMIN_GROUP || 'hub-admins').trim();
  const passkeyRequired = ['1', 'true', 'yes', 'on'].includes(
    String(env.KEYCLOAK_ADMIN_PASSKEY_REQUIRED || 'false')
      .trim()
      .toLowerCase(),
  );
  if (!clientSecret) return { configured: false, group, passkeyRequired };
  if (!baseUrl || !realm || !clientId) {
    throw new ConfigError(
      'KEYCLOAK_ADMIN_CLIENT_SECRET is set but the identity reset client is incomplete',
    );
  }
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigError('KEYCLOAK_ADMIN_BASE_URL is not a URL');
  }
  const inCluster =
    /\.svc(\.cluster\.local)?$/.test(url.hostname) ||
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1';
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol === 'http:' && !inCluster)
  ) {
    throw new ConfigError(
      'KEYCLOAK_ADMIN_BASE_URL must be an https origin, or http to an in-cluster service',
    );
  }
  if (!REALM_RE.test(realm)) throw new ConfigError('KEYCLOAK_ADMIN_REALM is not a realm name');
  if (!CLIENT_RE.test(clientId))
    throw new ConfigError('KEYCLOAK_ADMIN_CLIENT_ID is not a client id');
  if (!GROUP_RE.test(group)) throw new ConfigError('KEYCLOAK_ADMIN_GROUP is not a group name');
  return {
    configured: true,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    realm,
    clientId,
    clientSecret,
    group,
    passkeyRequired,
  };
}

function emailsMatch(a, b) {
  const left = String(a || '')
    .trim()
    .toLowerCase();
  const right = String(b || '')
    .trim()
    .toLowerCase();
  return left.length > 0 && left === right;
}

/** The caller is the target when the Keycloak user id or the verified email matches. */
export function isSameAdmin(caller, target) {
  return sameParty(caller, target?.id, target?.email);
}

function sameParty(principal, subject, email) {
  const left = String(principal?.subject || '');
  const right = String(subject || '');
  if (left && right && left === right) return true;
  return emailsMatch(principal?.email, email);
}

// `binding === 'hub'` is assigned by the OIDC verifier only when the token
// issuer is the configured hub realm. This handler does not keep a second copy
// of that issuer URL.
function hubAdminCaller(principal) {
  return (
    principal?.kind === 'human' &&
    principal.role === 'hub-admin' &&
    principal.binding === 'hub' &&
    typeof principal.subject === 'string' &&
    principal.subject.length > 0 &&
    typeof principal.email === 'string' &&
    principal.email.length > 0
  );
}

/**
 * Keycloak admin REST for one realm, with a service-account token. Redirects
 * are not followed. Failures become 502/503 and do not include the token or
 * the client secret.
 */
export class KeycloakAdmin {
  constructor({
    baseUrl,
    realm,
    clientId,
    clientSecret,
    group,
    passkeyRequired = false,
    fetch: doFetch = fetch,
    now = Date.now,
  }) {
    this.configured = true;
    this.baseUrl = baseUrl;
    this.realm = realm;
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.group = group;
    this.passkeyRequired = Boolean(passkeyRequired);
    this.fetch = doFetch;
    this.now = now;
    this.cached = null;
  }

  async token() {
    if (this.cached && this.cached.until > this.now()) return this.cached.value;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    const res = await this.fetch(
      `${this.baseUrl}/realms/${encodeURIComponent(this.realm)}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        redirect: 'manual',
      },
    );
    if (!res.ok || res.status >= 300) {
      throw new HttpError(503, 'identity reset is not available');
    }
    const json = await res.json();
    if (!json || typeof json.access_token !== 'string' || !json.access_token) {
      throw new HttpError(503, 'identity reset is not available');
    }
    const seconds = Number(json.expires_in);
    const ttl = Number.isFinite(seconds) && seconds > 10 ? seconds : 60;
    this.cached = { value: json.access_token, until: this.now() + (ttl - 5) * 1000 };
    return json.access_token;
  }

  async request(method, path, body) {
    const access = await this.token();
    const res = await this.fetch(
      `${this.baseUrl}/admin/realms/${encodeURIComponent(this.realm)}${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${access}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      },
    );
    if (res.status >= 300 && res.status < 400) {
      throw new HttpError(502, 'identity provider refused the reset');
    }
    return res;
  }

  async getUser(id) {
    const res = await this.request('GET', `/users/${id}`);
    if (res.status === 404) throw new HttpError(404, 'hub admin not found');
    if (!res.ok) throw new HttpError(502, 'identity provider refused the reset');
    const user = await res.json();
    if (!user || typeof user !== 'object' || Array.isArray(user)) {
      throw new HttpError(502, 'identity provider refused the reset');
    }
    return user;
  }

  async groups(id) {
    const res = await this.request('GET', `/users/${id}/groups`);
    if (!res.ok) throw new HttpError(502, 'identity provider refused the reset');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new HttpError(502, 'identity provider refused the reset');
    return rows;
  }

  async credentials(id) {
    const res = await this.request('GET', `/users/${id}/credentials`);
    if (!res.ok) throw new HttpError(502, 'identity provider refused the reset');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new HttpError(502, 'identity provider refused the reset');
    return rows;
  }

  async deleteCredential(userId, credentialId) {
    const res = await this.request('DELETE', `/users/${userId}/credentials/${credentialId}`);
    if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
      throw new HttpError(502, 'identity provider refused the reset');
    }
  }

  async logout(id) {
    const res = await this.request('POST', `/users/${id}/logout`);
    if (res.status !== 204 && res.status !== 200) {
      throw new HttpError(502, 'identity provider refused the reset');
    }
  }

  async setRequiredActions(id, actions) {
    const user = await this.getUser(id);
    const requiredActions = [...new Set([...(user.requiredActions || []), ...actions])];
    const body = { ...user, requiredActions };
    delete body.credentials;
    delete body.federatedIdentities;
    delete body.access;
    const res = await this.request('PUT', `/users/${id}`, body);
    if (res.status !== 204 && res.status !== 200) {
      throw new HttpError(502, 'identity provider refused the reset');
    }
    return requiredActions;
  }

  /** Best-effort enrollment mail. The caller records a failure and does not restore credentials. */
  async sendEnrollEmail(id, actions) {
    const res = await this.request('PUT', `/users/${id}/execute-actions-email`, actions);
    return res.status === 204 || res.status === 200;
  }

  /** Hub-admin group members. A full page of 1000 is refused so the list cannot hide someone. */
  async listAdminMembers() {
    const group = this.group || 'hub-admins';
    const found = await this.request(
      'GET',
      `/groups?search=${encodeURIComponent(group)}&exact=true`,
    );
    if (!found.ok) throw new HttpError(502, 'identity provider refused the reset');
    const groups = await found.json();
    if (!Array.isArray(groups)) throw new HttpError(502, 'identity provider refused the reset');
    const match = groups.find((row) => row && row.name === group);
    if (!match || typeof match.id !== 'string' || !USER_ID_RE.test(match.id)) return [];
    const listed = await this.request('GET', `/groups/${match.id}/members?max=1000`);
    if (!listed.ok) throw new HttpError(502, 'identity provider refused the reset');
    const members = await listed.json();
    if (!Array.isArray(members)) throw new HttpError(502, 'identity provider refused the reset');
    if (members.length >= 1000) throw new HttpError(502, 'identity provider refused the reset');
    return members;
  }
}

export class HubMfaReset {
  constructor({ audit, keycloak, hubSlug = 'hub', store = null, now = () => Date.now() }) {
    this.audit = audit;
    this.keycloak = keycloak;
    this.hubSlug = hubSlug;
    this.store = store || new MemoryResetStore();
    this.now = now;
  }

  async record(principal, outcome, data, event = 'identity.mfa_reset') {
    return this.audit.append({
      slug: this.hubSlug,
      event,
      actor: actorOf(principal),
      subject: data.userId || principal.subject,
      data: { outcome, ...data },
    });
  }

  /**
   * Send an onboarding execute-actions-email invite to a newly created hub admin
   * who has no second factor enrolled yet. Audited before mail is sent; fails
   * closed when the account is disabled, a service account, not a hub admin, or
   * already enrolled. Never returns the target email address.
   */
  async invite(principal, body) {
    if (!hubAdminCaller(principal)) {
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const userId = body.userId;
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
      throw new HttpError(400, 'userId must be the hub admin Keycloak user id');
    }
    if (!this.keycloak?.configured) {
      throw new HttpError(503, 'identity reset is not configured');
    }
    const user = await this.keycloak.getUser(userId);
    if (
      user.serviceAccountClientId ||
      String(user.username || '').startsWith('service-account-')
    ) {
      throw new HttpError(403, 'cannot send an onboarding invite to a service account');
    }
    if (user.enabled === false) {
      throw new HttpError(409, 'hub admin account is disabled');
    }
    if (typeof user.email !== 'string' || !user.email.trim()) {
      throw new HttpError(400, 'hub admin has no email address');
    }
    try {
      await this.assertHubAdmin(userId);
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        await this.record(
          principal,
          'refused',
          { userId, requester: actorOf(principal), reason: 'not-hub-admin' },
          'identity.mfa_invite',
        ).catch(() => {});
      }
      throw err;
    }
    const creds = await this.keycloak.credentials(userId);
    if (creds.some((cred) => cred && SECOND_FACTOR_TYPES.includes(cred.type))) {
      await this.record(
        principal,
        'refused',
        { userId, requester: actorOf(principal), reason: 'already-enrolled' },
        'identity.mfa_invite',
      ).catch(() => {});
      throw new HttpError(
        409,
        'hub admin already has a second factor enrolled; use mfa-resets instead',
      );
    }
    const actions = this.keycloak.passkeyRequired ? [...ENROLL_ACTIONS] : [...INVITE_ACTIONS];
    const parties = { userId, requester: actorOf(principal), actions };
    try {
      await this.record(principal, 'started', parties, 'identity.mfa_invite');
    } catch {
      throw new HttpError(503, 'identity invite audit is unavailable');
    }
    let sent = false;
    try {
      sent = Boolean(await this.keycloak.sendEnrollEmail(userId, actions));
    } catch {
      sent = false;
    }
    if (!sent) {
      await this.record(
        principal,
        'failed',
        { ...parties, email: 'not-configured' },
        'identity.mfa_invite',
      ).catch(() => {});
      throw new HttpError(502, 'onboarding invite email could not be sent');
    }
    const result = { userId, actions, email: 'sent' };
    try {
      await this.record(
        principal,
        'completed',
        { ...parties, email: 'sent' },
        'identity.mfa_invite',
      );
    } catch {
      throw new HttpError(500, 'invite email sent but the audit record failed');
    }
    return result;
  }

  /**
   * File a needs-human reset. Nothing is deleted. The audit row is written
   * before the request can be approved. A different hub admin approves it.
   */
  async open(principal, body) {
    if (!hubAdminCaller(principal)) {
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    const userId = this.targetId(body);
    if (!this.keycloak?.configured) {
      throw new HttpError(503, 'identity reset is not configured');
    }
    const user = await this.keycloak.getUser(userId);
    try {
      await this.assertHubAdmin(userId);
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        await this.record(principal, 'refused', {
          userId,
          requester: actorOf(principal),
          requesterEmail: principal.email,
          reason: 'not-hub-admin',
        }).catch(() => {});
      }
      throw err;
    }
    const id = randomUUID();
    const requester = actorOf(principal);
    try {
      await this.record(principal, 'filed', {
        userId,
        requestId: id,
        requester,
        requesterEmail: principal.email,
      });
    } catch {
      throw new HttpError(503, 'identity reset audit is unavailable');
    }
    const row = await this.store.put({
      id,
      status: 'needs-human',
      createdAt: new Date(this.now()).toISOString(),
      userId,
      targetEmail: String(user.email || ''),
      requesterSubject: principal.subject,
      requesterEmail: principal.email,
      requester,
    });
    return { id: row.id, status: 'needs-human', userId };
  }

  /**
   * Approve a needs-human reset. The approver cannot be the requester or the
   * target, by user id or email. The audit row names both people and is written
   * before any credential is removed. A failed audit write leaves credentials
   * in place. A request older than one hour expires. One approval is marked
   * approving before Keycloak is called, so a second approval does not run
   * alongside it. Mail failure is recorded and does not undo the reset.
   */
  async approve(principal, requestId) {
    if (!hubAdminCaller(principal)) {
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (typeof requestId !== 'string' || !USER_ID_RE.test(requestId)) {
      throw new HttpError(400, 'request id must be a uuid');
    }
    const row = await this.store.get(requestId);
    if (!row) throw new HttpError(404, 'unknown reset request');
    if (row.status === 'expired') throw new HttpError(410, 'reset request has expired');
    if (row.status === 'approving') {
      throw new HttpError(409, 'reset request is already being approved');
    }
    if (row.status !== 'needs-human') {
      throw new HttpError(409, `cannot approve a reset that is ${row.status}`);
    }
    const created = Date.parse(row.createdAt);
    if (!Number.isFinite(created) || this.now() - created > RESET_TTL_MS) {
      await this.store.update(requestId, { status: 'expired' });
      throw new HttpError(410, 'reset request has expired');
    }
    const parties = {
      userId: row.userId,
      requestId,
      requester: row.requester,
      requesterEmail: row.requesterEmail,
      approver: actorOf(principal),
      approverEmail: principal.email,
    };
    if (sameParty(principal, row.requesterSubject, row.requesterEmail)) {
      await this.refuse(
        principal,
        parties,
        'requester-approval',
        'the admin who filed the reset cannot approve it',
      );
    }
    if (sameParty(principal, row.userId, row.targetEmail)) {
      await this.refuse(
        principal,
        parties,
        'self-approval',
        'an admin cannot approve a reset of their own account',
      );
    }
    if (!this.keycloak?.configured) {
      throw new HttpError(503, 'identity reset is not configured');
    }
    const claimed = await this.store.claim(requestId, 'needs-human', 'approving');
    if (!claimed) throw new HttpError(409, 'reset request is already being approved');

    let user;
    try {
      user = await this.keycloak.getUser(row.userId);
    } catch (err) {
      await this.store.update(requestId, { status: 'needs-human' });
      throw err;
    }
    const target = { id: user.id || row.userId, email: user.email || row.targetEmail || '' };
    if (isSameAdmin(principal, target)) {
      await this.store.update(requestId, { status: 'needs-human' });
      await this.refuse(
        principal,
        parties,
        'self-approval',
        'an admin cannot approve a reset of their own account',
      );
    }
    try {
      await this.record(principal, 'started', parties);
    } catch {
      await this.store.update(requestId, { status: 'needs-human' });
      throw new HttpError(503, 'identity reset audit is unavailable');
    }

    let removed;
    let requiredActions;
    let step = 'credentials';
    let removedFactor = false;
    try {
      const creds = await this.keycloak.credentials(row.userId);
      removed = [];
      for (const cred of creds) {
        if (!cred || !SECOND_FACTOR_TYPES.includes(cred.type)) continue;
        if (typeof cred.id !== 'string' || !CREDENTIAL_ID_RE.test(cred.id)) {
          throw new HttpError(502, 'identity provider refused the reset');
        }
        removedFactor = true;
        await this.keycloak.deleteCredential(row.userId, cred.id);
        removed.push(cred.type);
      }
      step = 'required-actions';
      requiredActions = await this.keycloak.setRequiredActions(row.userId, [...ENROLL_ACTIONS]);
      step = 'logout';
      await this.keycloak.logout(row.userId);
    } catch (err) {
      if (removedFactor || step !== 'credentials') {
        await this.keycloak.logout(row.userId).catch(() => {});
      }
      await this.store.update(requestId, { status: 'needs-human' });
      await this.record(principal, 'failed', { ...parties, step }).catch(() => {});
      throw err instanceof HttpError
        ? err
        : new HttpError(502, 'identity provider refused the reset');
    }
    let email = 'sent';
    try {
      const sent = await this.keycloak.sendEnrollEmail(row.userId, [...ENROLL_ACTIONS]);
      if (!sent) email = 'not-configured';
    } catch {
      email = 'not-configured';
    }
    await this.store.update(requestId, { status: 'approved' });
    const result = {
      ...parties,
      id: requestId,
      status: 'approved',
      removed,
      requiredActions,
      sessionsEnded: true,
      email,
    };
    try {
      await this.record(principal, 'completed', result);
    } catch {
      throw new HttpError(500, 'reset applied but the audit record failed');
    }
    return result;
  }

  targetId(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const userId = body.userId;
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
      throw new HttpError(400, 'userId must be the hub admin Keycloak user id');
    }
    if (body.verifiedOutOfBand !== true) {
      throw new HttpError(400, 'verifiedOutOfBand must be true');
    }
    return userId;
  }

  async assertHubAdmin(userId) {
    const groups = await this.keycloak.groups(userId);
    const adminGroup = this.keycloak.group || 'hub-admins';
    const inGroup = groups.some((g) => g && (g.name === adminGroup || g.path === `/${adminGroup}`));
    if (!inGroup) throw new HttpError(403, 'reset target is not a hub admin');
  }

  /**
   * Enrolled second factors for each hub admin: type and createdAt only.
   * No credential id, secret, email, or public key.
   */
  async list(principal) {
    if (!hubAdminCaller(principal)) {
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (!this.keycloak?.configured) {
      throw new HttpError(503, 'identity reset is not configured');
    }
    const members = await this.keycloak.listAdminMembers();
    const admins = [];
    for (const member of members) {
      if (!member || typeof member.id !== 'string' || !USER_ID_RE.test(member.id)) continue;
      const username = typeof member.username === 'string' ? member.username : '';
      if (username.startsWith('service-account-')) continue;
      const user = await this.keycloak.getUser(member.id);
      const actions = Array.isArray(user?.requiredActions) ? user.requiredActions : [];
      const mfaPending = actions.some((action) => PENDING_ACTIONS.includes(action));
      const creds = await this.keycloak.credentials(member.id);
      const factors = [];
      for (const cred of creds) {
        if (!cred || !SECOND_FACTOR_TYPES.includes(cred.type)) continue;
        factors.push({ type: cred.type, createdAt: factorCreatedAt(cred.createdDate) });
      }
      factors.sort(
        (a, b) =>
          a.type.localeCompare(b.type) || String(a.createdAt).localeCompare(String(b.createdAt)),
      );
      admins.push({
        userId: member.id,
        username: USERNAME_RE.test(username) ? username : null,
        mfaPending,
        status: mfaPending ? 'MFA pending' : 'enrolled',
        factors,
      });
    }
    admins.sort((a, b) => String(a.username).localeCompare(String(b.username)));
    return { admins };
  }

  async refuse(principal, parties, reason, message) {
    try {
      await this.record(principal, 'refused', { ...parties, reason });
    } catch {
      // The refusal stands. A missed audit row must not turn into a reset.
    }
    throw new HttpError(403, message);
  }
}
