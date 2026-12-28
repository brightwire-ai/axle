// Keycloak hub-admin directory reader (Parent plan P7; AX0, PRD hub-admin-assistant-kit 9.4).
//
// Uses a dedicated confidential client-credentials client granted ONLY the read-only
// `realm-management` role `view-users`.
//
// Authorization checks (`isHubAdminSubject`) are ALWAYS live (uncached) and fail closed on
// disabled accounts, service accounts, non-members, or any Keycloak directory failure.
// Display-only listing (`listHubAdmins`, P7 deciders) uses a bounded cache (default 5 minutes).

const SUBJECT_RE = /^[A-Za-z0-9._:@+/=-]{1,200}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REALM_RE = /^[A-Za-z0-9._-]{1,64}$/;
const GROUP_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * True when an OIDC/Entra token carries a group-overage marker (`hasgroups: true` or
 * `_claim_names.groups`), meaning group membership was truncated and must fail closed.
 */
export function hasGroupOverage(claims) {
  if (!claims || typeof claims !== 'object') return false;
  if (claims.hasgroups === true || claims.hasgroups === 'true') return true;
  if (
    claims._claim_names &&
    typeof claims._claim_names === 'object' &&
    typeof claims._claim_names.groups === 'string' &&
    claims._claim_names.groups.trim() !== ''
  ) {
    return true;
  }
  return false;
}

/**
 * Extract verified Entra (tid, oid) from Keycloak read-only user attributes.
 * Rejects missing, malformed, or multi-valued attributes (fail closed).
 */
export function extractVerifiedEntraIds(user) {
  const attrs = user?.attributes;
  if (!attrs || typeof attrs !== 'object') {
    return { ok: false, reason: 'missing_entra_attributes' };
  }
  const pickSingle = (keys) => {
    for (const key of keys) {
      const val = attrs[key];
      if (val == null) continue;
      if (Array.isArray(val)) {
        const cleaned = val.map((v) => String(v ?? '').trim()).filter(Boolean);
        if (cleaned.length > 1) return { ambiguous: true };
        if (cleaned.length === 1) return { value: cleaned[0] };
        continue;
      }
      const single = String(val).trim();
      if (single) return { value: single };
    }
    return { value: '' };
  };

  const oid = pickSingle(['entra_oid', 'oid']);
  const tid = pickSingle(['entra_tid', 'tid']);
  if (oid.ambiguous || tid.ambiguous) {
    return { ok: false, reason: 'ambiguous_entra_attributes' };
  }
  if (!oid.value || !tid.value) {
    return { ok: false, reason: 'missing_entra_attributes' };
  }
  if (!UUID_RE.test(oid.value) || !UUID_RE.test(tid.value)) {
    return { ok: false, reason: 'invalid_entra_attributes' };
  }
  return {
    ok: true,
    oid: oid.value.toLowerCase(),
    tid: tid.value.toLowerCase(),
  };
}

function groupMatches(group, expectedName) {
  if (!group || typeof group !== 'object') return false;
  if (group.name === expectedName) return true;
  if (typeof group.path === 'string') {
    const clean = group.path.replace(/^\/+/, '');
    if (clean === expectedName || clean.endsWith(`/${expectedName}`)) return true;
  }
  return false;
}

export class HubAdminDirectory {
  constructor({
    baseUrl,
    realm = 'hub',
    clientId,
    clientSecret,
    hubAdminsGroup = 'hub-admins',
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    timeoutMs = 5000,
    listCacheTtlMs = 5 * 60 * 1000,
  } = {}) {
    if (!baseUrl) throw new Error('HubAdminDirectory requires baseUrl');
    if (!REALM_RE.test(String(realm || ''))) {
      throw new Error(`HubAdminDirectory invalid realm ${JSON.stringify(realm)}`);
    }
    if (!clientId || !clientSecret) {
      throw new Error('HubAdminDirectory requires clientId and clientSecret');
    }
    if (!GROUP_RE.test(String(hubAdminsGroup || ''))) {
      throw new Error(`HubAdminDirectory invalid group ${JSON.stringify(hubAdminsGroup)}`);
    }
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.realm = String(realm);
    this.clientId = String(clientId);
    this.clientSecret = String(clientSecret);
    this.hubAdminsGroup = String(hubAdminsGroup);
    this.fetch = fetchImpl;
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.listCacheTtlMs = listCacheTtlMs;
    this._token = null;
    this._tokenExpiresAt = 0;
    this._listCache = new Map();
  }

  async #accessToken() {
    if (this._token && this.now() < this._tokenExpiresAt) {
      return this._token;
    }
    const tokenUrl = `${this.baseUrl}/realms/${encodeURIComponent(this.realm)}/protocol/openid-connect/token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    let res;
    try {
      res = await this.fetch(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      this._token = null;
      this._tokenExpiresAt = 0;
      return null;
    }
    if (!res?.ok) {
      this._token = null;
      this._tokenExpiresAt = 0;
      return null;
    }
    let json;
    try {
      json = await res.json();
    } catch {
      return null;
    }
    if (!json || typeof json.access_token !== 'string' || !json.access_token) {
      return null;
    }
    const expiresIn = Number(json.expires_in);
    const ttlMs = Number.isFinite(expiresIn) && expiresIn > 60 ? (expiresIn - 30) * 1000 : 30_000;
    this._token = json.access_token;
    this._tokenExpiresAt = this.now() + ttlMs;
    return this._token;
  }

  async #adminGet(path) {
    const token = await this.#accessToken();
    if (!token) return { ok: false, status: 0, reason: 'directory_unavailable' };
    const url = `${this.baseUrl}/admin/realms/${encodeURIComponent(this.realm)}${path}`;
    let res;
    try {
      res = await this.fetch(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { ok: false, status: 0, reason: 'directory_unavailable' };
    }
    if (res.status === 404) return { ok: false, status: 404, reason: 'not_found' };
    if (res.status === 401) {
      // Token may have expired early; clear cached token and fail closed on this call.
      this._token = null;
      this._tokenExpiresAt = 0;
      return { ok: false, status: 401, reason: 'directory_unavailable' };
    }
    if (!res.ok) return { ok: false, status: res.status, reason: 'directory_unavailable' };
    try {
      const data = await res.json();
      return { ok: true, status: res.status, data };
    } catch {
      return { ok: false, status: res.status, reason: 'directory_unavailable' };
    }
  }

  /** Fetch one Keycloak user record live (uncached). */
  async getUser(subject) {
    const clean = String(subject || '').trim();
    if (!SUBJECT_RE.test(clean)) return { ok: false, reason: 'invalid_subject' };
    const res = await this.#adminGet(`/users/${encodeURIComponent(clean)}`);
    if (!res.ok) return { ok: false, reason: res.reason };
    if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      return { ok: false, reason: 'directory_unavailable' };
    }
    return { ok: true, user: res.data };
  }

  /**
   * Live, uncached lookup of an enabled human user and their current Keycloak group names.
   * Refuses service accounts, disabled users, or directory failures (fail closed).
   */
  async getUserWithGroups(subject) {
    const clean = String(subject || '').trim();
    if (!SUBJECT_RE.test(clean)) return { ok: false, reason: 'invalid_subject' };
    const userRes = await this.getUser(clean);
    if (!userRes.ok) return { ok: false, reason: userRes.reason };
    const user = userRes.user;
    if (user.serviceAccountClientId) {
      return { ok: false, reason: 'service_account' };
    }
    if (user.enabled !== true) {
      return { ok: false, reason: 'disabled' };
    }
    const groupsRes = await this.#adminGet(`/users/${encodeURIComponent(clean)}/groups`);
    if (!groupsRes.ok || !Array.isArray(groupsRes.data)) {
      return { ok: false, reason: 'directory_unavailable' };
    }
    return {
      ok: true,
      realm: this.realm,
      subject: clean,
      user,
      groups: groupsRes.data
        .map((g) => (typeof g?.name === 'string' ? g.name : ''))
        .filter(Boolean),
    };
  }

  /**
   * Live, uncached authorization check (PRD hub-admin-assistant-kit 9.4):
   * verifies the subject exists, is enabled, is a human (not a service account),
   * and currently belongs to `groupName` (default `hub-admins`).
   */
  async isHubAdminSubject(subject, { groupName = this.hubAdminsGroup } = {}) {
    const clean = String(subject || '').trim();
    if (!SUBJECT_RE.test(clean)) return { ok: false, reason: 'invalid_subject' };
    const userRes = await this.getUser(clean);
    if (!userRes.ok) return { ok: false, reason: userRes.reason };
    const user = userRes.user;
    if (user.serviceAccountClientId) {
      return { ok: false, reason: 'service_account' };
    }
    if (user.enabled !== true) {
      return { ok: false, reason: 'disabled' };
    }
    const groupsRes = await this.#adminGet(`/users/${encodeURIComponent(clean)}/groups`);
    if (!groupsRes.ok || !Array.isArray(groupsRes.data)) {
      return { ok: false, reason: 'directory_unavailable' };
    }
    const member = groupsRes.data.some((g) => groupMatches(g, groupName));
    if (!member) {
      return { ok: false, reason: 'not_hub_admin' };
    }
    return {
      ok: true,
      realm: this.realm,
      subject: clean,
      user,
      groups: groupsRes.data.map((g) => g.name).filter((n) => typeof n === 'string'),
    };
  }

  /**
   * Cached (5 min) listing of enabled human members of `groupName` for display/deciders (P7).
   * Never used for live authorization decisions (use `isHubAdminSubject` for authz).
   */
  async listHubAdmins({ groupName = this.hubAdminsGroup, forceRefresh = false } = {}) {
    const cached = this._listCache.get(groupName);
    if (!forceRefresh && cached && this.now() < cached.expiresAt) {
      return cached.members;
    }
    const groupsRes = await this.#adminGet(
      `/groups?search=${encodeURIComponent(groupName)}&exact=true`,
    );
    if (!groupsRes.ok || !Array.isArray(groupsRes.data)) {
      throw new Error(`Keycloak group lookup failed (${groupsRes.reason})`);
    }
    const target = groupsRes.data.find((g) => groupMatches(g, groupName));
    if (!target?.id) return [];
    const membersRes = await this.#adminGet(
      `/groups/${encodeURIComponent(target.id)}/members?max=500`,
    );
    if (!membersRes.ok || !Array.isArray(membersRes.data)) {
      throw new Error(`Keycloak group members lookup failed (${membersRes.reason})`);
    }
    const members = membersRes.data
      .filter(
        (u) => u && u.enabled === true && !u.serviceAccountClientId && typeof u.id === 'string',
      )
      .map((u) => ({
        subject: u.id,
        username: typeof u.username === 'string' ? u.username : '',
        email: typeof u.email === 'string' ? u.email.trim().toLowerCase() : '',
        firstName: typeof u.firstName === 'string' ? u.firstName : '',
        lastName: typeof u.lastName === 'string' ? u.lastName : '',
      }));
    this._listCache.set(groupName, {
      members,
      expiresAt: this.now() + this.listCacheTtlMs,
    });
    return members;
  }
}
