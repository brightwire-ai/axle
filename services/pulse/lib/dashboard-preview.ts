/**
 * Read-only dashboard PR preview validation and Control API token consumption (PL F7 / Q6, L302).
 *
 * Pre-merge PR previews render a candidate `pulse.dashboard.v2` document without writing to the
 * dashboards bucket or merging the pull request. Defense-in-depth rules enforced here:
 *   1. Schema MUST be `pulse.dashboard.v2` (v1 documents and unknown schemas fail closed).
 *   2. `embed` blocks and `html-kiosk` panels are unconditionally refused anywhere in the tree.
 *   3. `visibility: "public"` is unconditionally refused (PR previews are signed-in tenant only).
 *   4. Ephemeral preview tokens are consumed once from Control API using Pulse's own service token
 *      and never echoed in replies or errors.
 *   5. Scoped viewer-only render sessions may access `/dashboards/preview` only when bound to it.
 */

import { isViewer, type PulseUser } from '@/lib/auth-types';
import { DASHBOARD_V2_SCHEMA, type DashboardDocV2, walkBlocks } from '@/lib/dashboards/v2/types';
import { validateDashboardV2 } from '@/lib/dashboards/v2/validate';
import { isDashboardScopedPath } from '@/lib/operator';

export const DASHBOARD_PREVIEW_PATH = '/dashboards/preview';
export const MAX_PREVIEW_BODY_BYTES = 256 * 1024;
const PREVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MAX_WALK_DEPTH = 10;

export interface DashboardPreviewMeta {
  repo?: string;
  path?: string;
  sha?: string;
  pr?: number | null;
  theme?: 'light' | 'dark';
}

export interface PreviewDeps {
  baseUrl?: string;
  token?: string;
  slug?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type PreviewValidationResult =
  | { ok: true; doc: DashboardDocV2 }
  | { ok: false; errors: string[] };

export type PreviewConsumeResult =
  | { ok: true; doc: DashboardDocV2; meta: DashboardPreviewMeta }
  | { ok: false; status: number; error: string };

export function isValidPreviewToken(raw: unknown): raw is string {
  return typeof raw === 'string' && PREVIEW_TOKEN_RE.test(raw);
}

function scanDisallowedFeatures(value: unknown, depth = 0, state = { nodes: 0 }): string[] {
  if (depth > MAX_WALK_DEPTH || state.nodes > 2000) {
    return ['dashboard exceeded maximum preview inspection depth'];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      out.push(...scanDisallowedFeatures(item, depth + 1, state));
    }
    return out;
  }
  if (typeof value !== 'object' || value === null) return [];
  state.nodes += 1;
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  if (obj.type === 'embed') {
    errors.push('embed blocks are not allowed in dashboard PR previews');
  }
  if (obj.type === 'html-kiosk') {
    errors.push('html-kiosk panels are not allowed in dashboard PR previews');
  }
  if (Object.hasOwn(obj, 'embed') && obj.embed != null) {
    errors.push('embed properties are not allowed in dashboard PR previews');
  }
  for (const key of ['blocks', 'panels', 'widgets', 'sections', 'items', 'children']) {
    if (obj[key] !== undefined) {
      errors.push(...scanDisallowedFeatures(obj[key], depth + 1, state));
    }
  }
  return errors;
}

/**
 * Validate a candidate dashboard document for pre-merge PR preview.
 * Fails closed on v1, unknown schemas, `embed`, `html-kiosk`, `visibility: "public"`,
 * or any `pulse.dashboard.v2` schema violation.
 */
export function validateDashboardPreviewDoc(input: unknown): PreviewValidationResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, errors: ['dashboard preview document must be a JSON object'] };
  }
  const raw = input as Record<string, unknown>;
  const errors: string[] = [];
  if (raw.schema === 'pulse.dashboard.v1') {
    errors.push('v1 dashboards are not supported for PR preview (use pulse.dashboard.v2)');
  } else if (raw.schema !== DASHBOARD_V2_SCHEMA) {
    errors.push(`schema must be "${DASHBOARD_V2_SCHEMA}"`);
  }
  if (raw.visibility === 'public') {
    errors.push('public dashboards cannot be previewed before merge');
  }
  const disallowed = scanDisallowedFeatures(raw);
  for (const err of disallowed) {
    if (!errors.includes(err)) errors.push(err);
  }
  const v2Errors = validateDashboardV2(raw);
  for (const err of v2Errors) {
    if (!errors.includes(err)) errors.push(err);
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const doc = raw as unknown as DashboardDocV2;
  // Double check via typed block walker that no embed block slipped through.
  for (const b of walkBlocks(doc.blocks)) {
    if (b.type === 'embed') {
      return { ok: false, errors: ['embed blocks are not allowed in dashboard PR previews'] };
    }
  }
  return { ok: true, doc };
}

/**
 * Verify the signed-in user may view or run a dashboard PR preview at `pathname`.
 * Signed-in viewers pass; viewerOnly render sessions pass ONLY when scoped to `pathname`.
 */
export function previewMayProceed(
  user: PulseUser | undefined,
  pathname: string = DASHBOARD_PREVIEW_PATH,
): { ok: true } | { ok: false; status: 401 | 403; error: string } {
  if (!user) {
    return { ok: false, status: 401, error: 'Unauthorized: sign in required' };
  }
  if (!isViewer(user)) {
    return { ok: false, status: 403, error: 'Forbidden: viewer access required' };
  }
  if (user.viewerOnly === true) {
    if (!isDashboardScopedPath(user.allowedPath) || user.allowedPath !== pathname) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: viewer-only session is not scoped to this preview path',
      };
    }
  }
  return { ok: true };
}

function previewDeps(d: PreviewDeps = {}) {
  return {
    baseUrl: (d.baseUrl ?? process.env.CONTROL_API_URL ?? '').replace(/\/+$/, ''),
    token: (d.token ?? process.env.CONTROL_API_TOKEN ?? '').trim(),
    slug: d.slug ?? process.env.PULSE_TENANT_SLUG ?? '',
    fetchImpl: d.fetchImpl ?? fetch,
    timeoutMs: d.timeoutMs ?? 10_000,
  };
}

/**
 * Atomically consume one ephemeral dashboard PR preview token from the Control API using this
 * Pulse's own service token, then independently re-validate the returned document fail-closed.
 */
export async function consumeDashboardPreview(
  previewToken: unknown,
  d: PreviewDeps = {},
): Promise<PreviewConsumeResult> {
  if (!isValidPreviewToken(previewToken)) {
    return { ok: false, status: 400, error: 'Invalid or missing dashboard preview token.' };
  }
  const x = previewDeps(d);
  if (!x.baseUrl || !x.token || !x.slug) {
    return {
      ok: false,
      status: 503,
      error: 'Control API is not configured for dashboard previews.',
    };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), x.timeoutMs);
  try {
    const res = await x.fetchImpl(
      `${x.baseUrl}/api/tenants/${encodeURIComponent(x.slug)}/pulse/dashboard-previews/consume`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${x.token}`,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: previewToken }),
        signal: ctrl.signal,
        cache: 'no-store',
      },
    );
    if (!res.ok) {
      if (res.status === 410) {
        return {
          ok: false,
          status: 410,
          error: 'Dashboard preview token expired or already used.',
        };
      }
      if (res.status === 404) {
        return { ok: false, status: 404, error: 'Dashboard preview token not found.' };
      }
      return {
        ok: false,
        status: res.status === 403 ? 403 : 502,
        error: 'Dashboard preview refused.',
      };
    }
    const body = (await res.json().catch(() => null)) as {
      document?: unknown;
      meta?: DashboardPreviewMeta;
    } | null;
    const check = validateDashboardPreviewDoc(body?.document);
    if (!check.ok) {
      return {
        ok: false,
        status: 422,
        error: `Dashboard preview document rejected: ${check.errors[0]}`,
      };
    }
    const meta: DashboardPreviewMeta = body?.meta && typeof body.meta === 'object' ? body.meta : {};
    return { ok: true, doc: check.doc, meta };
  } catch {
    return {
      ok: false,
      status: 502,
      error: 'Could not reach Control API to load dashboard preview.',
    };
  } finally {
    clearTimeout(timer);
  }
}
