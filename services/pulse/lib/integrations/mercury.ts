/**
 * Connect Mercury (PULSE-MERCURY-1). Client-safe: names, copy, and the allowlist for status answers.
 * The save posts only MERCURY_BANK_TOKEN through the existing credentials route. A test or status
 * answer is reduced to the fields the tile renders; token-shaped text is scrubbed first.
 */

export const MERCURY_SERVER = 'mercury';
export const MERCURY_TOKEN_KEY = 'MERCURY_BANK_TOKEN';
export const MERCURY_STATUS_URL = '/api/admin/integrations/mercury';
export const MERCURY_TEST_URL = '/api/admin/integrations/mercury/test';

export const MERCURY_READONLY =
  'Read-only. This connection lets your agents read Mercury accounts, transactions, and statements. It cannot move money.';

export const MERCURY_GUIDANCE =
  'Create a read-only API token in the Mercury dashboard (Settings → API tokens) and paste it here.';

export const MERCURY_STATUSES = ['not configured', 'configured', 'healthy', 'error'] as const;
export type MercuryStatusName = (typeof MERCURY_STATUSES)[number];

export interface MercuryView {
  permitted: boolean;
  status: MercuryStatusName;
  checkedAt: string | null;
  detail: string | null;
  pass: boolean | null;
}

/** Drop bearer tokens and token-shaped runs. Short status words stay. */
export function scrubProbeText(input: string): string {
  return String(input ?? '')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** Preview asks for one confirmation, for the bank token only. */
export function mercuryPreviewBody(): {
  step: 'preview';
  server: typeof MERCURY_SERVER;
  keys: [typeof MERCURY_TOKEN_KEY];
} {
  return { step: 'preview', server: MERCURY_SERVER, keys: [MERCURY_TOKEN_KEY] };
}

/** Confirm writes that one key. MERCURY_API_TOKEN is never included. */
export function mercuryConfirmBody(
  token: string,
  confirmationId: string,
): {
  step: 'confirm';
  server: typeof MERCURY_SERVER;
  values: { MERCURY_BANK_TOKEN: string };
  confirmationIds: { MERCURY_BANK_TOKEN: string };
} {
  return {
    step: 'confirm',
    server: MERCURY_SERVER,
    values: { [MERCURY_TOKEN_KEY]: token },
    confirmationIds: { [MERCURY_TOKEN_KEY]: confirmationId },
  };
}

export function formatCheckedAt(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** Keep permitted, status, the check time, a scrubbed detail, and pass/fail. Drop every other field. */
export function readMercuryAnswer(body: unknown): MercuryView {
  const b =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  let status: MercuryStatusName = 'not configured';
  if (typeof b.status === 'string' && (MERCURY_STATUSES as readonly string[]).includes(b.status))
    status = b.status as MercuryStatusName;
  else if (b.pass === true) status = 'healthy';
  else if (b.pass === false) status = 'error';
  else if (b.configured === true) status = 'configured';
  const checkedAt =
    typeof b.checkedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(b.checkedAt)
      ? b.checkedAt
      : null;
  const rawDetail = typeof b.detail === 'string' ? b.detail : '';
  const detail = rawDetail.trim() ? scrubProbeText(rawDetail) : null;
  return {
    permitted: b.permitted !== false,
    status,
    checkedAt,
    detail,
    pass: typeof b.pass === 'boolean' ? b.pass : null,
  };
}
