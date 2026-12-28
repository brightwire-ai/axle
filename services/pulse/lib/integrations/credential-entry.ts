import { credentialSecretName, tenantCredentialServer } from './credential-catalog';

/**
 * Spoke secret entry (Casey, 2026-10-09; Integrations PRD D1): a spoke admin enters this workspace's credentials for
 * one integration server on Admin -> Integrations. Pulse forwards each value once to the Control API as that person
 * (their tenant realm access token) and keeps nothing:
 *
 *   preview  per declared key: POST /api/confirmations {action: "secret.value.set", name}
 *            The Control API checks the name for this person first (spoke-admin, own slug, declared key, server in
 *            the fleet MCP catalog) and issues a one-use confirmation (5 min) bound to the person, the action and
 *            that one name. There is no batch confirmation, so a server with three keys gets three.
 *   confirm  per key that has a value: POST /api/confirmations/:cid/accept, then
 *            POST /api/secrets/<int--server--slug--KEY>/value {value, confirmationId}; the answer is
 *            {name, version, createdAt}
 *
 * Values never go into a URL, a log line or a response; every refusal text is scrubbed of every value in the batch
 * (the Control API never echoes one; this is defence in depth). Results carry names, versions and times only.
 */

export const CREDENTIAL_ACTION = 'secret.value.set';
export const CREDENTIAL_VALUE_MAX_BYTES = 16 * 1024;
const CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** The only Control API routes this module calls, all as the person. */
const ROUTES: readonly RegExp[] = [
  /^\/api\/confirmations$/,
  /^\/api\/confirmations\/cnf_[0-9a-f]{32}\/accept$/,
  /^\/api\/secrets\/int--[a-z0-9-]+--[a-z0-9-]+--[A-Z0-9_]+\/value$/,
];

export interface CredentialEntryOptions {
  humanToken: string | null | undefined;
  slug: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type Result<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; notice: string; reauth?: boolean };

export type PreviewItem =
  | {
      key: string;
      name: string;
      ok: true;
      exists: boolean;
      versionCount: number | null;
      effect: string;
      confirmationId: string;
      expiresAt: number;
    }
  | { key: string; name: string; ok: false; notice: string };

export interface CredentialPreview {
  server: string;
  tenant: string;
  items: PreviewItem[];
}

export type SaveItem =
  | { key: string; name: string; ok: true; version: string | null; createdAt: string | null }
  | { key: string; name: string; ok: false; notice: string };

export interface CredentialSave {
  server: string;
  tenant: string;
  results: SaveItem[];
  /** Keys sent with no value: nothing was written for them. */
  skipped: string[];
}

export const REAUTH_NOTICE =
  'Sign in again to enter credentials: this action runs as you, and Pulse holds no valid sign-in for you.';
const NOT_CONFIGURED =
  'Not available: this Pulse is not connected to the hub Control API (CONTROL_API_URL).';

/** Remove every occurrence of every value from `text`. */
export function scrubValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) if (v) out = out.split(v).join('[hidden]');
  return out;
}

function personNotice(status: number, error: string): string {
  const why = error ? `: ${error}` : '';
  if (status === 401)
    return `Your sign-in was not accepted by the hub Control API (401${why}). Sign in again; if it repeats, this workspace's sign-in is not yet trusted by the hub (Keycloak \`pulse\` client audience \`control-api\`, Control API OIDC_ISSUERS).`;
  if (status === 403)
    return `The Control API refused this for your account (403${why}). Entering credentials needs the \`spoke-admins\` group in this workspace.`;
  if (status === 404) return `The Control API refused this name (404${why}).`;
  if (status === 409) return `The Control API refused this name (409${why}).`;
  if (status === 429)
    return `Too many credential saves in the last hour (429${why}). Try again later.`;
  return `The Control API returned ${status}${why}.`;
}

/** One POST as the person to one of ROUTES. Never throws; a refusal carries a short, scrubbed notice. */
async function personPost<T>(
  opts: CredentialEntryOptions,
  path: string,
  body: Record<string, unknown>,
  values: readonly string[],
): Promise<Result<T>> {
  if (!ROUTES.some((re) => re.test(path)))
    return { ok: false, status: 400, notice: 'Pulse does not call this Control API route.' };
  const token = (opts.humanToken ?? '').trim();
  if (!token) return { ok: false, status: 401, notice: REAUTH_NOTICE, reauth: true };
  const baseUrl = (opts.baseUrl ?? process.env.CONTROL_API_URL ?? '').replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, status: 503, notice: NOT_CONFIGURED };
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch {
    return {
      ok: false,
      status: 502,
      notice: 'The Control API did not answer. Check the saved versions before retrying.',
    };
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const error =
      typeof json?.error === 'string' ? scrubValues(json.error, values).slice(0, 300) : '';
    return {
      ok: false,
      status: res.status,
      notice: personNotice(res.status, error),
      ...(res.status === 401 ? { reauth: true } : {}),
    };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return { ok: false, status: 502, notice: 'The Control API answered without JSON.' };
  return { ok: true, data: json as T };
}

function checkTarget(
  opts: CredentialEntryOptions,
  server: string,
): Result<{ keys: readonly string[] }> {
  if (!SLUG_RE.test(opts.slug))
    return { ok: false, status: 503, notice: 'This Pulse has no valid tenant slug.' };
  const entry = tenantCredentialServer(server);
  if (!entry)
    return { ok: false, status: 400, notice: 'That integration does not take credentials here.' };
  return { ok: true, data: { keys: entry.keys } };
}

/** Step 1: one confirmation per declared key (or per requested subset of them), with what the write will do. */
export async function previewCredentials(
  opts: CredentialEntryOptions,
  server: string,
  keys?: readonly string[],
): Promise<Result<CredentialPreview>> {
  const target = checkTarget(opts, server);
  if (!target.ok) return target;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const wanted = keys && keys.length ? keys : target.data.keys;
  const unknown = wanted.filter((k) => !target.data.keys.includes(k));
  if (unknown.length)
    return {
      ok: false,
      status: 400,
      notice: `Not a declared key of ${server}: ${unknown.map((k) => String(k).slice(0, 64)).join(', ')}.`,
    };
  if (!opts.humanToken) return { ok: false, status: 401, notice: REAUTH_NOTICE, reauth: true };
  const items: PreviewItem[] = [];
  for (const key of target.data.keys.filter((k) => wanted.includes(k))) {
    const name = credentialSecretName(server, opts.slug, key);
    const r = await personPost<{
      id?: unknown;
      expiresAt?: unknown;
      preview?: Record<string, unknown>;
    }>(opts, '/api/confirmations', { action: CREDENTIAL_ACTION, name }, []);
    if (!r.ok) {
      if (r.reauth || r.status === 401) return r;
      items.push({ key, name, ok: false, notice: r.notice });
      continue;
    }
    const id = typeof r.data.id === 'string' ? r.data.id : '';
    const p = r.data.preview ?? {};
    if (!CONFIRMATION_ID_RE.test(id) || p.name !== name) {
      items.push({
        key,
        name,
        ok: false,
        notice: 'The Control API answered without a confirmation for this name.',
      });
      continue;
    }
    items.push({
      key,
      name,
      ok: true,
      exists: p.exists === true,
      versionCount:
        typeof p.versionCount === 'number' && Number.isInteger(p.versionCount)
          ? p.versionCount
          : null,
      effect: (typeof p.effect === 'string' ? p.effect : '').slice(0, 400),
      confirmationId: id,
      expiresAt: typeof r.data.expiresAt === 'number' ? r.data.expiresAt : Date.now() + 5 * 60_000,
    });
  }
  return { ok: true, data: { server, tenant: opts.slug, items } };
}

/**
 * Step 2: for each key with a non-blank value, accept its confirmation and send the value once. Keys without a value
 * are skipped (their confirmations expire unused). A 401 stops the batch (sign in again); any other refusal is
 * reported for that key and the rest go on.
 */
export async function confirmCredentials(
  opts: CredentialEntryOptions,
  server: string,
  values: Record<string, unknown>,
  confirmationIds: Record<string, unknown>,
): Promise<Result<CredentialSave>> {
  const target = checkTarget(opts, server);
  if (!target.ok) return target;
  const declared = target.data.keys;
  const entries = Object.entries(values);
  const unknown = entries.map(([k]) => k).filter((k) => !declared.includes(k));
  if (unknown.length)
    return {
      ok: false,
      status: 400,
      notice: `Not a declared key of ${server}: ${unknown.map((k) => String(k).slice(0, 64)).join(', ')}.`,
    };
  if (entries.some(([, v]) => typeof v !== 'string'))
    return { ok: false, status: 400, notice: 'Every value must be text.' };
  const all = entries.map(([, v]) => v as string);
  const filled = declared.filter(
    (k) => typeof values[k] === 'string' && (values[k] as string).trim(),
  );
  if (!filled.length) return { ok: false, status: 400, notice: 'Type at least one value first.' };
  const tooBig = filled.filter(
    (k) => new TextEncoder().encode(values[k] as string).length > CREDENTIAL_VALUE_MAX_BYTES,
  );
  if (tooBig.length)
    return { ok: false, status: 413, notice: `Larger than 16 KiB: ${tooBig.join(', ')}.` };
  const missing = filled.filter(
    (k) =>
      typeof confirmationIds?.[k] !== 'string' ||
      !CONFIRMATION_ID_RE.test(confirmationIds[k] as string),
  );
  if (missing.length)
    return {
      ok: false,
      status: 400,
      notice: `The confirmation is missing or malformed for ${missing.join(', ')}. Start again.`,
    };
  if (!opts.humanToken) return { ok: false, status: 401, notice: REAUTH_NOTICE, reauth: true };
  const results: SaveItem[] = [];
  for (const key of filled) {
    const name = credentialSecretName(server, opts.slug, key);
    const cid = confirmationIds[key] as string;
    const accepted = await personPost(opts, `/api/confirmations/${cid}/accept`, {}, all);
    if (!accepted.ok) {
      if (accepted.reauth) return { ...accepted, notice: scrubValues(accepted.notice, all) };
      results.push({ key, name, ok: false, notice: accepted.notice });
      continue;
    }
    const r = await personPost<{ name?: unknown; version?: unknown; createdAt?: unknown }>(
      opts,
      `/api/secrets/${encodeURIComponent(name)}/value`,
      { value: values[key], confirmationId: cid },
      all,
    );
    if (!r.ok) {
      if (r.reauth) return { ...r, notice: scrubValues(r.notice, all) };
      results.push({ key, name, ok: false, notice: r.notice });
      continue;
    }
    const version =
      typeof r.data.version === 'string' && /^\d{1,12}$/.test(r.data.version)
        ? r.data.version
        : null;
    const at = typeof r.data.createdAt === 'string' ? Date.parse(r.data.createdAt) : NaN;
    results.push({
      key,
      name,
      ok: true,
      version,
      createdAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
    });
  }
  return {
    ok: true,
    data: {
      server,
      tenant: opts.slug,
      results,
      skipped: declared.filter((k) => !filled.includes(k)),
    },
  };
}
