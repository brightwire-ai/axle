// Tenant-user approval of `site-publish` (option B, Casey 2026-09-26): the spoke's end user says "publish" to the
// spoke agent in Microsoft Teams and the Control API verifies that message itself, from Microsoft Graph, instead of
// trusting the agent's claim. No Brightwire human in the loop; a request that cannot be verified falls back to
// needs-human (the hub-token human approval of requests.js still works).
//
// What is checked (all must hold):
//   - the tenant has an entry in SITE_PUBLISH and is not frozen; its daily limit of applied publishes is not reached;
//   - payload.sha is on the content repository's main branch (compare main...sha is identical or behind);
//   - one of the tenant's publishers wrote an explicit approval in their 1:1 chat with the tenant's Teams bot, after
//     the commit (the preview cannot predate it), inside the approval window and before the request (plus skew),
//     and did not withdraw it in a later message. With payload.approvalRef the approval must be that message id.
//
// Graph access uses the tenant's own bot application (tenant--<slug>--TENANT_MSTEAMS_*): the Teams app package grants
// it the resource-specific permission ChatMessage.Read.Chat in the chats where the app is installed, so the check
// needs no tenant-wide Graph consent and reads nothing outside the bot's own chats. The 1:1 chat id is derived:
// 19:<user objectId>_<bot app id>@unq.gbl.spaces.
//
// Evidence type `pulse` (plan docs/plan/pulse-website-review-plan.md 2.3, WR05): the publisher approves on the Pulse
// Website page after a step-up sign-in. Pulse passes the fresh ID token; PulseTokenVerifier checks it against the
// realm keys (oidc.js JwksCache). The decision is the token's Keycloak groups (docs/runbooks/site-publish-roles.md):
// spoke-admins in this tenant realm, or hub-admins (hub realm, or that group on this tenant's token). The publisher email list remains only as a
// transitional fallback for tokens that carry neither spoke group. Bound to a one-use confirmation nonce
// (confirmations.js) and to the dev build the user reviewed. dailyLimit and frozen are shared with the Teams path.
// Teams itself still matches the email list (no Keycloak token on that channel) and is marked legacy.

import { createHash } from 'node:crypto';
import { HttpError } from './http.js';
import { CLOCK_SKEW_SECONDS, JwksCache, looksLikeJwt, verifyJwsSignature } from './oidc.js';
import { authorizeIdTokenCancel } from './publishcancel.js';
import {
  HUB_ADMIN_GROUP,
  isServiceAccountClaims,
  SPOKE_ADMIN_GROUP,
  SPOKE_USER_GROUP,
  spokeClaimMismatch,
  tokenGroupNames,
} from './site-roles.js';

export {
  HUB_ADMIN_GROUP,
  isServiceAccountClaims,
  SPOKE_ADMIN_GROUP,
  SPOKE_USER_GROUP,
  tokenGroupNames,
};

export const SITE_PUBLISH_DEFAULTS = Object.freeze({
  dailyLimit: 10,
  windowHours: 48,
  skewMinutes: 10,
});
/**
 * Gate for tenant-filed site-publish.
 * `tenant-user` requires a human approval. The approver is a Keycloak role on the caller's token: hub-admin
 * (any spoke) or spoke-admin of this spoke. The per-tenant publisher email list is a transitional fallback
 * for accounts not yet in those groups (marked `legacy-publisher-list` / `legacy-teams-publisher-list`).
 * `open` (ADR-006 (4) interim, Casey 2026-09-29) applies on the persona's own attestation after the mechanical
 * checks (sha on main, freeze, daily limit). Fleet PR your-org-fleet#770 sets tenant-d to
 * `tenant-user`; that remains the approval-required switch. No new gate value.
 */
export const SITE_PUBLISH_GATES = Object.freeze(['tenant-user', 'open']);

/** SITE_PUBLISH_GATE: the fleet-wide default gate for tenant-filed site-publish (per-tenant `gate` overrides it). */
export function parseSitePublishGate(raw) {
  const v = String(raw || '').trim() || 'tenant-user';
  if (!SITE_PUBLISH_GATES.includes(v))
    throw new Error(`SITE_PUBLISH_GATE must be one of ${SITE_PUBLISH_GATES.join(', ')}, got ${v}`);
  return v;
}

/**
 * Production publish and rollback are both `kind: site-publish`. A runtime specialist
 * must not file either. `persona` is `x-axle-persona` (auth already lower-cases it).
 * `row` is that id's spoke_specialists row, or null. Pack seats such as main and
 * engineering have no row and are not refused. A retired row is not a seat.
 * Returns the refusal text, or null when this caller may file the request.
 */
export function specialistSitePublishRefusal(persona, row) {
  const id = String(persona || '')
    .trim()
    .toLowerCase();
  if (!id || !row || row.status === 'retired') return null;
  return `runtime specialist ${id} cannot file site-publish; production publish and rollback stay with main or engineering`;
}
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const SUB_RE = /^[A-Za-z0-9._:@-]{1,255}$/;
const CLIENT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const PULSE_DEFAULTS = Object.freeze({ maxAuthAgeMinutes: 10 });
/** Resource-server audiences a Pulse-issued Keycloak access token carries besides the Pulse client (session path only). */
const ACCESS_TOKEN_AUDIENCES = new Set(['account', 'control-api']);
export const PULSE_ACTION = 'site-publish.pulse';
/** Withdraw a waiting site-publish from Pulse: step-up confirmed, bound to the request only, never to a dev build. */
export const PULSE_WITHDRAW_ACTION = 'site-publish.pulse.withdraw';
/** Cancel a pending site-publish from Pulse. Distinct confirmation action from approve, reject and withdraw. */
export const PULSE_CANCEL_ACTION = 'site-publish.pulse.cancel';

// An approval says to publish / go live; a negation anywhere in the same message cancels it ("don't publish yet").
export const APPROVAL_RE =
  /\b(publish(ed)?|go(ing)? live|ship it|push it live|deploy it|release it|make it live|approved?|lgtm)\b/i;
// Deployment commands are whole-message matches: mentions, questions and conditional
// discussion must not become approval merely because they mention production.
const DEPLOYMENT_APPROVAL_RE =
  /^(?:please )?(?:proceed with deploying|deploy) (?:the )?(?:(?:new|updated|approved) )?(?:website|site) to production[.!]?$/i;
export const NEGATION_RE =
  /\b(don'?t|do not|not yet|no\b|hold( off)?|wait|cancel|stop|revert|never mind|nevermind)\b/i;

/**
 * SITE_PUBLISH (JSON): {"<slug>": {"publishers": [{"identity": "user@customer.example", "msteamsAadObjectId": "<guid>",
 * "keycloakSub": "<sub>"}], "dailyLimit": 10, "windowHours": 48, "frozen": false,
 * "pulse": {"issuer": "https://auth.<domain>/realms/client-<slug>", "clientId": "pulse", "maxAuthAgeMinutes": 10}}}.
 * "gate": "tenant-user" | "open" overrides SITE_PUBLISH_GATE for that tenant (ADR-006 (4) interim).
 * Unknown keys are refused so a typo cannot open a gate. A tenant may have `pulse` and no Teams publisher.
 */
export function parseSitePublish(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  let j;
  try {
    j = JSON.parse(text);
  } catch (err) {
    throw new Error(`SITE_PUBLISH is not JSON: ${err.message}`);
  }
  if (!j || typeof j !== 'object' || Array.isArray(j))
    throw new Error('SITE_PUBLISH must be an object keyed by tenant slug');
  const out = {};
  for (const [slug, v] of Object.entries(j)) {
    if (!SLUG_RE.test(slug)) throw new Error(`SITE_PUBLISH: bad slug ${slug}`);
    if (!v || typeof v !== 'object') throw new Error(`SITE_PUBLISH.${slug} must be an object`);
    for (const k of Object.keys(v))
      if (!['publishers', 'dailyLimit', 'windowHours', 'frozen', 'pulse', 'gate'].includes(k))
        throw new Error(`SITE_PUBLISH.${slug}: unknown key ${k}`);
    const publishers = (Array.isArray(v.publishers) ? v.publishers : []).map((p, i) => {
      if (!p || !EMAIL_RE.test(String(p.identity || '')))
        throw new Error(`SITE_PUBLISH.${slug}.publishers[${i}].identity must be an email`);
      if (p.msteamsAadObjectId !== undefined && !GUID_RE.test(String(p.msteamsAadObjectId)))
        throw new Error(`SITE_PUBLISH.${slug}.publishers[${i}].msteamsAadObjectId must be a GUID`);
      if (
        p.keycloakSub !== undefined &&
        !(typeof p.keycloakSub === 'string' && SUB_RE.test(p.keycloakSub))
      )
        throw new Error(
          `SITE_PUBLISH.${slug}.publishers[${i}].keycloakSub must be a Keycloak subject id`,
        );
      return {
        identity: String(p.identity),
        msteamsAadObjectId: p.msteamsAadObjectId
          ? String(p.msteamsAadObjectId).toLowerCase()
          : null,
        keycloakSub: p.keycloakSub || null,
      };
    });
    const int = (x, d, lo, hi) =>
      x === undefined
        ? d
        : Number.isInteger(x) && x >= lo && x <= hi
          ? x
          : (() => {
              throw new Error(`SITE_PUBLISH.${slug}: bad number ${x}`);
            })();
    out[slug] = {
      publishers,
      dailyLimit: int(v.dailyLimit, SITE_PUBLISH_DEFAULTS.dailyLimit, 1, 100),
      windowHours: int(v.windowHours, SITE_PUBLISH_DEFAULTS.windowHours, 1, 336),
      frozen: v.frozen === true,
      pulse: v.pulse === undefined ? null : parsePulse(slug, v.pulse, int),
      gate: v.gate === undefined ? undefined : parseSitePublishGate(v.gate),
    };
  }
  return out;
}

function parsePulse(slug, p, int) {
  const at = `SITE_PUBLISH.${slug}.pulse`;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${at} must be an object`);
  for (const k of Object.keys(p))
    if (!['issuer', 'clientId', 'maxAuthAgeMinutes'].includes(k))
      throw new Error(`${at}: unknown key ${k}`);
  let url = null;
  try {
    url = new URL(String(p.issuer || ''));
  } catch {
    url = null;
  }
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!url || url.protocol !== 'https:' || url.search || url.hash || String(p.issuer).endsWith('/'))
    throw new Error(`${at}.issuer must be an https realm URL`);
  if (typeof p.clientId !== 'string' || !CLIENT_RE.test(p.clientId))
    throw new Error(`${at}.clientId is required (the Pulse OIDC client)`);
  const issuer = String(p.issuer);
  return {
    issuer,
    clientId: p.clientId,
    maxAuthAgeMinutes: int(p.maxAuthAgeMinutes, PULSE_DEFAULTS.maxAuthAgeMinutes, 1, 60),
    jwksUrl: `${issuer}/protocol/openid-connect/certs`,
  };
}

/** Where the publisher can approve (needs-human note, WR18): Pulse when configured, Teams when a publisher has it. */
export function approvalHint(cfg) {
  const ways = [];
  if (cfg?.pulse) ways.push('approve in Pulse (Website page)');
  if ((cfg?.publishers || []).some((p) => p.msteamsAadObjectId))
    ways.push('say "publish" to the agent in Teams');
  if (!ways.length) return 'a Brightwire operator approves it from the hub queue';
  return `the publisher can ${ways.join(' or ')}`;
}

/** Hash a Pulse confirmation is bound to: the request, the commit and the dev build the user reviewed. */
export function pulsePayloadHash({ requestId, sha, sourceHash, builtAt, hostnames }) {
  const canonical = JSON.stringify({
    requestId: String(requestId),
    sha: String(sha),
    sourceHash: String(sourceHash ?? ''),
    builtAt: String(builtAt ?? ''),
    hostnames: [...(hostnames || [])].map(String),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Transitional publisher-list match. A pinned keycloakSub decides alone. Used only when the token carries
 * neither spoke-admins nor spoke-users. Marked legacy; Keycloak groups replace it.
 */
export function matchLegacyPublisher(publishers, { email, sub }) {
  return (
    (publishers || []).find((p) =>
      p.keycloakSub ? p.keycloakSub === sub : p.identity.toLowerCase() === email,
    ) || null
  );
}

/**
 * Whether a verified token may approve a production publish or a rollback (a later site-publish of an older sha)
 * for `slug`. Signature, expiry and audience are the caller's job. Returns
 * `{ok:true, role, authority, identity}` or `{ok:false, status, reason}`.
 *
 * hub-admin: hub-realm issuer with group hub-admins (any spoke), or group hub-admins on this tenant's token
 * (this spoke; the issuer already pins it).
 * spoke-admin (this tenant's issuer, group spoke-admins): this spoke only. A `spoke` claim, when present, must
 * equal `slug`. spoke-user never approves, including when the email is still on the legacy list.
 * Another spoke's issuer is not decided here (the verifier rejects it as an unaccepted issuer).
 * A service account never approves. With neither spoke group, the legacy publisher list still matches.
 */
export function decideSiteReleaseAuthority({
  slug,
  email,
  sub,
  groups,
  spoke,
  issuer,
  tenantIssuer,
  hubIssuer,
  legacyPublishers,
  serviceAccount,
}) {
  if (serviceAccount)
    return {
      ok: false,
      status: 403,
      reason: 'a service identity cannot approve a production publish or rollback',
    };
  const names = new Set(tokenGroupNames(groups));
  const fromHub = Boolean(hubIssuer) && issuer === hubIssuer;
  if (fromHub) {
    if (names.has(HUB_ADMIN_GROUP)) {
      return { ok: true, role: 'hub-admin', authority: 'keycloak', identity: email };
    }
    return {
      ok: false,
      status: 403,
      reason: 'a hub-realm token can approve a production publish or rollback only as hub-admin',
    };
  }
  if (issuer !== tenantIssuer) return { ok: false, status: 401, reason: 'issuer not accepted' };
  const spokeMismatch = spokeClaimMismatch(spoke, slug);
  if (spokeMismatch) return { ok: false, status: 403, reason: spokeMismatch };
  // Same as cancel: hub-admins on this tenant's token is a hub admin of this spoke.
  if (names.has(HUB_ADMIN_GROUP))
    return { ok: true, role: 'hub-admin', authority: 'keycloak', identity: email };
  if (names.has(SPOKE_ADMIN_GROUP))
    return { ok: true, role: 'spoke-admin', authority: 'keycloak', identity: email };
  if (names.has(SPOKE_USER_GROUP))
    return {
      ok: false,
      status: 403,
      reason: `spoke-user cannot approve a production publish or rollback for ${slug}`,
    };
  const legacy = matchLegacyPublisher(legacyPublishers, { email, sub });
  if (legacy)
    return { ok: true, role: null, authority: 'legacy-publisher-list', identity: legacy.identity };
  return { ok: false, status: 403, reason: `${email} is not a spoke-admin for tenant ${slug}` };
}

/**
 * Verifies an ID token from Pulse's step-up sign-in (plan 2.3): signature against the issuing realm's JWKS,
 * `iss` the tenant realm (SITE_PUBLISH.<slug>.pulse) or the hub realm, `aud` the Pulse client, `exp`, `typ` ID
 * when present, `auth_time` within maxAuthAgeMinutes, a verified email, then decideSiteReleaseAuthority.
 * The `nonce` is returned for the caller to match against the confirmation. Throws 401 (not a valid ID token
 * for this tenant), 403 (valid, but not an approver) or 503 (keys unavailable).
 * `verify(slug, token)` is unchanged. The result adds `role` (`spoke-admin` | `hub-admin` | null) and
 * `authority` (`keycloak` | `legacy-publisher-list`).
 */
export class PulseTokenVerifier {
  constructor({
    config = {},
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    cacheTtlMs,
    minRefreshMs,
    hub = null,
  }) {
    this.config = config;
    this.hub =
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      hub && hub.issuer
        ? {
            issuer: String(hub.issuer),
            jwksUrl:
              hub.jwksUrl ||
              `${String(hub.issuer).replace(/\/$/, '')}/protocol/openid-connect/certs`,
          }
        : null;
    this.now = now;
    this.caches = new Map();
    this.jwksOpts = { fetch: fetchImpl, now, ttlMs: cacheTtlMs, minRefreshMs };
  }

  jwks(pulse) {
    let c = this.caches.get(pulse.jwksUrl);
    if (!c) {
      const opts = Object.fromEntries(
        Object.entries(this.jwksOpts).filter(([, v]) => v !== undefined),
      );
      c = new JwksCache({ url: pulse.jwksUrl, ...opts });
      this.caches.set(pulse.jwksUrl, c);
    }
    return c;
  }

  /**
   * Signature, issuer, audience, freshness — the checks an ID token and a session access token share.
   * `allowHub` accepts the hub realm as well as this tenant's Pulse issuer. Approve and cancel pass it;
   * a hub token that is not hub-admin is refused by the role check.
   */
  async signed(slug, token, { allowHub = false, label = 'ID token', accessToken = false } = {}) {
    const bad = (reason) => new HttpError(401, `invalid ${label}: ${reason}`);
    const cfg = this.config[slug];
    if (!cfg?.pulse)
      throw new HttpError(
        403,
        `tenant ${slug} has no Pulse approval configured (SITE_PUBLISH.${slug}.pulse)`,
      );
    const pulse = cfg.pulse;
    if (!looksLikeJwt(token)) throw bad('malformed');
    const [h, p, s] = token.split('.');
    let header;
    let claims;
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    } catch {
      throw bad('malformed');
    }
    if (
      !header ||
      typeof header !== 'object' ||
      !claims ||
      typeof claims !== 'object' ||
      Array.isArray(claims)
    )
      throw bad('malformed');
    if (header.crit !== undefined) throw bad('critical header not supported');
    const fromHub = Boolean(allowHub && this.hub?.issuer && claims.iss === this.hub.issuer);
    if (!fromHub && claims.iss !== pulse.issuer) throw bad('issuer not accepted');
    if (typeof header.kid !== 'string' || !header.kid) throw bad('kid missing');
    const key = await this.jwks(fromHub ? this.hub : pulse).get(header.kid);
    if (!key) throw bad('unknown signing key');
    if (!verifyJwsSignature(header.alg, key, `${h}.${p}`, s)) throw bad('bad signature');
    const t = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp <= t - CLOCK_SKEW_SECONDS)
      throw bad('expired');
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== 'number' || claims.nbf > t + CLOCK_SKEW_SECONDS)
    )
      throw bad('not yet valid');
    if (
      claims.iat !== undefined &&
      (typeof claims.iat !== 'number' || claims.iat > t + CLOCK_SKEW_SECONDS)
    )
      throw bad('issued in the future');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const pulseClient = (v) => v === pulse.clientId || (fromHub && v === 'pulse');
    if (accessToken) {
      // A Keycloak access token names its resource servers in `aud` (`account`, plus `control-api` through the
      // audience mapper), not the client that asked for it; the requesting client is `azp`. So the session
      // path binds on azp = the Pulse client (required; a token without azp names no requester) and accepts
      // aud = the Pulse client, `account` or `control-api`. A token any other client obtained, such as the
      // account console's (azp `account`), is refused.
      const audOk = aud.some((a) => pulseClient(a) || ACCESS_TOKEN_AUDIENCES.has(a));
      if (!pulseClient(claims.azp) || !audOk) throw bad('audience not accepted');
    } else {
      const audOk = aud.some(pulseClient);
      const azpOk = claims.azp === undefined || pulseClient(claims.azp);
      if (!audOk || !azpOk) throw bad('audience not accepted');
    }
    return { claims, pulse, cfg, fromHub, bad };
  }

  /**
   * The full ID-token checks: `signed` plus `typ` ID, `sub`, the confirmation `nonce`, a fresh `auth_time`
   * (SITE_PUBLISH maxAuthAgeMinutes) and a verified email. `signed` carries the `bad` closure so the
   * remaining checks keep the same error prefix.
   */
  async present(slug, token, { allowHub = false } = {}) {
    const { claims, pulse, cfg, fromHub, bad } = await this.signed(slug, token, {
      allowHub,
      label: 'ID token',
    });
    if (claims.typ !== undefined && claims.typ !== 'ID') throw bad('not an ID token');
    if (typeof claims.sub !== 'string' || !claims.sub) throw bad('sub missing');
    if (typeof claims.nonce !== 'string' || !claims.nonce) throw bad('nonce missing');
    if (typeof claims.auth_time !== 'number') throw bad('auth_time missing; sign in again');
    if (
      Math.floor(this.now() / 1000) - claims.auth_time >
      pulse.maxAuthAgeMinutes * 60 + CLOCK_SKEW_SECONDS
    )
      throw bad(`auth_time older than ${pulse.maxAuthAgeMinutes} minutes; sign in again`);
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) throw new HttpError(403, 'the ID token carries no email');
    if (claims.email_verified === false)
      throw new HttpError(403, 'the publisher email is not verified');
    return { claims, email, pulse, cfg, fromHub };
  }

  async verify(slug, token) {
    const { claims, email, cfg } = await this.present(slug, token, { allowHub: true });
    const decision = decideSiteReleaseAuthority({
      slug,
      email,
      sub: claims.sub,
      groups: claims.groups,
      spoke: claims.spoke,
      issuer: claims.iss,
      tenantIssuer: cfg.pulse.issuer,
      hubIssuer: this.hub?.issuer || '',
      legacyPublishers: cfg.publishers,
      serviceAccount: isServiceAccountClaims(claims),
    });
    if (!decision.ok) throw new HttpError(decision.status, decision.reason);
    return {
      identity: decision.identity,
      sub: claims.sub,
      email,
      nonce: claims.nonce,
      authTime: new Date(claims.auth_time * 1000).toISOString(),
      role: decision.role,
      authority: decision.authority,
    };
  }

  /**
   * Session path (no second Keycloak login): the publisher decides in Pulse with the Keycloak access token of
   * their existing sign-in, which Pulse keeps server-side and refreshes (lib/human/token.ts), instead of a fresh
   * nonce-carrying ID token. Same signature, issuer, audience and expiry checks as an ID token; no `nonce` (the
   * one-use confirmation nonce travels in the decision body, from Pulse's sealed cookie, never the browser) and no
   * `auth_time` window (the token's own unexpired lifetime is the freshness; a signed-out session cannot refresh
   * one). `email` is optional on an access token; the Keycloak groups decide, and a pinned keycloakSub still
   * matches the legacy publisher list. `typ`, when present, must be `Bearer`.
   */
  async verifySession(slug, accessToken, { forCancel = false, requestedBy } = {}) {
    // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
    const { claims, cfg, fromHub, bad } = await this.signed(slug, accessToken, {
      allowHub: true,
      label: 'access token',
      accessToken: true,
    });
    if (claims.typ !== undefined && claims.typ !== 'Bearer') throw bad('not an access token');
    if (typeof claims.sub !== 'string' || !claims.sub) throw bad('sub missing');
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    if (email && claims.email_verified === false)
      throw new HttpError(403, 'the publisher email is not verified');
    const shared = {
      slug,
      email,
      sub: claims.sub,
      groups: claims.groups,
      spoke: claims.spoke,
      issuer: claims.iss,
      tenantIssuer: cfg.pulse.issuer,
      hubIssuer: this.hub?.issuer || '',
      legacyPublishers: cfg.publishers,
      serviceAccount: isServiceAccountClaims(claims),
    };
    const decision = forCancel
      ? authorizeIdTokenCancel({ ...shared, publishers: cfg.publishers, requestedBy })
      : decideSiteReleaseAuthority(shared);
    if (!decision.ok) throw new HttpError(decision.status, decision.reason);
    const identity = decision.identity || email || claims.sub;
    return {
      identity,
      sub: claims.sub,
      email,
      ...(forCancel ? {} : { role: decision.role, authority: decision.authority }),
      via: forCancel ? decision.via : 'session',
      authTime: null,
    };
  }

  /**
   * Cancel step-up. Same token checks as verify, plus a hub-realm token when this verifier was given a hub
   * issuer. Authority is spoke-admin of this tenant, hub-admin, the listed publisher, or the requester email.
   * The tenant is `slug` from the request row.
   */
  async verifyForCancel(slug, token, { requestedBy } = {}) {
    const { claims, email, cfg } = await this.present(slug, token, { allowHub: true });
    const decision = authorizeIdTokenCancel({
      slug,
      email,
      sub: claims.sub,
      groups: claims.groups,
      spoke: claims.spoke,
      issuer: claims.iss,
      tenantIssuer: cfg.pulse.issuer,
      hubIssuer: this.hub?.issuer || '',
      publishers: cfg.publishers,
      requestedBy,
      serviceAccount: isServiceAccountClaims(claims),
    });
    if (!decision.ok) throw new HttpError(decision.status, decision.reason);
    return {
      identity: decision.identity,
      sub: claims.sub,
      email,
      nonce: claims.nonce,
      authTime: new Date(claims.auth_time * 1000).toISOString(),
      via: decision.via,
    };
  }
}

/** Plain text of a Teams message body (HTML): tags and common entities stripped, whitespace collapsed. */
export function messageText(body) {
  return String(body?.content ?? body ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isApprovalText(text) {
  const t = messageText(text);
  return (APPROVAL_RE.test(t) || DEPLOYMENT_APPROVAL_RE.test(t)) && !NEGATION_RE.test(t);
}

export function isWithdrawalText(text) {
  const t = messageText(text);
  return NEGATION_RE.test(t) && /\b(publish|live|site|website|release|it)\b/i.test(t);
}

/** Microsoft Graph with the tenant's Teams bot application (client credentials, RSC-scoped). */
export class TeamsGraph {
  constructor({ gcp, fetchImpl = fetch, now = Date.now }) {
    this.gcp = gcp;
    this.fetch = fetchImpl;
    this.now = now;
    this.tokens = new Map();
  }

  async credentials(slug) {
    if (!this.gcp?.accessSecretValue)
      throw new HttpError(503, 'Secret Manager access is not configured');
    const read = (k) => this.gcp.accessSecretValue(`tenant--${slug}--TENANT_MSTEAMS_${k}`);
    const [appId, password, tenantId] = await Promise.all([
      read('APP_ID'),
      read('APP_PASSWORD'),
      read('TENANT_ID'),
    ]);
    if (!appId || !password || !tenantId)
      throw new HttpError(503, `tenant ${slug} has no Teams bot credentials`);
    return { appId: appId.trim(), password, tenantId: tenantId.trim() };
  }

  async token(slug) {
    const hit = this.tokens.get(slug);
    if (hit && hit.exp - 60_000 > this.now()) return hit;
    const c = await this.credentials(slug);
    const form = new URLSearchParams({
      client_id: c.appId,
      client_secret: c.password,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    const res = await this.fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(c.tenantId)}/oauth2/v2.0/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      },
    );
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token)
      throw new HttpError(502, `Teams bot token for ${slug}: ${j.error || res.status}`);
    const t = {
      token: j.access_token,
      exp: this.now() + Number(j.expires_in || 3600) * 1000,
      appId: c.appId,
      tenantId: c.tenantId,
    };
    this.tokens.set(slug, t);
    return t;
  }

  /** The newest messages of the 1:1 chat between `aadObjectId` and the tenant's bot. */
  async directChatMessages(slug, aadObjectId, top = 30) {
    const t = await this.token(slug);
    const chatId = `19:${aadObjectId}_${t.appId}@unq.gbl.spaces`;
    const res = await this.fetch(
      `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}/messages?$top=${top}`,
      { headers: { authorization: `Bearer ${t.token}` } },
    );
    const j = await res.json().catch(() => ({}));
    if (res.status === 404) return { chatId, tenantId: t.tenantId, messages: [] };
    if (!res.ok)
      throw new HttpError(502, `Graph chat messages for ${slug}: ${j.error?.code || res.status}`);
    return { chatId, tenantId: t.tenantId, messages: Array.isArray(j.value) ? j.value : [] };
  }
}

export class SitePublishVerifier {
  constructor({
    config = {},
    github,
    graph,
    siteRepos = {},
    countApplied,
    pulseTokens = null,
    now = Date.now,
    gateDefault = 'tenant-user',
    hub = null,
  }) {
    this.config = config;
    this.gateDefault = parseSitePublishGate(gateDefault);
    this.github = github;
    this.graph = graph;
    this.siteRepos = siteRepos;
    this.countApplied = countApplied;
    this.now = now;
    this.hub = hub;
    // Pulse evidence (PulseTokenVerifier); built from the same config unless a test injects one.
    this.pulseTokens = pulseTokens || new PulseTokenVerifier({ config, now, hub });
  }

  get enabled() {
    return Object.keys(this.config).length > 0;
  }

  /** The gate that applies to a tenant: its own `gate` when set, else the fleet default. */
  gateFor(slug) {
    return this.config[slug]?.gate || this.gateDefault;
  }

  /**
   * Shared state checks for the Pulse channel: tenant listed with a pulse block, not frozen, daily limit, payload.sha
   * on main. Returns {ok: true, cfg, repo, sha (full), mainAdvanced} or {ok: false, reason}.
   */
  async pulseChecks(r) {
    const fail = (reason) => ({ ok: false, reason });
    const cfg = this.config[r.slug];
    if (!cfg) return fail(`tenant ${r.slug} has no site publishers configured (SITE_PUBLISH)`);
    if (!cfg.pulse)
      return fail(
        `tenant ${r.slug} has no Pulse approval configured (SITE_PUBLISH.${r.slug}.pulse)`,
      );
    if (cfg.frozen) return fail(`site publishing is frozen for tenant ${r.slug}`);
    const repo = this.siteRepos[r.slug];
    if (!repo) return fail(`tenant ${r.slug} has no content repository (RUNNER_TENANT_REPOS)`);
    try {
      const applied = await this.countApplied(r.slug, this.now() - 24 * 3600_000);
      if (applied >= cfg.dailyLimit)
        return fail(`daily publish limit reached (${applied}/${cfg.dailyLimit} in 24 h)`);
      const sha = String(r.payload?.sha || '');
      const status = await this.github.compareStatus(repo, 'main', sha);
      if (status !== 'identical' && status !== 'behind')
        return fail(
          `commit ${sha.slice(0, 8)} is not on main of ${repo} (compare: ${status || 'not found'})`,
        );
      const commit = await this.github.api(
        'GET',
        `/repos/${repo}/commits/${encodeURIComponent(sha)}`,
      );
      return {
        ok: true,
        cfg,
        repo,
        sha: String(commit?.sha || sha),
        mainAdvanced: status === 'behind',
      };
    } catch (err) {
      return fail(`verification error: ${err.message}`.slice(0, 900));
    }
  }

  /**
   * Mechanical checks that hold whatever the gate: not frozen, under the daily limit, and payload.sha on main of the
   * tenant's content repository. Returns {ok: true, sha, committedAt, cfg} or {ok: false, reason}. Never throws.
   */
  async preflight(r) {
    const fail = (reason) => ({ ok: false, reason });
    const cfg = this.config[r.slug] || {
      publishers: [],
      dailyLimit: SITE_PUBLISH_DEFAULTS.dailyLimit,
      windowHours: SITE_PUBLISH_DEFAULTS.windowHours,
      frozen: false,
    };
    if (cfg.frozen) return fail(`site publishing is frozen for tenant ${r.slug}`);
    const repo = this.siteRepos[r.slug];
    if (!repo) return fail(`tenant ${r.slug} has no content repository (RUNNER_TENANT_REPOS)`);
    try {
      const since = this.now() - 24 * 3600_000;
      const applied = await this.countApplied(r.slug, since);
      if (applied >= cfg.dailyLimit)
        return fail(`daily publish limit reached (${applied}/${cfg.dailyLimit} in 24 h)`);
      const sha = String(r.payload?.sha || '');
      const status = await this.github.compareStatus(repo, 'main', sha);
      if (status !== 'identical' && status !== 'behind')
        return fail(
          `commit ${sha.slice(0, 8)} is not on main of ${repo} (compare: ${status || 'not found'})`,
        );
      const commit = await this.github.api(
        'GET',
        `/repos/${repo}/commits/${encodeURIComponent(sha)}`,
      );
      const fullSha = String(commit?.sha || sha);
      const committedAt = Date.parse(
        commit?.commit?.committer?.date || commit?.commit?.author?.date || '',
      );
      if (!Number.isFinite(committedAt))
        return fail(`commit ${sha.slice(0, 8)} has no commit date`);
      return { ok: true, sha: fullSha, committedAt, cfg };
    } catch (err) {
      return fail(`verification error: ${err.message}`.slice(0, 900));
    }
  }

  /**
   * Verify a tenant-filed site-publish request. Returns {ok: true, approver, sha} or {ok: false, reason}.
   * Never throws for a verification failure; infrastructure errors come back as reasons too.
   */
  async verify(r) {
    const fail = (reason) => ({ ok: false, reason });
    const cfg = this.config[r.slug];
    if (!cfg) return fail(`tenant ${r.slug} has no site publishers configured (SITE_PUBLISH)`);
    if (cfg.frozen) return fail(`site publishing is frozen for tenant ${r.slug}`);
    const teams = cfg.publishers.filter((p) => p.msteamsAadObjectId);
    if (!teams.length) return fail(`tenant ${r.slug} has no publisher with a Teams identity`);
    const pre = await this.preflight(r);
    if (!pre.ok) return pre;
    const { sha: fullSha, committedAt } = pre;
    // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
    const sha = String(r.payload?.sha || '');
    try {
      const created = Date.parse(r.createdAt) || this.now();
      const earliest = Math.max(committedAt, created - cfg.windowHours * 3600_000);
      const latest = Math.max(created, this.now()) + SITE_PUBLISH_DEFAULTS.skewMinutes * 60_000;
      const ref =
        typeof r.payload?.approvalRef === 'string' && /^\d{10,20}$/.test(r.payload.approvalRef)
          ? r.payload.approvalRef
          : null;
      const reasons = [];
      for (const p of teams) {
        let chat;
        try {
          chat = await this.graph.directChatMessages(r.slug, p.msteamsAadObjectId);
        } catch (err) {
          reasons.push(`${p.identity}: ${err.message}`);
          continue;
        }
        const own = chat.messages
          .filter((m) => (m.messageType || 'message') === 'message' && !m.deletedDateTime)
          .filter((m) => String(m.from?.user?.id || '').toLowerCase() === p.msteamsAadObjectId)
          .filter((m) => !m.from?.user?.tenantId || m.from.user.tenantId === chat.tenantId)
          .map((m) => ({ ...m, at: Date.parse(m.createdDateTime) }))
          .filter((m) => Number.isFinite(m.at) && m.at >= earliest && m.at <= latest)
          .sort((a, b) => a.at - b.at);
        const approvals = own.filter((m) => isApprovalText(m.body) && (!ref || m.id === ref));
        if (!approvals.length) {
          reasons.push(
            `${p.identity}: no explicit approval in the bot chat since the commit${ref ? ` (message ${ref})` : ''}`,
          );
          continue;
        }
        const approval = approvals[approvals.length - 1];
        const withdrawn = own.find((m) => m.at > approval.at && isWithdrawalText(m.body));
        if (withdrawn) {
          reasons.push(
            `${p.identity}: approval ${approval.id} was withdrawn by message ${withdrawn.id}`,
          );
          continue;
        }
        return {
          ok: true,
          sha: fullSha,
          approver: {
            kind: 'tenant-user',
            identity: p.identity,
            // Teams has no Keycloak token. The publisher list stays until that channel presents one.
            authority: 'legacy-teams-publisher-list',
            channel: 'msteams',
            aadObjectId: p.msteamsAadObjectId,
            chatId: chat.chatId,
            messageId: String(approval.id),
            messageAt: new Date(approval.at).toISOString(),
            text: messageText(approval.body).slice(0, 200),
            commit: { sha: fullSha, at: new Date(committedAt).toISOString() },
          },
        };
      }
      return fail(reasons.join('; ').slice(0, 900) || 'no publisher approval found');
    } catch (err) {
      return fail(`verification error: ${err.message}`.slice(0, 900));
    }
  }
}
