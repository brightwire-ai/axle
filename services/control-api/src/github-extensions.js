// Opt-in, default-off Phase 3 GitHub Platform Extensions (Projects v2 GraphQL, Sub-Issues,
// Check Runs, Deployment Statuses, and Discussions).
// Gated strictly by GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true' (503 when off), REPOS_ALLOWLIST
// via Repos.resolve() (403 for unlisted repos), repos:read for reads, and repos:write +
// hub-admin/hub-agent for writes. Tenants, coding-agents, auditors, and unprivileged observers
// are always refused. Check runs never bypass required CI or SF-P3 review gates.

import { validateRef } from './digest.js';
import { HttpError } from './http.js';
import { INDEPENDENT_REVIEW_CONTEXT } from './independent-review.js';
import { mapLimit } from './pullsweep.js';
import { redactSecrets } from './redact.js';
import { validateNumber, validatePage, validatePerPage } from './repos.js';

export const EXT_MAX_PROJECT_ITEMS = 50;
export const EXT_MAX_SUB_ISSUES = 50;
export const EXT_MAX_DEPLOYMENTS = 20;
export const EXT_MAX_DISCUSSIONS = 30;
export const EXT_MAX_TITLE_CHARS = 300;
export const EXT_MAX_SUMMARY_CHARS = 2000;
export const EXT_MAX_TEXT_CHARS = 4000;

const SHA_RE = /^[0-9a-f]{40}$/i;
const CURSOR_RE = /^[A-Za-z0-9_=+./:-]{1,256}$/;
const ENV_NAME_RE = /^[A-Za-z0-9._:/-]{1,100}$/;
const CATEGORY_ID_RE = /^[A-Za-z0-9_=-]{1,100}$/;
const CHECK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,99}$/;
const EXTERNAL_ID_RE = /^[A-Za-z0-9._:/-]{1,100}$/;
const CHECK_STATUSES = new Set(['queued', 'in_progress', 'completed']);
const CHECK_CONCLUSIONS = new Set([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
]);

// Reserved CI and SF-P3 check names that must never be forged or bypassed via repos_check_run.
const RESERVED_CHECK_NAMES = new Set([
  INDEPENDENT_REVIEW_CONTEXT.toLowerCase(),
  'ci required',
  'dco sign-off',
  'secrets (gitleaks)',
  'layering law (core knows no tenants)',
  'docs present and linked',
  'charts (chart test suites)',
  'analyze (javascript-typescript)',
  'analyze (python)',
]);

const RESERVED_CHECK_PREFIXES = ['axle/', 'ci / ', 'ci/'];

const PROJECTS_LIST_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    projectsV2(first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        number
        title
        shortDescription
        closed
        url
        updatedAt
        fields(first: 30) {
          nodes {
            ... on ProjectV2FieldCommon { id name dataType }
          }
        }
      }
    }
  }
}`;

const PROJECT_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    projectV2(number: $number) {
      id
      number
      title
      shortDescription
      closed
      url
      updatedAt
      fields(first: 50) {
        nodes {
          ... on ProjectV2FieldCommon { id name dataType }
        }
      }
      items(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          type
          isArchived
          createdAt
          updatedAt
          content {
            __typename
            ... on Issue { number title state url repository { nameWithOwner } }
            ... on PullRequest { number title state url repository { nameWithOwner } }
            ... on DraftIssue { title body }
          }
          fieldValues(first: 20) {
            nodes {
              __typename
              ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
              ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
              ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
              ... on ProjectV2ItemFieldSingleSelectValue { name optionId field { ... on ProjectV2FieldCommon { name } } }
              ... on ProjectV2ItemFieldIterationValue { title startDate duration field { ... on ProjectV2FieldCommon { name } } }
            }
          }
        }
      }
    }
  }
}`;

const DISCUSSIONS_LIST_QUERY = `query($owner: String!, $name: String!, $first: Int!, $after: String, $categoryId: ID) {
  repository(owner: $owner, name: $name) {
    discussions(first: $first, after: $after, categoryId: $categoryId, orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        number
        title
        body
        url
        createdAt
        updatedAt
        closed
        locked
        author { login }
        category { id name slug isAnswerable }
        comments { totalCount }
      }
    }
  }
}`;

const DISCUSSION_DETAIL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      id
      number
      title
      body
      url
      createdAt
      updatedAt
      closed
      locked
      author { login }
      category { id name slug isAnswerable }
      answer { id body createdAt author { login } }
      comments(first: $first, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          body
          createdAt
          updatedAt
          isAnswer
          url
          author { login }
          replies(first: 10) {
            nodes {
              id
              body
              createdAt
              author { login }
            }
          }
        }
      }
    }
  }
}`;

function redactBound(value, maxChars) {
  if (value == null) return '';
  const clipped = String(value).slice(0, maxChars);
  return redactSecrets(clipped).text;
}

function validateCursor(cursor) {
  if (cursor == null || cursor === '') return null;
  const s = String(cursor).trim();
  if (!CURSOR_RE.test(s)) throw new HttpError(400, 'cursor is malformed');
  return s;
}

function validateBoundedInt(raw, name, dflt, max) {
  if (raw == null || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new HttpError(400, `${name} must be an integer from 1 to ${max}`);
  }
  return n;
}

function validateHttpsUrl(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (s.length > 500) throw new HttpError(400, 'detailsUrl exceeds 500 chars');
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new HttpError(400, 'detailsUrl must be a valid https URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'detailsUrl must use https://');
  }
  return parsed.toString();
}

function isReservedCheckName(name, requiredContexts = []) {
  const lower = String(name || '')
    .trim()
    .toLowerCase();
  if (!lower) return true;
  if (RESERVED_CHECK_NAMES.has(lower)) return true;
  if (RESERVED_CHECK_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  return requiredContexts.some((ctx) => String(ctx || '').toLowerCase() === lower);
}

function repoFromUrl(url) {
  const m = String(url || '').match(/\/repos\/([^/]+\/[^/]+)(?:$|[/?#])/);
  return m ? m[1] : null;
}

function mapFieldValue(fv) {
  if (!fv || typeof fv !== 'object') return null;
  const fieldName = fv.field?.name || null;
  const type = fv.__typename || '';
  if (type === 'ProjectV2ItemFieldTextValue') {
    return { field: fieldName, type: 'text', value: redactBound(fv.text || '', 500) };
  }
  if (type === 'ProjectV2ItemFieldNumberValue') {
    return { field: fieldName, type: 'number', value: fv.number ?? null };
  }
  if (type === 'ProjectV2ItemFieldDateValue') {
    return { field: fieldName, type: 'date', value: fv.date || null };
  }
  if (type === 'ProjectV2ItemFieldSingleSelectValue') {
    return {
      field: fieldName,
      type: 'single_select',
      value: redactBound(fv.name || '', 120),
      optionId: fv.optionId || null,
    };
  }
  if (type === 'ProjectV2ItemFieldIterationValue') {
    return {
      field: fieldName,
      type: 'iteration',
      value: redactBound(fv.title || '', 120),
      startDate: fv.startDate || null,
      duration: fv.duration ?? null,
    };
  }
  return null;
}

function mapProjectContent(content, allowedRepoFn) {
  if (!content || typeof content !== 'object') return null;
  const type = content.__typename || 'Unknown';
  if (type === 'DraftIssue') {
    return {
      type,
      title: redactBound(content.title || '', EXT_MAX_TITLE_CHARS),
      body: redactBound(content.body || '', EXT_MAX_SUMMARY_CHARS),
    };
  }
  const contentRepo = content.repository?.nameWithOwner || null;
  const sameOrAllowed = !contentRepo || allowedRepoFn(contentRepo);
  return {
    type,
    repo: contentRepo,
    number: content.number ?? null,
    state: content.state || null,
    url: sameOrAllowed ? content.url || null : null,
    title: sameOrAllowed
      ? redactBound(content.title || '', EXT_MAX_TITLE_CHARS)
      : '[external repo]',
  };
}

function mapProjectFields(nodes) {
  return (Array.isArray(nodes) ? nodes : [])
    .filter((f) => f?.name)
    .map((f) => ({
      id: f.id || null,
      name: redactBound(f.name, 120),
      dataType: f.dataType || null,
    }));
}

function mapProjectSummary(p) {
  return {
    id: p.id,
    number: p.number,
    title: redactBound(p.title || '', EXT_MAX_TITLE_CHARS),
    shortDescription: redactBound(p.shortDescription || '', EXT_MAX_SUMMARY_CHARS),
    closed: Boolean(p.closed),
    url: p.url || null,
    updatedAt: p.updatedAt || null,
    fields: mapProjectFields(p.fields?.nodes),
  };
}

function mapDeployment(d, statuses = null) {
  const out = {
    id: d.id,
    environment: d.environment || null,
    ref: d.ref || null,
    sha: d.sha || null,
    task: d.task || null,
    description: redactBound(d.description || '', EXT_MAX_SUMMARY_CHARS),
    creator: d.creator?.login || null,
    createdAt: d.created_at || null,
    updatedAt: d.updated_at || null,
  };
  if (Array.isArray(statuses)) {
    out.statuses = statuses.map((s) => ({
      id: s.id,
      state: s.state || null,
      description: redactBound(s.description || '', EXT_MAX_SUMMARY_CHARS),
      environment: s.environment || null,
      environmentUrl: s.environment_url || null,
      logUrl: s.log_url || null,
      creator: s.creator?.login || null,
      createdAt: s.created_at || null,
      updatedAt: s.updated_at || null,
    }));
  }
  return out;
}

export class GitHubExtensions {
  constructor({ github, repos, audit, config = {} }) {
    this.github = github;
    this.repos = repos;
    this.audit = audit;
    this.cfg = {
      enabled: false,
      allowSubIssueLink: false,
      ...config,
    };
  }

  get enabled() {
    return Boolean(this.cfg.enabled && this.github && this.repos?.enabled);
  }

  requireEnabled() {
    if (!this.cfg.enabled) {
      throw new HttpError(
        503,
        'GitHub platform extensions are disabled (GITHUB_PLATFORM_EXTENSIONS_ENABLED is not true)',
      );
    }
    this.repos.requireEnabled();
  }

  async gh(promise) {
    return this.repos.gh(promise);
  }

  /** Projects v2 GraphQL read: lists repository projects or reads one project's fields & items. */
  async listProjects({ repo, projectNumber, limit, cursor, actor }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    const [owner, name] = r.split('/');
    const first = validateBoundedInt(limit, 'limit', 20, EXT_MAX_PROJECT_ITEMS);
    const after = validateCursor(cursor);

    if (projectNumber != null && projectNumber !== '') {
      const number = validateNumber(projectNumber);
      const data = await this.gh(
        this.github.graphql(PROJECT_DETAIL_QUERY, { owner, name, number, first, after }),
      );
      const project = data?.repository?.projectV2;
      if (!project?.id) {
        throw new HttpError(404, `project #${number} was not found on ${r}`);
      }
      const items = (Array.isArray(project.items?.nodes) ? project.items.nodes : []).map((it) => ({
        id: it.id,
        type: it.type || null,
        isArchived: Boolean(it.isArchived),
        createdAt: it.createdAt || null,
        updatedAt: it.updatedAt || null,
        content: mapProjectContent(it.content, (full) => this.repos.allowed(full)),
        fieldValues: (Array.isArray(it.fieldValues?.nodes) ? it.fieldValues.nodes : [])
          .map(mapFieldValue)
          .filter(Boolean),
      }));
      await this.repos.record(actor, r, {
        op: 'projects-detail',
        projectNumber: number,
        count: items.length,
      });
      return {
        repo: r,
        project: {
          ...mapProjectSummary(project),
          pageInfo: {
            hasNextPage: Boolean(project.items?.pageInfo?.hasNextPage),
            endCursor: project.items?.pageInfo?.endCursor || null,
          },
          items,
        },
      };
    }

    const data = await this.gh(
      this.github.graphql(PROJECTS_LIST_QUERY, { owner, name, first, after }),
    );
    const conn = data?.repository?.projectsV2;
    if (!data?.repository || !conn) {
      throw new HttpError(404, `repository ${r} projects were not found`);
    }
    const projects = (Array.isArray(conn.nodes) ? conn.nodes : [])
      .filter(Boolean)
      .map(mapProjectSummary);
    await this.repos.record(actor, r, { op: 'projects-list', count: projects.length });
    return {
      repo: r,
      pageInfo: {
        hasNextPage: Boolean(conn.pageInfo?.hasNextPage),
        endCursor: conn.pageInfo?.endCursor || null,
      },
      count: projects.length,
      projects,
    };
  }

  /** List bounded sub-issues of an issue within an allowlisted repository. */
  async listSubIssues({ repo, number, page, perPage, actor }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    const n = validateNumber(number);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 30, EXT_MAX_SUB_ISSUES);
    const batch = await this.gh(
      this.github.api('GET', `/repos/${r}/issues/${n}/sub_issues?per_page=${per}&page=${pg}`),
    );
    const list = Array.isArray(batch) ? batch : [];
    const subIssues = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const itemRepo =
        item.repository?.full_name || repoFromUrl(item.repository_url || item.url) || r;
      if (itemRepo !== r && !this.repos.allowed(itemRepo)) continue;
      subIssues.push({
        id: item.id ?? null,
        repo: itemRepo,
        number: item.number ?? null,
        title: redactBound(item.title || '', EXT_MAX_TITLE_CHARS),
        state: item.state || null,
        author: item.user?.login || null,
        url: item.html_url || null,
      });
    }
    await this.repos.record(actor, r, {
      op: 'sub-issues-list',
      number: n,
      count: subIssues.length,
    });
    return {
      repo: r,
      issueNumber: n,
      page: pg,
      perPage: per,
      count: subIssues.length,
      hasNext: list.length === per,
      subIssues,
    };
  }

  /** Opt-in link of an existing sub-issue within the same allowlisted repository. */
  async linkSubIssue({ repo, number, subIssueNumber, actor, audit }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    if (!this.cfg.allowSubIssueLink) {
      throw new HttpError(
        403,
        'sub-issue linking is opt-in and disabled (GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED is not true)',
      );
    }
    const parentNumber = validateNumber(number);
    const childNumber = validateNumber(subIssueNumber);
    if (parentNumber === childNumber) {
      throw new HttpError(400, 'cannot link an issue as a sub-issue of itself');
    }
    const child = await this.gh(this.github.api('GET', `/repos/${r}/issues/${childNumber}`));
    if (!child?.id) {
      throw new HttpError(404, `issue ${r}#${childNumber} was not found`);
    }
    if (child.pull_request) {
      throw new HttpError(400, 'sub-issue cannot be a pull request');
    }
    const linked = await this.gh(
      this.github.api('POST', `/repos/${r}/issues/${parentNumber}/sub_issues`, {
        sub_issue_id: child.id,
      }),
    );
    await this.repos.finishWrite(actor, r, {
      op: 'sub-issue-link',
      number: parentNumber,
      subIssueNumber: childNumber,
      subIssueId: child.id,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      issueNumber: parentNumber,
      subIssueNumber: linked?.number ?? childNumber,
      subIssueId: linked?.id ?? child.id,
      title: redactBound(linked?.title ?? child.title ?? '', EXT_MAX_TITLE_CHARS),
      state: linked?.state || child.state || null,
      audit: audit.audit,
    };
  }

  /**
   * Create or update a bounded check run on a commit SHA.
   * Refuses reserved CI and SF-P3 gate contexts (plus required branch protection contexts) so this
   * helper can never bypass required checks or independent review.
   */
  async upsertCheckRun({
    repo,
    checkRunId,
    name,
    headSha,
    status,
    conclusion,
    title,
    summary,
    text,
    detailsUrl,
    externalId,
    actor,
    audit,
  }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    const isUpdate = checkRunId != null && checkRunId !== '';
    const runId = isUpdate ? validateNumber(checkRunId) : null;

    let cleanName = '';
    if (name != null && name !== '') {
      cleanName = String(name).trim();
      if (isReservedCheckName(cleanName)) {
        throw new HttpError(
          403,
          `check run ${cleanName} cannot bypass or spoof required CI or SF-P3 gates`,
        );
      }
      if (!CHECK_NAME_RE.test(cleanName)) {
        throw new HttpError(400, 'check run name is invalid');
      }
    } else if (!isUpdate) {
      throw new HttpError(400, 'name is required when creating a check run');
    }

    let cleanSha = '';
    if (headSha != null && headSha !== '') {
      cleanSha = String(headSha).trim().toLowerCase();
      if (!SHA_RE.test(cleanSha)) {
        throw new HttpError(400, 'headSha must be a 40-character hex sha');
      }
    } else if (!isUpdate) {
      throw new HttpError(400, 'headSha is required when creating a check run');
    }

    const cleanStatus = String(status || '')
      .trim()
      .toLowerCase();
    if (!CHECK_STATUSES.has(cleanStatus)) {
      throw new HttpError(400, 'status must be queued, in_progress, or completed');
    }
    let cleanConclusion;
    if (cleanStatus === 'completed') {
      cleanConclusion = String(conclusion || '')
        .trim()
        .toLowerCase();
      if (!CHECK_CONCLUSIONS.has(cleanConclusion)) {
        throw new HttpError(
          400,
          `conclusion is required when status is completed (${[...CHECK_CONCLUSIONS].join(', ')})`,
        );
      }
    } else if (conclusion != null && conclusion !== '') {
      throw new HttpError(400, 'conclusion is only allowed when status is completed');
    }

    const cleanDetailsUrl = validateHttpsUrl(detailsUrl);
    let cleanExternalId;
    if (externalId != null && externalId !== '') {
      cleanExternalId = String(externalId).trim();
      if (!EXTERNAL_ID_RE.test(cleanExternalId)) {
        throw new HttpError(400, 'externalId is invalid');
      }
    }

    let output;
    if (title != null || summary != null || text != null) {
      const cleanTitle = redactBound(
        String(title ?? cleanName ?? 'Check run')
          .replace(/[\r\n]+/g, ' ')
          .trim(),
        200,
      );
      const cleanSummary = redactBound(String(summary ?? ''), EXT_MAX_SUMMARY_CHARS);
      const cleanText = text != null ? redactBound(String(text), EXT_MAX_TEXT_CHARS) : undefined;
      output = {
        title: cleanTitle || 'Check run',
        summary: cleanSummary,
        ...(cleanText !== undefined ? { text: cleanText } : {}),
      };
    }

    let requiredContexts = [];
    if (
      cleanName &&
      typeof this.github.defaultBranch === 'function' &&
      typeof this.github.requiredStatusContexts === 'function'
    ) {
      try {
        const branch = await this.gh(this.github.defaultBranch(r));
        requiredContexts = await this.gh(this.github.requiredStatusContexts(r, branch));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) requiredContexts = [];
        else throw err;
      }
    }

    if (cleanName && isReservedCheckName(cleanName, requiredContexts)) {
      throw new HttpError(
        403,
        `check run ${cleanName} cannot bypass or spoof required CI or SF-P3 gates`,
      );
    }

    if (isUpdate && typeof this.github.api === 'function') {
      const existing = await this.gh(this.github.api('GET', `/repos/${r}/check-runs/${runId}`));
      if (existing?.name && isReservedCheckName(existing.name, requiredContexts)) {
        throw new HttpError(
          403,
          `check run ${existing.name} cannot bypass or spoof required CI or SF-P3 gates`,
        );
      }
    }

    const payload = {
      ...(cleanName ? { name: cleanName } : {}),
      ...(cleanSha ? { head_sha: cleanSha } : {}),
      status: cleanStatus,
      ...(cleanConclusion ? { conclusion: cleanConclusion } : {}),
      ...(cleanDetailsUrl ? { details_url: cleanDetailsUrl } : {}),
      ...(cleanExternalId ? { external_id: cleanExternalId } : {}),
      ...(output ? { output } : {}),
    };

    const res = await this.gh(
      isUpdate
        ? this.github.api('PATCH', `/repos/${r}/check-runs/${runId}`, payload)
        : this.github.api('POST', `/repos/${r}/check-runs`, payload),
    );
    await this.repos.finishWrite(actor, r, {
      op: isUpdate ? 'check-run-update' : 'check-run-create',
      checkRunId: res?.id ?? runId,
      name: res?.name || cleanName || null,
      headSha: res?.head_sha || cleanSha || null,
      status: res?.status || cleanStatus,
      conclusion: res?.conclusion ?? cleanConclusion ?? null,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      id: res?.id ?? runId,
      name: res?.name || cleanName || null,
      headSha: res?.head_sha || cleanSha || null,
      status: res?.status || cleanStatus,
      conclusion: res?.conclusion ?? cleanConclusion ?? null,
      url: res?.html_url || null,
      audit: audit.audit,
    };
  }

  /** List bounded deployments and their statuses for an allowlisted repository. */
  async listDeployments({ repo, environment, ref, deploymentId, page, perPage, actor }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 10, EXT_MAX_DEPLOYMENTS);

    if (deploymentId != null && deploymentId !== '') {
      const id = validateNumber(deploymentId);
      const dep = await this.gh(this.github.api('GET', `/repos/${r}/deployments/${id}`));
      if (!dep?.id) throw new HttpError(404, `deployment ${id} was not found on ${r}`);
      const statuses = await this.gh(
        this.github.api('GET', `/repos/${r}/deployments/${id}/statuses?per_page=${per}&page=${pg}`),
      );
      const mapped = mapDeployment(dep, Array.isArray(statuses) ? statuses : []);
      await this.repos.record(actor, r, {
        op: 'deployment-statuses',
        deploymentId: id,
        count: mapped.statuses.length,
      });
      return { repo: r, deployment: mapped };
    }

    const qs = new URLSearchParams({ per_page: String(per), page: String(pg) });
    if (environment != null && environment !== '') {
      const envName = String(environment).trim();
      if (!ENV_NAME_RE.test(envName)) throw new HttpError(400, 'environment is invalid');
      qs.set('environment', envName);
    }
    if (ref != null && ref !== '') {
      qs.set('ref', validateRef(ref));
    }

    const list = await this.gh(this.github.api('GET', `/repos/${r}/deployments?${qs.toString()}`));
    const items = Array.isArray(list) ? list.slice(0, per) : [];
    const deployments = await mapLimit(items, 5, async (dep) => {
      let statuses = [];
      try {
        const s = await this.gh(
          this.github.api('GET', `/repos/${r}/deployments/${dep.id}/statuses?per_page=5&page=1`),
        );
        statuses = Array.isArray(s) ? s : [];
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 404)) throw err;
      }
      return mapDeployment(dep, statuses);
    });
    await this.repos.record(actor, r, { op: 'deployments-list', count: deployments.length });
    return {
      repo: r,
      page: pg,
      perPage: per,
      count: deployments.length,
      hasNext: items.length === per,
      deployments,
    };
  }

  /** List bounded discussions or read one discussion and its comments via GraphQL. */
  async listDiscussions({ repo, discussionNumber, categoryId, limit, cursor, actor }) {
    this.requireEnabled();
    const r = this.repos.resolve(repo);
    const [owner, name] = r.split('/');
    const first = validateBoundedInt(limit, 'limit', 20, EXT_MAX_DISCUSSIONS);
    const after = validateCursor(cursor);

    if (discussionNumber != null && discussionNumber !== '') {
      const number = validateNumber(discussionNumber);
      const data = await this.gh(
        this.github.graphql(DISCUSSION_DETAIL_QUERY, { owner, name, number, first, after }),
      );
      const d = data?.repository?.discussion;
      if (!d?.id) {
        throw new HttpError(404, `discussion #${number} was not found on ${r}`);
      }
      const comments = (Array.isArray(d.comments?.nodes) ? d.comments.nodes : []).map((c) => ({
        id: c.id,
        author: c.author?.login || null,
        body: redactBound(c.body || '', EXT_MAX_SUMMARY_CHARS),
        isAnswer: Boolean(c.isAnswer),
        createdAt: c.createdAt || null,
        updatedAt: c.updatedAt || null,
        url: c.url || null,
        replies: (Array.isArray(c.replies?.nodes) ? c.replies.nodes : []).map((rp) => ({
          id: rp.id,
          author: rp.author?.login || null,
          body: redactBound(rp.body || '', 1000),
          createdAt: rp.createdAt || null,
        })),
      }));
      await this.repos.record(actor, r, {
        op: 'discussion-detail',
        number,
        count: comments.length,
      });
      return {
        repo: r,
        discussion: {
          id: d.id,
          number: d.number,
          title: redactBound(d.title || '', EXT_MAX_TITLE_CHARS),
          body: redactBound(d.body || '', EXT_MAX_TEXT_CHARS),
          url: d.url || null,
          closed: Boolean(d.closed),
          locked: Boolean(d.locked),
          author: d.author?.login || null,
          category: d.category
            ? {
                id: d.category.id || null,
                name: redactBound(d.category.name || '', 120),
                slug: d.category.slug || null,
                isAnswerable: Boolean(d.category.isAnswerable),
              }
            : null,
          answer: d.answer
            ? {
                id: d.answer.id || null,
                author: d.answer.author?.login || null,
                body: redactBound(d.answer.body || '', EXT_MAX_SUMMARY_CHARS),
                createdAt: d.answer.createdAt || null,
              }
            : null,
          createdAt: d.createdAt || null,
          updatedAt: d.updatedAt || null,
          commentsTotal: d.comments?.totalCount ?? comments.length,
          pageInfo: {
            hasNextPage: Boolean(d.comments?.pageInfo?.hasNextPage),
            endCursor: d.comments?.pageInfo?.endCursor || null,
          },
          comments,
        },
      };
    }

    let cleanCategory = null;
    if (categoryId != null && categoryId !== '') {
      cleanCategory = String(categoryId).trim();
      if (!CATEGORY_ID_RE.test(cleanCategory)) {
        throw new HttpError(400, 'categoryId is invalid');
      }
    }
    const data = await this.gh(
      this.github.graphql(DISCUSSIONS_LIST_QUERY, {
        owner,
        name,
        first,
        after,
        categoryId: cleanCategory,
      }),
    );
    const conn = data?.repository?.discussions;
    if (!data?.repository || !conn) {
      throw new HttpError(404, `repository ${r} discussions were not found`);
    }
    const discussions = (Array.isArray(conn.nodes) ? conn.nodes : []).filter(Boolean).map((d) => ({
      id: d.id,
      number: d.number,
      title: redactBound(d.title || '', EXT_MAX_TITLE_CHARS),
      body: redactBound(d.body || '', EXT_MAX_SUMMARY_CHARS),
      url: d.url || null,
      closed: Boolean(d.closed),
      locked: Boolean(d.locked),
      author: d.author?.login || null,
      category: d.category
        ? {
            id: d.category.id || null,
            name: redactBound(d.category.name || '', 120),
            slug: d.category.slug || null,
            isAnswerable: Boolean(d.category.isAnswerable),
          }
        : null,
      commentsTotal: d.comments?.totalCount ?? 0,
      createdAt: d.createdAt || null,
      updatedAt: d.updatedAt || null,
    }));
    await this.repos.record(actor, r, { op: 'discussions-list', count: discussions.length });
    return {
      repo: r,
      totalCount: conn.totalCount ?? discussions.length,
      pageInfo: {
        hasNextPage: Boolean(conn.pageInfo?.hasNextPage),
        endCursor: conn.pageInfo?.endCursor || null,
      },
      count: discussions.length,
      discussions,
    };
  }
}
