// Spoke issue filing, Control API side (card 1906931252812842192). A spoke tenant token (the
// sidecar's loopback proxy, or the hub_issue_file MCP tool on the edge, which forwards the same
// tenant token) files one issue on the platform repo through the fleet GitHub App. The spoke holds
// no GitHub credential. The repo is fixed to cfg.repo (SPOKE_ISSUE_REPO, default axle, itself
// inside the issue allowlist). Filing applies the from:<spoke> label in repos.createIssue, redacts
// the body there, and audits every write as repo.write. Filing is on for every spoke unless
// cfg.enabled is false (SPOKE_ISSUE_ENABLED) or the slug is in cfg.optOut (SPOKE_ISSUE_OPT_OUT),
// and capped per UTC day (cfg.dailyCap, SPOKE_ISSUE_DAILY_CAP, default 10) over the linked support
// rows. Each filed issue also opens a `support` request whose payload names the issue. Reads
// (tree, file, code search, open issues, one issue, comments, and pull-request metadata) use
// the same fleet App. Comment and pull reads, and coordination writes, may name a repository
// on SPOKE_REPO_READ_ALLOWLIST. Any other name is refused and is not answered with the platform
// object. Coordination writes are a comment, an edit or delete of a comment this spoke created,
// and labels. Close and reopen are refused. Pushes, branch and ref writes,
// pull-request create, update, and merge, reviews, and repository settings stay refused.

import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';
import { mergeCallerKind } from './repomerge.js';
import {
  assessSpokeIssueCap,
  chainLock,
  SPOKE_ISSUE_DEFAULT_DAILY_CAP,
  SPOKE_ISSUE_DEFAULT_REPO,
  SPOKE_ISSUE_MARKER,
  spokeIssuePersona,
  spokeIssueStatusRows,
  spokeIssueSummary,
  utcDayStartMs,
} from './spoke-issue-contract.js';

export class SpokeIssueFiling {
  /**
   * @param {object} o
   * @param {object} o.repos Repos (fleet App writes)
   * @param {object} o.requests Requests (the linked support row and the cap's source)
   * @param {object} o.tenants tenant read model (mustExist)
   * @param {object} o.config {enabled, optOut, repo, dailyCap}
   */
  constructor({ repos, requests, tenants, config = {} }) {
    this.repos = repos;
    this.requests = requests;
    this.tenants = tenants;
    this.cfg = {
      enabled: true,
      optOut: [],
      repo: SPOKE_ISSUE_DEFAULT_REPO,
      dailyCap: SPOKE_ISSUE_DEFAULT_DAILY_CAP,
      ...config,
    };
    this.filingLocks = new Map();
  }

  get enabled() {
    return Boolean(this.repos && this.requests && this.tenants);
  }

  requireEnabled() {
    if (!this.enabled) throw new HttpError(503, 'spoke issue filing is not configured');
  }

  /** On for every spoke unless the fleet kill switch is off or this slug is opted out. */
  enabledFor(slug) {
    if (this.cfg.enabled === false) return false;
    const out = Array.isArray(this.cfg.optOut) ? this.cfg.optOut : [];
    return !out.includes(String(slug || ''));
  }

  filingRefusal(slug) {
    if (this.cfg.enabled === false)
      return 'spoke issue filing is off for this deployment (SPOKE_ISSUE_ENABLED)';
    return `spoke ${slug} is opted out of issue filing (SPOKE_ISSUE_OPT_OUT)`;
  }

  /**
   * File one issue as this spoke. The caller (app.js) has already checked the token is this
   * tenant's. Returns the issue (number, url) and the linked support request.
   */
  async file({ slug, persona, title, body, repo, principal, session = '' }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    const targetRepo =
      repo == null || String(repo).trim() === '' ? this.cfg.repo : String(repo).trim();
    const effectiveCap =
      typeof this.repos.spokeDailyCapFor === 'function'
        ? this.repos.spokeDailyCapFor(slug, this.cfg.dailyCap)
        : this.cfg.dailyCap;
    return chainLock(this.filingLocks, slug, async () => {
      const cap = assessSpokeIssueCap(await this.requests.supportRows(slug), {
        cap: effectiveCap,
      });
      let filedToday = cap.filedToday;
      // A GitHub issue whose support insert then failed still has a spoke-issue audit row.
      // Count that, or a retry files another issue without spending the cap.
      const caller = String(slug || '')
        .trim()
        .toLowerCase();
      if (typeof this.repos.audit?.countIssueFilings === 'function') {
        const audited = await this.repos.audit.countIssueFilings(
          this.repos.cfg.hubSlug,
          caller,
          utcDayStartMs(),
          ['spoke-issue'],
        );
        if (audited > filedToday) filedToday = audited;
      }
      if (filedToday >= cap.cap) {
        throw new HttpError(
          429,
          `spoke ${slug} filed ${filedToday} issues today (cap ${cap.cap}); file again tomorrow or follow the existing request`,
        );
      }
      const who = spokeIssuePersona(persona);
      const actor = principal ? actorOf(principal) : `tenant:${slug}`;
      const issue = await this.repos.createIssue({
        repo: targetRepo,
        title,
        body,
        actor,
        audit: { audit: `spoke ${slug}`, for: slug },
        spoke: { slug, persona: who },
        session,
        gatewaySlug: slug,
      });
      // The link the hub triages: a support request whose payload names the issue. The summary is
      // redacted here; requests.create audits the payload it is given.
      let request;
      try {
        request = await this.requests.create(
          slug,
          {
            kind: 'support',
            summary: redactSecrets(spokeIssueSummary(title, issue.number)).text,
            payload: {
              [SPOKE_ISSUE_MARKER]: {
                repo: issue.repo,
                number: issue.number,
                url: issue.url,
                filedBy: actor,
                filedAt: new Date().toISOString(),
              },
            },
          },
          principal,
        );
      } catch (err) {
        const detail =
          err instanceof HttpError
            ? err.message
            : String(err?.message || 'support request failed').slice(0, 200);
        throw new HttpError(
          502,
          `issue ${issue.url} was filed but the hub support request was not linked (${detail})`,
          {
            repo: issue.repo,
            number: issue.number,
            url: issue.url,
          },
        );
      }
      return {
        repo: issue.repo,
        number: issue.number,
        url: issue.url,
        labels: issue.labels,
        redactions: issue.redactions,
        requestId: request.id,
        requestStatus: request.status,
        remainingToday: Math.max(0, cap.cap - filedToday - 1),
      };
    });
  }

  /** Issues this spoke filed, from the linked support rows. Read-only, this spoke only. */
  async status({ slug }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    const rows = await this.requests.supportRows(slug);
    return { slug, count: spokeIssueStatusRows(rows).length, issues: spokeIssueStatusRows(rows) };
  }

  actor(slug, principal) {
    return principal ? actorOf(principal) : `tenant:${slug}`;
  }

  /** List only the repositories authorized for this spoke by its per-spoke policy. */
  async listRepos({ slug }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.listSpokeRepos(slug, { defaultRepo: this.cfg.repo });
  }

  /** Directory listing of an authorized repository for this spoke. Read-only. */
  async tree({ slug, path, ref, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeTree({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      path,
      ref,
      actor: this.actor(slug, principal),
    });
  }

  /** One text file of an authorized repository for this spoke. Read-only. */
  async readFile({ slug, path, ref, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeFile({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      path,
      ref,
      actor: this.actor(slug, principal),
    });
  }

  /** Code search in an authorized repository for this spoke. Issue search stays refused. */
  async search({ slug, q, page, perPage, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeSearch({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      q,
      page,
      perPage,
      actor: this.actor(slug, principal),
    });
  }

  /**
   * Issues in an authorized repository. The platform repo stays open-only and omits pull requests;
   * other authorized repositories support state=open|closed|all.
   */
  async issues({ slug, state, page, perPage, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeIssues({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      state,
      page,
      perPage,
      actor: this.actor(slug, principal),
    });
  }

  /**
   * One issue or pull request. Open platform issues are readable. A closed platform issue is
   * readable only when this spoke filed it. A pull request includes head SHA and branch.
   * owner is the slug, so the from:<slug> label is the ownership check.
   */
  async issue({ slug, number, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeIssue({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      number,
      actor: this.actor(slug, principal),
      owner: slug,
    });
  }

  /**
   * Comments on one issue or pull request. A pull request uses pullComments because
   * issueComments refuses platform pull requests. Read-only.
   */
  async comments({ slug, number, page, perPage, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    const actor = this.actor(slug, principal);
    const seen = await this.repos.readSpokeIssue({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      number,
      actor,
      owner: slug,
    });
    if (seen.pullRequest) {
      const out = await this.repos.pullComments({
        slug,
        repo: seen.repo,
        number,
        page,
        perPage,
        actor,
        spoke: true,
        defaultRepo: this.cfg.repo,
      });
      return { ...out, comments: out.issueComments || [] };
    }
    return this.repos.issueComments({
      slug,
      repo: seen.repo,
      number,
      page,
      perPage,
      actor,
      owner: slug,
      spoke: true,
      defaultRepo: this.cfg.repo,
    });
  }

  /** One comment by id, in the named repository only. Read-only. */
  async comment({ slug, id, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokeComment({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      id,
      actor: this.actor(slug, principal),
      owner: slug,
    });
  }

  /** List pull requests in an authorized repository for this spoke. Read-only. */
  async pulls({ slug, repo, state, page, perPage, head, base, sort, direction, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.readSpokePulls({
      slug,
      repo,
      defaultRepo: this.cfg.repo,
      state,
      page,
      perPage,
      head,
      base,
      sort,
      direction,
      actor: this.actor(slug, principal),
    });
  }

  /** Pull-request metadata: title, body, state, head SHA, head branch, and base. Read-only. */
  async pull({ slug, number, principal, repo }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    const pr = await this.repos.pull({
      slug,
      repo,
      number,
      actor: this.actor(slug, principal),
      spoke: true,
      defaultRepo: this.cfg.repo,
    });
    return {
      ...pr,
      branch: pr.branch || pr.headRef || null,
      base: pr.base || pr.baseRef || null,
    };
  }

  writeAudit(slug) {
    return { audit: `spoke ${slug}`, for: slug };
  }

  /** Post a comment on an issue or pull request. Same kill switch and daily cap as filing. */
  async createComment({ slug, number, body, repo, persona, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeCreateComment({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      body,
      slug,
      persona: spokeIssuePersona(persona),
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Edit a comment this spoke created. */
  async updateComment({ slug, id, body, repo, persona, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeUpdateComment({
      repo,
      defaultRepo: this.cfg.repo,
      id,
      body,
      slug,
      persona: spokeIssuePersona(persona),
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Delete a comment this spoke created. */
  async deleteComment({ slug, id, repo, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeDeleteComment({
      repo,
      defaultRepo: this.cfg.repo,
      id,
      slug,
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Add or remove existing labels on an issue or pull request. */
  async setLabels({ slug, number, add, remove, repo, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeSetLabels({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      add,
      remove,
      slug,
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Toggle pull request draft/ready when explicitly granted via pull-draft-ready in spokePolicies. */
  async setDraft({ slug, number, draft, repo, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeSetDraft({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      draft,
      slug,
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Submit a pull request review when explicitly granted via pull-review in spokePolicies. */
  async submitReview({ slug, number, event, body, repo, persona, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeSubmitReview({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      event,
      body,
      slug,
      persona: spokeIssuePersona(persona),
      actor: this.actor(slug, principal),
      callerKind: mergeCallerKind(principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Close or reopen an issue when explicitly granted via close-issue in spokePolicies. */
  async setIssueState({ slug, number, state, repo, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeSetIssueState({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      state,
      slug,
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Close or reopen a pull request when explicitly granted via close-pull in spokePolicies. */
  async setPullState({ slug, number, state, repo, principal }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    if (!this.enabledFor(slug)) throw new HttpError(403, this.filingRefusal(slug));
    return this.repos.spokeSetPullState({
      repo,
      defaultRepo: this.cfg.repo,
      number,
      state,
      slug,
      actor: this.actor(slug, principal),
      audit: this.writeAudit(slug),
      cap: this.cfg.dailyCap,
    });
  }

  /** Paginated, redacted pull-request diff. Read-only. */
  async pullDiff({ slug, number, principal, repo, headSha, page, offset, limit }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.pullDiff({
      slug,
      repo,
      number,
      headSha,
      page,
      offset,
      limit,
      actor: this.actor(slug, principal),
      spoke: true,
      defaultRepo: this.cfg.repo,
    });
  }

  /** Paginated files changed in a pull request, with offset-paginated redacted patches. Read-only. */
  async pullFiles({
    slug,
    number,
    principal,
    repo,
    headSha,
    page,
    perPage,
    patchOffset,
    patchLimit,
  }) {
    this.requireEnabled();
    await this.tenants.mustExist(slug);
    return this.repos.pullFiles({
      slug,
      repo,
      number,
      headSha,
      page,
      perPage,
      patchOffset,
      patchLimit,
      actor: this.actor(slug, principal),
      spoke: true,
      defaultRepo: this.cfg.repo,
    });
  }
}
