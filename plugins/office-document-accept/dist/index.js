'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MCP_URL = 'http://127.0.0.1:8090/mcp/sharepoint';
const RPC_ID = 'office-accept';
const MCP_TOOL_NAME = 'sharepoint_word_accept_tracked_changes';
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_ID_LEN = 512;
const MAX_NAME_LEN = 200;
const MAX_ERR_FIELD_LEN = 240;
const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ALLOWED_ARG_KEYS = new Set(['site_id', 'drive_id', 'item_id', 'name']);

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeField(value, maxLen = MAX_ERR_FIELD_LEN) {
  if (value === undefined || value === null) return '';
  const raw = String(value);
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : raw[i];
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (cleaned.length > maxLen) return `${cleaned.slice(0, maxLen - 3)}...`;
  return cleaned;
}

function validateMcpUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return MCP_URL;
  if (typeof raw !== 'string') throw new Error('Invalid mcpUrl: expected string');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid mcpUrl: must be http://127.0.0.1:<port>/mcp/sharepoint');
  }
  const portNum = Number(parsed.port);
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/mcp/sharepoint' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !/^[1-9][0-9]{0,4}$/.test(parsed.port) ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535
  ) {
    throw new Error('Invalid mcpUrl: only loopback http://127.0.0.1:<port>/mcp/sharepoint is allowed');
  }
  return `http://127.0.0.1:${portNum}/mcp/sharepoint`;
}

function validateAllowedAgents(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('Invalid allowedAgents: expected array');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !AGENT_ID_RE.test(item)) {
      throw new Error(`Invalid allowedAgents entry: ${sanitizeField(item, 64)}`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function validateRequiredId(value, field) {
  if (typeof value !== 'string') throw new Error(`${field} must be a non-empty string`);
  if (hasControlChars(value)) throw new Error(`${field} must not contain control characters`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LEN) {
    throw new Error(`${field} must be between 1 and ${MAX_ID_LEN} characters`);
  }
  return trimmed;
}

function validateDocxName(value) {
  if (typeof value !== 'string') throw new Error('name must be a string ending in .docx');
  if (hasControlChars(value)) throw new Error('name must not contain control characters');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LEN) {
    throw new Error(`name must be between 1 and ${MAX_NAME_LEN} characters`);
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed === '.'
  ) {
    throw new Error('name must be a single file name, not a path');
  }
  if (!/\.docx$/i.test(trimmed) || trimmed.length <= 5) {
    throw new Error('name must end in .docx with a non-empty stem');
  }
  return trimmed;
}

function validateAccept(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Arguments must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(`Unsupported argument: ${sanitizeField(key, 64)}`);
    }
  }
  const out = {
    site_id: validateRequiredId(raw.site_id, 'site_id'),
    drive_id: validateRequiredId(raw.drive_id, 'drive_id'),
    item_id: validateRequiredId(raw.item_id, 'item_id'),
  };
  if (raw.name !== undefined) {
    out.name = validateDocxName(raw.name);
  }
  return out;
}

function defaultManagedProxyActive(env = process.env) {
  const e = env || {};
  return Boolean(
    e.OPENCLAW_PROXY_ACTIVE === '1' ||
      e.HTTP_PROXY ||
      e.HTTPS_PROXY ||
      e.http_proxy ||
      e.https_proxy,
  );
}

async function loadOpenClawSdk() {
  const openclawRoot =
    (process.env.OPENCLAW_ROOT && process.env.OPENCLAW_ROOT.trim()) ||
    '/opt/openclaw/lib/node_modules/openclaw';
  const candidates = [
    'openclaw/plugin-sdk/ssrf-runtime',
    'openclaw/plugin-sdk',
    pathToFileURL(path.join(openclawRoot, 'dist', 'plugin-sdk', 'ssrf-runtime.js')).href,
    pathToFileURL(path.join(openclawRoot, 'dist', 'plugin-sdk', 'index.js')).href,
  ];
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      if (
        mod &&
        typeof mod.fetchWithSsrFGuard === 'function' &&
        typeof mod.ssrfPolicyFromHttpBaseUrlAllowedOrigin === 'function'
      ) {
        return mod;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

async function governedFetch(rawUrl, init, opts = {}) {
  const url = validateMcpUrl(rawUrl);
  const hasInjectedFetch = typeof opts.fetch === 'function';
  const hasInjectedSdk = typeof opts.loadSdk === 'function';

  if (hasInjectedFetch && !hasInjectedSdk) {
    return opts.fetch(url, { ...(init || {}), redirect: 'error' });
  }

  const sdk = await (hasInjectedSdk ? opts.loadSdk() : loadOpenClawSdk());
  if (
    sdk &&
    typeof sdk.fetchWithSsrFGuard === 'function' &&
    typeof sdk.ssrfPolicyFromHttpBaseUrlAllowedOrigin === 'function'
  ) {
    const policy = sdk.ssrfPolicyFromHttpBaseUrlAllowedOrigin(url);
    const safeInit = { ...(init || {}) };
    delete safeInit.redirect;
    const guarded = await sdk.fetchWithSsrFGuard({
      url,
      init: safeInit,
      policy,
      maxRedirects: 0,
      auditContext: 'office-document-accept',
    });
    try {
      const body = await guarded.response.arrayBuffer();
      return new Response(body, {
        status: guarded.response.status,
        statusText: guarded.response.statusText,
        headers: guarded.response.headers,
      });
    } finally {
      if (typeof guarded.release === 'function') {
        await guarded.release();
      }
    }
  }

  const proxyActive =
    typeof opts.managedProxyActive === 'function'
      ? opts.managedProxyActive()
      : defaultManagedProxyActive();
  if (proxyActive) {
    throw new Error(
      'SharePoint accept failed: governed SharePoint route is unavailable under the managed egress proxy, so nothing was saved.',
    );
  }

  const fetchImpl = hasInjectedFetch ? opts.fetch : globalThis.fetch;
  return fetchImpl(url, { ...(init || {}), redirect: 'error' });
}

function parseMcpResponse(contentType, bodyText, expectedId = RPC_ID) {
  const text = String(bodyText || '');
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    let fallback = null;
    const events = text.split(/\r?\n\r?\n/);
    for (const block of events) {
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!dataLines.length) continue;
      const payload = dataLines.join('\n').trim();
      if (!payload) continue;
      try {
        const parsed = JSON.parse(payload);
        if (parsed && typeof parsed === 'object') {
          if (parsed.id === expectedId) return parsed;
          if ('result' in parsed || 'error' in parsed) fallback = parsed;
        }
      } catch {
        // Ignore non-JSON SSE events.
      }
    }
    return fallback;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatSafeGatewayFields(rpcError, headerRequestId) {
  const errObj = rpcError && typeof rpcError === 'object' ? rpcError : null;
  const data = errObj && errObj.data && typeof errObj.data === 'object' ? errObj.data : null;
  const parts = [];
  const type = data && typeof data.type === 'string' ? sanitizeField(data.type, 80) : '';
  const code =
    errObj && (typeof errObj.code === 'number' || typeof errObj.code === 'string')
      ? sanitizeField(errObj.code, 40)
      : '';
  const message =
    errObj && typeof errObj.message === 'string' ? sanitizeField(errObj.message) : '';
  const reason = data && typeof data.reason === 'string' ? sanitizeField(data.reason) : '';
  const requestId =
    data && typeof data.requestId === 'string'
      ? sanitizeField(data.requestId, 80)
      : sanitizeField(headerRequestId, 80);

  if (type) parts.push(`type=${type}`);
  if (code) parts.push(`code=${code}`);
  if (message) parts.push(`message=${message}`);
  if (reason) parts.push(`reason=${reason}`);
  if (requestId) parts.push(`requestId=${requestId}`);
  return parts.join('; ');
}

async function acceptTrackedChanges(rawArgs, opts = {}) {
  const args = validateAccept(rawArgs);
  const url = validateMcpUrl(opts.mcpUrl);
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;

  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: RPC_ID,
    method: 'tools/call',
    params: {
      name: MCP_TOOL_NAME,
      arguments: args,
    },
  });

  let res;
  try {
    res = await governedFetch(
      url,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      },
      opts,
    );
  } catch (err) {
    const msg = err && err.message ? sanitizeField(err.message) : 'request failed';
    if (msg.includes('governed SharePoint route is unavailable')) {
      throw new Error(msg);
    }
    throw new Error(
      `SharePoint accept could not complete (${msg}); inspect the destination before retrying.`,
    );
  }

  let bodyText = '';
  try {
    bodyText = await res.text();
  } catch (err) {
    const msg = err && err.message ? sanitizeField(err.message) : 'body read failed';
    throw new Error(
      `SharePoint accept could not complete (${msg}); inspect the destination before retrying.`,
    );
  }

  const contentType = res.headers ? res.headers.get('content-type') || '' : '';
  const headerReqId = res.headers ? res.headers.get('x-axle-request-id') || '' : '';
  const rpc = parseMcpResponse(contentType, bodyText, RPC_ID);

  if (!res.ok) {
    if ((rpc && rpc.error) || headerReqId) {
      const details = formatSafeGatewayFields(rpc ? rpc.error : null, headerReqId);
      throw new Error(
        `SharePoint accept failed: HTTP ${res.status}${details ? ` (${details})` : ''}; the governed gateway refused the request, so nothing was saved.`,
      );
    }
    throw new Error(
      `SharePoint accept failed: HTTP ${res.status}; the request was refused before it reached the governed SharePoint gateway, so nothing was saved. This is a platform routing fault, not a SharePoint permission problem.`,
    );
  }

  if (!rpc || typeof rpc !== 'object') {
    throw new Error(
      'SharePoint accept failed: invalid response from governed SharePoint gateway; inspect the destination before retrying.',
    );
  }
  if (rpc.error) {
    const details = formatSafeGatewayFields(rpc.error, headerReqId);
    throw new Error(`SharePoint accept failed${details ? ` (${details})` : ''}.`);
  }
  if (!rpc.result || typeof rpc.result !== 'object' || Array.isArray(rpc.result)) {
    throw new Error(
      'SharePoint accept failed: empty result from governed SharePoint gateway; inspect the destination before retrying.',
    );
  }
  return rpc.result;
}

const TOOL_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['site_id', 'drive_id', 'item_id'],
  properties: {
    site_id: { type: 'string', description: 'SharePoint site id' },
    drive_id: { type: 'string', description: 'SharePoint drive id' },
    item_id: { type: 'string', description: 'Source redlined Word (.docx) driveItem id' },
    name: {
      type: 'string',
      description:
        'Optional sibling file name ending in .docx (must differ from source). Defaults to "<source stem> - clean.docx".',
    },
  },
};

function createAcceptTool(ctx, allowedAgents, opts = {}) {
  const allowed = validateAllowedAgents(allowedAgents);
  const mcpUrl = validateMcpUrl(opts.mcpUrl);
  const agentId = ctx && typeof ctx.agentId === 'string' ? ctx.agentId.trim() : '';
  if (!agentId || !allowed.includes(agentId)) return null;

  return {
    name: 'office_document_accept',
    description:
      'Accept tracked changes in an existing Word (.docx) document in SharePoint and save a separate clean sibling .docx copy (conflict=fail) through the governed SharePoint connection. The source item is never modified. Preserves untouched styles, numbering, tables, headers, footers, media, and comments. Fails closed on encrypted, macro-enabled, protected, signed, thumbnail, altChunk, embedded-package, or unsupported-revision documents. Does not accept file bytes or local paths.',
    parameters: TOOL_PARAMETERS,
    async execute(_toolCallId, params) {
      try {
        return await acceptTrackedChanges(params, { ...opts, mcpUrl });
      } catch (err) {
        const text = err && err.message ? String(err.message) : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text }],
        };
      }
    },
  };
}

function register(pluginApi) {
  const cfg =
    pluginApi && pluginApi.pluginConfig && typeof pluginApi.pluginConfig === 'object'
      ? pluginApi.pluginConfig
      : {};
  const allowedAgents = validateAllowedAgents(cfg.allowedAgents);
  const mcpUrl = validateMcpUrl(cfg.mcpUrl);
  if (pluginApi && typeof pluginApi.registerTool === 'function') {
    pluginApi.registerTool((ctx) => createAcceptTool(ctx, allowedAgents, { mcpUrl }), {
      name: 'office_document_accept',
    });
  }
}

module.exports = register;
module.exports.register = register;
module.exports.MCP_URL = MCP_URL;
module.exports.validateMcpUrl = validateMcpUrl;
module.exports.validateAllowedAgents = validateAllowedAgents;
module.exports.validateAccept = validateAccept;
module.exports.governedFetch = governedFetch;
module.exports.parseMcpResponse = parseMcpResponse;
module.exports.acceptTrackedChanges = acceptTrackedChanges;
module.exports.createAcceptTool = createAcceptTool;
