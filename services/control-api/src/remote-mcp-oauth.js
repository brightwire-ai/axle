// Remote MCP OAuth 2.1 + PKCE S256 browser connect and single-flight token refresh (U6).
// - RFC 9728 protected resource discovery (refuses generic OAuth if target advertises
//   `axle_observer_consent_url`, redirecting caller to Axle Observer Consent in U7 instead!)
// - RFC 8414 authorization server metadata + RFC 7591 dynamic client registration
// - Short-lived single-use PKCE S256 state in Postgres; tokens stored ONLY in Secret Manager
//   at `tenant--<slug>--REMOTE_MCP_<ID>` as JSON `{ accessToken, refreshToken, expiresAt, ... }`.
// - Single-flight refresh in `resolveFreshToken()`, marking connector `needs_reauth` on failure.

import { createHash, randomBytes } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import {
  assertSafeRemoteMcpUrl,
  CONNECTOR_ID_RE,
  CONNECTOR_MODES,
  CONNECTOR_NAME_RE,
  classifyToolReadOnly,
  isHostAllowed,
  PERSONA_RE,
  readMcpJsonRpc,
  rowToConnector,
  safeFetch,
  secretNameForConnector,
  TOOL_NAME_RE,
} from './remote-mcp.js';
import { labelSafe } from './secrets.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

export function base64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function generatePkceVerifier() {
  return base64Url(randomBytes(32));
}

export function computePkceChallenge(verifier) {
  return base64Url(createHash('sha256').update(String(verifier)).digest());
}

/** Validate `returnTo` so OAuth callback can never become an open redirect. */
export function sanitizeReturnTo(raw, allowedOrigin = '') {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '/admin';
  if (s.startsWith('/') && !s.startsWith('//') && !s.includes('\\')) {
    return s;
  }
  if (allowedOrigin) {
    try {
      const target = new URL(s);
      const base = new URL(allowedOrigin);
      if (target.origin === base.origin) return target.toString();
    } catch {
      // fall through
    }
  }
  return '/admin';
}

/** Parse a Secret Manager value that may be either a plain bearer string or an OAuth JSON bundle. */
export function parseStoredCredential(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return { kind: 'empty', accessToken: null };
  if (s.startsWith('{')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && typeof parsed.accessToken === 'string') {
        return {
          kind: 'oauth2',
          accessToken: parsed.accessToken,
          refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : null,
          expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : null,
          tokenEndpoint: typeof parsed.tokenEndpoint === 'string' ? parsed.tokenEndpoint : null,
          clientId: typeof parsed.clientId === 'string' ? parsed.clientId : null,
          clientSecret: typeof parsed.clientSecret === 'string' ? parsed.clientSecret : null,
        };
      }
    } catch {
      // treat as raw bearer token
    }
  }
  return { kind: 'bearer', accessToken: s };
}

function normalizePersonas(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return ['main'];
  const out = [];
  for (const item of raw) {
    const v = typeof item === 'string' ? item.trim() : '';
    if (!PERSONA_RE.test(v)) throw new HttpError(400, `invalid persona: ${v}`);
    if (!out.includes(v)) out.push(v);
  }
  return out.length ? out : ['main'];
}

export class RemoteMcpOAuth {
  constructor({ pool, tenants, gcp, audit, config = {}, fetchImpl = fetch, resolveHost, now }) {
    this.pool = pool;
    this.tenants = tenants;
    this.gcp = gcp;
    this.audit = audit;
    this.config = {
      enabled: Boolean(config.enabled),
      allowedHosts: Array.isArray(config.allowedHosts) ? config.allowedHosts : [],
      publicUrl: typeof config.publicUrl === 'string' ? config.publicUrl.replace(/\/+$/, '') : '',
    };
    this.fetch = fetchImpl;
    this.resolveHost = resolveHost;
    this.now = now ?? (() => Date.now());
    /** Single-flight refresh promises keyed by connector id. */
    this.refreshInFlight = new Map();
  }

  assertEnabled() {
    if (!this.config.enabled) {
      throw new HttpError(404, 'remote MCP connectors are not enabled');
    }
  }

  isHubAdmin(principal) {
    if (principal?.kind === 'hub') return true;
    return (
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub'
    );
  }

  assertCanManage(principal, slug) {
    if (this.isHubAdmin(principal)) return;
    if (
      principal?.kind === 'human' &&
      principal.role === 'spoke-admin' &&
      principal.binding === `tenant:${slug}`
    ) {
      return;
    }
    throw new HttpError(403, 'managing remote MCP OAuth requires spoke-admin or hub-admin');
  }

  /**
   * Discover OAuth 2.1 authorization server metadata for a remote MCP URL (RFC 9728 + RFC 8414).
   * CRITICAL INVARIANT: If the target advertises `axle_observer_consent_url`, refuse generic OAuth
   * so Pulse never sends a user through a human `hub-admin` OIDC flow for an Axle Hub target.
   */
  async discoverOAuthMetadata(targetUrl) {
    const wkResourceUrl = new URL('/.well-known/oauth-protected-resource', targetUrl).toString();
    const { res: resMeta } = await safeFetch(
      wkResourceUrl,
      { method: 'GET', headers: { accept: 'application/json' } },
      { fetchImpl: this.fetch, resolveHost: this.resolveHost },
    );
    if (!resMeta.ok) {
      throw new HttpError(
        400,
        `remote MCP server does not expose OAuth 2.1 metadata (HTTP ${resMeta.status})`,
      );
    }
    const prm = await resMeta.json().catch(() => null);
    if (!prm || typeof prm !== 'object') {
      throw new HttpError(400, 'invalid OAuth protected-resource metadata');
    }

    // Refuse generic OAuth when target is an Axle Hub advertising Observer Consent (U7).
    if (typeof prm.axle_observer_consent_url === 'string' && prm.axle_observer_consent_url) {
      const { url: safeConsentUrl } = await assertSafeRemoteMcpUrl(prm.axle_observer_consent_url, {
        resolveHost: this.resolveHost,
      });
      return {
        kind: 'axle-observer',
        consentUrl: safeConsentUrl,
        resource: typeof prm.resource === 'string' ? prm.resource : targetUrl,
      };
    }

    const authServers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers : [];
    const authServerRaw = typeof authServers[0] === 'string' ? authServers[0] : '';
    if (!authServerRaw) {
      throw new HttpError(400, 'OAuth metadata missing authorization_servers');
    }
    const { url: safeIssuer } = await assertSafeRemoteMcpUrl(authServerRaw, {
      resolveHost: this.resolveHost,
    });
    const asMetaUrl = new URL('/.well-known/oauth-authorization-server', safeIssuer).toString();
    const { res: asRes } = await safeFetch(
      asMetaUrl,
      { method: 'GET', headers: { accept: 'application/json' } },
      { fetchImpl: this.fetch, resolveHost: this.resolveHost },
    );
    if (!asRes.ok) {
      throw new HttpError(502, `authorization server metadata fetch failed (HTTP ${asRes.status})`);
    }
    const asm = await asRes.json().catch(() => null);
    if (!asm || typeof asm !== 'object') {
      throw new HttpError(502, 'invalid authorization server metadata');
    }
    const { url: authorizationEndpoint } = await assertSafeRemoteMcpUrl(
      asm.authorization_endpoint,
      { resolveHost: this.resolveHost },
    );
    const { url: tokenEndpoint } = await assertSafeRemoteMcpUrl(asm.token_endpoint, {
      resolveHost: this.resolveHost,
    });
    let registrationEndpoint = null;
    if (typeof asm.registration_endpoint === 'string' && asm.registration_endpoint) {
      registrationEndpoint = (
        await assertSafeRemoteMcpUrl(asm.registration_endpoint, {
          resolveHost: this.resolveHost,
        })
      ).url;
    }
    const scopesSupported = Array.isArray(prm.scopes_supported)
      ? prm.scopes_supported.filter((s) => typeof s === 'string')
      : [];
    return {
      kind: 'oauth2',
      resource: typeof prm.resource === 'string' ? prm.resource : targetUrl,
      issuer: safeIssuer,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint,
      scopesSupported,
    };
  }

  /**
   * Begin OAuth 2.1 + PKCE S256 browser connect flow.
   * Returns either `{ mode: 'axle-observer', consentUrl, resource }` or `{ mode: 'oauth2', state, authorizeUrl }`.
   */
  async start(slug, body, principal, { callbackUrl } = {}) {
    this.assertEnabled();
    this.assertCanManage(principal, slug);
    await this.tenants.mustExist(slug);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : '';
    if (!CONNECTOR_NAME_RE.test(name)) {
      throw new HttpError(400, 'name must be lowercase alphanumeric/hyphen (2-32 chars)');
    }
    const { url, host } = await assertSafeRemoteMcpUrl(body.url, {
      resolveHost: this.resolveHost,
    });
    const mode = typeof body.mode === 'string' ? body.mode.trim() : 'read-only';
    if (!CONNECTOR_MODES.includes(mode)) {
      throw new HttpError(400, `mode must be one of ${CONNECTOR_MODES.join(', ')}`);
    }
    const hubAdmin = this.isHubAdmin(principal);
    if (mode === 'read-write' && !hubAdmin) {
      throw new HttpError(403, 'only hub-admin may create read-write remote MCP connectors');
    }
    const allowedPersonas = normalizePersonas(body.allowedPersonas);
    const connectorId =
      typeof body.connectorId === 'string' && CONNECTOR_ID_RE.test(body.connectorId)
        ? body.connectorId
        : '';

    const meta = await this.discoverOAuthMetadata(url);
    if (meta.kind === 'axle-observer') {
      return {
        mode: 'axle-observer',
        consentUrl: meta.consentUrl,
        resource: meta.resource,
        name,
        url,
        host,
      };
    }

    const rawCallback =
      callbackUrl ||
      (typeof body.callbackUrl === 'string' && body.callbackUrl.trim()) ||
      (this.config.publicUrl ? `${this.config.publicUrl}/api/remote-mcp/oauth/callback` : '');
    if (!rawCallback) {
      throw new HttpError(503, 'OAuth callback URL is not configured');
    }
    const { url: redirectUri } = await assertSafeRemoteMcpUrl(rawCallback, {
      resolveHost: this.resolveHost,
    });

    let clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    let clientSecret = '';
    if (!clientId) {
      if (!meta.registrationEndpoint) {
        throw new HttpError(
          400,
          'OAuth server does not support Dynamic Client Registration (RFC 7591) and no clientId was provided',
        );
      }
      const { res: regRes } = await safeFetch(
        meta.registrationEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            client_name: `Axle (${slug})`,
            redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        },
        { fetchImpl: this.fetch, resolveHost: this.resolveHost },
      );
      if (!regRes.ok) {
        throw new HttpError(
          502,
          `OAuth dynamic client registration failed (HTTP ${regRes.status})`,
        );
      }
      const reg = await regRes.json().catch(() => null);
      if (!reg || typeof reg.client_id !== 'string' || !reg.client_id) {
        throw new HttpError(502, 'OAuth registration response missing client_id');
      }
      clientId = reg.client_id;
      if (typeof reg.client_secret === 'string') clientSecret = reg.client_secret;
    }

    const state = randomBytes(32).toString('hex');
    const codeVerifier = generatePkceVerifier();
    const codeChallenge = computePkceChallenge(codeVerifier);
    const expiresAt = new Date(this.now() + STATE_TTL_MS).toISOString();
    const returnTo = sanitizeReturnTo(body.returnTo, this.config.publicUrl);

    await this.pool.query(
      `INSERT INTO remote_mcp_oauth_states
         (state, slug, connector_id, connector_name, url, host, mode, allowed_personas,
          code_verifier, token_endpoint, client_id, client_secret, redirect_uri, return_to,
          actor, is_hub_admin, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        state,
        slug,
        connectorId,
        name,
        url,
        host,
        mode,
        JSON.stringify(allowedPersonas),
        codeVerifier,
        meta.tokenEndpoint,
        clientId,
        clientSecret,
        redirectUri,
        returnTo,
        actorOf(principal),
        hubAdmin,
        expiresAt,
      ],
    );

    const authUrl = new URL(meta.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', state);
    if (meta.resource) authUrl.searchParams.set('resource', meta.resource);
    const scope =
      typeof body.scope === 'string' && body.scope.trim()
        ? body.scope.trim()
        : meta.scopesSupported.find((s) => /read/i.test(s)) || meta.scopesSupported[0] || '';
    if (scope) authUrl.searchParams.set('scope', scope);

    return {
      mode: 'oauth2',
      state,
      authorizeUrl: authUrl.toString(),
      expiresAt,
    };
  }

  /**
   * Complete OAuth 2.1 authorization_code exchange with PKCE verifier, discover read-only tools,
   * store the OAuth token bundle in Secret Manager, and create/update the connector row.
   */
  async complete({ expectedSlug = '', state, code, error, errorDescription, principal = null }) {
    this.assertEnabled();
    if (expectedSlug && principal) {
      this.assertCanManage(principal, expectedSlug);
    }
    const cleanState = typeof state === 'string' ? state.trim() : '';
    if (!/^[a-f0-9]{64}$/.test(cleanState)) {
      throw new HttpError(400, 'invalid OAuth state');
    }
    const nowIso = new Date(this.now()).toISOString();
    const { rows: consumed } = await this.pool.query(
      `UPDATE remote_mcp_oauth_states
          SET consumed_at = $2
        WHERE state = $1
          AND ($3 = '' OR slug = $3)
          AND consumed_at IS NULL
          AND expires_at > $2
      RETURNING *`,
      [cleanState, nowIso, expectedSlug],
    );
    const row = consumed[0];
    if (!row) {
      throw new HttpError(400, 'OAuth state is expired, unknown, or already used');
    }
    if (error) {
      throw new HttpError(
        400,
        `OAuth provider declined authorization: ${String(errorDescription || error).slice(0, 160)}`,
      );
    }
    const cleanCode = typeof code === 'string' ? code.trim() : '';
    if (!cleanCode) throw new HttpError(400, 'missing OAuth authorization code');

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: cleanCode,
      redirect_uri: row.redirect_uri,
      client_id: row.client_id,
      code_verifier: row.code_verifier,
    });
    if (row.client_secret) form.set('client_secret', row.client_secret);

    const { res: tokRes } = await safeFetch(
      row.token_endpoint,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      },
      { fetchImpl: this.fetch, resolveHost: this.resolveHost },
    );
    if (!tokRes.ok) {
      throw new HttpError(502, `OAuth token exchange failed (HTTP ${tokRes.status})`);
    }
    const tok = await tokRes.json().catch(() => null);
    if (!tok || typeof tok.access_token !== 'string' || !tok.access_token) {
      throw new HttpError(502, 'OAuth token response missing access_token');
    }
    const expiresInSec =
      typeof tok.expires_in === 'number' && Number.isFinite(tok.expires_in) && tok.expires_in > 0
        ? tok.expires_in
        : 3600;
    const tokenBundle = {
      accessToken: tok.access_token,
      refreshToken: typeof tok.refresh_token === 'string' ? tok.refresh_token : null,
      expiresAt: this.now() + expiresInSec * 1000,
      tokenEndpoint: row.token_endpoint,
      clientId: row.client_id,
      clientSecret: row.client_secret || null,
    };

    // Best-effort MCP initialize + tools/list so newly connected server starts with read-only tools only.
    let discoveredTools = [];
    try {
      const mcpHeaders = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${tokenBundle.accessToken}`,
      };
      const { res: initRes } = await safeFetch(
        row.url,
        {
          method: 'POST',
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'axle-control-api', version: '1.0' },
            },
          }),
        },
        { fetchImpl: this.fetch, resolveHost: this.resolveHost },
      );
      const sessionId = initRes.headers?.get?.('mcp-session-id') || '';
      const { res: listRes } = await safeFetch(
        row.url,
        {
          method: 'POST',
          headers: { ...mcpHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        },
        { fetchImpl: this.fetch, resolveHost: this.resolveHost },
      );
      if (listRes.ok) {
        const rpc = await readMcpJsonRpc(listRes);
        const rawTools = Array.isArray(rpc?.result?.tools) ? rpc.result.tools : [];
        discoveredTools = rawTools
          .slice(0, 200)
          .map(classifyToolReadOnly)
          .filter((t) => TOOL_NAME_RE.test(t.name));
      }
    } catch {
      // keep discoveredTools empty if server rejects probe; user can re-discover in Pulse
    }
    const allowedTools = discoveredTools.filter((t) => t.readOnly).map((t) => t.name);

    const connectorId = row.connector_id || `rmcp_${randomBytes(8).toString('hex')}`;
    const secretName = secretNameForConnector(row.slug, connectorId);
    if (!this.gcp) throw new HttpError(503, 'secret manager is not configured');
    try {
      await this.gcp.createSecret(secretName, {
        'axle-managed': 'true',
        'axle-kind': 'remote-mcp',
        'axle-tenant': labelSafe(row.slug),
        'axle-connector': labelSafe(connectorId),
      });
    } catch (e) {
      if (e?.status !== 409 && !/already exists/i.test(String(e?.message || ''))) throw e;
    }
    await this.gcp.addSecretVersion(secretName, JSON.stringify(tokenBundle));

    const hostAllowed = isHostAllowed(row.host, this.config.allowedHosts);
    const status = hostAllowed || row.is_hub_admin ? 'active' : 'pending_approval';
    const oauthMeta = {
      tokenEndpoint: row.token_endpoint,
      clientId: row.client_id,
      hasRefreshToken: Boolean(tokenBundle.refreshToken),
      expiresAt: new Date(tokenBundle.expiresAt).toISOString(),
    };

    const { rows: upserted } = await this.pool.query(
      `INSERT INTO remote_mcp_connectors
         (id, slug, name, url, host, auth_type, secret_name, mode,
          allowed_tools, allowed_personas, discovered_tools, status, oauth_metadata,
          created_by, created_at, updated_at, last_verified_at)
       VALUES ($1,$2,$3,$4,$5,'oauth2',$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13,$14,$14,$14)
       ON CONFLICT (slug, name) DO UPDATE SET
         url = EXCLUDED.url,
         host = EXCLUDED.host,
         auth_type = 'oauth2',
         secret_name = EXCLUDED.secret_name,
         allowed_tools = CASE
           WHEN jsonb_array_length(EXCLUDED.allowed_tools) > 0 THEN EXCLUDED.allowed_tools
           ELSE remote_mcp_connectors.allowed_tools
         END,
         discovered_tools = CASE
           WHEN jsonb_array_length(EXCLUDED.discovered_tools) > 0 THEN EXCLUDED.discovered_tools
           ELSE remote_mcp_connectors.discovered_tools
         END,
         status = EXCLUDED.status,
         oauth_metadata = EXCLUDED.oauth_metadata,
         updated_at = EXCLUDED.updated_at,
         last_verified_at = EXCLUDED.last_verified_at
       RETURNING *`,
      [
        connectorId,
        row.slug,
        row.connector_name,
        row.url,
        row.host,
        secretName,
        row.mode,
        JSON.stringify(allowedTools),
        JSON.stringify(row.allowed_personas || ['main']),
        JSON.stringify(discoveredTools),
        status,
        JSON.stringify(oauthMeta),
        row.actor,
        nowIso,
      ],
    );

    const connector = rowToConnector(upserted[0]);
    await this.audit.append({
      slug: row.slug,
      event: 'remote_mcp.oauth_connected',
      actor: row.actor,
      subject: connector.id,
      data: {
        id: connector.id,
        name: connector.name,
        host: connector.host,
        status: connector.status,
        toolCount: connector.allowedTools.length,
      },
    });
    return { connector, returnTo: row.return_to };
  }

  /**
   * Resolve a fresh bearer token from a Secret Manager payload.
   * Performs single-flight OAuth refresh when `expiresAt` is within REFRESH_SKEW_MS.
   * On refresh failure, transitions the connector to `needs_reauth` and throws 409.
   */
  async resolveFreshToken(row, rawSecretValue) {
    const parsed = parseStoredCredential(rawSecretValue);
    if (parsed.kind !== 'oauth2') return parsed.accessToken;
    const now = this.now();
    if (!parsed.expiresAt || parsed.expiresAt - now > REFRESH_SKEW_MS) {
      return parsed.accessToken;
    }
    if (!parsed.refreshToken || !parsed.tokenEndpoint || !parsed.clientId) {
      await this.markNeedsReauth(row, 'OAuth access token expired with no refresh token');
      throw new HttpError(409, 'remote MCP connector requires re-authentication');
    }

    const inflight = this.refreshInFlight.get(row.id);
    if (inflight) return inflight;

    const p = this._doRefresh(row, parsed).finally(() => {
      this.refreshInFlight.delete(row.id);
    });
    this.refreshInFlight.set(row.id, p);
    return p;
  }

  async _doRefresh(row, bundle) {
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: bundle.refreshToken,
      client_id: bundle.clientId,
    });
    if (bundle.clientSecret) form.set('client_secret', bundle.clientSecret);
    let tokRes;
    try {
      ({ res: tokRes } = await safeFetch(
        bundle.tokenEndpoint,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
        },
        { fetchImpl: this.fetch, resolveHost: this.resolveHost },
      ));
    } catch {
      throw new HttpError(502, 'OAuth token refresh network error');
    }
    if (tokRes.status === 400 || tokRes.status === 401) {
      await this.markNeedsReauth(row, `OAuth refresh rejected (HTTP ${tokRes.status})`);
      throw new HttpError(409, 'remote MCP connector requires re-authentication');
    }
    if (!tokRes.ok) {
      throw new HttpError(502, `OAuth token refresh failed (HTTP ${tokRes.status})`);
    }
    const tok = await tokRes.json().catch(() => null);
    if (!tok || typeof tok.access_token !== 'string' || !tok.access_token) {
      await this.markNeedsReauth(row, 'OAuth refresh response missing access_token');
      throw new HttpError(409, 'remote MCP connector requires re-authentication');
    }
    const expiresInSec =
      typeof tok.expires_in === 'number' && Number.isFinite(tok.expires_in) && tok.expires_in > 0
        ? tok.expires_in
        : 3600;
    const nextBundle = {
      accessToken: tok.access_token,
      refreshToken:
        typeof tok.refresh_token === 'string' && tok.refresh_token
          ? tok.refresh_token
          : bundle.refreshToken,
      expiresAt: this.now() + expiresInSec * 1000,
      tokenEndpoint: bundle.tokenEndpoint,
      clientId: bundle.clientId,
      clientSecret: bundle.clientSecret || null,
    };
    if (this.gcp && row.secret_name) {
      await this.gcp.addSecretVersion(row.secret_name, JSON.stringify(nextBundle));
    }
    const nowIso = new Date(this.now()).toISOString();
    await this.pool.query(
      `UPDATE remote_mcp_connectors
          SET oauth_metadata = oauth_metadata || $3::jsonb,
              updated_at = $4,
              last_verified_at = $4
        WHERE slug = $1 AND id = $2`,
      [
        row.slug,
        row.id,
        JSON.stringify({ expiresAt: new Date(nextBundle.expiresAt).toISOString() }),
        nowIso,
      ],
    );
    return nextBundle.accessToken;
  }

  async markNeedsReauth(row, reason) {
    const nowIso = new Date(this.now()).toISOString();
    await this.pool.query(
      `UPDATE remote_mcp_connectors
          SET status = 'needs_reauth',
              oauth_metadata = oauth_metadata || $3::jsonb,
              updated_at = $4
        WHERE slug = $1 AND id = $2`,
      [row.slug, row.id, JSON.stringify({ lastError: String(reason).slice(0, 160) }), nowIso],
    );
    await this.audit.append({
      slug: row.slug,
      event: 'remote_mcp.needs_reauth',
      actor: 'system:remote-mcp-oauth',
      subject: row.id,
      data: { id: row.id, name: row.name, reason: String(reason).slice(0, 160) },
    });
  }
}
