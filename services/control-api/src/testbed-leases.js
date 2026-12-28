// Fail-closed testbed verification lease coordination (#2529).
//
// Double-gated on `hub.deploymentTier === 'testbed'` AND `observerTokens.enabled === true` AND
// `observerTokens.testbedLeaseEnabled === true` (default off). Production hubs always refuse (403).
//
// Reader-writer semantics:
//   - `shared`: multiple concurrent holders allowed (default TTL 15 min, 1..60).
//     Refused (409 lease_held) only when another holder holds an active `exclusive` lease.
//   - `exclusive`: at most one holder at a time (default TTL 30 min, 1..60).
//     Refused (409 lease_held) when ANY other holder holds an active `shared` or `exclusive` lease.
//   - Same holder re-acquiring same mode renews in place (200, renewed: true).
//   - Same holder upgrading `shared` -> `exclusive` succeeds when no other holder has an active lease.
//   - Same holder requesting `shared` while holding `exclusive` returns 409 lease_held.
//   - Write-boundary enforcement: observer `repos_workflow_dispatch` and `repos_pull_merge` fail
//     closed with 409 `lease_held` when ANY active lease is held by another holder.

import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';
import {
  TESTBED_LEASE_DEFAULT_EXCLUSIVE_TTL_MINUTES,
  TESTBED_LEASE_DEFAULT_SHARED_TTL_MINUTES,
  TESTBED_LEASE_ID_RE,
  TESTBED_LEASE_MAX_TTL_MINUTES,
  TESTBED_LEASE_MIN_TTL_MINUTES,
  TESTBED_LEASE_MODES,
} from './testbed-lease-contract.js';

const MINUTE_MS = 60_000;

function hasScope(principal, scope) {
  return Array.isArray(principal?.scopes) && principal.scopes.includes(scope);
}

function isHubAdminPrincipal(principal) {
  return (
    principal?.kind === 'hub' ||
    (principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
  );
}

function isAuthorizedObserver(principal) {
  return (
    principal?.kind === 'observer' &&
    principal.binding === 'hub' &&
    hasScope(principal, 'testbed:verify')
  );
}

function toIso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normalizeRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    hubSlug: String(row.hub_slug ?? row.hubSlug ?? 'hub'),
    mode: String(row.mode),
    holderId: String(row.holder_id ?? row.holderId ?? ''),
    holderLabel: String(row.holder_label ?? row.holderLabel ?? ''),
    actor: String(row.actor ?? ''),
    reason: String(row.reason ?? ''),
    acquiredAt: toIso(row.acquired_at ?? row.acquiredAt),
    renewedAt: toIso(row.renewed_at ?? row.renewedAt),
    expiresAt: toIso(row.expires_at ?? row.expiresAt),
    releasedAt: toIso(row.released_at ?? row.releasedAt),
    releasedBy: row.released_by ?? row.releasedBy ?? null,
    releaseReason: row.release_reason ?? row.releaseReason ?? null,
  };
}

function formatLease(row, nowMs) {
  const expiresMs = Date.parse(row.expiresAt || '');
  const remainingSeconds = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
    : 0;
  return {
    id: row.id,
    hubSlug: row.hubSlug,
    mode: row.mode,
    holderId: row.holderId,
    holderLabel: row.holderLabel,
    reason: row.reason,
    acquiredAt: row.acquiredAt,
    renewedAt: row.renewedAt,
    expiresAt: row.expiresAt,
    remainingSeconds,
  };
}

function blockerSummary(row, nowMs) {
  const f = formatLease(row, nowMs);
  return {
    id: f.id,
    mode: f.mode,
    holderId: f.holderId,
    holderLabel: f.holderLabel,
    reason: f.reason,
    acquiredAt: f.acquiredAt,
    expiresAt: f.expiresAt,
    remainingSeconds: f.remainingSeconds,
  };
}

function holderFromPrincipal(principal) {
  if (principal?.kind === 'observer') {
    const tokenId = String(principal.tokenId || '').trim();
    if (!tokenId) throw new HttpError(403, 'observer token id missing');
    return {
      holderId: `observer:${tokenId}`,
      defaultLabel: String(principal.label || `observer:${tokenId}`).trim(),
      actor: `observer:${tokenId}`,
    };
  }
  if (
    principal?.kind === 'human' &&
    principal.role === 'hub-admin' &&
    principal.binding === 'hub'
  ) {
    const email = String(principal.email || '')
      .trim()
      .toLowerCase();
    const subject = String(principal.subject || '').trim();
    const identity = email || subject || 'unknown';
    return {
      holderId: `human:${identity}`,
      defaultLabel: email || subject || 'hub-admin',
      actor: `human:${identity}`,
    };
  }
  if (principal?.kind === 'hub') {
    return {
      holderId: 'hub',
      defaultLabel: 'hub-service',
      actor: 'hub',
    };
  }
  throw new HttpError(403, 'principal is not authorized for testbed leases');
}

function cleanText(raw, { field, min = 0, max = 500, required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return '';
  }
  if (typeof raw !== 'string') throw new HttpError(400, `${field} must be a string`);
  const trimmed = raw.trim();
  if (required && !trimmed) throw new HttpError(400, `${field} is required`);
  if (trimmed.length < min) throw new HttpError(400, `${field} must be at least ${min} characters`);
  if (trimmed.length > max) throw new HttpError(400, `${field} must be at most ${max} characters`);
  const redacted = redactSecrets(trimmed);
  return String(redacted.text || '').slice(0, max);
}

function pickBlocker(activeRows, { predicate }) {
  const matches = activeRows.filter(predicate);
  if (!matches.length) return null;
  const exclusive = matches.find((r) => r.mode === 'exclusive');
  return exclusive || matches[0];
}

function leaseHeldError(blocker, activeCount, nowMs, operationLabel = 'operation') {
  const summary = blockerSummary(blocker, nowMs);
  const holderText = summary.holderLabel || summary.holderId;
  const message = `lease_held: ${operationLabel} blocked by active ${summary.mode} lease held by ${holderText} until ${summary.expiresAt} (${summary.reason})`;
  return new HttpError(409, message, {
    code: 'lease_held',
    lease: summary,
    activeCount,
  });
}

function activeMode(activeRows) {
  if (!activeRows.length) return null;
  return activeRows.some((r) => r.mode === 'exclusive') ? 'exclusive' : 'shared';
}

export class MemoryTestbedLeaseStore {
  constructor() {
    this.rows = new Map();
  }

  _expire(hubSlug, nowIso) {
    const nowMs = Date.parse(nowIso);
    for (const row of this.rows.values()) {
      if (row.hubSlug !== hubSlug || row.releasedAt) continue;
      if (Date.parse(row.expiresAt) <= nowMs) {
        row.releasedAt = nowIso;
        row.releasedBy = 'system';
        row.releaseReason = 'expired';
      }
    }
  }

  _active(hubSlug) {
    return [...this.rows.values()]
      .filter((r) => r.hubSlug === hubSlug && !r.releasedAt)
      .sort((a, b) => Date.parse(a.acquiredAt) - Date.parse(b.acquiredAt))
      .map(normalizeRow);
  }

  async withLock(hubSlug, nowIso, fn) {
    this._expire(hubSlug, nowIso);
    const tx = {
      listActive: async () => this._active(hubSlug),
      getById: async (id) => {
        const row = this.rows.get(id);
        return row && row.hubSlug === hubSlug ? normalizeRow(row) : null;
      },
      insert: async (record) => {
        const row = normalizeRow(record);
        this.rows.set(row.id, row);
        return normalizeRow(row);
      },
      renew: async (id, { mode, reason, holderLabel, actor, renewedAt, expiresAt }) => {
        const row = this.rows.get(id);
        if (!row || row.hubSlug !== hubSlug || row.releasedAt) return null;
        row.mode = mode;
        row.reason = reason;
        row.holderLabel = holderLabel;
        row.actor = actor;
        row.renewedAt = renewedAt;
        row.expiresAt = expiresAt;
        return normalizeRow(row);
      },
      release: async (id, { releasedAt, releasedBy, releaseReason }) => {
        const row = this.rows.get(id);
        if (!row || row.hubSlug !== hubSlug || row.releasedAt) return null;
        row.releasedAt = releasedAt;
        row.releasedBy = releasedBy;
        row.releaseReason = releaseReason;
        return normalizeRow(row);
      },
    };
    return fn(tx);
  }
}

export class PgTestbedLeaseStore {
  constructor(pool) {
    this.pool = pool;
  }

  async withLock(hubSlug, nowIso, fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('testbed_leases:' || $1))`, [
        hubSlug,
      ]);
      await client.query(
        `UPDATE testbed_leases
            SET released_at = $2,
                released_by = 'system',
                release_reason = 'expired'
          WHERE hub_slug = $1
            AND released_at IS NULL
            AND expires_at <= $2`,
        [hubSlug, nowIso],
      );
      const tx = {
        listActive: async () => {
          const res = await client.query(
            `SELECT * FROM testbed_leases
              WHERE hub_slug = $1 AND released_at IS NULL
              ORDER BY acquired_at ASC, id ASC`,
            [hubSlug],
          );
          return res.rows.map(normalizeRow);
        },
        getById: async (id) => {
          const res = await client.query(
            `SELECT * FROM testbed_leases WHERE hub_slug = $1 AND id = $2 LIMIT 1`,
            [hubSlug, id],
          );
          return normalizeRow(res.rows[0] || null);
        },
        insert: async (record) => {
          const res = await client.query(
            `INSERT INTO testbed_leases (
               id, hub_slug, mode, holder_id, holder_label, actor, reason,
               acquired_at, renewed_at, expires_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
             RETURNING *`,
            [
              record.id,
              record.hubSlug,
              record.mode,
              record.holderId,
              record.holderLabel,
              record.actor,
              record.reason,
              record.acquiredAt,
              record.renewedAt,
              record.expiresAt,
            ],
          );
          return normalizeRow(res.rows[0]);
        },
        renew: async (id, { mode, reason, holderLabel, actor, renewedAt, expiresAt }) => {
          const res = await client.query(
            `UPDATE testbed_leases
                SET mode = $3,
                    reason = $4,
                    holder_label = $5,
                    actor = $6,
                    renewed_at = $7,
                    expires_at = $8
              WHERE hub_slug = $1
                AND id = $2
                AND released_at IS NULL
              RETURNING *`,
            [hubSlug, id, mode, reason, holderLabel, actor, renewedAt, expiresAt],
          );
          return normalizeRow(res.rows[0] || null);
        },
        release: async (id, { releasedAt, releasedBy, releaseReason }) => {
          const res = await client.query(
            `UPDATE testbed_leases
                SET released_at = $3,
                    released_by = $4,
                    release_reason = $5
              WHERE hub_slug = $1
                AND id = $2
                AND released_at IS NULL
              RETURNING *`,
            [hubSlug, id, releasedAt, releasedBy, releaseReason],
          );
          return normalizeRow(res.rows[0] || null);
        },
      };
      const out = await fn(tx);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

export class TestbedLeases {
  constructor({
    pool = null,
    store = null,
    audit = null,
    deploymentTier = 'production',
    enabled = false,
    hubSlug = 'hub',
    now = () => Date.now(),
  } = {}) {
    this.store = store || (pool ? new PgTestbedLeaseStore(pool) : new MemoryTestbedLeaseStore());
    this.audit = audit;
    this.deploymentTier = deploymentTier === 'testbed' ? 'testbed' : 'production';
    this.enabled = Boolean(enabled) && this.deploymentTier === 'testbed';
    this.hubSlug = String(hubSlug || 'hub');
    this.now = now;
  }

  _requireEnabled() {
    if (this.deploymentTier !== 'testbed') {
      throw new HttpError(403, 'testbed verification leases are disabled on production hubs');
    }
    if (!this.enabled) {
      throw new HttpError(403, 'testbed verification leases are disabled on this hub');
    }
  }

  _requireCaller(principal) {
    this._requireEnabled();
    if (isHubAdminPrincipal(principal) || isAuthorizedObserver(principal)) {
      return;
    }
    if (principal?.kind === 'observer') {
      throw new HttpError(403, 'scope testbed:verify required');
    }
    throw new HttpError(403, 'hub admin or testbed:verify observer required');
  }

  async _audit(event, actor, subject, data) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: this.hubSlug,
      event,
      actor,
      subject,
      data,
    });
  }

  async status(principal) {
    this._requireCaller(principal);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const active = await this.store.withLock(this.hubSlug, nowIso, (tx) => tx.listActive());
    return {
      enabled: true,
      deploymentTier: this.deploymentTier,
      active: active.length > 0,
      mode: activeMode(active),
      leases: active.map((row) => formatLease(row, nowMs)),
    };
  }

  async acquire(principal, input = {}) {
    this._requireCaller(principal);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const mode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : '';
    if (!TESTBED_LEASE_MODES.includes(mode)) {
      throw new HttpError(400, `mode must be one of ${TESTBED_LEASE_MODES.join(', ')}`);
    }
    const reason = cleanText(input.reason, {
      field: 'reason',
      min: 3,
      max: 500,
      required: true,
    });
    const holder = holderFromPrincipal(principal);
    const requestedLabel = cleanText(input.holderLabel, {
      field: 'holderLabel',
      max: 120,
      required: false,
    });
    const holderLabel = (requestedLabel || holder.defaultLabel || holder.holderId).slice(0, 120);

    const defaultTtl =
      mode === 'exclusive'
        ? TESTBED_LEASE_DEFAULT_EXCLUSIVE_TTL_MINUTES
        : TESTBED_LEASE_DEFAULT_SHARED_TTL_MINUTES;
    let ttlMinutes = defaultTtl;
    if (input.ttlMinutes !== undefined && input.ttlMinutes !== null) {
      if (
        !Number.isInteger(input.ttlMinutes) ||
        input.ttlMinutes < TESTBED_LEASE_MIN_TTL_MINUTES ||
        input.ttlMinutes > TESTBED_LEASE_MAX_TTL_MINUTES
      ) {
        throw new HttpError(
          400,
          `ttlMinutes must be an integer between ${TESTBED_LEASE_MIN_TTL_MINUTES} and ${TESTBED_LEASE_MAX_TTL_MINUTES}`,
        );
      }
      ttlMinutes = input.ttlMinutes;
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMinutes * MINUTE_MS).toISOString();

    const result = await this.store.withLock(this.hubSlug, nowIso, async (tx) => {
      const active = await tx.listActive();
      const mine = active.find((r) => r.holderId === holder.holderId) || null;
      const others = active.filter((r) => r.holderId !== holder.holderId);

      if (mine) {
        if (mine.mode === 'exclusive' && mode === 'shared') {
          return {
            blocked: true,
            blocker: mine,
            activeCount: active.length,
          };
        }
        if (mine.mode === 'shared' && mode === 'exclusive' && others.length > 0) {
          return {
            blocked: true,
            blocker: pickBlocker(others, { predicate: () => true }),
            activeCount: active.length,
          };
        }
        const renewed = await tx.renew(mine.id, {
          mode,
          reason,
          holderLabel,
          actor: holder.actor,
          renewedAt: nowIso,
          expiresAt: expiresIso,
        });
        return {
          blocked: false,
          status: 200,
          renewed: true,
          upgraded: mine.mode === 'shared' && mode === 'exclusive',
          lease: renewed,
          activeCount: active.length,
        };
      }

      if (mode === 'shared') {
        const blocker = pickBlocker(others, { predicate: (r) => r.mode === 'exclusive' });
        if (blocker) {
          return { blocked: true, blocker, activeCount: active.length };
        }
      } else if (others.length > 0) {
        return {
          blocked: true,
          blocker: pickBlocker(others, { predicate: () => true }),
          activeCount: active.length,
        };
      }

      const created = await tx.insert({
        id: randomUUID(),
        hubSlug: this.hubSlug,
        mode,
        holderId: holder.holderId,
        holderLabel,
        actor: holder.actor,
        reason,
        acquiredAt: nowIso,
        renewedAt: null,
        expiresAt: expiresIso,
      });
      return {
        blocked: false,
        status: 201,
        renewed: false,
        upgraded: false,
        lease: created,
        activeCount: active.length + 1,
      };
    });

    if (result.blocked) {
      await this._audit('testbed_lease.blocked', holder.actor, result.blocker.id, {
        operation: 'acquire',
        requestedMode: mode,
        blockingMode: result.blocker.mode,
        blockingHolderId: result.blocker.holderId,
        expiresAt: result.blocker.expiresAt,
      });
      throw leaseHeldError(result.blocker, result.activeCount, nowMs, `acquire ${mode} lease`);
    }

    await this._audit(
      result.renewed ? 'testbed_lease.renewed' : 'testbed_lease.acquired',
      holder.actor,
      result.lease.id,
      {
        mode: result.lease.mode,
        holderId: result.lease.holderId,
        holderLabel: result.lease.holderLabel,
        ttlMinutes,
        expiresAt: result.lease.expiresAt,
        upgraded: result.upgraded,
      },
    );

    return {
      status: result.status,
      body: {
        lease: formatLease(result.lease, nowMs),
        renewed: result.renewed,
        upgraded: result.upgraded,
        activeCount: result.activeCount,
      },
    };
  }

  async release(principal, { id = null, force = false, reason = '' } = {}) {
    this._requireCaller(principal);
    const holder = holderFromPrincipal(principal);
    const admin = isHubAdminPrincipal(principal);
    const cleanId = id === null || id === undefined ? '' : String(id).trim();
    if (cleanId && !TESTBED_LEASE_ID_RE.test(cleanId)) {
      throw new HttpError(400, 'invalid lease id');
    }
    const cleanReason = cleanText(reason, { field: 'reason', max: 500, required: false });
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const outcome = await this.store.withLock(this.hubSlug, nowIso, async (tx) => {
      const active = await tx.listActive();
      let target = null;
      if (cleanId) {
        target = active.find((r) => r.id === cleanId) || null;
        if (!target) {
          const historical = await tx.getById(cleanId);
          if (!historical) {
            throw new HttpError(404, 'lease not found');
          }
          throw new HttpError(404, 'lease is not active');
        }
      } else {
        target = active.find((r) => r.holderId === holder.holderId) || null;
        if (!target) {
          if (force && admin && active.length === 1) {
            target = active[0];
          } else {
            throw new HttpError(404, 'no active lease held by caller');
          }
        }
      }

      const isOwner = target.holderId === holder.holderId;
      if (!isOwner) {
        if (!admin) {
          throw new HttpError(403, 'cannot release a lease held by another principal');
        }
        if (!force) {
          throw new HttpError(
            409,
            'force=true is required to release a lease held by another principal',
            {
              code: 'lease_held',
              lease: blockerSummary(target, nowMs),
              activeCount: active.length,
            },
          );
        }
      }

      const forced = !isOwner && force && admin;
      const released = await tx.release(target.id, {
        releasedAt: nowIso,
        releasedBy: holder.actor,
        releaseReason: cleanReason || (forced ? 'force-released' : 'released'),
      });
      return { released, forced, activeCount: Math.max(0, active.length - 1) };
    });

    await this._audit(
      outcome.forced ? 'testbed_lease.force_released' : 'testbed_lease.released',
      holder.actor,
      outcome.released.id,
      {
        mode: outcome.released.mode,
        holderId: outcome.released.holderId,
        holderLabel: outcome.released.holderLabel,
        force: outcome.forced,
        releaseReason: outcome.released.releaseReason,
      },
    );

    return {
      released: true,
      forced: outcome.forced,
      lease: {
        ...formatLease(outcome.released, nowMs),
        releasedAt: outcome.released.releasedAt,
        releasedBy: outcome.released.releasedBy,
        releaseReason: outcome.released.releaseReason,
      },
      activeCount: outcome.activeCount,
    };
  }

  /**
   * Fail closed with 409 `lease_held` when an observer attempts a mutating testbed operation
   * while ANY active lease is held by another holder (shared or exclusive).
   */
  async assertNoConflictingLease(principal, { operation = 'write', target = '' } = {}) {
    if (!this.enabled || this.deploymentTier !== 'testbed') return;
    if (principal?.kind !== 'observer') return;
    const holder = holderFromPrincipal(principal);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const active = await this.store.withLock(this.hubSlug, nowIso, (tx) => tx.listActive());
    const others = active.filter((r) => r.holderId !== holder.holderId);
    if (!others.length) return;
    const blocker = pickBlocker(others, { predicate: () => true });
    await this._audit('testbed_lease.blocked', holder.actor, blocker.id, {
      operation,
      target: String(target || '').slice(0, 200),
      blockingMode: blocker.mode,
      blockingHolderId: blocker.holderId,
      expiresAt: blocker.expiresAt,
    });
    throw leaseHeldError(blocker, active.length, nowMs, operation);
  }
}
