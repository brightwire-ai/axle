// Production entrypoint. Wires env → token exchange → HTTP MCP edge.
// The caller's token is never sent to the Control API.

import { parseAssistantClients } from '../../control-api/src/assistant-session-contract.js';
import { parseCodingAgentClients } from '../../control-api/src/coding-agent-contract.js';
import {
  parsePolicyServiceAccountCallers,
  parseServiceAccountCallers,
} from '../../control-api/src/mention-queue-contract.js';
import {
  createAssistantSessionVerifier,
  createObserverTokenVerifier,
  createPartnerTelemetryTokenVerifier,
  createTokenExchange,
  parseGroupRoles,
} from './exchange.js';
import { createEdgeServer, parseScopesSupported } from './server.js';

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) {
    console.error(`${name} is required`);
    process.exit(2);
  }
  return value;
}

const port = Number(process.env.PORT || 8080);
const resource = required('MCP_RESOURCE');
const issuer = required('OIDC_ISSUER');
const controlApiBase = required('CONTROL_API_BASE').replace(/\/$/, '');
const clientId = required('MCP_AXLE_CLIENT_ID');
const clientSecret = required('MCP_AXLE_CLIENT_SECRET');
const audience = required('CONTROL_API_AUDIENCE');
let scopesSupported;
let groupRoles;
let assistantClients;
let codingAgentClients;
let serviceAccountCallers;
let policyCallers;
try {
  scopesSupported = parseScopesSupported(process.env.MCP_SCOPES_SUPPORTED);
  groupRoles = parseGroupRoles(process.env.MCP_AXLE_GROUP_ROLES);
  assistantClients = parseAssistantClients(
    process.env.MCP_AXLE_ASSISTANT_CLIENTS || '',
    'MCP_AXLE_ASSISTANT_CLIENTS',
  );
  codingAgentClients = parseCodingAgentClients(
    process.env.MCP_AXLE_CODING_AGENT_CLIENTS || '',
    'MCP_AXLE_CODING_AGENT_CLIENTS',
  );
  serviceAccountCallers = parseServiceAccountCallers(
    process.env.MCP_AXLE_SERVICE_ACCOUNT_CALLERS || '',
    'MCP_AXLE_SERVICE_ACCOUNT_CALLERS',
  );
  policyCallers = parsePolicyServiceAccountCallers(
    process.env.MCP_AXLE_POLICY_CALLERS || '',
    'MCP_AXLE_POLICY_CALLERS',
  );
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

const assistantJwksUrl = String(
  process.env.CONTROL_API_ASSISTANT_JWKS_URL ||
    (assistantClients.length ? `${controlApiBase}/api/hub/assistant/jwks` : ''),
).trim();
const assistantHubId = String(process.env.ASSISTANT_SESSION_HUB_ID || 'hub').trim() || 'hub';
const verifyAssistantSession = assistantJwksUrl
  ? createAssistantSessionVerifier({
      jwksUrl: assistantJwksUrl,
      hubId: assistantHubId,
      fetchImpl: fetch,
    })
  : null;
const observerTokensEnabled = process.env.MCP_AXLE_OBSERVER_TOKENS_ENABLED === 'true';
const deploymentTier = process.env.HUB_DEPLOYMENT_TIER === 'testbed' ? 'testbed' : 'production';
const observerConsentUrl = observerTokensEnabled
  ? String(process.env.MCP_AXLE_OBSERVER_CONSENT_URL || '').trim()
  : '';
const verifyObserverToken = observerTokensEnabled
  ? createObserverTokenVerifier({
      controlApiBase,
      fetchImpl: fetch,
    })
  : null;
const partnerTelemetryEnabled = process.env.MCP_AXLE_PARTNER_TELEMETRY_ENABLED === 'true';
const verifyPartnerTelemetryToken = partnerTelemetryEnabled
  ? createPartnerTelemetryTokenVerifier({
      controlApiBase,
      fetchImpl: fetch,
    })
  : null;

const exchange = createTokenExchange({
  issuer,
  clientId,
  clientSecret,
  audience,
  groupRoles,
  assistantClients,
  codingAgentClients,
  serviceAccountCallers,
  policyCallers,
});
const server = createEdgeServer({
  resource,
  issuer,
  controlApiBase,
  scopesSupported,
  observerConsentUrl,
  deploymentTier,
  exchange,
  verifyAssistantSession,
  verifyObserverToken,
  verifyPartnerTelemetryToken,
  fetchImpl: fetch,
});

server.listen(port, () => {
  console.log(
    JSON.stringify({
      msg: 'mcp-axle listening',
      port,
      resource,
      issuer,
      scopesSupported,
      controlApiBase,
      audience,
      assistantClientsCount: assistantClients.length,
      codingAgentClientsCount: codingAgentClients.length,
      serviceAccountCallersCount: serviceAccountCallers.length,
      policyCallersCount: policyCallers.length,
      observerTokensEnabled,
      partnerTelemetryEnabled,
    }),
  );
});
