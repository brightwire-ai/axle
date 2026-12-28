// Deterministic "promote the current dev preview" (Casey, Mattermost #ghost-website, 2026-10-29). The dev preview
// is published from the exact commit the publisher reviewed (the dev manifest's source sha). Promoting it to
// production used to be an LLM authoring job: an agent wrote the promotion pull request, summarized it, merged it
// and asked for a second approval phrase in chat. This module replaces that with a fixed, exact-SHA path:
//
//   1. the dev build names the exact sha (site-review devBuild); nothing is re-derived or re-authored;
//   2. a sha already on main publishes directly: exactly one needs-human site-publish is filed for it;
//   3. otherwise a promotion pull request is opened at a branch pinned to that sha (base main). The call is two
//      steps so the first response is not the check wait: start opens (or reuses) that pull request and returns
//      its url and number; continue checks promotionMergeGate once and auto-merges only when the required checks
//      are green AND the source review has approved it (CODEOWNERS and the source-safety review are untouched;
//      GitHub branch protection still refuses an early merge). The body-less call composes the two and still
//      waits up to PROMOTE_WAIT_SECONDS;
//   4. the merge files exactly one needs-human site-publish for the merge sha — never approved: filing a publish
//      is not authorization, and the publisher approves in Pulse (or Teams) with the one-use confirmation. No
//      second chat approval phrase exists anywhere on this path. A second continue of an already-merged promotion
//      returns that same site-publish and files nothing new;
//   5. stale forward-release requests (pending site-publishes for other shas) are closed as superseded and can no
//      longer be approved; a request labeled rollback (payload.rollback) is exempt, so an explicit rollback stays
//      possible and labeled.
//
// A diverged or unknown compare is refused before a branch, a pull request, or a site-publish exists. `{sha}`
// with no action is a separate path: one pull request from that preview commit, no merge and no site-publish.
//
// Remaining gap, named for the PR body: when a human merges the promotion pull request on GitHub instead of this
// path, no site-publish is auto-filed (a merge webhook would close that), and the spoke chat phrase still needs
// routing to POST /api/tenants/:slug/site-promote — the spoke agent skill that sends users here is not in this repo.

import { HttpError } from './http.js';
import { landPullRequest } from './merge-queue.js';

/** Channel of the site-publish requests this path files (requests.js create(): never the open gate). */
export const PROMOTE_CHANNEL = 'promote';
/** How long the auto-merge waits for the head commit's checks (REVIEW_AUTO_MERGE uses the same default). */
export const PROMOTE_WAIT_SECONDS = 600;
const SHA8 = (sha) => String(sha || '').slice(0, 8);

function sameSha(a, b) {
  if (!a || !b) return false;
  const x = String(a).toLowerCase();
  const y = String(b).toLowerCase();
  return x === y || (x.length >= 7 && (x.startsWith(y) || y.startsWith(x)));
}

/** The branch a promotion sha is pinned to: one branch per (tenant, sha), so a re-run is idempotent. */
export function promoteBranchName(slug, sha) {
  return `site-promote/${slug}-${String(sha || '').slice(0, 10)}`;
}

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
export function promotePrTitle(slug, sha) {
  return `Promote the current dev preview to main (${SHA8(sha)})`;
}

/** The spoke's preview branch (runners.js previewBranch; not imported, so this module stays dependency-light). */
export function sitePreviewBranch(slug) {
  return `site-preview/${slug}`;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/** Body of a preview-sha promotion: exact commit, from the preview branch, no merge and no publish on this path. */
export function previewPromotePrBody({ slug, sha, mainCompare }) {
  return [
    `Promotion of the ${slug} website preview into main at exactly commit \`${sha}\` from \`${sitePreviewBranch(slug)}\`. Later preview commits are not included.`,
    '',
    "Filed by the Control API promote-preview-sha path at the spoke agent's request. No file in this pull request was written by a model.",
    "This path opens the pull request only: it is not merged by this path, it waits for the normal checks and an independent review, and no site-publish is filed. Production publish stays the spoke admin's decision on a sha on main.",
    mainCompare === 'diverged'
      ? '\nThe preview has diverged from main: main has commits the preview does not. Check the diff for conflicts before approving.'
      : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function promotePrBody({ slug, sha, builtAt, devUrl = null }) {
  return [
    `Deterministic promotion of the ${slug} dev preview: exactly commit \`${sha}\`, the build the publisher reviewed${builtAt ? ` (built ${builtAt})` : ''}.`,
    '',
    'Filed by the Control API promote-current-dev path, not an authored change: no file in this pull request was written by a model.',
    'It merges only when the required checks are green and the source review has approved it (CODEOWNERS and the source-safety review are unchanged).',
    'When it merges, the Control API files exactly one needs-human site-publish for the merge sha; the publisher approves that in Pulse. No chat approval phrase is asked for.',
    devUrl ? `\nDev preview: ${devUrl}` : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

/**
 * May the promotion merge run? Required checks green (at least one completed, none failed, none pending) and an
 * approving review on the pull request from someone other than its author. Never true for red or pending checks.
 */
export function promotionMergeGate({
  checks,
  reviews,
  author = null,
  waitSeconds = PROMOTE_WAIT_SECONDS,
}) {
  if (!checks || checks.failed > 0)
    return {
      merge: false,
      reason: `checks failed on the head commit${checks?.names?.length ? ` (${checks.names.slice(0, 5).join(', ')})` : ''}`,
    };
  if (checks.unavailable)
    return { merge: false, reason: `CI is unavailable (${checks.unavailable})` };
  if (checks.pending > 0)
    return {
      merge: false,
      reason: `checks still pending after ${waitSeconds}s${checks.names?.length ? ` (${checks.names.slice(0, 5).join(', ')})` : ''}`,
    };
  if (!checks.total) return { merge: false, reason: 'no completed checks on the head commit' };
  const approved = (Array.isArray(reviews) ? reviews : []).filter(
    (r) => String(r.state || '').toUpperCase() === 'APPROVED' && r.author && r.author !== author,
  );
  if (!approved.length)
    return {
      merge: false,
      reason: 'the source review is not green: no approving review on the promotion pull request',
    };
  return { merge: true, approval: approved[0].author };
}

/**
 * A pending site-publish another sha than the one just filed: a stale forward release (an older preview or build),
 * superseded by the promote-current-dev publish. Approved and applied requests are being released and stay;
 * a request labeled rollback (payload.rollback true, or via rollback) stays possible and labeled.
 */
export function isStaleForwardRelease(row, keepSha) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!row || row.kind !== 'site-publish') return false;
  if (!['open', 'needs-human'].includes(row.status)) return false;
  if (row.payload?.rollback === true || row.payload?.via === 'rollback') return false;
  const sha = String(row.payload?.sha || '');
  return Boolean(sha && keepSha && !sameSha(sha, keepSha));
}

/**
 * What promoting `devSha` means against `mainSha`/`compare` (main...devSha): a pull request when dev is ahead,
 * a direct publish request when dev already serves a main commit (identical or behind), and a refusal when the
 * preview diverged (a human reconciles it; this path never force-merges).
 */
export function promotePlan({ devSha, mainSha, compare, mainTouchesSite = null }) {
  if (sameSha(devSha, mainSha)) return { action: 'request', reason: 'the dev build is main' };
  if (compare === 'behind' || compare === 'identical')
    return {
      action: 'request',
      reason: `the dev commit is ${compare === 'identical' ? 'on' : 'behind'} main`,
    };
  if (compare === 'ahead') return { action: 'pr' };
  if (compare === 'diverged' && mainTouchesSite === false) {
    return {
      action: 'pr',
      reason: 'the preview is behind main on non-site files only',
    };
  }
  return {
    action: 'refuse',
    reason: `the dev site serves ${SHA8(devSha)} which is ${compare || 'unknown'} of main; a diverged preview needs a human`,
  };
}

export class SitePromote {
  constructor({
    github,
    requests,
    siteRepos = {},
    devBuild,
    audit,
    now = Date.now,
    waitSeconds = PROMOTE_WAIT_SECONDS,
    pollSeconds = 10,
    sleep = null,
  } = {}) {
    this.github = github;
    this.requests = requests;
    this.siteRepos = siteRepos || {};
    this.devBuild = devBuild;
    this.audit = audit;
    this.now = now;
    this.waitSeconds = waitSeconds;
    this.pollSeconds = pollSeconds;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * POST /api/tenants/:slug/site-promote, the body-less call of current callers: start, then wait for the gate
   * inline (up to `waitSeconds`) and continue in the same call. `{sha}` is the preview-sha path: one pull
   * request, no merge, no site-publish. `principal` is the relayed caller (the tenant service token) and is
   * only the requester of record; it grants nothing — the site-publish this files is needs-human and the
   * publisher approves it with the one-use confirmation.
   */
  async promote(
    slug,
    {
      sha: wantedSha,
      actor = 'control-api',
      principal = null,
      waitSeconds = this.waitSeconds,
    } = {},
  ) {
    if (wantedSha !== undefined && wantedSha !== null)
      return this.promotePreviewSha(slug, wantedSha, { actor, principal });
    const begun = await this.start(slug, { actor, principal });
    if (begun.action !== 'pr') return begun;
    return this.continue(slug, {
      actor,
      principal,
      sha: begun.sha,
      pr: begun.pr.number,
      waitSeconds,
    });
  }

  /**
   * Step one. Ahead of main: open (or reuse) the exact-SHA promotion pull request and return its url and
   * number at once — no check wait, nothing merged, nothing filed. A dev build already on main files the one
   * needs-human site-publish directly. Diverged or unknown is refused before a branch, a pull request, or a
   * site-publish exists.
   */
  async start(slug, { actor = 'control-api', principal = null } = {}) {
    const repo = this.ready(slug);
    // Production publish and rollback stay with main or engineering (sitepublish.js): a runtime specialist
    // promotes neither, and the refusal comes before the pull request, not after the merge.
    await this.requests.refuseSpecialistSitePublish(slug, principal);
    const sha = await this.devSha(slug);
    const mainSha = await this.github.headSha(repo, 'main');
    const compare = await this.github.compareStatus(repo, 'main', sha);
    const mainTouchesSite =
      compare === 'diverged' ? await this.mainDeltaTouchesSite(repo, sha, mainSha) : null;
    const plan = promotePlan({
      devSha: sha,
      mainSha,
      compare,
      mainTouchesSite,
    });
    if (plan.action === 'refuse') throw new HttpError(409, plan.reason);
    if (plan.action === 'pr') {
      const branch = promoteBranchName(slug, sha);
      await this.ensureBranch(repo, branch, sha);
      const pr = await this.ensurePr(slug, repo, branch, sha);
      await this.audit.append({
        slug,
        event: 'site.promote',
        actor,
        subject: sha,
        data: { step: 'start', sha, branch, pr: pr.number, merged: false, mergeSha: null },
      });
      return {
        action: 'pr',
        sha,
        pr: { number: pr.number, url: pr.url },
        merged: false,
        mergeSha: null,
        reason:
          'the promotion pull request is open; the required checks and the source review decide the merge (site-promote continue)',
      };
    }
    // The dev build already serves a main commit: no promotion pull request, the publish request directly.
    const filed = await this.filePublish(slug, sha, {
      actor,
      principal,
      pr: null,
      origin: 'dev-on-main',
    });
    return {
      action: 'request',
      sha,
      reason: plan.reason,
      request: { id: filed.request.id, status: filed.request.status },
      filed: filed.filed,
      superseded: filed.superseded,
    };
  }

  /**
   * Step two: one promotionMergeGate check. A green gate merges the sha the promotion is pinned to and files
   * exactly one needs-human site-publish for the merge sha (channel promote: never approved, never applied).
   * Red, pending, draft, or a missing non-author approval leaves the pull request open and returns the gate
   * reason. A second continue of an already-merged promotion returns the same site-publish and files nothing
   * new. `sha` and `pr` pin the promotion start named; without them the current dev build is the promotion.
   * The pull request number must belong to a promotion for this tenant. `waitSeconds` is 0 here (one check);
   * the body-less call passes the existing budget and still waits inside that one continue.
   */
  async continue(
    slug,
    {
      actor = 'control-api',
      principal = null,
      sha: shaArg = null,
      pr: prArg = null,
      waitSeconds = 0,
    } = {},
  ) {
    const repo = this.ready(slug);
    await this.requests.refuseSpecialistSitePublish(slug, principal);
    let sha = shaArg ? String(shaArg) : null;
    let pr = null;
    if (prArg != null && prArg !== '') {
      const raw = typeof prArg === 'object' ? prArg.number : prArg;
      const number = Number(raw);
      const byNumber =
        Number.isInteger(number) && number > 0 ? await this.promotionPull(repo, number) : null;
      const head = String(byNumber?.headRef || '');
      const prefix = `site-promote/${slug}-`;
      // The pull request must be this tenant's exact-SHA promotion: a number from anywhere else never promotes here.
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (!byNumber || byNumber.baseRef !== 'main' || !head.startsWith(prefix)) {
        throw new HttpError(
          404,
          `pull request ${raw} is not a promotion pull request of tenant ${slug}`,
        );
      }
      if (sha && head !== promoteBranchName(slug, sha)) {
        throw new HttpError(
          409,
          `pull request ${raw} is ${head}, not the promotion ${promoteBranchName(slug, sha)}`,
        );
      }
      pr = byNumber;
      if (!sha) {
        // The sha the branch is pinned to (its name), never a head that moved after the review.
        sha = head.slice(prefix.length);
        if (pr.headSha && sameSha(pr.headSha, sha)) sha = pr.headSha;
      }
    }
    if (!sha) {
      sha = await this.devSha(slug);
      const mainSha = await this.github.headSha(repo, 'main');
      const compare = await this.github.compareStatus(repo, 'main', sha);
      const mainTouchesSite =
        compare === 'diverged' ? await this.mainDeltaTouchesSite(repo, sha, mainSha) : null;
      const plan = promotePlan({
        devSha: sha,
        mainSha,
        compare,
        mainTouchesSite,
      });
      if (plan.action === 'refuse') throw new HttpError(409, plan.reason);
      if (plan.action === 'request') {
        // The dev build already serves a main commit: the publish request (the one start filed, reused).
        const filed = await this.filePublish(slug, sha, {
          actor,
          principal,
          pr: null,
          origin: 'dev-on-main',
        });
        return {
          action: 'request',
          sha,
          reason: plan.reason,
          request: { id: filed.request.id, status: filed.request.status },
          filed: filed.filed,
          superseded: filed.superseded,
        };
      }
    }
    if (!pr) {
      pr = await this.openPromotion(repo, promoteBranchName(slug, sha));
      if (!pr) {
        // An earlier run may already have merged it (or a human did): the same site-publish, nothing new.
        pr = await this.mergedPromotion(repo, slug, sha);
        if (!pr)
          throw new HttpError(
            409,
            `there is no promotion pull request for ${SHA8(sha)}; start it with site-promote`,
          );
      }
    }
    return this.continuePromotion(slug, repo, sha, pr, { actor, principal, waitSeconds });
  }

  /** One gate check of the exact-SHA promotion pull request, then the merge and the one publish the merge files. */
  async continuePromotion(slug, repo, sha, pr, { actor, principal, waitSeconds }) {
    const merged = await this.mergeWhenGreen(repo, pr, sha, { waitSeconds });
    const branch = promoteBranchName(slug, sha);
    await this.audit.append({
      slug,
      event: 'site.promote',
      actor,
      subject: sha,
      data: {
        step: 'continue',
        sha,
        branch,
        pr: pr.number,
        merged: merged.merged,
        mergeSha: merged.sha || null,
        ...(merged.reason ? { reason: merged.reason } : {}),
      },
    });
    if (!merged.merged) {
      // The pull request stays open with the reason; nothing is filed or superseded.
      return {
        action: 'pr',
        sha,
        pr: { number: pr.number, url: pr.url },
        merged: false,
        mergeSha: null,
        ...(merged.reason ? { reason: merged.reason } : {}),
      };
    }
    const filed = await this.filePublish(slug, merged.sha, {
      actor,
      principal,
      pr: { number: pr.number, url: pr.url },
      origin: 'merge',
    });
    return {
      action: 'pr',
      sha,
      pr: { number: pr.number, url: pr.url },
      merged: true,
      mergeSha: merged.sha,
      already: Boolean(merged.already),
      request: { id: filed.request.id, status: filed.request.status },
      filed: filed.filed,
      superseded: filed.superseded,
    };
  }

  /** Whether commits on main absent from devSha touch site/**. Null when unreadable (fail closed). */
  async mainDeltaTouchesSite(repo, devSha, mainSha) {
    if (typeof this.github.compareCommits !== 'function') return null;
    try {
      const cmp = await this.github.compareCommits(repo, devSha, mainSha);
      if (!cmp || !Array.isArray(cmp.files)) return null;
      return cmp.files.some(
        (f) =>
          String(f?.filename || '').startsWith('site/') ||
          String(f?.previousFilename || '').startsWith('site/'),
      );
    } catch {
      return null;
    }
  }

  /** Content repo, dev-build hook, GitHub and requests, or 503 before any promotion work. */
  ready(slug) {
    const repo = this.siteRepos[slug];
    if (!repo)
      throw new HttpError(503, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    if (typeof this.devBuild !== 'function')
      throw new HttpError(
        503,
        'the dev build identity is not available (site-review read model not configured)',
      );
    if (!this.github || !this.requests)
      throw new HttpError(503, 'promote-current-dev is not configured (GitHub App, requests)');
    return repo;
  }

  /** The exact sha the dev site serves, or 409 when there is no reviewed build. */
  async devSha(slug) {
    const dev = await this.devBuild(slug);
    const sha = String(dev?.source?.sha || '');
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!dev || !dev.sourceHash || !dev.builtAt || !sha)
      throw new HttpError(
        409,
        'the dev site has no build manifest yet; there is no reviewed build to promote',
      );
    return sha;
  }

  /** One pull request, or null when GitHub has no such number. Other GitHub errors propagate. */
  async promotionPull(repo, number) {
    try {
      return await this.github.pullRequest(repo, number);
    } catch (err) {
      if (err?.status === 404) return null;
      throw err;
    }
  }

  /** The open exact-SHA promotion pull request for `branch` (base main), or null when there is none. */
  async openPromotion(repo, branch) {
    const open = await this.github.listPullRequests(repo, { state: 'open', perPage: 50 });
    return (open || []).find((p) => p.headRef === branch && p.baseRef === 'main') || null;
  }

  /**
   * The already-merged exact-SHA promotion pull request for `sha` (an earlier run, or a human merge), or null.
   * Matched on the head sha the pulls API returns; `headRef` is the same branch when a caller still has it.
   */
  async mergedPromotion(repo, slug, sha) {
    try {
      const merged = await this.github.listMergedPullRequests(repo, this.mergedWindow());
      const branch = promoteBranchName(slug, sha);
      return (
        (merged || []).find(
          (p) => p.baseRef === 'main' && (sameSha(p.headSha, sha) || p.headRef === branch),
        ) || null
      );
    } catch {
      return null; // a lookup failure is not a promotion failure: the caller is told to start one
    }
  }

  /** The window listMergedPullRequests understands (`until` is exclusive, so it sits just past now). */
  mergedWindow() {
    return {
      since: new Date(this.now() - 7 * 86400_000).toISOString(),
      until: new Date(this.now() + 60_000).toISOString(),
    };
  }

  /**
   * POST /api/tenants/:slug/site-promote with `{sha}`: one pull request from exactly `sha` (a commit on
   * site-preview/<slug>) into main. It opens the pull request and stops: no merge wait, no merge, no site-publish.
   * The normal checks, CODEOWNERS and an independent review decide the merge; the spoke admin decides the publish.
   * Refused (nothing created) for a malformed sha, a sha that is not on the preview branch, or one already on main.
   */
  async promotePreviewSha(slug, sha, { actor = 'control-api', principal = null } = {}) {
    if (typeof sha !== 'string' || !FULL_SHA_RE.test(sha))
      throw new HttpError(400, 'sha must be the 40-character commit sha on the preview branch');
    sha = sha.toLowerCase();
    const repo = this.siteRepos[slug];
    if (!repo)
      throw new HttpError(503, `tenant ${slug} has no content repository (RUNNER_TENANT_REPOS)`);
    if (!this.github) throw new HttpError(503, 'promote is not configured (GitHub App)');
    // Same rule as promote-current-dev: a runtime specialist hands the promotion to main or engineering.
    if (this.requests && typeof this.requests.refuseSpecialistSitePublish === 'function')
      await this.requests.refuseSpecialistSitePublish(slug, principal);
    const preview = sitePreviewBranch(slug);
    const onPreview = await this.github.compareStatus(repo, sha, preview);
    if (onPreview !== 'ahead' && onPreview !== 'identical') {
      throw new HttpError(
        409,
        `commit ${SHA8(sha)} is not on ${preview} (compare: ${onPreview || 'unknown'}); promote a sha the preview branch contains`,
      );
    }
    const mainCompare = await this.github.compareStatus(repo, 'main', sha);
    if (mainCompare === 'identical' || mainCompare === 'behind') {
      throw new HttpError(
        409,
        `commit ${SHA8(sha)} is already on main; there is nothing to promote (file site-publish for it from Pulse)`,
      );
    }
    if (mainCompare !== 'ahead' && mainCompare !== 'diverged')
      throw new HttpError(
        409,
        `commit ${SHA8(sha)} could not be compared with main (${mainCompare || 'unknown'})`,
      );
    const branch = promoteBranchName(slug, sha);
    await this.ensureBranch(repo, branch, sha);
    const pr = await this.ensurePr(slug, repo, branch, sha, {
      body: previewPromotePrBody({ slug, sha, mainCompare }),
    });
    await this.audit.append({
      slug,
      event: 'site.promote',
      actor,
      subject: sha,
      data: {
        mode: 'preview-sha',
        sha,
        branch,
        from: preview,
        pr: pr.number,
        merged: false,
        mainCompare,
      },
    });
    return {
      action: 'pr',
      sha,
      from: preview,
      branch,
      pr: { number: pr.number, url: pr.url },
      merged: false,
      mainCompare,
      publish: 'not filed',
    };
  }

  async ensureBranch(repo, branch, sha) {
    try {
      await this.github.createBranch(repo, { name: branch, sha });
      return;
    } catch (err) {
      if (!/already exists|reference/i.test(String(err?.message || err))) throw err;
    }
    // The branch exists (an earlier run): it must still point at the exact sha, or the promotion is not exact.
    const branches = await this.github.listBranches(repo);
    const found = (branches || []).find((b) => b.name === branch);
    if (!found || !sameSha(found.sha, sha)) {
      throw new HttpError(
        409,
        `the promotion branch ${branch} exists at another commit; this promotion is bound to ${SHA8(sha)}`,
      );
    }
  }

  async ensurePr(slug, repo, branch, sha, { body = null } = {}) {
    const open = await this.github.listPullRequests(repo, { state: 'open', perPage: 50 });
    const existing = (open || []).find((p) => p.headRef === branch && p.baseRef === 'main');
    if (existing) return existing;
    return this.github.createPullRequest(repo, {
      title: promotePrTitle(slug, sha),
      head: branch,
      base: 'main',
      body: body || promotePrBody({ slug, sha, builtAt: null }),
      draft: false,
    });
  }

  /**
   * Wait for the head commit's checks, then merge only through promotionMergeGate (checks green + approving
   * review), at exactly `sha`: a head that moved is never merged. Red, pending or unreviewed stays open with the
   * reason; nothing is forced.
   */
  async mergeWhenGreen(repo, pr, sha, { waitSeconds }) {
    const deadline = this.now() + waitSeconds * 1000;
    let checks = await this.github.commitChecks(repo, sha);
    while (checks.pending > 0 && this.now() < deadline) {
      await this.sleep(this.pollSeconds * 1000);
      checks = await this.github.commitChecks(repo, sha);
    }
    const fresh = await this.promotionPull(repo, pr.number);
    if (!fresh) return { merged: false, reason: 'the promotion pull request is gone' };
    if (fresh.merged) {
      const mergeSha = fresh.mergeCommit || (await this.mergeShaOf(repo, pr.number));
      // Without the merge sha there is nothing exact to file a publish for; never guess.
      if (!mergeSha)
        return {
          merged: false,
          reason:
            'already merged in an earlier run and its merge sha is unknown; file the site-publish for the merge sha from the Website page',
        };
      return { merged: true, sha: mergeSha, already: true };
    }
    const reviews = await this.github.listPullRequestReviews(repo, pr.number);
    const gate = promotionMergeGate({ checks, reviews, author: fresh.author, waitSeconds });
    if (!gate.merge) return { merged: false, reason: gate.reason, checks };
    if (fresh.state !== 'open' || fresh.draft)
      return {
        merged: false,
        reason: `the promotion pull request is ${fresh.draft ? 'a draft' : fresh.state}`,
      };
    if (!sameSha(fresh.headSha, sha))
      return {
        merged: false,
        reason: `the promotion branch moved to ${SHA8(fresh.headSha)}; this promotion is bound to ${SHA8(sha)}`,
      };
    const out = await landPullRequest(this.github, repo, pr.number, {
      method: 'squash',
      sha,
      base: 'main',
    });
    if (out.queued)
      return {
        merged: false,
        queued: true,
        position: out.position ?? null,
        reason: out.message || 'enqueued in the merge queue',
      };
    if (!out.merged)
      return {
        merged: false,
        reason: `GitHub refused the merge: ${out.message || 'unknown reason'}`,
      };
    return { merged: true, sha: out.sha || sha };
  }

  /** The squash merge commit of an already-merged promotion pull request (an earlier run of this path). */
  async mergeShaOf(repo, number) {
    try {
      const merged = await this.github.listMergedPullRequests(repo, this.mergedWindow());
      const hit = (merged || []).find((p) => p.number === number);
      if (hit?.mergeCommit) return hit.mergeCommit;
      // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
    } catch (err) {
      // fall through: the caller keeps the pinned sha as the merge sha
    }
    return null;
  }

  /**
   * File exactly one needs-human site-publish for `sha`: reuse a pending request for the same sha, else create
   * one (channel promote: never the open gate) and park it needs-human. Filing is not authorization — this never
   * sets approved. Then close stale forward-release requests as superseded (approval-disabled: closed requests
   * refuse every approval path).
   */
  async filePublish(slug, sha, { actor, principal, pr = null, origin }) {
    const pending = (await this.requests.list({ slug, limit: 200 })).filter(
      (r) =>
        r.kind === 'site-publish' &&
        ['open', 'needs-human'].includes(r.status) &&
        sameSha(r.payload?.sha, sha),
    );
    if (pending.length) return { request: pending[0], filed: false, reused: true };
    const r = await this.requests.create(
      slug,
      {
        kind: 'site-publish',
        summary: `Publish the website at ${SHA8(sha)} (promote current dev)`.slice(0, 500),
        payload: {
          sha: String(sha),
          channel: PROMOTE_CHANNEL,
          via: 'promote-current-dev',
          requestedBy: actor,
          origin,
          ...(pr ? { promotionPr: pr.number } : {}),
        },
      },
      principal,
    );
    const at = new Date(this.now()).toISOString();
    const note = `promote-current-dev: exact-SHA promotion ${origin === 'dev-on-main' ? 'of the reviewed dev build' : `merge of pull request #${pr?.number}`} at ${SHA8(sha)}; the publisher approves this in Pulse. Filing this request is not authorization.`;
    await this.requests.setState(r, 'needs-human', {
      decidedBy: 'control-api',
      note,
      approval: {
        kind: 'promote',
        decision: 'needs-human',
        at,
        ...(pr ? { promotionPr: pr.number } : {}),
      },
      actor: 'control-api',
    });
    const superseded = await this.supersedeStaleForwardReleases(slug, r.id, sha, actor);
    return { request: await this.requests.get(r.id), filed: true, superseded };
  }

  /** Close every pending site-publish for another sha (rollback-labeled ones exempt) as superseded. */
  async supersedeStaleForwardReleases(slug, keepId, keepSha, actor) {
    const stale = (await this.requests.list({ slug, limit: 200 }))
      .filter((r) => r.id !== keepId && r.kind === 'site-publish')
      .filter((r) => isStaleForwardRelease(r, keepSha));
    for (const r of stale) {
      await this.requests.setState(r, 'closed', {
        note: `superseded by the promote-current-dev publish request ${String(keepId).slice(0, 8)} for ${SHA8(keepSha)}; it can no longer be approved`,
        closeReason: 'superseded',
        trackingRef: keepId,
        actor: actor || 'control-api',
      });
    }
    return stale.map((r) => r.id);
  }
}
