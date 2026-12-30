// Minimal in-memory stand-ins so the state machines are testable without
// Postgres. FakePool understands only the SQL shapes the directives module
// issues; MemPool is a small table-backed interpreter for the simple
// INSERT/UPDATE/SELECT shapes the Phase 6 modules (tokens, runners, reviews)
// issue, so their SQL can evolve without a new string-match branch per query.
import { randomUUID } from 'node:crypto';
import { parseObjectUrl } from '../src/cloud/objects/url.js';

export class FakeAudit {
  constructor() {
    this.events = [];
  }
  async append(e, _executor, { requireObject = false } = {}) {
    const { at, ...rest } = e;
    if (requireObject) {
      if (this.failObjectWrite) throw new Error('audit object write failed');
      if (typeof this.objects?.put !== 'function') throw new Error('audit object write failed');
      const url = `gs://example-audit/${rest.slug || 'hub'}/${rest.subject || 'run'}`;
      await this.objects.put(
        url,
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        JSON.stringify(rest.data || {}) + '\n',
        { contentType: 'application/x-ndjson', ifNoneMatch: true },
      );
    }
    const parsed = at == null ? new Date() : at instanceof Date ? at : new Date(at);
    const ts = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
    const rec = { id: randomUUID(), ts, ...rest };
    this.events.push(rec);
    return rec;
  }
  /** The AuditStream.list filters over the in-memory events (newest = last appended). */
  async list(slug, { limit = Infinity, event, eventPrefix, actor, q, from, to, before } = {}) {
    let rows = this.events.filter((e) => e.slug === slug).reverse();
    if (before?.id) {
      const i = rows.findIndex((e) => e.id === before.id);
      if (i < 0) return null;
      rows = rows.slice(i + 1);
    }
    const t = (e) => Date.parse(e.ts);
    return rows
      .filter(
        (e) => (!event || e.event === event) && (!eventPrefix || e.event.startsWith(eventPrefix)),
      )
      .filter(
        (e) =>
          !actor ||
          (actor.startsWith('=')
            ? e.actor === actor.slice(1)
            : actor.endsWith('*')
              ? String(e.actor).startsWith(actor.slice(0, -1))
              : String(e.actor).toLowerCase().includes(actor.toLowerCase())),
      )
      .filter(
        (e) =>
          !q ||
          String(e.subject ?? '')
            .toLowerCase()
            .includes(String(q).toLowerCase()),
      )
      .filter(
        (e) =>
          (!from || t(e) >= +new Date(from)) &&
          (!to || t(e) <= +new Date(to)) &&
          (!before?.ts || t(e) < +new Date(before.ts)),
      )
      .slice(0, limit);
  }

  /** Same match as AuditStream.hasReviewRetryExhausted, over every in-memory event. */
  async hasReviewRetryExhausted(slug, { prNumber, url = null, headSha }) {
    return this.events.some(
      (e) =>
        e.slug === slug &&
        e.event === 'review.retry-exhausted' &&
        Number(e.data?.pr?.number) === Number(prNumber) &&
        (e.data?.pr?.url || null) === (url || null) &&
        String(e.data?.headSha || '').toLowerCase() === String(headSha || '').toLowerCase(),
    );
  }

  /** Same count as AuditStream.countIssueFilings, over the in-memory events. */
  async countIssueFilings(slug, caller, since, ops = ['issue-create', 'spoke-issue']) {
    const start = new Date(since).getTime();
    const allowed = new Set(
      Array.isArray(ops) && ops.length ? ops : ['issue-create', 'spoke-issue'],
    );
    return this.events.filter(
      (e) =>
        e.slug === slug &&
        e.event === 'repo.write' &&
        Date.parse(e.ts) >= start &&
        e.data?.caller === caller &&
        allowed.has(e.data.op),
    ).length;
  }

  /** Same lookup as AuditStream.findRepoWrite, over the in-memory events. Oldest match. */
  async findRepoWrite({ slug, caller, commentId, ops = ['spoke-comment'], edge = null } = {}) {
    const allowed = new Set(Array.isArray(ops) && ops.length ? ops : ['spoke-comment']);
    const hit = this.events.find(
      (e) =>
        e.slug === slug &&
        e.event === 'repo.write' &&
        e.data?.caller === caller &&
        String(e.data?.commentId) === String(commentId) &&
        allowed.has(e.data?.op) &&
        String(e.data?.edge || '') === (edge ? String(edge) : ''),
    );
    return hit?.data || null;
  }

  /** Same windowed count as AuditStream.countEvents, over the in-memory events. */
  async countEvents({
    event,
    slug,
    limit = 200,
    core = false,
    unverified = false,
    kinds = null,
  } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
    const allowed = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
    const n = this.events.filter(
      (e) =>
        e.event === event &&
        (!slug || e.slug === slug) &&
        (core !== true || e.data?.core === true) &&
        (unverified !== true || e.data?.unverified === true) &&
        (!allowed || allowed.has(e.data?.kind)),
    ).length;
    return Math.min(n, cap);
  }

  /** Events that carry this run id (or preview-recorded keyed by runnerId). Oldest first, matching AuditStream.eventsForRun. */
  async eventsForRun(runId, { slug } = {}) {
    return this.events.filter(
      (e) =>
        (e.data?.runId === runId ||
          (e.event === 'runner.preview-recorded' && e.data?.runnerId === runId)) &&
        (!slug || e.slug === slug),
    );
  }

  /** Coding-turn events keyed by runner id, matching AuditStream.eventsForRunner. */
  async eventsForRunner(runnerId, { slug } = {}) {
    return this.events.filter(
      (e) =>
        (e.event === 'runner.coding-turn' || e.event === 'runner.coding-turn-failed') &&
        (e.subject === runnerId || e.data?.runnerId === runnerId) &&
        (!slug || e.slug === slug),
    );
  }
}

export class FakeKube {
  constructor() {
    this.configmaps = {};
    this.failWith = null;
    this.jobs = [];
    this.deletedJobs = [];
    this.failJobWith = null;
    // Diagnostics lane stores: pods/events keyed by namespace, Argo Applications by namespace, logs by
    // `${ns}/${pod}` (or `${ns}/${pod}/${container}`); `logCalls` records the params each read passed.
    this.pods = {};
    this.events = {};
    this.apps = {};
    this.argoRefreshes = [];
    this.failArgoPatchWith = null;
    this.logs = {};
    this.logCalls = [];
    this.failDiagWith = null;
  }
  async patchConfigMap(ns, name, patch) {
    if (this.failWith) throw this.failWith;
    const key = `${ns}/${name}`;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const cm = (this.configmaps[key] ||= { metadata: { annotations: {} }, data: {} });
    for (const [k, v] of Object.entries(patch.metadata?.annotations || {})) {
      if (v === null) delete cm.metadata.annotations[k];
      else cm.metadata.annotations[k] = v;
    }
    return cm;
  }
  async getConfigMap(ns, name) {
    return this.configmaps[`${ns}/${name}`] || { metadata: { annotations: {} }, data: {} };
  }
  async createJob(ns, manifest) {
    if (this.failJobWith) throw this.failJobWith;
    this.jobs.push({ ns, manifest: structuredClone(manifest) });
    return manifest;
  }
  async getJob(ns, name) {
    const j = this.jobs.find((x) => x.ns === ns && x.manifest.metadata.name === name);
    if (!j) throw Object.assign(new Error('not found'), { status: 404 });
    return j.manifest;
  }
  async deleteJob(ns, name) {
    this.deletedJobs.push(`${ns}/${name}`);
    return {};
  }
  async listJobs(ns) {
    return { items: this.jobs.filter((x) => x.ns === ns).map((x) => x.manifest) };
  }
  async listPods(ns) {
    if (this.failDiagWith) throw this.failDiagWith;
    return { items: [...(this.pods[ns] || [])] };
  }
  async podLogs(ns, pod, params = {}) {
    if (this.failDiagWith) throw this.failDiagWith;
    this.logCalls.push({ ns, pod, params: { ...params } });
    const key = params.container ? `${ns}/${pod}/${params.container}` : `${ns}/${pod}`;
    const text = this.logs[key];
    if (text === undefined) throw Object.assign(new Error('not found'), { status: 404 });
    const limit = Number(params.limitBytes) || Infinity;
    return Buffer.byteLength(text) > limit
      ? Buffer.from(text).subarray(0, limit).toString('utf8')
      : text;
  }
  async listEvents(ns) {
    if (this.failDiagWith) throw this.failDiagWith;
    return { items: [...(this.events[ns] || [])] };
  }
  /** ExternalSecrets by namespace (`externalSecrets[ns] = [object]`); `failExternalSecretsWith` = error or { ns: error }. */
  async listExternalSecrets(ns) {
    const f = this.failExternalSecretsWith;
    if (f) {
      const err = f instanceof Error ? f : f[ns];
      if (err) throw err;
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.externalSecretCalls ||= []).push(ns);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    return { items: (this.externalSecrets || {})[ns] || [] };
  }
  async listArgoApplications(ns) {
    if (this.failDiagWith) throw this.failDiagWith;
    return { items: [...(this.apps[ns] || [])] };
  }
  async getArgoApplication(ns, name) {
    if (this.failDiagWith) throw this.failDiagWith;
    const app = (this.apps[ns] || []).find((a) => a.metadata?.name === name);
    if (!app) throw Object.assign(new Error('not found'), { status: 404 });
    return app;
  }
  async patchArgoApplicationRefresh(ns, name) {
    if (this.failArgoPatchWith) throw this.failArgoPatchWith;
    const app = await this.getArgoApplication(ns, name);
    app.metadata.annotations = {
      ...(app.metadata.annotations || {}),
      'argocd.argoproj.io/refresh': 'hard',
    };
    this.argoRefreshes.push({
      ns,
      name,
      patch: { metadata: { annotations: { 'argocd.argoproj.io/refresh': 'hard' } } },
    });
    return app;
  }
}

/** Secret Manager stand-in: records names, labels and versions; values are kept only to assert they were written (and never returned). */
export class FakeGcp {
  constructor() {
    this.secrets = {};
    this.objects = [];
  }
  async getTrigger(trigger) {
    const all = Object.values(this.triggers || {});
    return all.find((t) => t.id === trigger || t.name === trigger) || null;
  }
  async runTrigger(triggerId, branch) {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.runs ||= []).push({ triggerId, branch });
    return {
      buildId: `build-${this.runs.length}`,
      logUrl: `https://console.cloud.google.com/cloud-build/builds/build-${this.runs.length}`,
    };
  }
  async secretExists(name) {
    return Boolean(this.secrets[name]);
  }
  async createSecret(name, labels = {}) {
    if (this.secrets[name]) return false;
    this.secrets[name] = { labels, versions: [] };
    return true;
  }
  async addSecretVersion(name, value) {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    const s = (this.secrets[name] ||= { labels: {}, versions: [] });
    s.versions.push(value);
    return `projects/p/secrets/${name}/versions/${s.versions.length}`;
  }
  async accessManagedSecretValue(name) {
    if (this.failRevealWith) throw this.failRevealWith;
    const s = this.secrets[name];
    if (!s?.versions?.length) return null;
    return s.versions[s.versions.length - 1];
  }
  async getSecret(name) {
    if (this.failWith) throw this.failWith;
    const s = this.secrets[name];
    return s
      ? { name, createTime: s.createTime || '2026-09-23T00:00:00Z', labels: s.labels }
      : null;
  }
  async listSecrets({ filter = '' } = {}) {
    const needle = filter.startsWith('name:') ? filter.slice(5).replace(/^"|"$/g, '') : '';
    return Object.entries(this.secrets)
      .filter(([n]) => !needle || n.includes(needle))
      .map(([n, s]) => ({
        name: n,
        createTime: s.createTime || '2026-09-23T00:00:00Z',
        labels: s.labels,
        ...(s.replication !== undefined ? { replication: s.replication } : {}),
        ...(s.rotation !== undefined ? { rotation: s.rotation } : {}),
        ...(s.extra || {}),
      }));
  }
  /** Version metadata, newest first: `versionTimes[i]` / `versionStates[i]` override the defaults. Never the stored value. */
  async listSecretVersionsMeta(name) {
    if (this.versionsFailFor?.includes(name)) throw new Error('versions.list denied');
    const s = this.secrets[name];
    if (!s) return [];
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.versionListCalls ||= []).push(name);
    return s.versions
      .map((_, i) => ({
        id: String(i + 1),
        state: s.versionStates?.[i] || 'ENABLED',
        createTime: s.versionTimes?.[i] || `2026-09-${String(23 + i).padStart(2, '0')}T00:00:00Z`,
      }))
      .reverse();
  }
  async countSecretVersions(name) {
    return this.secrets[name] ? this.secrets[name].versions.length : 0;
  }
  /** Pub/Sub stand-in: `queue` holds {ackId, data (base64 JSON), attributes}; pulled messages leave the queue, acks are recorded. */
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async pullMessages(subscription, max = 50) {
    this.pulls = (this.pulls || 0) + 1;
    this.queue ||= [];
    const out = this.queue.splice(0, max);
    return out.map((m, i) => ({
      ackId: m.ackId || `ack-${this.pulls}-${i}`,
      messageId: m.messageId || `m-${this.pulls}-${i}`,
      publishTime: null,
      data: m.data,
      attributes: m.attributes || {},
    }));
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async acknowledge(subscription, ackIds) {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.acked ||= []).push(...ackIds);
  }
  enqueueBuild(build, extra = {}) {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.queue ||= []).push({
      data: Buffer.from(JSON.stringify(build)).toString('base64'),
      attributes: { buildId: build.id, status: build.status },
      ...extra,
    });
  }
}

/**
 * cloud/objects stand-in (plan unit A3): put() records { url, body, contentType, ifNoneMatch }; get() reads
 * store[`${bucket}/${key}`] (JSON value or string; JSON values come back with a JSON content type), missing -> null.
 */
export class FakeObjects {
  constructor() {
    this.puts = [];
    this.store = {};
    this.gets = 0;
  }
  async put(url, body, { contentType = 'application/octet-stream', ifNoneMatch = false } = {}) {
    this.puts.push({ url, body: String(body), contentType, ifNoneMatch });
    return { url, version: '1' };
  }
  async get(url) {
    this.gets++;
    const p = parseObjectUrl(url);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const v = (this.store || {})[`${p.bucket}/${p.key}`];
    if (v === undefined) return null;
    const json = typeof v !== 'string';
    return {
      data: Buffer.from(json ? JSON.stringify(v) : v),
      contentType: json ? 'application/json' : 'text/plain',
      size: 0,
    };
  }
}

/** GitHub App stand-in for runners and reviews. */
export class FakeGitHubApp {
  constructor({
    files = [],
    diff = 'diff --git a/x b/x\n',
    slug = 'your-org-agent',
    prAuthor = 'casey',
  } = {}) {
    this.scopedTokenBodies = [];
    this.prFiles = files;
    this.diff = diff;
    this.slug = slug;
    this.prAuthor = prAuthor;
    this.reviews = [];
    this.priorReviews = [];
    this.dismissals = [];
    this.failReviewWith = null;
    this.failReviewOnce = null;
    this.failDismissWith = null;
    this.identityCalls = 0;
    this.prCommits = [];
  }
  async appSlug() {
    this.identityCalls++;
    if (this.failIdentityWith) throw this.failIdentityWith;
    return this.slug;
  }
  async botLogin() {
    return `${await this.appSlug()}[bot]`;
  }
  async pullRequestState(repo, number) {
    return {
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeCommit: null,
      author: this.prAuthor,
      repo,
      number,
    };
  }
  /** Mirrors GitHubApp.pullRequest: { number, title, body, author, state, merged, draft, headSha, headRef, headRepo, baseRef, mergeableState, url }. */
  async pullRequest(repo, number) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const pinned = this.pulls && this.pulls[`${repo}#${number}`];
    if (pinned) {
      return {
        number,
        title: pinned.title || `PR ${number}`,
        body: '',
        author: this.prAuthor,
        state: pinned.state || 'open',
        merged: pinned.merged === true,
        draft: pinned.draft === true,
        headSha: pinned.headSha || 'a'.repeat(40),
        headRef: pinned.headRef || null,
        headRepo: pinned.headRepo ?? null,
        baseRef: pinned.baseRef || 'main',
        mergeableState: pinned.mergeableState || 'clean',
        url: pinned.url || `https://github.com/${repo}/pull/${number}`,
      };
    }
    return {
      number,
      title: `PR ${number}`,
      body: '',
      author: this.prAuthor,
      state: 'open',
      merged: false,
      draft: false,
      headSha: 'a'.repeat(40),
      headRef: 'card/x',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async defaultBranch(repo) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    return (this.defaultBranches && this.defaultBranches[repo]) || 'main';
  }
  /** `branches[repo][name]` is `{ protected, sha }` or null when the ref is absent. An unset table means the branch does not exist. */
  async getBranch(repo, name) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const table = this.branches && this.branches[repo];
    if (!table || !Object.hasOwn(table, name)) return null;
    const row = table[name];
    if (!row) return null;
    return { name, sha: row.sha || null, protected: row.protected === true };
  }
  async installationPermissions() {
    return this.grantedPermissions === undefined ? null : this.grantedPermissions;
  }
  async scopedInstallationToken(body) {
    if (this.mintError) throw this.mintError;
    this.scopedTokenBodies.push(body);
    return {
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      token: 'ghs_' + 'f'.repeat(36),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      permissions: body.permissions,
    };
  }
  async pullRequestFiles() {
    return [...this.prFiles];
  }
  async pullRequestCommits() {
    return this.prCommits;
  }
  async pullRequestDiff() {
    return this.diff;
  }
  /** File content at a ref, or null. `contents` is keyed by path, `ref:path`, or `repo@ref:path`. */
  async getFile(repo, path, ref) {
    this.fileReads = this.fileReads || [];
    this.fileReads.push({ repo, path, ref });
    if (this.failGetFile) throw this.failGetFile;
    const files = this.contents || {};
    const text = files[`${repo}@${ref}:${path}`] ?? files[`${ref}:${path}`] ?? files[path];
    return text == null ? null : { text: String(text), sha: 'blob' };
  }
  async createPullRequestReview(repo, number, { event, body, commitId = null }) {
    if (this.failReviewWith) throw this.failReviewWith;
    if (this.failReviewOnce) {
      const err = this.failReviewOnce;
      this.failReviewOnce = null;
      throw err;
    }
    const id = 9000 + this.reviews.length;
    const recorded = commitId || null;
    const submittedAt = this.nextSubmittedAt || '2026-06-01T00:00:00Z';
    this.reviews.push({ repo, number, event, body, id, commitId: recorded, submittedAt });
    return {
      id,
      state: event,
      url: `https://github.com/${repo}/pull/${number}#pullrequestreview-${id}`,
      commitId: recorded,
      submittedAt,
    };
  }
  async listPullRequestReviewsAll() {
    if (this.listReviewsIncomplete) {
      return { items: [], complete: false, pages: 1, reason: 'page_cap_reached' };
    }
    const posted = this.reviews.map((r) => ({
      id: r.id,
      author: `${this.slug}[bot]`,
      state:
        r.event === 'APPROVE'
          ? 'APPROVED'
          : r.event === 'REQUEST_CHANGES'
            ? 'CHANGES_REQUESTED'
            : 'COMMENTED',
      body: r.body,
      submittedAt: r.submittedAt || '2026-06-01T00:00:00Z',
      commitId: r.commitId,
      url: `https://github.com/${r.repo}/pull/${r.number}#pullrequestreview-${r.id}`,
    }));
    return { items: [...this.priorReviews, ...posted], complete: true, pages: 1 };
  }
  async dismissPullRequestReview(repo, number, reviewId, { message } = {}) {
    if (this.failDismissWith) throw this.failDismissWith;
    if (Array.isArray(this.failDismissIds) && this.failDismissIds.includes(reviewId)) {
      throw new Error(`github dismiss refused for ${reviewId}`);
    }
    this.dismissals.push({ repo, number, id: reviewId, message });
    return { id: reviewId, state: 'DISMISSED', url: null };
  }
  async createCommitStatus(repo, sha, input) {
    this.statuses = this.statuses || [];
    const row = { repo, sha, ...input };
    this.statuses.push(row);
    return { state: input.state, context: input.context, sha };
  }
}

/** Table-backed fake for the directives module's queries. */
export class FakePool {
  constructor() {
    this.directives = [];
    this.modelAuthStatus = new Map();
    this.assistantModelPrefs = new Map();
    this.modelAuthPendingSaves = new Map();
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const strip = (p) => {
      if (!p) return p ?? null;
      const { userCode, verificationUrl, ...rest } = p;
      return rest;
    };
    if (
      s.startsWith(
        "SELECT id, params, requester, status FROM directives WHERE slug = $1 AND type = 'run-subagent'",
      )
    ) {
      return {
        rows: this.directives
          .filter((d) => d.slug === args[0] && d.type === 'run-subagent')
          .map((d) => ({
            id: d.id,
            params: d.params,
            requester: d.requester,
            status: d.status,
          })),
      };
    }
    if (s.startsWith('INSERT INTO directives')) {
      const [id, slug, type, reason, ticket, params, requester, lane = 'serial'] = args;
      this.directives.push({
        id,
        slug,
        type,
        lane,
        reason,
        ticket,
        params: JSON.parse(params),
        requester,
        status: 'queued',
        result: null,
        progress: null,
        progressAt: null,
        createdAt: new Date(),
        dispatchedAt: null,
        completedAt: null,
        seq: this.directives.length,
      });
      return { rows: [], rowCount: 1 };
    }
    if (
      s.startsWith(
        "SELECT id FROM directives WHERE slug = $1 AND lane = $2 AND status = 'dispatched'",
      )
    ) {
      return {
        rows: this.directives
          .filter((d) => d.slug === args[0] && d.lane === args[1] && d.status === 'dispatched')
          .map((d) => ({ id: d.id })),
      };
    }
    if (
      s.includes("WHERE slug = $1 AND lane = $2 AND status = 'dispatched' ORDER BY created_at ASC")
    ) {
      const q = this.directives
        .filter((d) => d.slug === args[0] && d.lane === args[1] && d.status === 'dispatched')
        .sort((a, b) => a.seq - b.seq);
      return { rows: q.slice(0, 1).map((d) => ({ ...d })) };
    }
    if (s.includes("WHERE slug = $1 AND lane = $2 AND status = 'queued' ORDER BY created_at ASC")) {
      const q = this.directives
        .filter((d) => d.slug === args[0] && d.lane === args[1] && d.status === 'queued')
        .sort((a, b) => a.seq - b.seq);
      return { rows: q.slice(0, 1).map((d) => ({ ...d })) };
    }
    if (s.startsWith("UPDATE directives SET status = 'dispatched'")) {
      const d = this.directives.find(
        (x) =>
          x.slug === args[0] &&
          x.id === args[1] &&
          (!s.includes("status = 'queued'") || x.status === 'queued'),
      );
      if (!d) return { rows: [], rowCount: 0 };
      d.status = 'dispatched';
      d.dispatchedAt = args[2];
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith("UPDATE directives SET status = 'failed'")) {
      const d = this.directives.find((x) => x.slug === args[0] && x.id === args[1]);
      d.status = 'failed';
      d.result = JSON.parse(args[2]);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE directives SET status = $3')) {
      const d = this.directives.find(
        (x) =>
          x.slug === args[0] &&
          x.id === args[1] &&
          (!s.includes("status IN ('queued', 'dispatched')") ||
            ['queued', 'dispatched'].includes(x.status)),
      );
      if (!d) return { rows: [], rowCount: 0 };
      d.status = args[2];
      d.result = JSON.parse(args[3]);
      d.completedAt = new Date();
      if (s.includes("progress = progress - 'userCode' - 'verificationUrl'"))
        d.progress = strip(d.progress);
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE directives SET progress = $3')) {
      const d = this.directives.find(
        (x) => x.slug === args[0] && x.id === args[1] && x.status === 'dispatched',
      );
      if (!d) return { rows: [], rowCount: 0 };
      d.progress = JSON.parse(args[2]);
      d.progressAt = new Date();
      return { rows: [], rowCount: 1 };
    }
    if (
      s.startsWith(
        "UPDATE directives SET progress = progress - 'userCode' - 'verificationUrl' WHERE lane = 'model-auth'",
      )
    ) {
      let n = 0;
      for (const d of this.directives) {
        if (d.lane !== 'model-auth' || d.status !== 'dispatched' || !d.progress) continue;
        if (d.progress.userCode == null && d.progress.verificationUrl == null) continue;
        if (!d.progress.expiresAt || Date.parse(d.progress.expiresAt) > Date.now()) continue;
        d.progress = strip(d.progress);
        n++;
      }
      return { rows: [], rowCount: n };
    }
    if (s.includes('FROM directives WHERE slug = $1 AND id = $2')) {
      return {
        rows: this.directives
          .filter((d) => d.slug === args[0] && d.id === args[1])
          .map((d) => ({ ...d })),
      };
    }
    if (s.includes('FROM directives WHERE slug = $1')) {
      const st = /status = \$(\d+)/.exec(s);
      const ty = /type = ANY\(\$(\d+)\)/.exec(s);
      const rows = this.directives
        .filter((d) => d.slug === args[0])
        .filter((d) => !st || d.status === args[Number(st[1]) - 1])
        .filter((d) => !ty || args[Number(ty[1]) - 1].includes(d.type))
        .sort((a, b) => b.seq - a.seq)
        .slice(0, Number(args[1]) || Infinity)
        .map((d) => ({ ...d }));
      return { rows };
    }
    if (s.startsWith('SELECT DISTINCT slug, lane FROM directives')) {
      const keys = new Map();
      for (const d of this.directives.filter((x) => x.status === 'queued'))
        keys.set(`${d.slug}|${d.lane}`, { slug: d.slug, lane: d.lane });
      return { rows: [...keys.values()] };
    }
    if (s.startsWith("UPDATE directives SET status = 'timed-out'")) {
      const [serial, modelAuth] = args.map(Number);
      const rows = [];
      for (const d of this.directives) {
        if (d.status !== 'dispatched') continue;
        const limit = (d.lane === 'model-auth' ? modelAuth : serial) * 1000;
        if (Date.now() - new Date(d.dispatchedAt).getTime() <= limit) continue;
        d.status = 'timed-out';
        d.completedAt = new Date();
        d.result = { error: 'no result within timeout' };
        d.progress = strip(d.progress);
        rows.push({
          id: d.id,
          slug: d.slug,
          type: d.type,
          lane: d.lane,
          params: d.params,
          requester: d.requester,
          reason: d.reason,
          ticket: d.ticket,
        });
      }
      return { rows, rowCount: rows.length };
    }
    if (s.includes('FROM model_auth_status WHERE slug = $1')) {
      const r = this.modelAuthStatus.get(args[0]);
      return { rows: r ? [structuredClone(r)] : [] };
    }
    if (s.includes('FROM model_auth_status')) {
      return { rows: [...this.modelAuthStatus.values()].map((r) => structuredClone(r)) };
    }
    if (s.startsWith('INSERT INTO model_auth_status')) {
      const existing = this.modelAuthStatus.get(args[0]);
      const failoverOrder = args[3] ? JSON.parse(args[3]) : (existing?.failoverOrder ?? null);
      this.modelAuthStatus.set(args[0], {
        slug: args[0],
        reportedAt: new Date(args[1]),
        agents: JSON.parse(args[2]),
        failoverOrder,
        capabilities: args[4] ? JSON.parse(args[4]) : null,
        seats: args[5] ? JSON.parse(args[5]) : null,
        receivedAt: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM assistant_model_prefs WHERE slug = $1')) {
      const r = this.assistantModelPrefs.get(args[0]);
      return { rows: r ? [structuredClone(r)] : [] };
    }
    if (s.includes('FROM assistant_model_prefs')) {
      return { rows: [...this.assistantModelPrefs.values()].map((r) => structuredClone(r)) };
    }
    if (s.startsWith('INSERT INTO assistant_model_prefs')) {
      const existing = this.assistantModelPrefs.get(args[0]);
      const settingRole = s.includes('jsonb_set(');
      const clearingRole = s.includes("role_models, '{}'::jsonb) -");
      const updatingRole = settingRole || clearingRole;
      const failoverOrder = updatingRole
        ? existing?.failoverOrder || JSON.parse(args[1])
        : s.includes('SET default_models = EXCLUDED.default_models') && existing
          ? existing.failoverOrder
          : JSON.parse(args[1]);
      const defaultModels = updatingRole
        ? existing?.defaultModels || JSON.parse(args[2])
        : s.includes('SET failover_order = EXCLUDED.failover_order') && existing
          ? existing.defaultModels
          : JSON.parse(args[2]);
      const roleModels = existing?.roleModels ? { ...existing.roleModels } : {};
      if (settingRole) roleModels[args[3]] = args[4];
      else if (clearingRole) delete roleModels[args[4]];
      this.assistantModelPrefs.set(args[0], {
        slug: args[0],
        failoverOrder,
        defaultModels,
        roleModels,
        updatedBy: (settingRole ? args[5] : updatingRole ? args[3] : args[3]) || '',
        updatedAt: new Date(),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM model_auth_pending_saves WHERE slug = $1 AND family = $2')) {
      const r = this.modelAuthPendingSaves.get(`${args[0]}/${args[1]}`);
      return { rows: r ? [structuredClone(r)] : [] };
    }
    if (s.includes('FROM model_auth_pending_saves WHERE slug = $1 AND reconciled = false')) {
      const rows = [...this.modelAuthPendingSaves.values()]
        .filter((r) => r.slug === args[0] && !r.reconciled)
        .map((r) => structuredClone(r));
      return { rows };
    }
    if (s.includes('FROM model_auth_pending_saves WHERE reconciled = false AND merged = false')) {
      const rows = [...this.modelAuthPendingSaves.values()]
        .filter((r) => !r.reconciled && !r.merged)
        .map((r) => structuredClone(r));
      return { rows };
    }
    if (s.includes('FROM model_auth_pending_saves WHERE reconciled = false')) {
      const rows = [...this.modelAuthPendingSaves.values()]
        .filter((r) => !r.reconciled)
        .sort(
          (a, b) =>
            new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime() ||
            a.slug.localeCompare(b.slug) ||
            a.family.localeCompare(b.family),
        )
        .map((r) => structuredClone(r));
      return { rows };
    }
    if (s.startsWith('INSERT INTO model_auth_pending_saves')) {
      const key = `${args[0]}/${args[1]}`;
      const existing = this.modelAuthPendingSaves.get(key);
      if (
        existing &&
        s.includes(
          'WHERE model_auth_pending_saves.merged = false OR model_auth_pending_saves.pr_number <> EXCLUDED.pr_number',
        ) &&
        existing.merged === true &&
        Number(existing.prNumber) === Number(args[9])
      ) {
        return { rows: [], rowCount: 0 };
      }
      const now = args[22] ? new Date(args[22]) : new Date();
      const terminalStates = new Set(['expired', 'not-merged', 'head-moved', 'closed']);
      const resetCreatedAt =
        !existing ||
        existing.prSha !== args[12] ||
        existing.requestedModel !== args[3] ||
        terminalStates.has(existing.state);
      this.modelAuthPendingSaves.set(key, {
        slug: args[0],
        family: args[1],
        target: args[2],
        requestedModel: args[3],
        fromModel: args[4] ?? null,
        path: args[5],
        key: args[6],
        egressPath: args[7] ?? null,
        egressHosts: JSON.parse(args[8] || '[]'),
        prNumber: Number(args[9]),
        prUrl: args[10],
        prBranch: args[11],
        prSha: args[12],
        state: args[13],
        outstanding: JSON.parse(args[14] || '[]'),
        reason: args[15] ?? null,
        merged: Boolean(args[16]),
        mergeSha: args[17] ?? null,
        reconciled: Boolean(args[18]),
        actor: args[19] || '',
        seats: JSON.parse(args[20] || '[]'),
        unchanged: JSON.parse(args[21] || '[]'),
        attempts: 0,
        nextAttemptAt: null,
        createdAt: resetCreatedAt ? now : existing.createdAt,
        updatedAt: now,
      });
      return { rows: [], rowCount: 1 };
    }
    if (
      s.startsWith('UPDATE model_auth_pending_saves SET reconciled = true') &&
      s.includes('WHERE slug = $1 AND family = $2')
    ) {
      const r = this.modelAuthPendingSaves.get(`${args[0]}/${args[1]}`);
      if (!r) return { rows: [], rowCount: 0 };
      if (
        s.includes("AND (merged = true OR state = 'closed')") &&
        r.merged !== true &&
        r.state !== 'closed'
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('AND requested_model = $4') && r.requestedModel !== args[3]) {
        return { rows: [], rowCount: 0 };
      }
      r.reconciled = true;
      r.nextAttemptAt = null;
      r.updatedAt = args[2] ? new Date(args[2]) : new Date();
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE model_auth_pending_saves SET attempts = $4')) {
      const r = this.modelAuthPendingSaves.get(`${args[0]}/${args[1]}`);
      if (!r || r.prSha !== args[2]) return { rows: [], rowCount: 0 };
      if (s.includes('AND merged = false') && r.merged === true) {
        return { rows: [], rowCount: 0 };
      }
      r.attempts = Number(args[3]);
      r.nextAttemptAt = args[4] ? new Date(args[4]) : null;
      r.updatedAt = args[5] ? new Date(args[5]) : new Date();
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE model_auth_pending_saves SET state = $3')) {
      const r = this.modelAuthPendingSaves.get(`${args[0]}/${args[1]}`);
      if (!r) return { rows: [], rowCount: 0 };
      if (s.includes('AND pr_sha = $12') && r.prSha !== args[11]) {
        return { rows: [], rowCount: 0 };
      }
      if (s.includes('AND merged = false') && r.merged === true) {
        return { rows: [], rowCount: 0 };
      }
      r.state = args[2];
      r.outstanding = JSON.parse(args[3] || '[]');
      r.reason = args[4] ?? null;
      r.merged = Boolean(args[5]);
      r.mergeSha = args[6] ?? null;
      r.reconciled = Boolean(args[7]);
      if (args[8] != null) r.attempts = Number(args[8]);
      r.nextAttemptAt = args[9] ? new Date(args[9]) : null;
      r.updatedAt = args[10] ? new Date(args[10]) : new Date();
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`FakePool: unsupported query: ${s.slice(0, 80)}`);
  }
}

// ---------------------------------------------------------------------------
// MemPool: a tiny interpreter for the SQL subset tokens.js, runners.js and
// reviews.js issue. Supported:
//   INSERT INTO t (cols) VALUES (exprs) [RETURNING cols]
//   UPDATE t SET col = expr, ... WHERE conds [RETURNING cols]
//   SELECT cols FROM t [WHERE conds] [ORDER BY col [ASC|DESC]] [LIMIT n|$n]
// exprs: $n, $n::int, 'lit', NULL, true/false, now(), now() +/- ($n || ' seconds')::interval,
//        now() + make_interval(secs => $n::int), jsonb_build_object('k','v',...)
// conds: a AND b, (a OR b), col IS [NOT] NULL, col IN ('a', 'b'), col <op> expr
// jsonb columns (task, result, pr, scopes, ...) are parsed from their JSON string.

const JSON_COLS = new Set([
  'task',
  'result',
  'pr',
  'scopes',
  'budgets',
  'payload',
  'params',
  'hashes',
  'data',
  'approval',
  'application',
  'merge',
  'owns',
  'charts_json',
]);

function splitTop(s, sep = ',') {
  const out = [];
  let depth = 0;
  let q = null;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (depth === 0 && s.startsWith(sep, i)) {
      const boundary =
        sep === ',' || (/\s/.test(s[i - 1] ?? ' ') && /\s/.test(s[i + sep.length] ?? ' '));
      if (boundary) {
        out.push(cur.trim());
        cur = '';
        i += sep.length - 1;
        continue;
      }
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function stripParens(s) {
  let t = s.trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') depth++;
      if (t[i] === ')') depth--;
      if (depth === 0 && i < t.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

export class MemPool {
  constructor(tables = {}) {
    this.tables = {
      tenants: [],
      tokens: [],
      runners: [],
      reviews: [],
      audit_events: [],
      releases: [],
      release_manifests: [],
      ...tables,
    };
    this.now = null; // ms override for now()
    this.seq = 0;
    this.log = [];
  }

  nowDate() {
    return new Date(this.now ?? Date.now());
  }

  evalExpr(expr, args, row = {}) {
    const e = expr.trim();
    let m;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\$(\d+)(?:::int|::text|::boolean)?$/.exec(e))) return args[Number(m[1]) - 1];
    if (/^'.*'$/s.test(e)) return e.slice(1, -1).replace(/''/g, "'");
    if (/^NULL$/i.test(e)) return null;
    if (/^true$/i.test(e)) return true;
    if (/^false$/i.test(e)) return false;
    if (/^\d+$/.test(e)) return Number(e);
    if (/^now\(\)$/i.test(e)) return this.nowDate();
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^now\(\) ([+-]) \(\$(\d+) \|\| ' seconds'\)::interval$/i.exec(e))) {
      const secs = Number(args[Number(m[2]) - 1]);
      return new Date(this.nowDate().getTime() + (m[1] === '+' ? 1 : -1) * secs * 1000);
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^now\(\) ([+-]) make_interval\(secs => \$(\d+)(?:::int)?\)$/i.exec(e))) {
      const secs = Number(args[Number(m[2]) - 1]);
      return new Date(this.nowDate().getTime() + (m[1] === '+' ? 1 : -1) * secs * 1000);
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^jsonb_build_object\((.*)\)$/i.exec(e))) {
      const parts = splitTop(m[1]).map((p) => this.evalExpr(p, args, row));
      const o = {};
      for (let i = 0; i < parts.length; i += 2) o[parts[i]] = parts[i + 1];
      return o;
    }
    if (/^\w+$/.test(e)) return row[e];
    throw new Error(`MemPool: cannot evaluate expression "${e}"`);
  }

  static toCmp(v) {
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return Date.parse(v);
    return v;
  }

  matches(row, where, args) {
    const conds = splitTop(where, 'AND');
    return conds.every((raw) => {
      const c = stripParens(raw);
      const ors = splitTop(c, 'OR');
      if (ors.length > 1) return ors.some((o) => this.matches(row, o, args));
      if (splitTop(c, 'AND').length > 1) return this.matches(row, c, args);
      let m;
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if ((m = /^(\w+) IS NULL$/i.exec(c))) return row[m[1]] == null;
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if ((m = /^(\w+) IS NOT NULL$/i.exec(c))) return row[m[1]] != null;
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if ((m = /^(\w+) IN \((.*)\)$/i.exec(c))) {
        const vals = splitTop(m[2]).map((v) => this.evalExpr(v, args, row));
        return vals.includes(row[m[1]]);
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if ((m = /^(\w+) (I?LIKE) (.+)$/i.exec(c))) {
        const pattern = String(this.evalExpr(m[3], args, row));
        let re = '';
        for (let i = 0; i < pattern.length; i++) {
          const ch = pattern[i];
          if (ch === '\\' && i + 1 < pattern.length)
            re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          else if (ch === '%') re += '.*';
          else if (ch === '_') re += '.';
          else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        return new RegExp(`^${re}$`, m[2].toUpperCase() === 'ILIKE' ? 'si' : 's').test(
          String(row[m[1]] ?? ''),
        );
      }
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      if ((m = /^(\w+) (=|<>|!=|<=|>=|<|>) (.+)$/.exec(c))) {
        const a = MemPool.toCmp(row[m[1]]);
        const b = MemPool.toCmp(this.evalExpr(m[3], args, row));
        switch (m[2]) {
          case '=':
            return a === b;
          case '<>':
          case '!=':
            return a !== b;
          case '<':
            return a < b;
          case '>':
            return a > b;
          case '<=':
            return a <= b;
          case '>=':
            return a >= b;
          default:
            return false;
        }
      }
      throw new Error(`MemPool: cannot evaluate condition "${c}"`);
    });
  }

  project(row, cols) {
    if (cols.trim() === '*') return { ...row };
    const out = {};
    for (const part of splitTop(cols)) {
      const m = /^(\w+)(?: AS "?(\w+)"?)?$/i.exec(part.trim());
      if (!m) throw new Error(`MemPool: cannot project "${part}"`);
      out[m[2] || m[1]] = row[m[1]];
    }
    return out;
  }

  coerce(col, v) {
    if (JSON_COLS.has(col) && typeof v === 'string') {
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }
    return v;
  }

  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '');
    this.log.push(s);
    // F6. The schema trigger rejects UPDATE and DELETE. This pool does the same
    // so a test can update a row and see the refusal without Postgres.
    if (/^(UPDATE\s+audit_events\b|DELETE\s+FROM\s+audit_events\b)/i.test(s)) {
      throw new Error('audit_events is append-only');
    }
    let m;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^INSERT INTO (\w+) \(([^)]+)\) VALUES \((.+)\)(?: RETURNING (.+))?$/i.exec(s))) {
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      const table = (this.tables[m[1]] ||= []);
      const cols = m[2].split(',').map((c) => c.trim());
      const vals = splitTop(m[3]);
      if (cols.length !== vals.length) throw new Error('MemPool: column/value count mismatch');
      const row = { created_at: this.nowDate(), _seq: this.seq++ };
      cols.forEach((c, i) => {
        row[c] = this.coerce(c, this.evalExpr(vals[i], args, row));
      });
      table.push(row);
      return { rows: m[4] ? [this.project(row, m[4])] : [], rowCount: 1 };
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^UPDATE (\w+) SET (.+?) WHERE (.+?)(?: RETURNING (.+))?$/i.exec(s))) {
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      const table = (this.tables[m[1]] ||= []);
      const sets = splitTop(m[2]).map((p) => {
        const mm = /^(\w+) = (.+)$/s.exec(p.trim());
        if (!mm) throw new Error(`MemPool: cannot parse SET "${p}"`);
        return mm;
      });
      const hit = table.filter((r) => this.matches(r, m[3], args));
      for (const r of hit)
        for (const mm of sets) r[mm[1]] = this.coerce(mm[1], this.evalExpr(mm[2], args, r));
      return { rows: m[4] ? hit.map((r) => this.project(r, m[4])) : [], rowCount: hit.length };
    }
    if (
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      (m =
        /^SELECT (.+?) FROM (\w+)(?: WHERE (.+?))?(?: ORDER BY (\w+(?: ASC| DESC)?(?:, \w+(?: ASC| DESC)?)*))?(?: LIMIT (\$\d+|\d+))?$/i.exec(
          s,
        ))
    ) {
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      const table = (this.tables[m[2]] ||= []);
      let rows = m[3] ? table.filter((r) => this.matches(r, m[3], args)) : [...table];
      if (m[4]) {
        const keys = m[4].split(',').map((k) => {
          const [col, d = ''] = k.trim().split(/\s+/);
          return { col, dir: d.toUpperCase() === 'DESC' ? -1 : 1 };
        });
        rows.sort((a, b) => {
          for (const { col, dir } of keys) {
            const x = MemPool.toCmp(a[col]);
            const y = MemPool.toCmp(b[col]);
            if (x !== y) return dir * (x < y ? -1 : 1);
          }
          return keys[0].dir * (a._seq - b._seq);
        });
      }
      if (m[5])
        rows = rows.slice(0, Number(m[5].startsWith('$') ? args[Number(m[5].slice(1)) - 1] : m[5]));
      return { rows: rows.map((r) => this.project(r, m[1])), rowCount: rows.length };
    }
    throw new Error(`MemPool: unsupported query: ${s.slice(0, 120)}`);
  }
}

/** Fleet-repo GitHub App stand-in for requests: files by path, PRs opened on branches, merge state. */
export class FakeGitHub {
  constructor(files) {
    this.files = files;
    this.prs = [];
    this.branches = {};
  }
  async getFile(_repo, path) {
    return this.files[path] === undefined ? null : { text: this.files[path], sha: 'x' };
  }
  async openPullRequest({ repo, branch, files, title, body }) {
    this.branches[branch] = files;
    const number = 100 + this.prs.length;
    const pr = {
      number,
      repo,
      branch,
      files,
      title,
      body,
      state: 'open',
      merged: false,
      labels: [],
    };
    this.prs.push(pr);
    return { number, url: `https://example.test/pr/${number}`, branch, sha: 'abc', reused: false };
  }
  async labelIssue(_repo, number, name) {
    const pr = this.prs.find((p) => p.number === number);
    if (!pr) throw new Error(`no pr ${number}`);
    pr.labels = [...(pr.labels || []), name];
  }
  async pullRequestState(_repo, number) {
    const pr = this.prs.find((p) => p.number === number);
    return {
      state: pr.state,
      merged: pr.merged,
      mergedAt: pr.merged ? '2026-01-01T00:00:00Z' : null,
      mergeCommit: pr.merged ? 'deadbeef' : null,
    };
  }
}

/** Table-backed fake for requests.js SQL (its UPDATE uses CASE, which MemPool does not evaluate). */
export class FakeReqPool {
  constructor({ now } = {}) {
    this.rows = [];
    this.comments = [];
    this.now = now || (() => Date.now());
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT INTO request_comments')) {
      const [id, requestId, author, body, redactions, createdAt] = args;
      this.comments.push({
        id,
        requestId,
        author,
        body,
        redactions: JSON.parse(redactions),
        createdAt: new Date(createdAt),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM request_comments WHERE request_id = ANY($1::text[])')) {
      const byId = new Map();
      for (const c of this.comments) {
        if (!args[0].includes(c.requestId)) continue;
        const prev = byId.get(c.requestId);
        const count = (prev?.count ?? 0) + 1;
        const latest = !prev || c.createdAt >= prev.createdAt ? c : prev;
        byId.set(c.requestId, {
          requestId: c.requestId,
          author: latest.author,
          createdAt: latest.createdAt,
          count,
        });
      }
      return { rows: [...byId.values()] };
    }
    if (s.includes('FROM request_comments')) {
      const rows = this.comments
        .filter((c) => c.requestId === args[0])
        .map((c) => ({ ...c, redactions: { ...c.redactions } }));
      return { rows };
    }
    if (s.startsWith('INSERT INTO requests')) {
      const [id, slug, kind, summary, payload, requester] = args;
      const createdAt = new Date(this.now());
      this.rows.push({
        id,
        slug,
        kind,
        summary,
        payload: JSON.parse(payload),
        status: 'open',
        requester,
        decidedBy: null,
        decisionNote: null,
        approval: null,
        application: {},
        createdAt,
        updatedAt: createdAt,
        appliedAt: null,
        closeReason: null,
        trackingRef: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM requests WHERE slug = $1 AND kind = $2')) {
      return {
        rows: this.rows
          .filter((r) => r.slug === args[0] && r.kind === args[1])
          .map((r) => ({ ...r })),
      };
    }
    if (s.includes('FROM requests WHERE id = $1'))
      return { rows: this.rows.filter((r) => r.id === args[0]).map((r) => ({ ...r })) };
    if (s.includes('FROM requests')) {
      let out = this.rows;
      const m = /WHERE (.*) ORDER BY/.exec(s);
      if (m) {
        for (const cond of m[1].split(' AND ')) {
          const [col, ref] = cond.split(' = ');
          const any = /^ANY\(\$(\d+)::text\[\]\)$/.exec(ref);
          const v = args[Number(any ? any[1] : ref.slice(1)) - 1];
          out = out.filter((r) => (any ? v.includes(r[col]) : r[col] === v));
        }
      }
      if (/ORDER BY created_at (ASC|DESC)/.test(s)) {
        const dir = s.includes('ORDER BY created_at ASC') ? 1 : -1;
        out = [...out].sort((a, b) => dir * (a.createdAt - b.createdAt));
      }
      return { rows: out.slice(0, args[0]).map((r) => ({ ...r })) };
    }
    if (s.startsWith('UPDATE requests SET status = $2')) {
      const r = this.rows.find((x) => x.id === args[0]);
      r.status = args[1];
      if (args[2] != null) r.decidedBy = args[2];
      r.decisionNote = args[3];
      if (args[4]) r.approval = JSON.parse(args[4]);
      if (args[5]) r.application = JSON.parse(args[5]);
      if (args[1] === 'applied') r.appliedAt = new Date();
      if (args[1] === 'closed') {
        r.closeReason = args[6] ?? null;
        r.trackingRef = args[7] ?? null;
      }
      r.updatedAt = new Date(this.now());
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE requests SET application = $2')) {
      const r = this.rows.find((x) => x.id === args[0]);
      r.application = JSON.parse(args[1]);
      return { rows: [], rowCount: 1 };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('FakeReqPool: unhandled ' + s.slice(0, 80));
  }
}

export class FakeDirectives {
  constructor() {
    this.created = [];
  }
  async create(slug, input, principal) {
    const d = {
      id: `d-${this.created.length + 1}`,
      slug,
      ...input,
      requester: principal.requester,
      status: 'dispatched',
      createdAt: new Date().toISOString(),
      result: null,
    };
    this.created.push(d);
    return d;
  }
  async get(slug, id) {
    return this.created.find((d) => d.slug === slug && d.id === id) || null;
  }
  async listByTicket(slug, ticket) {
    return this.created.filter((d) => d.slug === slug && d.ticket === ticket);
  }
}

/**
 * GitHub stand-in for the site-review read model (sitereview.js): one content repository.
 * compares['<base>...<head>'] = {status, files: [{filename, status}], commits: [{sha, message, date}]};
 * files[`${ref}:${path}`] or files[path] = text; tree = [{path, sha}] at main.
 */
export class FakeSiteGitHub {
  constructor({
    heads = {},
    compares = {},
    tree = [],
    files = {},
    openPrs = [],
    prFiles = {},
    merged = [],
  } = {}) {
    Object.assign(this, { heads, compares, tree, files, openPrs, prFiles, merged });
    this.calls = [];
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async headSha(repo, branch) {
    this.calls.push(['headSha', branch]);
    return this.heads[branch] || null;
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async compareCommits(repo, base, head) {
    this.calls.push(['compare', `${base}...${head}`]);
    const c = this.compares[`${base}...${head}`];
    return c
      ? {
          status: c.status || 'ahead',
          aheadBy: c.aheadBy ?? (c.commits || []).length,
          behindBy: c.behindBy ?? 0,
          files: (c.files || []).map((f) => ({ previousFilename: null, ...f })),
          commits: c.commits || [],
        }
      : null;
  }
  async compareStatus(repo, base, head) {
    return (await this.compareCommits(repo, base, head))?.status || null;
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async treeFiles(repo, ref) {
    this.calls.push(['tree', ref]);
    return {
      truncated: false,
      files: this.tree.map((e) => ({ size: 1, sha: `blob-${e.path}`, ...e })),
    };
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async getFile(repo, path, ref) {
    this.calls.push(['getFile', path]);
    const text = this.files[`${ref}:${path}`] ?? this.files[path];
    return text === undefined ? null : { text, sha: `blob-${path}` };
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async listPullRequests(repo, { state = 'open' } = {}) {
    return state === 'open' ? this.openPrs : [];
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async pullRequestFiles(repo, number) {
    return this.prFiles[number] || [];
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async listMergedPullRequests(repo, { since, until }) {
    return this.merged.filter(
      (p) =>
        Date.parse(p.mergedAt) >= Date.parse(since) && Date.parse(p.mergedAt) < Date.parse(until),
    );
  }
  /** Branch-based opener (GitHubClient.openPullRequest): records the input; the same branch is "reused". */
  async openPullRequest(input) {
    this.calls.push(['openPullRequest', input.branch]);
    this.opened = this.opened || [];
    const reused = this.opened.some((o) => o.branch === input.branch);
    this.opened.push(input);
    return {
      number: 40 + this.opened.length,
      url: `https://github.example/${input.repo}/pull/${40 + this.opened.length}`,
      branch: input.branch,
      sha: `sha-${this.opened.length}`,
      reused,
    };
  }
}
