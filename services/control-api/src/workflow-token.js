// Scoped GitHub Actions OIDC -> GitHub App installation token exchange (#2052).
// Allows an explicitly allowlisted workflow (e.g. a pack manifest regen job) running on a
// same-repository pull_request branch to push a generated commit using a single-repo,
// contents:write-only App installation token so GitHub triggers normal CI runs instead of
// action_required runs caused by GITHUB_TOKEN pushes.
//
// Security invariants (default-off, fail closed):
// - Separate OIDC audience from release intake (DEFAULT_WORKFLOW_TOKEN_AUDIENCE).
// - Empty grant list by default refuses every request.
// - Exact owner/repo validation against the App installation owner; rejects wildcards and forks.
// - Workflow file at job_workflow_sha must be a regular blob <= maxWorkflowBytes and byte-identical
//   to the file on the repository default branch (fails closed on any GitHub API error).
// - Refuses default-branch head_ref targets; matches explicit ref-prefix patterns only.
// - Per-(repository, run_id, run_attempt) mint cap within a bounded replay window.
// - Audits every mint and refusal without ever recording the OIDC JWT or minted token.

import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from './http.js';

export const DEFAULT_WORKFLOW_TOKEN_AUDIENCE = 'axle-workflow-token';
export const DEFAULT_MAX_WORKFLOW_BYTES = 256 * 1024;
export const DEFAULT_MAX_MINTS_PER_RUN_ATTEMPT = 4;
export const DEFAULT_REPLAY_WINDOW_MS = 60 * 60 * 1000;

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const WORKFLOW_PATH_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const HEAD_REF_PATTERN_RE = /^[A-Za-z0-9._/-]+\*?$/;
const SHA40_RE = /^[0-9a-fA-F]{40}$/;

function isSafeRepo(repo) {
  if (!REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') {
    return false;
  }
  return !owner.includes('..') && !name.includes('..');
}

function isSafeWorkflowPath(p) {
  if (!WORKFLOW_PATH_RE.test(p)) return false;
  return !p.includes('..');
}

function isSafeHeadRefPattern(pat) {
  if (typeof pat !== 'string' || !pat || !HEAD_REF_PATTERN_RE.test(pat)) return false;
  if (pat.includes('..') || pat.startsWith('refs/')) return false;
  const prefix = pat.endsWith('*') ? pat.slice(0, -1) : pat;
  // Reject bare '*' or empty prefix.
  if (!prefix) return false;
  return true;
}

function matchHeadRef(headRef, patterns) {
  for (const pat of patterns) {
    if (pat.endsWith('*')) {
      if (headRef.startsWith(pat.slice(0, -1))) return true;
    } else if (headRef === pat) {
      return true;
    }
  }
  return false;
}

function validatePermissions(perms) {
  if (perms === undefined) return Object.freeze({ contents: 'write' });
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) {
    throw new Error('workflow token grant permissions must be an object');
  }
  const keys = Object.keys(perms);
  if (keys.length !== 1 || keys[0] !== 'contents' || perms.contents !== 'write') {
    throw new Error('workflow token grant permissions must be {"contents":"write"} only');
  }
  return Object.freeze({ contents: 'write' });
}

/** Parse and validate GITHUB_WORKFLOW_TOKEN_GRANTS (JSON string or array). */
export function parseWorkflowTokenGrants(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    list = JSON.parse(trimmed);
  }
  if (!Array.isArray(list)) {
    throw new Error('GITHUB_WORKFLOW_TOKEN_GRANTS must be a JSON array');
  }
  return list.map((entry, idx) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`workflow token grant[${idx}] must be an object`);
    }
    const repository = String(entry.repository || '').trim();
    if (!isSafeRepo(repository)) {
      throw new Error(`workflow token grant[${idx}].repository must be an exact owner/repo`);
    }
    const workflow = String(entry.workflow || '').trim();
    if (!isSafeWorkflowPath(workflow)) {
      throw new Error(
        `workflow token grant[${idx}].workflow must be .github/workflows/<file>.yml|yaml`,
      );
    }
    const event = String(entry.event || 'pull_request').trim();
    if (!event || !/^[a-z0-9_]+$/.test(event)) {
      throw new Error(`workflow token grant[${idx}].event is invalid`);
    }
    const headRefPatterns = Array.isArray(entry.headRefPatterns)
      ? entry.headRefPatterns.map((p) => String(p || '').trim())
      : [];
    if (!headRefPatterns.length || !headRefPatterns.every(isSafeHeadRefPattern)) {
      throw new Error(
        `workflow token grant[${idx}].headRefPatterns must be non-empty prefix patterns`,
      );
    }
    const permissions = validatePermissions(entry.permissions);
    return Object.freeze({
      repository,
      workflow,
      event,
      headRefPatterns: Object.freeze(headRefPatterns),
      permissions,
    });
  });
}

/**
 * Parse a GitHub Actions `job_workflow_ref` claim of the strict shape:
 * `<owner>/<repo>/.github/workflows/<file>.ya?ml@<ref>`.
 */
export function parseJobWorkflowRef(raw) {
  const s = String(raw || '').trim();
  const at = s.indexOf('@');
  if (at <= 0 || at === s.length - 1 || s.indexOf('@', at + 1) !== -1) return null;
  const fullPath = s.slice(0, at);
  const ref = s.slice(at + 1);
  if (!ref || ref.includes('..')) return null;
  const parts = fullPath.split('/');
  if (parts.length !== 5) return null;
  const repository = `${parts[0]}/${parts[1]}`;
  const workflow = `${parts[2]}/${parts[3]}/${parts[4]}`;
  if (!isSafeRepo(repository) || !isSafeWorkflowPath(workflow)) return null;
  return { repository, workflow, ref };
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export class WorkflowTokenBroker {
  constructor({
    github = null,
    audit = null,
    pool = null,
    grants = [],
    installationOwner = '',
    maxWorkflowBytes = DEFAULT_MAX_WORKFLOW_BYTES,
    maxMintsPerRunAttempt = DEFAULT_MAX_MINTS_PER_RUN_ATTEMPT,
    replayWindowMs = DEFAULT_REPLAY_WINDOW_MS,
    now = Date.now,
  } = {}) {
    this.github = github;
    this.audit = audit;
    this.pool = pool;
    this.grants = Array.isArray(grants) ? grants : [];
    this.installationOwner = String(installationOwner || '').trim();
    this.maxWorkflowBytes = maxWorkflowBytes;
    this.maxMintsPerRunAttempt = maxMintsPerRunAttempt;
    this.replayWindowMs = replayWindowMs;
    this.now = now;
    this._mints = new Map(); // key -> number[] timestamps
  }

  _pruneMints(nowMs) {
    const cutoff = nowMs - this.replayWindowMs;
    for (const [key, times] of this._mints.entries()) {
      const fresh = times.filter((t) => t > cutoff);
      if (fresh.length) this._mints.set(key, fresh);
      else this._mints.delete(key);
    }
  }

  async _audit(event, { actor, subject, data }) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: 'hub',
      event,
      actor,
      subject,
      data,
    });
  }

  async _refuse(status, reason, ctx) {
    await this._audit('workflow_token.refused', {
      actor: `github-actions:${ctx.repository || 'unknown'}`,
      subject: ctx.workflow ? `${ctx.repository}@${ctx.workflow}` : ctx.repository || 'unknown',
      data: {
        repository: ctx.repository || '',
        workflow: ctx.workflow || '',
        runId: ctx.runId || '',
        runAttempt: ctx.runAttempt || '',
        headRef: ctx.headRef || '',
        sha: ctx.sha || '',
        jobWorkflowSha: ctx.jobWorkflowSha || '',
        eventName: ctx.eventName || '',
        reason,
      },
    });
    throw new HttpError(status, `workflow token refused: ${reason}`);
  }

  async _reserveMintSlot({
    rateKey,
    nowMs,
    repository,
    workflow,
    runId,
    runAttempt,
    headRef,
    sha,
    jobWorkflowSha,
    eventName,
    ctx,
  }) {
    if (typeof this.pool?.connect === 'function') {
      const client = await this.pool.connect();
      let inTx = false;
      try {
        await client.query('BEGIN');
        inTx = true;
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [rateKey]);
        const res = await client.query(
          `SELECT COUNT(*)::int AS n
           FROM audit_events
           WHERE slug = 'hub'
             AND event = 'workflow_token.reserved'
             AND ts >= $1
             AND data->>'repository' = $2
             AND data->>'runId' = $3
             AND data->>'runAttempt' = $4`,
          [new Date(nowMs - this.replayWindowMs), repository, runId, runAttempt],
        );
        const count = Number(res?.rows?.[0]?.n ?? 0);
        if (count >= this.maxMintsPerRunAttempt) {
          await client.query('ROLLBACK');
          inTx = false;
          await this._refuse(429, 'mint_rate_limit_exceeded', ctx);
        }
        const data = {
          repository,
          workflow,
          runId,
          runAttempt,
          headRef,
          sha,
          jobWorkflowSha,
          eventName,
        };
        if (this.audit?.append) {
          await this.audit.append(
            {
              slug: 'hub',
              event: 'workflow_token.reserved',
              actor: `github-actions:${repository}`,
              subject: `${repository}@${workflow}`,
              data,
            },
            client,
          );
        } else {
          await client.query(
            `INSERT INTO audit_events (id, slug, ts, event, actor, subject, data, object_uri)
             VALUES ($1, 'hub', $2, 'workflow_token.reserved', $3, $4, $5, NULL)`,
            [
              randomUUID(),
              new Date(nowMs),
              `github-actions:${repository}`,
              `${repository}@${workflow}`,
              JSON.stringify(data),
            ],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        if (inTx) await client.query('ROLLBACK').catch(() => {});
        if (err instanceof HttpError) throw err;
        await this._refuse(503, 'mint_rate_limit_check_failed', ctx);
      } finally {
        client.release?.();
      }
      return;
    }

    // Fallback when pool.connect is unavailable (e.g., query-only test fake or in-memory test).
    this._pruneMints(nowMs);
    const prev = this._mints.get(rateKey) || [];
    let dbCount = 0;
    if (typeof this.pool?.query === 'function') {
      try {
        const res = await this.pool.query(
          `SELECT COUNT(*)::int AS n
           FROM audit_events
           WHERE slug = 'hub'
             AND event = 'workflow_token.reserved'
             AND ts >= $1
             AND data->>'repository' = $2
             AND data->>'runId' = $3
             AND data->>'runAttempt' = $4`,
          [new Date(nowMs - this.replayWindowMs), repository, runId, runAttempt],
        );
        dbCount = Number(res?.rows?.[0]?.n ?? 0);
      } catch {
        await this._refuse(503, 'mint_rate_limit_check_failed', ctx);
      }
    }
    if (Math.max(dbCount, prev.length) >= this.maxMintsPerRunAttempt) {
      await this._refuse(429, 'mint_rate_limit_exceeded', ctx);
    }
    if (typeof this.pool?.query === 'function') {
      await this._audit('workflow_token.reserved', {
        actor: `github-actions:${repository}`,
        subject: `${repository}@${workflow}`,
        data: {
          repository,
          workflow,
          runId,
          runAttempt,
          headRef,
          sha,
          jobWorkflowSha,
          eventName,
        },
      });
    }
    prev.push(nowMs);
    this._mints.set(rateKey, prev);
  }

  async mint(claims = {}) {
    const repository = String(claims.repository || '').trim();
    const repositoryOwner = String(claims.repository_owner || '').trim();
    const jobWorkflowRefRaw = String(claims.job_workflow_ref || '').trim();
    const parsedRef = parseJobWorkflowRef(jobWorkflowRefRaw);
    const workflow = parsedRef?.workflow || '';
    const jobWorkflowSha = String(claims.job_workflow_sha || '').trim();
    const eventName = String(claims.event_name || '').trim();
    const headRef = String(claims.head_ref || '').trim();
    const runId = String(claims.run_id ?? '').trim();
    const runAttempt = String(claims.run_attempt ?? '').trim();
    const sha = String(claims.sha || '').trim();
    const ctx = {
      repository,
      workflow,
      runId,
      runAttempt,
      headRef,
      sha,
      jobWorkflowSha,
      eventName,
    };

    if (!this.grants.length) {
      await this._refuse(403, 'no_grants_configured', ctx);
    }
    if (!isSafeRepo(repository)) {
      await this._refuse(403, 'invalid_repository_claim', ctx);
    }
    const [claimOwner] = repository.split('/');
    if (repositoryOwner && repositoryOwner.toLowerCase() !== claimOwner.toLowerCase()) {
      await this._refuse(403, 'repository_owner_mismatch', ctx);
    }
    if (!parsedRef || parsedRef.repository.toLowerCase() !== repository.toLowerCase()) {
      await this._refuse(403, 'invalid_job_workflow_ref', ctx);
    }
    if (!SHA40_RE.test(jobWorkflowSha)) {
      await this._refuse(403, 'invalid_job_workflow_sha', ctx);
    }
    if (!headRef || headRef.includes('..') || headRef.startsWith('refs/')) {
      await this._refuse(403, 'invalid_head_ref', ctx);
    }
    if (!runId || !/^\d+$/.test(runId) || !/^\d+$/.test(runAttempt)) {
      await this._refuse(403, 'invalid_run_identity', ctx);
    }

    // Reject fork pull requests (fail closed whenever either fork indicator differs).
    const headRepo = String(claims.head_repository || '').trim();
    if (headRepo && headRepo.toLowerCase() !== repository.toLowerCase()) {
      await this._refuse(403, 'fork_pull_request', ctx);
    }
    if (
      claims.repository_id !== undefined &&
      claims.head_repository_id !== undefined &&
      String(claims.repository_id) !== String(claims.head_repository_id)
    ) {
      await this._refuse(403, 'fork_pull_request', ctx);
    }

    // Match grant with specific refusal reasons for audit clarity.
    const repoGrants = this.grants.filter(
      (g) => g.repository.toLowerCase() === repository.toLowerCase(),
    );
    if (!repoGrants.length) await this._refuse(403, 'repository_not_granted', ctx);
    const wfGrants = repoGrants.filter((g) => g.workflow === workflow);
    if (!wfGrants.length) await this._refuse(403, 'workflow_not_granted', ctx);
    const eventGrants = wfGrants.filter((g) => g.event === eventName);
    if (!eventGrants.length) await this._refuse(403, 'event_not_granted', ctx);
    const matched = eventGrants.find((g) => matchHeadRef(headRef, g.headRefPatterns));
    if (!matched) await this._refuse(403, 'head_ref_not_granted', ctx);

    if (!this.github) {
      await this._refuse(503, 'github_not_configured', ctx);
    }

    // Verify repository ownership against the App installation owner (fail closed if empty/unavailable)
    // and reject default branch head_ref.
    let repoMeta;
    try {
      repoMeta = await this.github.getRepository(repository);
    } catch {
      await this._refuse(403, 'repository_metadata_unavailable', ctx);
    }
    if (
      !repoMeta?.fullName ||
      repoMeta.fullName.toLowerCase() !== repository.toLowerCase() ||
      !repoMeta.defaultBranch
    ) {
      await this._refuse(403, 'repository_metadata_invalid', ctx);
    }
    let expectedOwner = this.installationOwner;
    if (!expectedOwner && typeof this.github.installationOwner === 'function') {
      try {
        expectedOwner = String((await this.github.installationOwner()) || '').trim();
      } catch {
        await this._refuse(403, 'installation_owner_unavailable', ctx);
      }
    }
    if (!expectedOwner) {
      await this._refuse(403, 'installation_owner_unavailable', ctx);
    }
    if (repoMeta.owner.toLowerCase() !== expectedOwner.toLowerCase()) {
      await this._refuse(403, 'installation_owner_mismatch', ctx);
    }
    if (headRef === repoMeta.defaultBranch) {
      await this._refuse(403, 'default_branch_head_ref_forbidden', ctx);
    }

    // Authoritatively verify the workflow run's source repository, branch, and event via GitHub API
    // so fork PRs cannot bypass missing optional OIDC head_repository/head_repository_id claims.
    let runInfo;
    if (typeof this.github.getWorkflowRun !== 'function') {
      await this._refuse(403, 'run_source_unavailable', ctx);
    }
    try {
      runInfo = await this.github.getWorkflowRun(repository, runId);
    } catch {
      await this._refuse(403, 'run_source_unavailable', ctx);
    }
    if (!runInfo?.headRepository) {
      await this._refuse(403, 'run_source_unavailable', ctx);
    }
    if (String(runInfo.headRepository).toLowerCase() !== repository.toLowerCase()) {
      await this._refuse(403, 'fork_pull_request', ctx);
    }
    if (
      runInfo.headRepositoryId != null &&
      runInfo.repositoryId != null &&
      String(runInfo.headRepositoryId) !== String(runInfo.repositoryId)
    ) {
      await this._refuse(403, 'fork_pull_request', ctx);
    }
    if (!runInfo.headBranch || runInfo.headBranch !== headRef) {
      await this._refuse(403, 'run_head_branch_mismatch', ctx);
    }
    if (!runInfo.event || runInfo.event !== eventName) {
      await this._refuse(403, 'run_event_mismatch', ctx);
    }

    // Verify workflow file at job_workflow_sha is a bounded regular blob identical to default branch tip.
    let atSha;
    let atDefault;
    try {
      atSha = await this.github.getWorkflowBlob(repository, workflow, jobWorkflowSha, {
        maxBytes: this.maxWorkflowBytes,
      });
      atDefault = await this.github.getWorkflowBlob(repository, workflow, repoMeta.defaultBranch, {
        maxBytes: this.maxWorkflowBytes,
      });
    } catch (err) {
      if (err?.code === 'not_regular_blob')
        await this._refuse(403, 'workflow_not_regular_blob', ctx);
      if (err?.code === 'too_large') await this._refuse(403, 'workflow_file_too_large', ctx);
      await this._refuse(403, 'workflow_file_unavailable', ctx);
    }
    if (!atSha || !atDefault) {
      await this._refuse(403, 'workflow_file_missing', ctx);
    }
    const shaHash = atSha.sha256 || sha256Hex(atSha.bytes);
    const defaultHash = atDefault.sha256 || sha256Hex(atDefault.bytes);
    if (shaHash !== defaultHash || Buffer.compare(atSha.bytes, atDefault.bytes) !== 0) {
      await this._refuse(403, 'workflow_file_differs_from_default_branch', ctx);
    }

    // Atomically reserve a mint slot per (repository, run_id, run_attempt) within the replay window.
    const nowMs = this.now();
    const rateKey = `${repository.toLowerCase()}:${runId}:${runAttempt}`;
    await this._reserveMintSlot({
      rateKey,
      nowMs,
      repository,
      workflow,
      runId,
      runAttempt,
      headRef,
      sha,
      jobWorkflowSha,
      eventName,
      ctx,
    });

    let minted;
    try {
      minted = await this.github.scopedInstallationToken({
        repositories: [repoMeta.name],
        permissions: { contents: 'write' },
      });
    } catch {
      await this._refuse(502, 'scoped_token_mint_failed', ctx);
    }
    const perms = minted?.permissions;
    const validPerms =
      perms &&
      typeof perms === 'object' &&
      !Array.isArray(perms) &&
      perms.contents === 'write' &&
      Object.entries(perms).every(
        ([k, v]) => (k === 'contents' && v === 'write') || (k === 'metadata' && v === 'read'),
      );
    if (!validPerms) {
      await this.github.revokeInstallationToken?.(minted?.token).catch(() => {});
      await this._refuse(502, 'unexpected_token_permissions', ctx);
    }

    try {
      await this._audit('workflow_token.minted', {
        actor: `github-actions:${repository}`,
        subject: `${repository}@${workflow}`,
        data: {
          repository,
          workflow,
          runId,
          runAttempt,
          headRef,
          sha,
          jobWorkflowSha,
          eventName,
          defaultBranch: repoMeta.defaultBranch,
          workflowSha256: shaHash,
          permissions: { contents: 'write' },
          expiresAt: minted.expiresAt,
        },
      });
    } catch {
      await this.github.revokeInstallationToken?.(minted.token).catch(() => {});
      throw new HttpError(503, 'workflow token audit write failed');
    }

    return {
      token: minted.token,
      expiresAt: minted.expiresAt,
      repository,
      permissions: { contents: 'write' },
    };
  }
}
