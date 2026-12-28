// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Governed MCP client for connector sources (docs/plan/rag-platform-plan.md v0.3 RP-D6).
//
// Connector credentials never reach this image: a source calls the tenant's governed MCP servers
// (fireflies, sharepoint, gdrive) through the governed gateway, exactly as the tenant's agents do,
// so tool policy, rate limits and the audit log apply to ingestion too (PRD 15). Identity is a
// tenant JWT minted by the Control API with the tenant's own Control API token
// (POST /api/tenants/<slug>/mcp-token), cached until five minutes before it expires and refreshed
// once on a 401.
//
// Transport: MCP streamable HTTP, stateless: one JSON-RPC POST per call to
// <gateway>/mcp/<server>; the reply is JSON or an SSE stream whose `data:` lines carry JSON-RPC.
//
// Env: AXLE_GOVERNED_GATEWAY_URL, AXLE_CONTROL_API_URL, AXLE_TENANT_SLUG, CONTROL_API_TOKEN,
//      MCP_PERSONA (optional X-Axle-Persona), MCP_TIMEOUT_MS (60000)
const { withTimeout } = require('./fetchTimeout');

class McpError extends Error {
  constructor(message, { status, toolError = false } = {}) {
    super(message);
    this.status = status;
    this.toolError = toolError;
  }
}

function parseRpcBody(text, contentType = '') {
  const t = String(text || '');
  if (/text\/event-stream/i.test(contentType) || /^\s*(event|data):/m.test(t)) {
    const msgs = [];
    for (const line of t.split(/\r?\n/)) {
      // [\s\S], not '.': a U+2028 in a file name made the whole data line fail to match (2026-09-28, CI whitepapers).
      const m = /^data:\s?([\s\S]*)$/.exec(line);
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (m && m[1].trim()) {
        try {
          msgs.push(JSON.parse(m[1]));
        } catch {
          /* keep-alive or partial line */
        }
      }
    }
    return msgs.find((x) => x && ('result' in x || 'error' in x)) || msgs[msgs.length - 1] || null;
  }
  return t ? JSON.parse(t) : null;
}

class GovernedMcp {
  constructor({
    gatewayUrl,
    controlApiUrl,
    slug,
    controlToken,
    persona,
    purpose,
    fetchImpl = fetch,
    timeoutMs = 60000,
    now = () => Date.now(),
  } = {}) {
    if (!gatewayUrl || !controlApiUrl || !slug || !controlToken) {
      throw new Error(
        'governed MCP needs AXLE_GOVERNED_GATEWAY_URL, AXLE_CONTROL_API_URL, AXLE_TENANT_SLUG and CONTROL_API_TOKEN',
      );
    }
    this.gatewayUrl = gatewayUrl.replace(/\/+$/, '');
    this.controlApiUrl = controlApiUrl.replace(/\/+$/, '');
    this.slug = slug;
    this.controlToken = controlToken;
    this.persona = persona || '';
    this.purpose = purpose || '';
    this.fetch = withTimeout(fetchImpl, timeoutMs);
    this.now = now;
    this.jwt = null;
    this.jwtExp = 0;
    this.id = 0;
    this.toolCache = new Map();
  }

  static fromEnv(env = process.env, opts = {}) {
    return new GovernedMcp({
      gatewayUrl: env.AXLE_GOVERNED_GATEWAY_URL,
      controlApiUrl: env.AXLE_CONTROL_API_URL,
      slug: env.AXLE_TENANT_SLUG,
      controlToken: env.CONTROL_API_TOKEN,
      persona: env.MCP_PERSONA,
      // Connector jobs are the only users of this client: mark their reads as index reads unless told otherwise.
      purpose: env.MCP_PURPOSE != null ? env.MCP_PURPOSE : 'index',
      timeoutMs: Math.max(5000, Number(env.MCP_TIMEOUT_MS) || 60000),
      ...opts,
    });
  }

  async token(force = false) {
    if (!force && this.jwt && this.now() < this.jwtExp - 5 * 60 * 1000) return this.jwt;
    const res = await this.fetch(
      `${this.controlApiUrl}/api/tenants/${encodeURIComponent(this.slug)}/mcp-token`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.controlToken}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    if (!res.ok) throw new McpError(`mcp-token mint -> HTTP ${res.status}`, { status: res.status });
    const body = await res.json();
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!body || !body.token) throw new McpError('mcp-token mint returned no token');
    this.jwt = body.token;
    this.jwtExp = body.expiresAt ? Date.parse(body.expiresAt) : this.now() + 30 * 60 * 1000;
    return this.jwt;
  }

  async rpc(server, method, params, { retried = false, attempt = 0 } = {}) {
    const headers = {
      Authorization: `Bearer ${await this.token()}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.persona) headers['X-Axle-Persona'] = this.persona;
    // Marks connector reads so mcp-sharepoint can index every site (actor-acl.ts indexAllSites); read tools only.
    if (this.purpose) headers['X-Rag-Purpose'] = this.purpose;
    const res = await this.fetch(`${this.gatewayUrl}/mcp/${encodeURIComponent(server)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
    });
    if (res.status === 401 && !retried) {
      await this.token(true);
      return this.rpc(server, method, params, { retried: true, attempt });
    }
    if (res.status === 429 && attempt < 4) {
      await new Promise((r) => setTimeout(r, Math.min(30000, 2000 * 2 ** attempt)));
      return this.rpc(server, method, params, { retried, attempt: attempt + 1 });
    }
    const text = await res.text();
    if (!res.ok)
      throw new McpError(`${server} ${method} -> HTTP ${res.status}: ${text.slice(0, 200)}`, {
        status: res.status,
      });
    const msg = parseRpcBody(
      text,
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      res.headers && res.headers.get ? res.headers.get('content-type') || '' : '',
    );
    if (!msg) throw new McpError(`${server} ${method}: empty reply`);
    if (msg.error)
      throw new McpError(
        `${server} ${method}: ${msg.error.message || JSON.stringify(msg.error).slice(0, 200)}`,
        { status: res.status },
      );
    return msg.result;
  }

  async listTools(server) {
    if (!this.toolCache.has(server)) {
      const r = await this.rpc(server, 'tools/list', {});
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      this.toolCache.set(server, new Map(((r && r.tools) || []).map((t) => [t.name, t])));
    }
    return this.toolCache.get(server);
  }

  // Machine-readable provider pages. Never parse model-oriented prose as a crawl manifest.
  async callStructured(server, name, args = {}) {
    const r = await this.rpc(server, 'tools/call', { name, arguments: args });
    if (r?.isError) throw new McpError(`${name}: provider refused the read`, { toolError: true });
    if (
      !r?.structuredContent ||
      typeof r.structuredContent !== 'object' ||
      Array.isArray(r.structuredContent)
    ) {
      throw new McpError(`${name}: structured result unavailable; update the provider server`);
    }
    return r.structuredContent;
  }

  // Returns the joined text content; a tool-level error (isError) throws McpError{toolError}.
  async callText(server, name, args = {}) {
    const r = await this.rpc(server, 'tools/call', { name, arguments: args });
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const text = ((r && r.content) || [])
      .filter((c) => c && c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (r && r.isError) throw new McpError(`${name}: ${text.slice(0, 300)}`, { toolError: true });
    return text;
  }
}

module.exports = { GovernedMcp, McpError, parseRpcBody };
