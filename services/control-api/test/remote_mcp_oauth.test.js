import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteMcp, secretNameForConnector } from '../src/remote-mcp.js';
import {
  computePkceChallenge,
  parseStoredCredential,
  RemoteMcpOAuth,
} from '../src/remote-mcp-oauth.js';
import { FakeAudit, FakeGcp } from './fakes.js';

const PUBLIC_DNS = async () => ['93.184.216.34'];
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  actor: 'human:lead@acme.example via pulse',
};
const HUB_PRINCIPAL = { kind: 'hub', actor: 'hub-service' };

class OAuthTestPool {
  constructor() {
    this.states = new Map();
    this.connectors = new Map();
  }
  async query(sql, params = []) {
    const q = sql.trim().replace(/\s+/g, ' ');
    if (q.startsWith('INSERT INTO remote_mcp_oauth_states')) {
      const [
        state,
        slug,
        connector_id,
        connector_name,
        url,
        host,
        mode,
        allowed_personas,
        code_verifier,
        token_endpoint,
        client_id,
        client_secret,
        redirect_uri,
        return_to,
        actor,
        is_hub_admin,
        expires_at,
      ] = params;
      const row = {
        state,
        slug,
        connector_id,
        connector_name,
        url,
        host,
        mode,
        allowed_personas: JSON.parse(allowed_personas),
        code_verifier,
        token_endpoint,
        client_id,
        client_secret,
        redirect_uri,
        return_to,
        actor,
        is_hub_admin,
        expires_at,
        consumed_at: null,
      };
      this.states.set(state, row);
      return { rows: [row] };
    }
    if (q.startsWith('UPDATE remote_mcp_oauth_states SET consumed_at')) {
      const [state, nowIso, expectedSlug] = params;
      const row = this.states.get(state);
      if (
        !row ||
        row.consumed_at !== null ||
        Date.parse(row.expires_at) <= Date.parse(nowIso) ||
        (expectedSlug && row.slug !== expectedSlug)
      ) {
        return { rows: [] };
      }
      row.consumed_at = nowIso;
      return { rows: [row] };
    }
    if (q.startsWith('INSERT INTO remote_mcp_connectors')) {
      const [
        id,
        slug,
        name,
        url,
        host,
        secret_name,
        mode,
        allowed_tools,
        allowed_personas,
        discovered_tools,
        status,
        oauth_metadata,
        created_by,
        nowIso,
      ] = params;
      let existing = null;
      for (const r of this.connectors.values()) {
        if (r.slug === slug && r.name === name) existing = r;
      }
      const next = {
        id: existing ? existing.id : id,
        slug,
        name,
        url,
        host,
        auth_type: 'oauth2',
        secret_name,
        mode,
        allowed_tools: JSON.parse(allowed_tools),
        allowed_personas: JSON.parse(allowed_personas),
        discovered_tools: JSON.parse(discovered_tools),
        status,
        oauth_metadata: JSON.parse(oauth_metadata),
        created_by: existing ? existing.created_by : created_by,
        created_at: existing ? existing.created_at : nowIso,
        updated_at: nowIso,
        last_verified_at: nowIso,
      };
      this.connectors.set(next.id, next);
      return { rows: [next] };
    }
    if (q.startsWith('SELECT * FROM remote_mcp_connectors WHERE slug = $1 AND id = $2')) {
      const [slug, id] = params;
      const row = this.connectors.get(id);
      return { rows: row && row.slug === slug ? [row] : [] };
    }
    if (q.startsWith("UPDATE remote_mcp_connectors SET status = 'needs_reauth'")) {
      const [slug, id, metaJson, nowIso] = params;
      const row = this.connectors.get(id);
      if (row && row.slug === slug) {
        row.status = 'needs_reauth';
        row.oauth_metadata = { ...row.oauth_metadata, ...JSON.parse(metaJson) };
        row.updated_at = nowIso;
        return { rows: [row] };
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE remote_mcp_connectors SET oauth_metadata')) {
      const [slug, id, metaJson, nowIso] = params;
      const row = this.connectors.get(id);
      if (row && row.slug === slug) {
        row.oauth_metadata = { ...row.oauth_metadata, ...JSON.parse(metaJson) };
        row.updated_at = nowIso;
        row.last_verified_at = nowIso;
        return { rows: [row] };
      }
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL in OAuthTestPool: ${q}`);
  }
}

const fakeTenants = {
  async mustExist(slug) {
    return { slug };
  },
};

test('RemoteMcpOAuth refuses generic OAuth when target advertises axle_observer_consent_url', async () => {
  const pool = new OAuthTestPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();

  const fetchImpl = async (url) => {
    if (String(url).endsWith('/.well-known/oauth-protected-resource')) {
      return new Response(
        JSON.stringify({
          resource: 'https://hub.other.example/mcp',
          authorization_servers: ['https://auth.other.example/realms/hub'],
          axle_observer_consent_url: 'https://pulse.other.example/admin/observer-consent',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const oauth = new RemoteMcpOAuth({
    pool,
    tenants: fakeTenants,
    gcp,
    audit,
    config: { enabled: true, allowedHosts: ['hub.other.example'] },
    fetchImpl,
    resolveHost: PUBLIC_DNS,
  });

  const started = await oauth.start(
    'acme',
    {
      name: 'other-hub',
      url: 'https://hub.other.example/mcp',
      callbackUrl: 'https://pulse.acme.example/api/admin/integrations/remote-mcp/oauth/callback',
    },
    SPOKE_ADMIN,
  );

  assert.equal(started.mode, 'axle-observer');
  assert.equal(started.consentUrl, 'https://pulse.other.example/admin/observer-consent');
  assert.equal(started.authorizeUrl, undefined);
});

test('RemoteMcpOAuth PKCE S256 start -> single-use callback -> Secret Manager bundle -> replay refusal -> single-flight refresh & needs_reauth', async () => {
  const pool = new OAuthTestPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();

  let nowMs = Date.parse('2026-12-16T00:00:00Z');
  let refreshCount = 0;
  let refreshShouldFail = false;
  let capturedVerifier = '';
  let capturedChallenge = '';
  const ACCESS_V1 = 'a'.repeat(16);
  const REFRESH_V1 = 'r'.repeat(16);
  const ACCESS_V2 = 'b'.repeat(16);
  const REFRESH_V2 = 's'.repeat(16);
  const AUTH_CODE = 'c'.repeat(12);

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://mcp.linear.example/.well-known/oauth-protected-resource') {
      return new Response(
        JSON.stringify({
          resource: 'https://mcp.linear.example/mcp',
          authorization_servers: ['https://auth.linear.example'],
          scopes_supported: ['issues:read', 'issues:write'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.linear.example/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          issuer: 'https://auth.linear.example',
          authorization_endpoint: 'https://auth.linear.example/authorize',
          token_endpoint: 'https://auth.linear.example/token',
          registration_endpoint: 'https://auth.linear.example/register',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u === 'https://auth.linear.example/register') {
      return new Response(JSON.stringify({ client_id: 'client-aaa' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u === 'https://auth.linear.example/token') {
      const form = new URLSearchParams(String(init.body || ''));
      if (form.get('grant_type') === 'authorization_code') {
        capturedVerifier = form.get('code_verifier') || '';
        assert.equal(computePkceChallenge(capturedVerifier), capturedChallenge);
        assert.equal(form.get('code'), AUTH_CODE);
        return new Response(
          JSON.stringify({
            access_token: ACCESS_V1,
            refresh_token: REFRESH_V1,
            expires_in: 120,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (form.get('grant_type') === 'refresh_token') {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (refreshShouldFail) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: ACCESS_V2,
            refresh_token: REFRESH_V2,
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    if (u === 'https://mcp.linear.example/mcp') {
      const rpc = JSON.parse(String(init.body || '{}'));
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' },
        });
      }
      if (rpc.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: {
              tools: [
                { name: 'list_issues', description: 'Read issues' },
                { name: 'delete_issue', description: 'Delete issue' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    throw new Error(`unexpected fetch to ${u}`);
  };

  const oauth = new RemoteMcpOAuth({
    pool,
    tenants: fakeTenants,
    gcp,
    audit,
    config: { enabled: true, allowedHosts: ['mcp.linear.example'] },
    fetchImpl,
    resolveHost: PUBLIC_DNS,
    now: () => nowMs,
  });

  const remoteMcp = new RemoteMcp({
    pool,
    gcp,
    audit,
    tenants: fakeTenants,
    config: { enabled: true, allowedHosts: ['mcp.linear.example'] },
    fetchImpl,
    resolveHost: PUBLIC_DNS,
    now: () => nowMs,
    resolveOAuthToken: (row, raw) => oauth.resolveFreshToken(row, raw),
  });

  // 1. Start PKCE flow.
  const started = await oauth.start(
    'acme',
    {
      name: 'linear-oauth',
      url: 'https://mcp.linear.example/mcp',
      callbackUrl: 'https://pulse.acme.example/api/admin/integrations/remote-mcp/oauth/callback',
      returnTo: '/admin?tab=integrations',
    },
    SPOKE_ADMIN,
  );
  assert.equal(started.mode, 'oauth2');
  const parsedAuth = new URL(started.authorizeUrl);
  assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsedAuth.searchParams.get('scope'), 'issues:read');
  capturedChallenge = parsedAuth.searchParams.get('code_challenge') || '';
  assert.ok(capturedChallenge.length >= 32);

  // 2. Wrong tenant cannot consume state.
  await assert.rejects(
    () =>
      oauth.complete({
        expectedSlug: 'other',
        state: started.state,
        code: AUTH_CODE,
      }),
    /expired, unknown, or already used/,
  );

  // 3. Valid callback exchanges code, selects ONLY read-only tools, stores bundle in Secret Manager.
  const completed = await oauth.complete({
    expectedSlug: 'acme',
    state: started.state,
    code: AUTH_CODE,
    principal: SPOKE_ADMIN,
  });
  assert.equal(completed.returnTo, '/admin?tab=integrations');
  assert.equal(completed.connector.status, 'active');
  assert.equal(completed.connector.authType, 'oauth2');
  assert.deepEqual(completed.connector.allowedTools, ['list_issues']);

  // Secret Manager holds JSON bundle; Postgres row has zero token material.
  const secretKey = secretNameForConnector('acme', completed.connector.id);
  const stored = parseStoredCredential(await gcp.accessManagedSecretValue(secretKey));
  assert.equal(stored.kind, 'oauth2');
  assert.equal(stored.accessToken, ACCESS_V1);

  // 4. Replay of same state is refused (single-use).
  await assert.rejects(
    () =>
      oauth.complete({
        expectedSlug: 'acme',
        state: started.state,
        code: AUTH_CODE,
        principal: SPOKE_ADMIN,
      }),
    /expired, unknown, or already used/,
  );

  // 5. Before expiry, broker returns v1 without calling refresh.
  const b1 = await remoteMcp.brokerCredentials('acme', completed.connector.id, {
    principal: HUB_PRINCIPAL,
  });
  assert.equal(b1.bearerToken, ACCESS_V1);
  assert.equal(refreshCount, 0);

  // 6. Advance clock near expiry (120s TTL -> advance 90s); 2 concurrent broker calls coalesce into 1 refresh!
  nowMs += 90_000;
  const [b2a, b2b] = await Promise.all([
    remoteMcp.brokerCredentials('acme', completed.connector.id, { principal: HUB_PRINCIPAL }),
    remoteMcp.brokerCredentials('acme', completed.connector.id, { principal: HUB_PRINCIPAL }),
  ]);
  assert.equal(b2a.bearerToken, ACCESS_V2);
  assert.equal(b2b.bearerToken, ACCESS_V2);
  assert.equal(refreshCount, 1);

  // 7. Advance clock past v2 expiry and fail refresh with 400 invalid_grant -> connector transitions to needs_reauth!
  nowMs += 3600_000;
  refreshShouldFail = true;
  await assert.rejects(
    () =>
      remoteMcp.brokerCredentials('acme', completed.connector.id, {
        principal: HUB_PRINCIPAL,
      }),
    /requires re-authentication/,
  );
  const after = await remoteMcp.get('acme', completed.connector.id, SPOKE_ADMIN);
  assert.equal(after.status, 'needs_reauth');
});
