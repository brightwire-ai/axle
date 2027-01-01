// Private deployment-to-issue attribution links for neutral public issue labels (`src:hub`).
// Stores `(repo, issue_number, caller, relation, source)` so non-hub deployments and spokes
// do not expose deployment identifiers on public repositories while retaining authorization
// for closed-issue reads, coordination comments, list filters, and issue-watch discovery.

const VALID_RELATIONS = new Set(['from', 'affects']);
const VALID_SOURCES = new Set(['filed', 'legacy']);

function normalizeRepo(repo) {
  const s = String(repo || '')
    .trim()
    .toLowerCase();
  if (!s) throw new Error('repo is required');
  return s;
}

function normalizeIssueNumber(n) {
  const num = Number(n);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error('issueNumber must be a positive integer');
  }
  return num;
}

function normalizeCaller(caller) {
  const s = String(caller || '')
    .trim()
    .toLowerCase();
  if (!s) throw new Error('caller is required');
  return s;
}

function normalizeRelation(relation) {
  const s = String(relation || '')
    .trim()
    .toLowerCase();
  if (!VALID_RELATIONS.has(s)) {
    throw new Error("relation must be 'from' or 'affects'");
  }
  return s;
}

function normalizeSource(source = 'filed') {
  const s = String(source == null || source === '' ? 'filed' : source)
    .trim()
    .toLowerCase();
  if (!VALID_SOURCES.has(s)) {
    throw new Error("source must be 'filed' or 'legacy'");
  }
  return s;
}

function formatLinkRow(row) {
  return {
    repo: String(row.repo).toLowerCase(),
    issueNumber: Number(row.issue_number ?? row.issueNumber),
    caller: String(row.caller).toLowerCase(),
    relation: String(row.relation).toLowerCase(),
    source: String(row.source || 'filed').toLowerCase(),
    createdAt:
      (row.created_at ?? row.createdAt)
        ? new Date(row.created_at ?? row.createdAt).toISOString()
        : null,
  };
}

export class MemIssueCallerLinkStore {
  constructor() {
    this._links = new Map();
    this._migrations = new Map();
  }

  _linkKey(repo, issueNumber, caller, relation) {
    return `${repo}#${issueNumber}:${relation}:${caller}`;
  }

  _issueKey(repo, issueNumber) {
    return `${repo}#${issueNumber}`;
  }

  async link({ repo, issueNumber, caller, relation, source = 'filed' } = {}) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const c = normalizeCaller(caller);
    const rel = normalizeRelation(relation);
    const src = normalizeSource(source);
    const key = this._linkKey(r, n, c, rel);
    const existing = this._links.get(key);
    if (existing) {
      const nextSource = existing.source === 'filed' && src === 'legacy' ? 'filed' : src;
      existing.source = nextSource;
      return { repo: r, issueNumber: n, caller: c, relation: rel, source: nextSource };
    }
    this._links.set(key, {
      repo: r,
      issueNumber: n,
      caller: c,
      relation: rel,
      source: src,
      createdAt: new Date().toISOString(),
    });
    return { repo: r, issueNumber: n, caller: c, relation: rel, source: src };
  }

  async linksForIssue(repo, issueNumber, { relation = null } = {}) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const rel = relation != null && relation !== '' ? normalizeRelation(relation) : null;
    const out = [];
    for (const row of this._links.values()) {
      if (row.repo !== r || row.issueNumber !== n) continue;
      if (rel && row.relation !== rel) continue;
      out.push({ ...row });
    }
    return out;
  }

  async callersForIssue(repo, issueNumber, { relation = null } = {}) {
    const rows = await this.linksForIssue(repo, issueNumber, { relation });
    return [...new Set(rows.map((row) => row.caller))];
  }

  async issuesForCaller(repo, caller, { relation = null } = {}) {
    const r = normalizeRepo(repo);
    const c = normalizeCaller(caller);
    const rel = relation != null && relation !== '' ? normalizeRelation(relation) : null;
    const nums = new Set();
    for (const row of this._links.values()) {
      if (row.repo !== r || row.caller !== c) continue;
      if (rel && row.relation !== rel) continue;
      nums.add(row.issueNumber);
    }
    return [...nums].sort((a, b) => b - a);
  }

  async markMigrated(repo, issueNumber) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const key = this._issueKey(r, n);
    if (!this._migrations.has(key)) {
      this._migrations.set(key, {
        repo: r,
        issueNumber: n,
        migratedAt: new Date().toISOString(),
      });
    }
    return { repo: r, issueNumber: n, migrated: true };
  }

  async isMigrated(repo, issueNumber) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    return this._migrations.has(this._issueKey(r, n));
  }

  async migratedIssues(repo, issueNumbers = null) {
    const r = normalizeRepo(repo);
    if (Array.isArray(issueNumbers) && issueNumbers.length === 0) return new Set();
    const filter = Array.isArray(issueNumbers)
      ? new Set(issueNumbers.map((num) => normalizeIssueNumber(num)))
      : null;
    const out = new Set();
    for (const row of this._migrations.values()) {
      if (row.repo !== r) continue;
      if (filter && !filter.has(row.issueNumber)) continue;
      out.add(row.issueNumber);
    }
    return out;
  }
}

export class PgIssueCallerLinkStore {
  constructor(pool) {
    this.pool = pool;
  }

  async link({ repo, issueNumber, caller, relation, source = 'filed' } = {}) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const c = normalizeCaller(caller);
    const rel = normalizeRelation(relation);
    const src = normalizeSource(source);
    const res = await this.pool.query(
      `INSERT INTO issue_caller_links (repo, issue_number, caller, relation, source)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (repo, issue_number, caller, relation) DO UPDATE SET
         source = CASE
           WHEN issue_caller_links.source = 'filed' AND EXCLUDED.source = 'legacy'
             THEN issue_caller_links.source
           ELSE EXCLUDED.source
         END
       RETURNING repo, issue_number, caller, relation, source`,
      [r, n, c, rel, src],
    );
    const row = res.rows?.[0];
    return {
      repo: row ? String(row.repo).toLowerCase() : r,
      issueNumber: row ? Number(row.issue_number) : n,
      caller: row ? String(row.caller).toLowerCase() : c,
      relation: row ? String(row.relation).toLowerCase() : rel,
      source: row ? String(row.source).toLowerCase() : src,
    };
  }

  async linksForIssue(repo, issueNumber, { relation = null } = {}) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const rel = relation != null && relation !== '' ? normalizeRelation(relation) : null;
    const sql = rel
      ? `SELECT repo, issue_number, caller, relation, source, created_at
         FROM issue_caller_links
         WHERE lower(repo) = lower($1) AND issue_number = $2 AND relation = $3
         ORDER BY caller ASC`
      : `SELECT repo, issue_number, caller, relation, source, created_at
         FROM issue_caller_links
         WHERE lower(repo) = lower($1) AND issue_number = $2
         ORDER BY relation ASC, caller ASC`;
    const params = rel ? [r, n, rel] : [r, n];
    const res = await this.pool.query(sql, params);
    return (res.rows || []).map(formatLinkRow);
  }

  async callersForIssue(repo, issueNumber, { relation = null } = {}) {
    const rows = await this.linksForIssue(repo, issueNumber, { relation });
    return [...new Set(rows.map((row) => row.caller))];
  }

  async issuesForCaller(repo, caller, { relation = null } = {}) {
    const r = normalizeRepo(repo);
    const c = normalizeCaller(caller);
    const rel = relation != null && relation !== '' ? normalizeRelation(relation) : null;
    const sql = rel
      ? `SELECT DISTINCT issue_number
         FROM issue_caller_links
         WHERE lower(repo) = lower($1) AND caller = $2 AND relation = $3
         ORDER BY issue_number DESC`
      : `SELECT DISTINCT issue_number
         FROM issue_caller_links
         WHERE lower(repo) = lower($1) AND caller = $2
         ORDER BY issue_number DESC`;
    const params = rel ? [r, c, rel] : [r, c];
    const res = await this.pool.query(sql, params);
    return (res.rows || []).map((row) => Number(row.issue_number));
  }

  async markMigrated(repo, issueNumber) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    await this.pool.query(
      `INSERT INTO issue_caller_migrations (repo, issue_number)
       VALUES ($1, $2)
       ON CONFLICT (repo, issue_number) DO NOTHING`,
      [r, n],
    );
    return { repo: r, issueNumber: n, migrated: true };
  }

  async isMigrated(repo, issueNumber) {
    const r = normalizeRepo(repo);
    const n = normalizeIssueNumber(issueNumber);
    const res = await this.pool.query(
      `SELECT 1 FROM issue_caller_migrations
       WHERE lower(repo) = lower($1) AND issue_number = $2
       LIMIT 1`,
      [r, n],
    );
    return Boolean(res.rows?.length);
  }

  async migratedIssues(repo, issueNumbers = null) {
    const r = normalizeRepo(repo);
    if (Array.isArray(issueNumbers) && issueNumbers.length === 0) return new Set();
    const res = Array.isArray(issueNumbers)
      ? await this.pool.query(
          `SELECT issue_number FROM issue_caller_migrations
           WHERE lower(repo) = lower($1) AND issue_number = ANY($2::int[])`,
          [r, issueNumbers.map((num) => normalizeIssueNumber(num))],
        )
      : await this.pool.query(
          `SELECT issue_number FROM issue_caller_migrations
           WHERE lower(repo) = lower($1)`,
          [r],
        );
    return new Set((res.rows || []).map((row) => Number(row.issue_number)));
  }
}
