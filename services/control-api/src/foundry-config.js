// Foundry read configuration shared by the Control API handlers and the Axle MCP catalog.
// A hub lists foundry_* only when foundrySettings would enable the handlers. Empty settings
// disable the reads. A partial setting is a startup error for the Control API and is not enabled
// here, so the catalog does not advertise tools the process would refuse to start with.

export const FOUNDRY_NOT_CONFIGURED =
  'foundry reads are not configured (AXLE_CLOUD_PROVIDER=azure, AZURE_SUBSCRIPTION_ID, FOUNDRY_RESOURCE_GROUP, FOUNDRY_ACCOUNT, FOUNDRY_LOCATION)';

export const FOUNDRY_PREPARE_DISABLED =
  'foundry prepare is not enabled (FOUNDRY_PREPARE_ENABLED=true)';

export const LOCATION_RE = /^[a-z0-9]{1,32}$/;
const RG_RE = /^[A-Za-z0-9][A-Za-z0-9._()-]{0,88}$/;
const ACCOUNT_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Env -> foundry config. Throws Error (config.js wraps it as ConfigError). Disabled unless the
 * provider is azure and the account, group, and region are all set.
 */
export function foundrySettings(env, cloud) {
  const resourceGroup = String(env.FOUNDRY_RESOURCE_GROUP || '').trim();
  const account = String(env.FOUNDRY_ACCOUNT || '').trim();
  const location = String(env.FOUNDRY_LOCATION || '')
    .trim()
    .toLowerCase();
  const project = String(env.FOUNDRY_PROJECT || '').trim();
  const any = resourceGroup || account || location || project;
  const prepareEnabled = String(env.FOUNDRY_PREPARE_ENABLED || '').toLowerCase() === 'true';
  const disabled = {
    enabled: false,
    prepareEnabled: false,
    subscriptionId: '',
    resourceGroup: '',
    account: '',
    location: '',
    project: '',
    cacheSeconds: 60,
  };
  if (!any) return disabled;
  if (cloud?.provider !== 'azure')
    throw new Error('FOUNDRY_* is only valid when AXLE_CLOUD_PROVIDER=azure');
  if (!resourceGroup || !account || !location)
    throw new Error(
      'FOUNDRY_RESOURCE_GROUP, FOUNDRY_ACCOUNT and FOUNDRY_LOCATION are required together',
    );
  if (!cloud.azure?.subscriptionId)
    throw new Error('AZURE_SUBSCRIPTION_ID is required when Foundry reads are configured');
  if (!RG_RE.test(resourceGroup))
    throw new Error('FOUNDRY_RESOURCE_GROUP is not a resource group name');
  if (!ACCOUNT_RE.test(account)) throw new Error('FOUNDRY_ACCOUNT is not an account name');
  if (!LOCATION_RE.test(location)) throw new Error('FOUNDRY_LOCATION is not an azure region name');
  if (project && !ACCOUNT_RE.test(project))
    throw new Error('FOUNDRY_PROJECT is not a project name');
  const cacheSeconds = Number.parseInt(env.FOUNDRY_CACHE_SECONDS ?? '60', 10);
  if (!Number.isFinite(cacheSeconds) || cacheSeconds < 0)
    throw new Error('FOUNDRY_CACHE_SECONDS must be a non-negative integer');
  return {
    enabled: true,
    prepareEnabled,
    subscriptionId: cloud.azure.subscriptionId,
    resourceGroup,
    account,
    location,
    project,
    cacheSeconds,
  };
}

/** The cloud slice config.js builds before foundrySettings. */
function foundryCloudFromEnv(env) {
  const provider = String(
    env.AXLE_CLOUD_PROVIDER || (env.GCP_PROJECT ? 'gcp' : '') || 'gcp',
  ).toLowerCase();
  return {
    provider,
    azure: { subscriptionId: String(env.AZURE_SUBSCRIPTION_ID || '').trim() },
  };
}

/** True only when the handlers' foundrySettings would set enabled. */
export function foundryReadsEnabled(env = process.env) {
  try {
    return foundrySettings(env, foundryCloudFromEnv(env)).enabled === true;
  } catch {
    return false;
  }
}

/**
 * Why a direct call fails when reads are not enabled. Empty settings use the handler message.
 * A partial setting returns that config error. An enabled hub returns ''.
 */
export function foundryReadsUnavailable(env = process.env) {
  try {
    if (!foundrySettings(env, foundryCloudFromEnv(env)).enabled) return FOUNDRY_NOT_CONFIGURED;
    return '';
  } catch (err) {
    return err instanceof Error && err.message ? err.message : FOUNDRY_NOT_CONFIGURED;
  }
}
