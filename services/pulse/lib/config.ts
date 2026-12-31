/**
 * Tenant runtime configuration (PRD 22.1 "Tenant runtime config" layer).
 *
 * Assembled once from the environment the chart renders (ConfigMap
 * pulse-config + Secret pulse-secrets) and validated against
 * schemas/pulse-config.json. Nothing in this image knows a tenant by name:
 * slug, realm, buckets and URLs all arrive here.
 */

import {
  isTenantLinkTemplate,
  TENANT_LINK_KEYS,
  type TenantLinkTemplates,
} from './hub/tenant-links';
import {
  type Env,
  getEnabledModules,
  getServiceUrls,
  isFeatureEnabled,
  pulseMode,
} from './modules';
import { validateAgainstSchema } from './schema';
import { parseSessionTimeoutsStrict } from './session-policy';

export interface PulseConfig {
  mode: 'hub' | 'spoke';
  tenant: { slug: string; displayName: string; profile: string; publicUrl?: string };
  auth: {
    keycloakUrl: string;
    realm: string;
    clientId: string;
    adminGroup: string;
    viewerGroup: string;
    sessionIdleSeconds: number;
    sessionMaxSeconds: number;
  };
  controlApi: { url: string; tokenPresent: boolean };
  buckets: { dashboards: string; datasets: string; docs?: string; assets?: string };
  features: Record<string, boolean>;
  modules: string[];
  serviceUrls: Record<string, string>;
  /** Website review (plan 2.4): page groups for the inventory, from WEBSITE_PAGE_GROUPS (JSON). */
  website: { pageGroups: WebsitePageGroup[] };
  /**
   * Hub only (HP16.1): URL templates for a tenant's own Pulse, boards (Planka) and threads (Mattermost), from
   * PULSE_TENANT_LINKS (JSON). Each is https with one `{slug}` placeholder. Not service URLs: no nav link-outs.
   */
  tenantLinks: TenantLinkTemplates;
  /** PageForge 2.0 optional settings (prefix inside assets/docs bucket and separate-origin static draw.io editor URL). */
  pageforge?: { prefix?: string; drawioEditorUrl?: string };
}

export interface WebsitePageGroup {
  id: string;
  label: string;
  /** Content repo glob, e.g. site/pages/learn/** */
  glob: string;
}

/** WEBSITE_PAGE_GROUPS: a JSON list of {id, label, glob}; the schema checks each entry. */
function pageGroups(env: Env): WebsitePageGroup[] {
  const raw = (env.WEBSITE_PAGE_GROUPS ?? '').trim();
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'pulse config: WEBSITE_PAGE_GROUPS is not valid JSON (expected a list of {id, label, glob})',
    );
  }
  if (!Array.isArray(parsed))
    throw new Error('pulse config: WEBSITE_PAGE_GROUPS must be a JSON list of {id, label, glob}');
  return parsed as WebsitePageGroup[];
}

/** PULSE_TENANT_LINKS: a JSON object {pulse?, boards?, threads?} of https templates with a `{slug}` placeholder. */
function tenantLinkTemplates(env: Env): TenantLinkTemplates {
  const raw = (env.PULSE_TENANT_LINKS ?? '').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'pulse config: PULSE_TENANT_LINKS is not valid JSON (expected an object of {pulse, boards, threads} URL templates)',
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'pulse config: PULSE_TENANT_LINKS must be a JSON object of {pulse, boards, threads} URL templates',
    );
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (!(TENANT_LINK_KEYS as readonly string[]).includes(k))
      throw new Error(
        `pulse config: PULSE_TENANT_LINKS has an unknown key ${k} (expected ${TENANT_LINK_KEYS.join(', ')})`,
      );
    if (!isTenantLinkTemplate(v))
      throw new Error(
        `pulse config: PULSE_TENANT_LINKS.${k} must be an https URL with one {slug} placeholder`,
      );
  }
  return parsed as TenantLinkTemplates;
}

/**
 * The hub's tenant link templates for a page, without the rest of the config. An invalid PULSE_TENANT_LINKS gives no
 * links here (buildConfig, and so /api/readyz, refuses it and the pod never goes ready).
 */
export function getTenantLinks(env: Env = process.env): TenantLinkTemplates {
  try {
    return tenantLinkTemplates(env);
  } catch {
    return {};
  }
}

function req(env: Env, name: string): string {
  const v = (env[name] ?? '').trim();
  if (!v) throw new Error(`pulse config: ${name} is required`);
  return v;
}
function opt(env: Env, name: string): string | undefined {
  const v = (env[name] ?? '').trim();
  return v || undefined;
}

/** Build the config object from env. Throws with a readable message when invalid. */
export function buildConfig(env: Env = process.env): PulseConfig {
  if (env.PULSE_MODE && env.PULSE_MODE !== 'spoke' && env.PULSE_MODE !== 'hub') {
    throw new Error('pulse config: PULSE_MODE must be spoke or hub');
  }
  const slug = req(env, 'PULSE_TENANT_SLUG');
  const features: Record<string, boolean> = {
    dashboards: isFeatureEnabled('dashboards', env),
    publicDashboards: isFeatureEnabled('publicDashboards', env),
    pageforge: isFeatureEnabled('pageforge', env),
    // The raw flag; the route gate and the nav also need the site module (modules.ts isFeatureEnabled).
    websiteReview: (env.FEATURE_WEBSITE_REVIEW ?? '').trim().toLowerCase() === 'true',
    integrations: isFeatureEnabled('integrations', env),
    githubGovernance: isFeatureEnabled('githubGovernance', env),
    // Spoke + docs bucket (no flag); a FEATURE_WIKI env value cannot override it.
    wiki: isFeatureEnabled('wiki', env),
  };
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('FEATURE_') && v !== undefined) {
      const id = k
        .slice('FEATURE_'.length)
        .toLowerCase()
        .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      if (!(id in features)) features[id] = v.trim().toLowerCase() === 'true';
    }
  }
  const sessionTimeouts = parseSessionTimeoutsStrict(env);
  const cfg: PulseConfig = {
    mode: pulseMode(env),
    tenant: {
      slug,
      displayName: opt(env, 'PULSE_CLIENT_NAME') ?? slug,
      profile: opt(env, 'PULSE_PROFILE') ?? (pulseMode(env) === 'hub' ? 'hub' : 'standard'),
      publicUrl: opt(env, 'PULSE_PUBLIC_URL'),
    },
    auth: {
      keycloakUrl: req(env, 'KEYCLOAK_URL').replace(/\/+$/, ''),
      realm: req(env, 'KEYCLOAK_REALM'),
      clientId: opt(env, 'KEYCLOAK_CLIENT_ID') ?? 'pulse',
      adminGroup: opt(env, 'PULSE_ADMIN_GROUP') ?? 'pulse-admins',
      viewerGroup: opt(env, 'PULSE_VIEWER_GROUP') ?? 'pulse-viewers',
      sessionIdleSeconds: sessionTimeouts.idleSeconds,
      sessionMaxSeconds: sessionTimeouts.maxSeconds,
    },
    controlApi: {
      url: req(env, 'CONTROL_API_URL').replace(/\/+$/, ''),
      tokenPresent: Boolean(opt(env, 'CONTROL_API_TOKEN')),
    },
    buckets: {
      dashboards: req(env, 'PULSE_DASHBOARDS_BUCKET'),
      datasets: req(env, 'PULSE_DATASETS_BUCKET'),
      docs: opt(env, 'PULSE_DOCS_BUCKET'),
      assets: opt(env, 'PULSE_ASSETS_BUCKET'),
    },
    features,
    modules: getEnabledModules(env),
    serviceUrls: getServiceUrls(env),
    website: { pageGroups: pageGroups(env) },
    tenantLinks: tenantLinkTemplates(env),
  };
  const pfPrefix = opt(env, 'PULSE_PAGEFORGE_PREFIX');
  const pfEditor = opt(env, 'PULSE_DRAWIO_EDITOR_URL');
  if (pfPrefix || pfEditor) {
    cfg.pageforge = {
      ...(pfPrefix ? { prefix: pfPrefix } : {}),
      ...(pfEditor ? { drawioEditorUrl: pfEditor } : {}),
    };
  }
  if (!cfg.tenant.publicUrl) delete cfg.tenant.publicUrl;
  if (!cfg.buckets.docs) delete cfg.buckets.docs;
  if (!cfg.buckets.assets) delete cfg.buckets.assets;
  const errors = validateAgainstSchema('pulse-config', cfg);
  if (errors.length) throw new Error(`pulse config invalid: ${errors.join('; ')}`);
  return cfg;
}

let cached: PulseConfig | null = null;

/** Process-wide config; fails closed on the first call when the environment is incomplete. */
export function getConfig(): PulseConfig {
  if (!cached) cached = buildConfig();
  return cached;
}

/** Test hook. */
export function resetConfigForTests(): void {
  cached = null;
}

/** OIDC issuer for the tenant realm. */
export function issuerUrl(cfg: PulseConfig = getConfig()): string {
  return `${cfg.auth.keycloakUrl}/realms/${cfg.auth.realm}`;
}
