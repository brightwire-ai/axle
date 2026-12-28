// #2607: 1-click GitHub App Manifest wizard backend for Azure publish runner onboarding.
// Converts the short-lived GitHub App manifest code server-side, discovers the installed
// App installation ID via an RS256 App JWT, and writes ONLY the three strictly allowlisted
// `platform--publish-runner--*` secrets directly into the configured secret store (Azure Key
// Vault translates logical underscores to hyphens automatically via src/cloud/names.js).
//
// Security invariants:
// - Hub-realm `hub-admin` human sessions only (403 for service tokens, agents, spoke-admins).
// - Strict allowlist: ONLY `platform--publish-runner--GITHUB_APP_{ID,PRIVATE_KEY,INSTALL_ID}`.
// - Never returns, logs, or audits `pem`, `client_secret`, `webhook_secret`, `code`, or JWTs.
// - Redirect responses from GitHub API are refused fail-closed.
// - `getStatus` reads metadata only (never secret payloads).

import { actorOf } from './auth.js';
import { keyVaultSecretName } from './cloud/names.js';
import { appJwt } from './github.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { BUILTIN_DENY, labelSafe } from './secrets.js';

export const PUBLISH_RUNNER_SECRET_PREFIX = 'platform--publish-runner--';

export const PUBLISH_RUNNER_SECRETS = Object.freeze({
  appId: 'platform--publish-runner--GITHUB_APP_ID',
  privateKey: 'platform--publish-runner--GITHUB_APP_PRIVATE_KEY',
  installId: 'platform--publish-runner--GITHUB_APP_INSTALL_ID',
});

export const ALLOWED_PUBLISH_RUNNER_SECRETS = Object.freeze(
  new Set(Object.values(PUBLISH_RUNNER_SECRETS)),
);

const DEFAULT_GITHUB_API = 'https://api.github.com';
const CODE_RE = /^[A-Za-z0-9._-]{8,256}$/;
const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const NUMERIC_ID_RE = /^[1-9][0-9]{0,19}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const SCOPES = new Set(['repo', 'org']);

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

/**
 * Enforce strict allowlist for publish-runner secret writes.
 * Rejects BUILTIN_DENY prefixes, any prefix outside `platform--publish-runner--`,
 * and any key outside the exact three GitHub App secrets.
 */
export function assertAllowedPublishRunnerSecretName(name) {
  const s = typeof name === 'string' ? name : '';
  if (!s || BUILTIN_DENY.some((prefix) => s.startsWith(prefix))) {
    throw new HttpError(403, 'secret name is not allowlisted for publish-runner onboarding');
  }
  if (!s.startsWith(PUBLISH_RUNNER_SECRET_PREFIX) || !ALLOWED_PUBLISH_RUNNER_SECRETS.has(s)) {
    throw new HttpError(403, 'secret name is not allowlisted for publish-runner onboarding');
  }
  return s;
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

function deriveDefaultOrg(fleetRepo) {
  const raw = String(fleetRepo || '').trim();
  const slash = raw.indexOf('/');
  if (slash <= 0) return '';
  const org = raw.slice(0, slash).trim();
  return ORG_RE.test(org) ? org : '';
}

function secretSummary(logicalName, meta) {
  const present = Boolean(meta);
  return {
    logicalName,
    keyVaultName: keyVaultSecretName(logicalName),
    present,
    updatedAt: meta?.createTime || null,
  };
}

export class PublishRunnerAppService {
  constructor({
    secretStore = null,
    config = {},
    fleetRepo = '',
    audit = null,
    hubSlug = 'hub',
    fetchImpl = fetch,
    now = Date.now,
    apiBase = DEFAULT_GITHUB_API,
  } = {}) {
    this.secretStore = secretStore;
    this.config = config;
    this.fleetRepo = fleetRepo || '';
    this.audit = audit;
    this.hubSlug = hubSlug || 'hub';
    this.fetch = fetchImpl;
    this.now = now;
    this.apiBase = String(apiBase || DEFAULT_GITHUB_API).replace(/\/+$/, '');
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
      log.warn('publish-runner status: metadata read failed', {
        name: logicalName,
        error: err?.message || 'unknown',
      });
      return null;
    }
  }

  async _writeAllowedSecret(logicalName, value, labels) {
    assertAllowedPublishRunnerSecretName(logicalName);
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
      data,
    });
  }

  async _readSecretValue(logicalName) {
    assertAllowedPublishRunnerSecretName(logicalName);
    if (typeof this.secretStore.accessManagedSecretValue === 'function') {
      return this.secretStore.accessManagedSecretValue(logicalName);
    }
    throw new HttpError(503, 'secret store does not support reading managed secrets');
  }

  /** Read-only metadata status for `/admin/github` wizard. Never reads secret payloads. */
  async getStatus(principal) {
    this._assertHubAdmin(principal);

    const [appIdMeta, privateKeyMeta, installIdMeta] = await Promise.all([
      this._safeGetMeta(PUBLISH_RUNNER_SECRETS.appId),
      this._safeGetMeta(PUBLISH_RUNNER_SECRETS.privateKey),
      this._safeGetMeta(PUBLISH_RUNNER_SECRETS.installId),
    ]);

    const appIdLabel = String(appIdMeta?.labels?.['axle-app-id'] || '').trim();
    const appSlugLabel = String(appIdMeta?.labels?.['axle-app-slug'] || '')
      .trim()
      .toLowerCase();
    const installIdLabel = String(installIdMeta?.labels?.['axle-install-id'] || '').trim();

    const appId = NUMERIC_ID_RE.test(appIdLabel) ? appIdLabel : null;
    const appSlug = SLUG_RE.test(appSlugLabel) ? appSlugLabel : null;
    const installationId = NUMERIC_ID_RE.test(installIdLabel) ? installIdLabel : null;
    const htmlUrl = appSlug ? `https://github.com/apps/${appSlug}` : null;
    const installUrl = appSlug ? `https://github.com/apps/${appSlug}/installations/new` : null;

    const configuredPublishRunner = String(this.config?.cloud?.azure?.publishRunner || '').trim();
    const hasAppCreds = Boolean(appIdMeta && privateKeyMeta);
    const hasAllSecrets = hasAppCreds && Boolean(installIdMeta);

    let step = 'not-started';
    if (hasAllSecrets && configuredPublishRunner) step = 'ready';
    else if (hasAllSecrets) step = 'installed';
    else if (hasAppCreds) step = 'app-created';

    return {
      cloudProvider: String(this.config?.cloud?.provider || 'gcp'),
      secretsConfigured: Boolean(this.secretStore),
      fleetConfigured: Boolean(this.fleetRepo),
      configuredPublishRunner,
      defaultOrg: deriveDefaultOrg(this.fleetRepo),
      step,
      secrets: {
        appId: secretSummary(PUBLISH_RUNNER_SECRETS.appId, appIdMeta),
        privateKey: secretSummary(PUBLISH_RUNNER_SECRETS.privateKey, privateKeyMeta),
        installId: secretSummary(PUBLISH_RUNNER_SECRETS.installId, installIdMeta),
      },
      app: {
        id: appId,
        slug: appSlug,
        htmlUrl,
        installUrl,
        installationId,
      },
    };
  }

  /**
   * Convert a GitHub App Manifest `code` server-side and write App ID + private key
   * directly into the configured secret store under `platform--publish-runner--*`.
   * Private key PEM, client secret, webhook secret, and `code` never leave this method.
   */
  async convertManifest(principal, body) {
    this._assertHubAdmin(principal);
    this._requireSecretStore();

    if (!isPlainObject(body)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    assertAllowedKeys(body, new Set(['code', 'org', 'scope']), 'body');

    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!CODE_RE.test(code)) {
      throw new HttpError(400, 'invalid or missing manifest conversion code');
    }
    let org = '';
    if (body.org !== undefined && body.org !== '') {
      if (typeof body.org !== 'string' || !ORG_RE.test(body.org.trim())) {
        throw new HttpError(400, 'invalid GitHub organization name');
      }
      org = body.org.trim();
    }
    let scope = 'repo';
    if (body.scope !== undefined) {
      if (typeof body.scope !== 'string' || !SCOPES.has(body.scope)) {
        throw new HttpError(400, 'scope must be repo or org');
      }
      scope = body.scope;
    }

    const res = await this.fetch(
      `${this.apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`,
      {
        method: 'POST',
        redirect: 'manual',
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'axle-control-api',
        },
      },
    );
    rejectRedirect(res, 'github app manifest conversion');

    if (!res.ok) {
      await this._audit('publish_runner_app.convert_failed', principal, 'publish-runner-app', {
        appId: null,
        appSlug: null,
        installationId: null,
        org: org || null,
        scope,
        status: res.status,
        outcome: 'failed',
      });
      const status = res.status === 404 || res.status === 422 ? 422 : 502;
      throw new HttpError(
        status,
        status === 422
          ? 'GitHub rejected or expired the app manifest code; restart the wizard'
          : `GitHub manifest conversion failed (HTTP ${res.status})`,
      );
    }

    let payload;
    try {
      payload = await res.json();
    } catch {
      throw new HttpError(502, 'GitHub manifest conversion returned invalid JSON');
    }

    const appId = String(payload?.id ?? '').trim();
    const appSlug = String(payload?.slug ?? '')
      .trim()
      .toLowerCase();
    const pem = payload?.pem;

    if (!NUMERIC_ID_RE.test(appId) || !SLUG_RE.test(appSlug) || !isValidPemPrivateKey(pem)) {
      await this._audit('publish_runner_app.convert_failed', principal, 'publish-runner-app', {
        appId: NUMERIC_ID_RE.test(appId) ? appId : null,
        appSlug: SLUG_RE.test(appSlug) ? appSlug : null,
        installationId: null,
        reason: 'invalid_conversion_payload',
        outcome: 'failed',
      });
      throw new HttpError(
        502,
        'GitHub manifest conversion response was missing required app fields',
      );
    }

    const htmlUrl = `https://github.com/apps/${appSlug}`;
    const installUrl = `https://github.com/apps/${appSlug}/installations/new`;
    const baseLabels = {
      'axle-managed-by': 'control-api',
      'axle-kind': 'github-app-manifest',
      'axle-prefix': 'platform',
      'axle-component': 'publish-runner',
      'axle-app-id': appId,
      'axle-app-slug': appSlug,
      'axle-entered-by': labelSafe(principal.email || principal.subject),
    };

    const secretsWritten = [];
    try {
      secretsWritten.push(
        await this._writeAllowedSecret(PUBLISH_RUNNER_SECRETS.appId, appId, baseLabels),
      );
      secretsWritten.push(
        await this._writeAllowedSecret(PUBLISH_RUNNER_SECRETS.privateKey, pem, baseLabels),
      );
    } catch (err) {
      log.error('publish-runner convert: secret store write failed', {
        appId,
        appSlug,
        error: err?.message || 'unknown',
      });
      await this._audit('publish_runner_app.convert_failed', principal, `app:${appId}`, {
        appId,
        appSlug,
        installationId: null,
        reason: 'secret_write_failed',
        outcome: 'failed',
      });
      throw new HttpError(502, 'failed to persist publish-runner GitHub App credentials');
    }

    await this._audit('publish_runner_app.converted', principal, `app:${appId}`, {
      appId,
      appSlug,
      installationId: null,
      org: org || null,
      scope,
      secretsWritten,
      outcome: 'succeeded',
    });

    return {
      appId,
      appSlug,
      htmlUrl,
      installUrl,
      secretsWritten,
    };
  }

  /**
   * Call `GET /app/installations` using an RS256 App JWT minted from the stored App ID and
   * private key, verify the matching installation, and store its ID under
   * `platform--publish-runner--GITHUB_APP_INSTALL_ID`.
   */
  async discoverInstallation(principal, body = {}) {
    this._assertHubAdmin(principal);
    this._requireSecretStore();

    const input = body == null ? {} : body;
    if (!isPlainObject(input)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    assertAllowedKeys(input, new Set(['org', 'installationId']), 'body');

    let requestedOrg = '';
    if (input.org !== undefined && input.org !== '') {
      if (typeof input.org !== 'string' || !ORG_RE.test(input.org.trim())) {
        throw new HttpError(400, 'invalid GitHub organization name');
      }
      requestedOrg = input.org.trim().toLowerCase();
    }
    let requestedInstallId = '';
    if (input.installationId !== undefined && input.installationId !== '') {
      const candidate = String(input.installationId).trim();
      if (!NUMERIC_ID_RE.test(candidate)) {
        throw new HttpError(400, 'invalid GitHub App installationId');
      }
      requestedInstallId = candidate;
    }

    const [appIdMeta, rawAppId, rawPem] = await Promise.all([
      this._safeGetMeta(PUBLISH_RUNNER_SECRETS.appId),
      this._readSecretValue(PUBLISH_RUNNER_SECRETS.appId),
      this._readSecretValue(PUBLISH_RUNNER_SECRETS.privateKey),
    ]);

    const appId = String(rawAppId || '').trim();
    const privateKeyPem = String(rawPem || '').trim();
    if (!NUMERIC_ID_RE.test(appId) || !isValidPemPrivateKey(privateKeyPem)) {
      throw new HttpError(
        409,
        'publish-runner GitHub App credentials are not stored yet; create the App first',
      );
    }

    const appSlugLabel = String(appIdMeta?.labels?.['axle-app-slug'] || '')
      .trim()
      .toLowerCase();
    const appSlug = SLUG_RE.test(appSlugLabel) ? appSlugLabel : null;

    let jwt;
    try {
      jwt = appJwt({ appId, privateKeyPem, now: this.now });
    } catch {
      throw new HttpError(502, 'stored publish-runner private key could not sign a GitHub App JWT');
    }

    const res = await this.fetch(`${this.apiBase}/app/installations?per_page=100`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${jwt}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'axle-control-api',
      },
    });
    rejectRedirect(res, 'github app installations lookup');

    if (!res.ok) {
      await this._audit('publish_runner_app.discover_failed', principal, `app:${appId}`, {
        appId,
        appSlug,
        installationId: requestedInstallId || null,
        status: res.status,
        outcome: 'failed',
      });
      throw new HttpError(502, `GitHub installations lookup failed (HTTP ${res.status})`);
    }

    let installations;
    try {
      installations = await res.json();
    } catch {
      throw new HttpError(502, 'GitHub installations lookup returned invalid JSON');
    }
    if (!Array.isArray(installations) || installations.length === 0) {
      throw new HttpError(
        404,
        'no GitHub App installation found yet; install the App on your content repository first',
      );
    }

    let selected = null;
    if (requestedInstallId) {
      selected =
        installations.find((inst) => String(inst?.id ?? '') === requestedInstallId) || null;
      if (!selected) {
        throw new HttpError(
          404,
          `installation ${requestedInstallId} was not found on this GitHub App`,
        );
      }
    } else if (requestedOrg) {
      const matches = installations.filter(
        (inst) => String(inst?.account?.login || '').toLowerCase() === requestedOrg,
      );
      if (matches.length === 0) {
        throw new HttpError(
          404,
          `no installation found for organization ${requestedOrg}; install the App first`,
        );
      }
      if (matches.length > 1) {
        throw new HttpError(
          409,
          `multiple installations found for ${requestedOrg}; specify installationId`,
        );
      }
      selected = matches[0];
    } else if (installations.length === 1) {
      selected = installations[0];
    } else {
      throw new HttpError(
        409,
        'multiple installations found; specify target organization or installationId',
      );
    }

    const installationId = String(selected?.id ?? '').trim();
    if (!NUMERIC_ID_RE.test(installationId)) {
      throw new HttpError(502, 'GitHub returned an invalid installation id');
    }
    const accountLogin =
      typeof selected?.account?.login === 'string' ? selected.account.login.slice(0, 100) : null;
    const repositorySelection =
      typeof selected?.repository_selection === 'string'
        ? selected.repository_selection.slice(0, 32)
        : null;

    const labels = {
      'axle-managed-by': 'control-api',
      'axle-kind': 'github-app-manifest',
      'axle-prefix': 'platform',
      'axle-component': 'publish-runner',
      'axle-app-id': appId,
      ...(appSlug ? { 'axle-app-slug': appSlug } : {}),
      'axle-install-id': installationId,
      'axle-entered-by': labelSafe(principal.email || principal.subject),
    };

    const secretsWritten = [];
    try {
      secretsWritten.push(
        await this._writeAllowedSecret(PUBLISH_RUNNER_SECRETS.installId, installationId, labels),
      );
    } catch (err) {
      log.error('publish-runner discover: secret store write failed', {
        appId,
        appSlug,
        installationId,
        error: err?.message || 'unknown',
      });
      await this._audit('publish_runner_app.discover_failed', principal, `app:${appId}`, {
        appId,
        appSlug,
        installationId,
        reason: 'secret_write_failed',
        outcome: 'failed',
      });
      throw new HttpError(502, 'failed to persist publish-runner installation id');
    }

    await this._audit('publish_runner_app.installation_discovered', principal, `app:${appId}`, {
      appId,
      appSlug,
      installationId,
      accountLogin,
      repositorySelection,
      secretsWritten,
      outcome: 'succeeded',
    });

    return {
      appId,
      appSlug,
      installationId,
      accountLogin,
      repositorySelection,
      secretsWritten,
    };
  }
}
