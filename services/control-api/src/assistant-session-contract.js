// Shared AX2 contract for the `assistant` principal kind and row-scoped restricted session JWTs
// (docs/prd/hub-admin-assistant-kit-prd.md sections 6.2 and 9.6).
// Pure Node stdlib so both control-api and mcp-axle import it without extra dependencies.

import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { HUB_CHAT_TOOLS } from './hub-chat-contract.js';
import { HUB_MATTERMOST_TOOLS } from './hub-mattermost-contract.js';
import { HUB_PLANKA_TOOLS } from './hub-planka-contract.js';
import { reviewListKind } from './review-list-compat.js';
import { ASSISTANT_POLLER_SCOPES, ASSISTANT_RESTRICTED_SCOPES } from './scopes.js';

export const ASSISTANT_SESSION_ISSUER = 'axle-control-api';
export const ASSISTANT_SESSION_AUDIENCE_PREFIX = 'mcp-axle:';
export const ASSISTANT_ROLE = 'hub-admin-assistant';
export const ASSISTANT_CLIENT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const ASSISTANT_ROW_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
export const ASSISTANT_HUB_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
export const ASSISTANT_CLOCK_SKEW_SECONDS = 30;
export const DEFAULT_ASSISTANT_WRITE_CAP = 10;

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function assistantSessionAudience(hubId = 'hub') {
  const clean = String(hubId || 'hub')
    .trim()
    .toLowerCase();
  if (!ASSISTANT_HUB_ID_RE.test(clean)) {
    throw new Error(`assistant session hubId ${JSON.stringify(hubId)} is invalid`);
  }
  return `${ASSISTANT_SESSION_AUDIENCE_PREFIX}${clean}`;
}

/** Parse comma/space-separated or array client IDs for OIDC_ASSISTANT_CLIENTS / MCP_AXLE_ASSISTANT_CLIENTS. */
export function parseAssistantClients(value, envName = 'ASSISTANT_CLIENTS') {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/);
  const out = [];
  for (const entry of raw) {
    const clean = String(entry ?? '').trim();
    if (!clean) continue;
    if (!ASSISTANT_CLIENT_RE.test(clean)) {
      throw new Error(`${envName}: ${JSON.stringify(clean)} is not a valid client id`);
    }
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function decodeJwtSegment(seg) {
  const parsed = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('segment is not an object');
  }
  return parsed;
}

/** True when `token` is a compact JWS carrying the Control API assistant row-session issuer and audience prefix. */
export function looksLikeAssistantSessionJwt(token) {
  if (typeof token !== 'string' || token.length > 16 * 1024 || !JWT_RE.test(token)) return false;
  try {
    const payload = decodeJwtSegment(token.split('.')[1]);
    return (
      payload.iss === ASSISTANT_SESSION_ISSUER &&
      typeof payload.aud === 'string' &&
      payload.aud.startsWith(ASSISTANT_SESSION_AUDIENCE_PREFIX)
    );
  } catch {
    return false;
  }
}

/** Import an Ed25519 public JWK as a KeyObject, or null when unusable. */
export function importEd25519Jwk(jwk) {
  if (!jwk || typeof jwk !== 'object') return null;
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string' || !jwk.x)
    return null;
  if (jwk.use && jwk.use !== 'sig') return null;
  if (jwk.alg && jwk.alg !== 'EdDSA') return null;
  try {
    return {
      kid: typeof jwk.kid === 'string' ? jwk.kid : '',
      key: createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
        format: 'jwk',
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Verify a Control API–signed Ed25519 row-scoped assistant JWT offline.
 * `getKey(kid)` returns a Node KeyObject (or `{ key }`) or null.
 * Throws an Error with `.code = 'unauthenticated'` on any invalid/expired token.
 */
export async function verifyAssistantRowJwt(
  token,
  {
    getKey,
    expectedAudience,
    now = Date.now,
    clockSkewSeconds = ASSISTANT_CLOCK_SKEW_SECONDS,
  } = {},
) {
  const fail = (reason) =>
    Object.assign(new Error(`invalid assistant session token: ${reason}`), {
      code: 'unauthenticated',
      status: 401,
    });
  if (typeof token !== 'string' || token.length > 16 * 1024 || !JWT_RE.test(token)) {
    throw fail('malformed');
  }
  const [h, p, s] = token.split('.');
  let header;
  let claims;
  try {
    header = decodeJwtSegment(h);
    claims = decodeJwtSegment(p);
  } catch {
    throw fail('malformed');
  }
  if (header.alg !== 'EdDSA') throw fail('algorithm not accepted');
  if (header.crit !== undefined) throw fail('critical header not supported');
  if (claims.iss !== ASSISTANT_SESSION_ISSUER) throw fail('issuer not accepted');
  if (typeof expectedAudience === 'string' && expectedAudience) {
    if (claims.aud !== expectedAudience) throw fail('audience not accepted');
  } else if (
    typeof claims.aud !== 'string' ||
    !claims.aud.startsWith(ASSISTANT_SESSION_AUDIENCE_PREFIX)
  ) {
    throw fail('audience not accepted');
  }
  const kid = typeof header.kid === 'string' ? header.kid : '';
  const resolved = await getKey(kid);
  const keyObj = resolved?.key || resolved || null;
  if (!keyObj) throw fail('unknown signing key');
  let valid = false;
  try {
    valid = cryptoVerify(
      null,
      Buffer.from(`${h}.${p}`, 'ascii'),
      keyObj,
      Buffer.from(s, 'base64url'),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw fail('bad signature');

  const t = Math.floor(now() / 1000);
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw fail('exp missing');
  if (claims.exp <= t - clockSkewSeconds) throw fail('expired');
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== 'number' || claims.nbf > t + clockSkewSeconds)
  ) {
    throw fail('not yet valid');
  }
  if (
    claims.iat !== undefined &&
    (typeof claims.iat !== 'number' || claims.iat > t + clockSkewSeconds)
  ) {
    throw fail('issued in the future');
  }
  if (claims.tier !== 'restricted') throw fail('tier must be restricted');
  if (typeof claims.sub !== 'string' || !claims.sub.startsWith('assistant:')) {
    throw fail('sub must be assistant:<client>');
  }
  const client =
    typeof claims.client === 'string' && ASSISTANT_CLIENT_RE.test(claims.client)
      ? claims.client
      : claims.sub.slice('assistant:'.length);
  if (!ASSISTANT_CLIENT_RE.test(client) || claims.sub !== `assistant:${client}`) {
    throw fail('client mismatch');
  }
  if (typeof claims.row !== 'string' || !ASSISTANT_ROW_ID_RE.test(claims.row)) {
    throw fail('row missing');
  }
  if (typeof claims.jti !== 'string' || !claims.jti || claims.jti.length > 128) {
    throw fail('jti missing');
  }

  const threadId = typeof claims.thread === 'string' && claims.thread ? claims.thread : null;
  const cardId = typeof claims.card === 'string' && claims.card ? claims.card : null;
  const responder =
    typeof claims.responder === 'string' && claims.responder ? claims.responder : null;

  return {
    claims,
    principal: {
      kind: 'assistant',
      tier: 'restricted',
      role: ASSISTANT_ROLE,
      binding: 'hub',
      slug: null,
      scopes: [...ASSISTANT_RESTRICTED_SCOPES],
      coreApproval: false,
      email: '',
      subject: claims.sub,
      client,
      issuer: claims.iss,
      persona: '',
      jti: claims.jti,
      session: {
        rowId: claims.row,
        threadId,
        cardId,
        responder,
      },
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    },
  };
}

// Section 6.2 write tool allowlists for the restricted assistant tier.
export const ASSISTANT_PLANKA_WRITE_TOOLS = Object.freeze([
  'planka_create_comment',
  'planka_move_card',
  'planka_set_checklist_item',
]);
export const ASSISTANT_MATTERMOST_WRITE_TOOLS = Object.freeze(['mattermost_reply']);
export const ASSISTANT_HUB_CHAT_WRITE_TOOLS = Object.freeze(['hub_chat_reply']);
export const ASSISTANT_MENTION_TOOLS = Object.freeze([
  'mention_queue_list',
  'mention_queue_ack',
  'assistant_turn_get',
  'assistant_reply',
  'assistant_progress',
  'mention_verify',
]);

export const ASSISTANT_PLANKA_READ_TOOLS = Object.freeze(
  HUB_PLANKA_TOOLS.filter((t) => t.tier === 'read').map((t) => t.name),
);
export const ASSISTANT_MATTERMOST_READ_TOOLS = Object.freeze(
  HUB_MATTERMOST_TOOLS.filter((t) => t.tier === 'read').map((t) => t.name),
);
export const ASSISTANT_HUB_CHAT_READ_TOOLS = Object.freeze(
  HUB_CHAT_TOOLS.filter((t) => t.tier === 'read').map((t) => t.name),
);

/**
 * Explicit scope required for every non-operator-contract tool that an `assistant` principal may call.
 * Any tool absent from both operator-contract scopes and this map is NEVER exposed to `kind: 'assistant'`.
 */
export const ASSISTANT_EXTRA_TOOL_SCOPES = Object.freeze({
  operator_identity: 'assistant:policy-read',
  operator_capabilities: 'assistant:policy-read',
  operator_policy: 'assistant:policy-read',
  skills_list: 'assistant:policy-read',
  skill_get: 'assistant:policy-read',
  action_get: 'assistant:policy-read',
  runners_refusals: 'assistant:policy-read',
  cloud_cost_report: 'assistant:cloud-cost-read',
  cloud_power_inventory: 'assistant:cloud-power-read',
  hub_memory_search: 'assistant:memory-read',
  hub_memory_catchup: 'assistant:memory-read',
  hub_memory_kg: 'assistant:memory-read',
  hub_memory_note: 'assistant:memory-write',
  hub_memory_upload: 'assistant:memory-write',
  plan_list: 'assistant:plans-read',
  plan_record: 'assistant:plans-write',
  plan_close: 'assistant:plans-write',
  cloud_power_request: 'assistant:cloud-power-request',
  repos_issue_create: 'assistant:issues-create',
  repos_issue_comment: 'assistant:issues-create',
  ...Object.fromEntries(ASSISTANT_PLANKA_READ_TOOLS.map((n) => [n, 'assistant:planka-read'])),
  ...Object.fromEntries(ASSISTANT_PLANKA_WRITE_TOOLS.map((n) => [n, 'assistant:planka-write'])),
  ...Object.fromEntries(ASSISTANT_MATTERMOST_READ_TOOLS.map((n) => [n, 'assistant:chat-read'])),
  ...Object.fromEntries(ASSISTANT_MATTERMOST_WRITE_TOOLS.map((n) => [n, 'assistant:chat-reply'])),
  ...Object.fromEntries(ASSISTANT_HUB_CHAT_READ_TOOLS.map((n) => [n, 'assistant:chat-read'])),
  ...Object.fromEntries(ASSISTANT_HUB_CHAT_WRITE_TOOLS.map((n) => [n, 'assistant:chat-reply'])),
});

/** True when `principal` is a restricted row-scoped assistant session bound to hub. */
export function isRestrictedAssistantPrincipal(principal) {
  return (
    principal?.kind === 'assistant' &&
    principal.tier === 'restricted' &&
    principal.role === ASSISTANT_ROLE &&
    principal.binding === 'hub'
  );
}

/** True when `principal` is a poller-tier assistant client-credentials principal bound to hub. */
export function isPollerAssistantPrincipal(principal) {
  return (
    principal?.kind === 'assistant' &&
    principal.tier !== 'restricted' &&
    principal.role === ASSISTANT_ROLE &&
    principal.binding === 'hub'
  );
}

/** Default scopes for an `assistant` principal based on its tier. */
export function assistantScopesForTier(tier) {
  return tier === 'restricted' ? [...ASSISTANT_RESTRICTED_SCOPES] : [...ASSISTANT_POLLER_SCOPES];
}

/**
 * Section 6.2 card move rules for the restricted assistant tier:
 * - any list -> Admin Review (or legacy Human Review)
 * - Blockers -> To Do
 * Nothing else.
 */
export function isAllowedAssistantCardMove(sourceListName, destListName) {
  const dest = String(destListName || '')
    .trim()
    .toLowerCase();
  if (!dest) return false;
  if (reviewListKind(destListName) !== null) return true;
  const src = String(sourceListName || '')
    .trim()
    .toLowerCase();
  return src === 'blockers' && dest === 'to do';
}
