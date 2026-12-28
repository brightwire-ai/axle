// Tenant JWT for the governed MCP gateway (PRD 10.4 "mints and rotates the
// tenant's short-lived ... MCP tokens from the Control API").
//
//   TenantJwtRotator  every refreshSeconds: POST /api/tenants/<slug>/mcp-token
//                     -> write <tokensDir>/mcp-token.jwt atomically (0600; both
//                     containers run as the same uid). Refreshes early when a
//                     fetch fails so a transient hub outage never lets the
//                     token lapse.
//   McpProxy          loopback-only HTTP proxy (127.0.0.1:<port>) that forwards
//                     /mcp/<server>[/...] to the governed gateway with
//                     `Authorization: Bearer <current JWT>`. OpenClaw's MCP
//                     client reads its header config once at startup and can
//                     only substitute environment variables, so rotation would
//                     otherwise need a gateway restart every hour; pointing the
//                     tenant's mcp.local.json5 at http://127.0.0.1:<port>/mcp/<server>
//                     with no header makes rotation invisible to it.

import { promises as fs } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { activePrivateOfficeHeader } from './hubagentstamp.js';
import { log } from './log.js';
import { parseTurnHeader } from './turn-tokens.js';

export class TenantJwtRotator {
  constructor({
    controlApi,
    tokensDir,
    refreshSeconds = 3000,
    retrySeconds = 60,
    now = Date.now,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }) {
    this.controlApi = controlApi;
    this.tokensDir = tokensDir;
    this.refreshSeconds = refreshSeconds;
    this.retrySeconds = retrySeconds;
    this.now = now;
    this.sleep = sleep;
    this.current = null; // { token, expiresAt, jti, fetchedAt }
    this.lastError = null;
    this.stopped = false;
  }

  get path() {
    return join(this.tokensDir, 'mcp-token.jwt');
  }

  get enabled() {
    return Boolean(this.controlApi?.enabled && this.tokensDir);
  }

  get status() {
    return {
      enabled: this.enabled,
      path: this.path,
      expiresAt: this.current?.expiresAt || null,
      jti: this.current?.jti || null,
      fetchedAt: this.current?.fetchedAt || null,
      lastError: this.lastError,
    };
  }

  token() {
    if (!this.current) return null;
    if (Date.parse(this.current.expiresAt) <= this.now()) return null;
    return this.current.token;
  }

  async refreshOnce() {
    const minted = await this.controlApi.mintMcpToken();
    if (!minted?.token) throw new Error('control api returned no token');
    await fs.mkdir(this.tokensDir, { recursive: true, mode: 0o750 });
    const tmp = join(this.tokensDir, `.mcp-token.jwt.${process.pid}.tmp`);
    await fs.writeFile(tmp, minted.token, { mode: 0o600 });
    await fs.rename(tmp, this.path);
    this.current = {
      token: minted.token,
      expiresAt: minted.expiresAt,
      jti: minted.jti,
      fetchedAt: new Date(this.now()).toISOString(),
    };
    this.lastError = null;
    log.info('tenant mcp jwt rotated', {
      jti: minted.jti,
      expiresAt: minted.expiresAt,
      path: this.path,
    });
    return this.status;
  }

  async run() {
    while (!this.stopped) {
      let wait = this.refreshSeconds;
      try {
        await this.refreshOnce();
      } catch (err) {
        this.lastError = {
          at: new Date(this.now()).toISOString(),
          error: err.message,
          status: err.status,
        };
        log.warn('tenant mcp jwt refresh failed', { error: err.message, status: err.status });
        wait = this.retrySeconds;
      }
      await this.sleep(wait * 1000);
    }
  }

  stop() {
    this.stopped = true;
  }
}

const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/i;
const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HUB_AGENT_ACTOR = 'hub-agent';
// Turn binding and spawn origin the gateway plugin stamps for the runtime specialist passthrough
// (axle PRD website-module P10, D12). Shape only here; the governed gateway decides.
const TURN_RE = /^v1;[A-Za-z0-9._:@=;-]{1,560}$/;
const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/**
 * Memory-only cache of per-persona Ed25519 JWTs (RS31). Persona JWTs are never
 * written to the shared `tokensDir` so other seats in the pod cannot read them.
 * Deduplicates concurrent mints, eagerly refreshes at 75% TTL, bounds cache size
 * (<= 64 personas), and negative-caches 403 denials for 30s to prevent Control API storms.
 */
export class PersonaJwtCache {
  constructor({
    controlApi,
    ttlSeconds = 1800,
    refreshRatio = 0.75,
    maxEntries = 64,
    negativeTtlMs = 30_000,
    now = Date.now,
  }) {
    this.controlApi = controlApi;
    this.ttlSeconds = Math.min(1800, Math.max(60, Number(ttlSeconds) || 1800));
    this.refreshRatio = refreshRatio;
    this.maxEntries = Math.max(1, Number(maxEntries) || 64);
    this.negativeTtlMs = Math.max(1000, Number(negativeTtlMs) || 30_000);
    this.now = now;
    this.cache = new Map(); // persona -> { token, jti, issuedAtMs, expiresAtMs, refreshAtMs }
    this.denied = new Map(); // persona -> untilMs
    this.inflight = new Map(); // persona -> Promise<string>
  }

  get enabled() {
    return Boolean(this.controlApi?.enabled);
  }

  get status() {
    return {
      enabled: this.enabled,
      cached: this.cache.size,
      denied: this.denied.size,
      inflight: this.inflight.size,
    };
  }

  #evictIfNeeded(map, isExpired) {
    if (map.size < this.maxEntries) return;
    for (const [k, v] of map) {
      if (isExpired(v)) map.delete(k);
    }
    while (map.size >= this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  #fetch(persona) {
    const existing = this.inflight.get(persona);
    if (existing) return existing;
    const p = (async () => {
      try {
        const minted = await this.controlApi.mintMcpToken({
          persona,
          ttlSeconds: this.ttlSeconds,
        });
        if (!minted?.token) {
          throw new Error('control api returned no persona token');
        }
        const nowMs = this.now();
        const expiresAtMs = Date.parse(minted.expiresAt);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
          throw new Error('control api returned an expired persona token');
        }
        const parsedIssued = Date.parse(minted.issuedAt);
        const issuedAtMs = Number.isFinite(parsedIssued) ? parsedIssued : nowMs;
        const lifetimeMs = Math.max(1000, expiresAtMs - issuedAtMs);
        const refreshAtMs = issuedAtMs + Math.floor(lifetimeMs * this.refreshRatio);
        this.denied.delete(persona);
        this.cache.delete(persona);
        this.#evictIfNeeded(this.cache, (entry) => entry.expiresAtMs <= nowMs);
        this.cache.set(persona, {
          token: minted.token,
          jti: minted.jti || null,
          issuedAtMs,
          expiresAtMs,
          refreshAtMs,
        });
        return minted.token;
      } catch (err) {
        if (err?.status === 403) {
          const nowMs = this.now();
          this.cache.delete(persona);
          this.denied.delete(persona);
          this.#evictIfNeeded(this.denied, (untilMs) => untilMs <= nowMs);
          this.denied.set(persona, nowMs + this.negativeTtlMs);
        }
        throw err;
      } finally {
        this.inflight.delete(persona);
      }
    })();
    this.inflight.set(persona, p);
    return p;
  }

  async get(rawPersona) {
    const persona = typeof rawPersona === 'string' ? rawPersona.trim().toLowerCase() : '';
    if (!persona || !PERSONA_RE.test(persona)) {
      const err = new Error('invalid persona');
      err.status = 400;
      throw err;
    }
    const nowMs = this.now();
    const deniedUntil = this.denied.get(persona);
    if (deniedUntil !== undefined) {
      if (deniedUntil > nowMs) {
        const err = new Error('persona not in tenant roster');
        err.status = 403;
        throw err;
      }
      this.denied.delete(persona);
    }
    const entry = this.cache.get(persona);
    if (entry) {
      if (entry.expiresAtMs > nowMs) {
        // Refresh LRU order.
        this.cache.delete(persona);
        this.cache.set(persona, entry);
        if (nowMs >= entry.refreshAtMs && !this.inflight.has(persona)) {
          this.#fetch(persona).catch((err) => {
            log.warn('persona mcp jwt eager refresh failed', {
              persona,
              error: err.message,
              status: err.status,
            });
          });
        }
        return entry.token;
      }
      this.cache.delete(persona);
    }
    return this.#fetch(persona);
  }
}

export class McpProxy {
  constructor({
    port,
    upstream,
    tokenSource,
    personaJwtCache = null,
    personaJwtEnabled = false,
    slug = '',
    host = '127.0.0.1',
    requestImpl = httpRequest,
    turnTokens = null,
    now = Date.now,
  }) {
    this.port = port;
    this.host = host;
    this.upstream = new URL(upstream);
    this.tokenSource = tokenSource;
    this.personaJwtCache = personaJwtCache;
    this.personaJwtEnabled = Boolean(personaJwtEnabled);
    this.slug = slug;
    this.requestImpl = requestImpl;
    this.turnTokens = turnTokens;
    this.now = now;
    this.server = null;
    this.stats = {
      forwarded: 0,
      noToken: 0,
      upstreamErrors: 0,
      personaForwarded: 0,
      personaDenied: 0,
      personaErrors: 0,
    };
  }

  async handle(req, res) {
    if (
      !req.socket.remoteAddress?.startsWith('127.') &&
      req.socket.remoteAddress !== '::1' &&
      req.socket.remoteAddress !== '::ffff:127.0.0.1'
    ) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'loopback only' }));
      return;
    }
    if (!(req.url || '').startsWith('/mcp/')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'use /mcp/<server>' }));
      return;
    }

    const rawPersona = req.headers['x-axle-persona'];
    let persona = '';
    if (this.personaJwtEnabled && rawPersona !== undefined) {
      if (typeof rawPersona !== 'string') {
        this.stats.personaDenied++;
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32011, message: 'invalid persona header' },
          }),
        );
        return;
      }
      const trimmed = rawPersona.trim();
      if (trimmed !== '') {
        if (!PERSONA_RE.test(trimmed)) {
          this.stats.personaDenied++;
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32011, message: 'invalid persona header' },
            }),
          );
          return;
        }
        persona = trimmed.toLowerCase();
      }
    } else if (typeof rawPersona === 'string') {
      const trimmed = rawPersona.trim();
      if (trimmed && PERSONA_RE.test(trimmed)) persona = trimmed.toLowerCase();
    }

    let token = null;
    let usedPersonaJwt = false;
    if (this.personaJwtEnabled && persona) {
      if (!this.personaJwtCache) {
        this.stats.personaErrors++;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32010, message: 'persona token cache not available' },
          }),
        );
        return;
      }
      // Pause incoming body stream while resolving async persona JWT so no data is lost before pipe.
      req.pause();
      try {
        token = await this.personaJwtCache.get(persona);
        usedPersonaJwt = true;
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        if (err?.status === 403 || err?.status === 400) {
          this.stats.personaDenied++;
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32011, message: 'persona token denied' },
            }),
          );
          return;
        }
        this.stats.personaErrors++;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32010, message: 'persona token unavailable' },
          }),
        );
        return;
      }
      if (res.writableEnded || res.destroyed) return;
    } else {
      token = this.tokenSource();
      if (!token) {
        this.stats.noToken++;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32010, message: 'tenant token not yet available' },
          }),
        );
        return;
      }
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const key = k.toLowerCase();
      // Strips caller auth and EVERY x-axle-* header (including any forged x-axle-turn-token).
      if (HOP.has(key) || key === 'authorization' || key.startsWith('x-axle-')) continue;
      headers[key] = v;
    }
    headers.authorization = `Bearer ${token}`;
    // One caller header travels (plan C13, same rule as the Control API proxy): the persona id the
    // gateway's per-persona MCP client entry sets, sanitised. The governed gateway validates it
    // against the tenant's roster and signs it; tenant and signature headers never come from here.
    const hasRawPersona = Array.isArray(rawPersona)
      ? rawPersona.some((v) => String(v || '').trim().length > 0)
      : String(rawPersona || '').trim().length > 0;
    if (persona) headers['x-axle-persona'] = persona;
    // Teams user, or the exact hub-agent actor, stamped by the gateway plugin on this session's
    // MCP request. Anything else is dropped, and a request without one carries none: the proxy
    // never fills in a "recent sender". The governed gateway signs whatever remains.
    const actor = String(req.headers['x-axle-actor'] || '')
      .trim()
      .toLowerCase();
    if (actor === HUB_AGENT_ACTOR || ACTOR_RE.test(actor)) headers['x-axle-actor'] = actor;
    if (actor === HUB_AGENT_ACTOR && /^\/mcp\/sharepoint(?:\/|\?|$)/.test(req.url || '')) {
      const rawAudit = req.headers['x-axle-hub-agent-audit'];
      const audit = typeof rawAudit === 'string' ? rawAudit.trim() : '';
      if (/^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/.test(audit)) {
        headers['x-axle-hub-agent-audit'] = audit;
        const office = activePrivateOfficeHeader(
          req.headers['x-axle-private-office'],
          audit,
          this.slug,
        );
        if (office) headers['x-axle-private-office'] = office;
      }
    }
    const turn = req.headers['x-axle-turn'];
    if (typeof turn === 'string' && TURN_RE.test(turn)) headers['x-axle-turn'] = turn;
    const rawOriginHeader = req.headers['x-axle-origin-persona'];
    const hasRawOrigin = Array.isArray(rawOriginHeader)
      ? rawOriginHeader.some((v) => String(v || '').trim().length > 0)
      : String(rawOriginHeader || '').trim().length > 0;
    const origin = String(rawOriginHeader || '').trim();
    if (origin && PERSONA_RE.test(origin)) headers['x-axle-origin-persona'] = origin.toLowerCase();
    // End-user turn token (Phase 3B, D4): any caller-supplied x-axle-turn-token was stripped
    // above. Attach X-Axle-Turn-Token ONLY from this sidecar's in-memory TurnTokenStore when:
    //   1. X-Axle-Origin-Persona is absent (spawned workers run autonomous)
    //   2. X-Axle-Turn parses cleanly and via is neither cron nor heartbeat
    //   3. Caller X-Axle-Persona (if provided) is valid and matches X-Axle-Turn's persona
    //   4. TurnTokenStore holds a live, non-expired token matching (persona, turnId)
    if (this.turnTokens && !hasRawOrigin && headers['x-axle-turn']) {
      const parsedTurn = parseTurnHeader(headers['x-axle-turn'], this.now());
      const personaMatches =
        !hasRawPersona ||
        (Boolean(headers['x-axle-persona']) && headers['x-axle-persona'] === parsedTurn?.persona);
      if (parsedTurn && personaMatches) {
        const turnJwt = this.turnTokens.get(parsedTurn.persona, parsedTurn.turn);
        if (turnJwt) headers['x-axle-turn-token'] = turnJwt;
      }
    }
    const up = this.requestImpl(
      {
        protocol: this.upstream.protocol,
        hostname: this.upstream.hostname,
        port: this.upstream.port || 80,
        path: req.url,
        method: req.method,
        headers,
        timeout: 120_000,
      },
      (upRes) => {
        const out = {};
        for (const [k, v] of Object.entries(upRes.headers)) if (!HOP.has(k)) out[k] = v;
        res.writeHead(upRes.statusCode || 502, out);
        upRes.pipe(res);
        this.stats.forwarded++;
        if (usedPersonaJwt) this.stats.personaForwarded++;
      },
    );
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', (e) => {
      this.stats.upstreamErrors++;
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32009,
              message: `governed gateway unavailable: ${e.message.slice(0, 120)}`,
            },
          }),
        );
      } else res.end();
    });
    res.on('close', () => up.destroy());
    req.pipe(up);
  }

  listen() {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.keepAliveTimeout = 65_000;
    return new Promise((resolve) =>
      this.server.listen(this.port, this.host, () => resolve(this.server.address())),
    );
  }

  close() {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
