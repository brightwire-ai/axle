/**
 * HTTP handler: authenticate -> route -> policy (+ argument guards) -> rate limit -> proxy -> audit.
 * Built on node:http so SSE (MCP streamable-http) streams through untouched.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import http from 'node:http';
import type { AuditSink } from './audit.js';
import { TenantAuthenticator } from './auth.js';
import {
  hasGmailReference,
  INTERNAL_LOOPBACK_HEADER,
  resolveGmailAttachment,
} from './gmail-attachment.js';
import { decideAutomationGate, decideGuards, parseCronTurn } from './guards.js';
import { hubAgentAuditLine, hubAgentFetchHeader } from './hub-agent-fetch.js';
import type { TenantJwtVerifier } from './jwt.js';
import {
  executeOutlookToSharePointTransfer,
  formatTransferReceipt,
  isOutlookSharePointTransferCall,
  sanitizeTransferError,
  TransferStepError,
  validateTransferArgs,
} from './outlook-sharepoint-transfer.js';
import { decidePassthrough, parseOriginPersona, parseTurnBinding } from './passthrough.js';
import {
  decideActor,
  decideActorPolicy,
  decidePersona,
  decideProtocol,
  decideSpecialistOwnership,
  decideToolCall,
  extractCalls,
  HUB_AGENT_ACTOR,
  isToolVisible,
} from './policy.js';
import { parsePrivateOffice } from './private-office.js';
import { RateLimiter } from './ratelimit.js';
import {
  decideRemoteToolCall,
  proxyRemoteMcpRequest,
  type RemoteMcpResolver,
} from './remote-mcp.js';
import type { RosterSnapshot, SpecialistRoster } from './roster.js';
import { parseRoute, upstreamUrl } from './routing.js';
import type { TenantSigner } from './signing.js';
import { filterToolsListResponse } from './tools-list.js';
import type {
  ActorContext,
  AuditRecord,
  Decision,
  PolicyDocument,
  TokensDocument,
} from './types.js';
import { workspaceDenial } from './workspace.js';

export interface GatewayDeps {
  policy: () => PolicyDocument | null;
  tokens: () => TokensDocument | null;
  audit: AuditSink;
  signer?: TenantSigner | null;
  /** Control API tenant-JWT verifier; null keeps hash-only auth. */
  jwt?: (() => TenantJwtVerifier | null) | null;
  rateLimiter?: RateLimiter;
  defaultRateLimitPerMinute?: number;
  maxBodyBytes?: number;
  /** Max buffered response bytes when filtering built-in `tools/list` responses; fails closed above this cap. */
  maxToolsListResponseBytes?: number;
  upstreamTimeoutMs?: number;
  /** Test seam: replaces http.request. */
  request?: typeof http.request;
  now?: () => number;
  /**
   * Active runtime-specialist ids for this tenant, from the control-api registry.
   * Empty or absent keeps the fleet persona list as the only allow. A throw is fail-closed
   * for specialists and does not change fleet personas.
   */
  runtimePersonas?: (tenant: string) => readonly string[] | Promise<readonly string[]>;
  /** Enriched SpecialistRoster providing active ids, claimedDomains, and warm/stale status (SC07). */
  specialistRoster?: SpecialistRoster | null;
  /** Global default-off switch for base-client specialist ownership enforcement (SC07). */
  specialistEnforcementEnabled?: boolean;
  /** Rolling-upgrade opt-in for emitting signed h2 actor headers to mcp-planka; default false. */
  plankaH2Enabled?: boolean;
  /** Dynamic Remote MCP Server proxy switch (PRD remote-mcp-integrations, U4); off by default. */
  remoteMcpEnabled?: boolean;
  /** Short-TTL Control API credential broker for /mcp/remote/:id. */
  remoteMcpBroker?: RemoteMcpResolver | null;
  /** Test seam for remote MCP HTTPS fetch. */
  remoteMcpFetch?: typeof fetch;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/**
 * Legacy MCP servers that verify only `h1` on `X-Axle-Human-Signature` and reject `h2` or
 * `persona + human` with 401 (D5 backwards-compatibility). `'sign'` remains H1-only; `'planka'`
 * stays H1-only by default until `plankaH2Enabled` (`GOVERNED_GATEWAY_PLANKA_H2_ENABLED=true`)
 * is enabled after `mcp-planka` pods have upgraded. Actor policies, cross-tenant checks, and
 * audit telemetry still apply identically to these servers.
 */
const DEFAULT_H1_ONLY_SERVERS = new Set(['planka', 'sign']);
const ALWAYS_H1_ONLY_SERVERS = new Set(['sign']);

const HEARTBEAT_VIA_RE = /(?:^|;)\s*via\s*=\s*heartbeat(?:\s*;|$)/i;
function isHeartbeatTurn(raw: string | string[] | undefined): boolean {
  if (typeof raw === 'string') return HEARTBEAT_VIA_RE.test(raw.trim());
  if (Array.isArray(raw))
    return raw.some((v) => typeof v === 'string' && HEARTBEAT_VIA_RE.test(v.trim()));
  return false;
}

function hasNonEmptyHeader(raw: string | string[] | undefined): boolean {
  if (typeof raw === 'string') return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.some((v) => typeof v === 'string' && v.trim().length > 0);
  return false;
}

/** Comma-joined audit list, capped: a 1 MiB batch must not grow the audit line past the log entry limit. */
const MAX_LISTED = 50;
function joinCapped(values: string[]): string {
  const head = values.slice(0, MAX_LISTED).join(',');
  return values.length > MAX_LISTED ? `${head},+${values.length - MAX_LISTED} more` : head;
}

function rpcError(id: unknown, code: number, message: string, data?: Record<string, unknown>) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data ? { data } : {}) },
  });
}

function sendJson(res: ServerResponse, status: number, body: string, requestId: string): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-axle-request-id': requestId,
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > max) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

/** Handshake bucket size relative to the tenant's rateLimitPerMinute (step 2). */
export const PROTOCOL_RATE_MULTIPLIER = 10;

const HANDSHAKE_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
]);

/** MCP session setup and discovery, as opposed to work (tools/call, resources/read, ...). */
export function isHandshake(method: string | null | undefined): boolean {
  return !!method && (HANDSHAKE_METHODS.has(method) || method.startsWith('notifications/'));
}

export function createGateway(deps: GatewayDeps) {
  // The gateway has a small memory budget. Hold one bounded transfer slot until
  // the Drive response finishes, including the internally expanded upload body.
  let attachmentTransferActive = false;
  let activeOutlookSpTransfers = 0;
  const maxOutlookSpTransfers = 2;
  const internalLoopbackToken = randomBytes(32).toString('hex');
  const internalLoopbackBuf = Buffer.from(internalLoopbackToken, 'utf8');
  const verifyInternalLoopback = (req: IncomingMessage): boolean => {
    const raw = req.headers[INTERNAL_LOOPBACK_HEADER];
    delete req.headers[INTERNAL_LOOPBACK_HEADER];
    if (typeof raw !== 'string' || raw.length !== internalLoopbackToken.length) return false;
    const remote = req.socket?.remoteAddress;
    if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      return false;
    }
    return timingSafeEqual(Buffer.from(raw, 'utf8'), internalLoopbackBuf);
  };
  const auth = new TenantAuthenticator({});
  let loadedTokens: TokensDocument | null = null;
  const limiter = deps.rateLimiter ?? new RateLimiter();
  const maxBody = deps.maxBodyBytes ?? 1024 * 1024;
  const requestFn = deps.request ?? http.request;
  const now = deps.now ?? (() => Date.now());
  const defaultRate = deps.defaultRateLimitPerMinute ?? 120;
  const maxCronCapEntries = 1000;
  const cronActionCounts = new Map<string, number>();
  const recordCronActions = (key: string, delta: number) => {
    const prev = cronActionCounts.get(key) ?? 0;
    cronActionCounts.delete(key);
    cronActionCounts.set(key, prev + delta);
    if (cronActionCounts.size > maxCronCapEntries) {
      const oldest = cronActionCounts.keys().next().value;
      if (oldest !== undefined) cronActionCounts.delete(oldest);
    }
  };

  function currentAuth(): TenantAuthenticator {
    const t = deps.tokens();
    if (t && t !== loadedTokens) {
      auth.load(t);
      loadedTokens = t;
    }
    return auth;
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const internalLoopback = verifyInternalLoopback(req);
    const started = now();
    const requestId = randomUUID();
    const url = req.url ?? '/';
    const tenantHeaderIgnored = req.headers['x-axle-tenant'] !== undefined;

    const rec: AuditRecord = {
      type: 'axle.audit',
      ts: new Date(started).toISOString(),
      requestId,
      tenant: null,
      server: null,
      tool: null,
      method: null,
      tier: null,
      decision: 'error',
      status: 500,
      latencyMs: 0,
      tenantHeaderIgnored,
      authMode: null,
      persona:
        typeof req.headers['x-axle-persona'] === 'string'
          ? req.headers['x-axle-persona'].trim().toLowerCase().slice(0, 64)
          : null,
    };
    const finish = (status: number, decision: string) => {
      rec.status = status;
      rec.decision = decision;
      rec.latencyMs = Math.max(0, now() - started);
      deps.audit.write(rec);
    };

    if (url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url === '/readyz') {
      const p = deps.policy();
      const t = deps.tokens();
      const ready = !!p && !!t;
      res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
      // guardErrors: policy sets and servers whose guard configuration could not be read (fail closed, see guards.ts).
      const guardErrors = p
        ? Object.values(p.policySets).filter((s) => s?.guardsError).length +
          Object.values(p.servers).filter((s) => s?.effectsError).length
        : 0;
      const actorPolicyErrors = p
        ? Object.values(p.policySets).filter((s) => s?.actorPoliciesError).length +
          Object.values(p.tenants).filter((t) => t?.actorConfigError).length
        : 0;
      res.end(
        JSON.stringify({
          ok: ready,
          servers: p ? Object.keys(p.servers).length : 0,
          tenants: t ? Object.keys(t).length : 0,
          guardErrors,
          actorPolicyErrors,
        }),
      );
      return;
    }

    const route = parseRoute(url);
    if (!route) {
      sendJson(res, 404, rpcError(null, -32004, 'not found: use /mcp/<server>'), requestId);
      finish(404, 'deny:no-route');
      return;
    }
    rec.server = route.server;

    // 1. Tenant from the token only (hash map or Control API JWT; dual mode).
    const authResult = currentAuth().resolveAny(
      req.headers.authorization,
      deps.jwt ? deps.jwt() : null,
      now(),
    );
    rec.authMode = authResult.mode;
    if (authResult.slug === null) {
      res.setHeader('www-authenticate', 'Bearer realm="axle-governed-gateway"');
      const detail =
        authResult.mode === 'jwt'
          ? `tenant JWT rejected (${authResult.reason})`
          : 'missing or unknown tenant token';
      sendJson(
        res,
        401,
        rpcError(null, -32001, `unauthorized: ${detail}`, { reason: authResult.reason }),
        requestId,
      );
      rec.authReason = authResult.reason;
      finish(401, 'deny:unauthenticated');
      return;
    }
    const tenant = authResult.slug;
    rec.tenant = tenant;

    const policy = deps.policy();
    if (!policy) {
      sendJson(res, 503, rpcError(null, -32005, 'policy unavailable'), requestId);
      finish(503, 'deny:no-policy');
      return;
    }

    // 1b. Persona (plan C13, RS31): the caller may present a persona-bound JWT or name one of the
    //     tenant's roster personas; the policy decides against the live roster, the gateway forwards
    //     it and signs it (v2). Anything else is refused here.
    const context = authResult.workspace;
    if (context) rec.workspace = context;
    const tokenPersona = authResult.persona;
    const personaBound = Boolean(tokenPersona);
    rec.personaBound = personaBound;
    let requestedPersona: string | string[] | undefined;
    if (tokenPersona) {
      rec.persona = tokenPersona;
      const headerPersona = req.headers['x-axle-persona'];
      if (headerPersona !== undefined) {
        if (
          typeof headerPersona !== 'string' ||
          headerPersona.trim().toLowerCase() !== tokenPersona
        ) {
          sendJson(
            res,
            403,
            rpcError(null, -32011, 'persona not allowed', {
              type: 'persona_denied',
              tenant,
              persona: tokenPersona,
              requestId,
              reason: 'persona header mismatches token persona',
            }),
            requestId,
          );
          finish(403, 'deny:persona');
          return;
        }
      }
      requestedPersona = tokenPersona;
    } else {
      const headerPersona = req.headers['x-axle-persona'];
      const sanitizedHeaderPersona =
        typeof headerPersona === 'string'
          ? headerPersona.trim().toLowerCase().slice(0, 64) || null
          : null;
      const headerPresent =
        headerPersona !== undefined &&
        (typeof headerPersona !== 'string' || headerPersona.trim() !== '');
      if (!context && policy.tenants[tenant]?.requirePersonaJwt === true && headerPresent) {
        rec.persona = sanitizedHeaderPersona;
        sendJson(
          res,
          403,
          rpcError(null, -32011, 'persona JWT required', {
            type: 'persona_jwt_required',
            tenant,
            persona: sanitizedHeaderPersona,
            requestId,
            reason: 'tenant policy requires a persona-bound JWT for X-Axle-Persona requests',
          }),
          requestId,
        );
        finish(403, 'deny:persona-jwt-required');
        return;
      }
      requestedPersona = context?.kind === 'persona' ? context.actor : headerPersona;
    }
    const enforceSpecialists =
      deps.specialistEnforcementEnabled === true ||
      policy.tenants[tenant]?.specialistEnforcement === true;
    let rosterSnapshot: RosterSnapshot | null = null;
    let runtimePersonas: readonly string[] = [];
    if (deps.specialistRoster) {
      rosterSnapshot = await deps.specialistRoster.snapshot(tenant);
      runtimePersonas = rosterSnapshot.ids;
      if (enforceSpecialists && rosterSnapshot.status !== 'ok') {
        rec.rosterStatus = rosterSnapshot.status;
      }
    } else if (deps.runtimePersonas) {
      try {
        runtimePersonas = await deps.runtimePersonas(tenant);
      } catch {
        runtimePersonas = [];
      }
    }
    const personaDecision = decidePersona(policy, tenant, requestedPersona, runtimePersonas);
    if (!personaDecision.ok) {
      sendJson(
        res,
        403,
        rpcError(null, -32011, 'persona not allowed', {
          type: 'persona_denied',
          tenant,
          persona: rec.persona,
          requestId,
          reason: personaDecision.reason,
        }),
        requestId,
      );
      finish(403, 'deny:persona');
      return;
    }
    const persona = personaDecision.persona;
    rec.persona = persona;
    let actor = decideActor(req.headers['x-axle-actor']);
    if (actor) rec.actor = actor;
    // 1c. Runtime specialist passthrough (PRD website-module P10, D12): fail closed, default off.
    const pass = decidePassthrough(
      policy,
      tenant,
      persona,
      runtimePersonas,
      actor,
      req.headers['x-axle-turn'],
      req.headers['x-axle-origin-persona'],
      now(),
    );
    if (pass.kind === 'drop') {
      actor = null;
      rec.actorDropped = { specialist: pass.specialist, reason: pass.reason };
    } else if (pass.kind === 'allow') {
      rec.passthrough = {
        specialist: pass.specialist,
        via: pass.binding.via,
        turn: pass.binding.turn,
        sourceMessage: pass.binding.msg,
      };
    }
    // Recognise no-actor specialist sessions for audit only; connector authorization is unchanged.
    if (!actor && !rec.actorDropped && !rec.passthrough) {
      const auditSpecialist = [
        persona,
        parseTurnBinding(req.headers['x-axle-turn']).persona,
        parseOriginPersona(req.headers['x-axle-origin-persona']),
      ].find(
        (id) =>
          id &&
          runtimePersonas.includes(id) &&
          !(policy.tenants[tenant]?.personas ?? []).includes(id),
      );
      if (auditSpecialist) rec.actorDropped = { specialist: auditSpecialist, reason: 'no-actor' };
    }
    // Per-person Planka. The claim comes from the verified JWT only. Caller
    // x-axle-human-* headers are stripped with every other x-axle- header below.
    const human = authResult.slug ? authResult.human : undefined;

    // 1d. End-user actor context (`axle.actor.v1` X-Axle-Turn-Token, Q1/Q2, D5).
    //     Spawned workers, cron, heartbeat, or invalid/mismatched tokens fail closed to autonomous.
    //     Verified tokens from a foreign tenant/realm or disallowed hub-admin cross-spoke access
    //     are hard-refused with 403 actor_tenant_mismatch (-32016) before tool policy or proxy.
    const cronTurn = parseCronTurn(req.headers['x-axle-turn']);
    const tenantPolicy = policy.tenants[tenant];
    let actorCtx: ActorContext;
    if (human) {
      if (tenant !== 'hub' && tenantPolicy?.allowHubAdmins === false) {
        rec.actorKind = 'human';
        rec.humanSubject = human.subject;
        rec.humanEmail = human.email;
        rec.humanRealm = 'hub';
        rec.humanGroupsCount = 0;
        rec.hubAdminCrossSpoke = true;
        sendJson(
          res,
          403,
          rpcError(null, -32016, 'actor tenant mismatch', {
            type: 'actor_tenant_mismatch',
            tenant,
            tokenTenant: 'hub',
            tokenRealm: 'hub',
            expectedRealm: tenantPolicy?.realm ?? `client-${tenant}`,
            requestId,
            reason: 'hub-admins cross-spoke access is disabled for this tenant',
          }),
          requestId,
        );
        finish(403, 'deny:actor-tenant-mismatch');
        return;
      }
      actorCtx = {
        actorKind: 'human',
        legacyH1: true,
        subject: human.subject,
        email: human.email,
        realm: 'hub',
        groups: [],
        roles: ['hub-admins'],
        isHubAdmin: true,
        hubAdminCrossSpoke: tenant !== 'hub',
      };
    } else if (hasNonEmptyHeader(req.headers['x-axle-origin-persona'])) {
      actorCtx = {
        actorKind: 'autonomous',
        groups: [],
        roles: [],
        isHubAdmin: false,
        hubAdminCrossSpoke: false,
        dropReason: 'spawned-worker',
      };
    } else if (cronTurn !== null) {
      actorCtx = {
        actorKind: 'autonomous',
        groups: [],
        roles: [],
        isHubAdmin: false,
        hubAdminCrossSpoke: false,
        dropReason: 'cron',
      };
    } else if (isHeartbeatTurn(req.headers['x-axle-turn'])) {
      actorCtx = {
        actorKind: 'autonomous',
        groups: [],
        roles: [],
        isHubAdmin: false,
        hubAdminCrossSpoke: false,
        dropReason: 'heartbeat',
      };
    } else {
      const rawTurnToken = req.headers['x-axle-turn-token'];
      if (rawTurnToken === undefined || rawTurnToken === '') {
        actorCtx = {
          actorKind: 'autonomous',
          groups: [],
          roles: [],
          isHubAdmin: false,
          hubAdminCrossSpoke: false,
          dropReason: 'missing',
        };
      } else if (typeof rawTurnToken !== 'string') {
        actorCtx = {
          actorKind: 'autonomous',
          groups: [],
          roles: [],
          isHubAdmin: false,
          hubAdminCrossSpoke: false,
          dropReason: 'malformed',
        };
      } else {
        const verifier = deps.jwt ? deps.jwt() : null;
        if (!verifier) {
          actorCtx = {
            actorKind: 'autonomous',
            groups: [],
            roles: [],
            isHubAdmin: false,
            hubAdminCrossSpoke: false,
            dropReason: 'jwt-disabled',
          };
        } else {
          const vt = verifier.verifyTurnToken(rawTurnToken.trim(), now());
          if (!vt.ok) {
            actorCtx = {
              actorKind: 'autonomous',
              groups: [],
              roles: [],
              isHubAdmin: false,
              hubAdminCrossSpoke: false,
              dropReason: vt.reason,
            };
          } else {
            const tt = vt.token;
            const expectedRealm =
              tenantPolicy?.realm ?? (tenant === 'hub' ? 'hub' : `client-${tenant}`);
            const isHubRealmAdmin = tt.realm === 'hub' && tt.roles.includes('hub-admins');
            const denyActorTenantMismatch = (reason: string, crossSpoke = false) => {
              rec.actorKind = 'human';
              rec.humanSubject = tt.human.subject;
              rec.humanEmail = tt.human.email;
              rec.humanRealm = tt.realm;
              rec.humanGroupsCount = tt.groups.length;
              rec.turnId = tt.turnId;
              rec.via = tt.via;
              if (crossSpoke) rec.hubAdminCrossSpoke = true;
              sendJson(
                res,
                403,
                rpcError(null, -32016, 'actor tenant mismatch', {
                  type: 'actor_tenant_mismatch',
                  tenant,
                  tokenTenant: tt.tenant,
                  tokenRealm: tt.realm,
                  expectedRealm,
                  requestId,
                  reason,
                }),
                requestId,
              );
              finish(403, 'deny:actor-tenant-mismatch');
            };
            if (tenantPolicy?.actorConfigError) {
              denyActorTenantMismatch(
                tenantPolicy.actorConfigError,
                isHubRealmAdmin && tenant !== 'hub',
              );
              return;
            }
            if (isHubRealmAdmin) {
              if (tenant !== 'hub') {
                if (tt.tenant !== tenant && tt.tenant !== 'hub') {
                  denyActorTenantMismatch(
                    'hub-admin turn token minted for another spoke cannot be replayed on this tenant',
                    true,
                  );
                  return;
                }
                if (tenantPolicy?.allowHubAdmins === false) {
                  denyActorTenantMismatch(
                    'hub-admins cross-spoke access is disabled for this tenant',
                    true,
                  );
                  return;
                }
              } else if (tt.tenant !== 'hub' || tt.realm !== expectedRealm) {
                denyActorTenantMismatch('turn token tenant or realm does not match hub tenant');
                return;
              }
            } else {
              if (tt.tenant !== tenant || tt.realm !== expectedRealm) {
                denyActorTenantMismatch(
                  'turn token tenant or realm does not match authenticated tenant',
                );
                return;
              }
              if (
                Array.isArray(tenantPolicy?.requiredGroups) &&
                tenantPolicy.requiredGroups.length > 0
              ) {
                const callerGroups = new Set<string>([...tt.groups, ...tt.roles]);
                if (!tenantPolicy.requiredGroups.some((g) => callerGroups.has(g))) {
                  denyActorTenantMismatch('turn token lacks required tenant group membership');
                  return;
                }
              }
            }
            if (persona === null || tt.persona !== persona) {
              actorCtx = {
                actorKind: 'autonomous',
                groups: [],
                roles: [],
                isHubAdmin: false,
                hubAdminCrossSpoke: false,
                dropReason: 'persona-mismatch',
              };
            } else {
              actorCtx = {
                actorKind: 'human',
                subject: tt.human.subject,
                email: tt.human.email,
                realm: tt.realm,
                groups: tt.groups,
                roles: tt.roles,
                turnId: tt.turnId,
                msgId: tt.msgId,
                via: tt.via,
                isHubAdmin: isHubRealmAdmin,
                hubAdminCrossSpoke: isHubRealmAdmin && tenant !== 'hub',
              };
            }
          }
        }
      }
    }
    rec.actorKind = actorCtx.actorKind;
    if (actorCtx.actorKind === 'human') {
      if (actorCtx.subject) rec.humanSubject = actorCtx.subject;
      if (actorCtx.email) rec.humanEmail = actorCtx.email;
      if (actorCtx.realm) rec.humanRealm = actorCtx.realm;
      rec.humanGroupsCount = actorCtx.groups.length;
      if (actorCtx.turnId) rec.turnId = actorCtx.turnId;
      if (actorCtx.via) rec.via = actorCtx.via;
      if (actorCtx.hubAdminCrossSpoke) rec.hubAdminCrossSpoke = true;
    } else if (actorCtx.dropReason) {
      rec.actorDroppedReason = actorCtx.dropReason;
    }

    // 2. Rate limit per tenant, applied once the request is classified (step 3). MCP handshakes
    //    (initialize, notifications, ping, */list, the stateless GET/DELETE probes) draw from a
    //    separate bucket of PROTOCOL_RATE_MULTIPLIER x the tenant limit: one message that wakes
    //    several personas opens every one of their MCP clients at once, and those handshakes must
    //    not spend the tool-call budget (2026-09-30: Brightwire personas lost Drive and Planka).
    const perMinute = policy.tenants[tenant]?.rateLimitPerMinute ?? defaultRate;
    const admit = (handshake: boolean): boolean => {
      const ok = handshake
        ? limiter.take(`${tenant}\u0000protocol`, perMinute * PROTOCOL_RATE_MULTIPLIER)
        : limiter.take(tenant, perMinute);
      if (ok) return true;
      res.setHeader('retry-after', '10');
      sendJson(res, 429, rpcError(null, -32006, 'rate limit exceeded for tenant'), requestId);
      finish(429, 'deny:rate-limited');
      return false;
    };

    if (route.server === 'remote' && route.remoteId) {
      if (!deps.remoteMcpEnabled || !deps.remoteMcpBroker) {
        sendJson(res, 404, rpcError(null, -32004, 'remote MCP not enabled'), requestId);
        finish(404, 'deny:remote-disabled');
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, rpcError(null, -32601, 'method not allowed'), requestId);
        finish(405, 'deny:remote-http-method');
        return;
      }
      const remoteBody = await readBody(req, maxBody);
      if (remoteBody === null) {
        sendJson(res, 413, rpcError(null, -32007, 'request body too large'), requestId);
        finish(413, 'deny:body-too-large');
        return;
      }
      let remoteParsed: unknown;
      try {
        remoteParsed = remoteBody.length ? JSON.parse(remoteBody.toString('utf8')) : null;
      } catch {
        sendJson(res, 400, rpcError(null, -32700, 'parse error'), requestId);
        finish(400, 'deny:bad-json');
        return;
      }
      let connector = null;
      try {
        connector = await deps.remoteMcpBroker.resolve(tenant, route.remoteId);
      } catch {
        sendJson(res, 502, rpcError(null, -32010, 'remote connector lookup failed'), requestId);
        finish(502, 'deny:remote-broker-error');
        return;
      }
      if (!connector) {
        sendJson(res, 404, rpcError(null, -32004, 'remote connector not found'), requestId);
        finish(404, 'deny:remote-not-found');
        return;
      }
      rec.server = `remote:${connector.name}`;
      const calls = extractCalls(remoteParsed);
      if (calls.length === 0) {
        sendJson(res, 400, rpcError(null, -32600, 'invalid JSON-RPC request'), requestId);
        finish(400, 'deny:remote-invalid-rpc');
        return;
      }
      rec.method = joinCapped(calls.map((c) => c.method ?? '?'));
      const toolCalls = calls.filter((c) => c.method === 'tools/call');
      rec.tool = joinCapped(toolCalls.map((c) => c.tool ?? '?')) || null;
      if (!admit(calls.every((c) => isHandshake(c.method)))) return;

      let finalReason = 'allow:remote-handshake';
      for (const c of calls) {
        const d = decideRemoteToolCall(connector, tenant, persona, c.method, c.tool);
        if (!d.allow) {
          sendJson(
            res,
            403,
            rpcError(c.id ?? null, -32003, 'Remote MCP call denied by policy', {
              reason: d.reason,
              connector: connector.name,
              requestId,
            }),
            requestId,
          );
          finish(403, d.reason);
          return;
        }
        if (d.reason === 'allow:remote-tool') finalReason = d.reason;
      }

      try {
        const isToolsList = calls.length === 1 && calls[0]?.method === 'tools/list';
        const out = await proxyRemoteMcpRequest(connector, remoteBody, req.headers, {
          fetchImpl: deps.remoteMcpFetch,
          timeoutMs: deps.upstreamTimeoutMs,
          isToolsList,
        });
        const respHeaders: Record<string, string> = {
          'content-type': out.contentType,
          'x-axle-request-id': requestId,
          'cache-control': 'no-store',
        };
        if (out.sessionId) respHeaders['mcp-session-id'] = out.sessionId;
        res.writeHead(out.status, respHeaders);
        res.end(out.body);
        finish(out.status, finalReason);
      } catch {
        sendJson(res, 502, rpcError(null, -32010, 'remote MCP upstream error'), requestId);
        finish(502, 'deny:remote-upstream-error');
      }
      return;
    }

    const checkWorkspace = (parsed: unknown) => {
      const reason = workspaceDenial(
        policy,
        tenant,
        route.server,
        context,
        req.method,
        parsed,
        !!route.rest || !!route.query,
        req.headers['mcp-session-id'] !== undefined || req.headers['last-event-id'] !== undefined,
        req.headers['x-axle-persona'],
      );
      if (!reason) return true;
      sendJson(
        res,
        403,
        rpcError(null, -32013, 'Workspace access denied', {
          type: 'workspace_denied',
          reason,
          requestId,
        }),
        requestId,
      );
      finish(403, `deny:${reason}`);
      return false;
    };
    // 3. Body + policy.
    let body: Buffer | null = null;
    let hasToolsList = false;
    let decision: Decision;
    let allowed = 'allow';
    if (req.method === 'POST') {
      // Sign accepts a single PDF upload as base64 (10 MB + JSON framing).
      // Keep the existing cap for every other integration.
      body = await readBody(
        req,
        route.server === 'sign' ? Math.max(maxBody, 15 * 1024 * 1024) : maxBody,
      );
      if (body === null) {
        sendJson(res, 413, rpcError(null, -32007, 'request body too large'), requestId);
        finish(413, 'deny:body-too-large');
        return;
      }
      let parsed: unknown;
      try {
        parsed = body.length ? JSON.parse(body.toString('utf8')) : null;
      } catch {
        sendJson(res, 400, rpcError(null, -32700, 'parse error'), requestId);
        finish(400, 'deny:bad-json');
        return;
      }
      if (!checkWorkspace(parsed)) return;
      const calls = extractCalls(parsed);
      hasToolsList = calls.some((c) => c.method === 'tools/list');
      rec.method = joinCapped(calls.map((c) => c.method ?? '?'));
      rec.sourceReadAttempts = calls.filter(
        (c) =>
          c.method === 'tools/call' &&
          decideToolCall(policy, tenant, route.server, c.tool ?? '', persona).tier === 'read',
      ).length;
      if (!admit(calls.length > 0 && calls.every((c) => isHandshake(c.method)))) return;
      const toolCalls = calls.filter((c) => c.method === 'tools/call');
      rec.tool = joinCapped(toolCalls.map((c) => c.tool ?? '?')) || null;
      decision = decideProtocol(policy, tenant, route.server);
      if (decision.kind === 'allow' && enforceSpecialists && toolCalls.length) {
        if (!rosterSnapshot || rosterSnapshot.status === 'unavailable') {
          rec.rosterStatus = 'unavailable';
          sendJson(
            res,
            503,
            rpcError(toolCalls[0]?.id ?? null, -32016, 'specialist roster unavailable', {
              type: 'roster_unavailable',
              tenant,
              server: route.server,
              requestId,
            }),
            requestId,
          );
          finish(503, 'deny:roster-unavailable');
          return;
        }
        for (const c of toolCalls) {
          const ownership = decideSpecialistOwnership(
            policy,
            route.server,
            c.tool ?? '',
            persona,
            rosterSnapshot.claims,
            { internalLoopback },
          );
          if (!ownership.ok) {
            sendJson(
              res,
              403,
              rpcError(c.id, -32015, 'persona not allowed on claimed server', {
                type: 'persona_server_denied',
                tenant,
                server: route.server,
                tool: c.tool,
                persona,
                owner: ownership.owner,
                domain: ownership.domain,
                exclusivity: ownership.exclusivity,
                requestId,
                reason: ownership.reason,
              }),
              requestId,
            );
            finish(403, 'deny:persona-server');
            return;
          }
        }
      }
      let deferredApproval: {
        id: unknown;
        tool: string | null;
        decision: Extract<Decision, { kind: 'approval-required' }>;
      } | null = null;
      if (decision.kind === 'allow') {
        for (const c of toolCalls) {
          const d = decideToolCall(policy, tenant, route.server, c.tool ?? '', persona);
          decision = d;
          if (d.kind === 'allow' && d.override) rec.override = 'persona-tier';
          if (d.kind === 'deny') {
            rec.tier = d.tier;
            sendJson(
              res,
              403,
              rpcError(c.id, -32002, 'forbidden by tool policy', {
                type: 'policy_denied',
                tenant,
                server: route.server,
                tool: c.tool,
                tier: d.tier,
                requestId,
                reason: d.reason,
              }),
              requestId,
            );
            finish(403, 'deny:policy');
            return;
          }
          if (d.kind === 'approval-required') {
            if (!cronTurn) {
              rec.tier = d.tier;
              sendJson(
                res,
                403,
                rpcError(c.id, -32003, 'approval required', {
                  type: 'approval_required',
                  tenant,
                  server: route.server,
                  tool: c.tool,
                  tier: d.tier,
                  requestId,
                  reason: d.reason,
                  howTo:
                    'request an approval record through the Control API; v1 has no approval store',
                }),
                requestId,
              );
              finish(403, 'deny:approval-required');
              return;
            }
            if (!deferredApproval) deferredApproval = { id: c.id, tool: c.tool, decision: d };
          }
        }
      }

      // 3a. Scheduled automation approver gate (L404/L405): cron turns calling send/delete tools
      //     must carry a valid, unexpired tenant approver record within cap, even when policy
      //     otherwise allows the tool/tier for interactive turns.
      const cronCapKey = cronTurn?.turn ? `${tenant}\u0000${cronTurn.turn}` : null;
      let autoGate: ReturnType<typeof decideAutomationGate> | null = null;
      if (cronTurn && toolCalls.length && (decision.kind === 'allow' || deferredApproval)) {
        const usedCount = cronCapKey ? (cronActionCounts.get(cronCapKey) ?? 0) : 0;
        autoGate = decideAutomationGate(
          policy,
          route.server,
          toolCalls,
          cronTurn,
          now(),
          usedCount,
        );
        if (autoGate.fact) rec.automation = autoGate.fact;
        if (autoGate.denial) {
          rec.tier =
            policy.servers[route.server]?.tools[autoGate.denial.tool] ?? decision.tier ?? null;
          sendJson(
            res,
            403,
            rpcError(autoGate.denial.id, -32014, autoGate.denial.message, {
              type: 'automation_approver_required',
              tenant,
              server: route.server,
              tool: autoGate.denial.tool,
              sideEffectClass: autoGate.denial.sideEffectClass,
              code: autoGate.denial.code,
              requestId,
              reason: autoGate.denial.message,
            }),
            requestId,
          );
          finish(403, 'deny:automation-approver-required');
          return;
        }
      }
      if (deferredApproval) {
        rec.tier = deferredApproval.decision.tier;
        sendJson(
          res,
          403,
          rpcError(deferredApproval.id, -32003, 'approval required', {
            type: 'approval_required',
            tenant,
            server: route.server,
            tool: deferredApproval.tool,
            tier: deferredApproval.decision.tier,
            requestId,
            reason: deferredApproval.decision.reason,
            howTo: 'request an approval record through the Control API; v1 has no approval store',
          }),
          requestId,
        );
        finish(403, 'deny:approval-required');
        return;
      }
      rec.tier = toolCalls.length ? decision.tier : 'protocol';

      // 3a-bis. Declarative actor policies (Q1/Q2): enforced on tools/call only (never tools/list).
      if (decision.kind === 'allow' && toolCalls.length) {
        for (const c of toolCalls) {
          const toolName = c.tool ?? '';
          const toolTier = policy.servers[route.server]?.tools[toolName] ?? decision.tier;
          const actorDecision = decideActorPolicy(
            policy,
            tenant,
            route.server,
            toolName,
            toolTier,
            actorCtx,
          );
          if (!actorDecision.ok) {
            rec.tier = toolTier;
            rec.actorPolicyDenied = { reason: actorDecision.reason, code: actorDecision.code };
            sendJson(
              res,
              403,
              rpcError(c.id, -32017, 'forbidden by actor policy', {
                type: 'actor_policy_denied',
                tenant,
                server: route.server,
                tool: c.tool,
                tier: toolTier,
                code: actorDecision.code,
                requestId,
                reason: actorDecision.reason,
              }),
              requestId,
            );
            finish(403, 'deny:actor-policy');
            return;
          }
          if (actorDecision.hubAdminOverride) rec.hubAdminOverride = true;
        }
      }

      // 3b. Argument guards (D7): only for calls the tool policy allowed, only where the tenant's
      //     policy set has guards and the tool's manifest declares the effect a guard reads.
      if (decision.kind === 'allow' && toolCalls.length) {
        const g = decideGuards(policy, tenant, route.server, toolCalls, now(), persona);
        if (g.facts.length) rec.guards = g.facts;
        if (g.truncated) rec.guardsTruncated = g.truncated;
        if (g.denial) {
          sendJson(
            res,
            403,
            rpcError(g.denial.id, -32012, g.denial.message, {
              type: 'guard_denied',
              tenant,
              server: route.server,
              tool: g.denial.tool,
              guard: g.denial.rule.id,
              guardType: g.denial.rule.type,
              fields: g.denial.fact.fields ?? [],
              domains: g.denial.fact.domains ?? [],
              repos: g.denial.fact.repos ?? [],
              requestId,
              reason: g.denial.message,
            }),
            requestId,
          );
          finish(403, 'deny:guard');
          return;
        }
        if (g.wouldDeny) allowed = 'allow:guard-shadow';
        if (cronCapKey && autoGate?.applicable && autoGate.fact?.cap !== undefined) {
          recordCronActions(cronCapKey, autoGate.sendDeleteCount);
        }
      }
    } else if (req.method === 'GET' || req.method === 'DELETE') {
      if (!checkWorkspace(null)) return;
      rec.method = req.method;
      if (!admit(true)) return;
      rec.tier = 'protocol';
      decision = decideProtocol(policy, tenant, route.server);
    } else {
      sendJson(res, 405, rpcError(null, -32008, 'method not allowed'), requestId);
      finish(405, 'deny:method');
      return;
    }
    if (decision.kind !== 'allow') {
      sendJson(
        res,
        403,
        rpcError(null, -32002, 'forbidden by tool policy', {
          type: 'policy_denied',
          tenant,
          server: route.server,
          requestId,
          reason: decision.reason,
        }),
        requestId,
      );
      finish(403, 'deny:policy');
      return;
    }

    // Resolve Gmail references after authorizing the Drive write. The source read
    // re-enters this listener and receives its own policy checks and audit record.
    if (route.server === 'gdrive' && body) {
      const parsed = JSON.parse(body.toString('utf8'));
      if (hasGmailReference(parsed)) {
        try {
          if (route.rest || route.query)
            throw new Error('gmailAttachment requires the standard MCP route');
          if (attachmentTransferActive)
            throw new Error(
              'Gmail attachment transfer busy; retry later (no Drive write attempted)',
            );
          attachmentTransferActive = true;
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              attachmentTransferActive = false;
            }
          };
          res.once('finish', release);
          res.once('close', release);
          body = await resolveGmailAttachment(
            parsed,
            req,
            deps.upstreamTimeoutMs ?? 120_000,
            internalLoopbackToken,
          );
        } catch (e) {
          const message =
            e instanceof Error &&
            (e.message.startsWith('Gmail') || e.message.startsWith('gmailAttachment'))
              ? (e as Error).message
              : 'Gmail attachment transfer unavailable; no Drive write attempted';
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed?.id ?? null,
              result: { isError: true, content: [{ type: 'text', text: message }] },
            }),
            requestId,
          );
          finish(200, 'allow:attachment-transfer-failed');
          return;
        }
      }
    }

    const buildUpstreamHeaders = (
      targetServer: string,
      subRequestId: string,
      includeCallerHeaders: boolean,
    ): Record<string, string> => {
      const headers: Record<string, string> = {};
      if (includeCallerHeaders) {
        for (const [k, v] of Object.entries(req.headers)) {
          const key = k.toLowerCase();
          if (HOP_BY_HOP.has(key) || key === 'authorization' || key.startsWith('x-axle-')) continue;
          if (typeof v === 'string') headers[key] = v;
          else if (Array.isArray(v)) headers[key] = v.join(', ');
        }
      }
      headers['x-axle-tenant'] = tenant;
      headers['x-axle-request-id'] = subRequestId;
      if (persona) headers['x-axle-persona'] = persona;
      const hubAudit =
        actor === HUB_AGENT_ACTOR ? hubAgentAuditLine(req.headers['x-axle-hub-agent-audit']) : '';
      const hubFetch =
        actor === HUB_AGENT_ACTOR ? hubAgentFetchHeader(req.headers['x-axle-hub-agent-fetch']) : '';
      const officeRaw = req.headers['x-axle-private-office'];
      const office =
        targetServer === 'sharepoint' &&
        actor === HUB_AGENT_ACTOR &&
        hubAudit &&
        parsePrivateOffice(officeRaw, tenant, now())
          ? String(officeRaw)
          : '';
      if (office) headers['x-axle-private-office'] = office;
      if (hubAudit) headers['x-axle-hub-agent-audit'] = hubAudit;
      if (hubFetch) headers['x-axle-hub-agent-fetch'] = hubFetch;
      if (actor && pass.kind === 'allow') {
        const b = pass.binding;
        headers['x-axle-actor'] = actor;
        headers['x-axle-actor-specialist'] = pass.specialist;
        headers['x-axle-actor-via'] = b.via;
        headers['x-axle-turn-id'] = b.turn;
        headers['x-axle-source-message'] = b.msg;
        if (deps.signer)
          headers['x-axle-actor-signature'] = deps.signer.signActorTurn(
            tenant,
            actor,
            pass.specialist,
            b.via,
            b.turn,
            b.msg,
            subRequestId,
            now(),
          );
      } else if (actor) {
        headers['x-axle-actor'] = actor;
        if (deps.signer) {
          headers['x-axle-actor-signature'] = office
            ? deps.signer.signActorOffice(
                tenant,
                actor,
                subRequestId,
                hubAudit,
                hubFetch,
                office,
                now(),
              )
            : hubAudit || hubFetch
              ? deps.signer.signActorScope(tenant, actor, subRequestId, hubAudit, hubFetch, now())
              : deps.signer.signActor(tenant, actor, subRequestId, now());
        }
      }
      const h1OnlyServers =
        deps.plankaH2Enabled === true ? ALWAYS_H1_ONLY_SERVERS : DEFAULT_H1_ONLY_SERVERS;
      if (actorCtx.legacyH1 && human) {
        headers['x-axle-actor-kind'] = actorCtx.actorKind;
        headers['x-axle-human-subject'] = human.subject;
        headers['x-axle-human-email'] = human.email;
        if (deps.signer)
          headers['x-axle-human-signature'] = deps.signer.signHuman(
            tenant,
            human.subject,
            human.email,
            subRequestId,
            now(),
          );
      } else if (!h1OnlyServers.has(targetServer)) {
        headers['x-axle-actor-kind'] = actorCtx.actorKind;
        if (actorCtx.actorKind === 'human') {
          const subject = actorCtx.subject ?? '';
          const email = actorCtx.email ?? '';
          const groupsCsv = [...new Set(actorCtx.groups)].sort().join(',');
          const existingTurnId = headers['x-axle-turn-id'];
          const turnId = actorCtx.turnId ?? existingTurnId ?? '';
          if (actorCtx.turnId && existingTurnId && actorCtx.turnId !== existingTurnId) {
            headers['x-axle-human-turn-id'] = actorCtx.turnId;
          } else if (turnId) {
            headers['x-axle-turn-id'] = turnId;
          }
          headers['x-axle-human-subject'] = subject;
          headers['x-axle-human-email'] = email;
          headers['x-axle-human-groups'] = groupsCsv;
          if (deps.signer)
            headers['x-axle-human-signature'] = deps.signer.signHumanV2(
              tenant,
              'human',
              subject,
              email,
              groupsCsv,
              turnId,
              subRequestId,
              now(),
            );
        } else if (deps.signer) {
          headers['x-axle-human-signature'] = deps.signer.signHumanV2(
            tenant,
            'autonomous',
            '',
            '',
            '',
            '',
            subRequestId,
            now(),
          );
        }
      }
      if (deps.signer)
        headers['x-axle-tenant-signature'] = persona
          ? deps.signer.signPersona(tenant, persona, subRequestId, now())
          : deps.signer.sign(tenant, subRequestId, now());
      return headers;
    };

    // Server-side Outlook-to-SharePoint attachment transfer: stream directly between
    // mcp-outlook and mcp-sharepoint after authorizing BOTH sides.
    if (route.server === 'outlook' && body) {
      const parsed = JSON.parse(body.toString('utf8'));
      if (isOutlookSharePointTransferCall(parsed)) {
        const rpcId =
          !Array.isArray(parsed) && parsed && typeof parsed === 'object'
            ? (parsed.id ?? null)
            : null;
        if (route.rest || route.query) {
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: 'outlook_save_attachment_to_sharepoint requires the standard MCP route',
                  },
                ],
              },
            }),
            requestId,
          );
          finish(200, 'allow:attachment-transfer-failed');
          return;
        }
        let validatedArgs: ReturnType<typeof validateTransferArgs>;
        try {
          validatedArgs = validateTransferArgs(parsed);
        } catch (e: unknown) {
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: sanitizeTransferError(e instanceof Error ? e.message : String(e)),
                  },
                ],
              },
            }),
            requestId,
          );
          finish(200, 'allow:attachment-transfer-failed');
          return;
        }

        const denyCrossPolicy = (
          targetServer: 'outlook' | 'sharepoint',
          toolName: string,
          d: Exclude<Decision, { kind: 'allow' }>,
        ) => {
          rec.tier = d.tier;
          if (d.kind === 'approval-required') {
            sendJson(
              res,
              403,
              rpcError(rpcId, -32003, 'approval required', {
                type: 'approval_required',
                tenant,
                server: targetServer,
                tool: toolName,
                tier: d.tier,
                requestId,
                reason: d.reason,
              }),
              requestId,
            );
            finish(403, 'deny:approval-required');
          } else {
            sendJson(
              res,
              403,
              rpcError(rpcId, -32002, 'forbidden by tool policy', {
                type: 'policy_denied',
                tenant,
                server: targetServer,
                tool: toolName,
                tier: d.tier,
                requestId,
                reason: d.reason,
              }),
              requestId,
            );
            finish(403, 'deny:policy');
          }
        };

        const outReadDec = decideToolCall(
          policy,
          tenant,
          'outlook',
          'outlook_get_attachment',
          persona,
        );
        if (outReadDec.kind !== 'allow') {
          denyCrossPolicy('outlook', 'outlook_get_attachment', outReadDec);
          return;
        }
        const spProto = decideProtocol(policy, tenant, 'sharepoint');
        if (spProto.kind !== 'allow') {
          denyCrossPolicy('sharepoint', 'sharepoint_upload_file', spProto);
          return;
        }
        const spUploadDec = decideToolCall(
          policy,
          tenant,
          'sharepoint',
          'sharepoint_upload_file',
          persona,
        );
        if (spUploadDec.kind !== 'allow') {
          denyCrossPolicy('sharepoint', 'sharepoint_upload_file', spUploadDec);
          return;
        }

        if (activeOutlookSpTransfers >= maxOutlookSpTransfers) {
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: {
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: 'Outlook attachment transfer busy; retry later (no SharePoint write attempted)',
                  },
                ],
              },
            }),
            requestId,
          );
          finish(200, 'allow:attachment-transfer-busy');
          return;
        }

        activeOutlookSpTransfers++;
        try {
          const spServer = policy.servers.sharepoint;
          const outServer = policy.servers.outlook;
          if (!spServer || !outServer) {
            throw new TransferStepError(
              403,
              'server_missing',
              'Outlook or SharePoint server is unavailable',
            );
          }
          const receipt = await executeOutlookToSharePointTransfer({
            tenant,
            args: validatedArgs,
            outlookUpstream: outServer.upstream,
            sharepointUpstream: spServer.upstream,
            buildHeaders: (srv, subReqId) => buildUpstreamHeaders(srv, subReqId, false),
            timeoutMs: deps.upstreamTimeoutMs ?? 120_000,
            requestFn,
          });
          deps.audit.write({
            type: 'axle.audit',
            ts: new Date(started).toISOString(),
            requestId,
            tenant,
            server: 'sharepoint',
            tool: 'sharepoint_upload_file',
            method: 'tools/call',
            tier: 'write',
            decision: 'allow',
            status: 200,
            latencyMs: Math.max(0, now() - started),
            tenantHeaderIgnored,
            authMode: authResult.mode,
            persona,
            personaBound,
            ...(actor ? { actor } : {}),
          });
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'text', text: formatTransferReceipt(receipt) }] },
            }),
            requestId,
          );
          finish(200, allowed);
          return;
        } catch (e: unknown) {
          const message = sanitizeTransferError(
            e instanceof TransferStepError || e instanceof Error
              ? e.message
              : 'Outlook attachment transfer failed',
          );
          sendJson(
            res,
            200,
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcId,
              result: { isError: true, content: [{ type: 'text', text: message }] },
            }),
            requestId,
          );
          finish(200, 'allow:attachment-transfer-failed');
          return;
        } finally {
          activeOutlookSpTransfers--;
        }
      }
    }

    // 4. Proxy. Tenant identity is injected here and only here.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const server = policy.servers[route.server]!;
    const target = new URL(upstreamUrl(server.upstream, route));
    const headers = buildUpstreamHeaders(route.server, requestId, true);
    if (body) headers['content-length'] = String(body.length);
    if (hasToolsList) delete headers['accept-encoding'];
    const maxToolsListBytes = deps.maxToolsListResponseBytes ?? Math.max(maxBody, 4 * 1024 * 1024);

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (status: number, decisionLabel: string) => {
        if (settled) return;
        settled = true;
        finish(status, decisionLabel);
        resolve();
      };
      const up = requestFn(
        target,
        { method: req.method, headers, timeout: deps.upstreamTimeoutMs ?? 120_000 },
        (upRes) => {
          const status = upRes.statusCode ?? 502;
          const outHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (v === undefined || HOP_BY_HOP.has(k)) continue;
            outHeaders[k] = v;
          }
          outHeaders['x-axle-request-id'] = requestId;

          if (hasToolsList && status >= 200 && status < 300) {
            const chunks: Buffer[] = [];
            let size = 0;
            upRes.on('data', (chunk: Buffer) => {
              if (settled) return;
              size += chunk.length;
              if (size > maxToolsListBytes) {
                if (!res.headersSent) {
                  sendJson(
                    res,
                    502,
                    rpcError(null, -32010, 'upstream tools/list response too large', {
                      type: 'tools_list_filter_failed',
                      reason: 'response-too-large',
                      requestId,
                    }),
                    requestId,
                  );
                }
                done(502, 'deny:tools-list-filter');
                up.destroy();
                return;
              }
              chunks.push(chunk);
            });
            upRes.on('end', () => {
              if (settled) return;
              const rawBuf = Buffer.concat(chunks);
              if ((status === 202 || status === 204) && rawBuf.length === 0) {
                res.writeHead(status, outHeaders);
                res.end();
                done(status, allowed);
                return;
              }
              const encoding =
                typeof upRes.headers['content-encoding'] === 'string'
                  ? upRes.headers['content-encoding'].trim().toLowerCase()
                  : '';
              if (encoding && encoding !== 'identity') {
                sendJson(
                  res,
                  502,
                  rpcError(null, -32010, 'upstream tools/list response could not be filtered', {
                    type: 'tools_list_filter_failed',
                    reason: 'encoded-response',
                    requestId,
                  }),
                  requestId,
                );
                done(502, 'deny:tools-list-filter');
                return;
              }
              delete outHeaders['content-encoding'];
              const contentType =
                typeof upRes.headers['content-type'] === 'string'
                  ? upRes.headers['content-type']
                  : undefined;
              const rosterUnavailable =
                enforceSpecialists && (!rosterSnapshot || rosterSnapshot.status === 'unavailable');
              const claims = rosterSnapshot?.claims ?? [];
              const filtered = filterToolsListResponse(
                contentType,
                rawBuf.toString('utf8'),
                (toolName) =>
                  isToolVisible(policy, tenant, route.server, toolName, persona, claims, {
                    enforceSpecialists,
                    rosterUnavailable,
                    internalLoopback,
                  }),
              );
              if (!filtered.ok) {
                sendJson(
                  res,
                  502,
                  rpcError(null, -32010, 'upstream tools/list response could not be filtered', {
                    type: 'tools_list_filter_failed',
                    reason: filtered.reason,
                    requestId,
                  }),
                  requestId,
                );
                done(502, 'deny:tools-list-filter');
                return;
              }
              const outBuf = Buffer.from(filtered.body, 'utf8');
              outHeaders['content-length'] = String(outBuf.length);
              res.writeHead(status, outHeaders);
              res.end(outBuf);
              done(status, allowed);
            });
            upRes.on('error', () => {
              if (settled) return;
              if (!res.headersSent) {
                sendJson(
                  res,
                  502,
                  rpcError(null, -32009, 'upstream stream error', { requestId }),
                  requestId,
                );
              } else {
                res.end();
              }
              done(502, 'allow:upstream-stream-error');
            });
            return;
          }

          res.writeHead(status, outHeaders);
          upRes.pipe(res);
          upRes.on('end', () => {
            done(status, allowed);
          });
          upRes.on('error', () => {
            res.end();
            done(502, 'allow:upstream-stream-error');
          });
        },
      );
      up.on('timeout', () => up.destroy(new Error('upstream timeout')));
      up.on('error', (e) => {
        if (settled) return;
        if (!res.headersSent) {
          sendJson(
            res,
            502,
            rpcError(null, -32009, 'upstream unavailable', {
              requestId,
              reason: (e as Error).message.slice(0, 120),
            }),
            requestId,
          );
        } else {
          res.end();
        }
        done(502, 'allow:upstream-error');
      });
      // Client disconnect: tear down the upstream stream (SSE).
      res.on('close', () => up.destroy());
      if (body) up.end(body);
      else if (req.method === 'GET' || req.method === 'DELETE') up.end();
      else req.pipe(up);
    });
  };
}
