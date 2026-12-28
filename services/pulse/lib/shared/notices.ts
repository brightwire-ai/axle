/**
 * Shared plain-language notices for Hub and Spoke Pulse pages (#2299, promoted from lib/hub/notices.ts).
 *
 * Client-safe: imports no server/token modules. Technical notices (scope names, HTTP statuses, Control API
 * routes and env vars) are translated into plain language for people, while the original technical string
 * stays in `detail` for the `title` attribute and "Details" disclosure.
 */

export interface PlainNotice {
  /** What a person reads: no scope names, routes or env vars. */
  text: string;
  /** The original technical notice, for the title attribute and the "Details" disclosure; null when nothing was hidden. */
  detail: string | null;
}

/** What a Control API scope gives access to, in words. */
export const SCOPE_WORDS: Record<string, string> = {
  'fleet:read': 'fleet data',
  'tenants:read': 'the tenant list',
  'audit:read': 'audit records',
  'requests:read': 'requests',
  'requests:approve': 'request decisions',
  'diagnostics:read': 'workload diagnostics',
  'releases:read': 'releases',
  'repos:read': 'GitHub repository data',
  'telemetry:read': 'tenant telemetry',
  'runners:read': 'runner and review data',
  'reviews:post': 'runner and review data',
  'cost:read': 'spend data',
  'llmproxy:read': 'model key data',
  'tickets:read': 'tickets',
  'model-auth': 'model sign-ins',
  'secrets:read-meta': 'secret names and metadata',
};

const ASK_ADMIN = '(ask the hub admin)';

/** `fleet:read` -> "fleet data"; an unknown scope -> "this data". */
export function scopeWords(scope: string | null | undefined): string {
  return (scope && SCOPE_WORDS[scope]) || 'this data';
}

/** Technical markers that must not reach the visible text: backticked names, scopes, env vars, routes, status codes. */
const TECHNICAL =
  /`|\b[a-z-]+:(?:read|write|approve|decide|attest|post|create)\b|\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b|\/api\/|HUB_ROUTES|\b(?:401|403|404|5\d\d)\b/;

const RULES: { re: RegExp; text: (m: RegExpMatchArray) => string }[] = [
  // hubNotice 403 with a scope: the Pulse service token lacks it.
  {
    re: /^Not available: the Pulse token lacks `([^`]+)`/,
    text: (m) => `Not available yet: Pulse needs access to ${scopeWords(m[1])} ${ASK_ADMIN}.`,
  },
  {
    re: /^Not available: the Pulse token is not allowed to read this/,
    text: () => `Not available yet: Pulse is not allowed to read this ${ASK_ADMIN}.`,
  },
  {
    re: /^Not available: the Control API rejected the Pulse token/,
    text: () => `Not available: the hub did not accept Pulse's sign-in ${ASK_ADMIN}.`,
  },
  {
    re: /^Not available: the hub Control API is not configured/,
    text: () => `Not available: Pulse is not connected to the hub yet ${ASK_ADMIN}.`,
  },
  {
    re: /^Not available: Pulse does not call this Control API route/,
    text: () => 'Not available: Pulse does not offer this.',
  },
  {
    re: /^Not available: this Control API does not serve the route yet/,
    text: () => 'Not available yet: the hub does not offer this.',
  },
  {
    re: /^Not available: the Control API did not answer/,
    text: () => 'Not available right now: the hub did not answer. Reload in a moment.',
  },
  {
    re: /^Not available: the Control API answered without JSON/,
    text: () => 'Not available right now: the hub sent an unreadable answer. Reload in a moment.',
  },
  {
    re: /^Not available: the (.+) answer was malformed/,
    text: (m) => `Not available right now: the hub sent an unreadable ${m[1]} answer.`,
  },
  // Break-glass reads need a hub admin's own sign-in (queue.ts and admin.ts forbidden notices).
  {
    re: /^Not available: break-glass windows/,
    text: () =>
      'Not available: break-glass windows are shown to hub admins signed in as themselves.',
  },
  // humanNotice: the admin's own token was refused.
  {
    re: /^Your hub sign-in was not accepted/,
    text: () =>
      'Your hub sign-in was not accepted. Sign in again; if it keeps happening, ask the hub admin.',
  },
  {
    re: /^The Control API refused this for your account/,
    text: () =>
      'The hub refused this for your account. Hub admin actions need hub admin membership (ask a hub admin).',
  },
  {
    re: /^Sign in again: this action runs as you/,
    text: () => 'Sign in again: this runs as you, and your hub sign-in has ended.',
  },
  {
    re: /^Not available without the tenant list\./,
    text: () => 'Not available without the tenant list.',
  },
  { re: /^(Model sign-ins are visible to hub admins only\.)/, text: (m) => m[1] },
  // hubNotice 503 / other status: keep a reason only when it carries no technical markers.
  {
    re: /^Not available: (.+) \(503\)\.?$/,
    text: (m) =>
      TECHNICAL.test(m[1])
        ? 'Not available right now: a data source behind the hub is not set up.'
        : `Not available right now: ${m[1]}.`,
  },
  {
    re: /^Not available: the Control API returned \d+/,
    text: () => 'Not available right now: the hub could not answer this. Reload in a moment.',
  },
  // Spoke BFF error shapes (app/admin, app/website, components/dashboards).
  {
    re: /^Control API not configured for this Pulse\.?$/i,
    text: () => 'Not available: Pulse is not connected to the hub yet.',
  },
  {
    re: /^Unexpected response \(HTTP \d+\)\.?$/,
    text: () =>
      'Not available right now: Pulse received an unexpected response. Reload in a moment.',
  },
  {
    re: /^Could not load dashboards \(HTTP \d+\)\.?$/,
    text: () => 'Could not load dashboards right now. Reload in a moment.',
  },
  {
    re: /^(?:HTTP \d+|Pulse returned (?:HTTP )?\d+)\.?$/,
    text: () => 'Not available right now. Reload in a moment.',
  },
  {
    re: /^Control API:\s*(.+)$/,
    text: (m) => (TECHNICAL.test(m[1]) ? 'Not available right now. Details below.' : m[1]),
  },
];

/**
 * The plain text for a technical notice. Known shapes get their own wording; anything else that still carries a
 * technical marker gets a generic sentence with the original in `detail`; plain text passes through.
 */
export function plainNotice(notice: string | null | undefined): PlainNotice {
  const raw = (notice ?? '').trim();
  if (!raw) return { text: 'Not available right now.', detail: null };
  for (const rule of RULES) {
    const m = raw.match(rule.re);
    if (m) {
      const text = rule.text(m);
      return { text, detail: text === raw ? null : raw };
    }
  }
  if (TECHNICAL.test(raw)) return { text: 'Not available right now. Details below.', detail: raw };
  return { text: raw, detail: null };
}

/** A section prefix ("Audit") plus the plain text: "Audit: Not available yet: ...". */
export function sectionNotice(
  what: string | null | undefined,
  notice: string | null | undefined,
): PlainNotice {
  const p = plainNotice(notice);
  return what ? { text: `${what}: ${p.text}`, detail: p.detail } : p;
}

/** Fixed plain notices used across spoke Pulse pages (technical wording kept in `detail`). */
export const SPOKE_PLAIN = {
  controlApiNotConfigured: {
    text: 'Not available: Pulse is not connected to the hub yet. Tenant status, audit and requests are unavailable until the hub connection is configured.',
    detail: 'CONTROL_API_TOKEN is not configured for this Pulse.',
  },
  websiteControlApiNotConfigured: {
    text: 'Not available: Pulse is not connected to the hub yet, so website status is unavailable.',
    detail: 'CONTROL_API_TOKEN is not configured for this Pulse.',
  },
} as const satisfies Record<string, PlainNotice>;
