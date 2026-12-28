// Bounded platform-issue decision route for the named product persona (issue #1665).
//
// Uses a dedicated GitHub App (Issues read/write, Metadata read, installed on the platform
// repository only). Only this module holds that GitHubClient; general repo routes never see it.
//
// When `tenant` or `persona` is unset, the route is off (403). Any caller other than that named
// tenant + persona is refused with 403 and audited. Writes carry an idempotency key, post one
// redacted decision comment with an attribution footer in the same call, enforce a configurable
// UTC daily cap (default 30), and write an audit row on both the spoke and the platform hub.

import { actorOf, sha256Hex } from './auth.js';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';
import { chainLock, SPOKE_ISSUE_DEFAULT_REPO, utcDayStartMs } from './spoke-issue-contract.js';

export const PRODUCT_DECISION_DEFAULT_DAILY_CAP = 30;
export const PRIORITY_LABELS = Object.freeze([
  'priority/P0',
  'priority/P1',
  'priority/P2',
  'priority/P3',
]);
export const KIND_LABELS = Object.freeze(['feature', 'bug', 'deploy-support']);
const ALLOWED_BODY_KEYS = new Set([
  'idempotencyKey',
  'accepted',
  'needsTriage',
  'priority',
  'kind',
  'milestone',
  'comment',
  'closeReason',
]);
const MAX_COMMENT_CHARS = 2000;
const MAX_CLOSE_REASON_CHARS = 500;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function validateNumber(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1)
    throw new HttpError(400, 'issue number must be a positive integer');
  return n;
}

function validateIdempotencyKey(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new HttpError(400, 'idempotencyKey is required');
  if (!IDEMPOTENCY_KEY_RE.test(s)) {
    throw new HttpError(400, 'idempotencyKey must be 1..128 characters of [A-Za-z0-9._:-]');
  }
  return s;
}

function validateDecisionBody(body, expectedRepo) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  if (Object.hasOwn(body, 'repo') && String(body.repo || '').trim() !== expectedRepo) {
    throw new HttpError(403, 'other repositories cannot be modified through this route');
  }
  if (Object.hasOwn(body, 'labels')) {
    throw new HttpError(
      403,
      'arbitrary labels are refused; use accepted, needsTriage, priority, or kind',
    );
  }
  if (Object.hasOwn(body, 'title') || Object.hasOwn(body, 'body')) {
    throw new HttpError(403, 'editing issue text is not allowed');
  }
  if (Object.hasOwn(body, 'state')) {
    throw new HttpError(403, 'reopening or setting arbitrary issue state is not allowed');
  }
  if (Object.hasOwn(body, 'locked') || Object.hasOwn(body, 'lock')) {
    throw new HttpError(403, 'locking issues is not allowed');
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      throw new HttpError(400, `unsupported field: ${key}`);
    }
  }
  if (body.accepted !== undefined && typeof body.accepted !== 'boolean') {
    throw new HttpError(400, 'accepted must be a boolean');
  }
  if (body.needsTriage !== undefined && typeof body.needsTriage !== 'boolean') {
    throw new HttpError(400, 'needsTriage must be a boolean');
  }
  if (body.priority !== undefined && !PRIORITY_LABELS.includes(body.priority)) {
    throw new HttpError(403, `priority must be one of ${PRIORITY_LABELS.join(', ')}`);
  }
  if (body.kind !== undefined && !KIND_LABELS.includes(body.kind)) {
    throw new HttpError(403, `kind must be one of ${KIND_LABELS.join(', ')}`);
  }
  if (body.milestone !== undefined && body.milestone !== null) {
    if (!Number.isInteger(body.milestone) || body.milestone < 1) {
      throw new HttpError(400, 'milestone must be a positive integer or null');
    }
  }
  let comment = '';
  if (body.comment !== undefined) {
    if (typeof body.comment !== 'string') throw new HttpError(400, 'comment must be a string');
    comment = body.comment.trim();
    if (comment.length > MAX_COMMENT_CHARS) {
      throw new HttpError(400, `comment exceeds ${MAX_COMMENT_CHARS} characters`);
    }
  }
  let closeReason = '';
  if (body.closeReason !== undefined) {
    if (typeof body.closeReason !== 'string')
      throw new HttpError(400, 'closeReason must be a string');
    closeReason = body.closeReason.trim();
    if (!closeReason) throw new HttpError(400, 'closeReason must not be empty');
    if (closeReason.length > MAX_CLOSE_REASON_CHARS) {
      throw new HttpError(400, `closeReason exceeds ${MAX_CLOSE_REASON_CHARS} characters`);
    }
  }

  const hasAction =
    body.accepted !== undefined ||
    body.needsTriage !== undefined ||
    body.priority !== undefined ||
    body.kind !== undefined ||
    body.milestone !== undefined ||
    Boolean(comment) ||
    Boolean(closeReason);
  if (!hasAction) {
    throw new HttpError(
      400,
      'decision must include at least one label, milestone, comment, or closeReason',
    );
  }

  return {
    accepted: body.accepted,
    needsTriage: body.needsTriage,
    priority: body.priority,
    kind: body.kind,
    milestone: body.milestone,
    comment,
    closeReason,
  };
}

export class ProductIssueDecisions {
  /**
   * @param {object} o
   * @param {object|null} o.github Dedicated GitHubClient for the product decision App
   * @param {object} o.audit AuditStream
   * @param {object} o.tenants Tenant store (mustExist)
   * @param {object} o.config { org, repo, hubSlug, tenant, persona, dailyCap }
   */
  constructor({ github = null, audit, tenants, config = {} }) {
    this.github = github;
    this.audit = audit;
    this.tenants = tenants;
    this.cfg = {
      org: '',
      repo: SPOKE_ISSUE_DEFAULT_REPO,
      hubSlug: 'hub',
      tenant: '',
      persona: '',
      dailyCap: PRODUCT_DECISION_DEFAULT_DAILY_CAP,
      ...config,
    };
    this.locks = new Map();
    this.idempotencyCache = new Map();
  }

  get fullRepo() {
    const r = String(this.cfg.repo || SPOKE_ISSUE_DEFAULT_REPO).trim();
    if (r.includes('/')) return r;
    return this.cfg.org ? `${this.cfg.org}/${r}` : r;
  }

  get configuredCaller() {
    const tenant = String(this.cfg.tenant || '')
      .trim()
      .toLowerCase();
    const persona = String(this.cfg.persona || '')
      .trim()
      .toLowerCase();
    return tenant && persona ? { tenant, persona } : null;
  }

  async recordRefusal({ slug, principal, op, number, reason }) {
    if (!this.audit?.append) return;
    const actor = principal ? actorOf(principal) : `tenant:${slug}`;
    const subject = `${this.fullRepo}#${number}`;
    const data = {
      op,
      slug,
      persona: principal?.persona || null,
      repo: this.fullRepo,
      number,
      reason,
    };
    await this.audit.append({ slug, event: 'repo.write.refused', actor, subject, data });
    if (slug !== this.cfg.hubSlug) {
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'repo.write.refused',
        actor,
        subject,
        data,
      });
    }
  }

  async requireAuthorizedCaller({ slug, principal, op, number }) {
    const allowed = this.configuredCaller;
    if (!allowed) {
      await this.recordRefusal({
        slug,
        principal,
        op,
        number,
        reason: 'product issue decisions are disabled (PRODUCT_DECISION_TENANT/PERSONA unset)',
      });
      throw new HttpError(403, 'product issue decisions are not enabled');
    }
    const callerSlug = String(slug || '')
      .trim()
      .toLowerCase();
    const principalSlug = String(principal?.slug || '')
      .trim()
      .toLowerCase();
    const callerPersona = String(principal?.persona || '')
      .trim()
      .toLowerCase();
    const ok =
      principal?.kind === 'tenant' &&
      principalSlug === allowed.tenant &&
      callerSlug === allowed.tenant &&
      callerPersona === allowed.persona;
    if (!ok) {
      await this.recordRefusal({
        slug,
        principal,
        op,
        number,
        reason: 'caller is not the configured product persona',
      });
      throw new HttpError(403, 'caller is not authorized for product issue decisions');
    }
    return allowed;
  }

  requireGitHub() {
    if (!this.github) {
      throw new HttpError(503, 'product decision GitHub App is not configured');
    }
  }

  async findIdempotent(callerKey, idempotencyKey) {
    const cacheKey = `${callerKey}:${idempotencyKey}`;
    if (this.idempotencyCache.has(cacheKey)) {
      return this.idempotencyCache.get(cacheKey);
    }
    if (typeof this.audit?.list === 'function') {
      const rows = await this.audit.list(this.cfg.hubSlug, {
        event: 'repo.write',
        limit: 1000,
      });
      const hit = (rows || []).find(
        (r) =>
          r.data?.op === 'product-issue-decision' &&
          r.data?.caller === callerKey &&
          r.data?.idempotencyKey === idempotencyKey,
      );
      if (hit?.data?.requestHash && hit?.data?.response) {
        const entry = { requestHash: hit.data.requestHash, response: hit.data.response };
        this.idempotencyCache.set(cacheKey, entry);
        return entry;
      }
    }
    return null;
  }

  /** Apply a bounded product decision on an open platform issue. */
  async decide({ slug, number, body, idempotencyKey: headerKey, principal }) {
    const n = validateNumber(number);
    await this.tenants.mustExist(slug);
    const { tenant, persona } = await this.requireAuthorizedCaller({
      slug,
      principal,
      op: 'product-issue-decision',
      number: n,
    });
    this.requireGitHub();

    const rawKey = headerKey || body?.idempotencyKey;
    const idempotencyKey = validateIdempotencyKey(rawKey);
    const repo = this.fullRepo;
    const decision = validateDecisionBody(body, repo);

    const requestHash = sha256Hex(
      JSON.stringify({
        repo,
        number: n,
        accepted: decision.accepted ?? null,
        needsTriage: decision.needsTriage ?? null,
        priority: decision.priority ?? null,
        kind: decision.kind ?? null,
        milestone: decision.milestone === undefined ? undefined : decision.milestone,
        comment: decision.comment,
        closeReason: decision.closeReason,
      }),
    );

    const callerKey = `${tenant}/${persona}`;
    return chainLock(this.locks, callerKey, async () => {
      const existing = await this.findIdempotent(callerKey, idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new HttpError(409, 'idempotencyKey already used with a different decision payload');
        }
        return { ...existing.response, replayed: true };
      }

      const cap = Math.max(1, Number(this.cfg.dailyCap) || PRODUCT_DECISION_DEFAULT_DAILY_CAP);
      let usedToday = 0;
      if (typeof this.audit?.countIssueFilings === 'function') {
        usedToday = await this.audit.countIssueFilings(
          this.cfg.hubSlug,
          callerKey,
          utcDayStartMs(),
          ['product-issue-decision'],
        );
      }
      if (usedToday >= cap) {
        throw new HttpError(
          429,
          `product persona ${callerKey} reached daily cap of ${cap} issue decisions`,
        );
      }

      const issue = await this.github.getIssue(repo, n);
      if (issue.pullRequest) {
        throw new HttpError(403, 'pull requests cannot be modified through this route');
      }
      if (issue.state !== 'open') {
        throw new HttpError(403, 'closed issues cannot be modified through this route');
      }

      const currentLabels = new Set(issue.labels || []);
      const labelsToAdd = [];
      const labelsToRemove = [];
      const changes = [];

      if (decision.accepted === true && !currentLabels.has('accepted')) {
        labelsToAdd.push('accepted');
        changes.push('accepted: added');
      } else if (decision.accepted === false && currentLabels.has('accepted')) {
        labelsToRemove.push('accepted');
        changes.push('accepted: removed');
      }

      if (decision.needsTriage === true && !currentLabels.has('needs-triage')) {
        labelsToAdd.push('needs-triage');
        changes.push('needs-triage: added');
      } else if (decision.needsTriage === false && currentLabels.has('needs-triage')) {
        labelsToRemove.push('needs-triage');
        changes.push('needs-triage: removed');
      }

      if (decision.priority) {
        for (const p of PRIORITY_LABELS) {
          if (p !== decision.priority && currentLabels.has(p)) {
            labelsToRemove.push(p);
          }
        }
        if (!currentLabels.has(decision.priority)) {
          labelsToAdd.push(decision.priority);
        }
        changes.push(`priority: ${decision.priority}`);
      }

      if (decision.kind) {
        for (const k of KIND_LABELS) {
          if (k !== decision.kind && currentLabels.has(k)) {
            labelsToRemove.push(k);
          }
        }
        if (!currentLabels.has(decision.kind)) {
          labelsToAdd.push(decision.kind);
        }
        changes.push(`kind: ${decision.kind}`);
      }

      for (const label of labelsToRemove) {
        await this.github.removeIssueLabel(repo, n, label);
      }
      if (labelsToAdd.length) {
        await this.github.addIssueLabels(repo, n, labelsToAdd);
      }

      const issuePatch = {};
      if (decision.milestone !== undefined) {
        issuePatch.milestone = decision.milestone;
        changes.push(
          decision.milestone === null ? 'milestone: cleared' : `milestone: #${decision.milestone}`,
        );
      }

      let redactions = 0;
      let redactedReason = '';
      if (decision.closeReason) {
        const redReason = redactSecrets(decision.closeReason);
        redactions += redReason.total;
        redactedReason = redReason.text;
        issuePatch.state = 'closed';
        issuePatch.state_reason = 'not_planned';
        changes.push(`close: not_planned (${redactedReason})`);
      }

      if (Object.keys(issuePatch).length) {
        await this.github.updateIssue(repo, n, issuePatch);
      }

      let redactedComment = '';
      if (decision.comment) {
        const redComment = redactSecrets(decision.comment);
        redactions += redComment.total;
        redactedComment = redComment.text;
      }

      const lines = [];
      if (changes.length) {
        lines.push(...changes.map((c) => `- ${c}`));
      }
      if (redactedComment) {
        if (lines.length) lines.push('');
        lines.push(redactedComment);
      }
      if (!lines.length) {
        lines.push('- no changes applied');
      }
      lines.push('', `— product decision by ${persona} (spoke ${tenant})`);
      const posted = await this.github.createIssueComment(repo, n, lines.join('\n'));

      const response = {
        repo,
        number: n,
        changes,
        commentId: posted.id,
        commentUrl: posted.url,
        redactions,
        remainingToday: Math.max(0, cap - usedToday - 1),
        replayed: false,
      };

      this.idempotencyCache.set(`${callerKey}:${idempotencyKey}`, { requestHash, response });

      if (this.audit?.append) {
        const actor = actorOf(principal);
        const subject = `${repo}#${n}`;
        const data = {
          op: 'product-issue-decision',
          caller: callerKey,
          slug: tenant,
          persona,
          repo,
          number: n,
          idempotencyKey,
          requestHash,
          changes,
          redactions,
          response,
        };
        await this.audit.append({ slug: tenant, event: 'repo.write', actor, subject, data });
        if (tenant !== this.cfg.hubSlug) {
          await this.audit.append({
            slug: this.cfg.hubSlug,
            event: 'repo.write',
            actor,
            subject,
            data,
          });
        }
      }

      return response;
    });
  }
}
