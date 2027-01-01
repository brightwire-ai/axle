// Spoke build lane acceptance record bound to an exact commit SHA
// (PRD docs/prd/spoke-build-lane-prd.md F9, Q5(c); plan unit L303).
//
// Rules enforced:
// 1. An acceptance is bound to the exact commit SHA (`commitSha`) and records
//    who accepted (`acceptedBy`), how they were verified (`verifiedVia`),
//    their authority role (`requester` | `tenant_approver`), and `acceptedAt`.
// 2. Only the named build `requester` or an authorized `tenant_approver`
//    (spoke-admin / hub-admin / listed tenant approver) may accept. Any other
//    signed-in user, agent persona, service account, or read-only operator
//    session is refused with HTTP 403.
// 3. A later commit that changes content (different `currentCommitSha` /
//    `headSha` than the stored `commitSha`) voids the acceptance
//    (`accepted: false`, `status: 'voided'`, `voidedByCommit`).
// 4. Every acceptance writes `build.accepted` and every refusal writes
//    `build.acceptance-refused` to the tenant audit stream without leaking
//    tokens or credentials.

import { HttpError } from './http.js';
import {
  HUB_ADMIN_GROUP,
  isServiceAccountClaims,
  SPOKE_ADMIN_GROUP,
  spokeClaimMismatch,
  tokenGroupNames,
} from './site-roles.js';

export const BUILD_ACCEPTED_EVENT = 'build.accepted';
export const BUILD_ACCEPTANCE_REFUSED_EVENT = 'build.acceptance-refused';
export const BUILD_ACCEPTANCE_VOIDED_EVENT = 'build.acceptance-voided';

export const ACCEPTANCE_ROLES = Object.freeze(['requester', 'tenant_approver']);
export const VERIFIED_VIA_VALUES = Object.freeze([
  'pulse_session',
  'pulse_id_token',
  'oidc_token',
  'verified_user',
]);
export const ACCEPTANCE_LINE_STATUSES = Object.freeze(['pass', 'fail', 'not_run']);

const BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const IDENTITY_RE = /^[A-Za-z0-9._:@+/=-]{1,254}$/;
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._ /-]{0,63}$/;
const LINE_ID_RE = /^A[1-9]\d{0,2}$/;

const APPROVER_ROLES = new Set([
  'spoke-admin',
  'hub-admin',
  'tenant_approver',
  SPOKE_ADMIN_GROUP,
  HUB_ADMIN_GROUP,
]);

const SECRET_PATTERNS = Object.freeze([
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])(?:axh|axt|axr|axm)_[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{3,}/,
  /\bBearer\s+/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]);

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function looksLikeSecret(str) {
  const s = String(str ?? '');
  for (const re of SECRET_PATTERNS) {
    if (re.test(s)) return true;
  }
  return false;
}

export function normalizeBuildId(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'buildId is required');
  const trimmed = value.trim();
  if (!BUILD_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new HttpError(400, 'buildId must be 1-128 safe identifier characters');
  }
  return trimmed;
}

export function normalizeCommitSha(value, { required = true, field = 'commitSha' } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, `${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a git commit SHA`);
  const trimmed = value.trim();
  if (!COMMIT_SHA_RE.test(trimmed)) {
    throw new HttpError(400, `${field} must be a 7-40 character hexadecimal git commit SHA`);
  }
  return trimmed.toLowerCase();
}

function normalizeIdentity(value, field = 'identity') {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || hasControlChars(trimmed) || looksLikeSecret(trimmed)) {
    return '';
  }
  if (!IDENTITY_RE.test(trimmed)) {
    throw new HttpError(400, `${field} contains unsupported characters`);
  }
  return trimmed.toLowerCase();
}

/** Server-side requester strings that fail identity validation are unknown, not a 400. */
function tryNormalizeIdentity(value) {
  try {
    return normalizeIdentity(value, 'requester');
  } catch {
    return '';
  }
}

/** Map a runner/build requester (`human:email via client`) onto the acceptance identity. */
export function identityFromBuildRequester(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const human = /^human:(\S+?)(?:\s+via\s+\S+)?$/i.exec(trimmed);
  if (human) return human[1];
  const plankaHuman = /^mcp-planka:human:(\S+)$/i.exec(trimmed);
  return plankaHuman ? plankaHuman[1] : trimmed;
}

const NON_HUMAN_REQUESTER_PREFIXES = Object.freeze([
  'tenant:',
  'hub-agent:',
  'service-account:',
  'assistant:',
  'mcp-github:',
  'mcp-pageforge:',
  'mcp-planka:',
  'module:',
  'runner:',
  'observer:',
  'partner-telemetry:',
  'platform-edge:',
]);

function isNonHumanRequester(identity) {
  const value = String(identity || '')
    .trim()
    .toLowerCase();
  if (!value || value === 'hub') return Boolean(value);
  return NON_HUMAN_REQUESTER_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function humanAcceptanceIdentity(raw) {
  const mapped = identityFromBuildRequester(raw);
  const identity = mapped ? tryNormalizeIdentity(mapped) : '';
  if (!identity || isNonHumanRequester(identity)) return '';
  return identity;
}

function sanitizeAuditValue(value, maxLen = 160) {
  const s = String(value ?? '').trim();
  if (!s || hasControlChars(s) || looksLikeSecret(s)) return '[redacted]';
  return s.slice(0, maxLen);
}

function normalizeTarget(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'target must be a string');
  const trimmed = value.trim();
  if (!TARGET_RE.test(trimmed) || looksLikeSecret(trimmed)) {
    throw new HttpError(400, 'target must be 1-64 safe characters');
  }
  return trimmed;
}

function normalizeAcceptanceLines(lines) {
  if (lines === undefined || lines === null) return [];
  if (!Array.isArray(lines)) throw new HttpError(400, 'acceptanceLines must be an array');
  if (lines.length > 20) throw new HttpError(400, 'acceptanceLines accepts at most 20 items');
  return lines.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HttpError(400, `acceptanceLines[${idx}] must be an object`);
    }
    const id = typeof entry.id === 'string' ? entry.id.trim().toUpperCase() : '';
    if (!LINE_ID_RE.test(id)) {
      throw new HttpError(400, `acceptanceLines[${idx}].id must match A1..A999`);
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text || text.length > 300 || hasControlChars(text) || looksLikeSecret(text)) {
      throw new HttpError(400, `acceptanceLines[${idx}].text must be 1-300 safe characters`);
    }
    const rawStatus =
      typeof entry.status === 'string' ? entry.status.trim().toLowerCase().replace('-', '_') : '';
    const status = ACCEPTANCE_LINE_STATUSES.includes(rawStatus) ? rawStatus : 'not_run';
    let evidence = null;
    if (entry.evidence !== undefined && entry.evidence !== null && entry.evidence !== '') {
      if (typeof entry.evidence !== 'string') {
        throw new HttpError(400, `acceptanceLines[${idx}].evidence must be a string`);
      }
      const ev = entry.evidence.trim();
      if (ev.length > 300 || hasControlChars(ev) || looksLikeSecret(ev)) {
        throw new HttpError(400, `acceptanceLines[${idx}].evidence contains disallowed content`);
      }
      evidence = ev;
    }
    return { id, text, status, evidence };
  });
}

function normalizeRoleSet(roles) {
  const out = new Set();
  const list = Array.isArray(roles) ? roles : typeof roles === 'string' && roles ? [roles] : [];
  for (const r of list) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const lower = r.trim().toLowerCase();
    out.add(lower);
    for (const seg of tokenGroupNames(lower)) out.add(seg.toLowerCase());
  }
  return out;
}

function mapRow(r) {
  if (!r) return null;
  const acceptedAt =
    r.accepted_at instanceof Date
      ? r.accepted_at.toISOString()
      : String(r.accepted_at ?? r.acceptedAt ?? '');
  const updatedAt =
    r.updated_at instanceof Date
      ? r.updated_at.toISOString()
      : String(r.updated_at ?? r.updatedAt ?? acceptedAt);
  const lines = Array.isArray(r.acceptance_lines ?? r.acceptanceLines)
    ? (r.acceptance_lines ?? r.acceptanceLines)
    : [];
  const status = (r.status || 'accepted') === 'voided' ? 'voided' : 'accepted';
  return {
    slug: String(r.slug),
    buildId: String(r.build_id ?? r.buildId),
    commitSha: String(r.commit_sha ?? r.commitSha),
    requester: String(r.requester ?? ''),
    acceptedBy: String(r.accepted_by ?? r.acceptedBy),
    verifiedVia: String(r.verified_via ?? r.verifiedVia),
    role: String(r.role),
    status,
    accepted: status === 'accepted',
    voidedByCommit: r.voided_by_commit ?? r.voidedByCommit ?? null,
    target: String(r.target ?? ''),
    acceptanceLines: lines,
    acceptedAt,
    updatedAt,
  };
}

/**
 * Evaluate a stored acceptance record against an optional current commit SHA.
 * A later commit SHA that changes content voids the stored acceptance (PL F9).
 */
export function evaluateAcceptance(
  record,
  { slug = '', buildId = '', currentCommitSha = null, contentChanged = true } = {},
) {
  const head = currentCommitSha
    ? normalizeCommitSha(currentCommitSha, { required: false, field: 'currentCommitSha' })
    : null;
  if (!record) {
    return {
      slug,
      buildId,
      commitSha: head,
      requester: null,
      acceptedBy: null,
      verifiedVia: null,
      role: null,
      status: 'pending',
      accepted: false,
      voidedByCommit: null,
      target: '',
      acceptanceLines: [],
      acceptedAt: null,
      updatedAt: null,
    };
  }
  const base = mapRow(record);
  if (base.status === 'voided') {
    return {
      ...base,
      accepted: false,
      status: 'voided',
      voidedByCommit: base.voidedByCommit || (head && head !== base.commitSha ? head : null),
    };
  }
  if (head && head !== base.commitSha && contentChanged !== false) {
    return {
      ...base,
      accepted: false,
      status: 'voided',
      voidedByCommit: head,
    };
  }
  return {
    ...base,
    accepted: true,
    status: 'accepted',
    voidedByCommit: null,
  };
}

/**
 * Pure authorization decision for PL F9: only the named `requester` or an
 * authorized `tenant_approver` may accept a build.
 */
export function decideBuildAcceptanceAuthority({
  email = '',
  sub = '',
  roles = [],
  requester = '',
  approvers = [],
  serviceAccount = false,
  operator = false,
} = {}) {
  if (serviceAccount) {
    return {
      ok: false,
      reason: 'service_account_forbidden',
      message: 'a service account cannot accept a build',
    };
  }
  if (operator) {
    return {
      ok: false,
      reason: 'operator_read_only',
      message: 'read-only operator sessions cannot accept a build',
    };
  }
  const normEmail = normalizeIdentity(email, 'email');
  const normSub = normalizeIdentity(sub, 'sub');
  const normRequester = normalizeIdentity(requester, 'requester');
  if (!normEmail && !normSub) {
    return {
      ok: false,
      reason: 'missing_identity',
      message: 'verified user identity is required to accept a build',
    };
  }
  if (
    normRequester &&
    ((normEmail && normEmail === normRequester) || (normSub && normSub === normRequester))
  ) {
    return {
      ok: true,
      role: 'requester',
      acceptedBy: normEmail || normSub,
    };
  }
  const roleSet = normalizeRoleSet(roles);
  const hasApproverRole = [...roleSet].some((r) => APPROVER_ROLES.has(r));
  const approverSet = new Set(
    (Array.isArray(approvers) ? approvers : [])
      .map((a) => {
        if (typeof a === 'string') return a.trim().toLowerCase();
        if (a && typeof a === 'object') {
          return String(a.identity || a.email || a.keycloakSub || '')
            .trim()
            .toLowerCase();
        }
        return '';
      })
      .filter(Boolean),
  );
  const inApproverList =
    (normEmail && approverSet.has(normEmail)) || (normSub && approverSet.has(normSub));
  if (hasApproverRole || inApproverList) {
    return {
      ok: true,
      role: 'tenant_approver',
      acceptedBy: normEmail || normSub,
    };
  }
  return {
    ok: false,
    reason: 'not_requester_or_approver',
    message: 'only the build requester or an authorized tenant approver may accept this build',
  };
}

export class MemoryBuildAcceptanceStore {
  constructor() {
    this.rows = new Map();
  }

  #key(slug, buildId) {
    return `${slug}\0${buildId}`;
  }

  async get(slug, buildId) {
    const row = this.rows.get(this.#key(slug, buildId));
    return row ? mapRow(row) : null;
  }

  async upsert(entry) {
    const saved = mapRow({ ...entry });
    this.rows.set(this.#key(saved.slug, saved.buildId), saved);
    return mapRow(saved);
  }

  async markVoided(slug, buildId, voidedByCommit, updatedAt) {
    const existing = this.rows.get(this.#key(slug, buildId));
    if (!existing) return null;
    if (existing.commitSha === voidedByCommit) return mapRow(existing);
    const next = mapRow({
      ...existing,
      status: 'voided',
      accepted: false,
      voidedByCommit,
      updatedAt,
    });
    this.rows.set(this.#key(slug, buildId), next);
    return mapRow(next);
  }

  async list(slug, { from = null, to = null, acceptedOnly = false, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const fromMs = from ? Date.parse(from instanceof Date ? from.toISOString() : from) : null;
    const toMs = to ? Date.parse(to instanceof Date ? to.toISOString() : to) : null;
    const out = [];
    for (const row of this.rows.values()) {
      if (row.slug !== slug) continue;
      if (acceptedOnly && row.status !== 'accepted') continue;
      const ms = Date.parse(row.acceptedAt);
      if (fromMs !== null && Number.isFinite(fromMs) && ms < fromMs) continue;
      if (toMs !== null && Number.isFinite(toMs) && ms > toMs) continue;
      out.push(mapRow(row));
    }
    return out.sort((a, b) => b.acceptedAt.localeCompare(a.acceptedAt)).slice(0, cap);
  }

  async listByBuildIds(slug, buildIds) {
    const ids = [
      ...new Set(
        (Array.isArray(buildIds) ? buildIds : [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ];
    if (ids.length === 0) return [];
    const out = [];
    if (slug) {
      for (const id of ids) {
        const row = this.rows.get(this.#key(slug, id));
        if (row) out.push(mapRow(row));
      }
      return out;
    }
    const idSet = new Set(ids);
    for (const row of this.rows.values()) {
      if (idSet.has(row.buildId)) out.push(mapRow(row));
    }
    return out;
  }
}

export class PgBuildAcceptanceStore {
  constructor(pool) {
    this.pool = pool;
  }

  async get(slug, buildId) {
    const { rows } = await this.pool.query(
      `SELECT slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
              status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at
         FROM build_acceptances
        WHERE slug = $1 AND build_id = $2`,
      [slug, buildId],
    );
    return mapRow(rows[0]);
  }

  async upsert(entry) {
    const { rows } = await this.pool.query(
      `INSERT INTO build_acceptances
         (slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
          status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'accepted', NULL, $8, $9::jsonb, $10, $11)
       ON CONFLICT (slug, build_id) DO UPDATE
          SET commit_sha = EXCLUDED.commit_sha,
              requester = EXCLUDED.requester,
              accepted_by = EXCLUDED.accepted_by,
              verified_via = EXCLUDED.verified_via,
              role = EXCLUDED.role,
              status = 'accepted',
              voided_by_commit = NULL,
              target = CASE WHEN EXCLUDED.target <> '' THEN EXCLUDED.target ELSE build_acceptances.target END,
              acceptance_lines = CASE
                WHEN jsonb_array_length(EXCLUDED.acceptance_lines) > 0 THEN EXCLUDED.acceptance_lines
                ELSE build_acceptances.acceptance_lines
              END,
              accepted_at = EXCLUDED.accepted_at,
              updated_at = EXCLUDED.updated_at
       RETURNING slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
                 status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at`,
      [
        entry.slug,
        entry.buildId,
        entry.commitSha,
        entry.requester,
        entry.acceptedBy,
        entry.verifiedVia,
        entry.role,
        entry.target || '',
        JSON.stringify(entry.acceptanceLines || []),
        entry.acceptedAt,
        entry.updatedAt || entry.acceptedAt,
      ],
    );
    return mapRow(rows[0]);
  }

  async markVoided(slug, buildId, voidedByCommit, updatedAt) {
    const { rows } = await this.pool.query(
      `UPDATE build_acceptances
          SET status = 'voided',
              voided_by_commit = $3,
              updated_at = $4
        WHERE slug = $1 AND build_id = $2 AND commit_sha <> $3
       RETURNING slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
                 status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at`,
      [slug, buildId, voidedByCommit, updatedAt],
    );
    return mapRow(rows[0]);
  }

  async list(slug, { from = null, to = null, acceptedOnly = false, limit = 200 } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    const args = [slug];
    let where = 'slug = $1';
    if (acceptedOnly) where += ` AND status = 'accepted'`;
    if (from) {
      args.push(from instanceof Date ? from : new Date(from));
      where += ` AND accepted_at >= $${args.length}`;
    }
    if (to) {
      args.push(to instanceof Date ? to : new Date(to));
      where += ` AND accepted_at <= $${args.length}`;
    }
    args.push(cap);
    const { rows } = await this.pool.query(
      `SELECT slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
              status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at
         FROM build_acceptances
        WHERE ${where}
        ORDER BY accepted_at DESC
        LIMIT $${args.length}`,
      args,
    );
    return rows.map(mapRow);
  }

  async listByBuildIds(slug, buildIds) {
    const ids = [
      ...new Set(
        (Array.isArray(buildIds) ? buildIds : [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ];
    if (ids.length === 0) return [];
    if (slug) {
      const { rows } = await this.pool.query(
        `SELECT slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
                status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at
           FROM build_acceptances
          WHERE slug = $1 AND build_id = ANY($2::text[])`,
        [slug, ids],
      );
      return rows.map(mapRow);
    }
    const { rows } = await this.pool.query(
      `SELECT slug, build_id, commit_sha, requester, accepted_by, verified_via, role,
              status, voided_by_commit, target, acceptance_lines, accepted_at, updated_at
         FROM build_acceptances
        WHERE build_id = ANY($1::text[])`,
      [ids],
    );
    return rows.map(mapRow);
  }
}

export class BuildAcceptance {
  constructor({
    pool = null,
    store = null,
    audit = null,
    pulseTokens = null,
    approversByTenant = {},
    lookupRequester = null,
    now = Date.now,
  } = {}) {
    this.pool = pool;
    this.store =
      store || (pool ? new PgBuildAcceptanceStore(pool) : new MemoryBuildAcceptanceStore());
    this.audit = audit;
    this.pulseTokens = pulseTokens;
    this.approversByTenant = approversByTenant || {};
    this.lookupRequester = typeof lookupRequester === 'function' ? lookupRequester : null;
    this.now = now;
  }

  /**
   * Stored acceptance requester wins. Otherwise use the runner/build record.
   * Request-body requester is never consulted.
   */
  async #serverRequester(slug, buildId, existing) {
    const stored = existing?.requester ? tryNormalizeIdentity(String(existing.requester)) : '';
    if (stored) return stored;
    const record = await this.#lookupBuildRecord(slug, buildId);
    const fromRunner = humanAcceptanceIdentity(record.requester);
    if (fromRunner) return fromRunner;
    const fromInitiator = humanAcceptanceIdentity(record.humanInitiator);
    if (fromInitiator) return fromInitiator;
    const fromParent = humanAcceptanceIdentity(record.parentRequester);
    if (fromParent) return fromParent;
    return '';
  }

  async #lookupBuildRecord(slug, buildId) {
    const empty = { requester: '', humanInitiator: '', parentRequester: '' };
    try {
      if (this.lookupRequester) {
        const found = await this.lookupRequester(slug, buildId);
        if (!found) return empty;
        if (typeof found === 'string') return { ...empty, requester: found };
        if (typeof found === 'object') {
          return {
            requester: typeof found.requester === 'string' ? found.requester : '',
            humanInitiator:
              typeof found.humanInitiator === 'string'
                ? found.humanInitiator
                : typeof found.originPrincipalEmail === 'string'
                  ? found.originPrincipalEmail
                  : '',
            parentRequester: typeof found.parentRequester === 'string' ? found.parentRequester : '',
          };
        }
        return empty;
      }
      if (!this.pool) return empty;
      const { rows } = await this.pool.query(
        `SELECT r.id, r.requester, r.parent_run_id AS "parentRunId",
                s.origin_principal_email AS "originPrincipalEmail"
           FROM runners r
           LEFT JOIN runner_terminal_subscriptions s
             ON s.runner_id = r.id AND s.slug = r.slug
          WHERE r.slug = $1 AND (r.build_id = $2 OR r.id = $2)
          ORDER BY r.created_at ASC
          LIMIT 1`,
        [slug, buildId],
      );
      const row = rows[0];
      if (!row) return empty;
      let humanInitiator = row.originPrincipalEmail || '';
      if (!humanInitiator && row.id) {
        try {
          const links = await this.pool.query(
            `SELECT principal_email AS "principalEmail"
               FROM delegated_work_links
              WHERE runner_id = $1 AND principal_email <> ''
              ORDER BY created_at ASC
              LIMIT 1`,
            [row.id],
          );
          humanInitiator = links.rows[0]?.principalEmail || '';
        } catch {
          humanInitiator = '';
        }
      }
      let parentRequester = '';
      if (row.parentRunId) {
        try {
          const parent = await this.pool.query(
            `SELECT requester FROM runners WHERE id = $1 AND slug = $2 LIMIT 1`,
            [row.parentRunId, slug],
          );
          parentRequester = parent.rows[0]?.requester || '';
        } catch {
          parentRequester = '';
        }
      }
      return {
        requester: row.requester || '',
        humanInitiator,
        parentRequester,
      };
    } catch {
      return empty;
    }
  }

  approversFor(slug) {
    const entry = this.approversByTenant?.[slug];
    if (Array.isArray(entry)) return entry;
    if (entry && Array.isArray(entry.publishers)) return entry.publishers;
    return [];
  }

  async #auditRefusal(slug, { buildId, commitSha, attemptedBy, verifiedVia, reason, actor }) {
    if (!this.audit) return;
    await this.audit.append({
      slug,
      event: BUILD_ACCEPTANCE_REFUSED_EVENT,
      actor: sanitizeAuditValue(actor || attemptedBy || 'unknown', 120),
      subject: `build:${buildId}`,
      data: {
        buildId,
        ...(commitSha ? { commitSha } : {}),
        attemptedBy: sanitizeAuditValue(attemptedBy || 'unknown', 160),
        verifiedVia: sanitizeAuditValue(verifiedVia || 'unknown', 40),
        reason: sanitizeAuditValue(reason || 'forbidden', 80),
      },
    });
  }

  async #resolveCaller(slug, body, principal) {
    if (!principal || typeof principal !== 'object') {
      throw new HttpError(401, 'authentication required');
    }
    if (principal.kind === 'human') {
      if (principal.binding !== 'hub' && principal.binding !== `tenant:${slug}`) {
        return {
          refused: true,
          reason: 'wrong_tenant_binding',
          message: 'human token is not bound to this tenant',
          attemptedBy: principal.email || principal.subject || 'unknown',
          verifiedVia: 'oidc_token',
        };
      }
      const claims = {
        preferred_username: principal.email || '',
        sub: principal.subject || '',
      };
      const roles = [];
      if (principal.role) roles.push(principal.role);
      if (Array.isArray(principal.groups)) roles.push(...principal.groups);
      return {
        refused: false,
        email: principal.email || '',
        sub: principal.subject || '',
        roles,
        verifiedVia: 'oidc_token',
        serviceAccount: isServiceAccountClaims(claims),
        operator: false,
      };
    }
    if (principal.kind === 'tenant' && principal.persona) {
      return {
        refused: true,
        reason: 'agent_forbidden',
        message: 'agents cannot accept a build; only the requester or a tenant approver may accept',
        attemptedBy: `tenant:${slug}/${principal.persona}`,
        verifiedVia: 'agent_token',
      };
    }
    if (principal.kind !== 'tenant' && principal.kind !== 'hub') {
      return {
        refused: true,
        reason: 'principal_forbidden',
        message: 'only a verified user session or Pulse relay may accept a build',
        attemptedBy: `${principal.kind}:${principal.persona || principal.slug || 'unknown'}`,
        verifiedVia: principal.kind,
      };
    }
    if (principal.kind === 'tenant' && principal.slug !== slug) {
      return {
        refused: true,
        reason: 'wrong_tenant_scope',
        message: 'token is not scoped to this tenant',
        attemptedBy: `tenant:${principal.slug}`,
        verifiedVia: 'tenant_token',
      };
    }

    // Relayed by Pulse (tenant token without x-axle-persona, or hub token).
    const rawIdToken =
      typeof body?.idToken === 'string' && body.idToken.trim() ? body.idToken.trim() : '';
    const rawAccessToken =
      typeof body?.accessToken === 'string' && body.accessToken.trim()
        ? body.accessToken.trim()
        : '';
    if (rawIdToken || rawAccessToken) {
      if (!this.pulseTokens) {
        throw new HttpError(503, 'Pulse token verification is not configured');
      }
      const verified = rawIdToken
        ? await this.pulseTokens.present(slug, rawIdToken, { allowHub: true })
        : await this.pulseTokens.signed(slug, rawAccessToken, {
            allowHub: true,
            label: 'access token',
            accessToken: true,
          });
      const claims = verified.claims || {};
      const spokeErr = spokeClaimMismatch(claims.spoke, slug);
      if (spokeErr) {
        return {
          refused: true,
          reason: 'spoke_claim_mismatch',
          message: spokeErr,
          attemptedBy: claims.email || claims.sub || 'unknown',
          verifiedVia: rawIdToken ? 'pulse_id_token' : 'pulse_session',
        };
      }
      if (claims.email && claims.email_verified === false) {
        return {
          refused: true,
          reason: 'email_not_verified',
          message: 'the user email is not verified',
          attemptedBy: claims.sub || 'unknown',
          verifiedVia: rawIdToken ? 'pulse_id_token' : 'pulse_session',
        };
      }
      return {
        refused: false,
        email: typeof claims.email === 'string' ? claims.email : '',
        sub: typeof claims.sub === 'string' ? claims.sub : '',
        roles: tokenGroupNames(claims.groups),
        verifiedVia: rawIdToken ? 'pulse_id_token' : 'pulse_session',
        serviceAccount: isServiceAccountClaims(claims),
        operator: false,
      };
    }

    const actorObj =
      body?.actor && typeof body.actor === 'object' && !Array.isArray(body.actor)
        ? body.actor
        : null;
    const verifiedVia =
      typeof (actorObj?.verifiedVia ?? body?.verifiedVia) === 'string'
        ? String(actorObj?.verifiedVia ?? body?.verifiedVia).trim()
        : 'pulse_session';
    if (!VERIFIED_VIA_VALUES.includes(verifiedVia)) {
      throw new HttpError(400, `verifiedVia must be one of ${VERIFIED_VIA_VALUES.join(', ')}`);
    }
    const email =
      typeof (actorObj?.email ?? body?.acceptedBy) === 'string'
        ? String(actorObj?.email ?? body?.acceptedBy).trim()
        : '';
    const sub =
      typeof (actorObj?.sub ?? body?.sub) === 'string'
        ? String(actorObj?.sub ?? body?.sub).trim()
        : '';
    const roles = actorObj?.roles ?? body?.roles ?? [];
    const operator = actorObj?.operator === true || body?.operator === true;
    const serviceAccount =
      isServiceAccountClaims({ preferred_username: email, sub }) ||
      actorObj?.serviceAccount === true;
    return {
      refused: false,
      email,
      sub,
      roles,
      verifiedVia,
      serviceAccount,
      operator,
    };
  }

  /**
   * Record a verified build acceptance bound to `commitSha` (PL F9, Q5(c)).
   */
  async accept(slug, buildId, body, principal) {
    const cleanBuildId = normalizeBuildId(buildId);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const commitSha = normalizeCommitSha(body.commitSha ?? body.sha, {
      required: true,
      field: 'commitSha',
    });
    const existing = await this.store.get(slug, cleanBuildId);
    // Ignore body.requester. A stored requester is never overwritten.
    const requester = await this.#serverRequester(slug, cleanBuildId, existing);
    const target = normalizeTarget(body.target);
    const acceptanceLines = normalizeAcceptanceLines(body.acceptanceLines);

    const caller = await this.#resolveCaller(slug, body, principal);
    if (caller.refused) {
      await this.#auditRefusal(slug, {
        buildId: cleanBuildId,
        commitSha,
        attemptedBy: caller.attemptedBy,
        verifiedVia: caller.verifiedVia,
        reason: caller.reason,
        actor: caller.attemptedBy,
      });
      throw new HttpError(403, caller.message);
    }

    if (!requester) {
      const approverOnly = decideBuildAcceptanceAuthority({
        email: caller.email,
        sub: caller.sub,
        roles: caller.roles,
        requester: '',
        approvers: this.approversFor(slug),
        serviceAccount: caller.serviceAccount,
        operator: caller.operator,
      });
      if (!approverOnly.ok) {
        const attemptedBy = caller.email || caller.sub || 'unknown';
        await this.#auditRefusal(slug, {
          buildId: cleanBuildId,
          commitSha,
          attemptedBy,
          verifiedVia: caller.verifiedVia,
          reason: 'requester_unknown',
          actor: attemptedBy,
        });
        throw new HttpError(403, 'build requester is unknown');
      }
    }

    const decision = decideBuildAcceptanceAuthority({
      email: caller.email,
      sub: caller.sub,
      roles: caller.roles,
      requester,
      approvers: this.approversFor(slug),
      serviceAccount: caller.serviceAccount,
      operator: caller.operator,
    });
    if (!decision.ok) {
      const attemptedBy = caller.email || caller.sub || 'unknown';
      await this.#auditRefusal(slug, {
        buildId: cleanBuildId,
        commitSha,
        attemptedBy,
        verifiedVia: caller.verifiedVia,
        reason: decision.reason,
        actor: attemptedBy,
      });
      throw new HttpError(403, decision.message);
    }

    const nowIso = new Date(this.now()).toISOString();
    const saved = await this.store.upsert({
      slug,
      buildId: cleanBuildId,
      commitSha,
      requester,
      acceptedBy: decision.acceptedBy,
      verifiedVia: caller.verifiedVia,
      role: decision.role,
      target,
      acceptanceLines,
      acceptedAt: nowIso,
      updatedAt: nowIso,
    });

    if (this.audit) {
      await this.audit.append({
        slug,
        event: BUILD_ACCEPTED_EVENT,
        actor: `human:${sanitizeAuditValue(saved.acceptedBy, 120)}`,
        subject: `build:${cleanBuildId}`,
        data: {
          buildId: cleanBuildId,
          commitSha: saved.commitSha,
          acceptedBy: sanitizeAuditValue(saved.acceptedBy, 160),
          verifiedVia: saved.verifiedVia,
          role: saved.role,
          requester: sanitizeAuditValue(saved.requester, 160),
          ...(saved.target ? { target: saved.target } : {}),
        },
      });
    }

    return evaluateAcceptance(saved, { slug, buildId: cleanBuildId });
  }

  /**
   * Read the current acceptance status for a build, optionally comparing against
   * `currentCommitSha` / `headSha`. A different commit SHA voids the acceptance.
   */
  async get(slug, buildId, { currentCommitSha = null, contentChanged = true } = {}) {
    const cleanBuildId = normalizeBuildId(buildId);
    const head = currentCommitSha
      ? normalizeCommitSha(currentCommitSha, { required: false, field: 'currentCommitSha' })
      : null;
    const record = await this.store.get(slug, cleanBuildId);
    const evaluated = evaluateAcceptance(record, {
      slug,
      buildId: cleanBuildId,
      currentCommitSha: head,
      contentChanged,
    });
    if (!evaluated.requester) {
      const requester = await this.#serverRequester(slug, cleanBuildId, record);
      if (requester) evaluated.requester = requester;
    }
    return evaluated;
  }

  /**
   * Explicitly persist a voiding transition when a later content-changing commit
   * lands on the build after acceptance.
   */
  async voidForCommit(
    slug,
    buildId,
    newCommitSha,
    { contentChanged = true, actor = 'system' } = {},
  ) {
    const cleanBuildId = normalizeBuildId(buildId);
    const nextSha = normalizeCommitSha(newCommitSha, { required: true, field: 'commitSha' });
    const existing = await this.store.get(slug, cleanBuildId);
    if (!existing)
      return evaluateAcceptance(null, { slug, buildId: cleanBuildId, currentCommitSha: nextSha });
    if (contentChanged === false || existing.commitSha === nextSha) {
      return evaluateAcceptance(existing, { slug, buildId: cleanBuildId });
    }
    const nowIso = new Date(this.now()).toISOString();
    const voided = await this.store.markVoided(slug, cleanBuildId, nextSha, nowIso);
    if (voided && this.audit) {
      await this.audit.append({
        slug,
        event: BUILD_ACCEPTANCE_VOIDED_EVENT,
        actor: sanitizeAuditValue(actor, 120),
        subject: `build:${cleanBuildId}`,
        data: {
          buildId: cleanBuildId,
          previousCommitSha: existing.commitSha,
          voidedByCommit: nextSha,
        },
      });
    }
    return evaluateAcceptance(voided || existing, {
      slug,
      buildId: cleanBuildId,
      currentCommitSha: nextSha,
      contentChanged,
    });
  }

  async list(slug, opts = {}) {
    return this.store.list(slug, opts);
  }

  /**
   * Batch-load acceptance records for a set of build IDs without N+1 queries (L305).
   * When `slug` is provided, strictly scopes to that tenant; when omitted (hub-wide
   * report), returns matching rows tagged with their owning `slug` so callers join by
   * `(slug, buildId)`.
   */
  async listByBuildIds(slug, buildIds) {
    const ids = [
      ...new Set(
        (Array.isArray(buildIds) ? buildIds : [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ];
    if (ids.length === 0) return [];
    if (typeof this.store?.listByBuildIds === 'function') {
      return this.store.listByBuildIds(slug || null, ids);
    }
    if (slug && typeof this.store?.get === 'function') {
      const rows = await Promise.all(ids.map((id) => this.store.get(slug, id)));
      return rows.filter(Boolean);
    }
    return [];
  }

  async listForBuilds({ slug = null, buildIds = [] } = {}) {
    return this.listByBuildIds(slug, buildIds);
  }
}
