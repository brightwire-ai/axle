// Deployment GitHub App onboarding and drift service (#1875).
// Consumes the canonical contract at src/schemas/github-deployment-apps.v1.json
// (byte-identical to schemas/github-deployment-apps.v1.json) for the customer-owned
// `control-api` writer App (and summarizes the separate fleet-only `argocd` reader App).
//
// Security invariants:
// - Hub-realm `hub-admin` human sessions only (403 for service tokens, agents, spoke-admins).
// - Default-off: when `enabled` is false, `getStatus()` makes zero outbound GitHub API calls,
//   and write endpoints (`convert`, `discover-installation`, `import`) return 503.
// - Strict 5-secret allowlist for `platform--control-api--GITHUB_APP_{ID,PRIVATE_KEY,INSTALL_ID,CLIENT_ID}`
//   and `platform--control-api--GITHUB_WEBHOOK_SECRET`. Never modifies BUILTIN_DENY or
//   MANAGED_DENY_PREFIXES and never calls `accessManagedSecretValue`.
// - Every GitHub fetch uses `redirect: 'manual'` and fails closed on redirects.
// - Verifies `GET /app` integer `id` matches the expected App ID.
// - Aborts immediately on `account.login` org mismatch BEFORE minting an installation token.
// - Paginates `/app/installations` and `/installation/repositories` completely (fail closed on
//   truncation, empty/malformed `full_name`, or invalid `total_count`).
// - Revokes every ephemeral installation token via `DELETE /installation/token` in `finally`
//   and fails closed if revocation does not return HTTP 204.
// - Never returns, logs, or audits PEMs, conversion codes, client/webhook secrets, JWTs, or tokens.

import { readFileSync } from 'node:fs';
import { actorOf } from './auth.js';
import { keyVaultSecretName } from './cloud/names.js';
import { appJwt, redactBody } from './github.js';
import { HttpError } from './http.js';
import { log } from './log.js';

export const DEPLOYMENT_APP_SECRETS = Object.freeze({
  appId: 'platform--control-api--GITHUB_APP_ID',
  privateKey: 'platform--control-api--GITHUB_APP_PRIVATE_KEY',
  installId: 'platform--control-api--GITHUB_APP_INSTALL_ID',
  clientId: 'platform--control-api--GITHUB_APP_CLIENT_ID',
  webhookSecret: 'platform--control-api--GITHUB_WEBHOOK_SECRET',
});

export const ALLOWED_DEPLOYMENT_APP_SECRETS = Object.freeze(
  new Set(Object.values(DEPLOYMENT_APP_SECRETS)),
);

const DEFAULT_GITHUB_API = 'https://api.github.com';
const DEFAULT_GITHUB_WEB = 'https://github.com';
const MAX_REPO_PAGES = 50;
const MAX_INSTALL_PAGES = 20;
const PAGE_SIZE = 100;
const PENDING_HANDOFF_TTL_MS = 15 * 60 * 1000;

const CODE_RE = /^[A-Za-z0-9._-]{8,256}$/;
const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/;
const NUMERIC_ID_RE = /^[1-9][0-9]{0,19}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const PERMISSION_RANK = Object.freeze({ read: 1, write: 2, admin: 3 });

const CONTRACT = loadDeploymentAppsContract();

function loadDeploymentAppsContract() {
  const raw = readFileSync(
    new URL('./schemas/github-deployment-apps.v1.json', import.meta.url),
    'utf8',
  );
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== '1' || !parsed.apps) {
    throw new Error('invalid github-deployment-apps.v1.json contract');
  }
  return Object.freeze(parsed);
}

export function getDeploymentAppsContract() {
  return CONTRACT;
}

export function assertAllowedDeploymentAppSecretName(name) {
  const s = typeof name === 'string' ? name : '';
  if (!s || !ALLOWED_DEPLOYMENT_APP_SECRETS.has(s)) {
    throw new HttpError(403, 'secret name is not allowlisted for deployment GitHub App onboarding');
  }
  return s;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function assertAllowedKeys(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new HttpError(400, `unknown field ${label}.${k}`);
    }
  }
}

function rejectRedirect(res, label) {
  if (
    res?.redirected === true ||
    res?.type === 'opaqueredirect' ||
    (res?.status >= 300 && res?.status < 400)
  ) {
    throw new HttpError(502, `${label}: unexpected redirect refused`);
  }
}

function isValidPemPrivateKey(pem) {
  if (typeof pem !== 'string') return false;
  const trimmed = pem.trim();
  return (
    trimmed.length >= 200 &&
    trimmed.includes('-----BEGIN') &&
    trimmed.includes('PRIVATE KEY-----') &&
    trimmed.includes('-----END')
  );
}

function validateRepo(raw, label = 'repository') {
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} must be a string in <org>/<repo> format`);
  }
  const cleaned = raw.trim();
  if (!REPO_RE.test(cleaned)) {
    throw new HttpError(400, `${label} must be in <org>/<repo> format`);
  }
  const [, repoPart] = cleaned.split('/');
  if (repoPart === '.' || repoPart === '..') {
    throw new HttpError(400, `${label} must be in <org>/<repo> format`);
  }
  return cleaned;
}

function deriveOrgFromRepo(repo) {
  const raw = String(repo || '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0) return '';
  const org = raw.slice(0, slash).trim();
  return ORG_RE.test(org) ? org : '';
}

function redactWith(text, extra = []) {
  let out = redactBody(
    String(text || '').replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[redacted-pem]',
    ),
    400,
  );
  for (const item of extra) {
    if (item && typeof item === 'string') {
      out = out.split(item).join('[redacted]');
    }
  }
  return out;
}

function accountLoginOf(instObj) {
  if (!isPlainObject(instObj)) return null;
  const account = instObj.account;
  if (!isPlainObject(account)) return null;
  const login = account.login;
  if (typeof login !== 'string') return null;
  const cleaned = login.trim();
  return cleaned || null;
}

function secretSummary(logicalName, meta) {
  return {
    logicalName,
    keyVaultName: keyVaultSecretName(logicalName),
    present: Boolean(meta),
    updatedAt: meta?.createTime || null,
  };
}

function safeAuditData(data) {
  if (!isPlainObject(data)) return {};
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (/secret|token|key|pem|code|jwt|password/i.test(k)) continue;
    if (typeof v === 'string') out[k] = redactWith(v).slice(0, 160);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/**
 * Compare granted installation permissions against a contract app entry.
 * Fails closed on non-object payloads and non-string permission values.
 */
export function evaluateContractPermissions(granted, contractApp = CONTRACT.apps['control-api']) {
  const missing = {};
  const insufficient = {};
  const forbidden = {};
  const excess = {};
  const errors = [];

  if (!isPlainObject(granted)) {
    errors.push('installation permissions payload is not an object');
    for (const [perm, level] of Object.entries(contractApp.requiredPermissions || {})) {
      missing[perm] = level;
    }
    return {
      missingPermissions: missing,
      insufficientPermissions: insufficient,
      forbiddenPermissions: forbidden,
      excessPermissions: excess,
      errors,
    };
  }

  const required = contractApp.requiredPermissions || {};
  const optional = contractApp.optionalPermissions || {};
  const forbiddenSet = new Set(contractApp.forbiddenPermissions || []);

  for (const [perm, reqLevel] of Object.entries(required)) {
    if (!(perm in granted) || typeof granted[perm] !== 'string') {
      missing[perm] = reqLevel;
      continue;
    }
    const gotLevel = granted[perm];
    const reqRank = PERMISSION_RANK[reqLevel] ?? 99;
    const gotRank = PERMISSION_RANK[gotLevel] ?? 0;
    if (gotRank < reqRank) {
      insufficient[perm] = { required: reqLevel, granted: gotLevel };
    } else {
      const maxAllowed = optional[perm] ?? reqLevel;
      const maxRank = PERMISSION_RANK[maxAllowed] ?? reqRank;
      if (gotRank > maxRank) {
        excess[perm] = gotLevel;
      }
    }
  }

  for (const [perm, gotLevel] of Object.entries(granted)) {
    if (typeof gotLevel !== 'string') {
      const label = `invalid(${gotLevel === null ? 'null' : Array.isArray(gotLevel) ? 'array' : typeof gotLevel})`;
      if (forbiddenSet.has(perm)) forbidden[perm] = label;
      else if (perm in required) {
        if (!(perm in missing)) missing[perm] = required[perm];
      } else excess[perm] = label;
      continue;
    }
    if (forbiddenSet.has(perm)) {
      forbidden[perm] = gotLevel;
      continue;
    }
    if (perm in required) continue;
    if (perm in optional) {
      const maxRank = PERMISSION_RANK[optional[perm]] ?? 0;
      if ((PERMISSION_RANK[gotLevel] ?? 99) > maxRank) {
        excess[perm] = gotLevel;
      }
      continue;
    }
    excess[perm] = gotLevel;
  }

  return {
    missingPermissions: missing,
    insufficientPermissions: insufficient,
    forbiddenPermissions: forbidden,
    excessPermissions: excess,
    errors,
  };
}

export class DeploymentGitHubAppService {
  constructor({
    secretStore = null,
    config = null,
    fleetRepo = '',
    audit = null,
    hubSlug = 'hub',
    fetchImpl = fetch,
    now = Date.now,
    apiBase = DEFAULT_GITHUB_API,
    webBase = DEFAULT_GITHUB_WEB,
  } = {}) {
    this.secretStore = secretStore;
    this.config = config;
    this.fleetRepo = String(fleetRepo || '').trim();
    this.audit = audit;
    this.hubSlug = hubSlug || 'hub';
    this.fetch = fetchImpl;
    this.now = now;
    this.apiBase = String(apiBase || DEFAULT_GITHUB_API).replace(/\/+$/, '');
    this.webBase = String(webBase || DEFAULT_GITHUB_WEB).replace(/\/+$/, '');
    this.enabled = Boolean(config?.githubDeploymentApp?.enabled);
    this.contentRepos = Array.isArray(config?.githubDeploymentApp?.contentRepos)
      ? [...config.githubDeploymentApp.contentRepos]
      : [];
    /** Single bounded in-memory handoff so freshly converted Apps can discover before ESO restarts. */
    this.pendingHandoff = null;
  }

  _assertHubAdmin(principal) {
    if (
      principal?.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    ) {
      throw new HttpError(403, 'hub-admin human session required');
    }
  }

  _assertEnabled() {
    if (!this.enabled) {
      throw new HttpError(503, 'deployment GitHub App admin onboarding is disabled');
    }
  }

  _requireSecretStore() {
    if (
      !this.secretStore ||
      typeof this.secretStore.createSecret !== 'function' ||
      typeof this.secretStore.addSecretVersion !== 'function'
    ) {
      throw new HttpError(503, 'secret store is not configured');
    }
  }

  async _safeGetMeta(logicalName) {
    if (!this.secretStore || typeof this.secretStore.getSecret !== 'function') return null;
    try {
      return await this.secretStore.getSecret(logicalName);
    } catch (err) {
      log.warn('deployment-github-app: metadata read failed', {
        name: logicalName,
        error: redactWith(err?.message || 'unknown'),
      });
      return null;
    }
  }

  async _writeAllowedSecret(logicalName, value, labels = {}) {
    assertAllowedDeploymentAppSecretName(logicalName);
    await this.secretStore.createSecret(logicalName, labels);
    await this.secretStore.addSecretVersion(logicalName, String(value));
    return keyVaultSecretName(logicalName);
  }

  async _audit(event, principal, subject, data) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: this.hubSlug,
      event,
      actor: actorOf(principal),
      subject,
      data: safeAuditData(data),
    });
  }

  _defaultOrg() {
    return deriveOrgFromRepo(this.fleetRepo);
  }

  _expectedReposFor(org, overrideList = null) {
    const cleanOrg = String(org || '')
      .trim()
      .toLowerCase();
    const out = [];
    const seen = new Set();
    const add = (repo, label) => {
      const valid = validateRepo(repo, label);
      const [repoOrg] = valid.split('/');
      if (cleanOrg && repoOrg.toLowerCase() !== cleanOrg) {
        throw new HttpError(400, `${label} must belong to org ${org}`);
      }
      const lower = valid.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        out.push(valid);
      }
    };
    if (this.fleetRepo) {
      if (!cleanOrg || deriveOrgFromRepo(this.fleetRepo).toLowerCase() === cleanOrg) {
        add(this.fleetRepo, 'fleetRepo');
      }
    }
    const extras = overrideList !== null ? overrideList : this.contentRepos;
    for (const repo of extras) {
      add(repo, 'expectedRepos');
    }
    return out;
  }

  _getPendingHandoff(principal) {
    if (!this.pendingHandoff) return null;
    if (this.pendingHandoff.expiresAt <= this.now()) {
      this.pendingHandoff = null;
      return null;
    }
    if (this.pendingHandoff.actor !== actorOf(principal)) return null;
    return this.pendingHandoff;
  }

  async _githubJson(
    method,
    path,
    { token = null, body = undefined, label = path, redact = [] } = {},
  ) {
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
    };
    if (token) headers.authorization = `Bearer ${token}`;
    const init = { method, headers, redirect: 'manual' };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await this.fetch(`${this.apiBase}${path}`, init);
    } catch (err) {
      throw new HttpError(502, `${label}: ${redactWith(err?.message || 'request failed', redact)}`);
    }
    rejectRedirect(res, label);
    let data = null;
    if (res.status !== 204) {
      const text = await res.text().catch(() => '');
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          if (res.ok) {
            throw new HttpError(502, `${label}: invalid JSON response`);
          }
          data = { message: redactWith(text, redact) };
        }
      }
    }
    return { status: res.status, ok: res.ok, data };
  }

  async _revokeInstallationToken(token) {
    if (!token) return null;
    try {
      const res = await this._githubJson('DELETE', '/installation/token', {
        token,
        label: 'DELETE /installation/token',
        redact: [token],
      });
      if (res.status !== 204) {
        return `failed to revoke ephemeral installation token (HTTP ${res.status})`;
      }
      return null;
    } catch (err) {
      return `failed to revoke ephemeral installation token: ${redactWith(err?.message || 'error', [token])}`;
    }
  }

  async _listAllInstallations(jwt, secretsSeen) {
    const out = [];
    for (let page = 1; page <= MAX_INSTALL_PAGES; page++) {
      const res = await this._githubJson(
        'GET',
        `/app/installations?per_page=${PAGE_SIZE}&page=${page}`,
        { token: jwt, label: 'GET /app/installations', redact: secretsSeen },
      );
      if (res.status !== 200 || !Array.isArray(res.data)) {
        throw new HttpError(502, `GET /app/installations failed (HTTP ${res.status})`);
      }
      for (const item of res.data) {
        if (isPlainObject(item)) out.push(item);
      }
      if (res.data.length < PAGE_SIZE) return out;
      if (page === MAX_INSTALL_PAGES) {
        throw new HttpError(502, `GET /app/installations exceeded ${MAX_INSTALL_PAGES} pages`);
      }
    }
    return out;
  }

  async _listAllInstallationRepos(instToken, secretsSeen) {
    const reposLower = [];
    const seen = new Set();
    let totalCount = null;
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const res = await this._githubJson(
        'GET',
        `/installation/repositories?per_page=${PAGE_SIZE}&page=${page}`,
        { token: instToken, label: 'GET /installation/repositories', redact: secretsSeen },
      );
      if (res.status !== 200 || !isPlainObject(res.data)) {
        throw new Error(`installation repositories page ${page} failed (HTTP ${res.status})`);
      }
      if (!Array.isArray(res.data.repositories)) {
        throw new Error(`installation repositories page ${page} returned invalid payload`);
      }
      if ('total_count' in res.data) {
        const tc = res.data.total_count;
        if (typeof tc !== 'number' || !Number.isInteger(tc) || tc < 0) {
          throw new Error(`installation repositories page ${page} returned invalid total_count`);
        }
        totalCount = tc;
      }
      const batch = res.data.repositories;
      for (const item of batch) {
        if (!isPlainObject(item) || typeof item.full_name !== 'string') {
          throw new Error(`installation repositories page ${page} had invalid repo entry`);
        }
        const cleaned = item.full_name.trim();
        if (!cleaned || !REPO_RE.test(cleaned)) {
          throw new Error(`installation repositories page ${page} had invalid repo name`);
        }
        const [, repoPart] = cleaned.split('/');
        if (repoPart === '.' || repoPart === '..') {
          throw new Error(`installation repositories page ${page} had invalid repo name`);
        }
        const lower = cleaned.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          reposLower.push(lower);
        }
      }
      if (batch.length === 0) break;
      if (totalCount !== null && reposLower.length >= totalCount) break;
      if (batch.length < PAGE_SIZE) {
        if (totalCount !== null && reposLower.length < totalCount) {
          throw new Error(
            `installation repository listing incomplete (${reposLower.length} of ${totalCount})`,
          );
        }
        break;
      }
      if (page === MAX_REPO_PAGES) {
        throw new Error(
          `installation repository listing exceeded ${MAX_REPO_PAGES} pages (truncated)`,
        );
      }
    }
    if (totalCount !== null && reposLower.length < totalCount) {
      throw new Error(
        `installation repository listing incomplete (${reposLower.length} of ${totalCount})`,
      );
    }
    return reposLower.sort();
  }

  async _verifyInstallationLive({ org, appId, installationId, privateKeyPem, expectedRepos }) {
    const contractApp = CONTRACT.apps['control-api'];
    const secretsSeen = [privateKeyPem];
    const drift = {
      checked: true,
      ok: false,
      appId: String(appId),
      appSlug: null,
      installationId: String(installationId),
      repositorySelection: null,
      suspended: false,
      expectedRepos,
      actualRepos: [],
      missingRepos: [],
      extraRepos: [],
      missingPermissions: {},
      insufficientPermissions: {},
      forbiddenPermissions: {},
      excessPermissions: {},
      errors: [],
      revokeFailed: false,
      fixUrls: {
        installationSettings: `${this.webBase}/organizations/${org}/settings/installations/${installationId}`,
        permissionsSettings: null,
      },
    };

    let jwt;
    try {
      jwt = appJwt({ appId: String(appId), privateKeyPem, now: this.now });
    } catch (err) {
      drift.errors.push(
        `failed to sign App JWT: ${redactWith(err?.message || 'error', secretsSeen)}`,
      );
      return drift;
    }
    secretsSeen.push(jwt);

    let appRes;
    try {
      appRes = await this._githubJson('GET', '/app', {
        token: jwt,
        label: 'GET /app',
        redact: secretsSeen,
      });
    } catch (err) {
      drift.errors.push(redactWith(err?.message || 'GET /app failed', secretsSeen));
      return drift;
    }
    if (appRes.status !== 200 || !isPlainObject(appRes.data)) {
      drift.errors.push(`GET /app failed (HTTP ${appRes.status})`);
      return drift;
    }
    const returnedId = appRes.data.id;
    if (
      typeof returnedId !== 'number' ||
      !Number.isInteger(returnedId) ||
      String(returnedId) !== String(appId)
    ) {
      drift.errors.push(`GET /app returned id '${String(returnedId)}', expected '${appId}'`);
      return drift;
    }
    if (typeof appRes.data.slug === 'string' && SLUG_RE.test(appRes.data.slug)) {
      drift.appSlug = appRes.data.slug;
      drift.fixUrls.permissionsSettings = `${this.webBase}/organizations/${org}/settings/apps/${appRes.data.slug}/permissions`;
    }

    let instRes;
    try {
      instRes = await this._githubJson('GET', `/app/installations/${installationId}`, {
        token: jwt,
        label: `GET /app/installations/${installationId}`,
        redact: secretsSeen,
      });
    } catch (err) {
      drift.errors.push(redactWith(err?.message || 'GET installation failed', secretsSeen));
      return drift;
    }
    if (instRes.status !== 200 || !isPlainObject(instRes.data)) {
      drift.errors.push(`GET /app/installations/${installationId} failed (HTTP ${instRes.status})`);
      return drift;
    }

    const accountLogin = accountLoginOf(instRes.data);
    if (!accountLogin || accountLogin.toLowerCase() !== org.toLowerCase()) {
      drift.fixUrls.installationSettings = null;
      drift.errors.push(
        `installation ${installationId} belongs to org '${accountLogin || 'unknown'}', expected '${org}'`,
      );
      return drift;
    }

    if (instRes.data.suspended_at) {
      drift.suspended = true;
      drift.errors.push(`installation ${installationId} is suspended`);
    }

    const selection = instRes.data.repository_selection ?? null;
    drift.repositorySelection = selection;
    if (selection !== contractApp.repositorySelection) {
      drift.errors.push(
        `repository_selection is '${selection || 'unknown'}', expected '${contractApp.repositorySelection}'`,
      );
    }

    const permEval = evaluateContractPermissions(instRes.data.permissions, contractApp);
    drift.missingPermissions = permEval.missingPermissions;
    drift.insufficientPermissions = permEval.insufficientPermissions;
    drift.forbiddenPermissions = permEval.forbiddenPermissions;
    drift.excessPermissions = permEval.excessPermissions;
    drift.errors.push(...permEval.errors);

    let tokRes;
    try {
      tokRes = await this._githubJson(
        'POST',
        `/app/installations/${installationId}/access_tokens`,
        {
          token: jwt,
          body: {},
          label: `POST /app/installations/${installationId}/access_tokens`,
          redact: secretsSeen,
        },
      );
    } catch (err) {
      drift.errors.push(redactWith(err?.message || 'token mint failed', secretsSeen));
      return drift;
    }
    if (
      tokRes.status !== 201 ||
      !isPlainObject(tokRes.data) ||
      typeof tokRes.data.token !== 'string' ||
      !tokRes.data.token
    ) {
      drift.errors.push(
        `POST /app/installations/${installationId}/access_tokens failed (HTTP ${tokRes.status})`,
      );
      return drift;
    }

    const instToken = tokRes.data.token;
    secretsSeen.push(instToken);
    try {
      const actualLower = await this._listAllInstallationRepos(instToken, secretsSeen);
      drift.actualRepos = actualLower;
      const expectedLower = new Set(expectedRepos.map((r) => r.toLowerCase()));
      const actualSet = new Set(actualLower);
      drift.missingRepos = [...expectedLower].filter((r) => !actualSet.has(r)).sort();
      drift.extraRepos = [...actualSet].filter((r) => !expectedLower.has(r)).sort();
    } catch (err) {
      drift.errors.push(redactWith(err?.message || 'repo listing failed', secretsSeen));
    } finally {
      const revokeErr = await this._revokeInstallationToken(instToken);
      if (revokeErr) {
        drift.revokeFailed = true;
        drift.errors.push(redactWith(revokeErr, secretsSeen));
      }
    }

    drift.errors = drift.errors.map((e) => redactWith(e, secretsSeen));
    drift.ok =
      drift.errors.length === 0 &&
      !drift.suspended &&
      drift.repositorySelection === contractApp.repositorySelection &&
      Object.keys(drift.missingPermissions).length === 0 &&
      Object.keys(drift.insufficientPermissions).length === 0 &&
      Object.keys(drift.forbiddenPermissions).length === 0 &&
      Object.keys(drift.excessPermissions).length === 0 &&
      drift.missingRepos.length === 0 &&
      drift.extraRepos.length === 0;

    return drift;
  }

  _buildCliFallback(org, expectedRepos) {
    const fleet = this.fleetRepo || `${org || '<org>'}/<fleet-repo>`;
    const contentArgs = expectedRepos
      .filter((r) => r.toLowerCase() !== fleet.toLowerCase())
      .map((r) => `--content-repo ${r}`)
      .join(' ');
    const checkCmd = [
      `tools/customer/github-apps.py ${fleet} --inputs fleet-inputs.json --check`,
      contentArgs,
      '--only control-api',
    ]
      .filter(Boolean)
      .join(' ');
    const ghCmd = `gh api orgs/${org || '<org>'}/installations --jq '.installations[] | "\\(.app_slug) \\(.repository_selection) https://github.com/organizations/${org || '<org>'}/settings/installations/\\(.id)"'`;
    return { checkCommand: checkCmd, ghApiCommand: ghCmd };
  }

  _buildEnterpriseManifest(org) {
    const contractApp = CONTRACT.apps['control-api'];
    const cleanOrg = org || '<org>';
    return {
      name: `${cleanOrg} Axle Control API`.slice(0, 34),
      url: this.fleetRepo ? `${this.webBase}/${this.fleetRepo}` : this.webBase,
      public: false,
      default_permissions: { ...contractApp.requiredPermissions },
      default_events: [],
      hook_attributes: {
        url: this.fleetRepo ? `${this.webBase}/${this.fleetRepo}` : this.webBase,
        active: false,
      },
    };
  }

  _buildTokenPolicySummary() {
    return {
      model: 'two-app-deployment',
      writerApp: 'control-api',
      readerApp: 'argocd',
      consumers: [
        {
          component: 'Control API',
          scope: 'Fleet PRs, merge checks, release workflow dispatches',
          credential: 'In-process App JWT → short-lived installation token',
        },
        {
          component: 'MCP Axle (`repos_*`)',
          scope: 'Scoped repository reads/PRs via Control API',
          credential: 'Delegated through Control API (no raw App key)',
        },
        {
          component: 'Coding agents (`agent_git_token`)',
          scope: 'Branch-scoped push tokens via Control API',
          credential: 'Short-lived scoped token brokered on demand',
        },
        {
          component: 'GitHub Actions (`workflow-token`)',
          scope: 'OIDC → scoped `contents: write` grant exchange (opt-in)',
          credential: 'Short-lived installation token (revoked on audit failure)',
        },
        {
          component: 'Argo CD',
          scope: 'Fleet repo read-only (`contents: read`, `metadata: read`)',
          credential: 'Separate `argocd` App in admin vault',
        },
      ],
    };
  }

  async _loadRecentMints() {
    if (!this.audit || typeof this.audit.list !== 'function') return [];
    try {
      const rows = await this.audit.list(this.hubSlug, {
        limit: 20,
        eventPrefix: 'github.',
      });
      if (!Array.isArray(rows)) return [];
      return rows.slice(0, 20).map((row) => ({
        at: row?.at || row?.createdAt || null,
        event: String(row?.event || ''),
        actor: String(row?.actor || ''),
        subject: String(row?.subject || ''),
        data: safeAuditData(row?.data),
      }));
    } catch {
      return [];
    }
  }

  /** Status + contract + drift (zero outbound GitHub calls when `!this.enabled`). */
  async getStatus(principal) {
    this._assertHubAdmin(principal);
    const org = this._defaultOrg();
    const expectedRepos = this._expectedReposFor(org);
    const [appIdMeta, privateKeyMeta, installIdMeta, clientIdMeta, webhookMeta, recentMints] =
      await Promise.all([
        this._safeGetMeta(DEPLOYMENT_APP_SECRETS.appId),
        this._safeGetMeta(DEPLOYMENT_APP_SECRETS.privateKey),
        this._safeGetMeta(DEPLOYMENT_APP_SECRETS.installId),
        this._safeGetMeta(DEPLOYMENT_APP_SECRETS.clientId),
        this._safeGetMeta(DEPLOYMENT_APP_SECRETS.webhookSecret),
        this._loadRecentMints(),
      ]);

    const cfgGh = this.config?.github || {};
    const pending = this._getPendingHandoff(principal);
    const labelAppId = String(appIdMeta?.labels?.['axle-app-id'] || '').trim();
    const labelSlug = String(appIdMeta?.labels?.['axle-app-slug'] || '')
      .trim()
      .toLowerCase();
    const labelInstallId = String(installIdMeta?.labels?.['axle-install-id'] || '').trim();

    const appId =
      (NUMERIC_ID_RE.test(labelAppId) ? labelAppId : null) ||
      (NUMERIC_ID_RE.test(String(cfgGh.appId || '')) ? String(cfgGh.appId) : null);
    let appSlug =
      (SLUG_RE.test(labelSlug) ? labelSlug : null) ||
      (SLUG_RE.test(String(cfgGh.appSlug || '')) ? String(cfgGh.appSlug) : null);
    const installationId =
      (NUMERIC_ID_RE.test(labelInstallId) ? labelInstallId : null) ||
      (NUMERIC_ID_RE.test(String(cfgGh.installationId || ''))
        ? String(cfgGh.installationId)
        : null);

    let drift = {
      checked: false,
      reason: this.enabled ? 'credentials_unavailable' : 'disabled',
      ok: null,
      errors: [],
      fixUrls: {},
    };

    const hasLiveEnv =
      NUMERIC_ID_RE.test(String(cfgGh.appId || '')) &&
      NUMERIC_ID_RE.test(String(cfgGh.installationId || '')) &&
      isValidPemPrivateKey(String(cfgGh.privateKeyPem || ''));

    if (this.enabled && hasLiveEnv && org) {
      drift = await this._verifyInstallationLive({
        org,
        appId: String(cfgGh.appId),
        installationId: String(cfgGh.installationId),
        privateKeyPem: String(cfgGh.privateKeyPem),
        expectedRepos,
      });
      if (drift.appSlug) appSlug = drift.appSlug;
    }

    const hasAppCreds = Boolean((appIdMeta && privateKeyMeta) || pending || hasLiveEnv);
    const hasInstallId = Boolean(installIdMeta || hasLiveEnv);
    let step = 'not-started';
    if (drift.checked) step = drift.ok ? 'ready' : 'drift';
    else if (hasInstallId) step = 'installed';
    else if (hasAppCreds) step = 'app-created';

    const pendingSummary = pending
      ? {
          appId: pending.appId,
          appSlug: pending.appSlug,
          org: pending.org,
          htmlUrl: `${this.webBase}/apps/${pending.appSlug}`,
          installUrl: `${this.webBase}/apps/${pending.appSlug}/installations/new`,
          permissionsUrl: `${this.webBase}/organizations/${pending.org}/settings/apps/${pending.appSlug}/permissions`,
          expiresAt: new Date(pending.expiresAt).toISOString(),
        }
      : null;

    return {
      enabled: this.enabled,
      secretsConfigured: Boolean(this.secretStore),
      org,
      fleetRepo: this.fleetRepo,
      expectedRepos,
      contract: {
        schemaVersion: CONTRACT.schemaVersion,
        argocd: CONTRACT.apps.argocd,
        controlApi: CONTRACT.apps['control-api'],
      },
      step,
      pending: pendingSummary,
      secrets: {
        appId: secretSummary(DEPLOYMENT_APP_SECRETS.appId, appIdMeta),
        privateKey: secretSummary(DEPLOYMENT_APP_SECRETS.privateKey, privateKeyMeta),
        installId: secretSummary(DEPLOYMENT_APP_SECRETS.installId, installIdMeta),
        clientId: secretSummary(DEPLOYMENT_APP_SECRETS.clientId, clientIdMeta),
        webhookSecret: secretSummary(DEPLOYMENT_APP_SECRETS.webhookSecret, webhookMeta),
      },
      app: {
        id: appId,
        slug: appSlug,
        htmlUrl: appSlug ? `${this.webBase}/apps/${appSlug}` : null,
        installUrl: appSlug ? `${this.webBase}/apps/${appSlug}/installations/new` : null,
        permissionsUrl:
          appSlug && org
            ? `${this.webBase}/organizations/${org}/settings/apps/${appSlug}/permissions`
            : null,
        installationSettingsUrl:
          installationId && org && (!drift.checked || drift.fixUrls?.installationSettings)
            ? `${this.webBase}/organizations/${org}/settings/installations/${installationId}`
            : null,
        installationId,
      },
      drift,
      tokenPolicy: this._buildTokenPolicySummary(),
      recentMints,
      cliFallback: this._buildCliFallback(org, expectedRepos),
      enterpriseManifest: this._buildEnterpriseManifest(org),
    };
  }

  /**
   * Convert a GitHub App manifest code and stage the full credential set in memory
   * until `discoverInstallation` verifies the installation against the contract.
   * Never writes partial credentials to the live `platform--control-api--*` secrets.
   */
  async convertManifest(principal, body) {
    this._assertEnabled();
    this._assertHubAdmin(principal);
    this._requireSecretStore();
    if (!isPlainObject(body)) throw new HttpError(400, 'request body must be an object');
    assertAllowedKeys(body, new Set(['code', 'org']), 'body');

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!CODE_RE.test(code)) throw new HttpError(400, 'invalid manifest conversion code');
    const org = typeof body.org === 'string' ? body.org.trim() : this._defaultOrg();
    if (!ORG_RE.test(org)) throw new HttpError(400, 'valid GitHub organization is required');

    const conv = await this._githubJson(
      'POST',
      `/app-manifests/${encodeURIComponent(code)}/conversions`,
      { label: 'POST /app-manifests/{code}/conversions', redact: [code] },
    );
    if (conv.status !== 201 || !isPlainObject(conv.data)) {
      throw new HttpError(502, `GitHub App manifest conversion failed (HTTP ${conv.status})`);
    }
    const appId = conv.data.id;
    const appSlug = typeof conv.data.slug === 'string' ? conv.data.slug.trim() : '';
    const pem = typeof conv.data.pem === 'string' ? conv.data.pem : '';
    const clientId = typeof conv.data.client_id === 'string' ? conv.data.client_id.trim() : '';
    const webhookSecret =
      typeof conv.data.webhook_secret === 'string' ? conv.data.webhook_secret : '';

    if (typeof appId !== 'number' || !Number.isInteger(appId) || appId <= 0) {
      throw new HttpError(502, 'GitHub App manifest conversion returned invalid app id');
    }
    if (!SLUG_RE.test(appSlug)) {
      throw new HttpError(502, 'GitHub App manifest conversion returned invalid app slug');
    }
    if (!isValidPemPrivateKey(pem)) {
      throw new HttpError(502, 'GitHub App manifest conversion returned invalid private key');
    }

    // Stage the full credential set in memory until discoverInstallation verifies contract
    // compliance, so a live Control API never sees mismatched App ID/key and Install ID.
    this.pendingHandoff = {
      appId: String(appId),
      appSlug: appSlug.toLowerCase(),
      org,
      privateKeyPem: pem,
      clientId,
      webhookSecret,
      actor: actorOf(principal),
      expiresAt: this.now() + PENDING_HANDOFF_TTL_MS,
    };

    await this._audit('github.deployment_app.converted', principal, appSlug, {
      org,
      appId: String(appId),
      appSlug,
      staged: true,
    });

    return {
      appId: String(appId),
      appSlug,
      htmlUrl: `${this.webBase}/apps/${appSlug}`,
      installUrl: `${this.webBase}/apps/${appSlug}/installations/new`,
      permissionsUrl: `${this.webBase}/organizations/${org}/settings/apps/${appSlug}/permissions`,
      secretsWritten: [],
      staged: true,
    };
  }

  /** Discover installation matching `org`, verify contract compliance, then persist INSTALL_ID. */
  async discoverInstallation(principal, body = {}) {
    this._assertEnabled();
    this._assertHubAdmin(principal);
    this._requireSecretStore();
    if (!isPlainObject(body)) throw new HttpError(400, 'request body must be an object');
    assertAllowedKeys(body, new Set(['org', 'expectedRepos']), 'body');

    const org =
      typeof body.org === 'string' && body.org.trim() ? body.org.trim() : this._defaultOrg();
    if (!ORG_RE.test(org)) throw new HttpError(400, 'valid GitHub organization is required');

    let overrideRepos = null;
    if (body.expectedRepos !== undefined) {
      if (!Array.isArray(body.expectedRepos)) {
        throw new HttpError(400, 'expectedRepos must be an array of <org>/<repo>');
      }
      overrideRepos = body.expectedRepos;
    }
    const expectedRepos = this._expectedReposFor(org, overrideRepos);
    if (expectedRepos.length === 0) {
      throw new HttpError(400, 'at least one expected repository is required');
    }

    const pending = this._getPendingHandoff(principal);
    const cfgGh = this.config?.github || {};
    const appId = pending?.appId || String(cfgGh.appId || '');
    const privateKeyPem = pending?.privateKeyPem || String(cfgGh.privateKeyPem || '');
    if (!NUMERIC_ID_RE.test(appId) || !isValidPemPrivateKey(privateKeyPem)) {
      throw new HttpError(409, 'deployment GitHub App credentials are not available yet');
    }

    const jwt = appJwt({ appId, privateKeyPem, now: this.now });
    const installs = await this._listAllInstallations(jwt, [privateKeyPem, jwt]);
    const matching = installs.filter(
      (item) => (accountLoginOf(item) || '').toLowerCase() === org.toLowerCase(),
    );
    if (matching.length === 0) {
      throw new HttpError(404, `no GitHub App installation found for org ${org}`);
    }
    const installId = String(matching[0].id || '');
    if (!NUMERIC_ID_RE.test(installId)) {
      throw new HttpError(502, 'GitHub returned an invalid installation id');
    }

    const drift = await this._verifyInstallationLive({
      org,
      appId,
      installationId: installId,
      privateKeyPem,
      expectedRepos,
    });
    if (drift.revokeFailed) {
      throw new HttpError(502, 'failed to revoke ephemeral installation verification token');
    }
    if (!drift.ok) {
      const err = new HttpError(
        409,
        'GitHub App installation does not match the canonical contract',
      );
      err.body = { error: err.message, drift, fixUrls: drift.fixUrls };
      throw err;
    }

    const labels = {
      'axle-managed-by': 'control-api',
      'axle-app-id': appId,
      'axle-install-id': installId,
      ...(drift.appSlug ? { 'axle-app-slug': drift.appSlug.toLowerCase() } : {}),
    };
    // Cloud secret stores (GCP Secret Manager / Azure Key Vault) do not expose cross-secret
    // transactions; write INSTALL_ID last as the activation barrier.
    const secretsWritten = [];
    if (pending) {
      secretsWritten.push(
        await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.privateKey, privateKeyPem, labels),
        await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.appId, appId, labels),
      );
      if (pending.clientId) {
        secretsWritten.push(
          await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.clientId, pending.clientId, labels),
        );
      }
      if (pending.webhookSecret) {
        secretsWritten.push(
          await this._writeAllowedSecret(
            DEPLOYMENT_APP_SECRETS.webhookSecret,
            pending.webhookSecret,
            labels,
          ),
        );
      }
      secretsWritten.push(
        await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.installId, installId, labels),
      );
      this.pendingHandoff = null;
    } else {
      secretsWritten.push(
        await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.installId, installId, labels),
      );
    }

    await this._audit('github.deployment_app.installed', principal, drift.appSlug || appId, {
      org,
      appId,
      installationId: installId,
      repositoryCount: drift.actualRepos.length,
      secretCount: secretsWritten.length,
    });

    return {
      appId,
      appSlug: drift.appSlug,
      installationId: installId,
      repositorySelection: drift.repositorySelection,
      repositories: drift.actualRepos,
      secretsWritten,
      drift,
    };
  }

  /** Enterprise IT manual import: validates live against GitHub before persisting any secret. */
  async importCredentials(principal, body) {
    this._assertEnabled();
    this._assertHubAdmin(principal);
    this._requireSecretStore();
    if (!isPlainObject(body)) throw new HttpError(400, 'request body must be an object');
    assertAllowedKeys(
      body,
      new Set(['org', 'appId', 'installationId', 'privateKeyPem', 'expectedRepos']),
      'body',
    );

    const org =
      typeof body.org === 'string' && body.org.trim() ? body.org.trim() : this._defaultOrg();
    if (!ORG_RE.test(org)) throw new HttpError(400, 'valid GitHub organization is required');
    const appId =
      typeof body.appId === 'string' ? body.appId.trim() : String(body.appId || '').trim();
    if (!NUMERIC_ID_RE.test(appId)) throw new HttpError(400, 'appId must be a numeric string');
    const installationId =
      typeof body.installationId === 'string'
        ? body.installationId.trim()
        : String(body.installationId || '').trim();
    if (!NUMERIC_ID_RE.test(installationId)) {
      throw new HttpError(400, 'installationId must be a numeric string');
    }
    const privateKeyPem = typeof body.privateKeyPem === 'string' ? body.privateKeyPem : '';
    if (!isValidPemPrivateKey(privateKeyPem)) {
      throw new HttpError(400, 'privateKeyPem must be a valid PEM private key');
    }

    let overrideRepos = null;
    if (body.expectedRepos !== undefined) {
      if (!Array.isArray(body.expectedRepos)) {
        throw new HttpError(400, 'expectedRepos must be an array of <org>/<repo>');
      }
      overrideRepos = body.expectedRepos;
    }
    const expectedRepos = this._expectedReposFor(org, overrideRepos);
    if (expectedRepos.length === 0) {
      throw new HttpError(400, 'at least one expected repository is required');
    }

    const drift = await this._verifyInstallationLive({
      org,
      appId,
      installationId,
      privateKeyPem,
      expectedRepos,
    });
    if (drift.revokeFailed) {
      throw new HttpError(502, 'failed to revoke ephemeral installation verification token');
    }
    if (!drift.ok) {
      const err = new HttpError(
        409,
        'imported GitHub App credentials do not match the canonical contract',
      );
      err.body = { error: err.message, drift, fixUrls: drift.fixUrls };
      throw err;
    }

    const labels = {
      'axle-managed-by': 'control-api',
      'axle-app-id': appId,
      'axle-install-id': installationId,
      ...(drift.appSlug ? { 'axle-app-slug': drift.appSlug.toLowerCase() } : {}),
    };
    // Write INSTALL_ID last as the activation barrier (no cross-secret tx in GCP/Azure vaults).
    const secretsWritten = [
      await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.privateKey, privateKeyPem, labels),
      await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.appId, appId, labels),
      await this._writeAllowedSecret(DEPLOYMENT_APP_SECRETS.installId, installationId, labels),
    ];
    this.pendingHandoff = null;

    await this._audit('github.deployment_app.imported', principal, drift.appSlug || appId, {
      org,
      appId,
      installationId,
      repositoryCount: drift.actualRepos.length,
    });

    return {
      appId,
      appSlug: drift.appSlug,
      installationId,
      repositorySelection: drift.repositorySelection,
      repositories: drift.actualRepos,
      secretsWritten,
      drift,
    };
  }
}
