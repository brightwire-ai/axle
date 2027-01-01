import { createServer } from 'node:http';
import { ASSISTANT_ROW_ID_RE } from '../../control-api/src/assistant-session-contract.js';
import { AUDITOR_KIND } from '../../control-api/src/coding-agent-contract.js';
import {
  PREMIUM_MODEL_USE_SKILL,
  SHIPPED_SKILLS_REPO,
} from '../../control-api/src/shipped-skills-path.js';
import { allowedToolNames, authorize, callTool, sessionView, toolCatalog } from './edge.js';

// RFC 9728 scopes_supported. An MCP client that registers itself (Claude, through
// the MCP TypeScript SDK) names exactly this list in its dynamic client
// registration and its authorization request. Without it the client falls back
// to the issuer's scopes_supported, which is every client scope in the realm
// (roles and service_account included), and the hub realm's anonymous
// registration policy refuses that request. axle-mcp is the audience scope the
// edge's token exchange needs on the caller's token. groups and roles are not
// needed here: the Control API reads the person's groups from the exchanged
// token, whose claims come from the mcp-axle client's own scopes.
export const DEFAULT_SCOPES_SUPPORTED = Object.freeze([
  'openid',
  'profile',
  'email',
  'offline_access',
  'axle-mcp',
]);

// MCP initialize result instructions. Every client that connects here works for
// a hub admin, whatever harness it is, so the premium-model-use rule travels
// with the server rather than waiting for the admin to name it.
export const INITIALIZE_INSTRUCTIONS = [
  'Every client session on this server works for a hub admin.',
  `Follow the premium-model-use skill: load it with docs_read, repo ${SHIPPED_SKILLS_REPO}, path ${PREMIUM_MODEL_USE_SKILL}, at the start of any task and again whenever the work turns from deciding what to do into doing it. repo ${SHIPPED_SKILLS_REPO} is the docs/skills copy shipped with this hub. It is not a GitHub repository, and any other path is refused.`,
  'Spend premium model tokens only on strategy, planning, and research; hand implementation to the hub agents.',
].join(' ');

// RFC 6749 section 3.3 scope-token: printable ASCII except space, " and \.
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * Scopes for the protected-resource metadata, from MCP_SCOPES_SUPPORTED (space- or
 * comma-separated) or a list. Unset or empty is the default list. Duplicates are
 * dropped and order is kept. A value that is not a scope token throws.
 */
export function parseScopesSupported(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const scopes = [...new Set(raw.map((scope) => String(scope).trim()).filter(Boolean))];
  if (!scopes.length) return [...DEFAULT_SCOPES_SUPPORTED];
  for (const scope of scopes) {
    if (!SCOPE_TOKEN.test(scope))
      throw new Error(`MCP_SCOPES_SUPPORTED: ${JSON.stringify(scope)} is not an OAuth scope`);
  }
  return scopes;
}

/** RFC 9728 protected-resource metadata for this edge. */
export function protectedResourceMetadata({
  resource,
  issuer,
  scopesSupported,
  observerConsentUrl = '',
  deploymentTier = '',
}) {
  const doc = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: parseScopesSupported(scopesSupported),
    bearer_methods_supported: ['header'],
  };
  if (typeof observerConsentUrl === 'string' && observerConsentUrl.trim()) {
    doc.axle_observer_consent_url = observerConsentUrl.trim();
    doc.axle_deployment_tier = deploymentTier === 'testbed' ? 'testbed' : 'production';
  }
  return doc;
}

function send(res, status, body, headers = {}) {
  const raw = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(raw);
}

/** Default POST /mcp and /mentions/* body cap: 1 MiB. Override with MCP_AXLE_MAX_BODY_BYTES. */
export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024;

export function mcpMaxBodyBytes(env = process.env) {
  const raw = env?.MCP_AXLE_MAX_BODY_BYTES;
  if (raw == null || raw === '') return DEFAULT_MCP_MAX_BODY_BYTES;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_MCP_MAX_BODY_BYTES;
  return n;
}

function drainUnread(req) {
  if (!req.readableEnded && !req.destroyed) req.resume();
}

/**
 * Read a request body up to maxBytes. Stops buffering once the cap is crossed,
 * drains the rest of the stream, and throws status 413. A client abort is
 * rethrown so the caller can close without taking the process down.
 */
async function readCappedBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      drainUnread(req);
      throw Object.assign(new Error('body too large'), { status: 413 });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size);
}

function sendBodyTooLarge(res, req) {
  drainUnread(req);
  send(res, 413, { error: 'body too large' }, { connection: 'close' });
}

// MCP authorization (2025-06-18) and RFC 9728: a missing or rejected token is an
// HTTP 401 whose challenge names the protected-resource metadata. Clients start
// OAuth from this challenge; a 200 with a JSON-RPC error never triggers sign-in.
// No scope= parameter: a client that finds one prefers it over scopes_supported,
// so the metadata document stays the one place the scope list is set.
function challenge(res, deps, id, messageText, invalid) {
  const metadata = `${new URL(deps.resource).origin}/.well-known/oauth-protected-resource`;
  const params = [`resource_metadata="${metadata}"`];
  if (invalid) params.push('error="invalid_token"');
  send(
    res,
    401,
    { jsonrpc: '2.0', id, error: { code: -32001, message: messageText } },
    {
      'www-authenticate': `Bearer ${params.join(', ')}`,
    },
  );
}

/**
 * A tool result is one text block, except a render ({image: {base64, mimeType}, ...}, tenants.site_render; or
 * {images: [...]}, diagram_render / html_render previews): the images go first as MCP image blocks so the client
 * shows them, and the rest of the reply follows as text.
 */
export function toolContent(result) {
  if (result && typeof result === 'object' && Array.isArray(result.images)) {
    const { images, ...rest } = result;
    return [
      ...images
        .filter((img) => img && typeof img.base64 === 'string')
        .map((img) => ({
          type: 'image',
          data: img.base64,
          mimeType: typeof img.mimeType === 'string' && img.mimeType ? img.mimeType : 'image/png',
        })),
      { type: 'text', text: JSON.stringify(rest) },
    ];
  }
  if (
    result &&
    typeof result === 'object' &&
    result.image &&
    typeof result.image.base64 === 'string'
  ) {
    const { image, ...rest } = result;
    return [
      {
        type: 'image',
        data: image.base64,
        mimeType:
          typeof image.mimeType === 'string' && image.mimeType ? image.mimeType : 'image/png',
      },
      { type: 'text', text: JSON.stringify(rest) },
    ];
  }
  return [{ type: 'text', text: JSON.stringify(result) }];
}

// Long-poll and heartbeat for a pull harness. Not MCP. The bearer is the same
// token the edge exchanges for every other tool. The body is whatever the
// control API returned (ids only on wait).
async function proxyPlatform(req, res, deps, targetPath, userAgent = 'axle-mcp-platform-repos') {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ') || header.length < 16 || header.length > 8000) {
    send(res, 401, { error: 'authentication required' });
    return;
  }
  const url = new URL(req.url || '/', 'http://localhost');
  const init = {
    method: req.method,
    headers: {
      authorization: header,
      accept: 'application/json',
      'user-agent': userAgent,
    },
  };
  const releaseDigest = req.headers['x-axle-release-digest'];
  if (
    typeof releaseDigest === 'string' &&
    releaseDigest.length > 0 &&
    releaseDigest.length <= 200
  ) {
    init.headers['x-axle-release-digest'] = releaseDigest;
  }
  if (req.method === 'POST') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 256 * 1024) {
        send(res, 413, { error: 'body too large' });
        return;
      }
      chunks.push(chunk);
    }
    init.headers['content-type'] = 'application/json';
    init.body = Buffer.concat(chunks);
  }
  try {
    const upstream = await deps.fetchImpl(`${deps.controlApiBase}${targetPath}${url.search}`, init);
    const text = await upstream.text();
    res.writeHead(upstream.status || 502, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(text || '{}');
  } catch (err) {
    const message = String(err?.message || 'control api unavailable')
      .replace(/Bearer\s+\S+/g, 'Bearer [redacted]')
      .slice(0, 200);
    send(res, 502, { error: message });
  }
}

const MODEL_AUTH_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function resolveModelAuthTarget(method, path) {
  if (path === '/model-auth/directives/pull') {
    return method === 'GET'
      ? { target: '/api/tenants/hub-assistant/directives/pull' }
      : { allow: 'GET' };
  }
  if (path === '/model-auth/status') {
    return method === 'PUT'
      ? { target: '/api/tenants/hub-assistant/model-auth/status' }
      : { allow: 'PUT' };
  }
  if (path === '/model-auth/config') {
    return method === 'GET'
      ? { target: '/api/tenants/hub-assistant/model-auth/config' }
      : { allow: 'GET' };
  }
  const m = /^\/model-auth\/directives\/([^/]+)\/(progress|consume-code|complete)$/.exec(path);
  if (m) {
    let id;
    try {
      id = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    if (!MODEL_AUTH_ID_RE.test(id) || id === '.' || id === '..' || id.includes('..')) {
      return null;
    }
    if (method !== 'POST') return { allow: 'POST' };
    return {
      target: `/api/tenants/hub-assistant/directives/${encodeURIComponent(id)}/${m[2]}`,
    };
  }
  return null;
}

async function proxyModelAuth(req, res, deps, targetPath) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  let auth;
  try {
    auth = await authorize(token, deps);
  } catch (err) {
    if (err.code === 'unauthenticated') {
      const metadata = `${new URL(deps.resource).origin}/.well-known/oauth-protected-resource`;
      send(
        res,
        401,
        { error: err.message },
        {
          'www-authenticate': `Bearer resource_metadata="${metadata}"${token ? ', error="invalid_token"' : ''}`,
        },
      );
      return;
    }
    send(res, 502, { error: err.message });
    return;
  }
  const url = new URL(req.url || '/', 'http://localhost');
  const init = {
    method: req.method,
    headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
  };
  if (req.method === 'POST' || req.method === 'PUT') {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024) {
        send(res, 413, { error: 'body too large' });
        return;
      }
      chunks.push(chunk);
    }
    init.headers['content-type'] = 'application/json';
    init.body = Buffer.concat(chunks);
  }
  try {
    const upstream = await deps.fetchImpl(`${deps.controlApiBase}${targetPath}${url.search}`, init);
    if (upstream.status === 204) {
      res.writeHead(204, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    const text = await upstream.text();
    res.writeHead(upstream.status || (upstream.ok ? 200 : 502), {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(text || '{}');
  } catch (err) {
    const message = String(err?.message || 'control api unavailable')
      .replace(/Bearer\s+\S+/g, 'Bearer [redacted]')
      .slice(0, 200);
    send(res, 502, { error: message });
  }
}

async function proxyMention(req, res, deps, targetPath) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  let auth;
  try {
    auth = await authorize(token, deps);
  } catch (err) {
    if (err.code === 'unauthenticated') {
      const metadata = `${new URL(deps.resource).origin}/.well-known/oauth-protected-resource`;
      send(
        res,
        401,
        { error: err.message },
        {
          'www-authenticate': `Bearer resource_metadata="${metadata}"${token ? ', error="invalid_token"' : ''}`,
        },
      );
      return;
    }
    send(res, 502, { error: err.message });
    return;
  }
  const url = new URL(req.url || '/', 'http://localhost');
  const init = {
    method: req.method,
    headers: { authorization: `Bearer ${auth.controlToken}`, accept: 'application/json' },
  };
  if (req.method === 'POST') {
    try {
      init.body = await readCappedBody(req, mcpMaxBodyBytes(deps.env || process.env));
    } catch (err) {
      if (err.status === 413) {
        sendBodyTooLarge(res, req);
        return;
      }
      drainUnread(req);
      if (!res.headersSent) send(res, 400, { error: 'invalid request body' });
      return;
    }
    init.headers['content-type'] = 'application/json';
  }
  try {
    const upstream = await deps.fetchImpl(`${deps.controlApiBase}${targetPath}${url.search}`, init);
    const text = await upstream.text();
    res.writeHead(upstream.status || (upstream.ok ? 200 : 502), {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(text || '{}');
  } catch (err) {
    send(res, 502, { error: err.message || 'control api unavailable' });
  }
}

async function proxyMentionRenew(req, res, deps) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  let auth;
  try {
    auth = await authorize(token, deps);
  } catch (err) {
    if (err.code === 'unauthenticated') {
      const metadata = `${new URL(deps.resource).origin}/.well-known/oauth-protected-resource`;
      send(
        res,
        401,
        { error: err.message },
        {
          'www-authenticate': `Bearer resource_metadata="${metadata}"${token ? ', error="invalid_token"' : ''}`,
        },
      );
      return;
    }
    send(res, 502, { error: err.message });
    return;
  }
  if (
    auth?.principal?.kind === AUDITOR_KIND &&
    !allowedToolNames(deps.env || process.env, auth.principal).includes('mention_queue_ack')
  ) {
    send(res, 403, { error: 'auditor principal cannot call mention_queue_ack' });
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) {
      send(res, 413, { error: 'body too large' });
      return;
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    send(res, 400, { error: 'invalid JSON body' });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    send(res, 400, { error: 'request body must be an object' });
    return;
  }
  const allowed = new Set(['id', 'postId', 'responder']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      send(res, 400, { error: `unexpected field ${key}` });
      return;
    }
  }
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  const postId = typeof body.postId === 'string' ? body.postId.trim() : '';
  const responder = typeof body.responder === 'string' ? body.responder.trim() : '';
  if (
    (body.id !== undefined && typeof body.id !== 'string') ||
    (body.postId !== undefined && typeof body.postId !== 'string') ||
    (body.responder !== undefined && typeof body.responder !== 'string')
  ) {
    send(res, 400, { error: 'invalid renew field' });
    return;
  }
  if (!id && !postId) {
    send(res, 400, { error: 'postId is required' });
    return;
  }
  const args = {
    action: 'renew',
    ...(id ? { id } : {}),
    ...(postId ? { postId } : {}),
    ...(responder ? { responder } : {}),
  };
  try {
    const upstream = await deps.fetchImpl(`${deps.controlApiBase}/api/hub/mentions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${auth.controlToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ name: 'mention_queue_ack', arguments: args }),
    });
    const text = await upstream.text();
    res.writeHead(upstream.status || (upstream.ok ? 200 : 502), {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(text || '{}');
  } catch (err) {
    send(res, 502, { error: err.message || 'control api unavailable' });
  }
}

export function createEdgeServer(deps) {
  const metadata = protectedResourceMetadata(deps);
  return createServer(async (req, res) => {
    try {
      await handleEdgeRequest(req, res, deps, metadata);
    } catch {
      drainUnread(req);
      if (!res.headersSent) send(res, 400, { error: 'bad request' });
      else if (!res.writableEnded) res.end();
    }
  });
}

async function handleEdgeRequest(req, res, deps, metadata) {
  const path = (req.url || '').split('?', 1)[0];
  if (req.method === 'GET' && (path === '/healthz' || path === '/')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (
    req.method === 'GET' &&
    (path === '/.well-known/oauth-protected-resource' ||
      path === '/.well-known/oauth-protected-resource/mcp')
  ) {
    send(res, 200, metadata);
    return;
  }
  // RFC 8414 metadata stays on the Keycloak issuer. A copy served here would
  // disagree with that issuer. Clients that probe this host get a redirect
  // to the issuer's discovery document. Protected-resource metadata above is
  // still the path MCP clients are supposed to follow.
  if (
    req.method === 'GET' &&
    (path === '/.well-known/oauth-authorization-server' ||
      path === '/.well-known/oauth-authorization-server/mcp')
  ) {
    const target = `${String(deps.issuer).replace(/\/$/, '')}/.well-known/openid-configuration`;
    res.writeHead(302, { location: target, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  // Whoami for a pull harness. Names only: the role, its control-api scopes,
  // and the tool names that role may pass to a harness. The bearer is exchanged
  // and not echoed. Merge class is not applied here.
  if (req.method === 'GET' && path === '/me') {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    let auth;
    try {
      auth = await authorize(token, deps);
    } catch (err) {
      if (err.code === 'unauthenticated') {
        const metadataUrl = `${new URL(deps.resource).origin}/.well-known/oauth-protected-resource`;
        send(
          res,
          401,
          { error: err.message },
          {
            'www-authenticate': `Bearer resource_metadata="${metadataUrl}"${token ? ', error="invalid_token"' : ''}`,
          },
        );
        return;
      }
      send(res, 502, { error: err.message });
      return;
    }
    send(res, 200, sessionView(deps.env, auth.principal), { 'cache-control': 'no-store' });
    return;
  }
  // Customer control-apis call this path with their fleet GitHub App JWT. The
  // bearer is not exchanged: the control-api checks it (platform-repos.js).
  if (path === '/platform-repos' || path.startsWith('/platform-repos/')) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' });
      return;
    }
    const rest = path.slice('/platform-repos'.length) || '/';
    await proxyPlatform(req, res, deps, `/api/platform-repos${rest}`);
    return;
  }
  // GitHub Actions OIDC release intake and importer intake (plan unit A7; #2129).
  // The bearer is forwarded unchanged so control-api verifies the GitHub Actions
  // OIDC token or releases:write token directly without Keycloak token exchange.
  if (path === '/releases/intake') {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      return;
    }
    await proxyPlatform(req, res, deps, '/api/releases/intake', 'axle-mcp-releases-intake');
    return;
  }
  if (
    (req.method === 'GET' && path === '/mentions/wait') ||
    (req.method === 'POST' && path === '/mentions/heartbeat') ||
    (req.method === 'POST' && path === '/mentions/release')
  ) {
    const target =
      path === '/mentions/wait'
        ? '/api/hub/mentions/wait'
        : path === '/mentions/release'
          ? '/api/hub/mentions/release'
          : '/api/hub/mentions/heartbeat';
    await proxyMention(req, res, deps, target);
    return;
  }
  if (req.method === 'POST' && path === '/mentions/renew') {
    await proxyMentionRenew(req, res, deps);
    return;
  }
  const workSessionMatch = /^\/work\/([^/]+)\/session$/.exec(path);
  if (workSessionMatch) {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      return;
    }
    let rowId;
    try {
      rowId = decodeURIComponent(workSessionMatch[1]);
    } catch {
      send(res, 404, { error: 'not found' });
      return;
    }
    if (
      !ASSISTANT_ROW_ID_RE.test(rowId) ||
      rowId === '.' ||
      rowId === '..' ||
      rowId.includes('..')
    ) {
      send(res, 404, { error: 'not found' });
      return;
    }
    await proxyMention(req, res, deps, `/api/hub/work/${encodeURIComponent(rowId)}/session`);
    return;
  }
  if (path === '/model-auth' || path.startsWith('/model-auth/')) {
    const resolved = resolveModelAuthTarget(req.method, path);
    if (!resolved) {
      send(res, 404, { error: 'not found' });
      return;
    }
    if (resolved.allow) {
      send(res, 405, { error: 'method not allowed' }, { allow: resolved.allow });
      return;
    }
    await proxyModelAuth(req, res, deps, resolved.target);
    return;
  }
  if (path === '/mcp' && req.method !== 'POST') {
    send(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
    return;
  }
  if (req.method !== 'POST' || path !== '/mcp') {
    send(res, 404, { error: 'not found' });
    return;
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  let auth;
  try {
    auth = await authorize(token, deps);
  } catch (err) {
    drainUnread(req);
    if (err.code === 'unauthenticated') {
      challenge(res, deps, null, err.message, Boolean(token));
      return;
    }
    send(res, 200, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32003, message: err.message },
    });
    return;
  }
  let raw;
  try {
    raw = await readCappedBody(req, mcpMaxBodyBytes(deps.env || process.env));
  } catch (err) {
    if (err.status === 413) {
      sendBodyTooLarge(res, req);
      return;
    }
    drainUnread(req);
    if (!res.headersSent) {
      send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'parse error' } });
    }
    return;
  }
  let message;
  try {
    message = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    send(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'parse error' } });
    return;
  }
  const reply = (result) => send(res, 200, { jsonrpc: '2.0', id: message.id ?? null, result });
  const fail = (code, messageText) =>
    send(res, 200, {
      jsonrpc: '2.0',
      id: message.id ?? null,
      error: { code, message: messageText },
    });
  try {
    if (message.method === 'initialize') {
      reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mcp-axle', version: '0.1.0' },
        instructions: INITIALIZE_INSTRUCTIONS,
      });
      return;
    }
    if (message.id === undefined && String(message.method || '').startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (message.method === 'tools/list') {
      reply({ tools: toolCatalog(deps.env, auth.principal) });
      return;
    }
    if (message.method === 'tools/call') {
      const result = await callTool(message.params?.name, message.params?.arguments, auth, deps);
      reply({ content: toolContent(result), isError: false });
      return;
    }
    fail(-32601, 'method not found');
  } catch (err) {
    const code =
      err.code === 'unauthenticated' ? -32001 : err.code === 'invalid_params' ? -32602 : -32003;
    fail(code, err.message);
  }
}
