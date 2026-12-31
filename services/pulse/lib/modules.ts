/**
 * Feature and module gates for the Pulse framework image (PRD 22.1).
 *
 * The same image serves spoke and hub profiles. Everything here is pure env -> boolean so the same functions can
 * run in the edge middleware, server components and unit tests.
 *
 * - PULSE_MODULES: comma-separated module ids the spoke opted into
 *   (rendered by charts/axle-spoke from modules.yaml). Unknown ids are kept
 *   (the fleet may add modules without an image rebuild) but only ids with a
 *   service URL get a card in the console.
 * - FEATURE_<NAME>=true|false: feature flags from pulse-values.yaml
 *   (`pulse.config.featureFlags`). Dashboards defaults off unless the flag says
 *   "true". PageForge defaults off and turns on when either `pageforge` is in
 *   PULSE_MODULES or FEATURE_PAGEFORGE is "true". The admin Integrations tab
 *   (FEATURE_INTEGRATIONS) is off by default too. The Wiki page has no flag:
 *   it follows the docs bucket (isWikiEnabled).
 */

/** Framework features with URL prefixes the route gate protects. */
export const FEATURE_ROUTE_PREFIXES = {
  dashboards: ['/dashboards', '/api/dashboards', '/api/datasets', '/kiosk'],
  publicDashboards: ['/public', '/api/public'],
  pageforge: ['/pageforge', '/api/pageforge'],
  websiteReview: ['/website', '/api/website'],
  // Admin Integrations tab (Teams package download); the tab itself lives on /admin.
  integrations: ['/api/admin/integrations'],
  // Opt-in GitHub Governance dashboard (default off on spokes).
  githubGovernance: ['/github', '/api/github'],
  // Built-in wiki page: the published spoke wiki from the tenant docs bucket (documents/wiki/).
  wiki: ['/wiki', '/api/wiki'],
} as const;

export type FeatureName = keyof typeof FEATURE_ROUTE_PREFIXES;

/** Env bag: process.env or a plain object in tests. */
export type Env = Record<string, string | undefined>;

export function pulseMode(env: Env = process.env): 'hub' | 'spoke' {
  return env.PULSE_MODE === 'hub' ? 'hub' : 'spoke';
}

export function isHubMode(env: Env = process.env): boolean {
  return pulseMode(env) === 'hub';
}

function flag(env: Env, name: string): boolean {
  return (env[name] ?? '').trim().toLowerCase() === 'true';
}

export function isFeatureEnabled(name: FeatureName, env: Env = process.env): boolean {
  switch (name) {
    case 'dashboards':
      return flag(env, 'FEATURE_DASHBOARDS');
    case 'publicDashboards':
      // Public sharing is a subset of dashboards: never on without the parent.
      return flag(env, 'FEATURE_DASHBOARDS') && flag(env, 'FEATURE_PUBLIC_DASHBOARDS');
    case 'pageforge':
      return isModuleEnabled('pageforge', env) || flag(env, 'FEATURE_PAGEFORGE');
    case 'websiteReview':
      // Website review (docs/plan/pulse-website-review-plan.md 2.4): the flag and the site module.
      return flag(env, 'FEATURE_WEBSITE_REVIEW') && hasSiteModule(env);
    case 'integrations':
      return flag(env, 'FEATURE_INTEGRATIONS');
    case 'githubGovernance':
      return flag(env, 'FEATURE_GITHUB_GOVERNANCE');
    case 'wiki':
      return isWikiEnabled(env);
  }
}

/**
 * The site module (modules/site) is on for this spoke: `site` in PULSE_MODULES
 * (modules.yaml), or a `serviceUrls.site` link-out (SITE_URL) where the module
 * list is not rendered.
 */
export function hasSiteModule(env: Env = process.env): boolean {
  return isModuleEnabled('site', env) || Boolean(getServiceUrls(env).site);
}

/**
 * The Website page's mode (WR17, PRD S1): "review" with the flag and the site
 * module; "setup" with the flag but no site module (the page offers pulse-admin
 * users "Set up the website", nothing else); "off" without the flag.
 */
export type WebsiteMode = 'off' | 'setup' | 'review';
export function websiteMode(env: Env = process.env): WebsiteMode {
  if (!flag(env, 'FEATURE_WEBSITE_REVIEW')) return 'off';
  return hasSiteModule(env) ? 'review' : 'setup';
}

/**
 * Built-in Wiki page (spoke only): on whenever the tenant docs bucket is
 * configured (PULSE_DOCS_BUCKET, `pulse.config.docsBucket`), where the content
 * repo publishes `wiki/**` to `documents/wiki/`. No flag: the bucket is the gate.
 */
export function isWikiEnabled(env: Env = process.env): boolean {
  return pulseMode(env) !== 'hub' && Boolean((env.PULSE_DOCS_BUCKET ?? '').trim());
}

/** Hub Pulse pending spoke lifecycle decisions. Off unless FEATURE_SPOKE_LIFECYCLE_DECISIONS=true. */
export function isSpokeLifecycleDecisionsEnabled(env: Env = process.env): boolean {
  return pulseMode(env) === 'hub' && flag(env, 'FEATURE_SPOKE_LIFECYCLE_DECISIONS');
}

export function isDashboardsEnabled(env: Env = process.env): boolean {
  return isFeatureEnabled('dashboards', env);
}
export function isPublicDashboardsEnabled(env: Env = process.env): boolean {
  return isFeatureEnabled('publicDashboards', env);
}
export function isPageforgeEnabled(env: Env = process.env): boolean {
  return isFeatureEnabled('pageforge', env);
}
/**
 * Dashboard documents (pulse.dashboard.v2, server-rendered HTML). A subset of
 * dashboards: never on without the parent. Off = v2 documents are skipped at
 * load with a warning and the `?render=v2` preview is unavailable.
 */
export function isDashboardsV2Enabled(env: Env = process.env): boolean {
  return flag(env, 'FEATURE_DASHBOARDS') && flag(env, 'FEATURE_DASHBOARDS_V2');
}

/** Modules the spoke opted into, lower-cased, deduplicated, in fleet order. */
export function getEnabledModules(env: Env = process.env): string[] {
  const seen = new Set<string>();
  for (const raw of (env.PULSE_MODULES ?? '').split(',')) {
    const m = raw.trim().toLowerCase();
    if (m && /^[a-z][a-z0-9-]{0,30}$/.test(m)) seen.add(m);
  }
  return [...seen];
}

export function isModuleEnabled(name: string, env: Env = process.env): boolean {
  return getEnabledModules(env).includes(name.toLowerCase());
}

/**
 * Service URLs the console links to. The chart renders every
 * `pulse.config.serviceUrls.<key>` as `<KEY>_URL`; this collects them back
 * into a map keyed by the lower-case id (chat, boards, crm, ...).
 */
export function getServiceUrls(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.endsWith('_URL') || !v) continue;
    // Skip the framework's own endpoints; they are not link-outs.
    if (
      k === 'CONTROL_API_URL' ||
      k === 'KEYCLOAK_URL' ||
      k === 'PULSE_PUBLIC_URL' ||
      k === 'PULSE_DRAWIO_EDITOR_URL' ||
      k === 'AUTH_URL'
    )
      continue;
    const id = k.slice(0, -4).toLowerCase().replace(/_/g, '-');
    if (/^https:\/\/[A-Za-z0-9./:_-]+$/.test(v) || /^\/[A-Za-z0-9./_-]*$/.test(v)) out[id] = v;
  }
  return out;
}

/**
 * True when `pathname` belongs to a framework feature that is not enabled.
 * The middleware returns 404 for these before authentication so a disabled
 * surface is indistinguishable from a missing one.
 */
/** Hub-only pages and APIs (hub-pulse plan section 3); /projects itself stays the spoke Boards page. */
export const HUB_ROUTE_PREFIXES = [
  '/assistant',
  '/fleet',
  '/models',
  '/model-usage/attribution',
  '/model-usage/budgets',
  '/model-usage/trends',
  '/spend',
  '/queue',
  '/support',
  '/projects/fleet',
  '/admin/hub-admin-assistant',
  '/admin/secrets',
  '/admin/merge-permissions',
  '/admin/github',
  '/api/hub',
] as const;

/**
 * Spoke-only APIs: the tenant console's `/api/admin/*` proxies (requests incl. writes, audit, tenant, documents,
 * actions, integrations) call the Control API with CONTROL_API_TOKEN. On the hub that token is the hub's Pulse
 * service token, so none of them may answer there. The hub Admin page reads the Control API on the server
 * (lib/hub/admin.ts, as the signed-in admin) and calls no /api/admin route; nothing is excepted.
 */
export const SPOKE_ONLY_ROUTE_PREFIXES = ['/api/admin'] as const;

export function isGatedPath(pathname: string, env: Env = process.env): boolean {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  if (HUB_ROUTE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'))) {
    if (pulseMode(env) !== 'hub') return true;
    if (
      (pathname === '/fleet/decisions' ||
        pathname.startsWith('/fleet/decisions/') ||
        pathname === '/api/hub/fleet/decisions' ||
        pathname.startsWith('/api/hub/fleet/decisions/')) &&
      !isSpokeLifecycleDecisionsEnabled(env)
    ) {
      return true;
    }
    return false;
  }
  if (
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    SPOKE_ONLY_ROUTE_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/')) &&
    pulseMode(env) === 'hub'
  ) {
    return true;
  }
  for (const name of Object.keys(FEATURE_ROUTE_PREFIXES) as FeatureName[]) {
    // /website stays reachable in setup mode; the review routes check the site module themselves (websiteGate).
    if (name === 'websiteReview' ? websiteMode(env) !== 'off' : isFeatureEnabled(name, env))
      continue;
    for (const prefix of FEATURE_ROUTE_PREFIXES[name]) {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      if (pathname === prefix || pathname.startsWith(prefix + '/')) return true;
    }
  }
  return false;
}
