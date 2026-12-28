#!/usr/bin/env node
// Fail-closed token helper and verifier for the optional strictly read-only fleet observer
// GitHub App (<maintainer-name>-fleet-ro) created from
// docs/maintainers/fleet-readonly-app-manifest.json.
//
// Zero external dependencies (Node.js standard library only). Requests a short-lived
// installation token scoped strictly to contents: read on explicitly approved internal or
// testbed fleet repositories, verifies repository_selection, granted permissions, and every
// visible installation repository, and always revokes the token in finally.

import { createSign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const API_BASE = 'https://api.github.com';
export const READONLY_PERMISSIONS = Object.freeze({ contents: 'read' });

const ALLOWED_GRANTED_KEYS = new Set(['contents', 'metadata']);
const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIGITS_RE = /^[0-9]+$/;
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const MAX_PAGES = 20;

function toTimestampMs(now) {
  const value = typeof now === 'function' ? now() : now;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const parsed = Date.parse(String(value));
  if (Number.isNaN(parsed)) {
    throw new Error('invalid timestamp provided to now');
  }
  return parsed;
}

export function sanitizeText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out.replace(PEM_BLOCK_RE, '[REDACTED]');
}

function sanitizeError(err, secrets) {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safeMessage = sanitizeText(rawMessage, secrets);
  if (err instanceof Error && safeMessage === err.message) {
    return err;
  }
  return new Error(safeMessage);
}

function isInsideDir(targetPath, dirPath) {
  const prefix = dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`;
  return targetPath === dirPath || targetPath.startsWith(prefix);
}

export function assertKeyPathOutsideCwd(keyFile, cwd = process.cwd()) {
  const trimmed = String(keyFile ?? '').trim();
  if (!trimmed) {
    throw new Error('missing APP_PRIVATE_KEY_FILE');
  }
  const resolvedCwd = realpathSync(cwd);
  const lexicalKey = resolve(resolvedCwd, trimmed);
  if (isInsideDir(lexicalKey, resolvedCwd)) {
    throw new Error('private key path is inside the working directory');
  }
  const resolvedKey = realpathSync(lexicalKey);
  if (isInsideDir(resolvedKey, resolvedCwd)) {
    throw new Error('private key path resolves inside the working directory');
  }
  return resolvedKey;
}

function parseRepoFullName(value, label) {
  const trimmed = String(value ?? '').trim();
  if (!REPO_FULL_NAME_RE.test(trimmed)) {
    throw new Error(`${label} must use owner/repo format: ${trimmed || '<empty>'}`);
  }
  const [owner, repo] = trimmed.split('/');
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`${label} contains an invalid path segment: ${trimmed}`);
  }
  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    normalized: `${owner}/${repo}`.toLowerCase(),
  };
}

export function parseAllowedFleetRepos(raw, platformRepoRaw = '') {
  const trimmedRaw = String(raw ?? '').trim();
  if (!trimmedRaw) {
    throw new Error('missing ALLOWED_FLEET_REPOS');
  }

  const parts = trimmedRaw.split(',');
  const allowedMap = new Map();
  let expectedOwnerLower = null;
  let ownerDisplay = null;

  for (const part of parts) {
    const parsed = parseRepoFullName(part, 'ALLOWED_FLEET_REPOS');
    const ownerLower = parsed.owner.toLowerCase();
    if (expectedOwnerLower === null) {
      expectedOwnerLower = ownerLower;
      ownerDisplay = parsed.owner;
    } else if (ownerLower !== expectedOwnerLower) {
      throw new Error('ALLOWED_FLEET_REPOS must belong to a single owner');
    }
    if (!allowedMap.has(parsed.normalized)) {
      allowedMap.set(parsed.normalized, parsed);
    }
  }

  let platformNormalized = null;
  const trimmedPlatform = String(platformRepoRaw ?? '').trim();
  if (trimmedPlatform) {
    const platform = parseRepoFullName(trimmedPlatform, 'PLATFORM_REPO');
    platformNormalized = platform.normalized;
    if (allowedMap.has(platformNormalized)) {
      throw new Error(`PLATFORM_REPO must not appear in ALLOWED_FLEET_REPOS: ${platform.fullName}`);
    }
  }

  const entries = [...allowedMap.values()];
  return {
    owner: ownerDisplay,
    repoNames: entries.map((entry) => entry.repo),
    allowedFullNames: entries.map((entry) => entry.fullName),
    allowedSet: new Set(allowedMap.keys()),
    platformNormalized,
  };
}

export function assertRequestedReadOnlyPermissions(permissions) {
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) {
    throw new Error('permissions must be a plain object');
  }
  const entries = Object.entries(permissions);
  if (entries.length === 0) {
    throw new Error('permissions must request contents: read');
  }
  for (const [key, level] of entries) {
    if (key !== 'contents') {
      throw new Error(`read-only fleet token refuses permission: ${key}`);
    }
    if (level !== 'read') {
      throw new Error(`read-only fleet token refuses non-read level for ${key}: ${String(level)}`);
    }
  }
  if (permissions.contents !== 'read') {
    throw new Error('permissions must request contents: read');
  }
}

export function assertGrantedReadOnlyPermissions(granted) {
  if (!granted || typeof granted !== 'object' || Array.isArray(granted)) {
    throw new Error('token response missing granted permissions');
  }
  if (granted.contents !== 'read') {
    throw new Error(`token must grant contents: read (got ${String(granted.contents ?? 'none')})`);
  }
  for (const [key, level] of Object.entries(granted)) {
    if (!ALLOWED_GRANTED_KEYS.has(key)) {
      throw new Error(`token granted forbidden permission: ${key}`);
    }
    if (level !== 'read') {
      throw new Error(`token granted non-read permission: ${key}=${String(level)}`);
    }
  }
}

export function assertInstallationMetadata(installation, expectedOwner) {
  if (!installation || typeof installation !== 'object' || Array.isArray(installation)) {
    throw new Error('installation response missing metadata');
  }
  if (installation.suspended_at) {
    throw new Error('installation is suspended');
  }
  const accountLogin =
    typeof installation.account?.login === 'string' ? installation.account.login.trim() : '';
  if (!accountLogin) {
    throw new Error('installation response missing account.login');
  }
  if (accountLogin.toLowerCase() !== String(expectedOwner ?? '').toLowerCase()) {
    throw new Error(`installation owner mismatch: expected ${expectedOwner}, got ${accountLogin}`);
  }
  if (installation.repository_selection !== 'selected') {
    throw new Error('installation was not limited to selected repositories');
  }
  assertGrantedReadOnlyPermissions(installation.permissions);
}

export function assertVisibleRepositoriesAllowed(
  repositories,
  { allowedSet, platformNormalized = null },
) {
  if (!Array.isArray(repositories) || repositories.length === 0) {
    throw new Error('token can see no repositories');
  }
  const seenFullNames = [];
  const seenNormalized = new Set();
  for (const repo of repositories) {
    const fullName = typeof repo?.full_name === 'string' ? repo.full_name.trim() : '';
    if (!REPO_FULL_NAME_RE.test(fullName)) {
      throw new Error('installation returned a repository without a valid full_name');
    }
    const normalized = fullName.toLowerCase();
    if (seenNormalized.has(normalized)) {
      throw new Error(`installation returned duplicate repository: ${fullName}`);
    }
    seenNormalized.add(normalized);
    if (platformNormalized && normalized === platformNormalized) {
      throw new Error(`fleet read-only token must not see platform repository: ${fullName}`);
    }
    if (!allowedSet.has(normalized)) {
      throw new Error(`fleet read-only token can see unapproved repository: ${fullName}`);
    }
    seenFullNames.push(fullName);
  }
  return seenFullNames;
}

export function createAppJwt(appId, keyPem, now = () => Date.now()) {
  if (!DIGITS_RE.test(String(appId ?? ''))) {
    throw new Error('APP_ID must be digits');
  }
  const nowSec = Math.floor(toTimestampMs(now) / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }),
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(keyPem).toString('base64url');
  return `${unsigned}.${signature}`;
}

function nextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return null;
}

async function githubRequest(url, auth, { method = 'GET', body, fetchImpl, secrets = [] }) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${auth}`,
      'User-Agent': 'axle-fleet-readonly-token-helper',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { message: sanitizeText(text.slice(0, 200), secrets) };
    }
  }
  const link = typeof response.headers?.get === 'function' ? response.headers.get('link') : null;
  return { status: response.status, body: parsed, nextUrl: nextLink(link) };
}

async function listVisibleRepositories(token, { fetchImpl, apiBase, secrets }) {
  const repositories = [];
  let totalCount = null;
  let url = `${apiBase}/installation/repositories?per_page=100`;

  for (let page = 0; url && page < MAX_PAGES; page += 1) {
    const result = await githubRequest(url, token, { fetchImpl, secrets });
    if (result.status !== 200 || !result.body || !Array.isArray(result.body.repositories)) {
      const detail = result.body?.message ? ` ${result.body.message}` : '';
      throw new Error(
        sanitizeText(`installation repositories check failed: ${result.status}${detail}`, secrets),
      );
    }
    if (!Number.isInteger(result.body.total_count)) {
      throw new Error('installation repositories response missing integer total_count');
    }
    if (totalCount === null) {
      totalCount = result.body.total_count;
    } else if (result.body.total_count !== totalCount) {
      throw new Error('installation repositories total_count changed during pagination');
    }
    repositories.push(...result.body.repositories);
    url = result.nextUrl;
    if (url && !url.startsWith(`${apiBase}/installation/repositories?`)) {
      throw new Error('unexpected pagination URL outside GitHub API base');
    }
  }

  if (totalCount === null || totalCount < 1 || repositories.length < 1) {
    throw new Error('token can see no repositories');
  }
  if (totalCount !== repositories.length || url) {
    throw new Error(
      `installation repositories list incomplete: saw ${repositories.length} of ${totalCount}`,
    );
  }
  return { totalCount, repositories };
}

export async function revokeInstallationToken(
  token,
  { fetchImpl = globalThis.fetch, apiBase = API_BASE, secrets = [] } = {},
) {
  const normalizedApiBase = String(apiBase ?? API_BASE).replace(/\/+$/, '');
  const result = await githubRequest(`${normalizedApiBase}/installation/token`, token, {
    method: 'DELETE',
    fetchImpl,
    secrets,
  });
  if (result.status !== 204 && result.status !== 401) {
    const detail = result.body?.message ? ` ${result.body.message}` : '';
    throw new Error(sanitizeText(`revoke failed: ${result.status}${detail}`, secrets));
  }
}

export function readFleetTokenConfig(env = process.env, cwd = process.cwd()) {
  const appId = String(env.APP_ID ?? '').trim();
  const installationId = String(env.INSTALLATION_ID ?? '').trim();
  if (!appId) {
    throw new Error('missing APP_ID');
  }
  if (!installationId) {
    throw new Error('missing INSTALLATION_ID');
  }
  if (!DIGITS_RE.test(appId) || !DIGITS_RE.test(installationId)) {
    throw new Error('APP_ID and INSTALLATION_ID must be digits');
  }

  const keyPath = assertKeyPathOutsideCwd(env.APP_PRIVATE_KEY_FILE, cwd);
  const repos = parseAllowedFleetRepos(env.ALLOWED_FLEET_REPOS, env.PLATFORM_REPO);

  return {
    appId,
    installationId,
    keyPath,
    ...repos,
  };
}

export async function withFleetReadOnlyToken(
  fn,
  {
    permissions = READONLY_PERMISSIONS,
    env = process.env,
    cwd = process.cwd(),
    fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    apiBase = API_BASE,
  } = {},
) {
  if (typeof fn !== 'function') {
    throw new Error('callback function is required');
  }
  assertRequestedReadOnlyPermissions(permissions);

  const normalizedApiBase = String(apiBase ?? API_BASE).replace(/\/+$/, '');
  const config = readFleetTokenConfig(env, cwd);
  const keyPem = readFileSync(config.keyPath, 'utf8');
  const secrets = [keyPem, keyPem.trim()];

  let jwt;
  let created;
  try {
    jwt = createAppJwt(config.appId, keyPem, now);
    secrets.push(jwt);

    // Inspect the App installation itself first so we detect over-broad installation
    // permissions (e.g., contents: write) or repository_selection: 'all' before minting
    // any installation token.
    const installation = await githubRequest(
      `${normalizedApiBase}/app/installations/${config.installationId}`,
      jwt,
      { method: 'GET', fetchImpl, secrets },
    );
    if (installation.status !== 200) {
      const detail = installation.body?.message ? ` ${installation.body.message}` : '';
      throw new Error(
        sanitizeText(`installation check failed: ${installation.status}${detail}`, secrets),
      );
    }
    assertInstallationMetadata(installation.body, config.owner);

    // Deliberately omit `repositories` from the token request body so GitHub does NOT
    // hide extra installed repositories (such as a customer fleet repo or the platform
    // repo) from GET /installation/repositories. Every visible repo is verified against
    // ALLOWED_FLEET_REPOS before the callback runs.
    created = await githubRequest(
      `${normalizedApiBase}/app/installations/${config.installationId}/access_tokens`,
      jwt,
      {
        method: 'POST',
        body: {
          permissions: { contents: 'read' },
        },
        fetchImpl,
        secrets,
      },
    );
  } catch (err) {
    throw sanitizeError(err, secrets);
  }

  if (created.status !== 201 || !created.body?.token) {
    const detail = created.body?.message ? ` ${created.body.message}` : '';
    throw new Error(sanitizeText(`token request failed: ${created.status}${detail}`, secrets));
  }

  const token = String(created.body.token);
  secrets.push(token);

  let primaryError = null;
  let result;
  try {
    if (created.body.repository_selection !== 'selected') {
      throw new Error('token was not limited to selected repositories');
    }
    assertGrantedReadOnlyPermissions(created.body.permissions);

    const { repositories } = await listVisibleRepositories(token, {
      fetchImpl,
      apiBase: normalizedApiBase,
      secrets,
    });
    const visibleRepos = assertVisibleRepositoriesAllowed(repositories, {
      allowedSet: config.allowedSet,
      platformNormalized: config.platformNormalized,
    });

    result = await fn(token, {
      expiresAt: created.body.expires_at ?? null,
      repositories: visibleRepos,
      permissions: { ...created.body.permissions },
    });
  } catch (err) {
    primaryError = sanitizeError(err, secrets);
  } finally {
    try {
      await revokeInstallationToken(token, { fetchImpl, apiBase: normalizedApiBase, secrets });
    } catch (revokeErr) {
      const sanitizedRevoke = sanitizeError(revokeErr, secrets);
      if (primaryError) {
        primaryError = new Error(`${primaryError.message}; ${sanitizedRevoke.message}`);
      } else {
        primaryError = sanitizedRevoke;
      }
    }
  }

  if (primaryError) {
    throw primaryError;
  }
  return result;
}

export async function verifyFleetReadOnlyApp(options = {}) {
  return withFleetReadOnlyToken(
    async (_token, meta) => ({
      ok: true,
      expiresAt: meta.expiresAt,
      repositories: meta.repositories,
      permissions: meta.permissions,
    }),
    options,
  );
}

async function main() {
  const report = await verifyFleetReadOnlyApp();
  const repos = report.repositories.join(',');
  const expiresAt = report.expiresAt ?? 'unknown';
  process.stderr.write(`fleet-readonly-token-ok repos=${repos} expires_at=${expiresAt}\n`);
  process.stderr.write('revoked\n');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
