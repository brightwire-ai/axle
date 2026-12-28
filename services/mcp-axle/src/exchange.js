// RFC 8693 token exchange (OP01b). The edge's confidential client asks Keycloak
// for a Control API audience token. The caller's token is the subject, never
// the credential sent downstream.

import {
  ASSISTANT_ROLE,
  assistantSessionAudience,
  importEd25519Jwk,
  looksLikeAssistantSessionJwt,
  parseAssistantClients,
  verifyAssistantRowJwt,
} from '../../control-api/src/assistant-session-contract.js';
import {
  lookupCodingAgentClient,
  parseCodingAgentClients,
  roleForAgentLane,
  scopesForAgentLane,
} from '../../control-api/src/coding-agent-contract.js';
import {
  parsePolicyServiceAccountCallers,
  parseServiceAccountCallers,
  serviceAccountScopesForClient,
} from '../../control-api/src/mention-queue-contract.js';
import {
  ASSISTANT_POLLER_SCOPES,
  looksLikeObserverToken,
  looksLikePartnerTelemetryToken,
  OBSERVER_ALLOWED_SCOPES,
  OBSERVER_ROLE,
  OBSERVER_TESTBED_WRITE_SCOPES,
  PARTNER_TELEMETRY_ALLOWED_SCOPES,
  PARTNER_TELEMETRY_ROLE,
  scopesForHumanRole,
} from '../../control-api/src/scopes.js';
import {
  isServiceAccountClaims,
  serviceAccountClientId,
} from '../../control-api/src/site-roles.js';

export function decodePayload(jwt) {
  const part = String(jwt).split('.')[1];
  if (!part) throw Object.assign(new Error('exchange returned a non-JWT'), { code: 'forbidden' });
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('exchange returned a non-JWT'), { code: 'forbidden' });
  }
}

// Same default as the Control API's OIDC_GROUP_ROLES (control-api/src/config.js). Hub admin is the only
// hub person; the retired `operators` group is not mapped.
export const DEFAULT_GROUP_ROLES = Object.freeze({ 'hub-admins': 'hub-admin' });

/** "<group>=<role>,..." to a map. Unset or empty is the default. hub-admin is the only role here. */
export function parseGroupRoles(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ...DEFAULT_GROUP_ROLES };
  const out = {};
  for (const pair of raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [group, role] = pair.split('=').map((p) => p.trim());
    if (!group || role !== 'hub-admin')
      throw new Error(`MCP_AXLE_GROUP_ROLES: ${JSON.stringify(pair)} is not <group>=hub-admin`);
    out[group] = role;
  }
  return out;
}

/**
 * Role from the exchanged token's groups, as the Control API's oidc.js reads them: a leading
 * slash is dropped. No mapped group, no role.
 */
export function roleFromGroups(groups, groupRoles = DEFAULT_GROUP_ROLES) {
  const names = Array.isArray(groups)
    ? groups.filter((g) => typeof g === 'string').map((g) => (g.startsWith('/') ? g.slice(1) : g))
    : [];
  return names.some((g) => Object.hasOwn(groupRoles, g)) ? 'hub-admin' : undefined;
}

/**
 * Offline verifier for Control API–signed AX2 row-scoped assistant JWTs (PRD hub-admin-assistant-kit 9.6).
 * Fetches Ed25519 public keys from the Control API's JWKS endpoint and verifies without a Keycloak exchange.
 */
export function createAssistantSessionVerifier({
  jwksUrl,
  hubId = 'hub',
  fetchImpl = fetch,
  now = Date.now,
  ttlMs = 10 * 60 * 1000,
  minRefreshMs = 30 * 1000,
  timeoutMs = 5000,
}) {
  if (!jwksUrl) throw new Error('assistant session verifier needs jwksUrl');
  const expectedAudience = assistantSessionAudience(hubId);
  let keys = null;
  let fetchedAt = 0;
  let attemptedAt = -Infinity;
  let inflight = null;

  async function refresh() {
    if (inflight) return inflight;
    attemptedAt = now();
    inflight = (async () => {
      try {
        const res = await fetchImpl(jwksUrl, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`JWKS ${res.status}`);
        const body = await res.json();
        const next = new Map();
        for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
          const entry = importEd25519Jwk(jwk);
          if (entry) next.set(entry.kid || '', entry.key);
        }
        if (next.size) {
          keys = next;
          fetchedAt = now();
        }
      } catch {
        // Keep last good key set on transient failure.
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function getKey(kid) {
    const stale = !keys || now() - fetchedAt >= ttlMs;
    const unknown = !keys?.has(kid || '');
    if ((stale || unknown) && (!keys || now() - attemptedAt >= minRefreshMs)) {
      await refresh();
    }
    if (!keys) {
      throw Object.assign(new Error('assistant session keys unavailable'), {
        code: 'unauthenticated',
      });
    }
    return keys.get(kid || '') || null;
  }

  return async function verifyAssistantSession(inboundToken) {
    if (!looksLikeAssistantSessionJwt(inboundToken)) return null;
    const { principal } = await verifyAssistantRowJwt(inboundToken, {
      getKey,
      expectedAudience,
      now,
    });
    return {
      controlToken: inboundToken,
      principal,
    };
  };
}

function createControlSelfTokenVerifier({
  label,
  kind,
  role,
  selfPath,
  matchesToken,
  allowedScope,
  controlApiBase,
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  if (!controlApiBase) throw new Error(`${label} verifier needs controlApiBase`);
  const selfUrl = `${String(controlApiBase).replace(/\/$/, '')}${selfPath}`;
  return async function verifySelfToken(inboundToken) {
    if (!matchesToken(inboundToken)) return null;
    let res;
    try {
      res = await fetchImpl(selfUrl, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${inboundToken}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw Object.assign(new Error(`${label} verification unavailable`), {
        code: 'unauthenticated',
      });
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw Object.assign(new Error(`invalid or revoked ${label}`), {
        code: 'unauthenticated',
      });
    }
    if (!res.ok) {
      throw Object.assign(new Error(`${label} verification failed (${res.status})`), {
        code: 'forbidden',
      });
    }
    const body = await res.json().catch(() => null);
    if (
      body?.kind !== kind ||
      body.binding !== 'hub' ||
      body.role !== role ||
      typeof body.subject !== 'string' ||
      !body.subject ||
      !Array.isArray(body.scopes)
    ) {
      throw Object.assign(new Error(`malformed ${label} introspection response`), {
        code: 'forbidden',
      });
    }
    const scopes = body.scopes.filter((s) => typeof s === 'string' && allowedScope(s));
    if (!scopes.length) {
      throw Object.assign(new Error(`${label} carries no permitted scopes`), {
        code: 'forbidden',
      });
    }
    return {
      controlToken: inboundToken,
      principal: {
        subject: body.subject,
        tokenId: typeof body.tokenId === 'string' ? body.tokenId : '',
        label: typeof body.label === 'string' ? body.label : '',
        email: null,
        kind,
        role,
        scopes,
        binding: 'hub',
      },
    };
  };
}

/**
 * Online verifier for Control API–minted read-only observer MCP tokens (`axo_...`).
 * Introspects via GET /api/observer-tokens/self so revocation and expiry take effect immediately.
 */
export function createObserverTokenVerifier({
  controlApiBase,
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  return createControlSelfTokenVerifier({
    label: 'observer token',
    kind: 'observer',
    role: OBSERVER_ROLE,
    selfPath: '/api/observer-tokens/self',
    matchesToken: looksLikeObserverToken,
    allowedScope: (s) =>
      OBSERVER_ALLOWED_SCOPES.includes(s) || OBSERVER_TESTBED_WRITE_SCOPES.includes(s),
    controlApiBase,
    fetchImpl,
    timeoutMs,
  });
}

/**
 * Online verifier for Control API–minted telemetry-only partner MCP tokens (`axp_...`).
 * Introspects via GET /api/partner-telemetry-tokens/self so revocation and expiry take effect immediately.
 */
export function createPartnerTelemetryTokenVerifier({
  controlApiBase,
  fetchImpl = fetch,
  timeoutMs = 5000,
}) {
  return createControlSelfTokenVerifier({
    label: 'partner telemetry token',
    kind: 'partner-telemetry',
    role: PARTNER_TELEMETRY_ROLE,
    selfPath: '/api/partner-telemetry-tokens/self',
    matchesToken: looksLikePartnerTelemetryToken,
    allowedScope: (s) => PARTNER_TELEMETRY_ALLOWED_SCOPES.includes(s),
    controlApiBase,
    fetchImpl,
    timeoutMs,
  });
}

export function createTokenExchange({
  issuer,
  clientId,
  clientSecret,
  audience,
  groupRoles = DEFAULT_GROUP_ROLES,
  assistantClients = [],
  codingAgentClients = [],
  serviceAccountCallers = [],
  policyCallers = [],
  fetchImpl = fetch,
}) {
  if (!issuer || !clientId || !clientSecret || !audience) {
    throw new Error('token exchange needs issuer, clientId, clientSecret and audience');
  }
  const assistantClientSet = new Set(
    parseAssistantClients(assistantClients, 'MCP_AXLE_ASSISTANT_CLIENTS'),
  );
  const parsedCodingAgentClients = parseCodingAgentClients(
    codingAgentClients,
    'MCP_AXLE_CODING_AGENT_CLIENTS',
  );
  const parsedServiceAccountCallers = parseServiceAccountCallers(
    serviceAccountCallers,
    'MCP_AXLE_SERVICE_ACCOUNT_CALLERS',
  );
  const policyCallerClientSet = new Set(
    parsePolicyServiceAccountCallers(policyCallers, 'MCP_AXLE_POLICY_CALLERS').map(
      (entry) => entry.clientId,
    ),
  );
  for (const entry of parsedCodingAgentClients) {
    if (assistantClientSet.has(entry.clientId)) {
      throw new Error(
        `client ${entry.clientId} cannot be in both MCP_AXLE_ASSISTANT_CLIENTS and MCP_AXLE_CODING_AGENT_CLIENTS`,
      );
    }
  }
  const tokenUrl = `${issuer.replace(/\/$/, '')}/protocol/openid-connect/token`;
  return async function exchange(subjectToken) {
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: subjectToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience,
      client_id: clientId,
      client_secret: clientSecret,
    });
    const res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const text = await res.text();
    // Keycloak answers 400/401 when the subject token is expired or invalid; the
    // client must sign in again, so that is a 401 challenge, not a denial.
    if (res.status === 400 || res.status === 401) {
      throw Object.assign(new Error(`token exchange rejected the caller token (${res.status})`), {
        code: 'unauthenticated',
      });
    }
    if (!res.ok)
      throw Object.assign(new Error(`token exchange failed (${res.status})`), {
        code: 'forbidden',
      });
    const parsed = JSON.parse(text);
    const controlToken = parsed.access_token;
    if (!controlToken || controlToken === subjectToken) {
      throw Object.assign(new Error('refusing to pass the caller token to the Control API'), {
        code: 'forbidden',
      });
    }
    const claims = decodePayload(controlToken);
    if (!claims.sub)
      throw Object.assign(new Error('exchange did not preserve the person'), { code: 'forbidden' });
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(audience))
      throw Object.assign(new Error('exchanged token has the wrong audience'), {
        code: 'forbidden',
      });
    // The edge's hub-admin tools need role and binding (edge.js assertHubAdminSession). The token
    // came from this edge's own realm (the hub realm), so a matching issuer is the hub binding. The
    // Control API still verifies the token and the role itself; this only lets the edge forward.
    const role = roleFromGroups(claims.groups, groupRoles);
    const sameIssuer =
      typeof claims.iss === 'string' && claims.iss.replace(/\/$/, '') === issuer.replace(/\/$/, '');
    // Client credentials: the exchanged token's azp is mcp-axle. The service
    // account username is service-account-<clientId>.
    // AX2 (PRD hub-admin-assistant-kit 9.6): clients listed in MCP_AXLE_ASSISTANT_CLIENTS
    // map to kind `assistant`, role `hub-admin-assistant` (never `hub-admin`).
    const serviceAccount = isServiceAccountClaims(claims);
    if (serviceAccount) {
      const saClientId = serviceAccountClientId(claims);
      const agentClient =
        sameIssuer && saClientId
          ? lookupCodingAgentClient(parsedCodingAgentClients, saClientId)
          : null;
      if (agentClient) {
        return {
          controlToken,
          principal: {
            subject: claims.sub,
            email: null,
            client: saClientId,
            kind: agentClient.lane,
            lane: agentClient.lane,
            agentTool: agentClient.tool,
            branchPrefix: agentClient.branchPrefix,
            role: roleForAgentLane(agentClient.lane),
            scopes: scopesForAgentLane(agentClient.lane),
            binding: 'hub',
          },
        };
      }
      if (!saClientId)
        throw Object.assign(new Error('service account token has no client'), {
          code: 'forbidden',
        });
      if (role !== 'hub-admin')
        throw Object.assign(new Error('service account is in no hub-admin group'), {
          code: 'forbidden',
        });
      if (!sameIssuer)
        throw Object.assign(new Error('service account is not a hub principal'), {
          code: 'forbidden',
        });
      if (assistantClientSet.has(saClientId)) {
        return {
          controlToken,
          principal: {
            subject: claims.sub,
            email: null,
            client: saClientId,
            kind: 'assistant',
            tier: 'poller',
            role: ASSISTANT_ROLE,
            scopes: [...ASSISTANT_POLLER_SCOPES],
            binding: 'hub',
          },
        };
      }
      return {
        controlToken,
        principal: {
          subject: claims.sub,
          email: null,
          client: saClientId,
          kind: 'service-account',
          role: '',
          scopes: serviceAccountScopesForClient(parsedServiceAccountCallers, saClientId),
          ...(policyCallerClientSet.has(saClientId) ? { policyCaller: true } : {}),
          binding: 'hub',
        },
      };
    }
    return {
      controlToken,
      principal: {
        subject: claims.sub,
        email: claims.email || null,
        client: claims.azp || claims.client_id || null,
        kind: 'human',
        ...(role ? { role } : {}),
        // Role scopes from scopes.js, the same list the control API stamps.
        // Not the OAuth scope claim (openid, axle-mcp).
        scopes: role ? scopesForHumanRole(role) : [],
        // Any other issuer is not the hub: the edge's hub-admin tools refuse it.
        binding: sameIssuer ? 'hub' : 'unknown',
      },
    };
  };
}
