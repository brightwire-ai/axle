/**
 * Per-tenant customer-owned GitHub org credential selection for mcp-github.
 *
 * Credentials are looked up AT REQUEST TIME using only the verified tenant slug
 * resolved by tenant-header.ts (never from a caller-supplied argument). A tenant
 * without any customer-org keys returns `{ state: 'none' }` and stays on the hub
 * Control API backend. Any partial, ambiguous, malformed, or unreadable credential
 * configuration fails closed (`{ state: 'invalid' }`).
 *
 * Sources:
 *   MCP_TENANT_CREDS_DIR    files `<slug>__<KEY>` (ExternalSecrets from int--github--<slug>--<KEY>)
 *   GITHUB__<SLUG>__<KEY>   env fallback for local runs and tests
 *
 * Keys (mutually exclusive auth + mandatory scope):
 *   Auth (exactly one mode):
 *     - PAT: GITHUB_TOKEN
 *     - App: APP_ID + INSTALLATION_ID + PRIVATE_KEY (valid RSA PEM)
 *   Scope (at least one non-empty, strictly validated):
 *     - ORGS:  CSV of exact GitHub org/owner logins
 *     - REPOS: CSV of exact `owner/name` repositories (no `..` or `*`)
 */
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrubText, validateRepo } from './control-api.js';
import { SLUG_RE } from './tenant-header.js';

export const SERVER = 'github';
export const CREDENTIAL_KEYS = [
  'GITHUB_TOKEN',
  'APP_ID',
  'INSTALLATION_ID',
  'PRIVATE_KEY',
  'ORGS',
  'REPOS',
] as const;

export const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

export type CustomerGithubAuth =
  | { mode: 'pat'; token: string }
  | { mode: 'app'; appId: string; installationId: string; privateKeyPem: string };

export interface CustomerGithubCreds {
  slug: string;
  auth: CustomerGithubAuth;
  /** Lowercased, deduplicated exact `owner/name` entries. */
  repos: string[];
  /** Lowercased, deduplicated exact GitHub org/owner logins. */
  orgs: string[];
  source: string;
}

export type TenantCredsResult =
  | { state: 'none'; source: string }
  | { state: 'configured'; creds: CustomerGithubCreds }
  | { state: 'invalid'; source: string; error: string };

export class TenantCredsReadError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'TenantCredsReadError';
    this.code = code;
  }
}

export function slugEnvKey(slug: string): string {
  return slug.toUpperCase().replace(/-/g, '_');
}

/** Where per-tenant credential values come from; `get` returns the trimmed value or null. */
export interface CredSource {
  get(slug: string, key: string): string | null;
  describe(): string;
}

/**
 * Mounted directory of `<slug>__<KEY>` files, read on every request (no restart needed
 * when secrets land or rotate). Only ENOENT means unset: any other read error (EACCES,
 * EIO, EMFILE, EISDIR, ...) throws fail-closed so scope restrictions are never silently dropped.
 */
export class DirCredSource implements CredSource {
  constructor(private readonly dir: string) {}

  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug) || !KEY_RE.test(key)) return null;
    try {
      const v = readFileSync(join(this.dir, `${slug}__${key}`), 'utf8').trim();
      return v || null;
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return null;
      throw new TenantCredsReadError(
        `cannot read ${slug}__${key} from tenant credentials directory (${code ?? 'error'}); failing closed`,
        code ?? 'ERR_READ',
      );
    }
  }

  describe(): string {
    return `dir:${this.dir}`;
  }
}

/** `GITHUB__<SLUG>__<KEY>` environment variables (local runs, tests). */
export class EnvCredSource implements CredSource {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly prefix = 'GITHUB',
  ) {}

  get(slug: string, key: string): string | null {
    if (!SLUG_RE.test(slug) || !KEY_RE.test(key)) return null;
    const raw = this.env[`${this.prefix}__${slugEnvKey(slug)}__${key}`];
    if (raw === undefined) return null;
    const v = raw.trim();
    return v || null;
  }

  describe(): string {
    return `env:${this.prefix}__<SLUG>__<KEY>`;
  }
}

export function credSourceFromEnv(env: NodeJS.ProcessEnv = process.env): CredSource {
  const dir = (env.MCP_TENANT_CREDS_DIR ?? '').trim();
  return dir ? new DirCredSource(dir) : new EnvCredSource(env, 'GITHUB');
}

export function parseOrgAllowlist(raw: string | null): string[] {
  if (raw === null) return [];
  const tokens = raw.split(',').map((s) => s.trim());
  const out: string[] = [];
  for (const tok of tokens) {
    if (!tok) {
      throw new Error('ORGS contains an empty entry');
    }
    if (!ORG_RE.test(tok) || tok.endsWith('-')) {
      throw new Error(`ORGS entry '${scrubText(tok, 60)}' is not a valid GitHub org login`);
    }
    const lower = tok.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

export function parseRepoAllowlist(raw: string | null): string[] {
  if (raw === null) return [];
  const tokens = raw.split(',').map((s) => s.trim());
  const out: string[] = [];
  for (const tok of tokens) {
    if (!tok) {
      throw new Error('REPOS contains an empty entry');
    }
    if (tok.includes('*')) {
      throw new Error(`REPOS entry '${scrubText(tok, 80)}' must be an exact owner/name (no '*')`);
    }
    let validated: string;
    try {
      validated = validateRepo(tok);
    } catch {
      throw new Error(`REPOS entry '${scrubText(tok, 80)}' is not a valid owner/name repository`);
    }
    const lower = validated.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

function validatePositiveId(raw: string, keyName: string): string {
  if (!POSITIVE_INT_RE.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${keyName} must be a positive integer`);
  }
  return raw;
}

function normalizeAndValidateRsaKey(raw: string): string {
  const pem = raw.includes('\\n') && !raw.includes('\n') ? raw.replace(/\\n/g, '\n') : raw;
  try {
    const key = createPrivateKey(pem);
    if (key.type !== 'private' || key.asymmetricKeyType !== 'rsa') {
      throw new Error('PRIVATE_KEY must be an RSA private key in PEM format');
    }
  } catch (e: unknown) {
    if (e instanceof Error && e.message.startsWith('PRIVATE_KEY')) throw e;
    throw new Error('PRIVATE_KEY is not a valid RSA PEM private key');
  }
  return pem;
}

export class TenantCredsResolver {
  constructor(private readonly source: CredSource) {}

  get sourceDescription(): string {
    return this.source.describe();
  }

  /**
   * Resolve customer-owned GitHub credentials for a VERIFIED tenant slug.
   * Never reads another tenant's keys; fails closed on any ambiguity, partial config,
   * missing/malformed scope, or non-ENOENT read error.
   */
  resolve(slug: string): TenantCredsResult {
    const source = this.source.describe();
    if (!SLUG_RE.test(slug)) {
      return { state: 'invalid', source, error: 'invalid tenant slug' };
    }

    let githubToken: string | null;
    let appId: string | null;
    let installationId: string | null;
    let privateKey: string | null;
    let rawOrgs: string | null;
    let rawRepos: string | null;
    try {
      githubToken = this.source.get(slug, 'GITHUB_TOKEN');
      appId = this.source.get(slug, 'APP_ID');
      installationId = this.source.get(slug, 'INSTALLATION_ID');
      privateKey = this.source.get(slug, 'PRIVATE_KEY');
      rawOrgs = this.source.get(slug, 'ORGS');
      rawRepos = this.source.get(slug, 'REPOS');
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { state: 'invalid', source, error: scrubText(msg, 300) };
    }

    if (!githubToken && !appId && !installationId && !privateKey && !rawOrgs && !rawRepos) {
      return { state: 'none', source };
    }

    const hasPat = Boolean(githubToken);
    const hasAnyApp = Boolean(appId || installationId || privateKey);
    const hasAllApp = Boolean(appId && installationId && privateKey);

    if (hasPat && hasAnyApp) {
      return {
        state: 'invalid',
        source,
        error:
          'ambiguous customer GitHub authentication: configure either GITHUB_TOKEN or GitHub App credentials (APP_ID, INSTALLATION_ID, PRIVATE_KEY), not both',
      };
    }

    if (!hasPat && !hasAnyApp) {
      return {
        state: 'invalid',
        source,
        error:
          'customer GitHub scope (ORGS/REPOS) is present without authentication (configure GITHUB_TOKEN or APP_ID + INSTALLATION_ID + PRIVATE_KEY)',
      };
    }

    if (hasAnyApp && !hasAllApp) {
      const missing = [
        !appId ? 'APP_ID' : null,
        !installationId ? 'INSTALLATION_ID' : null,
        !privateKey ? 'PRIVATE_KEY' : null,
      ].filter(Boolean);
      return {
        state: 'invalid',
        source,
        error: `incomplete customer GitHub App credentials: missing ${missing.join(', ')}`,
      };
    }

    let auth: CustomerGithubAuth;
    try {
      if (hasPat) {
        auth = { mode: 'pat', token: githubToken as string };
      } else {
        auth = {
          mode: 'app',
          appId: validatePositiveId(appId as string, 'APP_ID'),
          installationId: validatePositiveId(installationId as string, 'INSTALLATION_ID'),
          privateKeyPem: normalizeAndValidateRsaKey(privateKey as string),
        };
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        state: 'invalid',
        source,
        error: scrubText(msg, 300, [githubToken ?? '', privateKey ?? '']),
      };
    }

    let orgs: string[];
    let repos: string[];
    try {
      orgs = parseOrgAllowlist(rawOrgs);
      repos = parseRepoAllowlist(rawRepos);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return { state: 'invalid', source, error: scrubText(msg, 300) };
    }

    if (orgs.length === 0 && repos.length === 0) {
      return {
        state: 'invalid',
        source,
        error: 'customer GitHub credentials require a non-empty ORGS and/or REPOS allowlist',
      };
    }

    return {
      state: 'configured',
      creds: {
        slug,
        auth,
        repos,
        orgs,
        source,
      },
    };
  }
}
