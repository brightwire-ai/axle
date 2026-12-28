// Read-only cloud power inventory (issue #2238 part b, #2240 unit 3). One answer,
// schema cloud-power-inventory.v1, over a per-provider adapter (Azure and Google Cloud).
// Cross-provider requests answer "not supported yet" and are not queried.
// This module has no stop, start, write, or delete call.

import { hasScope, requireHumanBinding } from './auth.js';
import { AzurePowerInventory, CLOUD_POWER_INVENTORY_SCHEMA } from './cloud/azure-power.js';
import { GcpPowerInventory } from './cloud/gcp-power.js';
import { createIdentity } from './cloud/identity.js';
import { HttpError } from './http.js';

export { CLOUD_POWER_INVENTORY_SCHEMA };

export const CLOUD_POWER_PROVIDERS = Object.freeze(['gcp', 'azure']);
export const CLOUD_POWER_NOT_SUPPORTED = 'not supported yet';

function identityFromEnv(provider, env, fetchImpl) {
  try {
    if (provider === 'gcp') {
      return createIdentity({
        cloud: { provider: 'gcp' },
        fetchImpl,
      });
    }
    return createIdentity({
      cloud: {
        provider: 'azure',
        azure: {
          tenantId: env.AZURE_TENANT_ID || '',
          clientId: env.AZURE_CLIENT_ID || '',
          federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
          authorityHost: env.AZURE_AUTHORITY_HOST || undefined,
        },
      },
      fetchImpl,
    });
  } catch {
    return null;
  }
}

export function unsupportedCloudPower(provider) {
  return {
    schema: CLOUD_POWER_INVENTORY_SCHEMA,
    provider,
    installation: null,
    reason: CLOUD_POWER_NOT_SUPPORTED,
    runner: { installed: false, name: null },
    resources: [],
    unavailable: [{ id: null, reason: CLOUD_POWER_NOT_SUPPORTED }],
  };
}

/**
 * Hub token, a hub-realm hub admin, or a hub-bound hub agent with fleet:read or
 * cloud-power:read. The hub admin assistant needs assistant:cloud-power-read.
 * Spoke agents, spoke admins, and tenant tokens are refused.
 */
export function assertCloudPowerCaller(principal) {
  if (!principal || typeof principal !== 'object') {
    throw new HttpError(403, 'spoke and tenant tokens cannot read cloud power');
  }
  if (principal.kind === 'hub') return;
  requireHumanBinding(principal);
  if (principal.kind === 'assistant') {
    if (principal.tier !== 'restricted' || principal.binding !== 'hub') {
      throw new HttpError(403, 'assistant principal not accepted on this route');
    }
    if (!hasScope(principal, 'assistant:cloud-power-read')) {
      throw new HttpError(403, 'scope assistant:cloud-power-read required');
    }
    return;
  }
  if (principal.kind === 'hub-agent') {
    if (
      (principal.binding && principal.binding !== 'hub') ||
      (principal.slug && principal.slug !== 'hub')
    ) {
      throw new HttpError(403, 'spoke and tenant tokens cannot read cloud power');
    }
    if (hasScope(principal, 'fleet:read') || hasScope(principal, 'cloud-power:read')) return;
    throw new HttpError(403, 'scope fleet:read or cloud-power:read required');
  }
  if (principal.kind === 'human') {
    if (principal.binding !== 'hub') {
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (hasScope(principal, 'fleet:read') || hasScope(principal, 'cloud-power:read')) return;
    throw new HttpError(403, 'scope fleet:read or cloud-power:read required');
  }
  if (principal.kind === 'tenant') {
    throw new HttpError(403, 'spoke and tenant tokens cannot read cloud power');
  }
  throw new HttpError(403, 'cloud power inventory is not available to this caller');
}

/** provider query: omitted uses the installation provider. gcp and azure are the only names. */
export function parseCloudPowerProvider(query, fallback) {
  const raw = query?.get?.('provider');
  if (raw == null || String(raw).trim() === '') return fallback;
  const provider = String(raw).trim().toLowerCase();
  if (!CLOUD_POWER_PROVIDERS.includes(provider)) {
    throw new HttpError(400, 'provider must be gcp or azure');
  }
  return provider;
}

export class CloudPowerInventory {
  constructor({
    provider = 'gcp',
    azure = null,
    gcp = null,
    configError = null,
    runnerWorkflowId = '',
    runnerWorkflowName = '',
    installation = '',
  } = {}) {
    this.provider = provider === 'azure' ? 'azure' : 'gcp';
    this.azure = azure;
    this.gcp = gcp;
    this.configError = configError;
    this.runnerInstalled = Boolean(runnerWorkflowId);
    this.runnerWorkflowName = runnerWorkflowName ? String(runnerWorkflowName) : '';
    this.installation = installation ? String(installation) : '';
  }

  /**
   * Live inventory for this installation. A request for a different provider
   * than this installation's is not supported yet and does not call a cloud API.
   */
  async read(provider = this.provider) {
    if (provider !== 'gcp' && provider !== 'azure') {
      throw new HttpError(400, 'provider must be gcp or azure');
    }
    if (provider !== this.provider) {
      return unsupportedCloudPower(provider);
    }
    const adapter = this.provider === 'azure' ? this.azure : this.gcp;
    if (!adapter) {
      return {
        schema: CLOUD_POWER_INVENTORY_SCHEMA,
        provider: this.provider,
        installation: this.installation || null,
        reason: null,
        runner: {
          installed: this.runnerInstalled,
          name: this.runnerWorkflowName || null,
        },
        resources: [],
        unavailable: [
          {
            id: null,
            reason: this.configError || `${this.provider} power inventory is not configured`,
          },
        ],
      };
    }
    const out = await adapter.list();
    return {
      ...out,
      reason: null,
      runner: {
        ...out.runner,
        name: this.runnerWorkflowName || null,
      },
    };
  }
}

/** Settings from env. Absent provider settings are an unavailable reason, not a startup error. */
export function createCloudPowerFromEnv({
  env = process.env,
  fetchImpl = fetch,
  identity = null,
} = {}) {
  const provider =
    String(env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase() === 'azure' ? 'azure' : 'gcp';
  const runnerWorkflowId = String(env.CLOUD_POWER_RUNNER_WORKFLOW_ID || '');
  const runnerWorkflowName = String(env.CLOUD_POWER_RUNNER_WORKFLOW_NAME || '');
  let installation = '';
  let azure = null;
  let gcp = null;
  let configError = null;
  if (provider === 'azure') {
    installation = String(env.CLOUD_POWER_INSTALLATION || env.AXLE_KEYVAULT_PREFIX || '');
    const subscriptionId = String(env.AZURE_SUBSCRIPTION_ID || '');
    const tokenSource = (() => {
      const ident = identity || identityFromEnv('azure', env, fetchImpl);
      return ident ? () => ident.token('management') : null;
    })();
    if (!subscriptionId || !installation) {
      configError = 'azure power inventory is not configured';
    } else {
      try {
        azure = new AzurePowerInventory({
          subscriptionId,
          installation,
          tagKey: env.CLOUD_POWER_TAG_KEY || undefined,
          tokenSource,
          fetchImpl,
          runnerWorkflowId,
        });
      } catch (err) {
        configError = String(err?.message || err);
      }
    }
  } else {
    const projectId = String(env.GCP_PROJECT || '');
    installation = String(env.CLOUD_POWER_INSTALLATION || projectId || '');
    const tokenSource = (() => {
      const ident = identity || identityFromEnv('gcp', env, fetchImpl);
      return ident ? () => ident.token('management') : null;
    })();
    if (!projectId || !installation) {
      configError = 'gcp power inventory is not configured';
    } else {
      try {
        gcp = new GcpPowerInventory({
          projectId,
          installation,
          labelKey: env.CLOUD_POWER_TAG_KEY || undefined,
          tokenSource,
          fetchImpl,
          runnerWorkflowId,
        });
      } catch (err) {
        configError = String(err?.message || err);
      }
    }
  }
  return new CloudPowerInventory({
    provider,
    azure,
    gcp,
    configError,
    runnerWorkflowId,
    runnerWorkflowName,
    installation,
  });
}
