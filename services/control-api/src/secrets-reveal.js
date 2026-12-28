// Audited on-demand secret reveal/copy for signed-in human hub-admins (#2303).
// Kept separate from secrets.js so metadata, inventory, and provision modules never touch payload reads.

import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { BUILTIN_DENY, inventoryScopeOf, NAME_MAX, valueSizeBucket } from './secrets.js';

export const REVEAL_RATE_PER_HOUR = 60;
export const REVEAL_MODES = Object.freeze(['view', 'copy']);

function statusOf(err) {
  if (Number.isInteger(err?.status)) return err.status;
  const m = / -> (\d{3})$/.exec(String(err?.message || ''));
  return m ? Number(m[1]) : null;
}

export class SecretReveal {
  constructor({ gcp = null, audit, policy = null, hubSlug = 'hub', now = Date.now }) {
    this.gcp = gcp;
    this.audit = audit;
    this.policy = policy;
    this.hubSlug = hubSlug;
    this.now = now;
    this.calls = new Map();
  }

  get enabled() {
    return Boolean(
      this.policy && this.gcp && typeof this.gcp.accessManagedSecretValue === 'function',
    );
  }

  rateCheck(principal) {
    const key = `human:${principal?.subject || principal?.email || 'unknown'}`;
    const now = this.now();
    const recent = (this.calls.get(key) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= REVEAL_RATE_PER_HOUR) return false;
    recent.push(now);
    this.calls.set(key, recent);
    return true;
  }

  async deny(name, principal, slug, reason, status = 403) {
    await this.audit.append({
      slug: slug || this.hubSlug,
      event: 'secret.value_read_denied',
      actor: actorOf(principal),
      subject: String(name || '').slice(0, NAME_MAX),
      data: { name: String(name || '').slice(0, NAME_MAX), reason, status },
    });
    throw new HttpError(status, reason);
  }

  /**
   * POST /api/secrets/:name/reveal: strictly human hub-admin (`binding === 'hub'`, `secrets:read-value`).
   * Refuses all protected prefixes (BUILTIN_DENY + policy.deny), rate-limits per human, and emits a
   * metadata-only `secret.value_read` audit event (never logging or auditing the value).
   */
  async reveal(name, body, principal) {
    if (!this.enabled) throw new HttpError(503, 'secret reveal is not configured');
    const safeName = String(name || '').trim();
    const scope = inventoryScopeOf(safeName);
    const auditSlug = scope?.tenant || this.hubSlug;
    if (
      principal?.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    ) {
      return this.deny(
        safeName,
        principal,
        auditSlug,
        'only a signed-in hub admin may view or copy secret values',
        403,
      );
    }
    if (
      !Array.isArray(principal.scopes) ||
      !principal.scopes.includes('secrets:read-meta') ||
      !principal.scopes.includes('secrets:write-value')
    ) {
      return this.deny(
        safeName,
        principal,
        auditSlug,
        'scopes secrets:read-meta and secrets:write-value required',
        403,
      );
    }
    if (!this.rateCheck(principal)) {
      return this.deny(
        safeName,
        principal,
        auditSlug,
        'secret reveal rate limit reached for this person',
        429,
      );
    }
    if (!scope) {
      return this.deny(
        safeName,
        principal,
        this.hubSlug,
        'secret name is outside managed platform--, tenant--, and int-- prefixes',
        403,
      );
    }
    const denyPrefixes = Array.isArray(this.policy?.deny) ? this.policy.deny : BUILTIN_DENY;
    if (denyPrefixes.some((d) => safeName.startsWith(d))) {
      return this.deny(
        safeName,
        principal,
        auditSlug,
        'name is protected (control-plane or provider secret) and cannot be viewed or copied in Pulse',
        403,
      );
    }
    const mode = body?.mode === undefined ? 'view' : String(body.mode);
    if (!REVEAL_MODES.includes(mode)) {
      throw new HttpError(400, `mode must be one of ${REVEAL_MODES.join(', ')}`);
    }

    let value;
    try {
      value = await this.gcp.accessManagedSecretValue(safeName);
    } catch (err) {
      const code = statusOf(err);
      log.warn('secret reveal failed', { name: safeName, status: code });
      if (code === 403) {
        return this.deny(
          safeName,
          principal,
          auditSlug,
          'secret manager denied payload access for this secret prefix',
          403,
        );
      }
      throw new HttpError(502, 'secret manager could not read this secret value');
    }
    if (value === null) {
      return this.deny(
        safeName,
        principal,
        auditSlug,
        'secret does not exist or has no enabled version',
        404,
      );
    }

    await this.audit.append({
      slug: auditSlug,
      event: 'secret.value_read',
      actor: actorOf(principal),
      subject: safeName,
      data: {
        name: safeName,
        family: scope.family,
        tenant: scope.tenant,
        mode,
        size: valueSizeBucket(Buffer.byteLength(value, 'utf8')),
      },
    });
    return { name: safeName, value, mode };
  }
}
