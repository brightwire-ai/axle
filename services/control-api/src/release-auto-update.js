// Per-deployment opt-in Auto-update policy for HubPulse Admin (/admin/releases, #2435).
//
// Invariants:
//   - Default OFF (`mode: 'off'`, `autoMerge: false`) for all unconfigured deployments.
//   - Mutating policy requires a hub-realm hub-admin human with MFA + one-time confirmation
//     (enforced in app.js + oidc.js + confirmations.js).
//   - `mode: 'main'` is strictly gated to `deploymentTier === 'testbed'`; production hubs
//     always refuse `mode: 'main'` with 403 at preview, write, and sweep time.
//   - Every toggle change and every automated dispatch / merge / block appends to the
//     immutable audit stream.
//   - Automated adoption always passes a concrete version + immutable sha256 manifest digest
//     to allowlisted `adopt-release.yml`, and automated merge delegates to `repos.merge`
//     (which enforces branch protection, green CI checks, and non-core merge policy).

import { HttpError } from './http.js';
import { log } from './log.js';

export const AUTO_UPDATE_MODES = Object.freeze(['off', 'tagged', 'main']);
export const DISPATCH_PERMIT_VERSION = '1';

const TAGGED_VERSION_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const DEV_VERSION_RE = /^0\.0\.0-dev\.[0-9]{14}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const RUN_ID_FROM_URL_RE = /\/actions\/runs\/(\d+)(?:$|[/?#])/;
const IN_FLIGHT_RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'waiting',
  'requested',
  'pending',
]);
const DEFAULT_STALE_DISPATCH_TIMEOUT_MS = 30 * 60_000;

const SELECT_COLUMNS = `hub_slug AS "hubSlug", mode, auto_merge AS "autoMerge",
  updated_by AS "updatedBy", updated_at AS "updatedAt",
  last_checked_at AS "lastCheckedAt", last_check_outcome AS "lastCheckOutcome",
  last_adopted_version AS "lastAdoptedVersion", last_adopted_at AS "lastAdoptedAt",
  last_adopt_run_url AS "lastAdoptRunUrl", last_adopt_pr_number AS "lastAdoptPrNumber",
  last_adopt_pr_url AS "lastAdoptPrUrl", last_error AS "lastError",
  dispatch_permit_version AS "dispatchPermitVersion",
  dispatch_permitted_at_save AS "dispatchPermittedAtSave"`;

function normalizeIso(v) {
  if (!v) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  const s = String(v).trim();
  return s || null;
}

export function allowedModesForTier(deploymentTier) {
  return deploymentTier === 'testbed' ? ['off', 'tagged', 'main'] : ['off', 'tagged'];
}

/**
 * Validate requested Auto-update settings against the hub's deployment tier.
 * Fails closed with 400 on malformed input / invalid combinations, and 403 when
 * a production hub attempts to select the testbed-only `main` channel.
 */
export function validateAutoUpdateInput(input, { deploymentTier = 'production' } = {}) {
  const tier = deploymentTier === 'testbed' ? 'testbed' : 'production';
  const rawMode = typeof input?.mode === 'string' ? input.mode.trim().toLowerCase() : '';
  if (!AUTO_UPDATE_MODES.includes(rawMode)) {
    throw new HttpError(400, `mode must be one of ${AUTO_UPDATE_MODES.join(', ')}`);
  }
  if (input?.autoMerge !== undefined && typeof input.autoMerge !== 'boolean') {
    throw new HttpError(400, 'autoMerge must be a boolean');
  }
  const autoMerge = input?.autoMerge === true;
  if (rawMode === 'off' && autoMerge) {
    throw new HttpError(400, 'autoMerge requires mode to be tagged or main');
  }
  if (rawMode === 'main' && tier !== 'testbed') {
    throw new HttpError(
      403,
      'mode "main" is restricted to testbed hubs (hub.deploymentTier=testbed); production hubs may only use "off" or "tagged"',
    );
  }
  return { mode: rawMode, autoMerge: rawMode === 'off' ? false : autoMerge };
}

/** Return true when a recorded release manifest is eligible for the selected Auto-update mode. */
export function isEligibleManifestForMode(manifest, mode) {
  if (!manifest || typeof manifest !== 'object') return false;
  const version = String(manifest.version || '').trim();
  const digest = String(manifest.manifestDigest || '').trim();
  const provenance = String(manifest.provenance || '').trim();
  if (!DIGEST_RE.test(digest)) return false;
  if (mode === 'tagged') {
    return (
      TAGGED_VERSION_RE.test(version) &&
      (provenance === 'workflow-tag' || provenance === 'imported')
    );
  }
  if (mode === 'main') {
    return (
      DEV_VERSION_RE.test(version) && (provenance === 'workflow-main' || provenance === 'imported')
    );
  }
  return false;
}

/** Return true when an open `release/*` PR head branch matches the selected Auto-update channel. */
export function isEligibleAdoptPrForMode(headRef, mode) {
  const ref = String(headRef || '').trim();
  if (!ref.startsWith('release/')) return false;
  const ver = ref.slice('release/'.length);
  if (mode === 'tagged') return TAGGED_VERSION_RE.test(ver);
  if (mode === 'main') return DEV_VERSION_RE.test(ver);
  return false;
}

function classifyPrChecks(pr) {
  const c = pr?.checks;
  if (typeof c?.state === 'string') return c.state;
  if (typeof pr?.checksState === 'string') return pr.checksState;
  if (c && typeof c === 'object') {
    if (c.unavailable) return 'unavailable';
    if (typeof c.failed === 'number' && c.failed > 0) return 'failure';
    if (typeof c.pending === 'number' && c.pending > 0) return 'pending';
    if (typeof c.total === 'number' && c.total > 0 && c.failed === 0 && c.pending === 0) {
      return 'success';
    }
  }
  return 'unknown';
}

function extractRunIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = url.match(RUN_ID_FROM_URL_RE);
  return m ? m[1] : null;
}

function findDispatchedRun(runs, { runUrl, dispatchedAtMs }) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  const targetId = extractRunIdFromUrl(runUrl);
  if (runUrl || targetId) {
    return (
      runs.find(
        (r) =>
          (runUrl && r?.url === runUrl) || (targetId && r?.id != null && String(r.id) === targetId),
      ) || null
    );
  }
  if (dispatchedAtMs > 0) {
    const candidates = runs
      .filter((r) => {
        const created = Date.parse(r?.createdAt || '') || 0;
        return created >= dispatchedAtMs - 5_000;
      })
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
    if (candidates[0]) return candidates[0];
  }
  return null;
}

function isRunStale(run, nowMs, timeoutMs, fallbackMs = 0) {
  const startedMs = Date.parse(run?.createdAt || run?.updatedAt || '') || fallbackMs;
  return startedMs > 0 && nowMs - startedMs >= timeoutMs;
}

export class ReleaseAutoUpdate {
  constructor({
    pool,
    audit,
    releases = null,
    repos = null,
    deploymentTier = 'production',
    hubSlug = 'hub',
    now = Date.now,
    minSweepIntervalMs = 5 * 60_000,
    staleDispatchTimeoutMs = DEFAULT_STALE_DISPATCH_TIMEOUT_MS,
  }) {
    this.pool = pool;
    this.audit = audit;
    this.releases = releases;
    this.repos = repos;
    this.deploymentTier = deploymentTier === 'testbed' ? 'testbed' : 'production';
    this.hubSlug = String(hubSlug || 'hub');
    this.now = now;
    this.minSweepIntervalMs = minSweepIntervalMs;
    this.staleDispatchTimeoutMs = staleDispatchTimeoutMs;
    this.lastSweepAtMs = 0;
  }

  defaultState() {
    return {
      mode: 'off',
      autoMerge: false,
      deploymentTier: this.deploymentTier,
      allowedModes: allowedModesForTier(this.deploymentTier),
      configured: false,
      updatedBy: '',
      updatedAt: null,
      lastCheckedAt: null,
      lastCheckOutcome: '',
      lastAdoptedVersion: null,
      lastAdoptedAt: null,
      lastAdoptRunUrl: null,
      lastAdoptPrNumber: null,
      lastAdoptPrUrl: null,
      lastError: '',
      dispatchPermitVersion: '',
      dispatchPermittedAtSave: false,
      needsReconfirm: false,
    };
  }

  dispatchCurrentlyPermitted() {
    if (!this.repos?.enabled || !this.repos?.github) return false;
    const ctx = this.repos?.hubContext?.();
    const repo = ctx?.adoptWorkflow?.repo;
    return Boolean(ctx?.adoptWorkflow?.configured && repo && this.repos.allowed?.(repo));
  }

  policyNeedsReconfirm(row, effectiveMode) {
    if (!row || effectiveMode === 'off') return false;
    const version = String(row.dispatchPermitVersion || '');
    return version !== DISPATCH_PERMIT_VERSION || row.dispatchPermittedAtSave !== true;
  }

  formatRow(row) {
    if (!row) return this.defaultState();
    const rawMode = AUTO_UPDATE_MODES.includes(row.mode) ? row.mode : 'off';
    const effectiveMode = rawMode === 'main' && this.deploymentTier !== 'testbed' ? 'off' : rawMode;
    const dispatchPermitVersion = String(row.dispatchPermitVersion || '');
    const dispatchPermittedAtSave = row.dispatchPermittedAtSave === true;
    return {
      mode: effectiveMode,
      autoMerge: effectiveMode === 'off' ? false : Boolean(row.autoMerge),
      deploymentTier: this.deploymentTier,
      allowedModes: allowedModesForTier(this.deploymentTier),
      configured: true,
      updatedBy: String(row.updatedBy || ''),
      updatedAt: normalizeIso(row.updatedAt),
      lastCheckedAt: normalizeIso(row.lastCheckedAt),
      lastCheckOutcome: String(row.lastCheckOutcome || ''),
      lastAdoptedVersion: row.lastAdoptedVersion ? String(row.lastAdoptedVersion) : null,
      lastAdoptedAt: normalizeIso(row.lastAdoptedAt),
      lastAdoptRunUrl: row.lastAdoptRunUrl ? String(row.lastAdoptRunUrl) : null,
      lastAdoptPrNumber:
        typeof row.lastAdoptPrNumber === 'number' && Number.isInteger(row.lastAdoptPrNumber)
          ? row.lastAdoptPrNumber
          : null,
      lastAdoptPrUrl: row.lastAdoptPrUrl ? String(row.lastAdoptPrUrl) : null,
      lastError: String(row.lastError || ''),
      dispatchPermitVersion,
      dispatchPermittedAtSave,
      needsReconfirm: this.policyNeedsReconfirm(row, effectiveMode),
    };
  }

  async getRow() {
    const { rows } = await this.pool.query(
      `SELECT ${SELECT_COLUMNS} FROM release_auto_update_settings WHERE hub_slug = $1`,
      [this.hubSlug],
    );
    return rows[0] || null;
  }

  async get() {
    return this.formatRow(await this.getRow());
  }

  async previewChange({ mode, autoMerge }) {
    const normalized = validateAutoUpdateInput(
      { mode, autoMerge },
      { deploymentTier: this.deploymentTier },
    );
    const current = await this.get();
    let effect;
    if (normalized.mode === 'off') {
      effect = 'Disables automatic release adoption (manual 1-click adoption only).';
    } else if (normalized.mode === 'tagged') {
      effect = normalized.autoMerge
        ? 'Enables automatic adoption of signed v* tagged releases and auto-merges green-CI release/* PRs when branch protection and merge policy permit.'
        : 'Enables automatic adoption of signed v* tagged releases (opens release/* PRs for manual 1-click merge).';
    } else {
      effect = normalized.autoMerge
        ? 'Enables automatic adoption of signed main dev releases on this testbed hub and auto-merges green-CI release/* PRs when branch protection and merge policy permit.'
        : 'Enables automatic adoption of signed main dev releases on this testbed hub (opens release/* PRs for manual 1-click merge).';
    }
    return {
      mode: normalized.mode,
      autoMerge: normalized.autoMerge,
      previousMode: current.mode,
      previousAutoMerge: current.autoMerge,
      deploymentTier: this.deploymentTier,
      effect,
      auditEvent: 'release.auto-update.updated',
    };
  }

  async set({ mode, autoMerge, actor }) {
    const normalized = validateAutoUpdateInput(
      { mode, autoMerge },
      { deploymentTier: this.deploymentTier },
    );
    const prev = await this.get();
    const nowIso = new Date(this.now()).toISOString();
    const who = String(actor || '');
    const existing = await this.getRow();
    const dispatchPermittedAtSave =
      normalized.mode === 'off' ? false : this.dispatchCurrentlyPermitted();
    if (existing) {
      await this.pool.query(
        `UPDATE release_auto_update_settings
         SET mode = $2, auto_merge = $3, updated_by = $4, updated_at = $5, last_error = '',
             dispatch_permit_version = $6, dispatch_permitted_at_save = $7
         WHERE hub_slug = $1`,
        [
          this.hubSlug,
          normalized.mode,
          normalized.autoMerge,
          who,
          nowIso,
          DISPATCH_PERMIT_VERSION,
          dispatchPermittedAtSave,
        ],
      );
    } else {
      try {
        await this.pool.query(
          `INSERT INTO release_auto_update_settings (hub_slug, mode, auto_merge, updated_by, updated_at, last_check_outcome, last_error, dispatch_permit_version, dispatch_permitted_at_save)
           VALUES ($1, $2, $3, $4, $5, '', '', $6, $7)`,
          [
            this.hubSlug,
            normalized.mode,
            normalized.autoMerge,
            who,
            nowIso,
            DISPATCH_PERMIT_VERSION,
            dispatchPermittedAtSave,
          ],
        );
      } catch (err) {
        if (err?.code !== '23505') throw err;
        await this.pool.query(
          `UPDATE release_auto_update_settings
           SET mode = $2, auto_merge = $3, updated_by = $4, updated_at = $5, last_error = '',
               dispatch_permit_version = $6, dispatch_permitted_at_save = $7
           WHERE hub_slug = $1`,
          [
            this.hubSlug,
            normalized.mode,
            normalized.autoMerge,
            who,
            nowIso,
            DISPATCH_PERMIT_VERSION,
            dispatchPermittedAtSave,
          ],
        );
      }
    }
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.auto-update.updated',
      actor: who,
      subject: 'release-auto-update',
      data: {
        mode: normalized.mode,
        autoMerge: normalized.autoMerge,
        previousMode: prev.mode,
        previousAutoMerge: prev.autoMerge,
        deploymentTier: this.deploymentTier,
        dispatchPermitVersion: DISPATCH_PERMIT_VERSION,
        dispatchPermittedAtSave,
      },
    });
    return this.get();
  }

  async recordCheck({ outcome, adoptedVersion, adoptedAt, runUrl, prNumber, prUrl, error = '' }) {
    const existing = await this.getRow();
    if (!existing) return;
    const nowIso = new Date(this.now()).toISOString();
    const nextVersion =
      adoptedVersion !== undefined ? adoptedVersion : (existing.lastAdoptedVersion ?? null);
    const nextAdoptedAt =
      adoptedAt !== undefined ? adoptedAt : normalizeIso(existing.lastAdoptedAt);
    const nextRunUrl = runUrl !== undefined ? runUrl : (existing.lastAdoptRunUrl ?? null);
    const nextPrNumber = prNumber !== undefined ? prNumber : (existing.lastAdoptPrNumber ?? null);
    const nextPrUrl = prUrl !== undefined ? prUrl : (existing.lastAdoptPrUrl ?? null);
    await this.pool.query(
      `UPDATE release_auto_update_settings
       SET last_checked_at = $2, last_check_outcome = $3, last_adopted_version = $4,
           last_adopted_at = $5, last_adopt_run_url = $6, last_adopt_pr_number = $7,
           last_adopt_pr_url = $8, last_error = $9
       WHERE hub_slug = $1`,
      [
        this.hubSlug,
        nowIso,
        String(outcome || ''),
        nextVersion,
        nextAdoptedAt,
        nextRunUrl,
        nextPrNumber,
        nextPrUrl,
        String(error || '').slice(0, 400),
      ],
    );
  }

  /** Periodic hook from server.js sweeper: enforces minSweepIntervalMs and never throws. */
  async maybeSweep() {
    const nowMs = this.now();
    if (nowMs - this.lastSweepAtMs < this.minSweepIntervalMs) return { skipped: 'cooldown' };
    this.lastSweepAtMs = nowMs;
    try {
      return await this.sweep();
    } catch (err) {
      log.warn('release auto-update sweep failed', { error: err.message });
      try {
        await this.recordCheck({ outcome: 'error', error: err.message });
      } catch {
        // Ignore secondary persistence error in background sweep.
      }
      return { action: 'error', error: err.message };
    }
  }

  /**
   * Evaluate the hub's Auto-update policy once:
   *  - Default off -> no-op.
   *  - Production hub with stored `main` -> fail closed and audit.
   *  - If an open `release/*` PR exists:
   *      - If `autoMerge` and green CI and non-draft -> merge via `repos.merge` (respects branch protection & merge policy).
   *      - Else record `pr-open` or `blocked` and wait.
   *  - Else if a newer signed manifest with immutable sha256 digest matches the channel -> dispatch `adopt-release.yml`.
   */
  async sweep() {
    const rawRow = await this.getRow();
    if (!rawRow || rawRow.mode === 'off') return { skipped: 'off' };
    if (rawRow.mode === 'main' && this.deploymentTier !== 'testbed') {
      const msg = 'mode "main" is refused on production hubs';
      await this.recordCheck({ outcome: 'blocked', error: msg });
      await this.audit.append({
        slug: this.hubSlug,
        event: 'release.auto-update.blocked',
        actor: 'release-auto-update',
        subject: 'release-auto-update',
        data: { reason: msg, deploymentTier: this.deploymentTier },
      });
      return { skipped: 'production-refused-main' };
    }
    const setting = this.formatRow(rawRow);
    if (setting.needsReconfirm) return { skipped: 'needs-reconfirm' };
    if (!this.releases || !this.repos?.enabled) return { skipped: 'not-configured' };
    const ctx = this.repos.hubContext();
    const adoptRepo = ctx?.adoptWorkflow?.repo || ctx?.fleetRepo;
    if (!ctx?.adoptWorkflow?.configured || !adoptRepo) {
      return { skipped: 'workflow-not-configured' };
    }

    const overview = await this.repos.pullsOverview({
      repo: adoptRepo,
      detail: true,
      actor: 'release-auto-update',
    });
    const matchingPrs = (overview?.pulls || [])
      .filter((p) => isEligibleAdoptPrForMode(p.headRef, setting.mode))
      .sort((a, b) => {
        const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
        const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
        if (tb !== ta) return tb - ta;
        return (Number(b.number) || 0) - (Number(a.number) || 0);
      });
    const adoptPr = matchingPrs[0] || null;

    if (adoptPr) {
      const prRepo = adoptPr.repo || adoptRepo;
      let headSha = typeof adoptPr.headSha === 'string' ? adoptPr.headSha.toLowerCase() : '';
      let checksState = classifyPrChecks(adoptPr);
      if (
        (adoptPr.checks == null || !headSha) &&
        typeof this.repos.readChecks === 'function' &&
        typeof this.repos.github?.pullRequest === 'function'
      ) {
        try {
          const fullPr = await this.repos.github.pullRequest(prRepo, adoptPr.number);
          if (fullPr?.headSha) headSha = String(fullPr.headSha).toLowerCase();
          if (headSha) {
            const directChecks = await this.repos.readChecks(prRepo, headSha);
            checksState = classifyPrChecks({ checks: directChecks });
          }
        } catch (err) {
          log.warn('release auto-update direct check fallback failed', {
            repo: prRepo,
            number: adoptPr.number,
            error: err.message,
          });
        }
      }
      if (setting.autoMerge && !adoptPr.draft && checksState === 'success' && headSha) {
        try {
          const merged = await this.repos.merge({
            repo: prRepo,
            number: adoptPr.number,
            sha: headSha,
            actor: 'release-auto-update',
            audit: {
              audit: `auto-update (${setting.mode}) green-CI merge`,
              for: 'release-auto-update',
            },
            callerKind: 'hub-agent',
          });
          const prVersion = adoptPr.headRef.startsWith('release/')
            ? adoptPr.headRef.slice('release/'.length)
            : undefined;
          await this.recordCheck({
            outcome: 'merged',
            adoptedVersion: prVersion,
            adoptedAt: new Date(this.now()).toISOString(),
            prNumber: adoptPr.number,
            prUrl: adoptPr.url || null,
            error: '',
          });
          await this.audit.append({
            slug: this.hubSlug,
            event: 'release.auto-update.merged',
            actor: 'release-auto-update',
            subject: `${prRepo}#${adoptPr.number}`,
            data: {
              mode: setting.mode,
              number: adoptPr.number,
              headRef: adoptPr.headRef,
              sha: headSha,
              queued: merged?.queued === true,
            },
          });
          return { action: 'merged', number: adoptPr.number, url: adoptPr.url || null };
        } catch (err) {
          await this.recordCheck({
            outcome: 'blocked',
            prNumber: adoptPr.number,
            prUrl: adoptPr.url || null,
            error: err.message,
          });
          await this.audit.append({
            slug: this.hubSlug,
            event: 'release.auto-update.merge-blocked',
            actor: 'release-auto-update',
            subject: `${prRepo}#${adoptPr.number}`,
            data: {
              mode: setting.mode,
              number: adoptPr.number,
              headRef: adoptPr.headRef,
              error: err.message,
            },
          });
          return { action: 'blocked', number: adoptPr.number, error: err.message };
        }
      }
      const outcome = checksState === 'failure' ? 'blocked' : 'pr-open';
      const errorMsg = checksState === 'failure' ? `PR #${adoptPr.number} checks failed` : '';
      await this.recordCheck({
        outcome,
        prNumber: adoptPr.number,
        prUrl: adoptPr.url || null,
        error: errorMsg,
      });
      if (checksState === 'failure') {
        await this.audit.append({
          slug: this.hubSlug,
          event: 'release.auto-update.blocked',
          actor: 'release-auto-update',
          subject: `${prRepo}#${adoptPr.number}`,
          data: {
            mode: setting.mode,
            number: adoptPr.number,
            headRef: adoptPr.headRef,
            sha: headSha || null,
            reason: errorMsg,
          },
        });
      }
      return { action: outcome, number: adoptPr.number, url: adoptPr.url || null };
    }

    const provenances =
      setting.mode === 'tagged' ? ['workflow-tag', 'imported'] : ['workflow-main', 'imported'];
    const manifestBuckets = await Promise.all(
      provenances.map((provenance) => this.releases.listManifests({ provenance, limit: 25 })),
    );
    const manifests = manifestBuckets
      .flat()
      .filter((m) => isEligibleManifestForMode(m, setting.mode))
      .sort((a, b) => {
        const ta = Date.parse(a.createdAt || a.manifestCreatedAt || '') || 0;
        const tb = Date.parse(b.createdAt || b.manifestCreatedAt || '') || 0;
        return tb - ta;
      });
    const candidate = manifests[0] || null;
    if (!candidate) {
      await this.recordCheck({ outcome: 'up-to-date', error: '' });
      return { action: 'up-to-date', reason: 'no-eligible-manifest' };
    }
    const sameVersion = Boolean(
      setting.lastAdoptedVersion && setting.lastAdoptedVersion === candidate.version,
    );
    if (
      sameVersion &&
      (setting.lastCheckOutcome === 'merged' || setting.lastCheckOutcome === 'up-to-date')
    ) {
      await this.recordCheck({ outcome: 'up-to-date', error: '' });
      return { action: 'up-to-date', version: candidate.version };
    }

    const runsOut = await this.repos.workflowRunsReleaseAdopt({
      repo: ctx.adoptWorkflow.repo,
      workflow: ctx.adoptWorkflow.workflow,
      limit: 5,
      actor: 'release-auto-update',
    });
    const runs = Array.isArray(runsOut?.runs) ? runsOut.runs : [];
    const nowMs = this.now();
    const dispatchedAtMs = setting.lastAdoptedAt ? Date.parse(setting.lastAdoptedAt) || 0 : 0;
    let retryReason = null;

    if (sameVersion) {
      const matchedRun = findDispatchedRun(runs, {
        runUrl: setting.lastAdoptRunUrl,
        dispatchedAtMs,
      });
      if (matchedRun?.status === 'completed') {
        if (matchedRun.conclusion === 'success') {
          await this.recordCheck({
            outcome: 'up-to-date',
            runUrl: matchedRun.url || setting.lastAdoptRunUrl,
            error: '',
          });
          return { action: 'up-to-date', version: candidate.version };
        }
        retryReason = `run-${matchedRun.conclusion || 'failed'}`;
      } else if (matchedRun && IN_FLIGHT_RUN_STATUSES.has(matchedRun.status)) {
        if (!isRunStale(matchedRun, nowMs, this.staleDispatchTimeoutMs, dispatchedAtMs)) {
          await this.recordCheck({
            outcome: 'in-progress',
            runUrl: matchedRun.url || setting.lastAdoptRunUrl,
            error: '',
          });
          return {
            action: 'in-progress',
            version: candidate.version,
            url: matchedRun.url || setting.lastAdoptRunUrl || null,
          };
        }
        retryReason = 'stale-run';
      } else {
        const activeRun = runs.find(
          (r) =>
            IN_FLIGHT_RUN_STATUSES.has(r.status) &&
            !isRunStale(r, nowMs, this.staleDispatchTimeoutMs),
        );
        if (activeRun) {
          await this.recordCheck({
            outcome: 'in-progress',
            runUrl: activeRun.url || setting.lastAdoptRunUrl,
            error: '',
          });
          return {
            action: 'in-progress',
            version: candidate.version,
            url: activeRun.url || setting.lastAdoptRunUrl || null,
          };
        }
        const dispatchAgeMs =
          dispatchedAtMs > 0 ? nowMs - dispatchedAtMs : Number.POSITIVE_INFINITY;
        if (dispatchAgeMs < this.staleDispatchTimeoutMs) {
          await this.recordCheck({ outcome: 'in-progress', error: '' });
          return {
            action: 'in-progress',
            version: candidate.version,
            url: setting.lastAdoptRunUrl || null,
          };
        }
        retryReason = 'stale-dispatch';
      }
      if (retryReason) {
        const otherActive = runs.find(
          (r) =>
            r !== matchedRun &&
            IN_FLIGHT_RUN_STATUSES.has(r.status) &&
            !isRunStale(r, nowMs, this.staleDispatchTimeoutMs),
        );
        if (otherActive) {
          await this.recordCheck({
            outcome: 'in-progress',
            runUrl: otherActive.url || setting.lastAdoptRunUrl,
            error: '',
          });
          return {
            action: 'in-progress',
            version: candidate.version,
            url: otherActive.url || setting.lastAdoptRunUrl || null,
          };
        }
      }
    } else {
      const activeRun = runs.find(
        (r) =>
          IN_FLIGHT_RUN_STATUSES.has(r.status) &&
          !isRunStale(r, nowMs, this.staleDispatchTimeoutMs),
      );
      if (activeRun) {
        await this.recordCheck({
          outcome: 'in-progress',
          runUrl: activeRun.url || setting.lastAdoptRunUrl,
          error: '',
        });
        return {
          action: 'in-progress',
          version: candidate.version,
          url: activeRun.url || setting.lastAdoptRunUrl || null,
        };
      }
    }

    const target = this.repos.previewReleaseAdopt({
      repo: ctx.adoptWorkflow.repo,
      workflow: ctx.adoptWorkflow.workflow,
      version: candidate.version,
      digest: candidate.manifestDigest,
      downgrade: false,
    });
    const dispatchedAt = new Date(this.now()).toISOString();
    const out = await this.repos.dispatchReleaseAdoptWorkflow({
      repo: target.repo,
      workflow: target.workflow,
      inputs: target.inputs,
      actor: 'release-auto-update',
      audit: {
        audit: `auto-update (${setting.mode}) dispatch ${target.version}`,
        for: 'release-auto-update',
      },
    });
    await this.recordCheck({
      outcome: 'dispatched',
      adoptedVersion: target.version,
      adoptedAt: dispatchedAt,
      runUrl: out?.url || null,
      error: '',
    });
    await this.audit.append({
      slug: this.hubSlug,
      event: 'release.auto-update.dispatched',
      actor: 'release-auto-update',
      subject: target.version,
      data: {
        mode: setting.mode,
        autoMerge: setting.autoMerge,
        repo: target.repo,
        workflow: target.workflow,
        version: target.version,
        digest: target.digest,
        runId: out?.runId || null,
        url: out?.url || null,
        ...(retryReason ? { retryReason } : {}),
      },
    });
    return {
      action: 'dispatched',
      version: target.version,
      digest: target.digest,
      url: out?.url || null,
    };
  }
}
