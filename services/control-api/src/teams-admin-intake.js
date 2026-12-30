// AX5 Teams admin intake (PRD hub-admin-assistant-kit 9.3, 9.4, A13):
// Verifies Bot Framework JWTs (RS256 signature, issuer, audience = admin bot app id,
// lifetime, and trusted serviceUrl), enforces tenant + (team, channel) allowlist,
// refuses group chats, personal chats, and application senders, requires an actual
// mention entity for the admin bot, verifies live enrolled hub-admin membership
// through chatIdentities, deduplicates activities, and enqueues ids-only work rows.

import { createHash, createPublicKey, createVerify, randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import { log } from './log.js';

export const BOT_FRAMEWORK_ISSUER = 'https://api.botframework.com';
export const DEFAULT_BOT_FRAMEWORK_JWKS_URL = 'https://login.botframework.com/v1/.well-known/keys';

const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
const TEAMS_CHANNEL_RE = /^19:[A-Za-z0-9_.-]{1,200}@thread\.(tacv2|skype)$/;
const TRUSTED_SERVICE_HOST_RE =
  /(^|\.)(botframework\.com|trafficmanager\.net|botframework\.us|botframework\.cn)$/i;

/**
 * Verify that a Bot Framework serviceUrl is HTTPS, free of userinfo, and on an
 * official Bot Framework / Teams host (or an explicitly configured allowlisted host).
 */
export function isTrustedServiceUrl(rawUrl, extraHosts = []) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!host || /^[0-9.]+$/.test(host) || host.includes(':')) return false;
  if (TRUSTED_SERVICE_HOST_RE.test(host)) return true;
  return (extraHosts || []).some(
    (h) =>
      String(h || '')
        .trim()
        .toLowerCase() === host,
  );
}

/**
 * Deterministic dedupe key for Teams intake activities (matches AX4 providerDedupeKey).
 */
export function teamsActivityDedupeKey({
  tenantId = '',
  teamId = '',
  channelId = '',
  conversationId = '',
  messageId = '',
} = {}) {
  const seed = [
    'teams',
    String(tenantId || '')
      .trim()
      .toLowerCase(),
    String(teamId || '')
      .trim()
      .toLowerCase(),
    String(channelId || '').trim(),
    String(conversationId || '').trim(),
    String(messageId || '').trim(),
  ].join('|');
  return `teams:${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

/** True iff the activity carries an explicit `mention` entity targeting the admin bot. */
export function hasAdminBotMention(activity, botAppId) {
  const entities = Array.isArray(activity?.entities) ? activity.entities : [];
  const recipientId = String(activity?.recipient?.id || '')
    .trim()
    .toLowerCase();
  const expectedIds = new Set();
  const appId = String(botAppId || '')
    .trim()
    .toLowerCase();
  if (appId) {
    expectedIds.add(`28:${appId}`);
    expectedIds.add(appId);
  }
  if (recipientId) expectedIds.add(recipientId);
  if (!expectedIds.size) return false;
  return entities.some((e) => {
    if (!e || String(e.type || '').toLowerCase() !== 'mention') return false;
    const mid = String(e.mentioned?.id || '')
      .trim()
      .toLowerCase();
    return Boolean(mid && expectedIds.has(mid));
  });
}

/** True if `activity.from` is missing, a bot/application, or lacks a valid Entra user OID. */
export function isApplicationSender(activity) {
  const from = activity?.from;
  if (!from || typeof from !== 'object') return true;
  const role = String(from.role || '')
    .trim()
    .toLowerCase();
  if (role && role !== 'user') return true;
  const fromId = String(from.id || '')
    .trim()
    .toLowerCase();
  if (!fromId || fromId.startsWith('28:')) return true;
  if (from.application || from.appId) return true;
  const oid = String(from.aadObjectId || '').trim();
  if (!GUID_RE.test(oid)) return true;
  return false;
}

function parseJwtParts(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new HttpError(401, 'malformed Bot Framework JWT');
  }
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const signature = Buffer.from(parts[2], 'base64url');
    return {
      header,
      payload,
      signingInput: `${parts[0]}.${parts[1]}`,
      signature,
    };
  } catch {
    throw new HttpError(401, 'malformed Bot Framework JWT encoding');
  }
}

/**
 * RS256 Bot Framework token verifier (PRD 9.3, AX5):
 * Checks signature against Bot Framework JWKS, `iss === https://api.botframework.com`,
 * `aud === appId`, `exp`/`nbf` lifetime, and optional `serviceurl` claim match.
 */
export class BotFrameworkVerifier {
  constructor({
    appId,
    jwksUrl = DEFAULT_BOT_FRAMEWORK_JWKS_URL,
    jwks = null,
    fetchImpl = globalThis.fetch,
    clockSkewSeconds = 60,
    cacheTtlMs = 3_600_000,
    now = Date.now,
  } = {}) {
    this.appId = String(appId || '').trim();
    this.jwksUrl = String(jwksUrl || DEFAULT_BOT_FRAMEWORK_JWKS_URL).trim();
    this.staticJwks = jwks;
    this.fetchImpl = fetchImpl;
    this.clockSkewSeconds = clockSkewSeconds;
    this.cacheTtlMs = cacheTtlMs;
    this.now = now;
    this._cachedKeys = null;
    this._cachedAt = 0;
  }

  async _getKeys(forceRefresh = false) {
    if (this.staticJwks) return Array.isArray(this.staticJwks.keys) ? this.staticJwks.keys : [];
    const nowMs = this.now();
    if (!forceRefresh && this._cachedKeys && nowMs - this._cachedAt < this.cacheTtlMs) {
      return this._cachedKeys;
    }
    const res = await this.fetchImpl(this.jwksUrl, { method: 'GET' });
    if (!res?.ok) throw new HttpError(503, `Bot Framework JWKS unavailable (HTTP ${res?.status})`);
    const body = await res.json();
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    this._cachedKeys = keys;
    this._cachedAt = nowMs;
    return keys;
  }

  async verify(token) {
    if (!this.appId) throw new HttpError(503, 'Teams admin bot app id is not configured');
    const { header, payload, signingInput, signature } = parseJwtParts(token);
    if (header.alg !== 'RS256') {
      throw new HttpError(401, 'unsupported Bot Framework JWT algorithm');
    }
    let keys = await this._getKeys(false);
    let jwk = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
    if (!jwk && !this.staticJwks) {
      keys = await this._getKeys(true);
      jwk = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
    }
    if (!jwk) throw new HttpError(401, 'unknown Bot Framework signing key');

    let verified = false;
    try {
      const keyObj = createPublicKey({ key: jwk, format: 'jwk' });
      verified = createVerify('RSA-SHA256').update(signingInput).verify(keyObj, signature);
    } catch {
      verified = false;
    }
    if (!verified) throw new HttpError(401, 'invalid Bot Framework JWT signature');

    if (String(payload.iss || '').trim() !== BOT_FRAMEWORK_ISSUER) {
      throw new HttpError(401, 'invalid Bot Framework JWT issuer');
    }
    const aud = payload.aud;
    const audMatch = Array.isArray(aud) ? aud.includes(this.appId) : aud === this.appId;
    if (!audMatch) {
      throw new HttpError(401, 'invalid Bot Framework JWT audience');
    }
    const nowSec = Math.floor(this.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp + this.clockSkewSeconds <= nowSec) {
      throw new HttpError(401, 'expired Bot Framework JWT');
    }
    if (typeof payload.nbf === 'number' && payload.nbf - this.clockSkewSeconds > nowSec) {
      throw new HttpError(401, 'Bot Framework JWT not yet valid');
    }
    return payload;
  }
}

function normalizeUrlBase(raw) {
  return String(raw || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * Teams admin intake handler (`POST /api/hub/teams/admin-intake`, PRD 9.3, AX5).
 */
export class TeamsAdminIntake {
  constructor({
    enabled = false,
    appId = '',
    tenantId = '',
    allow = [],
    rule = 'hub-admin-assistant',
    trustedServiceUrlHosts = [],
    verifier = null,
    store = null,
    chatIdentities = null,
    rateLimiter = null,
    rateLimit = null,
    plans = null,
    approvals = null,
    audit = null,
    hubSlug = 'hub',
    now = Date.now,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.appId = String(appId || '').trim();
    this.tenantId = String(tenantId || '')
      .trim()
      .toLowerCase();
    this.allow = Array.isArray(allow)
      ? allow.map((entry) => ({
          teamId: String(entry?.teamId || '')
            .trim()
            .toLowerCase(),
          channelId: String(entry?.channelId || '').trim(),
        }))
      : [];
    this.rule = String(rule || 'hub-admin-assistant').trim() || 'hub-admin-assistant';
    this.trustedServiceUrlHosts = Array.isArray(trustedServiceUrlHosts)
      ? trustedServiceUrlHosts
      : [];
    this.verifier = verifier;
    this.store = store;
    this.chatIdentities = chatIdentities;
    this.rateLimiter = rateLimiter;
    this.rateLimit = rateLimit;
    this.plans = plans;
    this.approvals = approvals;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.now = now;
  }

  async _audit(event, actor, subject, data) {
    if (!this.audit?.append) return;
    try {
      await this.audit.append({ slug: this.hubSlug, event, actor, subject, data });
    } catch (err) {
      log.warn('teams admin intake audit failed', { event, error: err.message });
    }
  }

  _channelAllowed(teamId, channelId) {
    const tid = String(teamId || '')
      .trim()
      .toLowerCase();
    const cid = String(channelId || '').trim();
    if (!tid || !cid) return false;
    return this.allow.some((entry) => entry.teamId === tid && entry.channelId === cid);
  }

  async handleActivity({ authorization = '', body }) {
    if (!this.enabled) {
      throw new HttpError(503, 'Teams admin intake is disabled');
    }
    if (!this.verifier || !this.appId || !this.tenantId) {
      throw new HttpError(503, 'Teams admin intake is not fully configured');
    }

    // 1. Bot Framework JWT verification (signature, issuer, audience, lifetime).
    const m = /^Bearer\s+(.+)$/i.exec(String(authorization || '').trim());
    if (!m) {
      await this._audit('teams.admin_intake.rejected', 'teams:unauthenticated', 'activity', {
        reason: 'missing_bearer',
      });
      throw new HttpError(401, 'Bot Framework bearer token required');
    }
    let claims;
    try {
      claims = await this.verifier.verify(m[1].trim());
    } catch (err) {
      await this._audit('teams.admin_intake.rejected', 'teams:unauthenticated', 'activity', {
        reason: err.message || 'jwt_invalid',
      });
      throw err;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'activity body must be a JSON object');
    }

    // 2. Trusted serviceUrl check (and JWT serviceurl claim match when present).
    const serviceUrl = String(body.serviceUrl || '').trim();
    if (!isTrustedServiceUrl(serviceUrl, this.trustedServiceUrlHosts)) {
      await this._audit('teams.admin_intake.rejected', 'teams:intake', String(body.id || ''), {
        reason: 'untrusted_service_url',
      });
      throw new HttpError(403, 'untrusted_service_url: Bot Framework serviceUrl is not trusted');
    }
    if (claims.serviceurl && normalizeUrlBase(claims.serviceurl) !== normalizeUrlBase(serviceUrl)) {
      await this._audit('teams.admin_intake.rejected', 'teams:intake', String(body.id || ''), {
        reason: 'service_url_claim_mismatch',
      });
      throw new HttpError(
        403,
        'service_url_claim_mismatch: activity serviceUrl does not match JWT',
      );
    }

    // Non-message lifecycle events (installationUpdate, conversationUpdate) are ignored safely.
    if (String(body.type || '').toLowerCase() !== 'message') {
      return { status: 200, body: { accepted: false, reason: 'ignored_activity_type' } };
    }

    const activityId = String(body.id || '').trim();
    if (!activityId) throw new HttpError(400, 'activity.id is required');

    // 3. Channel conversations ONLY: refuse groupChat and personal chats (PRD 9.3).
    const convType = String(body.conversation?.conversationType || '')
      .trim()
      .toLowerCase();
    if (convType !== 'channel') {
      await this._audit('teams.admin_intake.rejected', 'teams:intake', activityId, {
        reason: 'chat_type_not_allowed',
        conversationType: convType || 'unknown',
      });
      throw new HttpError(
        403,
        `chat_type_not_allowed: only Teams channel messages are accepted (got ${convType || 'unknown'})`,
      );
    }

    // 4. Tenant check: channelData.tenant.id MUST equal hub tenant.
    const activityTenantId = String(
      body.channelData?.tenant?.id || body.conversation?.tenantId || '',
    )
      .trim()
      .toLowerCase();
    if (!activityTenantId || activityTenantId !== this.tenantId) {
      await this._audit('teams.admin_intake.rejected', 'teams:intake', activityId, {
        reason: 'foreign_tenant',
      });
      throw new HttpError(403, 'foreign_tenant: activity tenant does not match hub tenant');
    }

    // 5. Team & Channel allowlist check (installation scope is NOT an authorization boundary).
    const teamId = String(body.channelData?.teamsTeamId || body.channelData?.team?.id || '').trim();
    const channelId = String(
      body.channelData?.teamsChannelId || body.channelData?.channel?.id || '',
    ).trim();
    if (!TEAMS_CHANNEL_RE.test(channelId) || !this._channelAllowed(teamId, channelId)) {
      await this._audit('teams.admin_intake.rejected', 'teams:intake', activityId, {
        reason: 'channel_not_allowed',
        teamId,
        channelId,
      });
      throw new HttpError(
        403,
        'channel_not_allowed: team/channel is not on teamsAdminIntake.allow',
      );
    }

    // 6. Application / bot sender refusal (PRD 9.3).
    if (isApplicationSender(body)) {
      await this._audit('mention.dropped_not_admin', 'teams:application', activityId, {
        provider: 'teams',
        reason: 'application_sender',
        teamId,
        channelId,
      });
      throw new HttpError(403, 'application_sender: bot or application senders are refused');
    }

    // 7. Actual `mention` entity targeting the admin bot required.
    if (!hasAdminBotMention(body, this.appId)) {
      return { status: 200, body: { accepted: false, reason: 'no_bot_mention' } };
    }

    // 8. Live enrolled hub-admin verification (PRD 9.4, AX0).
    const authorOid = String(body.from.aadObjectId).trim();
    if (!this.chatIdentities?.resolveHubAdminAuthor) {
      throw new HttpError(503, 'chat identity directory is not configured');
    }
    const authz = await this.chatIdentities.resolveHubAdminAuthor({
      provider: 'teams',
      providerUserId: authorOid,
      tenantId: activityTenantId,
    });
    if (!authz?.ok || !authz.keycloakSubject) {
      // Ids-only drop audit (never include message text or display name).
      await this._audit('mention.dropped_not_admin', `teams:${authorOid}`, activityId, {
        provider: 'teams',
        reason: authz?.reason || 'not_hub_admin',
        teamId,
        channelId,
        activityId,
      });
      throw new HttpError(
        403,
        `not_hub_admin: ${authz?.reason || 'author is not an enrolled hub admin'}`,
      );
    }

    const conversationId = String(body.conversation?.id || channelId).trim();
    const replyToId = String(body.replyToId || '').trim() || null;
    const rootId = conversationId.includes(';messageid=')
      ? conversationId
      : replyToId
        ? `${channelId};messageid=${replyToId}`
        : `${channelId};messageid=${activityId}`;

    // 9. Optional durable rate limit check (AX3 assistant_rate).
    if (this.rateLimiter && this.rateLimit) {
      const rl = await this.rateLimiter.check({
        rule: this.rule,
        threadId: rootId,
        authorId: authz.keycloakSubject,
        limits: this.rateLimit,
        now: this.now(),
      });
      if (!rl.allowed) {
        await this._audit('mention.rate_limited', `teams:${authorOid}`, activityId, {
          provider: 'teams',
          rule: this.rule,
          scope: rl.scope,
          teamId,
          channelId,
        });
        throw new HttpError(429, `rate_limited: ${rl.scope}`);
      }
    }

    // 10. Optional plan approval command routing (if plans service is wired).
    if (this.plans?.handleApproval && typeof body.text === 'string' && body.text.trim()) {
      const approval = await this.plans.handleApproval({
        provider: 'teams',
        messageId: activityId,
        threadRef: `thread:teams:${rootId}`,
        authorProviderUserId: authorOid,
        tenantId: activityTenantId,
        text: body.text,
        postedAt: body.timestamp || new Date(this.now()).toISOString(),
      });
      if (approval?.handled) {
        const plan = approval.plan;
        const retryApproved =
          approval.ok !== true &&
          String(approval.reason || '') === 'invalid_state:approved' &&
          plan?.id;
        if (approval.ok || retryApproved) {
          if (typeof this.approvals?.requirePlanResume !== 'function') {
            throw new HttpError(503, 'approval coordinator is not configured');
          }
          await this.approvals.requirePlanResume(plan, {
            surface: 'teams',
            approverSubject: authorOid,
          });
        }
        return {
          status: 200,
          body: {
            accepted: true,
            handledBy: 'plans',
            ok: approval.ok || Boolean(retryApproved),
            reason: retryApproved ? null : approval.reason || null,
          },
        };
      }
    }

    // 11. Deduplicate and enqueue ids-only work row (`text: ''`, provider-qualified IDs).
    if (!this.store?.enqueue) {
      throw new HttpError(503, 'assistant work queue is not configured');
    }
    const postId = teamsActivityDedupeKey({
      tenantId: activityTenantId,
      teamId,
      channelId,
      conversationId,
      messageId: activityId,
    });
    const authorSubjectHash = createHash('sha256')
      .update(String(authz.keycloakSubject))
      .digest('hex')
      .slice(0, 16);
    const enqueued = await this.store.enqueue({
      id: randomUUID(),
      postId,
      provider: 'teams',
      tenantId: activityTenantId,
      teamId,
      channelId,
      channelName: '',
      conversationId,
      messageId: activityId,
      replyToId,
      rootId,
      rootResolved: true,
      rule: this.rule,
      mention: this.rule,
      userId: authorOid,
      userName: '',
      text: '',
      textTruncated: false,
      createdAt: body.timestamp || new Date(this.now()).toISOString(),
      mode: 'responders',
      kind: 'mention',
      caps: {
        provider: 'teams',
        tenantId: activityTenantId,
        teamId,
        channelId,
        conversationId,
        messageId: activityId,
        replyToId,
        authorSubjectHash,
        serviceUrl,
      },
    });
    if (enqueued.status === 'full') {
      throw new HttpError(503, 'assistant work queue is full');
    }
    const duplicate = !enqueued.inserted;
    await this._audit(
      duplicate ? 'teams.admin_intake.duplicate' : 'teams.admin_intake.accepted',
      `human:${authz.keycloakSubject}`,
      postId,
      {
        provider: 'teams',
        rowId: enqueued.id,
        postId,
        teamId,
        channelId,
        activityId,
        duplicate,
      },
    );
    return {
      status: 200,
      body: {
        accepted: true,
        duplicate,
        rowId: enqueued.id,
        postId,
        provider: 'teams',
      },
    };
  }
}
