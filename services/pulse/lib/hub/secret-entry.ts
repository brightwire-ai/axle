import { HUMAN_REQUIRED, hubWrite } from './control-api';
import type { MissingSecret, SecretRow } from './secrets';

/**
 * Secret entry on the hub Secrets page (Casey, 2026-10-09). A hub admin types a value for a placeholder or an
 * integration credential; Pulse forwards it once to the Control API as the admin and keeps nothing:
 *
 *   preview  POST /api/confirmations {action: "secret.value.set", name}   the Control API checks the name rules for
 *                                                                        this person first, then issues a one-use
 *                                                                        confirmation (5 min) bound to the person,
 *                                                                        the action and the name, with a `preview`
 *   confirm  POST /api/confirmations/:cid/accept                          the admin's Confirm click
 *            POST /api/secrets/:name/value {value, confirmationId, note?} write-only; answers {name, version, createdAt}
 *
 * The value is never put in a URL or query, never logged, never returned and never kept: it lives in this request's
 * memory until the Control API answers. Any refusal text is scrubbed of the value before it reaches the browser.
 */

export const SECRET_ENTRY_ACTION = 'secret.value.set';
/** Names the Control API can accept a value for (platform--, tenant--, int--); anything else never leaves Pulse. */
export const SECRET_ENTRY_NAME_RE =
  /^(?:platform--[a-z][a-z0-9-]{1,40}--|tenant--[a-z][a-z0-9-]{1,30}[a-z0-9]--|int--[a-z][a-z0-9-]{1,25}--[a-z][a-z0-9-]{1,30}[a-z0-9]--)[A-Z][A-Z0-9_]{1,63}$/;
export const SECRET_ENTRY_MAX_BYTES = 16 * 1024;
const CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;
const NOTE_MAX = 300;

export interface SecretEntryOptions {
  humanToken: string | null | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type SecretEntryResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; notice: string; reauth?: boolean };

/** What the admin reviews before Confirm. No value field exists here. */
export interface SecretEntryPreview {
  name: string;
  family: 'platform' | 'tenant' | 'int';
  server: string | null;
  tenant: string | null;
  /** placeholder: fills a human placeholder; human: updates a human-managed secret; integration: a declared integration credential. */
  mode: 'placeholder' | 'integration' | 'human';
  exists: boolean;
  versionCount: number | null;
  effect: string;
  auditEvent: string;
  auditStream: string;
  confirmationId: string;
  /** Epoch ms after which the confirmation is refused. */
  expiresAt: number;
}

/** The only thing shown after a save: the version and when. */
export interface SecretEntryOutcome {
  name: string;
  version: string | null;
  createdAt: string | null;
}

export interface SecretCreateOutcome {
  name: string;
  family: 'platform' | 'tenant' | 'int';
  kind: 'human' | 'generate';
  version: string | null;
  createdAt: string | null;
}

export interface SecretRevealOutcome {
  name: string;
  value: string;
  mode: 'view' | 'copy';
}

const str = (v: unknown) => (typeof v === 'string' ? v : null);
const reauth = (status: number) => status === 401;

/** Remove every occurrence of `value` from `text` (defence in depth: the Control API never echoes it). */
export function scrubValue(text: string, value: string): string {
  return value ? text.split(value).join('[hidden]') : text;
}

/**
 * Which rows offer "Enter value" (admin only): a placeholder, a human-managed secret, or a name with no enabled
 * version; never a protected name and never a generated one (those rotate through a secret-rotate request).
 */
export function canEnterValue(row: SecretRow): boolean {
  if (row.protected || row.labels['axle-kind'] === 'generate') return false;
  return (
    row.labels['axle-kind'] === 'placeholder' ||
    row.labels['axle-kind'] === 'human' ||
    row.noEnabledVersion === true
  );
}

/** Which rows offer on-demand Copy / View for a hub admin: any non-protected row with an enabled version. */
export function canRevealSecret(row: SecretRow): boolean {
  return !row.protected && row.noEnabledVersion !== true;
}

/** Missing items that offer "Enter value": an absent integration credential, or an existing name with no enabled version. */
export function canEnterMissing(m: MissingSecret, row: SecretRow | null): boolean {
  if (row) return canEnterValue(row);
  return m.reason === 'no-enabled-version' || m.name.startsWith('int--');
}

/** Missing items that offer direct "Add secret" creation (absent tenant-- or platform-- names). */
export function canCreateMissing(m: MissingSecret, row: SecretRow | null): boolean {
  if (row) return false;
  return m.reason === 'absent' && !m.name.startsWith('int--');
}

/** Step 1: the Control API checks the name for this admin and opens a confirmation bound to it. */
export async function previewSecretEntry(
  opts: SecretEntryOptions,
  name: string,
): Promise<SecretEntryResult<SecretEntryPreview>> {
  if (!SECRET_ENTRY_NAME_RE.test(name))
    return { ok: false, status: 400, notice: 'That is not a secret name Pulse can set.' };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const r = await hubWrite<{
    id?: unknown;
    expiresAt?: unknown;
    preview?: Record<string, unknown>;
  }>(opts, '/api/confirmations', { action: SECRET_ENTRY_ACTION, name });
  if (!r.ok)
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  const confirmationId = str(r.data.id) ?? '';
  if (!CONFIRMATION_ID_RE.test(confirmationId))
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a confirmation id.',
    };
  const p = r.data.preview ?? {};
  const family =
    p.family === 'platform' || p.family === 'tenant' || p.family === 'int' ? p.family : null;
  const mode =
    p.mode === 'placeholder' || p.mode === 'integration' || p.mode === 'human' ? p.mode : null;
  if (p.name !== name || !family || !mode)
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a preview for this name.',
    };
  return {
    ok: true,
    data: {
      name,
      family,
      server: str(p.server),
      tenant: str(p.tenant),
      mode,
      exists: p.exists === true,
      versionCount:
        typeof p.versionCount === 'number' && Number.isInteger(p.versionCount)
          ? p.versionCount
          : null,
      effect: (str(p.effect) ?? '').slice(0, 400),
      auditEvent: str(p.auditEvent) ?? SECRET_ENTRY_ACTION,
      auditStream: str(p.auditStream) ?? 'hub',
      confirmationId,
      expiresAt: typeof r.data.expiresAt === 'number' ? r.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

/** Step 2: accept the confirmation, then send the value once. Answers the version and time only. */
export async function confirmSecretEntry(
  opts: SecretEntryOptions,
  name: string,
  confirmationId: string,
  value: string,
  note = '',
): Promise<SecretEntryResult<SecretEntryOutcome>> {
  if (!SECRET_ENTRY_NAME_RE.test(name))
    return { ok: false, status: 400, notice: 'That is not a secret name Pulse can set.' };
  if (!CONFIRMATION_ID_RE.test(confirmationId))
    return {
      ok: false,
      status: 400,
      notice: 'The confirmation is missing or malformed. Start again from the Secrets page.',
    };
  if (typeof value !== 'string' || !value.trim())
    return { ok: false, status: 400, notice: 'Type a value first.' };
  if (new TextEncoder().encode(value).length > SECRET_ENTRY_MAX_BYTES)
    return { ok: false, status: 413, notice: 'The value is larger than 16 KiB.' };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const accepted = await hubWrite(opts, `/api/confirmations/${confirmationId}/accept`, {});
  if (!accepted.ok)
    return {
      ok: false,
      status: accepted.status,
      notice: accepted.notice,
      ...(reauth(accepted.status) ? { reauth: true } : {}),
    };
  const body: Record<string, unknown> = { value, confirmationId };
  const trimmed = note
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, NOTE_MAX);
  if (trimmed) body.note = trimmed;
  const r = await hubWrite<{ name?: unknown; version?: unknown; createdAt?: unknown }>(
    opts,
    `/api/secrets/${encodeURIComponent(name)}/value`,
    body,
  );
  if (!r.ok)
    return {
      ok: false,
      status: r.status,
      notice: scrubValue(r.notice, value),
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  const version = str(r.data.version);
  const createdAt = str(r.data.createdAt);
  return {
    ok: true,
    data: {
      name,
      version: version && /^\d{1,12}$/.test(version) ? version : null,
      createdAt:
        createdAt && Number.isFinite(Date.parse(createdAt))
          ? new Date(Date.parse(createdAt)).toISOString()
          : null,
    },
  };
}

const REVEAL_NAME_RE =
  /^(?:platform--[a-z][a-z0-9-]*?--|tenant--[a-z][a-z0-9-]{1,30}[a-z0-9]--|int--[a-z][a-z0-9-]{1,25}--[a-z][a-z0-9-]{1,30}[a-z0-9]--)[A-Za-z0-9_-]+$/;

/** Create a brand-new secret + version 1 atomically as the signed-in hub admin (#2303). */
export async function createHubSecret(
  opts: SecretEntryOptions,
  input: {
    name: string;
    value?: string;
    generate?: boolean;
    bytes?: number;
    encoding?: string;
    note?: string;
  },
): Promise<SecretEntryResult<SecretCreateOutcome>> {
  const name = input.name.trim();
  if (!SECRET_ENTRY_NAME_RE.test(name))
    return { ok: false, status: 400, notice: 'That is not a valid secret name.' };
  const generate = input.generate === true;
  const value = input.value ?? '';
  if (!generate) {
    if (!value.trim()) return { ok: false, status: 400, notice: 'Type a value first.' };
    if (new TextEncoder().encode(value).length > SECRET_ENTRY_MAX_BYTES)
      return { ok: false, status: 413, notice: 'The value is larger than 16 KiB.' };
  }
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const trimmedNote = (input.note ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, NOTE_MAX);
  const body: Record<string, unknown> = {
    name,
    ...(generate
      ? {
          generate: true,
          ...(input.bytes !== undefined ? { bytes: input.bytes } : {}),
          ...(input.encoding ? { encoding: input.encoding } : {}),
        }
      : { value }),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
  const r = await hubWrite<{
    name?: unknown;
    family?: unknown;
    kind?: unknown;
    version?: unknown;
    createdAt?: unknown;
  }>(opts, '/api/secrets/create', body);
  if (!r.ok)
    return {
      ok: false,
      status: r.status,
      notice: scrubValue(r.notice, value),
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  const family =
    r.data.family === 'platform' || r.data.family === 'tenant' || r.data.family === 'int'
      ? r.data.family
      : 'tenant';
  const kind = r.data.kind === 'generate' ? 'generate' : 'human';
  const version = str(r.data.version);
  const createdAt = str(r.data.createdAt);
  return {
    ok: true,
    data: {
      name,
      family,
      kind,
      version: version && /^\d{1,12}$/.test(version) ? version : null,
      createdAt:
        createdAt && Number.isFinite(Date.parse(createdAt))
          ? new Date(Date.parse(createdAt)).toISOString()
          : null,
    },
  };
}

/** Audited on-demand reveal/copy of a non-protected secret value as the signed-in hub admin (#2303). */
export async function revealHubSecret(
  opts: SecretEntryOptions,
  name: string,
  mode: 'view' | 'copy' = 'view',
): Promise<SecretEntryResult<SecretRevealOutcome>> {
  const clean = name.trim();
  if (!clean || clean.length > 255 || !REVEAL_NAME_RE.test(clean))
    return { ok: false, status: 400, notice: 'That is not a managed secret name.' };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const r = await hubWrite<{ name?: unknown; value?: unknown; mode?: unknown }>(
    opts,
    `/api/secrets/${encodeURIComponent(clean)}/reveal`,
    { mode },
  );
  if (!r.ok)
    return {
      ok: false,
      status: r.status,
      notice: r.notice,
      ...(reauth(r.status) ? { reauth: true } : {}),
    };
  if (typeof r.data.value !== 'string')
    return { ok: false, status: 502, notice: 'The Control API answered without a secret value.' };
  return {
    ok: true,
    data: {
      name: clean,
      value: r.data.value,
      mode: r.data.mode === 'copy' ? 'copy' : 'view',
    },
  };
}
