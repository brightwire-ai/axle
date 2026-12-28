// Write-time canonical GitHub issue ownership verification and atomic coordination
// (#2408, #2461, #2575). Resolves verified claims (docs/maintainers/multi-maintainer.md),
// GitHub assignees, active Planka cards, open PRs/drafts, and active DB runner/reservation
// leases at write time so distinct cards, spokes, or workers cannot duplicate work on one
// canonical issue.

import { createHash } from 'node:crypto';
import { HttpError } from './http.js';
import { mapLimit } from './pullsweep.js';

// Aligned with the 4-hour maintainer claim rule in docs/maintainers/multi-maintainer.md.
export const DEFAULT_CLAIM_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_RESERVATION_TTL_SECONDS = 300;
export const DEFAULT_MAX_COMMENT_PAGES = 5;
export const DEFAULT_MAX_PULL_PAGES = 5;
export const RESERVATION_ACTIVE_STATES = Object.freeze(['reserved', 'active']);

const ISSUE_SHORT_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/;
const ISSUE_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]{0,9})\/?$/;
const ISSUE_IN_TEXT_RE =
  /(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]{0,9})|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,9}))/;
const ISSUE_NUMBER_ONLY_RE = /(?:^|[\s([#:])#([1-9][0-9]{0,9})\b/;
const BARE_NUMBER_RE = /^#?([1-9][0-9]{0,9})$/;
const METADATA_ISSUE_LINE_RE =
  /^(?:canonical[-_ ]?issue|source[-_ ]?issue|github[-_ ]?issue|issue[-_ ]?url|issue|source)\s*:\s*(.+)$/gim;
const SCOPE_REPO_RE = /^\s*repo\s*:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s*$/im;
const CLOSED_LIST_RE = /^(?:done|archived?|closed|trash|completed?)$/i;
const ARCHIVED_BOARD_RE = /^\[ARCHIVED\b/i;
const CARDS_CONCURRENCY = 4;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function holdError(status, message, details = {}) {
  return new HttpError(status, message, {
    hold: true,
    ...details,
  });
}

export function formatReservationId(slug, canonicalIssue, generation) {
  const ref = canonicalIssueRef(canonicalIssue);
  if (!slug || !ref || !Number.isInteger(Number(generation))) return null;
  return `${String(slug).trim().toLowerCase()}|${ref.key}|${Number(generation)}`;
}

export function parseReservationId(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split('|');
  if (parts.length !== 3) return null;
  const slug = parts[0].trim().toLowerCase();
  const generation = Number(parts[2]);
  if (!slug || !Number.isInteger(generation) || generation < 1) return null;
  try {
    const ref = canonicalIssueRef(parts[1]);
    return ref ? { slug, canonicalIssue: ref.key, generation } : null;
  } catch {
    return null;
  }
}

export function deriveCardIdempotencyKey({
  slug,
  owner,
  listId,
  canonicalIssue,
  name = '',
  description = '',
}) {
  const ref = canonicalIssueRef(canonicalIssue);
  if (!slug || !owner || !listId || !ref) return null;
  const digest = createHash('sha256')
    .update(String(name || ''), 'utf8')
    .update('\0')
    .update(String(description || ''), 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `card:${String(slug).toLowerCase()}:${String(owner).toLowerCase()}:${String(listId)}:${ref.key}:${digest}`;
}

/**
 * Remove `## BRIEF` prose sections (outside fenced code blocks) before scanning metadata/claims
 * so untrusted brief text cannot spoof ownership or claim authority.
 */
export function stripUntrustedBriefText(raw) {
  const lines = String(raw || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  const kept = [];
  let inBrief = false;
  let fenceChar = null;
  for (const line of lines) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const ch = fm[1][0];
      if (!fenceChar) fenceChar = ch;
      else if (fenceChar === ch) fenceChar = null;
    }
    if (!fenceChar) {
      const m = /^##\s+([A-Za-z][A-Za-z0-9_-]*)\s*$/.exec(line.trim());
      if (m) {
        inBrief = m[1].toUpperCase() === 'BRIEF';
        if (inBrief) continue;
      }
    }
    if (!inBrief) kept.push(line);
  }
  return kept.join('\n');
}

const STATE_FENCE_RE = /^([`~]{3,})([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm;

function parseFlatYamlState(body) {
  const out = {};
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value === '' || value === 'null' || value === '~') out[m[1]] = null;
    else if (value === 'true') out[m[1]] = true;
    else if (value === 'false') out[m[1]] = false;
    else if (/^[1-9][0-9]{0,9}$/.test(value)) out[m[1]] = Number(value);
    else out[m[1]] = value;
  }
  return Object.keys(out).length ? out : null;
}

function parseCardState(desc) {
  const text = String(desc || '').replace(/\r\n/g, '\n');
  const stateAt = text.search(/^##\s+STATE\s*$/im);
  if (stateAt < 0) return null;
  const rest = text.slice(stateAt);
  const nextHeading = rest.slice(1).search(/^##\s+/m);
  const region = nextHeading >= 0 ? rest.slice(0, nextHeading + 1) : rest;
  STATE_FENCE_RE.lastIndex = 0;
  const m = STATE_FENCE_RE.exec(region);
  if (!m?.[3]) return null;
  const lang = (m[2] || '').toLowerCase();
  const body = m[3].trim();
  if (!body) return null;
  if (lang === 'json' || body.startsWith('{')) {
    try {
      const value = JSON.parse(body);
      if (isPlainObject(value)) return value;
    } catch {
      if (lang === 'json' || body.startsWith('{')) return null;
    }
  }
  if (lang === 'yaml' || lang === 'yml' || lang === '') return parseFlatYamlState(body);
  return null;
}

/**
 * Normalize a canonical GitHub issue identifier (`owner/repo#N`, URL, or `{ repo, number }`).
 * Returns null if `input` is empty/null/undefined; throws 400 if malformed.
 */
export function canonicalIssueRef(input) {
  if (input == null || input === '') return null;
  if (isPlainObject(input)) {
    const repo = String(input.repo || '').trim();
    const num = Number(input.number);
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isInteger(num) || num <= 0) {
      throw new HttpError(400, 'invalid canonicalIssue object');
    }
    return {
      repo,
      number: num,
      key: `${repo}#${num}`,
      url: `https://github.com/${repo}/issues/${num}`,
    };
  }
  const s = String(input).trim();
  if (!s) return null;
  const mShort = ISSUE_SHORT_RE.exec(s);
  if (mShort) {
    const repo = mShort[1];
    const number = Number(mShort[2]);
    return {
      repo,
      number,
      key: `${repo}#${number}`,
      url: `https://github.com/${repo}/issues/${number}`,
    };
  }
  const mUrl = ISSUE_URL_RE.exec(s);
  if (mUrl) {
    const repo = mUrl[1];
    const number = Number(mUrl[2]);
    return {
      repo,
      number,
      key: `${repo}#${number}`,
      url: `https://github.com/${repo}/issues/${number}`,
    };
  }
  throw new HttpError(400, `invalid canonical issue reference: ${s.slice(0, 120)}`);
}

function parseIssueRefFromValue(val, defaultRepo = null) {
  if (typeof val === 'number' && Number.isInteger(val) && val > 0 && defaultRepo) {
    try {
      return canonicalIssueRef({ repo: defaultRepo, number: val });
    } catch {
      return null;
    }
  }
  if (typeof val !== 'string' || !val.trim()) return null;
  const trimmed = val.trim();
  try {
    return canonicalIssueRef(trimmed);
  } catch {
    const inline = ISSUE_IN_TEXT_RE.exec(trimmed);
    if (inline) {
      const repo = inline[1] || inline[3];
      const num = Number(inline[2] || inline[4]);
      return canonicalIssueRef({ repo, number: num });
    }
    if (defaultRepo) {
      const bare = BARE_NUMBER_RE.exec(trimmed);
      if (bare) return canonicalIssueRef({ repo: defaultRepo, number: Number(bare[1]) });
      const inText = ISSUE_NUMBER_ONLY_RE.exec(trimmed);
      if (inText) return canonicalIssueRef({ repo: defaultRepo, number: Number(inText[1]) });
    }
    return null;
  }
}

/**
 * Extract the created/reconciled card id from a `planka_create_card` tool response.
 * Supports both structured `{ id, item: { id }, cardId }` objects and `mcp-planka`'s
 * text reply (`Created card (id: <id>)...` / `Reconciled existing card (id: <id>)...`
 * with optional trailing JSON clip). Returns null when no valid id is present.
 */
export function cardIdFromPlankaCreate(created) {
  if (typeof created === 'string') {
    const line = /^(?:Created|Reconciled existing) card \(id: ([^)\s]+)\)/.exec(created.trim());
    if (line && line[1] && line[1] !== '?') return line[1];
    const nl = created.indexOf('\n');
    if (nl >= 0) {
      try {
        const doc = JSON.parse(created.slice(nl + 1));
        const id = String(doc?.item?.id ?? doc?.id ?? doc?.cardId ?? '').trim();
        if (id && id !== '?') return id;
      } catch {
        /* trailing text was not JSON */
      }
    }
    return null;
  }
  if (created && typeof created === 'object') {
    const id = String(created?.item?.id ?? created?.id ?? created?.cardId ?? '').trim();
    if (id && id !== '?') return id;
  }
  return null;
}

/**
 * Normalize a stored runner `requester` audit string (e.g. `human:alice@example.test via mcp-axle`,
 * `tenant:maint-a/engineering`, `hub-agent:engineering`) back to the canonical owner identity.
 */
export function ownerFromRequester(requester) {
  const s = String(requester || '')
    .trim()
    .toLowerCase();
  if (!s) return '';
  if (s.startsWith('human:')) {
    const via = s.indexOf(' via ');
    return (via > 0 ? s.slice(0, via) : s).trim();
  }
  if (
    s === 'hub' ||
    s.startsWith('tenant:') ||
    s.startsWith('hub-agent:') ||
    s.startsWith('assistant:') ||
    s.startsWith('service-account:')
  ) {
    return s;
  }
  return '';
}

/** Extract canonical issue ONLY from structured card metadata (`STATE` JSON/YAML / typed fields / title), never `## BRIEF`. */
export function issueFromTrustedCardMetadata(card) {
  if (!isPlainObject(card)) return null;
  if (card.canonicalIssue != null && card.canonicalIssue !== '') {
    try {
      return canonicalIssueRef(card.canonicalIssue);
    } catch {
      return null;
    }
  }
  const desc = stripUntrustedBriefText(card.description || '');
  const state = isPlainObject(card.state) ? card.state : parseCardState(desc);
  const stateRepo =
    typeof state?.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(state.repo.trim())
      ? state.repo.trim()
      : null;
  const scopeRepo = SCOPE_REPO_RE.exec(desc)?.[1] || stateRepo || null;
  if (isPlainObject(state)) {
    for (const field of [
      state.canonical_issue,
      state.canonicalIssue,
      state.issue_url,
      state.github_issue,
      state.source_issue,
      state.issue,
    ]) {
      const parsed = parseIssueRefFromValue(field, scopeRepo);
      if (parsed) return parsed;
    }
  }
  for (const metaLine of desc.matchAll(METADATA_ISSUE_LINE_RE)) {
    const parsed = parseIssueRefFromValue(metaLine[1], scopeRepo);
    if (parsed) return parsed;
  }
  const name = String(card.name || '').trim();
  const inName = ISSUE_IN_TEXT_RE.exec(name);
  if (inName) {
    const repo = inName[1] || inName[3];
    const num = Number(inName[2] || inName[4]);
    return canonicalIssueRef({ repo, number: num });
  }
  if (scopeRepo) {
    const numInName = ISSUE_NUMBER_ONLY_RE.exec(name);
    if (numInName) {
      return canonicalIssueRef({ repo: scopeRepo, number: Number(numInName[1]) });
    }
  }
  return null;
}

function parseTimestampMs(raw) {
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : NaN;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

/**
 * Derive a single canonical, spoof-proof ownership identity from an authenticated principal.
 * Shared by HubPlanka, mcp-planka, and Runners so a card created by an actor can be handed
 * off or dispatched under that actor's verified identity while any other actor is refused with 409.
 */
export function ownerIdentityForPrincipal(principal) {
  if (!isPlainObject(principal)) return '';
  const kind = String(principal.kind || '')
    .trim()
    .toLowerCase();
  if (kind === 'human') {
    const email = typeof principal.email === 'string' ? principal.email.trim().toLowerCase() : '';
    if (email) return `human:${email}`;
    const subject =
      typeof principal.subject === 'string' ? principal.subject.trim().toLowerCase() : '';
    return subject ? `human:${subject}` : '';
  }
  if (kind === 'hub-agent') {
    const persona =
      typeof principal.persona === 'string' ? principal.persona.trim().toLowerCase() : '';
    return persona ? `hub-agent:${persona}` : '';
  }
  if (kind === 'assistant') {
    const id = String(principal.persona || principal.client || principal.subject || '')
      .trim()
      .toLowerCase();
    return id ? `assistant:${id}` : '';
  }
  if (kind === 'hub') return 'hub';
  if (kind === 'tenant') {
    const slug = String(principal.slug || '')
      .trim()
      .toLowerCase();
    const persona = String(principal.persona || '')
      .trim()
      .toLowerCase();
    if (!slug) return '';
    return persona ? `tenant:${slug}/${persona}` : `tenant:${slug}`;
  }
  if (kind === 'mcp-planka') {
    if (principal.directHuman) {
      const email =
        typeof principal.humanEmail === 'string' ? principal.humanEmail.trim().toLowerCase() : '';
      if (email) return `human:${email}`;
      const subject =
        typeof principal.humanSubject === 'string'
          ? principal.humanSubject.trim().toLowerCase()
          : '';
      if (subject) return `human:${subject}`;
    }
    const slug = String(principal.slug || '')
      .trim()
      .toLowerCase();
    const persona = String(principal.persona || '')
      .trim()
      .toLowerCase();
    if (!slug) return '';
    if (slug === 'hub' && persona) return `hub-agent:${persona}`;
    return persona ? `tenant:${slug}/${persona}` : `tenant:${slug}`;
  }
  if (kind === 'service-account') {
    const client = String(principal.client || '')
      .trim()
      .toLowerCase();
    return client ? `service-account:${client}` : '';
  }
  return '';
}

function stripClaimPrefix(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  return s.replace(/^(?:maintainer|claimed|owner)\s*:\s*/i, '');
}

/**
 * True when an active GitHub claim/assignee owner (e.g. `maintainer:maint-a`, `dana`, or
 * `owner: alice`) belongs to `principalOwner` (e.g. `tenant:maint-a/main`, `assistant:antigravity`,
 * `human:alice@example.test`, or `alice`). Never matches bare persona names across spokes.
 */
export function claimMatchesOwner(claimOwner, principalOwner) {
  const rawClaim = String(claimOwner || '')
    .trim()
    .toLowerCase();
  const claim = stripClaimPrefix(rawClaim);
  const owner = String(principalOwner || '')
    .trim()
    .toLowerCase();
  if (!claim || !owner) return false;
  if (rawClaim === owner || claim === owner) return true;
  if (owner.startsWith('tenant:')) {
    const rest = owner.slice('tenant:'.length);
    const slash = rest.indexOf('/');
    const slug = slash > 0 ? rest.slice(0, slash) : rest;
    return claim === rest || claim === slug || rawClaim === `tenant:${slug}`;
  }
  if (owner.startsWith('assistant:')) return claim === owner.slice('assistant:'.length);
  if (owner.startsWith('hub-agent:')) return claim === owner.slice('hub-agent:'.length);
  if (owner.startsWith('service-account:')) return claim === owner.slice('service-account:'.length);
  if (owner.startsWith('human:')) {
    const id = owner.slice('human:'.length);
    if (claim === id) return true;
    const at = id.indexOf('@');
    if (at > 0 && claim === id.slice(0, at)) return true;
  }
  return false;
}

function labelOwner(labels = []) {
  for (const raw of labels) {
    const name = typeof raw === 'string' ? raw : raw?.name;
    const m = /^(?:maintainer|claimed|owner)\s*:\s*([a-z0-9_.-]{1,64})$/i.exec(
      String(name || '').trim(),
    );
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function extractAssignees(issueDoc) {
  const out = [];
  const rawList = Array.isArray(issueDoc?.assignees) ? issueDoc.assignees : [];
  for (const a of rawList) {
    const login = typeof a === 'string' ? a : a?.login;
    if (typeof login === 'string' && login.trim()) {
      const norm = login.trim().toLowerCase();
      if (!out.includes(norm)) out.push(norm);
    }
  }
  if (!out.length && issueDoc?.assignee) {
    const login =
      typeof issueDoc.assignee === 'string' ? issueDoc.assignee : issueDoc.assignee?.login;
    if (typeof login === 'string' && login.trim()) out.push(login.trim().toLowerCase());
  }
  return out;
}

function extractCommentOwner(cleaned, comment) {
  const ownerMatch = /^(?:owner|maintainer|claimer)\s*:\s*([a-z0-9_.@:/-]{1,128})\s*$/im.exec(
    cleaned,
  );
  if (ownerMatch?.[1]) return stripClaimPrefix(ownerMatch[1]);
  const tagMatch = /^\[(?:maintainer|owner)\s*:\s*([a-z0-9_.@:/-]{1,128})\]/im.exec(cleaned);
  if (tagMatch?.[1]) return tagMatch[1].trim().toLowerCase();
  const author = String(comment.author ?? comment.user?.login ?? '').trim();
  return author.toLowerCase();
}

/**
 * Resolve verified active issue claims and GitHub assignees per docs/maintainers/multi-maintainer.md.
 * - Live while `< claimTtlMs` (default 4h = 14400s); expired at `>= claimTtlMs`.
 * - Qualifying lease activity during a live lease: `## Claim`, `## Claim refresh`,
 *   `## Pull request opened`, `## Blocked`, `## Stopped`, and linked PR commit timestamps.
 * - Non-qualifying chatter comments and timestamps written in comment body text never extend a lease.
 * - Premature `## Takeover` while another maintainer's claim is live is ignored.
 * - Stale `maintainer:<name>` labels left behind after a 4h+ claim expires do NOT block takeover.
 * - Fails closed (`ok: false, status: 503`) on incomplete/unknown issue or comment evidence.
 */
export function evaluateIssueClaim({
  issueDoc,
  comments,
  pulls = [],
  canonicalIssue = null,
  acceptedAt = null,
  now = () => Date.now(),
  claimTtlMs = DEFAULT_CLAIM_TTL_MS,
} = {}) {
  if (!isPlainObject(issueDoc) || (issueDoc.state !== 'open' && issueDoc.state !== 'closed')) {
    return {
      ok: false,
      status: 503,
      reason: 'unknown canonical issue state; failing closed before write',
    };
  }
  if (!Array.isArray(comments)) {
    return {
      ok: false,
      status: 503,
      reason: 'issue claim comment stream unavailable; failing closed before write',
    };
  }
  const acceptedMs = parseTimestampMs(acceptedAt);
  const nowMs = now();
  const ttlValid = Number.isFinite(claimTtlMs) && claimTtlMs > 0;
  const events = [];

  for (const c of comments) {
    if (!isPlainObject(c)) continue;
    const atMs = parseTimestampMs(c.createdAt ?? c.created_at);
    if (!Number.isFinite(atMs)) continue;
    if (Number.isFinite(acceptedMs) && atMs < acceptedMs) continue;
    const cleaned = stripUntrustedBriefText(c.body ?? c.text ?? '');
    const heading =
      /^##\s+(Claim(?:\s+refresh)?|Takeover|Release|Pull\s+request\s+opened|Blocked|Stopped)\b/im.exec(
        cleaned,
      );
    if (!heading) continue;
    const h = heading[1].toLowerCase().replace(/\s+/g, ' ');
    let kind;
    if (h.startsWith('release')) kind = 'release';
    else if (h.startsWith('takeover')) kind = 'takeover';
    else if (h === 'claim' || h === 'claim refresh') kind = 'claim';
    else kind = 'activity';
    const owner = extractCommentOwner(cleaned, c);
    if (!owner) continue;
    events.push({ kind, owner, atMs });
  }

  // Optional linked PR commit timestamps count as qualifying activity during a live lease.
  if (Array.isArray(pulls) && pulls.length && canonicalIssue) {
    const ref = canonicalIssueRef(canonicalIssue);
    for (const pr of pulls) {
      if (!isPlainObject(pr)) continue;
      if (!pullTargetsIssue(pr, ref)) continue;
      const commitMs = parseTimestampMs(
        pr.lastCommitAt ?? pr.headCommittedAt ?? pr.committedAt ?? pr.pushedAt,
      );
      if (!Number.isFinite(commitMs)) continue;
      if (Number.isFinite(acceptedMs) && commitMs < acceptedMs) continue;
      const prOwner = String(pr.owner || pr.author || pr.user?.login || '')
        .trim()
        .toLowerCase();
      if (!prOwner) continue;
      events.push({ kind: 'activity', owner: prOwner, atMs: commitMs });
    }
  }

  events.sort((a, b) => a.atMs - b.atMs);
  let active = null;
  let expiredOwner = null;

  const isExpiredAt = (lease, tMs) =>
    Boolean(lease && ttlValid && tMs - lease.refreshedAtMs >= claimTtlMs);

  for (const ev of events) {
    if (active && isExpiredAt(active, ev.atMs)) {
      expiredOwner = active.owner;
      active = null;
    }
    if (ev.kind === 'release') {
      if (active && (active.owner === ev.owner || claimMatchesOwner(ev.owner, active.owner))) {
        active = null;
        expiredOwner = null;
      }
      continue;
    }
    if (ev.kind === 'activity') {
      if (active && (active.owner === ev.owner || claimMatchesOwner(ev.owner, active.owner))) {
        active.refreshedAtMs = Math.max(active.refreshedAtMs, ev.atMs);
      }
      continue;
    }
    if (ev.kind === 'takeover') {
      if (!active || active.owner === ev.owner || claimMatchesOwner(ev.owner, active.owner)) {
        active = { owner: ev.owner, atMs: ev.atMs, refreshedAtMs: ev.atMs };
        expiredOwner = null;
      }
      // Premature takeover while another maintainer's claim is still live (< 4h) is ignored.
      continue;
    }
    // kind === 'claim' (## Claim or ## Claim refresh)
    if (!active) {
      active = { owner: ev.owner, atMs: ev.atMs, refreshedAtMs: ev.atMs };
      expiredOwner = null;
    } else if (active.owner === ev.owner || claimMatchesOwner(ev.owner, active.owner)) {
      active.refreshedAtMs = Math.max(active.refreshedAtMs, ev.atMs);
    }
    // Earliest timestamp wins when two distinct maintainers post `## Claim` while live.
  }

  if (active && isExpiredAt(active, nowMs)) {
    expiredOwner = active.owner;
    active = null;
  }

  const labelClaimOwner = labelOwner(issueDoc.labels);
  const releasedAfterAccept = events.some((ev) => ev.kind === 'release');
  const labelIsStaleFromExpiry = Boolean(
    labelClaimOwner &&
      expiredOwner &&
      (labelClaimOwner === expiredOwner ||
        claimMatchesOwner(labelClaimOwner, expiredOwner) ||
        claimMatchesOwner(expiredOwner, labelClaimOwner)),
  );
  const resolvedOwner =
    active?.owner ||
    (!releasedAfterAccept && !labelIsStaleFromExpiry && !Number.isFinite(acceptedMs)
      ? labelClaimOwner
      : null);

  const assignees = extractAssignees(issueDoc);

  return {
    ok: true,
    issueState: issueDoc.state,
    active: Boolean(resolvedOwner),
    owner: resolvedOwner,
    expiredOwner,
    assignees,
    since: active ? new Date(active.atMs).toISOString() : null,
    refreshedAt: active ? new Date(active.refreshedAtMs).toISOString() : null,
  };
}

function pullTargetsIssue(pr, ref) {
  if (!ref) return false;
  const issueNumRefRe = new RegExp(
    `(?:^|[\\s:(])(?:(?:closes|fixes|resolves|refs|for)\\s+)?#${ref.number}\\b`,
    'i',
  );
  const text = `${String(pr.title || '')}\n${String(pr.body || '')}`;
  return (
    pr.canonicalIssue === ref.key ||
    pr.issue === ref.key ||
    Number(pr.issueNumber) === ref.number ||
    (Array.isArray(pr.issues) && pr.issues.map(String).includes(ref.key)) ||
    text.includes(ref.key) ||
    text.includes(ref.url) ||
    issueNumRefRe.test(text)
  );
}

/** Check whether any open PR/draft covers `canonicalIssue`. Fails closed on unknown PR data. */
export function evaluateOpenDrafts({
  pulls,
  canonicalIssue,
  allowPullNumbers = [],
  acceptedAt = null,
} = {}) {
  if (!Array.isArray(pulls)) {
    return {
      ok: false,
      status: 503,
      reason: 'open pull request check unavailable; failing closed',
    };
  }
  const ref = canonicalIssueRef(canonicalIssue);
  const allowSet = new Set((allowPullNumbers || []).map((n) => Number(n)));
  const acceptedMs = parseTimestampMs(acceptedAt);

  for (const pr of pulls) {
    if (!isPlainObject(pr) || !pr.state) {
      return { ok: false, status: 503, reason: 'pull request state unknown; failing closed' };
    }
    if (String(pr.state).toLowerCase() !== 'open') continue;
    const num = Number(pr.number);
    if (Number.isInteger(num) && allowSet.has(num)) continue;
    const createdMs = parseTimestampMs(pr.createdAt ?? pr.created_at);
    if (Number.isFinite(acceptedMs) && Number.isFinite(createdMs) && createdMs < acceptedMs) {
      continue;
    }
    if (pullTargetsIssue(pr, ref)) {
      return {
        ok: true,
        blocking: {
          number: num || null,
          url: pr.url || `https://github.com/${ref.repo}/pull/${num || ''}`,
          owner: String(pr.owner || pr.author || pr.user?.login || '').toLowerCase() || null,
          draft: pr.draft === true,
        },
      };
    }
  }
  return { ok: true, blocking: null };
}

function cardIsArchivedOrDone(card) {
  const listType = String(card.listType || card.list?.type || '').toLowerCase();
  if (
    listType === 'closed' ||
    listType === 'archive' ||
    listType === 'archived' ||
    listType === 'trash'
  ) {
    return true;
  }
  const listName = String(card.listName || card.list?.name || '').trim();
  if (CLOSED_LIST_RE.test(listName)) return true;
  const boardName = String(card.boardName || card.board?.name || '').trim();
  if (ARCHIVED_BOARD_RE.test(boardName)) return true;
  const state = isPlainObject(card.state)
    ? card.state
    : parseCardState(stripUntrustedBriefText(card.description || ''));
  if (typeof state?.status === 'string' && CLOSED_LIST_RE.test(state.status.trim())) return true;
  return false;
}

function cardOwner(card) {
  const state = isPlainObject(card.state)
    ? card.state
    : parseCardState(stripUntrustedBriefText(card.description || ''));
  if (typeof state?.owner === 'string' && state.owner.trim()) {
    return state.owner.trim().toLowerCase();
  }
  if (typeof card.owner === 'string' && card.owner.trim()) {
    return card.owner.trim().toLowerCase();
  }
  return null;
}

/** Check active Planka cards referencing `canonicalIssue`. Fails closed on unreadable/missing list. */
export function evaluateActiveCards({
  cards,
  canonicalIssue,
  currentCardId = null,
  acceptedAt = null,
} = {}) {
  if (!Array.isArray(cards)) {
    return { ok: false, status: 503, reason: 'Planka card inventory unavailable; failing closed' };
  }
  const ref = canonicalIssueRef(canonicalIssue);
  const acceptedMs = parseTimestampMs(acceptedAt);
  for (const card of cards) {
    if (!isPlainObject(card)) continue;
    if (currentCardId && String(card.id) === String(currentCardId)) continue;
    if (cardIsArchivedOrDone(card)) continue;
    const cardIssue = issueFromTrustedCardMetadata(card);
    if (!cardIssue || cardIssue.key !== ref.key) continue;
    const updatedMs = parseTimestampMs(card.updatedAt ?? card.updated_at ?? card.createdAt);
    if (Number.isFinite(acceptedMs) && Number.isFinite(updatedMs) && updatedMs < acceptedMs) {
      continue;
    }
    return {
      ok: true,
      blocking: {
        cardId: String(card.id),
        cardUrl: card.url || null,
        listId: card.listId != null ? String(card.listId) : null,
        name: String(card.name || ''),
        owner: cardOwner(card),
      },
    };
  }
  return { ok: true, blocking: null };
}

/** Verify write authority; fails closed on `'denied'`, `'unknown'`, or missing owner/principal. */
export function verifyIssueWriteAuthority({
  principal = null,
  authority = 'verified',
  expectedOwner = '',
} = {}) {
  if (authority === 'denied' || authority === 'unknown' || principal?.authority === 'denied') {
    throw holdError(403, `issue write authority is ${authority || 'denied'}`, {
      code: 'issue_ownership_denied',
      reason: 'authority_denied',
    });
  }
  if (!principal || !String(expectedOwner || '').trim()) {
    throw holdError(403, 'verified caller principal and expectedOwner are required', {
      code: 'issue_ownership_denied',
      reason: 'authority_denied',
    });
  }
  return String(expectedOwner).trim().toLowerCase();
}

export class IssueOwnershipCoordinator {
  constructor({
    pool,
    github = null,
    cards = null,
    audit = null,
    now = () => new Date(),
    claimTtlMs = DEFAULT_CLAIM_TTL_MS,
    reservationTtlSeconds = DEFAULT_RESERVATION_TTL_SECONDS,
    maxCommentPages = DEFAULT_MAX_COMMENT_PAGES,
    maxPullPages = DEFAULT_MAX_PULL_PAGES,
    tenants = [],
    boards = [],
  }) {
    this.pool = pool;
    this.github = github;
    this.cards = cards;
    this.audit = audit;
    this.now = now;
    this.claimTtlMs = claimTtlMs;
    this.reservationTtlSeconds = reservationTtlSeconds;
    this.maxCommentPages = Math.max(1, Number(maxCommentPages) || DEFAULT_MAX_COMMENT_PAGES);
    this.maxPullPages = Math.max(1, Number(maxPullPages) || DEFAULT_MAX_PULL_PAGES);
    this.tenants = new Set(
      (Array.isArray(tenants) ? tenants : [])
        .map((s) =>
          String(s || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );
    this.boards = new Set(
      (Array.isArray(boards) ? boards : [])
        .map((s) =>
          String(s || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );
  }

  nowMs() {
    const v = this.now();
    return v instanceof Date ? v.getTime() : Number(v);
  }

  /**
   * True when `(slug, boardId, boardName)` falls inside the configured guard scope.
   * Empty `tenants` / `boards` lists guard all tenants / boards for issue-backed cards.
   * Fails closed (returns `true`) when `boards` is configured and board metadata is missing,
   * or when a name-based board filter is configured and `boardName` could not be resolved.
   */
  isScopeCovered({ slug = null, boardId = null, boardName = null } = {}) {
    if (this.tenants.size > 0 && slug) {
      if (!this.tenants.has(String(slug).trim().toLowerCase())) return false;
    }
    if (this.boards.size > 0) {
      const id = String(boardId || '')
        .trim()
        .toLowerCase();
      const name = String(boardName || '')
        .trim()
        .toLowerCase();
      if (!id && !name) return true;
      if (id && this.boards.has(id)) return true;
      if (name && this.boards.has(name)) return true;
      if (!name) {
        for (const entry of this.boards) {
          if (!/^\d+$/.test(entry)) return true;
        }
      }
      return false;
    }
    return true;
  }

  async readIssueEvidence(ref) {
    if (!this.github) {
      throw holdError(503, 'GitHub claim verification source unavailable; failing closed', {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    try {
      if (
        typeof this.github.getIssue === 'function' &&
        typeof this.github.listIssueComments === 'function'
      ) {
        const issueDoc = await this.github.getIssue(ref.repo, ref.number);
        const comments = [];
        for (let page = 1; page <= this.maxCommentPages; page++) {
          const batch = await this.github.listIssueComments(ref.repo, ref.number, {
            perPage: 100,
            page,
          });
          if (!Array.isArray(batch)) {
            throw holdError(503, 'GitHub issue comments response invalid; failing closed', {
              code: 'issue_ownership_hold',
              reason: 'evidence_unavailable',
              canonicalIssue: ref.key,
            });
          }
          comments.push(...batch);
          if (batch.length < 100) break;
        }
        return { issueDoc, comments };
      }
      if (typeof this.github.readIssueState === 'function') {
        const doc = await this.github.readIssueState(ref.repo, ref.number);
        return { issueDoc: doc, comments: doc?.comments };
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw holdError(503, `GitHub issue read failed: ${err?.message || 'unavailable'}`, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    throw holdError(503, 'GitHub issue reader incomplete; failing closed', {
      code: 'issue_ownership_hold',
      reason: 'evidence_unavailable',
      canonicalIssue: ref.key,
    });
  }

  async readPullsEvidence(ref) {
    if (!this.github) {
      throw holdError(503, 'GitHub pulls verification source unavailable; failing closed', {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    if (typeof this.github.listPullRequests !== 'function') {
      throw holdError(503, 'GitHub pulls reader unavailable; failing closed', {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    try {
      const pulls = [];
      for (let page = 1; page <= this.maxPullPages; page++) {
        const batch = await this.github.listPullRequests(ref.repo, {
          state: 'open',
          perPage: 100,
          page,
        });
        if (!Array.isArray(batch)) {
          throw holdError(503, 'GitHub pulls response invalid; failing closed', {
            code: 'issue_ownership_hold',
            reason: 'evidence_unavailable',
            canonicalIssue: ref.key,
          });
        }
        pulls.push(...batch);
        if (batch.length < 100) break;
      }
      // Enrich matching open PRs with their latest commit timestamp so recent commits on a
      // linked PR refresh the 4-hour maintainer claim window (docs/maintainers/multi-maintainer.md).
      if (typeof this.github.pullRequestCommits === 'function') {
        const targets = pulls.filter(
          (pr) =>
            isPlainObject(pr) &&
            String(pr.state || '').toLowerCase() === 'open' &&
            Number.isInteger(Number(pr.number)) &&
            pullTargetsIssue(pr, ref) &&
            !pr.lastCommitAt &&
            !pr.headCommittedAt &&
            !pr.committedAt,
        );
        if (targets.length) {
          await mapLimit(targets, CARDS_CONCURRENCY, async (pr) => {
            const commits = await this.github.pullRequestCommits(ref.repo, Number(pr.number));
            if (Array.isArray(commits) && commits.length) {
              let latestMs = NaN;
              for (const c of commits) {
                const ms = parseTimestampMs(
                  c?.committedAt ?? c?.commit?.committer?.date ?? c?.commit?.author?.date,
                );
                if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) {
                  latestMs = ms;
                }
              }
              if (Number.isFinite(latestMs)) {
                pr.lastCommitAt = new Date(latestMs).toISOString();
              }
            }
          });
        }
      }
      return pulls;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw holdError(503, `GitHub pull check failed: ${err?.message || 'unavailable'}`, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
  }

  async readCardsEvidence(slug, { persona = null } = {}) {
    if (!this.cards || typeof this.cards.call !== 'function') {
      throw holdError(503, 'Planka card reader unavailable; failing closed', {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
      });
    }
    const callPlanka = (tool, args, activePersona) =>
      activePersona
        ? this.cards.call(slug, tool, args, { persona: activePersona })
        : this.cards.call(slug, tool, args);
    let activePersona = persona ? String(persona).trim().toLowerCase() : null;
    try {
      let projDoc;
      try {
        projDoc = await callPlanka('planka_list_projects', {}, activePersona);
      } catch (err) {
        if (
          !activePersona &&
          slug &&
          slug !== 'hub' &&
          /tenant key .* not configured|not configured/i.test(String(err?.message || ''))
        ) {
          let recovered = null;
          for (const fallbackPersona of ['main', 'coding-agent']) {
            try {
              recovered = await callPlanka('planka_list_projects', {}, fallbackPersona);
              activePersona = fallbackPersona;
              break;
            } catch {
              /* try next fallback persona */
            }
          }
          if (!recovered) throw err;
          projDoc = recovered;
        } else {
          throw err;
        }
      }
      const rawBoards = projDoc?.included?.boards;
      if (!Array.isArray(rawBoards)) {
        throw holdError(503, 'Planka project board list unavailable; failing closed', {
          code: 'issue_ownership_hold',
          reason: 'evidence_unavailable',
        });
      }
      const activeBoards = rawBoards.filter(
        (b) => b && b.id != null && !ARCHIVED_BOARD_RE.test(String(b.name || '').trim()),
      );
      const perBoard = await mapLimit(activeBoards, CARDS_CONCURRENCY, async (board) => {
        const boardDoc = await callPlanka(
          'planka_list_cards',
          { boardId: String(board.id) },
          activePersona,
        );
        const cards = Array.isArray(boardDoc?.cards) ? boardDoc.cards : null;
        if (!cards) {
          throw holdError(503, `Planka card inventory unavailable for board ${board.id}`, {
            code: 'issue_ownership_hold',
            reason: 'evidence_unavailable',
          });
        }
        const listsById = new Map(
          (Array.isArray(boardDoc?.lists) ? boardDoc.lists : [])
            .filter((l) => l && l.id != null)
            .map((l) => [String(l.id), l]),
        );
        return cards.map((card) => {
          const list = card?.listId != null ? listsById.get(String(card.listId)) : null;
          return {
            ...card,
            boardId: String(board.id),
            boardName: card?.boardName || String(board.name || ''),
            listName: card?.listName || String(list?.name || ''),
            listType: card?.listType || String(list?.type || ''),
          };
        });
      });
      return perBoard.flat();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw holdError(503, `Planka card read failed: ${err?.message || 'unavailable'}`, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
      });
    }
  }

  async activeRunnerForIssue(db, _slug, issueKey) {
    const { rows } = await db.query(
      `SELECT id, slug, card_id AS "cardId", branch, card_hash AS "cardHash", dispatch_owner AS "dispatchOwner", issue_ownership_generation AS "issueOwnershipGeneration"
       FROM runners WHERE canonical_issue = $1 AND status IN ('queued', 'running', 'partial') LIMIT 1`,
      [issueKey],
    );
    return rows[0] || null;
  }

  async expireStaleReservations(db, _slug, issueKey) {
    const nowAt = new Date(this.nowMs());
    const res = await db.query(
      `UPDATE issue_ownership_reservations SET status = 'released', updated_at = $3
       WHERE canonical_issue = $1 AND status IN ('reserved', 'active') AND expires_at IS NOT NULL AND expires_at <= $2`,
      [issueKey, nowAt, nowAt],
    );
    return res.rowCount || 0;
  }

  async activeReservationForIssue(db, _slug, issueKey) {
    const nowAt = new Date(this.nowMs());
    const { rows } = await db.query(
      `SELECT slug, canonical_issue AS "canonicalIssue", generation, status, owner, card_id AS "cardId", handoff_id AS "handoffId", handoff_target AS "handoffTarget", runner_id AS "runnerId", idempotency_key AS "idempotencyKey", exec_claimed AS "execClaimed", expires_at AS "expiresAt"
       FROM issue_ownership_reservations WHERE canonical_issue = $1 AND status IN ('reserved', 'active') AND (expires_at IS NULL OR expires_at > $2) LIMIT 1`,
      [issueKey, nowAt],
    );
    return rows[0] || null;
  }

  async lastBoundReservationForKey(db, slug, issueKey, owner, idempotencyKey) {
    if (!idempotencyKey) return null;
    const { rows } = await db.query(
      `SELECT slug, canonical_issue AS "canonicalIssue", generation, status, owner, card_id AS "cardId", handoff_id AS "handoffId", handoff_target AS "handoffTarget", runner_id AS "runnerId", idempotency_key AS "idempotencyKey", exec_claimed AS "execClaimed", expires_at AS "expiresAt"
       FROM issue_ownership_reservations
       WHERE slug = $1 AND canonical_issue = $2 AND owner = $3 AND idempotency_key = $4 AND card_id IS NOT NULL
       ORDER BY generation DESC LIMIT 1`,
      [slug, issueKey, owner, idempotencyKey],
    );
    return rows[0] || null;
  }

  /**
   * Perform full write-time verification for `canonicalIssue`. Fails closed on unknown/incomplete
   * evidence or denied authority. Returns `{ ok: true, issue, owner, reservation }` or throws 403/409/503.
   */
  async verifyIssueOwnership({
    slug,
    canonicalIssue,
    expectedOwner,
    authority = 'verified',
    principal = null,
    persona = null,
    boardId = null,
    boardName = null,
    currentCardId = null,
    allowPullNumbers = [],
    acceptedAt = null,
    idempotencyKey = null,
    ignoreReservationGeneration = null,
    db = this.pool,
    preloadedCards = null,
  }) {
    if (!this.isScopeCovered({ slug, boardId, boardName })) {
      return {
        ok: true,
        bypassed: true,
        issue: canonicalIssueRef(canonicalIssue),
        reservation: null,
      };
    }
    const owner = verifyIssueWriteAuthority({ principal, authority, expectedOwner });
    const ref = canonicalIssueRef(canonicalIssue);
    if (!ref) throw new HttpError(400, 'canonicalIssue is required');

    const { issueDoc, comments } = await this.readIssueEvidence(ref);
    const pulls = await this.readPullsEvidence(ref);
    const claim = evaluateIssueClaim({
      issueDoc,
      comments,
      pulls,
      canonicalIssue: ref,
      acceptedAt,
      now: () => this.nowMs(),
      claimTtlMs: this.claimTtlMs,
    });
    if (!claim.ok) {
      throw holdError(claim.status, claim.reason, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    if (claim.issueState === 'closed' && !parseTimestampMs(acceptedAt)) {
      throw holdError(409, `${ref.key} is closed`, {
        code: 'issue_ownership_conflict',
        reason: 'issue_closed',
        canonicalIssue: ref.key,
      });
    }
    // Conflicting GitHub assignees block even if no claim comment exists.
    const conflictingAssignee = (claim.assignees || []).find((a) => !claimMatchesOwner(a, owner));
    if (conflictingAssignee) {
      throw holdError(409, `${ref.key} is assigned on GitHub to ${conflictingAssignee}`, {
        code: 'issue_ownership_conflict',
        reason: 'github_assignee',
        canonicalIssue: ref.key,
        existingOwner: conflictingAssignee,
      });
    }
    if (claim.active && !claimMatchesOwner(claim.owner, owner)) {
      throw holdError(409, `${ref.key} is actively claimed by ${claim.owner}`, {
        code: 'issue_ownership_conflict',
        reason: 'active_claim',
        canonicalIssue: ref.key,
        existingOwner: claim.owner,
      });
    }

    const drafts = evaluateOpenDrafts({ pulls, canonicalIssue: ref, allowPullNumbers, acceptedAt });
    if (!drafts.ok) {
      throw holdError(drafts.status, drafts.reason, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    if (drafts.blocking) {
      throw holdError(
        409,
        `${ref.key} already has open PR ${drafts.blocking.url} (owner ${drafts.blocking.owner || 'unknown'})`,
        {
          code: 'issue_ownership_conflict',
          reason: 'open_pull_request',
          canonicalIssue: ref.key,
          existingOwner: drafts.blocking.owner,
          existingPrUrl: drafts.blocking.url,
          existingPrNumber: drafts.blocking.number,
        },
      );
    }

    const readPersona = persona || principal?.persona || null;
    const cardsList = Array.isArray(preloadedCards)
      ? preloadedCards
      : await this.readCardsEvidence(slug, { persona: readPersona });
    const activeCards = evaluateActiveCards({
      cards: cardsList,
      canonicalIssue: ref,
      currentCardId,
      acceptedAt,
    });
    if (!activeCards.ok) {
      throw holdError(activeCards.status, activeCards.reason, {
        code: 'issue_ownership_hold',
        reason: 'evidence_unavailable',
        canonicalIssue: ref.key,
      });
    }
    if (activeCards.blocking) {
      throw holdError(
        409,
        `${ref.key} already has active card ${activeCards.blocking.cardId} (owner ${activeCards.blocking.owner || 'unknown'})`,
        {
          code: 'issue_ownership_conflict',
          reason: 'active_card',
          canonicalIssue: ref.key,
          existingOwner: activeCards.blocking.owner,
          existingCardId: activeCards.blocking.cardId,
        },
      );
    }

    const activeRunner = await this.activeRunnerForIssue(db, slug, ref.key);
    if (
      activeRunner &&
      (activeRunner.slug !== slug ||
        !currentCardId ||
        String(activeRunner.cardId || '') !== String(currentCardId))
    ) {
      throw holdError(
        409,
        `${ref.key} already has active runner ${activeRunner.id} on card ${activeRunner.cardId || 'unknown'} (owner ${activeRunner.dispatchOwner || activeRunner.slug || 'unknown'})`,
        {
          code: 'issue_ownership_conflict',
          reason: 'active_runner',
          canonicalIssue: ref.key,
          existingOwner: activeRunner.dispatchOwner || activeRunner.slug || null,
          existingCardId: activeRunner.cardId || null,
          existingRunnerId: activeRunner.id,
        },
      );
    }

    const activeRes = await this.activeReservationForIssue(db, slug, ref.key);
    const ignored =
      ignoreReservationGeneration != null &&
      activeRes &&
      activeRes.slug === slug &&
      Number(activeRes.generation) === Number(ignoreReservationGeneration);
    if (activeRes && !ignored) {
      const sameKey =
        idempotencyKey &&
        activeRes.slug === slug &&
        activeRes.idempotencyKey === idempotencyKey &&
        activeRes.owner === owner;
      const sameCard =
        currentCardId &&
        activeRes.slug === slug &&
        activeRes.cardId &&
        String(activeRes.cardId) === String(currentCardId) &&
        (activeRes.owner === owner ||
          (activeRes.handoffTarget && activeRes.handoffTarget === owner));
      if (!sameKey && !sameCard) {
        throw holdError(
          409,
          `${ref.key} is already reserved/owned by ${activeRes.owner}${activeRes.cardId ? ` on card ${activeRes.cardId}` : ''}`,
          {
            code: 'issue_ownership_conflict',
            reason: 'active_reservation',
            canonicalIssue: ref.key,
            existingOwner: activeRes.owner,
            existingCardId: activeRes.cardId || null,
            reservationGeneration: activeRes.generation,
          },
        );
      }
    }

    return { ok: true, issue: ref, owner, reservation: activeRes || null };
  }

  async _tryClaimExecution(slug, issueKey, generation) {
    const nowAt = new Date(this.nowMs());
    const res = await this.pool.query(
      `UPDATE issue_ownership_reservations SET exec_claimed = true, updated_at = $4
       WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 AND status IN ('reserved', 'active') AND exec_claimed = false`,
      [slug, issueKey, Number(generation), nowAt],
    );
    return (res.rowCount || 0) > 0;
  }

  /**
   * Atomically reserve `canonicalIssue` or reconcile caller's matching `idempotencyKey`.
   * When `execute` is true (actual Planka card write), enforces single-writer `exec_claimed`
   * so two concurrent calls with identical payloads can never create duplicate cards, while
   * allowing a preflight reservation (`HubPlanka` -> `mcp-planka`) carrying `reservationId`
   * to execute exactly once and allowing timeout+replay to reconcile to the created card.
   */
  async reserve({
    slug,
    canonicalIssue,
    expectedOwner,
    authority = 'verified',
    principal = null,
    persona = null,
    idempotencyKey = null,
    reservationId = null,
    acceptedAt = null,
    currentCardId = null,
    listId = null,
    cardName = null,
    cardDescription = null,
    boardId = null,
    boardName = null,
    execute = false,
  }) {
    const ref = canonicalIssueRef(canonicalIssue);
    if (!ref) throw new HttpError(400, 'canonicalIssue is required');
    if (!this.isScopeCovered({ slug, boardId, boardName })) {
      return {
        slug,
        canonicalIssue: ref.key,
        bypassed: true,
        reconciled: false,
      };
    }

    const owner = verifyIssueWriteAuthority({ principal, authority, expectedOwner });
    const effectiveKey =
      idempotencyKey ||
      (listId && cardName
        ? deriveCardIdempotencyKey({
            slug,
            owner,
            listId,
            canonicalIssue: ref.key,
            name: cardName,
            description: cardDescription,
          })
        : null);
    const readPersona = persona || principal?.persona || null;

    await this.expireStaleReservations(this.pool, slug, ref.key);

    const existing = await this.activeReservationForIssue(this.pool, slug, ref.key);
    if (existing) {
      if (existing.slug === slug && existing.owner === owner) {
        const parsedResId = parseReservationId(reservationId);
        const matchesResId =
          parsedResId &&
          parsedResId.slug === slug &&
          parsedResId.canonicalIssue === ref.key &&
          parsedResId.generation === Number(existing.generation);

        // Preflight -> execution handoff (e.g. HubPlanka reserved, mcp-planka executes once).
        if (matchesResId && execute && !existing.cardId) {
          const claimed = await this._tryClaimExecution(slug, ref.key, existing.generation);
          if (claimed) {
            await this.verifyIssueOwnership({
              slug,
              canonicalIssue: ref,
              expectedOwner: owner,
              authority,
              principal,
              persona: readPersona,
              boardId,
              boardName,
              idempotencyKey: effectiveKey,
              acceptedAt,
              currentCardId,
              ignoreReservationGeneration: existing.generation,
            });
            return {
              ...existing,
              execClaimed: true,
              reservationId: formatReservationId(slug, ref.key, existing.generation),
              reconciled: false,
            };
          }
        }

        const matchesKey = Boolean(effectiveKey && existing.idempotencyKey === effectiveKey);
        if (matchesKey) {
          if (existing.cardId) {
            await this.verifyIssueOwnership({
              slug,
              canonicalIssue: ref,
              expectedOwner: owner,
              authority,
              principal,
              persona: readPersona,
              boardId,
              boardName,
              idempotencyKey: effectiveKey,
              acceptedAt,
              currentCardId: existing.cardId,
              ignoreReservationGeneration: existing.generation,
            });
            return {
              ...existing,
              reservationId: formatReservationId(slug, ref.key, existing.generation),
              reconciled: true,
              existingCardId: existing.cardId,
            };
          }
          if (execute) {
            // Timeout after createCard before bindCard? Reconcile from fresh Planka evidence.
            const cardsList = await this.readCardsEvidence(slug, { persona: readPersona });
            const matchedCard = cardsList.find((card) => {
              if (!isPlainObject(card) || cardIsArchivedOrDone(card)) return false;
              const ci = issueFromTrustedCardMetadata(card);
              if (!ci || ci.key !== ref.key) return false;
              if (listId && String(card.listId || '') !== String(listId)) return false;
              if (cardName && String(card.name || '').trim() !== String(cardName).trim()) {
                return false;
              }
              const co = cardOwner(card);
              if (co && !claimMatchesOwner(co, owner)) return false;
              return true;
            });
            if (matchedCard?.id) {
              const boundId = String(matchedCard.id);
              await this.bindCard(slug, ref, existing.generation, boundId);
              await this.verifyIssueOwnership({
                slug,
                canonicalIssue: ref,
                expectedOwner: owner,
                authority,
                principal,
                persona: readPersona,
                boardId,
                boardName,
                idempotencyKey: effectiveKey,
                acceptedAt,
                currentCardId: boundId,
                ignoreReservationGeneration: existing.generation,
                preloadedCards: cardsList,
              });
              return {
                ...existing,
                cardId: boundId,
                reservationId: formatReservationId(slug, ref.key, existing.generation),
                reconciled: true,
                existingCardId: boundId,
              };
            }
            if (!existing.execClaimed) {
              const claimed = await this._tryClaimExecution(slug, ref.key, existing.generation);
              if (claimed) {
                await this.verifyIssueOwnership({
                  slug,
                  canonicalIssue: ref,
                  expectedOwner: owner,
                  authority,
                  principal,
                  persona: readPersona,
                  boardId,
                  boardName,
                  idempotencyKey: effectiveKey,
                  acceptedAt,
                  currentCardId,
                  ignoreReservationGeneration: existing.generation,
                  preloadedCards: cardsList,
                });
                return {
                  ...existing,
                  execClaimed: true,
                  reservationId: formatReservationId(slug, ref.key, existing.generation),
                  reconciled: false,
                };
              }
            }
            throw holdError(
              409,
              `${ref.key} card creation is already in progress by ${existing.owner}`,
              {
                code: 'issue_ownership_in_progress',
                reason: 'active_reservation',
                canonicalIssue: ref.key,
                existingOwner: existing.owner,
                reservationGeneration: existing.generation,
              },
            );
          }
          // Non-execute preflight/coordination replay (e.g. coordinateIssuePickup).
          await this.verifyIssueOwnership({
            slug,
            canonicalIssue: ref,
            expectedOwner: owner,
            authority,
            principal,
            persona: readPersona,
            boardId,
            boardName,
            idempotencyKey: effectiveKey,
            acceptedAt,
            currentCardId: existing.cardId || currentCardId,
            ignoreReservationGeneration: existing.generation,
          });
          return {
            ...existing,
            reservationId: formatReservationId(slug, ref.key, existing.generation),
            reconciled: true,
            existingCardId: existing.cardId || null,
          };
        }
      }
      throw holdError(
        409,
        `${ref.key} is already reserved by ${existing.owner}${existing.cardId ? ` on card ${existing.cardId}` : ''}`,
        {
          code: 'issue_ownership_conflict',
          reason: 'active_reservation',
          canonicalIssue: ref.key,
          existingOwner: existing.owner,
          existingCardId: existing.cardId || null,
          reservationGeneration: existing.generation,
        },
      );
    }

    // Late replay after reservation TTL expired: if this same (slug, owner, idempotencyKey)
    // previously bound a card that is still active on Planka, reconcile without duplicating!
    if (effectiveKey) {
      const prevBound = await this.lastBoundReservationForKey(
        this.pool,
        slug,
        ref.key,
        owner,
        effectiveKey,
      );
      if (prevBound?.cardId) {
        const cardsList = await this.readCardsEvidence(slug, { persona: readPersona });
        const stillActive = cardsList.find(
          (c) => String(c?.id || '') === String(prevBound.cardId) && !cardIsArchivedOrDone(c),
        );
        if (stillActive) {
          await this.verifyIssueOwnership({
            slug,
            canonicalIssue: ref,
            expectedOwner: owner,
            authority,
            principal,
            persona: readPersona,
            boardId,
            boardName,
            idempotencyKey: effectiveKey,
            acceptedAt,
            currentCardId: prevBound.cardId,
            preloadedCards: cardsList,
          });
          return {
            ...prevBound,
            reservationId: formatReservationId(slug, ref.key, prevBound.generation),
            reconciled: true,
            existingCardId: prevBound.cardId,
          };
        }
      }
    }

    await this.verifyIssueOwnership({
      slug,
      canonicalIssue: ref,
      expectedOwner: owner,
      authority,
      principal,
      persona: readPersona,
      boardId,
      boardName,
      idempotencyKey: effectiveKey,
      acceptedAt,
      currentCardId,
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const { rows: prevRows } = await this.pool.query(
        `SELECT generation FROM issue_ownership_reservations WHERE slug = $1 AND canonical_issue = $2 ORDER BY generation DESC LIMIT 1`,
        [slug, ref.key],
      );
      const generation = (Number(prevRows[0]?.generation) || 0) + 1;
      const expiresAt = new Date(this.nowMs() + this.reservationTtlSeconds * 1000);
      try {
        await this.pool.query(
          `INSERT INTO issue_ownership_reservations (slug, canonical_issue, generation, status, owner, card_id, handoff_id, handoff_target, runner_id, idempotency_key, exec_claimed, expires_at)
           VALUES ($1,$2,$3,'reserved',$4,$5,NULL,NULL,NULL,$6,$7,$8)`,
          [
            slug,
            ref.key,
            generation,
            owner,
            currentCardId ? String(currentCardId) : null,
            effectiveKey || null,
            Boolean(execute),
            expiresAt,
          ],
        );
        return {
          slug,
          canonicalIssue: ref.key,
          generation,
          reservationId: formatReservationId(slug, ref.key, generation),
          status: 'reserved',
          owner,
          cardId: currentCardId ? String(currentCardId) : null,
          handoffId: null,
          handoffTarget: null,
          runnerId: null,
          idempotencyKey: effectiveKey || null,
          execClaimed: Boolean(execute),
          expiresAt,
          reconciled: false,
        };
      } catch (err) {
        if (
          err?.code === '23505' ||
          err?.constraint === 'issue_ownership_active_idx' ||
          err?.constraint === 'issue_ownership_global_active_idx'
        ) {
          if (attempt === 0) {
            const expired = await this.expireStaleReservations(this.pool, slug, ref.key);
            if (expired > 0) continue;
          }
          const winner = await this.activeReservationForIssue(this.pool, slug, ref.key);
          if (
            winner &&
            winner.slug === slug &&
            effectiveKey &&
            winner.idempotencyKey === effectiveKey &&
            winner.owner === owner
          ) {
            if (winner.cardId) {
              return {
                ...winner,
                reservationId: formatReservationId(slug, ref.key, winner.generation),
                reconciled: true,
                existingCardId: winner.cardId,
              };
            }
            if (execute) {
              throw holdError(
                409,
                `${ref.key} card creation is already in progress by ${winner.owner}`,
                {
                  code: 'issue_ownership_in_progress',
                  reason: 'active_reservation',
                  canonicalIssue: ref.key,
                  existingOwner: winner.owner,
                  reservationGeneration: winner.generation,
                },
              );
            }
            return {
              ...winner,
              reservationId: formatReservationId(slug, ref.key, winner.generation),
              reconciled: true,
              existingCardId: null,
            };
          }
          throw holdError(
            409,
            `${ref.key} is already reserved by ${winner?.owner || 'another worker'}${winner?.cardId ? ` on card ${winner.cardId}` : ''}`,
            {
              code: 'issue_ownership_conflict',
              reason: 'active_reservation',
              canonicalIssue: ref.key,
              existingOwner: winner?.owner || null,
              existingCardId: winner?.cardId || null,
              reservationGeneration: winner?.generation || null,
            },
          );
        }
        throw err;
      }
    }
    throw holdError(409, `${ref.key} reservation conflict`, {
      code: 'issue_ownership_conflict',
      reason: 'active_reservation',
      canonicalIssue: ref.key,
    });
  }

  /**
   * Authorize and record an Engineering handoff on an existing issue-backed card.
   * Re-verifies live issue ownership under the caller's identity before recording `handoff_target`
   * so the target persona on the same spoke can dispatch that exact card without another actor
   * hijacking it.
   */
  async authorizeHandoff({
    slug,
    canonicalIssue,
    cardId,
    principal = null,
    expectedOwner = '',
    authority = 'verified',
    targetOwner = null,
    handoffId = null,
    persona = null,
    boardId = null,
    boardName = null,
    acceptedAt = null,
  }) {
    const ref = canonicalIssueRef(canonicalIssue);
    if (!ref) throw new HttpError(400, 'canonicalIssue is required');
    if (!cardId) throw new HttpError(400, 'cardId is required for handoff');
    if (!this.isScopeCovered({ slug, boardId, boardName })) {
      return { ok: true, bypassed: true, canonicalIssue: ref.key };
    }
    const owner = verifyIssueWriteAuthority({ principal, authority, expectedOwner });
    await this.expireStaleReservations(this.pool, slug, ref.key);

    const verified = await this.verifyIssueOwnership({
      slug,
      canonicalIssue: ref,
      expectedOwner: owner,
      authority,
      principal,
      persona: persona || principal?.persona || null,
      boardId,
      boardName,
      currentCardId: String(cardId),
      acceptedAt,
    });

    const normalizedTarget = targetOwner ? String(targetOwner).trim().toLowerCase() : null;
    const effectiveHandoffId = handoffId ? String(handoffId) : `handoff:${String(cardId)}`;
    let activeRes = verified.reservation;
    if (!activeRes) {
      activeRes = await this.reserve({
        slug,
        canonicalIssue: ref,
        expectedOwner: owner,
        authority,
        principal,
        persona: persona || principal?.persona || null,
        boardId,
        boardName,
        acceptedAt,
        currentCardId: String(cardId),
        execute: false,
      });
    }
    if (activeRes.slug !== slug || activeRes.owner !== owner) {
      throw holdError(409, `${ref.key} is owned by ${activeRes.owner}, cannot hand off`, {
        code: 'issue_ownership_conflict',
        reason: 'active_reservation',
        canonicalIssue: ref.key,
        existingOwner: activeRes.owner,
        existingCardId: activeRes.cardId || null,
      });
    }
    if (!activeRes.cardId) {
      await this.bindCard(slug, ref, activeRes.generation, String(cardId));
    }
    await this.bindHandoff(slug, ref, activeRes.generation, effectiveHandoffId, normalizedTarget);
    return {
      ok: true,
      slug,
      canonicalIssue: ref.key,
      generation: activeRes.generation,
      owner,
      cardId: String(cardId),
      handoffId: effectiveHandoffId,
      handoffTarget: normalizedTarget,
    };
  }

  async bindCard(slug, canonicalIssue, generation, cardId, { expectedOwner = null } = {}) {
    const ref = canonicalIssueRef(canonicalIssue);
    if (expectedOwner) {
      const { rows } = await this.pool.query(
        `SELECT owner, status FROM issue_ownership_reservations WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 LIMIT 1`,
        [slug, ref.key, Number(generation)],
      );
      const row = rows[0];
      if (!row || !RESERVATION_ACTIVE_STATES.includes(row.status)) {
        throw holdError(409, `${ref.key} reservation generation ${generation} is not active`, {
          code: 'issue_ownership_conflict',
          reason: 'active_reservation',
          canonicalIssue: ref.key,
        });
      }
      if (row.owner !== String(expectedOwner).trim().toLowerCase()) {
        throw holdError(
          403,
          `${ref.key} reservation generation ${generation} is owned by ${row.owner}`,
          {
            code: 'issue_ownership_denied',
            reason: 'authority_denied',
            canonicalIssue: ref.key,
            existingOwner: row.owner,
          },
        );
      }
    }
    const nowAt = new Date(this.nowMs());
    const activeTtlMs = Math.max(this.reservationTtlSeconds * 1000, this.claimTtlMs);
    const expiresAt = new Date(this.nowMs() + activeTtlMs);
    await this.pool.query(
      `UPDATE issue_ownership_reservations SET card_id = $4, status = 'active', updated_at = $5, expires_at = $6
       WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 AND status IN ('reserved', 'active')`,
      [slug, ref.key, Number(generation), String(cardId), nowAt, expiresAt],
    );
  }

  async bindHandoff(slug, canonicalIssue, generation, handoffId, handoffTarget = null) {
    const ref = canonicalIssueRef(canonicalIssue);
    const nowAt = new Date(this.nowMs());
    const activeTtlMs = Math.max(this.reservationTtlSeconds * 1000, this.claimTtlMs);
    const expiresAt = new Date(this.nowMs() + activeTtlMs);
    await this.pool.query(
      `UPDATE issue_ownership_reservations SET handoff_id = $4, handoff_target = $5, status = 'active', updated_at = $6, expires_at = $7
       WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 AND status IN ('reserved', 'active')`,
      [
        slug,
        ref.key,
        Number(generation),
        String(handoffId),
        handoffTarget ? String(handoffTarget).trim().toLowerCase() : null,
        nowAt,
        expiresAt,
      ],
    );
  }

  async bindRunner(db, slug, canonicalIssue, generation, runnerId, { leaseMs = 0 } = {}) {
    const ref = canonicalIssueRef(canonicalIssue);
    const { rows } = await db.query(
      `SELECT generation, owner, status, expires_at AS "expiresAt" FROM issue_ownership_reservations WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 LIMIT 1`,
      [slug, ref.key, Number(generation)],
    );
    const row = rows[0];
    if (!row || !RESERVATION_ACTIVE_STATES.includes(row.status)) {
      throw holdError(409, `${ref.key} reservation generation ${generation} is not active`, {
        code: 'issue_ownership_conflict',
        reason: 'active_reservation',
        canonicalIssue: ref.key,
      });
    }
    const expMs = parseTimestampMs(row.expiresAt);
    if (Number.isFinite(expMs) && expMs <= this.nowMs()) {
      throw holdError(409, `${ref.key} reservation generation ${generation} has expired`, {
        code: 'issue_ownership_conflict',
        reason: 'active_reservation',
        canonicalIssue: ref.key,
      });
    }
    const nowAt = new Date(this.nowMs());
    const activeTtlMs = Math.max(
      this.reservationTtlSeconds * 1000,
      this.claimTtlMs,
      Number(leaseMs) || 0,
    );
    const expiresAt = new Date(this.nowMs() + activeTtlMs);
    await db.query(
      `UPDATE issue_ownership_reservations SET runner_id = $4, status = 'active', updated_at = $5, expires_at = $6 WHERE slug = $1 AND canonical_issue = $2 AND generation = $3`,
      [slug, ref.key, Number(generation), String(runnerId), nowAt, expiresAt],
    );
  }

  async release(slug, canonicalIssue, generation, { expectedOwner = null } = {}) {
    const ref = canonicalIssueRef(canonicalIssue);
    if (expectedOwner) {
      const { rows } = await this.pool.query(
        `SELECT owner, status FROM issue_ownership_reservations WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 LIMIT 1`,
        [slug, ref.key, Number(generation)],
      );
      const row = rows[0];
      if (row && RESERVATION_ACTIVE_STATES.includes(row.status)) {
        if (row.owner !== String(expectedOwner).trim().toLowerCase()) {
          throw holdError(
            403,
            `${ref.key} reservation generation ${generation} is owned by ${row.owner}`,
            {
              code: 'issue_ownership_denied',
              reason: 'authority_denied',
              canonicalIssue: ref.key,
              existingOwner: row.owner,
            },
          );
        }
      }
    }
    const nowAt = new Date(this.nowMs());
    await this.pool.query(
      `UPDATE issue_ownership_reservations SET status = 'released', updated_at = $4
       WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 AND status IN ('reserved', 'active')`,
      [slug, ref.key, Number(generation), nowAt],
    );
  }

  /**
   * Release any active reservation held by a runner once that runner finishes (succeeded,
   * failed, cancelled, or timed-out). Safe to call unconditionally on terminal transitions.
   */
  async releaseForRunner(
    slug,
    runnerId,
    { canonicalIssue = null, generation = null, cardId = null } = {},
  ) {
    if (!slug || !runnerId) return 0;
    const nowAt = new Date(this.nowMs());
    let released = 0;
    const byRunner = await this.pool.query(
      `UPDATE issue_ownership_reservations SET status = 'released', updated_at = $3
       WHERE slug = $1 AND runner_id = $2 AND status IN ('reserved', 'active')`,
      [slug, String(runnerId), nowAt],
    );
    released += byRunner.rowCount || 0;
    if (canonicalIssue) {
      const ref = canonicalIssueRef(canonicalIssue);
      if (generation != null) {
        const byGen = await this.pool.query(
          `UPDATE issue_ownership_reservations SET status = 'released', updated_at = $4
           WHERE slug = $1 AND canonical_issue = $2 AND generation = $3 AND status IN ('reserved', 'active')`,
          [slug, ref.key, Number(generation), nowAt],
        );
        released += byGen.rowCount || 0;
      } else if (cardId) {
        const byCard = await this.pool.query(
          `UPDATE issue_ownership_reservations SET status = 'released', updated_at = $4
           WHERE slug = $1 AND canonical_issue = $2 AND card_id = $3 AND status IN ('reserved', 'active')`,
          [slug, ref.key, String(cardId), nowAt],
        );
        released += byCard.rowCount || 0;
      }
    }
    return released;
  }
}

/**
 * End-to-end write-time pickup coordinator for Planka card creation -> handoff -> runner admission.
 * Runs late-claim / active-ownership rechecks before every external write and reconciles lost
 * acknowledgements deterministically using `(owner, idempotencyKey, generation)`.
 */
export async function coordinateIssuePickup({
  coordinator,
  slug,
  canonicalIssue,
  expectedOwner,
  authority = 'verified',
  principal = null,
  acceptedAt = null,
  idempotencyKey = null,
  listId,
  cardName,
  cardDescription,
  beforeCardCreate = null,
  beforeHandoff = null,
  beforeAdmit = null,
  handoff,
  admitRunner,
}) {
  const reservation = await coordinator.reserve({
    slug,
    canonicalIssue,
    expectedOwner,
    authority,
    principal,
    idempotencyKey,
    acceptedAt,
  });
  const ref = canonicalIssueRef(canonicalIssue);
  let cardId = reservation.cardId;
  let handoffOut = reservation.handoffId ? { id: reservation.handoffId, reconciled: true } : null;

  try {
    if (!cardId) {
      if (typeof beforeCardCreate === 'function') await beforeCardCreate(reservation);
      await coordinator.verifyIssueOwnership({
        slug,
        canonicalIssue: ref,
        expectedOwner,
        authority,
        principal,
        acceptedAt,
        idempotencyKey,
        ignoreReservationGeneration: reservation.generation,
      });
      const created = await coordinator.cards.call(slug, 'planka_create_card', {
        listId,
        name: cardName,
        description: cardDescription,
      });
      cardId = cardIdFromPlankaCreate(created) || '';
      if (!cardId) throw new HttpError(502, 'planka_create_card returned no card id');
      await coordinator.bindCard(slug, ref, reservation.generation, cardId);
    }

    if (!handoffOut) {
      if (typeof beforeHandoff === 'function') await beforeHandoff({ ...reservation, cardId });
      await coordinator.verifyIssueOwnership({
        slug,
        canonicalIssue: ref,
        expectedOwner,
        authority,
        principal,
        acceptedAt,
        currentCardId: cardId,
        idempotencyKey,
        ignoreReservationGeneration: reservation.generation,
      });
      handoffOut = await handoff({
        cardId,
        canonicalIssue: ref.key,
        idempotencyKey,
        generation: reservation.generation,
      });
      if (handoffOut?.id) {
        await coordinator.bindHandoff(slug, ref, reservation.generation, handoffOut.id);
      }
    }

    if (typeof beforeAdmit === 'function') await beforeAdmit({ ...reservation, cardId });
    await coordinator.verifyIssueOwnership({
      slug,
      canonicalIssue: ref,
      expectedOwner,
      authority,
      principal,
      acceptedAt,
      currentCardId: cardId,
      idempotencyKey,
      ignoreReservationGeneration: reservation.generation,
    });

    const runner = await admitRunner({
      cardId,
      canonicalIssue: ref.key,
      generation: reservation.generation,
      idempotencyKey,
    });
    return {
      cardId,
      handoff: handoffOut,
      runner,
      generation: reservation.generation,
      reconciled: Boolean(reservation.reconciled),
    };
  } catch (err) {
    if (!reservation.reconciled) {
      await coordinator.release(slug, ref, reservation.generation).catch(() => {});
    }
    throw err;
  }
}
