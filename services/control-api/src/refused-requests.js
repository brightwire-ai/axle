// Spoke build lane counted refused-request log & Q1 apps-module PRD threshold
// (PRD docs/prd/spoke-build-lane-prd.md F14, N4, Section 10 Question 1).
//
// Invariants:
// 1. N4: All mutable state lives in the existing Control API PostgreSQL `refused_build_requests` table.
// 2. Every refused request records a normalized `missing_capability`, optional `target_requested`,
//    `nearest_lane_offer`, `package_request_ref`, `requester`, and secret-redacted `summary`.
// 3. Tenant reads and writes are strictly scoped by `tenant_slug`.
// 4. Hub summary (`getHubRefusalSummary`) aggregates counts across tenants grouped by
//    `missingCapability` and flags `thresholdMet` (`totalCount >= 5`) and
//    `appsModuleThresholdMet` (`acceptedBuildsCount >= 20 && totalCount >= 5`) per PRD Q1.

import { randomUUID } from 'node:crypto';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';

export const BUILD_REQUEST_REFUSED_EVENT = 'build.request-refused';

export const KNOWN_MISSING_CAPABILITIES = Object.freeze([
  'stored-input',
  'end-user-signin',
  'external-credential',
  'outbound-call',
  'missing-dataset',
]);

export const Q1_REFUSAL_THRESHOLD = 5;
export const Q1_ACCEPTED_BUILDS_THRESHOLD = 20;

const CAPABILITY_SLUG_RE = /^[a-z][a-z0-9-]{0,63}$/;
const REF_RE = /^[A-Za-z0-9._:/#-]{1,256}$/;
const EXTRA_SECRET_PATTERNS = Object.freeze([
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9\-._~+/=]{6,}/gi },
  { id: 'basic-auth', re: /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi },
  { id: 'github-short', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}\b/g },
  { id: 'axle-short', re: /\b(?:axh|axt|axr|axm)_[A-Za-z0-9_-]{6,}\b/g },
  { id: 'jwt-short', re: /\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g },
]);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function redactField(input, maxLen = 1000) {
  const raw = String(input ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!raw) return { text: '', redacted: false };
  const base = redactSecrets(raw);
  let text = base.text;
  let redacted = base.total > 0;
  for (const rule of EXTRA_SECRET_PATTERNS) {
    rule.re.lastIndex = 0;
    const replaced = text.replace(rule.re, `[redacted:${rule.id}]`);
    if (replaced !== text) {
      redacted = true;
      text = replaced;
    }
  }
  if (text.length > maxLen) {
    text = text.slice(0, maxLen);
  }
  return { text, redacted };
}

/**
 * Normalize a missing capability into a lowercase kebab-case slug
 * (e.g. "Stored Input" -> "stored-input", "end_user_signin" -> "end-user-signin").
 */
export function normalizeMissingCapability(value) {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'missingCapability is required');
  }
  const raw = value.trim();
  if (!raw || hasControlChars(raw)) {
    throw new HttpError(400, 'missingCapability is required');
  }
  const slug = raw
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!CAPABILITY_SLUG_RE.test(slug)) {
    throw new HttpError(
      400,
      'missingCapability must normalize to a 1-64 character lowercase slug (e.g. stored-input)',
    );
  }
  return slug;
}

function normalizeOptionalSince(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new HttpError(400, 'since must be a valid date');
    return value.toISOString();
  }
  if (typeof value !== 'string') throw new HttpError(400, 'since must be an ISO timestamp or date');
  const trimmed = value.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new HttpError(400, 'since must be a valid ISO timestamp or YYYY-MM-DD date');
  }
  return new Date(parsed).toISOString();
}

function normalizePackageRequestRef(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'packageRequestRef must be a string');
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (hasControlChars(trimmed) || !REF_RE.test(trimmed)) {
    throw new HttpError(400, 'packageRequestRef contains unsupported characters');
  }
  const check = redactField(trimmed, 256);
  if (check.redacted) {
    throw new HttpError(400, 'packageRequestRef must not contain secret-like tokens');
  }
  return check.text;
}

function normalizeRequester(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'requester must be a string');
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length > 254 || hasControlChars(trimmed)) {
    throw new HttpError(400, 'requester must be 1-254 safe characters');
  }
  const check = redactField(trimmed, 254);
  if (check.redacted) {
    throw new HttpError(400, 'requester must not contain secret-like tokens');
  }
  return check.text;
}

function mapRow(r) {
  if (!r) return null;
  const createdAt =
    r.created_at instanceof Date
      ? r.created_at.toISOString()
      : String(r.created_at ?? r.createdAt ?? '');
  return {
    id: String(r.id),
    tenantSlug: String(r.tenant_slug ?? r.tenantSlug),
    missingCapability: String(r.missing_capability ?? r.missingCapability),
    targetRequested: String(r.target_requested ?? r.targetRequested ?? ''),
    nearestLaneOffer: String(r.nearest_lane_offer ?? r.nearestLaneOffer ?? ''),
    packageRequestRef: r.package_request_ref ?? r.packageRequestRef ?? null,
    requester: String(r.requester ?? ''),
    summary: String(r.summary ?? ''),
    createdAt,
  };
}

export class MemoryRefusedRequestStore {
  constructor() {
    this.rows = [];
  }

  async insert(entry) {
    const saved = mapRow({ ...entry });
    this.rows.push(saved);
    return mapRow(saved);
  }

  async listForTenant(tenantSlug, { missingCapability = null, since = null, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const sinceMs = since ? Date.parse(since) : null;
    const filtered = this.rows.filter((r) => {
      if (r.tenantSlug !== tenantSlug) return false;
      if (missingCapability && r.missingCapability !== missingCapability) return false;
      if (sinceMs !== null && Number.isFinite(sinceMs) && Date.parse(r.createdAt) < sinceMs) {
        return false;
      }
      return true;
    });
    return filtered
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, cap)
      .map(mapRow);
  }

  async summarizeHub({ missingCapability = null, since = null } = {}) {
    const sinceMs = since ? Date.parse(since) : null;
    const allTenants = new Set();
    const groups = new Map();
    let totalRefusals = 0;

    for (const r of this.rows) {
      if (missingCapability && r.missingCapability !== missingCapability) continue;
      if (sinceMs !== null && Number.isFinite(sinceMs) && Date.parse(r.createdAt) < sinceMs) {
        continue;
      }
      totalRefusals += 1;
      allTenants.add(r.tenantSlug);
      let g = groups.get(r.missingCapability);
      if (!g) {
        g = {
          missingCapability: r.missingCapability,
          totalCount: 0,
          tenants: new Set(),
          latestAt: r.createdAt,
        };
        groups.set(r.missingCapability, g);
      }
      g.totalCount += 1;
      g.tenants.add(r.tenantSlug);
      if (r.createdAt > g.latestAt) g.latestAt = r.createdAt;
    }

    const byCapability = [...groups.values()]
      .map((g) => ({
        missingCapability: g.missingCapability,
        totalCount: g.totalCount,
        tenantCount: g.tenants.size,
        latestAt: g.latestAt,
      }))
      .sort(
        (a, b) =>
          b.totalCount - a.totalCount || a.missingCapability.localeCompare(b.missingCapability),
      );

    return {
      totalRefusals,
      tenantCount: allTenants.size,
      byCapability,
    };
  }
}

export class PgRefusedRequestStore {
  constructor(pool) {
    this.pool = pool;
  }

  async insert(entry) {
    const { rows } = await this.pool.query(
      `INSERT INTO refused_build_requests
         (id, tenant_slug, missing_capability, target_requested, nearest_lane_offer,
          package_request_ref, requester, summary, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, tenant_slug, missing_capability, target_requested, nearest_lane_offer,
                 package_request_ref, requester, summary, created_at`,
      [
        entry.id,
        entry.tenantSlug,
        entry.missingCapability,
        entry.targetRequested,
        entry.nearestLaneOffer,
        entry.packageRequestRef,
        entry.requester,
        entry.summary,
        entry.createdAt,
      ],
    );
    return mapRow(rows[0]);
  }

  async listForTenant(tenantSlug, { missingCapability = null, since = null, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const args = [tenantSlug];
    let where = 'tenant_slug = $1';
    if (missingCapability) {
      args.push(missingCapability);
      where += ` AND missing_capability = $${args.length}`;
    }
    if (since) {
      args.push(new Date(since));
      where += ` AND created_at >= $${args.length}`;
    }
    args.push(cap);
    const { rows } = await this.pool.query(
      `SELECT id, tenant_slug, missing_capability, target_requested, nearest_lane_offer,
              package_request_ref, requester, summary, created_at
         FROM refused_build_requests
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $${args.length}`,
      args,
    );
    return rows.map(mapRow);
  }

  async summarizeHub({ missingCapability = null, since = null } = {}) {
    const args = [];
    const clauses = [];
    if (missingCapability) {
      args.push(missingCapability);
      clauses.push(`missing_capability = $${args.length}`);
    }
    if (since) {
      args.push(new Date(since));
      clauses.push(`created_at >= $${args.length}`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const totalsRes = await this.pool.query(
      `SELECT COUNT(*)::int AS total_refusals,
              COUNT(DISTINCT tenant_slug)::int AS tenant_count
         FROM refused_build_requests
        ${whereSql}`,
      args,
    );
    const groupedRes = await this.pool.query(
      `SELECT missing_capability,
              COUNT(*)::int AS total_count,
              COUNT(DISTINCT tenant_slug)::int AS tenant_count,
              MAX(created_at) AS latest_at
         FROM refused_build_requests
        ${whereSql}
        GROUP BY missing_capability
        ORDER BY COUNT(*) DESC, missing_capability ASC`,
      args,
    );

    const totals = totalsRes.rows[0] || { total_refusals: 0, tenant_count: 0 };
    return {
      totalRefusals: Number(totals.total_refusals) || 0,
      tenantCount: Number(totals.tenant_count) || 0,
      byCapability: groupedRes.rows.map((r) => ({
        missingCapability: String(r.missing_capability),
        totalCount: Number(r.total_count) || 0,
        tenantCount: Number(r.tenant_count) || 0,
        latestAt:
          r.latest_at instanceof Date ? r.latest_at.toISOString() : String(r.latest_at ?? ''),
      })),
    };
  }
}

export class RefusedBuildRequests {
  constructor({
    pool = null,
    store = null,
    audit = null,
    countAcceptedBuilds = null,
    now = Date.now,
  } = {}) {
    this.pool = pool;
    this.store =
      store || (pool ? new PgRefusedRequestStore(pool) : new MemoryRefusedRequestStore());
    this.audit = audit;
    this.countAcceptedBuilds = countAcceptedBuilds;
    this.now = now;
  }

  async #resolveAcceptedBuildsCount(overrideCount) {
    if (overrideCount !== undefined && overrideCount !== null && overrideCount !== '') {
      const n = Number(overrideCount);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw new HttpError(400, 'acceptedBuildsCount must be a non-negative integer');
      }
      return n;
    }
    if (typeof this.countAcceptedBuilds === 'function') {
      const n = Number(await this.countAcceptedBuilds());
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    if (this.pool) {
      const { rows } = await this.pool.query(
        `SELECT COUNT(*)::int AS count FROM build_acceptances WHERE status = 'accepted'`,
      );
      return Number(rows[0]?.count) || 0;
    }
    return null;
  }

  async recordRefusedBuildRequest(tenantSlug, input, { actor = '' } = {}) {
    if (!isPlainObject(input)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const missingCapability = normalizeMissingCapability(
      input.missingCapability ?? input.missing_capability,
    );
    const targetRes = redactField(input.targetRequested ?? input.target_requested ?? '', 128);
    const offerRes = redactField(input.nearestLaneOffer ?? input.nearest_lane_offer ?? '', 500);
    const summaryRes = redactField(input.summary ?? input.notes ?? '', 1000);
    const packageRequestRef = normalizePackageRequestRef(
      input.packageRequestRef ?? input.package_request_ref,
    );
    const requester = normalizeRequester(input.requester);
    const redacted = targetRes.redacted || offerRes.redacted || summaryRes.redacted;

    const createdAt = new Date(this.now()).toISOString();
    const record = await this.store.insert({
      id: randomUUID(),
      tenantSlug,
      missingCapability,
      targetRequested: targetRes.text,
      nearestLaneOffer: offerRes.text,
      packageRequestRef,
      requester,
      summary: summaryRes.text,
      createdAt,
    });

    if (this.audit) {
      await this.audit.append({
        slug: tenantSlug,
        event: BUILD_REQUEST_REFUSED_EVENT,
        actor: actor || `tenant:${tenantSlug}`,
        subject: `refusal:${record.id}`,
        data: {
          refusalId: record.id,
          missingCapability: record.missingCapability,
          ...(record.targetRequested ? { targetRequested: record.targetRequested } : {}),
          ...(record.packageRequestRef ? { packageRequestRef: record.packageRequestRef } : {}),
          redacted,
        },
      });
    }

    return record;
  }

  async listTenantRefusedRequests(
    tenantSlug,
    { missingCapability = null, since = null, limit = 200 } = {},
  ) {
    const cleanCap =
      missingCapability !== undefined && missingCapability !== null && missingCapability !== ''
        ? normalizeMissingCapability(missingCapability)
        : null;
    const cleanSince = normalizeOptionalSince(since);
    const refusals = await this.store.listForTenant(tenantSlug, {
      missingCapability: cleanCap,
      since: cleanSince,
      limit,
    });

    const countsMap = new Map();
    for (const r of refusals) {
      const existing = countsMap.get(r.missingCapability);
      if (!existing) {
        countsMap.set(r.missingCapability, {
          missingCapability: r.missingCapability,
          count: 1,
          latestAt: r.createdAt,
        });
      } else {
        existing.count += 1;
        if (r.createdAt > existing.latestAt) existing.latestAt = r.createdAt;
      }
    }
    const byCapability = [...countsMap.values()].sort(
      (a, b) => b.count - a.count || a.missingCapability.localeCompare(b.missingCapability),
    );

    return {
      tenantSlug,
      totalCount: refusals.length,
      byCapability,
      refusals,
      ...(cleanSince ? { since: cleanSince } : {}),
    };
  }

  async getHubRefusalSummary({
    missingCapability = null,
    since = null,
    acceptedBuildsCount = undefined,
  } = {}) {
    const cleanCap =
      missingCapability !== undefined && missingCapability !== null && missingCapability !== ''
        ? normalizeMissingCapability(missingCapability)
        : null;
    const cleanSince = normalizeOptionalSince(since);

    const [agg, resolvedAcceptedBuilds] = await Promise.all([
      this.store.summarizeHub({ missingCapability: cleanCap, since: cleanSince }),
      this.#resolveAcceptedBuildsCount(acceptedBuildsCount),
    ]);

    const acceptedMet =
      resolvedAcceptedBuilds !== null && resolvedAcceptedBuilds >= Q1_ACCEPTED_BUILDS_THRESHOLD;

    const byCapability = agg.byCapability.map((item) => {
      const thresholdMet = item.totalCount >= Q1_REFUSAL_THRESHOLD;
      return {
        missingCapability: item.missingCapability,
        totalCount: item.totalCount,
        tenantCount: item.tenantCount,
        thresholdMet,
        appsModuleThresholdMet: Boolean(acceptedMet && thresholdMet),
        latestAt: item.latestAt,
      };
    });

    const anyThresholdMet = byCapability.some((c) => c.thresholdMet);
    const appsModuleThresholdMet = Boolean(acceptedMet && anyThresholdMet);

    return {
      thresholds: {
        refusalsPerCapability: Q1_REFUSAL_THRESHOLD,
        acceptedBuilds: Q1_ACCEPTED_BUILDS_THRESHOLD,
      },
      totalRefusals: agg.totalRefusals,
      tenantCount: agg.tenantCount,
      acceptedBuildsCount: resolvedAcceptedBuilds,
      anyThresholdMet,
      appsModuleThresholdMet,
      byCapability,
      ...(cleanSince ? { since: cleanSince } : {}),
    };
  }
}

export function recordRefusedBuildRequest(svc, tenantSlug, input, opts) {
  return svc.recordRefusedBuildRequest(tenantSlug, input, opts);
}

export function listTenantRefusedRequests(svc, tenantSlug, opts) {
  return svc.listTenantRefusedRequests(tenantSlug, opts);
}

export function getHubRefusalSummary(svc, opts) {
  return svc.getHubRefusalSummary(opts);
}
