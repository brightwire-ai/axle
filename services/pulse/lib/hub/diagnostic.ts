import { HUMAN_REQUIRED, hubClient, hubWrite, SLUG_RE } from './control-api';
import { plainNotice } from './notices';

/**
 * Run diagnostic from hub Pulse (HP18), as the signed-in hub admin. The Control API admits a hub-realm hub-admin
 * human on the directive routes by role (app.js HUB_ADMIN_DIRECTIVE_ROUTES) and only for `run-diagnostic`
 * and the model-auth types; HUB_ROUTES narrows the POST to `run-diagnostic` here (bodyTypes).
 *
 *   preview  GET  /api/tenants/:slug                     the tenant exists; Pulse explains the probe (the Control API
 *                                                        takes no confirmation for this directive, so the preview is
 *                                                        Pulse's own step and nothing is reserved)
 *   send     POST /api/tenants/:slug/directives          {type: "run-diagnostic", reason, ticket?}
 *   status   GET  /api/tenants/:slug/directives/:id      polled by the browser through the Pulse route (~60 s)
 *
 * The result is reduced to safe fields (diagnosticSummary): health flags, versions, layer names, counts and ids.
 * Never logs, hashes, file lists, backup object paths or error stacks.
 */

export const DIAGNOSTIC_TYPE = 'run-diagnostic';
export const DIRECTIVE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const REASON_MIN = 3;
export const REASON_MAX = 200;
export const TICKET_MAX = 120;
export { POLL_INTERVAL_MS, POLL_SECONDS } from './diagnostic-gate';
export const TERMINAL = new Set(['done', 'failed', 'rejected', 'timed-out']);

export interface DiagnosticOptions {
  humanToken: string | null | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type DiagnosticResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; notice: string; detail?: string | null; reauth?: boolean };

export interface DiagnosticPreview {
  slug: string;
  displayName: string | null;
  /** What happens on Confirm, in plain words. */
  effect: string;
  /** The audit event the Control API writes, and the stream it lands on. */
  auditEvent: string;
  auditStream: string;
}

export interface DiagnosticSummary {
  /** Only these fields reach the browser. */
  gatewayHealth: string | null;
  gatewayLive: string | null;
  gatewayReady: string | null;
  paused: boolean | null;
  packVersion: string | null;
  openclawVersion: string | null;
  observedOpenclawVersion: string | null;
  chartOpenclawVersion: string | null;
  openclawRuntimeSupported: boolean | null;
  /** Layer names whose hash differs from what the sidecar expects (a security stop when not empty). */
  expectedMismatch: string[];
  baselineMismatch: string[];
  plugins: { count: number; policyEngine: boolean } | null;
  channels: { total: number; notConnected: string[] } | null;
  cron: { total: number; failing: string[] } | null;
  agents: string[];
  backup: { lastSuccessAt: string | null; failing: boolean } | null;
  /** Optional spoke-path Firecrawl web-scrape smoke result when checks: ["web-scrape"] was requested. */
  webScrape: {
    ok: boolean;
    status: number | null;
    pages: number;
    markdownBytes: number;
    error: string | null;
  } | null;
  /** The surface could not be read (plugins, channels, cron, agents "not reported"). */
  surfaceMissing: boolean;
  /** One short line for a failed or rejected directive; never a stack or log. */
  error: string | null;
  /** healthy | attention | unknown (from the fields above). */
  verdict: 'healthy' | 'attention' | 'unknown';
  /** Plain reasons behind an "attention" verdict. */
  reasons: string[];
}

export interface DiagnosticStatus {
  id: string;
  slug: string;
  status: string;
  terminal: boolean;
  createdAt: string | null;
  completedAt: string | null;
  summary: DiagnosticSummary | null;
}

const TOKEN_RE = /^[A-Za-z0-9._:@/+ -]{1,80}$/;
const token = (v: unknown): string | null => (typeof v === 'string' && TOKEN_RE.test(v) ? v : null);
const tokens = (v: unknown, max = 20): string[] =>
  Array.isArray(v)
    ? v
        .map(token)
        .filter((x): x is string => x !== null)
        .slice(0, max)
    : [];
const iso = (v: unknown): string | null =>
  typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z?$/.test(v) &&
  Number.isFinite(Date.parse(v))
    ? v
    : null;
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
const status = (v: unknown): string | null => (typeof v === 'number' ? String(v) : token(v));

/** First line of an error message, without paths or long text: at most 160 characters. */
export function shortError(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const line = v.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  if (/-----BEGIN|(?:axh_|axt_|sk-|ghp_|eyJ)[A-Za-z0-9]/.test(line)) return '[redacted]';
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** The safe summary of a run-diagnostic result (services/sidecar/src/handlers.js `diagnostic`). */
export function diagnosticSummary(result: unknown, directiveStatus: string): DiagnosticSummary {
  const r = obj(result) ?? {};
  const gateway = obj(r.gateway);
  const layers = obj(r.layers);
  const surface = obj(r.surface);
  const backup = obj(r.backup);
  const webScrapeRaw = obj(r.webScrape);
  const openclawRuntime = obj(r.openclawRuntime);
  const observedOpenclawVersion =
    token(r.observedOpenclawVersion) ?? token(openclawRuntime?.observedVersion);
  const chartOpenclawVersion =
    token(r.chartOpenclawVersion) ?? token(openclawRuntime?.chartVersion);
  const openclawRuntimeSupported = bool(openclawRuntime?.supported);
  const openclawVersion = observedOpenclawVersion ?? token(r.openclawVersion);
  const surfaceMissing = !surface || typeof surface.error === 'string';
  const pluginIds =
    surface && Array.isArray(surface.plugins)
      ? surface.plugins
          .map((p) => (typeof p === 'string' ? p : obj(p)?.id))
          .filter((p): p is string => typeof p === 'string')
      : null;
  const channelList =
    surface && Array.isArray(surface.channels)
      ? surface.channels.map(obj).filter((c): c is Record<string, unknown> => c !== null)
      : null;
  const cronList =
    surface && Array.isArray(surface.cron)
      ? surface.cron.map(obj).filter((c): c is Record<string, unknown> => c !== null)
      : null;
  const summary: DiagnosticSummary = {
    gatewayHealth: token(gateway?.health),
    gatewayLive: status(gateway?.live),
    gatewayReady: status(gateway?.ready),
    paused: bool(r.paused),
    packVersion: token(r.packVersion),
    openclawVersion,
    observedOpenclawVersion,
    chartOpenclawVersion,
    openclawRuntimeSupported,
    expectedMismatch: tokens(layers?.expectedMismatch),
    baselineMismatch: tokens(layers?.baselineMismatch),
    plugins:
      pluginIds && !surfaceMissing
        ? { count: pluginIds.length, policyEngine: pluginIds.includes('policy-engine') }
        : null,
    channels:
      channelList && !surfaceMissing
        ? {
            total: channelList.length,
            notConnected: channelList
              .filter((c) => c.connected !== true)
              .map(
                (c) => [token(c.channel), token(c.account)].filter(Boolean).join('/') || 'unnamed',
              )
              .slice(0, 20),
          }
        : null,
    cron:
      cronList && !surfaceMissing
        ? {
            total: cronList.length,
            failing: cronList
              .filter((c) => typeof c.consecutiveErrors === 'number' && c.consecutiveErrors >= 3)
              .map((c) => token(c.id) ?? 'unnamed')
              .slice(0, 20),
          }
        : null,
    agents:
      surface && !surfaceMissing && Array.isArray(surface.agents)
        ? surface.agents
            .map((a) => token(obj(a)?.id))
            .filter((a): a is string => a !== null)
            .slice(0, 30)
        : [],
    backup: backup
      ? { lastSuccessAt: iso(backup.lastSuccessAt), failing: Boolean(backup.lastError) }
      : null,
    webScrape: webScrapeRaw
      ? {
          ok: webScrapeRaw.ok === true,
          status:
            typeof webScrapeRaw.status === 'number' && Number.isInteger(webScrapeRaw.status)
              ? webScrapeRaw.status
              : null,
          pages:
            typeof webScrapeRaw.pages === 'number' && Number.isFinite(webScrapeRaw.pages)
              ? webScrapeRaw.pages
              : 0,
          markdownBytes:
            typeof webScrapeRaw.markdownBytes === 'number' &&
            Number.isFinite(webScrapeRaw.markdownBytes)
              ? webScrapeRaw.markdownBytes
              : 0,
          error: shortError(webScrapeRaw.error),
        }
      : null,
    surfaceMissing,
    error:
      directiveStatus === 'done'
        ? null
        : (shortError(r.error) ??
          (directiveStatus === 'timed-out'
            ? "The tenant's sidecar did not answer in time."
            : null)),
    verdict: 'unknown',
    reasons: [],
  };
  const reasons: string[] = [];
  if (directiveStatus !== 'done')
    reasons.push(
      directiveStatus === 'rejected'
        ? 'The sidecar refused the diagnostic.'
        : directiveStatus === 'timed-out'
          ? 'The diagnostic timed out.'
          : 'The diagnostic failed.',
    );
  if (summary.gatewayHealth && summary.gatewayHealth !== 'ok')
    reasons.push(`Gateway health is ${summary.gatewayHealth}.`);
  if (summary.paused) reasons.push('The tenant is paused.');
  if (summary.expectedMismatch.length)
    reasons.push(
      `Layers differ from what was deployed (${summary.expectedMismatch.join(', ')}): do not restart; report it.`,
    );
  if (summary.plugins && summary.plugins.count > 0 && !summary.plugins.policyEngine)
    reasons.push('The policy engine plugin is not loaded.');
  if (summary.channels?.notConnected.length)
    reasons.push(`Not connected: ${summary.channels.notConnected.join(', ')}.`);
  if (summary.cron?.failing.length)
    reasons.push(`Scheduled jobs failing: ${summary.cron.failing.join(', ')}.`);
  if (summary.backup?.failing) reasons.push('The last backup failed.');
  if (summary.webScrape && !summary.webScrape.ok) {
    const code = summary.webScrape.status ? ` (status ${summary.webScrape.status})` : '';
    reasons.push(
      `Web scrape check failed${code}${summary.webScrape.error ? `: ${summary.webScrape.error}` : '.'}`,
    );
  }
  if (summary.openclawRuntimeSupported === false) {
    const detail = shortError(openclawRuntime?.reason);
    reasons.push(
      detail
        ? `OpenClaw runtime unsupported: ${detail.replace(/\.$/, '')}.`
        : summary.observedOpenclawVersion === 'unknown'
          ? 'Observed OpenClaw runtime version is unknown.'
          : `Observed OpenClaw runtime ${summary.observedOpenclawVersion ?? 'unknown'} is unsupported.`,
    );
  }
  summary.reasons = reasons;
  summary.verdict = reasons.length
    ? 'attention'
    : directiveStatus === 'done' && summary.gatewayHealth === 'ok'
      ? 'healthy'
      : 'unknown';
  return summary;
}

const reauth = (s: number) => s === 401;
function fail(r: { status: number; notice: string }): DiagnosticResult<never> {
  const p = plainNotice(r.notice);
  return {
    ok: false,
    status: r.status,
    notice: p.text,
    detail: p.detail,
    ...(reauth(r.status) ? { reauth: true } : {}),
  };
}

/** Step 1: the tenant exists (read as the admin) and what the probe does. Nothing is sent. */
export async function previewDiagnostic(
  opts: DiagnosticOptions,
  slug: string,
): Promise<DiagnosticResult<DiagnosticPreview>> {
  if (!SLUG_RE.test(slug)) return { ok: false, status: 404, notice: 'Unknown tenant.' };
  if (!opts.humanToken)
    return { ok: false, status: 401, notice: plainNotice(HUMAN_REQUIRED).text, reauth: true };
  const read = await hubClient({
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
    humanToken: opts.humanToken,
    token: '',
  }).read<{ displayName?: unknown }>(`/api/tenants/${slug}`);
  if (!read.ok)
    return read.status === 404
      ? { ok: false, status: 404, notice: 'The hub does not know this tenant.' }
      : fail(read);
  const name =
    typeof read.data?.displayName === 'string' ? read.data.displayName.slice(0, 120) : null;
  return {
    ok: true,
    data: {
      slug,
      displayName: name,
      effect: `Asks ${slug}'s sidecar for a read-only health check of its gateway: health, versions, layer drift, loaded plugins, channel connections, scheduled jobs and the last backup. Nothing is restarted or changed. It waits behind any other directive for this tenant and runs inside the tenant's gateway pod.`,
      auditEvent: 'directive.created',
      auditStream: slug,
    },
  };
}

/** Step 2: send the directive as the admin. */
export async function sendDiagnostic(
  opts: DiagnosticOptions,
  slug: string,
  input: { reason?: unknown; ticket?: unknown },
): Promise<DiagnosticResult<DiagnosticStatus>> {
  if (!SLUG_RE.test(slug)) return { ok: false, status: 404, notice: 'Unknown tenant.' };
  const reason = typeof input.reason === 'string' ? input.reason.replace(/\s+/g, ' ').trim() : '';
  if (reason.length < REASON_MIN || reason.length > REASON_MAX)
    return {
      ok: false,
      status: 400,
      notice: `Give a reason of ${REASON_MIN} to ${REASON_MAX} characters.`,
    };
  const ticket = typeof input.ticket === 'string' ? input.ticket.trim() : '';
  if (ticket.length > TICKET_MAX)
    return {
      ok: false,
      status: 400,
      notice: `The ticket reference is longer than ${TICKET_MAX} characters.`,
    };
  if (!opts.humanToken)
    return { ok: false, status: 401, notice: plainNotice(HUMAN_REQUIRED).text, reauth: true };
  const body: Record<string, unknown> = { type: DIAGNOSTIC_TYPE, reason };
  if (ticket) body.ticket = ticket;
  const sent = await hubWrite<unknown>(opts, `/api/tenants/${slug}/directives`, body);
  if (!sent.ok)
    return sent.status === 404
      ? { ok: false, status: 404, notice: 'The hub does not know this tenant.' }
      : fail(sent);
  const view = statusView(slug, sent.data);
  return view
    ? { ok: true, data: view }
    : {
        ok: false,
        status: 502,
        notice: 'The hub answered with something other than a diagnostic.',
      };
}

/** Step 3 (polled): the directive's status and, once terminal, the safe summary. */
export async function readDiagnostic(
  opts: DiagnosticOptions,
  slug: string,
  id: string,
): Promise<DiagnosticResult<DiagnosticStatus>> {
  if (!SLUG_RE.test(slug) || !DIRECTIVE_ID_RE.test(id))
    return { ok: false, status: 404, notice: 'Unknown diagnostic.' };
  if (!opts.humanToken)
    return { ok: false, status: 401, notice: plainNotice(HUMAN_REQUIRED).text, reauth: true };
  const r = await hubClient({
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
    humanToken: opts.humanToken,
    token: '',
  }).read<unknown>(`/api/tenants/${slug}/directives/${id}`);
  if (!r.ok)
    return r.status === 404
      ? { ok: false, status: 404, notice: 'The hub no longer knows this diagnostic.' }
      : fail(r);
  const view = statusView(slug, r.data);
  // The route also serves model-auth directives to a hub admin: anything else is not this flow's to show.
  return view
    ? { ok: true, data: view }
    : { ok: false, status: 404, notice: 'This is not a diagnostic.' };
}

/** A run-diagnostic directive record as the browser sees it (null for any other type). */
export function statusView(slug: string, data: unknown): DiagnosticStatus | null {
  const d = obj(data);
  if (!d || d.type !== DIAGNOSTIC_TYPE || typeof d.id !== 'string' || !DIRECTIVE_ID_RE.test(d.id))
    return null;
  const st = token(d.status) ?? 'unknown';
  const terminal = TERMINAL.has(st);
  return {
    id: d.id,
    slug,
    status: st,
    terminal,
    createdAt: iso(d.createdAt),
    completedAt: iso(d.completedAt),
    summary: terminal ? diagnosticSummary(d.result, st) : null,
  };
}
