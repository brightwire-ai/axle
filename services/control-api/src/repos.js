// `repos`: repository access for hub personas (Stage-1 planning work, ADR-006), behind the fleet
// GitHub App. Personas hold no GitHub credential. Reads are the tree, one text file, code and issue
// search, pull requests (paged), one pull request, its files, diff, comments and reviews, issues,
// commits and branches. Writes (scope repos:write, hub agents only) comment, open, close, reopen,
// draft, request reviews, submit a review as the fleet App, label, update a branch, create a branch
// ref, and merge. Pushing file contents stays on POST /api/runners. Spoke and tenant tokens never
// write. Every write is audited as `repo.write` with the hub-agent audit line.
//
//   GET  /api/repos                                  allowlisted repositories the App can reach
//   GET  /api/repos/{repo}/tree|file|search|pulls    reads; pulls accepts page, per_page, head, base, sort
//   GET  /api/repos/pulls-overview                   open pull requests across the allowlist, classified for the sweep
//   GET  /api/repos/{repo}/pulls/{n}                 one pull request, including checks and reviews
//   POST /api/repos/{repo}/pulls/{n}/merge           explicit merge; does not widen auto-merge
//
// Allowlist: REPOS_ALLOWLIST, comma-separated repository names inside REPOS_ORG (`axle`,
// `ghost-theme-*`) or full `owner/name[-glob]` entries; `{repo}` in a route is a name in the org or an
// URL-encoded `owner/name`. Anything else is 403 before GitHub is asked. Reads audit `repo.read`.
// Issue creation (repos_issue_create, hub_issue_file) is narrower: REPOS_ISSUE_ALLOWLIST, same entry
// syntax, defaults to brightwire-ai/axle. Hub agents and hub admin assistants file on every edge
// (from:<REPOS_ISSUE_FROM>, default from:hub) with a per-caller daily cap. A customer edge
// (REPOS_ISSUE_FROM other than hub) also links a hub support request, and does not call GitHub
// for a repository outside REPOS_ORG: those reads and filings, and docs_read / docs_list of the
// platform repo, are signed with this edge's fleet App key and sent to the platform hub
// (platform-repos.js), which uses its own fleet App.
// Plain spoke agents file through
// hub_issue_file, on unless SPOKE_ISSUE_ENABLED is off or the slug is in SPOKE_ISSUE_OPT_OUT, pinned
// to SPOKE_ISSUE_REPO. Tree, file, code search, and issue reads also admit the issue allowlist when
// it is not on REPOS_ALLOWLIST, so every deployment can read the platform repo. That path lists open
// issues only, drops pull requests from the issue list, and returns a closed issue only to the
// caller that filed it. Spoke hub-repo reads of comments and pull-request metadata use
// SPOKE_REPO_READ_ALLOWLIST (the platform repo and your-org/fleet-repo by default).
// A named repository that is not on that list is refused and is never answered with the platform
// object of the same number. General-allowlist pulls, commits, branches, comment writes, and
// merges stay on REPOS_ALLOWLIST.
// A status comment on an issue this caller filed, or one labeled affects:<this caller>,
// is separate (repos_issue_comment). Opt-out by default on the platform hub: hub and
// every verified caller in PLATFORM_REPOS_CALLERS may comment unless
// REPOS_ISSUE_COMMENT_ENABLED is off or the caller is in REPOS_ISSUE_COMMENT_OPT_OUT;
// a non-empty REPOS_ISSUE_COMMENT_CALLERS narrows comments to that allowlist. A customer
// edge forwards that one comment. Close, reopen, relabel, assign, and edit are refused
// for every edge caller.

import { createHash } from 'node:crypto';
import { buildCheckFailureDiagnostic } from './check-annotation-diagnostic.js';
import {
  AUDITOR_KIND,
  CODING_AGENT_KIND,
  SAFE_AGENT_TOOL_RE,
  validateAgentBranch,
} from './coding-agent-contract.js';
import { DEFAULT_GITHUB_APP_SLUG, githubAppSlugHint, githubErrorDetail } from './config.js';
import { validateRef } from './digest.js';
import { validateDirPath } from './docs.js';
import { globToRegExp } from './globs.js';
import { HttpError } from './http.js';
import {
  HUB_WORKFLOWS_MAX_RUNS,
  parseWorkflowAllowlist,
  WORKFLOW_FILE_RE,
  WORKFLOW_INPUT_KEY_RE,
  WORKFLOW_INPUT_VAL_RE,
} from './hub-workflows-contract.js';
import { independentMergeGap, runnerCommitPresent } from './independent-review.js';
import { log } from './log.js';
import { classifyQueueError, landPullRequest, queueLookupFailedMessage } from './merge-queue.js';
import { colourWithLift, loadMergeClasses } from './mergeclasses.js';
import { PlatformHubClient } from './platform-repos.js';
import {
  approvalsOf,
  daysSince,
  mapLimit,
  mergePathOf,
  OVERVIEW_MAX_DETAIL,
  OVERVIEW_MAX_PULLS,
  OVERVIEW_PAGES_PER_REPO,
  overviewCounts,
  pullBucket,
  suggestFor,
  supersededCandidates,
  validateStaleDays,
} from './pullsweep.js';
import { looksLikeText, redactSecrets } from './redact.js';
import {
  assertCanMerge,
  isBehindBase,
  isDispatcherLockExempt,
  isNotUpToDateRefusal,
  matchesDispatcherIdentity,
  mayUpdateBehind,
  parseHubAgentAudit,
} from './repomerge.js';
import { runnerAuthorOf, validateTaskPath } from './runners.js';
import {
  chainLock,
  SPOKE_ISSUE_DEFAULT_DAILY_CAP,
  SPOKE_WRITE_OPS,
  spokeCommentFooter,
  stripSpokeCommentFooter,
  utcDayStartMs,
} from './spoke-issue-contract.js';
import {
  computeHubVerifyLabelDiff,
  formatHubVerifyComment,
  parseHubVerifyComment,
  TESTBED_VERIFY_LABEL,
} from './testbed-verification.js';

export const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;

/** Git check-ref-format rules for a one-level or hierarchical branch name. */
export function isValidGitBranchName(ref) {
  const s = String(ref || '');
  if (!s || s.length > 100 || s === '@') return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(s)) return false;
  if (s.includes('..') || s.includes('//') || s.includes('@{') || s.includes('\\')) return false;
  if (s.startsWith('/') || s.endsWith('/') || s.endsWith('.')) return false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (/[ ~^:?*[]/.test(s)) return false;
  return s.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}
export const OWNER_RE = /^[A-Za-z0-9_.-]{1,39}$/;
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
export const MAX_QUERY_CHARS = 200;
export const MAX_PR_BODY_CHARS = 8 * 1024;
export const MAX_ISSUE_BODY_CHARS = 16 * 1024;
/** Public-safe status comment, including the attribution footer. */
export const MAX_ISSUE_COMMENT_CHARS = 2000;
/** Issues per hub caller per UTC day when REPOS_ISSUE_DAILY_CAP is unset. */
export const ISSUE_DEFAULT_DAILY_CAP = 50;
/** Comments per caller per UTC day when REPOS_ISSUE_COMMENT_DAILY_CAP is unset. */
export const ISSUE_COMMENT_DEFAULT_DAILY_CAP = 15;
/** Labels a caller may ask for. `from:*` and `affects:*` are applied server-side and never accepted in `labels`. */
export const DEFAULT_ISSUE_LABELS = Object.freeze(['bug', 'docs', 'enhancement', 'question']);
export const SPOKE_LABEL_RE = /^from:[a-z][a-z0-9-]{1,30}$/;
export const AFFECTS_LABEL_RE = /^affects:[a-z][a-z0-9-]{1,30}$/;
/** Neutral public label applied instead of deployment-identifying `from:`/`affects:` labels. */
export const NEUTRAL_CALLER_LABEL = 'src:hub';
const NEUTRAL_LIST_MAX_PAGES = 5;
const NEUTRAL_FETCH_PER_PAGE = 100;
const GITHUB_ISSUES_MAX_PAGE = 100;
const NEUTRAL_CURSOR_MAX_CHARS = 512;
const NEUTRAL_CURSOR_RE = /^[A-Za-z0-9_-]{1,512}$/;
const NEUTRAL_CURSOR_KEYS = Object.freeze([
  'v',
  'f',
  'lp',
  'lo',
  'ld',
  'lc',
  'np',
  'no',
  'nd',
  'nc',
]);
const CALLER_ID_RE = /^[a-z][a-z0-9-]{1,30}$/;

function neutralListFilterHash({ repo, state, restricted, from, affects, label }) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        repo: String(repo || '').toLowerCase(),
        state: String(state || ''),
        restricted: Boolean(restricted),
        from: String(from || ''),
        affects: String(affects || ''),
        label: String(label || '').toLowerCase(),
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

function encodeNeutralListCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function isValidCursorStream(page, offset, done, capped) {
  if ((done !== 0 && done !== 1) || (capped !== 0 && capped !== 1)) return false;
  if (done === 1 && capped === 1) return false;
  if (done === 1 || capped === 1) return page === 0 && offset === 0;
  return (
    Number.isInteger(page) &&
    page >= 1 &&
    page <= GITHUB_ISSUES_MAX_PAGE &&
    Number.isInteger(offset) &&
    offset >= 0 &&
    offset < NEUTRAL_FETCH_PER_PAGE
  );
}

function decodeNeutralListCursor(rawCursor) {
  if (
    typeof rawCursor !== 'string' ||
    rawCursor.length === 0 ||
    rawCursor.length > NEUTRAL_CURSOR_MAX_CHARS ||
    !NEUTRAL_CURSOR_RE.test(rawCursor)
  ) {
    throw new HttpError(400, 'invalid cursor');
  }
  const buf = Buffer.from(rawCursor, 'base64url');
  if (buf.toString('base64url') !== rawCursor) {
    throw new HttpError(400, 'invalid cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid cursor');
  }
  const keys = Object.keys(parsed);
  if (
    keys.length !== NEUTRAL_CURSOR_KEYS.length ||
    !NEUTRAL_CURSOR_KEYS.every((k) => Object.hasOwn(parsed, k))
  ) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (parsed.v !== 1 || typeof parsed.f !== 'string' || !/^[0-9a-f]{24}$/.test(parsed.f)) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!isValidCursorStream(parsed.lp, parsed.lo, parsed.ld, parsed.lc)) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!isValidCursorStream(parsed.np, parsed.no, parsed.nd, parsed.nc)) {
    throw new HttpError(400, 'invalid cursor');
  }
  const legacyTerminal = parsed.ld === 1 || parsed.lc === 1;
  const neutralTerminal = parsed.nd === 1 || parsed.nc === 1;
  if (legacyTerminal && neutralTerminal) {
    throw new HttpError(400, 'invalid cursor');
  }
  return parsed;
}

function parseNeutralListCursor(rawCursor, expectedFilterHash) {
  const parsed = decodeNeutralListCursor(rawCursor);
  if (parsed.f !== expectedFilterHash) {
    throw new HttpError(400, 'cursor does not match query filters');
  }
  return parsed;
}

function compareIssuesDesc(a, b) {
  const aTime = a?.updatedAt ? Date.parse(a.updatedAt) : Number.NaN;
  const bTime = b?.updatedAt ? Date.parse(b.updatedAt) : Number.NaN;
  if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
    return bTime - aTime;
  }
  return Number(b?.number || 0) - Number(a?.number || 0);
}

function dedupeLabels(labels) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(labels) ? labels : []) {
    const label = String(raw || '').trim();
    if (!label) continue;
    const folded = label.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    out.push(label);
  }
  return out;
}

function isReservedAttributionLabel(label) {
  const folded = String(label || '')
    .trim()
    .toLowerCase();
  return (
    folded === NEUTRAL_CALLER_LABEL || folded.startsWith('from:') || folded.startsWith('affects:')
  );
}

function extractLegacyCallerLinks(labels) {
  const seen = new Set();
  const out = [];
  for (const raw of labels || []) {
    const folded = String(raw || '')
      .trim()
      .toLowerCase();
    if (!folded) continue;
    let relation = '';
    let caller = '';
    if (SPOKE_LABEL_RE.test(folded)) {
      relation = 'from';
      caller = folded.slice('from:'.length);
    } else if (AFFECTS_LABEL_RE.test(folded)) {
      relation = 'affects';
      caller = folded.slice('affects:'.length);
    } else {
      continue;
    }
    if (caller === 'hub') continue;
    const key = `${relation}:${caller}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ caller, relation });
  }
  return out;
}
const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/**
 * A display name or chat handle safe to put in a public GitHub body.
 * An email address, or the local part of a known email, is refused.
 */
export function safePublicHandle(raw, email = '') {
  const s = String(raw ?? '')
    .replace(/[\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 80) return '';
  if (s.includes('@') || EMAIL_SHAPE.test(s)) return '';
  const known = String(email || '')
    .trim()
    .toLowerCase();
  const local = known.includes('@') ? known.slice(0, known.indexOf('@')) : '';
  const folded = s.toLowerCase();
  if (known && folded.includes(known)) return '';
  if (local) {
    const tokens = folded.split(/[^a-z0-9._+-]+/).filter(Boolean);
    if (tokens.includes(local)) return '';
  }
  return s;
}

/** Caller id already public on the from: label. */
export function deploymentPublicSlug(cfg) {
  const from = String(cfg?.issueFrom || '')
    .trim()
    .toLowerCase();
  if (CALLER_ID_RE.test(from)) return from;
  const hub = String(cfg?.hubSlug || '')
    .trim()
    .toLowerCase();
  if (CALLER_ID_RE.test(hub)) return hub;
  return 'hub';
}

/**
 * Who a public footer may name. A configured display name or chat handle wins.
 * Otherwise the label is `hub admin` plus the deployment id. Never an email.
 */
export function publicPosterLabel(audit, cfg) {
  const email = String(audit?.human || audit?.for || '')
    .trim()
    .toLowerCase();
  const candidates = [
    cfg?.publicHandle,
    cfg?.displayName,
    audit?.chatHandle,
    audit?.displayName,
    audit?.handle,
  ];
  const slug = deploymentPublicSlug(cfg);
  for (const raw of candidates) {
    const handle = safePublicHandle(raw, email);
    if (!handle) continue;
    if (slug && !handle.toLowerCase().includes(slug)) return `${handle} (${slug})`;
    return handle;
  }
  return `hub admin (${slug})`;
}

/**
 * Trusted originating run metadata for restricted assistant sessions.
 * Only non-empty bounded single-line strings are retained; callers cannot inject it.
 */
function sanitizeOriginMetadata(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['rowId', 'threadId', 'cardId', 'responder']) {
    const val = raw[key];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) continue;
    out[key] = trimmed;
  }
  return Object.keys(out).length ? out : null;
}

const TRUSTED_HUMAN_ACTOR_RE = /^human:([^\s]+)(?:\s+via\s+(.+))?$/;
const TRUSTED_HUB_AGENT_ACTOR_RE = /^hub-agent:([a-z0-9-]+)$/;
const TRUSTED_MCP_GITHUB_ACTOR_RE = /^mcp-github:([^/\s]+)(?:\/([a-z0-9-]+))?$/;
const TRUSTED_ASSISTANT_ACTOR_RE = /^assistant:([^\s\r\n]+)$/;
const TRUSTED_SERVICE_ACCOUNT_ACTOR_RE = /^service-account:([^\s\r\n]+)$/;
const TRUSTED_OBSERVER_ACTOR_RE = /^observer:([^\s(]+)(?:\s+\(([^)\r\n]+)\))?$/;

/**
 * Derive immutable issue/comment attribution strictly from the verified server-side actor
 * (computed via `actorOf(principal)`). Caller-supplied `audit`, `for`, `human`, display handles,
 * and originating run fields are ignored/overridden so callers cannot spoof operator attribution.
 * Fails closed (403) when the verified actor is absent or a human principal mismatches `audit.human`.
 */
export function trustedIssueAudit(actor, audit = null) {
  const actorStr = String(actor || '').trim();
  if (!actorStr) {
    throw new HttpError(403, 'trusted originating principal attribution is required');
  }
  const humanMatch = TRUSTED_HUMAN_ACTOR_RE.exec(actorStr);
  if (humanMatch) {
    const email = humanMatch[1].trim();
    if (!email || !EMAIL_SHAPE.test(email)) {
      throw new HttpError(403, 'trusted originating principal attribution is required');
    }
    const claimedHuman =
      audit?.human == null || audit.human === '' ? '' : String(audit.human).trim();
    if (claimedHuman && claimedHuman.toLowerCase() !== email.toLowerCase()) {
      throw new HttpError(403, 'issue attribution mismatch with verified principal');
    }
    const trusted = {
      audit: `Hub admin (${email})`,
      for: email,
      human: email,
      attributionSource: 'principal',
    };
    if (claimedHuman || audit?.attributionSource === 'principal') {
      for (const key of ['displayName', 'chatHandle', 'handle']) {
        const safe = safePublicHandle(audit?.[key], email);
        if (safe) trusted[key] = safe;
      }
    }
    const origin =
      audit?.attributionSource === 'principal' ? sanitizeOriginMetadata(audit.origin) : null;
    if (origin) trusted.origin = origin;
    return trusted;
  }
  if (actorStr === 'hub') {
    return { audit: 'hub', for: null, attributionSource: 'principal' };
  }
  const hubAgentMatch = TRUSTED_HUB_AGENT_ACTOR_RE.exec(actorStr);
  if (hubAgentMatch) {
    const persona = hubAgentMatch[1];
    return {
      audit: `Hub agent (${persona})`,
      for: `hub-agent:${persona}`,
      attributionSource: 'principal',
    };
  }
  const mcpMatch = TRUSTED_MCP_GITHUB_ACTOR_RE.exec(actorStr);
  if (mcpMatch) {
    const who = mcpMatch[2] ? `${mcpMatch[1]}/${mcpMatch[2]}` : mcpMatch[1];
    return {
      audit: `mcp-github (${who})`,
      for: who,
      attributionSource: 'principal',
    };
  }
  const assistantMatch = TRUSTED_ASSISTANT_ACTOR_RE.exec(actorStr);
  if (assistantMatch) {
    const client = assistantMatch[1];
    const trusted = {
      audit: `Hub admin assistant (${client})`,
      for: client,
      attributionSource: 'principal',
    };
    const origin =
      audit?.attributionSource === 'principal' ? sanitizeOriginMetadata(audit.origin) : null;
    if (origin) trusted.origin = origin;
    return trusted;
  }
  const saMatch = TRUSTED_SERVICE_ACCOUNT_ACTOR_RE.exec(actorStr);
  if (saMatch) {
    const client = saMatch[1];
    return {
      audit: `Hub admin assistant (${client})`,
      for: client,
      attributionSource: 'principal',
    };
  }
  const obsMatch = TRUSTED_OBSERVER_ACTOR_RE.exec(actorStr);
  if (obsMatch) {
    const tokenId = obsMatch[1];
    const label = String(obsMatch[2] || tokenId).trim();
    return {
      audit: `Observer token (${label}, ${tokenId})`,
      for: `observer:${tokenId}`,
      attributionSource: 'principal',
    };
  }
  throw new HttpError(403, 'trusted originating principal attribution is required');
}

/**
 * Footer attribution. A human principal's email stays on the audit row
 * (`audit` and `for`). GitHub text gets the deployment handle instead.
 * A hub-agent audit line is unchanged unless it already contains an email.
 */
export function publicFooterWho(audit, cfg) {
  const humanPoster = Boolean(
    audit?.human || audit?.displayName || audit?.chatHandle || audit?.handle,
  );
  const line = String(audit?.audit || '');
  if (!humanPoster && !EMAIL_SHAPE.test(line)) return line;
  return publicPosterLabel(audit, cfg);
}

/** Replace an attribution line that still carries an email. The rest of the body stays. */
export function stripEmailAttribution(text, slug) {
  const id = CALLER_ID_RE.test(String(slug || '')) ? String(slug) : 'hub';
  return String(text).replace(/— [^\n]*@[^\n]*via Axle MCP/g, `— hub admin (${id}), via Axle MCP`);
}

/** Edge callers are refused on these. Closing stays with a person or the product agent. */
export const REFUSED_ISSUE_ACTIONS = Object.freeze([
  'close',
  'reopen',
  'relabel',
  'assign',
  'edit',
]);
export const PULL_STATES = Object.freeze(['open', 'closed', 'all']);
export const PULL_SORTS = Object.freeze(['created', 'updated', 'popularity', 'long-running']);
export const PULL_DIRECTIONS = Object.freeze(['asc', 'desc']);
export const SEARCH_KINDS = Object.freeze(['code', 'issues']);
export const REVIEW_EVENTS = Object.freeze(['APPROVE', 'COMMENT', 'REQUEST_CHANGES']);
const SHA_RE = /^[0-9a-f]{40}$/i;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,49}$/;
const HEAD_RE = /^[A-Za-z0-9_.:/-]{1,200}$/;
// Never fetched: content is not text, whatever the bytes say.
export const BINARY_EXT_RE =
  /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|tar|jar|war|class|exe|dll|so|dylib|bin|wasm|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|avi|mkv|ogg|wav|flac|psd|ai|sketch|fig|pyc|o|a|iso|dmg|pkg|deb|rpm|db|sqlite3?|parquet|pb|onnx|safetensors|ckpt)$/i;

/** Parse `REPOS_ALLOWLIST` entries into [{owner, pattern, re}] (names may carry `*`). */
/** owner/name entries for spoke hub-repo comment and pull reads. No globs, no bare names. */
export function parseSpokeReadAllowlist(entries) {
  const out = [];
  const list = Array.isArray(entries) ? entries : String(entries || '').split(',');
  for (const raw of list) {
    const e = String(raw).trim();
    if (!e) continue;
    const slash = e.indexOf('/');
    const owner = slash >= 0 ? e.slice(0, slash) : '';
    const name = slash >= 0 ? e.slice(slash + 1) : e;
    if (!owner || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name.includes('*'))
      throw new Error(`SPOKE_REPO_READ_ALLOWLIST: ${e} must be owner/name`);
    out.push({ owner, pattern: name, re: globToRegExp(name) });
  }
  return out;
}

export const DEFAULT_SPOKE_READ_ALLOWLIST = Object.freeze(['brightwire-ai/axle']);

export const SPOKE_REPO_OPS = Object.freeze([
  'read',
  'file-issue',
  'comment',
  'labels',
  'pull-draft-ready',
  'pull-review',
  'close-issue',
  'close-pull',
]);

export const DEFAULT_SPOKE_REPO_DEFAULTS = Object.freeze({
  platformRepo: 'brightwire-ai/axle',
  platformAccess: Object.freeze(['read', 'file-issue', 'comment', 'labels']),
  includeOwnContentRepos: true,
  ownContentAccess: Object.freeze(['read', 'comment', 'labels']),
});

const SPOKE_SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const SPOKE_DEFAULTS_KEYS = new Set([
  'platformRepo',
  'platformAccess',
  'includeOwnContentRepos',
  'ownContentAccess',
]);
const SPOKE_POLICY_KEYS = new Set([
  'repos',
  'includeOwnContentRepos',
  'ownContentAccess',
  'dailyCap',
]);

function parseOwnerRepoStrict(raw, where) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const slash = s.indexOf('/');
  const owner = slash >= 0 ? s.slice(0, slash) : '';
  const name = slash >= 0 ? s.slice(slash + 1) : '';
  if (
    !s ||
    slash < 1 ||
    name.includes('/') ||
    name.includes('*') ||
    owner === '.' ||
    name === '.' ||
    owner.includes('..') ||
    name.includes('..') ||
    !OWNER_RE.test(owner) ||
    !REPO_NAME_RE.test(name)
  ) {
    throw new Error(`${where}: ${JSON.stringify(raw)} must be owner/name without globs`);
  }
  return `${owner}/${name}`;
}

function parseSpokeOpsList(raw, where, { allowEmpty = true } = {}) {
  if (!Array.isArray(raw)) throw new Error(`${where} must be an array of operations`);
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`${where}: operation must be a string`);
    const op = item.trim();
    if (!SPOKE_REPO_OPS.includes(op)) {
      throw new Error(
        `${where}: unknown operation ${JSON.stringify(item)} (allowed: ${SPOKE_REPO_OPS.join(', ')})`,
      );
    }
    if (!out.includes(op)) out.push(op);
  }
  if (!allowEmpty && out.length === 0) {
    throw new Error(`${where} must list at least one operation`);
  }
  return out;
}

/** Parse SPOKE_REPO_DEFAULTS (JSON string or object). Fail closed on invalid keys/values. */
export function parseSpokeRepoDefaults(raw) {
  const base = {
    platformRepo: DEFAULT_SPOKE_REPO_DEFAULTS.platformRepo,
    platformAccess: [...DEFAULT_SPOKE_REPO_DEFAULTS.platformAccess],
    includeOwnContentRepos: DEFAULT_SPOKE_REPO_DEFAULTS.includeOwnContentRepos,
    ownContentAccess: [...DEFAULT_SPOKE_REPO_DEFAULTS.ownContentAccess],
  };
  if (raw == null || raw === '') return base;
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return base;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error('SPOKE_REPO_DEFAULTS must be a JSON object');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('SPOKE_REPO_DEFAULTS must be a JSON object');
  }
  for (const key of Object.keys(obj)) {
    if (!SPOKE_DEFAULTS_KEYS.has(key)) {
      throw new Error(`SPOKE_REPO_DEFAULTS: unknown key ${JSON.stringify(key)}`);
    }
  }
  if (obj.platformRepo !== undefined) {
    base.platformRepo = parseOwnerRepoStrict(obj.platformRepo, 'SPOKE_REPO_DEFAULTS.platformRepo');
  }
  if (obj.platformAccess !== undefined) {
    base.platformAccess = parseSpokeOpsList(
      obj.platformAccess,
      'SPOKE_REPO_DEFAULTS.platformAccess',
    );
  }
  if (obj.includeOwnContentRepos !== undefined) {
    if (typeof obj.includeOwnContentRepos !== 'boolean') {
      throw new Error('SPOKE_REPO_DEFAULTS.includeOwnContentRepos must be a boolean');
    }
    base.includeOwnContentRepos = obj.includeOwnContentRepos;
  }
  if (obj.ownContentAccess !== undefined) {
    base.ownContentAccess = parseSpokeOpsList(
      obj.ownContentAccess,
      'SPOKE_REPO_DEFAULTS.ownContentAccess',
    );
  }
  return base;
}

/** Parse SPOKE_REPO_POLICIES (JSON string or object keyed by spoke slug). Fail closed. */
export function parseSpokeRepoPolicies(raw) {
  if (raw == null || raw === '') return {};
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      throw new Error('SPOKE_REPO_POLICIES must be a JSON object keyed by spoke slug');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('SPOKE_REPO_POLICIES must be a JSON object keyed by spoke slug');
  }
  const out = {};
  for (const [slug, value] of Object.entries(obj)) {
    if (!SPOKE_SLUG_RE.test(slug)) {
      throw new Error(`SPOKE_REPO_POLICIES: bad spoke slug ${JSON.stringify(slug)}`);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`SPOKE_REPO_POLICIES.${slug} must be an object`);
    }
    for (const key of Object.keys(value)) {
      if (!SPOKE_POLICY_KEYS.has(key)) {
        throw new Error(`SPOKE_REPO_POLICIES.${slug}: unknown key ${JSON.stringify(key)}`);
      }
    }
    const policy = {};
    if (value.includeOwnContentRepos !== undefined) {
      if (typeof value.includeOwnContentRepos !== 'boolean') {
        throw new Error(`SPOKE_REPO_POLICIES.${slug}.includeOwnContentRepos must be a boolean`);
      }
      policy.includeOwnContentRepos = value.includeOwnContentRepos;
    }
    if (value.ownContentAccess !== undefined) {
      policy.ownContentAccess = parseSpokeOpsList(
        value.ownContentAccess,
        `SPOKE_REPO_POLICIES.${slug}.ownContentAccess`,
      );
    }
    if (value.dailyCap !== undefined) {
      if (!Number.isInteger(value.dailyCap) || value.dailyCap < 1) {
        throw new Error(`SPOKE_REPO_POLICIES.${slug}.dailyCap must be a positive integer`);
      }
      policy.dailyCap = value.dailyCap;
    }
    if (value.repos !== undefined) {
      if (!value.repos || typeof value.repos !== 'object' || Array.isArray(value.repos)) {
        throw new Error(`SPOKE_REPO_POLICIES.${slug}.repos must be an object of owner/name -> ops`);
      }
      const repos = {};
      const seenLower = new Set();
      for (const [repoKey, ops] of Object.entries(value.repos)) {
        const canonical = parseOwnerRepoStrict(repoKey, `SPOKE_REPO_POLICIES.${slug}.repos`);
        const lowered = canonical.toLowerCase();
        if (seenLower.has(lowered)) {
          throw new Error(`SPOKE_REPO_POLICIES.${slug}.repos duplicates ${canonical}`);
        }
        seenLower.add(lowered);
        repos[canonical] = parseSpokeOpsList(ops, `SPOKE_REPO_POLICIES.${slug}.repos.${canonical}`);
      }
      policy.repos = repos;
    }
    out[slug] = policy;
  }
  return out;
}

/**
 * Normalize tenant content repositories (`slug -> string[]` or `parseTenantPolicies` output) into
 * forward (`slug -> owner/name[]`) and reverse (`owner/name lower -> Set<slug>`) maps.
 */
export function parseTenantContentReposMap(raw) {
  const bySlug = new Map();
  const repoOwners = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { bySlug, repoOwners };
  for (const [rawSlug, value] of Object.entries(raw)) {
    const slug = String(rawSlug || '')
      .trim()
      .toLowerCase();
    if (!SPOKE_SLUG_RE.test(slug)) continue;
    const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    const seen = new Set();
    const repos = [];
    for (const item of list) {
      const candidate = typeof item === 'string' ? item : item?.repo;
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const canonical = parseOwnerRepoStrict(candidate, `tenantContentRepos.${slug}`);
      const lowered = canonical.toLowerCase();
      if (seen.has(lowered)) continue;
      seen.add(lowered);
      repos.push(canonical);
      if (!repoOwners.has(lowered)) repoOwners.set(lowered, new Set());
      repoOwners.get(lowered).add(slug);
    }
    if (repos.length) bySlug.set(slug, repos);
  }
  return { bySlug, repoOwners };
}

export function parseAllowlist(entries, org) {
  const out = [];
  for (const raw of Array.isArray(entries) ? entries : String(entries || '').split(',')) {
    const e = String(raw).trim();
    if (!e) continue;
    const slash = e.indexOf('/');
    const owner = slash >= 0 ? e.slice(0, slash) : org;
    const pattern = slash >= 0 ? e.slice(slash + 1) : e;
    if (!owner || !OWNER_RE.test(owner))
      throw new Error(`REPOS_ALLOWLIST: ${e} needs an owner (REPOS_ORG or owner/name)`);
    if (!/^[A-Za-z0-9_.*-]{1,100}$/.test(pattern))
      throw new Error(`REPOS_ALLOWLIST: bad repository pattern ${e}`);
    out.push({ owner, pattern, re: globToRegExp(pattern) });
  }
  return out;
}

export function validateQuery(q) {
  const s = q == null ? '' : String(q).trim();
  if (!s) throw new HttpError(400, 'q is required');
  if (s.length > MAX_QUERY_CHARS) throw new HttpError(400, `q exceeds ${MAX_QUERY_CHARS} chars`);
  if (/[\r\n\0]/.test(s)) throw new HttpError(400, 'q must be a single line');
  // Qualifiers that would widen the search past the repository are refused; the route adds repo:<owner/name>.
  if (/\b(repo|org|user|owner):/i.test(s))
    throw new HttpError(
      400,
      'q must not carry a repo:, org:, user: or owner: qualifier (the route scopes the search)',
    );
  return s;
}

export function validatePullState(state) {
  const s = state == null || state === '' ? 'open' : String(state).trim().toLowerCase();
  if (!PULL_STATES.includes(s))
    throw new HttpError(400, `state must be one of ${PULL_STATES.join(', ')}`);
  return s;
}

export function validatePage(page, max = 100) {
  if (page == null || page === '') return 1;
  const n = Number(page);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new HttpError(400, `page must be an integer from 1 to ${max}`);
  return n;
}

export function validatePerPage(perPage, dflt, max = 100) {
  if (perPage == null || perPage === '') return dflt;
  const n = Number(perPage);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new HttpError(400, `per_page must be an integer from 1 to ${max}`);
  return n;
}

export const DIFF_DEFAULT_LIMIT = 200 * 1024;
export const DIFF_MIN_LIMIT = 1024;
export const DIFF_MAX_LIMIT = 200 * 1024;

export function parseDiffLimit(raw, dflt = DIFF_DEFAULT_LIMIT) {
  if (raw == null || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new HttpError(400, 'limit must be a positive integer');
  }
  return Math.min(Math.max(n, DIFF_MIN_LIMIT), DIFF_MAX_LIMIT);
}

export function parseOptionalOffset(raw) {
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new HttpError(400, 'offset must be a non-negative integer');
  }
  return n;
}

/**
 * Unit of every diff and patch cursor and count: `offset`, `nextOffset`, `limit`, `returnedBytes`,
 * `totalBytes`, and the per-file `patchOffset`, `patchNextOffset`, `patchReturnedBytes`, and
 * `patchTotalBytes` are byte positions in the UTF-8 encoding of the redacted text.
 */
export const DIFF_CURSOR_UNIT = 'utf8-bytes';

/** Largest index at or before `index` (clamped to the buffer) that starts a UTF-8 sequence. */
function utf8BoundaryAtOrBefore(buf, index) {
  let i = Math.min(Math.max(index, 0), buf.length);
  while (i > 0 && i < buf.length && (buf[i] & 0xc0) === 0x80) i--;
  return i;
}

/**
 * Whole characters of `buf` between byte positions `from` and `to`. Each bound that lands inside a
 * multibyte sequence moves back to the start of that sequence, so a window never splits a character
 * (a UTF-16 surrogate pair is one 4-byte sequence) and adjacent windows concatenate exactly.
 */
function utf8Window(buf, from, to) {
  const start = utf8BoundaryAtOrBefore(buf, from);
  const end = Math.max(start, utf8BoundaryAtOrBefore(buf, to));
  return { text: buf.toString('utf8', start, end), start, end };
}

/**
 * Redact secrets across the ENTIRE diff BEFORE slicing so secrets straddling page
 * boundaries are never exposed, then return one bounded slice with explicit pagination.
 *
 * Cursor contract (`cursorUnit`, see DIFF_CURSOR_UNIT): offsets and counts are UTF-8 bytes. A page
 * ends on a character boundary, so it can hold up to 3 bytes fewer than `limit` (or, for a `page`
 * read, up to 3 more). `offset` in the response is the position the slice starts at: a requested
 * offset inside a character moves back to the start of that character, and one beyond the end
 * becomes `totalBytes` with an empty slice. Reading from `offset = 0` with each `nextOffset`, or
 * from `page = 1` with each `nextPage`, until `hasNext` is false concatenates to the full text.
 *
 * `page`, `nextPage`, and `totalPages` number a fixed grid: page k covers the bytes from
 * `(k - 1) * limit` to `k * limit`, each end moved back to a character boundary. They are the
 * cursor of a `page` read. A read by `offset` is not tied to that grid, because a slice that ends
 * early on a character boundary shifts every later slice, so it can take more slices than
 * `totalPages`. For an `offset` read, `page` is the grid page the slice starts in (two successive
 * slices can start in the same page), and `nextPage` is set only when the slice ends exactly where
 * a grid page starts, so that reading that page continues with no gap and no overlap. Otherwise
 * `nextPage` is null while `hasNext` is true, and `nextOffset` is the only cursor. Follow one
 * cursor for a whole read; do not switch between `nextOffset` and `nextPage`.
 *
 * `paginationComplete` (`hasNext === false`) says only that no later page exists. `complete` also
 * requires that the text was not cut by the hard size cap and that no file was left out.
 */
export function paginateRedactedDiff(
  rawText,
  {
    page,
    offset,
    limit = DIFF_DEFAULT_LIMIT,
    hardTruncated = false,
    assembledFromFiles = false,
    omittedFiles = [],
  } = {},
) {
  const red = redactSecrets(String(rawText ?? ''));
  const buf = Buffer.from(red.text, 'utf8');
  const totalBytes = buf.length;
  const resolvedLimit = parseDiffLimit(limit, DIFF_DEFAULT_LIMIT);
  const hasExplicitOffset = offset != null && offset !== '';
  const gridStart = (k) => utf8BoundaryAtOrBefore(buf, (k - 1) * resolvedLimit);
  // Grid page whose byte range holds `pos`. A grid boundary inside a character moves back to the
  // start of that character, so a position just before the boundary can belong to the next page.
  const gridPageOf = (pos) => {
    const k = Math.floor(pos / resolvedLimit) + 1;
    return k * resolvedLimit < totalBytes && gridStart(k + 1) <= pos ? k + 1 : k;
  };
  let window;
  let currentPage;
  let nextPage = null;
  if (hasExplicitOffset) {
    const from = utf8BoundaryAtOrBefore(buf, parseOptionalOffset(offset));
    window = utf8Window(buf, from, from + resolvedLimit);
    currentPage = gridPageOf(window.start);
    if (window.end < totalBytes) {
      // Offer a page cursor only when that page starts exactly where this slice ends.
      const candidate = gridPageOf(window.end);
      if (gridStart(candidate) === window.end) nextPage = candidate;
    }
  } else {
    const pg = page == null || page === '' ? 1 : Number(page);
    if (!Number.isInteger(pg) || pg < 1) {
      throw new HttpError(400, 'page must be a positive integer');
    }
    currentPage = pg;
    // Both ends of the page grid move back the same way, so page k ends where page k+1 starts.
    window = utf8Window(buf, (pg - 1) * resolvedLimit, pg * resolvedLimit);
    if (window.end < totalBytes) nextPage = pg + 1;
  }
  const startOffset = window.start;
  const endOffset = window.end;
  const returnedBytes = endOffset - startOffset;
  const hasNext = endOffset < totalBytes;
  const totalPages = Math.max(1, Math.ceil(totalBytes / resolvedLimit));
  const omitted = Array.isArray(omittedFiles) ? omittedFiles : [];
  return {
    diff: window.text,
    cursorUnit: DIFF_CURSOR_UNIT,
    offset: startOffset,
    limit: resolvedLimit,
    returnedBytes,
    totalBytes,
    page: currentPage,
    totalPages,
    hasNext,
    nextOffset: hasNext ? endOffset : null,
    nextPage,
    truncated: hasNext || Boolean(hardTruncated),
    paginationComplete: !hasNext,
    complete: !hasNext && !hardTruncated && omitted.length === 0,
    redactions: red.total,
    ...(hardTruncated ? { hardTruncated: true } : {}),
    ...(assembledFromFiles || omitted.length > 0
      ? { ...(assembledFromFiles ? { assembledFromFiles: true } : {}), omittedFiles: omitted }
      : {}),
  };
}

export function validatePullSort(sort) {
  const s = sort == null || sort === '' ? 'updated' : String(sort).trim().toLowerCase();
  if (!PULL_SORTS.includes(s))
    throw new HttpError(400, `sort must be one of ${PULL_SORTS.join(', ')}`);
  return s;
}

export function validateDirection(direction) {
  const s = direction == null || direction === '' ? 'desc' : String(direction).trim().toLowerCase();
  if (!PULL_DIRECTIONS.includes(s)) throw new HttpError(400, 'direction must be asc or desc');
  return s;
}

export function validateSearchKind(kind) {
  const s = kind == null || kind === '' ? 'code' : String(kind).trim().toLowerCase();
  if (!SEARCH_KINDS.includes(s)) throw new HttpError(400, 'kind must be code or issues');
  return s;
}

/** Positive issue or pull number. */
export function validateNumber(n) {
  const x = Number(n);
  if (!Number.isInteger(x) || x < 1 || x > 1_000_000_000)
    throw new HttpError(400, 'number must be a positive integer');
  return x;
}

/** GitHub comment ids are larger than issue numbers and stay inside a safe integer. */
export function validateCommentId(n) {
  const x = Number(n);
  if (!Number.isInteger(x) || x < 1 || x > Number.MAX_SAFE_INTEGER)
    throw new HttpError(400, 'comment id must be a positive integer');
  return x;
}

export function validateCommentBody(body) {
  const s = body == null ? '' : String(body);
  if (!s.trim()) throw new HttpError(400, 'body is required');
  if (s.length > 65536) throw new HttpError(400, 'body exceeds 65536 chars');
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(s))
    throw new HttpError(400, 'body looks like a private key and was not posted');
  return s;
}

export function validateTitle(title) {
  const s = String(title || '').trim();
  if (!s || s.length > 240) throw new HttpError(400, 'title is required (at most 240 chars)');
  if (/[\r\n\0]/.test(s)) throw new HttpError(400, 'title must be a single line');
  return s;
}

export function validateBranchName(name) {
  const s = String(name || '').trim();
  if (
    !/^[A-Za-z0-9._/-]{1,100}$/.test(s) ||
    s.includes('..') ||
    s.startsWith('/') ||
    s.endsWith('/') ||
    s.includes('//')
  ) {
    throw new HttpError(400, 'branch name must match ^[A-Za-z0-9._/-]{1,100}$');
  }
  return s;
}

function validateHeadFilter(head) {
  if (head == null || head === '') return '';
  const s = String(head).trim();
  if (!HEAD_RE.test(s)) throw new HttpError(400, 'head must look like owner:branch');
  return s;
}

function validateBaseFilter(base) {
  if (base == null || base === '') return '';
  return validateBranchName(base);
}

function validateSha(sha, name = 'sha') {
  const s = String(sha || '').trim();
  if (!SHA_RE.test(s)) throw new HttpError(400, `${name} must be a 40-character hex sha`);
  return s.toLowerCase();
}

function validateLogins(list, name) {
  if (!Array.isArray(list) || !list.length || list.length > 10)
    throw new HttpError(400, `${name} must be 1 to 10 logins`);
  return list.map((login) => {
    const s = String(login || '').trim();
    if (!LOGIN_RE.test(s)) throw new HttpError(400, `${name} has an invalid login`);
    return s;
  });
}

function validateLabels(list, name) {
  if (!Array.isArray(list)) throw new HttpError(400, `${name} must be a list of labels`);
  if (list.length > 20) throw new HttpError(400, `${name} has too many labels`);
  return list.map((label) => {
    const s = String(label || '').trim();
    if (!LABEL_RE.test(s)) throw new HttpError(400, `${name} has an invalid label`);
    return s;
  });
}

/** Relative, normalised file path; binary extensions refused before GitHub is asked. */
export function validateFilePath(p) {
  const path = validateTaskPath(p);
  if (BINARY_EXT_RE.test(path))
    throw new HttpError(415, `${path} is a binary file type; only text files are served`);
  return path;
}

export class Repos {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient (fleet App)
   * @param {object|null} o.reviewerGithub GitHubClient for the reviewer App, used only to name its login
   * @param {object} o.audit AuditStream
   * @param {object} o.config {org, allowlist, maxFileBytes, cacheSeconds, hubSlug, searchPerPage, pullsPerPage, mergeHumanLogins, mergeReviewerLogins, mergeClassesPath, fleet}
   * @param {Function|null} o.loadPolicy test seam for policies/merge-classes.yaml
   * @param {Function|null} o.recordedApprovals (repo, number) => rows {verdict, headSha, slug}
   * @param {Function|null} o.runnerDispatchers (repo, number, headRef) => requester[]
   */
  constructor({
    github,
    reviewerGithub = null,
    audit,
    config = {},
    now = Date.now,
    loadPolicy = null,
    platformHub = null,
    fetchImpl = fetch,
    recordedApprovals = null,
    runnerDispatchers = null,
    issueCallerLinks = null,
  }) {
    this.github = github;
    this.reviewerGithub = reviewerGithub;
    this.audit = audit;
    this.recordedApprovals = recordedApprovals;
    this.runnerDispatchers = runnerDispatchers;
    this.platformHub = platformHub;
    this.fetchImpl = fetchImpl;
    this.issueCallerLinks = issueCallerLinks;
    this.cfg = {
      org: '',
      allowlist: [],
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
      cacheSeconds: 120,
      hubSlug: 'hub',
      searchPerPage: 20,
      pullsPerPage: 30,
      mergeHumanLogins: [],
      mergeReviewerLogins: [],
      mergeClassesPath: 'policies/merge-classes.yaml',
      fleet: null,
      // F1. Off until REVIEW_REQUIRE_VERIFIED=true. Runner-authored pull requests only.
      requireIndependentVerification: false,
      // SSF F1 universal reviewer. Off until REVIEW_ALL_PR_SOURCES=true.
      reviewAllSources: false,
      githubAppSlug: DEFAULT_GITHUB_APP_SLUG,
      issueAllowlist: ['axle'],
      issueLabels: [...DEFAULT_ISSUE_LABELS],
      issueFrom: 'hub',
      publicHandle: '',
      issueDailyCap: ISSUE_DEFAULT_DAILY_CAP,
      dailyCap: ISSUE_DEFAULT_DAILY_CAP,
      issueCommentEnabled: true,
      issueCommentOptOut: [],
      issueCommentCallers: [],
      issueCommentDailyCap: ISSUE_COMMENT_DEFAULT_DAILY_CAP,
      workflowAllowlist: [],
      releaseAdoptImplicit: true,
      spokeDefaults: null,
      spokePolicies: null,
      tenantContentRepos: null,
      deploymentTier: 'production',
      platformTestbedCallers: [],
      ...config,
    };
    // REPOS_ISSUE_DAILY_CAP (issueDailyCap) governs hub callers independently of spokeIssue.dailyCap.
    // Precedence: explicit config.issueDailyCap > config.dailyCap (direct override/tests) >
    // config.spokeIssue.dailyCap (legacy fallback when issueDailyCap is unset) > ISSUE_DEFAULT_DAILY_CAP.
    const rawIssueCap =
      config.issueDailyCap != null && config.issueDailyCap !== ''
        ? config.issueDailyCap
        : config.dailyCap != null && config.dailyCap !== ''
          ? config.dailyCap
          : config.spokeIssue &&
              config.spokeIssue.dailyCap != null &&
              config.spokeIssue.dailyCap !== ''
            ? config.spokeIssue.dailyCap
            : ISSUE_DEFAULT_DAILY_CAP;
    const parsedIssueCap = Number(rawIssueCap);
    this.cfg.issueDailyCap = Math.max(
      1,
      Number.isFinite(parsedIssueCap) && parsedIssueCap > 0
        ? Math.floor(parsedIssueCap)
        : ISSUE_DEFAULT_DAILY_CAP,
    );
    this.cfg.dailyCap = this.cfg.issueDailyCap;
    this.rules = parseAllowlist(this.cfg.allowlist, this.cfg.org);
    this.issueRules = parseAllowlist(this.cfg.issueAllowlist, this.cfg.org);
    const configuredReads = this.cfg.spokeIssue?.readAllowlist;
    this.spokeReadRules = parseSpokeReadAllowlist(
      configuredReads == null ? DEFAULT_SPOKE_READ_ALLOWLIST : configuredReads,
    );
    this.hasExplicitSpokeReadAllowlist =
      this.cfg.spokeIssue?.readAllowlistExplicit === true ||
      (this.cfg.spokeIssue?.readAllowlistExplicit !== false && configuredReads != null);
    this.spokeDefaults = parseSpokeRepoDefaults(this.cfg.spokeDefaults);
    this.spokePolicies = parseSpokeRepoPolicies(this.cfg.spokePolicies);
    const contentIndex = parseTenantContentReposMap(this.cfg.tenantContentRepos);
    this.tenantContentRepos = contentIndex.bySlug;
    this.tenantContentRepoOwners = contentIndex.repoOwners;
    this.workflowRules = parseWorkflowAllowlist(this.cfg.workflowAllowlist, this.cfg.org);
    this.now = now;
    this.cache = new Map();
    this.filingLocks = new Map();
    this.loadPolicy = loadPolicy;
  }

  get enabled() {
    return Boolean(this.github && this.rules.length);
  }

  requireEnabled() {
    if (!this.enabled)
      throw new HttpError(
        503,
        'repository access is not configured (GitHub App and REPOS_ALLOWLIST required)',
      );
  }

  /** `name` or `owner/name` -> `owner/name` when the allowlist admits it; 403 otherwise. */
  resolve(param) {
    const raw = String(param || '').trim();
    const slash = raw.indexOf('/');
    const owner = slash >= 0 ? raw.slice(0, slash) : this.cfg.org;
    const name = slash >= 0 ? raw.slice(slash + 1) : raw;
    if (!owner || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name.includes('*'))
      throw new HttpError(400, 'repo must be a repository name in the org or owner/name');
    const ok = this.rules.some((r) => r.owner === owner && r.re.test(name));
    if (!ok) throw new HttpError(403, `repo ${owner}/${name} is not in REPOS_ALLOWLIST`);
    return `${owner}/${name}`;
  }

  allowed(fullName) {
    const [owner, name] = String(fullName).split('/');
    return Boolean(owner && name && this.rules.some((r) => r.owner === owner && r.re.test(name)));
  }

  /**
   * Like resolve(), against the narrower issue allowlist (REPOS_ISSUE_ALLOWLIST; default
   * brightwire-ai/axle). A bare name that is not in this edge's org still matches when exactly
   * one allowlist entry has that name, so `axle` on a customer edge is brightwire-ai/axle.
   */
  resolveIssue(param) {
    const raw = String(param || '').trim();
    const slash = raw.indexOf('/');
    const owner = slash >= 0 ? raw.slice(0, slash) : this.cfg.org;
    const name = slash >= 0 ? raw.slice(slash + 1) : raw;
    if ((slash >= 0 && !OWNER_RE.test(owner)) || !REPO_NAME_RE.test(name) || name.includes('*'))
      throw new HttpError(400, 'repo must be a repository name in the org or owner/name');
    const named = this.issueRules.filter((r) => r.re.test(name));
    if (slash >= 0) {
      if (!named.some((r) => r.owner === owner))
        throw new HttpError(
          403,
          `repo ${owner}/${name} is not in the issue allowlist (REPOS_ISSUE_ALLOWLIST)`,
        );
      return `${owner}/${name}`;
    }
    if (!owner || !OWNER_RE.test(owner)) {
      if (named.length === 1) return `${named[0].owner}/${name}`;
      throw new HttpError(400, 'repo must be a repository name in the org or owner/name');
    }
    const local = named.filter((r) => r.owner === owner);
    if (local.length) return `${owner}/${name}`;
    if (named.length === 1) return `${named[0].owner}/${name}`;
    throw new HttpError(
      403,
      `repo ${owner}/${name} is not in the issue allowlist (REPOS_ISSUE_ALLOWLIST)`,
    );
  }

  /**
   * Tree, file, search, and issue reads. The general allowlist wins when it admits the name
   * (full read, including closed issues and pull requests on the issue routes). Otherwise the
   * issue allowlist is readable and platformOnly is set. Writes, pulls, commits, and branches
   * do not use this. A name on neither list keeps the REPOS_ALLOWLIST refusal.
   */
  resolveReadable(param) {
    let allowlistError = null;
    if (this.rules.length) {
      try {
        return { repo: this.resolve(param), platformOnly: false };
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 403) throw err;
        allowlistError = err;
      }
    }
    if (!this.github || !this.issueRules.length) {
      if (allowlistError) throw allowlistError;
      throw new HttpError(
        503,
        'repository access is not configured (GitHub App and REPOS_ALLOWLIST or REPOS_ISSUE_ALLOWLIST required)',
      );
    }
    try {
      const repo = this.resolveIssue(param);
      return { repo, platformOnly: !this.allowed(repo) };
    } catch (err) {
      if (allowlistError && err instanceof HttpError && err.status === 403) throw allowlistError;
      throw err;
    }
  }

  /**
   * The platform repo spokes file on (SPOKE_ISSUE_REPO inside the issue allowlist,
   * falling back to spokeDefaults.platformRepo).
   * A named read uses this only when the caller did not name a repository.
   */
  spokePlatformRepo(defaultRepo) {
    const configured = defaultRepo || this.cfg.spokeIssue?.repo || '';
    if (configured) {
      try {
        return this.resolveIssue(configured);
      } catch (err) {
        if (!defaultRepo && this.spokeDefaults?.platformRepo) {
          return this.spokeDefaults.platformRepo;
        }
        throw err;
      }
    }
    if (this.spokeDefaults?.platformRepo) return this.spokeDefaults.platformRepo;
    return this.resolveIssue('axle');
  }

  isSpokePlatform(fullName) {
    try {
      return String(fullName || '').toLowerCase() === this.spokePlatformRepo().toLowerCase();
    } catch {
      return false;
    }
  }

  isIssueRepo(fullName) {
    const s = String(fullName || '').trim();
    const slash = s.indexOf('/');
    if (slash < 1) return false;
    const owner = s.slice(0, slash);
    const name = s.slice(slash + 1);
    return this.issueRules.some((r) => r.owner === owner && r.re.test(name));
  }

  /** True when `fullName` is a tenant content repo owned strictly by another spoke. */
  isOtherSpokeContentRepo(slug, fullName) {
    const owners = this.tenantContentRepoOwners.get(String(fullName || '').toLowerCase());
    if (!owners || owners.size === 0) return false;
    const who = String(slug || '')
      .trim()
      .toLowerCase();
    if (!who) return true;
    return !owners.has(who);
  }

  /** Effective daily write/filing cap for a spoke (per-spoke policy overrides global spokeIssue.dailyCap). */
  spokeDailyCapFor(slug, fallbackCap) {
    const who = String(slug || '')
      .trim()
      .toLowerCase();
    const policyCap =
      who && Object.hasOwn(this.spokePolicies, who) ? this.spokePolicies[who]?.dailyCap : null;
    if (Number.isInteger(policyCap) && policyCap >= 1) return policyCap;
    return this.spokeWriteLimit(fallbackCap);
  }

  /**
   * Compute the effective repository -> { repo, ops: Set<string>, source } map for a spoke.
   * Cross-spoke tenant content repositories are ALWAYS hard-excluded.
   */
  effectiveSpokeRepos(slug, defaultRepo = null) {
    const who = String(slug || '')
      .trim()
      .toLowerCase();
    const policy =
      who && Object.hasOwn(this.spokePolicies, who) ? this.spokePolicies[who] || null : null;
    const map = new Map();

    // 1. Platform baseline (unless platformAccess is empty).
    let platform = null;
    try {
      platform = this.spokePlatformRepo(defaultRepo);
    } catch {
      platform = this.spokeDefaults?.platformRepo || null;
    }
    if (platform && this.spokeDefaults.platformAccess.length > 0) {
      map.set(platform.toLowerCase(), {
        repo: platform,
        ops: new Set(this.spokeDefaults.platformAccess),
        source: 'platform',
      });
    }

    // 2. Legacy explicit SPOKE_REPO_READ_ALLOWLIST entries (backward compat only when explicitly set).
    if (this.hasExplicitSpokeReadAllowlist) {
      for (const rule of this.spokeReadRules) {
        const full = `${rule.owner}/${rule.pattern}`;
        if (this.isOtherSpokeContentRepo(who, full)) continue;
        const lowered = full.toLowerCase();
        if (!map.has(lowered)) {
          map.set(lowered, {
            repo: full,
            ops: new Set(['read', 'comment', 'labels']),
            source: 'allowlist',
          });
        }
      }
    }

    // 3. Auto-bound own content repositories (D3: strictly isolated to `who`).
    const includeOwn =
      policy?.includeOwnContentRepos !== undefined
        ? policy.includeOwnContentRepos
        : this.spokeDefaults.includeOwnContentRepos;
    if (includeOwn && who) {
      const access =
        policy?.ownContentAccess !== undefined
          ? policy.ownContentAccess
          : this.spokeDefaults.ownContentAccess;
      if (access.length > 0) {
        for (const repo of this.tenantContentRepos.get(who) || []) {
          const lowered = repo.toLowerCase();
          const existing = map.get(lowered);
          if (existing) {
            for (const op of access) existing.ops.add(op);
          } else {
            map.set(lowered, { repo, ops: new Set(access), source: 'content' });
          }
        }
      }
    }

    // 4. Explicit per-spoke policy entries (may narrow, widen, or revoke via empty []).
    if (policy?.repos) {
      for (const [repo, ops] of Object.entries(policy.repos)) {
        if (this.isOtherSpokeContentRepo(who, repo)) continue;
        const lowered = repo.toLowerCase();
        if (!ops.length) {
          map.delete(lowered);
        } else {
          map.set(lowered, { repo, ops: new Set(ops), source: 'policy' });
        }
      }
    }

    // 5. Final invariant: never expose another spoke's content repo.
    for (const [lowered, entry] of map.entries()) {
      if (this.isOtherSpokeContentRepo(who, entry.repo)) {
        map.delete(lowered);
      }
    }

    return map;
  }

  /** Sorted list of repositories authorized for `slug`, with effective permissions and source. */
  listSpokeRepos(slug, { defaultRepo = null } = {}) {
    const who = String(slug || '')
      .trim()
      .toLowerCase();
    const map = this.effectiveSpokeRepos(who, defaultRepo);
    const repos = [...map.values()]
      .map((entry) => ({
        repo: entry.repo,
        permissions: [...entry.ops].sort(),
        source: entry.source,
      }))
      .sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0));
    return {
      slug: who,
      count: repos.length,
      repos,
    };
  }

  /**
   * Resolve a repository for a spoke against its per-spoke policy matrix and required `op`.
   * Default-deny (403): an explicit unauthorized repository NEVER falls back to the platform repo.
   * Another spoke's tenantContentRepos is hard-denied (403).
   */
  resolveSpokeRepo(slug, param, { op = 'read', defaultRepo = null } = {}) {
    if (!SPOKE_REPO_OPS.includes(op)) {
      throw new HttpError(400, `unknown spoke repository operation ${op}`);
    }
    const who = String(slug || '')
      .trim()
      .toLowerCase();
    const map = this.effectiveSpokeRepos(who, defaultRepo);
    const raw = String(param ?? '').trim();
    if (!raw) {
      const platform = this.spokePlatformRepo(defaultRepo);
      const hit = map.get(platform.toLowerCase());
      if (!hit) {
        throw new HttpError(
          403,
          `repository ${platform} is not on the spoke repository allowlist for ${who || 'this spoke'}`,
        );
      }
      if (!hit.ops.has(op)) {
        throw new HttpError(
          403,
          `spoke ${who || 'caller'} is not permitted to ${op} on repository ${hit.repo}`,
        );
      }
      return hit.repo;
    }
    const slash = raw.indexOf('/');
    const owner = slash >= 0 ? raw.slice(0, slash) : '';
    const name = slash >= 0 ? raw.slice(slash + 1) : raw;
    if (
      (slash >= 0 && (!OWNER_RE.test(owner) || owner === '.' || owner.includes('..'))) ||
      !REPO_NAME_RE.test(name) ||
      name === '.' ||
      name.includes('..') ||
      name.includes('*') ||
      name.includes('/')
    ) {
      throw new HttpError(400, 'repo must be a repository name or owner/name');
    }
    if (slash >= 0) {
      const candidate = `${owner}/${name}`;
      if (this.isOtherSpokeContentRepo(who, candidate)) {
        throw new HttpError(
          403,
          `repository ${candidate} is isolated to another spoke and not on the spoke allowlist`,
        );
      }
      const hit = map.get(candidate.toLowerCase());
      if (!hit) {
        throw new HttpError(
          403,
          `repository ${candidate} is not on the spoke repository allowlist`,
        );
      }
      if (!hit.ops.has(op)) {
        throw new HttpError(
          403,
          `spoke ${who || 'caller'} is not permitted to ${op} on repository ${hit.repo}`,
        );
      }
      return hit.repo;
    }
    const loweredName = name.toLowerCase();
    const matches = [...map.values()].filter((entry) => {
      const idx = entry.repo.indexOf('/');
      return idx >= 0 && entry.repo.slice(idx + 1).toLowerCase() === loweredName;
    });
    if (matches.length === 1) {
      if (!matches[0].ops.has(op)) {
        throw new HttpError(
          403,
          `spoke ${who || 'caller'} is not permitted to ${op} on repository ${matches[0].repo}`,
        );
      }
      return matches[0].repo;
    }
    throw new HttpError(403, `repository ${raw} is not on the spoke repository allowlist`);
  }

  /** Deprecated wrapper kept for existing callers/tests; delegates to resolveSpokeRepo. */
  resolveSpokeRead(param, defaultRepo, slug = null) {
    return this.resolveSpokeRepo(slug, param, { op: 'read', defaultRepo });
  }

  /** GitHub App plus either allowlist (or per-spoke repo policies). */
  requireReadable() {
    if (
      this.github &&
      (this.rules.length ||
        this.issueRules.length ||
        this.tenantContentRepos.size > 0 ||
        Object.keys(this.spokePolicies).length > 0)
    )
      return;
    throw new HttpError(
      503,
      'repository access is not configured (GitHub App and REPOS_ALLOWLIST or REPOS_ISSUE_ALLOWLIST required)',
    );
  }

  /** Issue create and platform reads. The general allowlist is not required. */
  requirePlatform() {
    if (!this.github || !this.issueRules.length) {
      throw new HttpError(
        503,
        'platform repository access is not configured (GitHub App and REPOS_ISSUE_ALLOWLIST required)',
      );
    }
  }

  /** Customer edges (REPOS_ISSUE_FROM other than hub) link each hub-caller issue to a support request. */
  get linksSupportRequest() {
    return this.cfg.issueFrom !== 'hub';
  }

  /**
   * A customer edge's fleet App cannot see a repository in another org (the platform
   * repo). Those calls go to the platform hub. The platform hub (issueFrom hub) and
   * this edge's own org stay on the local App. Pulls, comments, and merges are not
   * delegated: they stay on REPOS_ALLOWLIST and the local App.
   */
  shouldDelegate(fullName) {
    if (String(this.cfg.issueFrom || 'hub') === 'hub') return false;
    const owner = String(fullName || '').split('/')[0];
    return Boolean(owner && owner !== this.cfg.org);
  }

  platformClient() {
    if (this.platformHub) return this.platformHub.enabled === false ? null : this.platformHub;
    const url = this.cfg.platformHubUrl;
    const appId = this.github?.appId;
    const privateKeyPem = this.github?.privateKeyPem;
    if (!url || !appId || !privateKeyPem) return null;
    if (!this._platformHub) {
      this._platformHub = new PlatformHubClient({
        baseUrl: url,
        appId,
        privateKeyPem,
        fetchImpl: this.fetchImpl,
        now: this.now,
      });
    }
    return this._platformHub.enabled ? this._platformHub : null;
  }

  requireDelegate() {
    const hub = this.platformClient();
    if (!hub) {
      throw new HttpError(
        503,
        'platform repository calls go through the platform hub, and this edge cannot sign them (fleet GitHub App key is not configured)',
      );
    }
    return hub;
  }

  /**
   * docs_read / docs_list of the platform repo on a customer edge. The local fleet App
   * cannot see that repository (GitHub 404, reported as "no such file at that ref").
   * Returns the platform hub client when `fullName` is the issue-allowlist repo in another
   * org. The platform hub, a same-org repo, and any other docs repo stay null so the caller
   * reads them with the local App. A platform repo with no signing key is 503, not a local 404.
   */
  docsDelegate(fullName) {
    if (!this.shouldDelegate(fullName)) return null;
    let allowed;
    try {
      allowed = this.resolveIssue(fullName);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 403)) return null;
      throw err;
    }
    if (allowed !== fullName) return null;
    return this.requireDelegate();
  }

  cached(key, produce) {
    const hit = this.cache.get(key);
    if (hit && hit.exp > this.now()) return hit.value;
    return produce().then((value) => {
      this.cache.set(key, { value, exp: this.now() + this.cfg.cacheSeconds * 1000 });
      if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value);
      return value;
    });
  }

  async record(actor, repo, data) {
    try {
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'repo.read',
        actor,
        subject: repo,
        data,
      });
    } catch (err) {
      log.warn('repo.read audit failed', { repo, error: err.message });
    }
  }

  async recordWrite(actor, repo, data) {
    try {
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'repo.write',
        actor,
        subject: repo,
        data,
      });
    } catch (err) {
      log.warn('repo.write audit failed', { repo, error: err.message });
    }
  }

  /** GitHub 401/403 is a missing App permission, not the caller's scope. */
  async gh(promise) {
    try {
      return await promise;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const status = Number(err.status) || 0;
      const message = githubErrorDetail(err.message || 'GitHub request failed');
      if (status === 404) throw new HttpError(404, message);
      if (status === 401 || status === 403) {
        const app = githubAppSlugHint(this.cfg.githubAppSlug);
        throw new HttpError(
          502,
          `GitHub refused the call (${status}). The ${app} App installation is missing a permission. ${message}`,
        );
      }
      if (status >= 400 && status < 500) throw new HttpError(status, message);
      throw new HttpError(502, message);
    }
  }

  redactBody(text, cap = MAX_PR_BODY_CHARS) {
    const red = redactSecrets(String(text || '').slice(0, cap));
    return red;
  }

  /** Non-secret hub GitHub metadata for Pulse Admin (fleet repo, platform repo, issueFrom, adopt workflow). */
  hubContext() {
    const fleetRepo = this.validFleetRepo();
    const firstIssueRule = this.issueRules.find(
      (r) => r.owner && r.pattern && !r.pattern.includes('*'),
    );
    const platformRepo = firstIssueRule
      ? `${firstIssueRule.owner}/${firstIssueRule.pattern}`
      : null;
    const issueFrom = deploymentPublicSlug(this.cfg);
    const adopt = this.releaseAdoptContext(fleetRepo);
    return {
      fleetRepo,
      fleetUrl: fleetRepo ? `https://github.com/${fleetRepo}` : null,
      platformRepo,
      platformUrl: platformRepo ? `https://github.com/${platformRepo}` : null,
      issueFrom,
      adoptWorkflow: adopt,
    };
  }

  validFleetRepo() {
    const rawFleet = String(this.cfg.fleet?.repo || '').trim();
    const slash = rawFleet.indexOf('/');
    if (slash <= 0 || slash !== rawFleet.lastIndexOf('/')) return null;
    const owner = rawFleet.slice(0, slash);
    const name = rawFleet.slice(slash + 1);
    if (!OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name.includes('*')) return null;
    return `${owner}/${name}`;
  }

  validFleetBaseBranch() {
    const ref = String(this.cfg.fleet?.base || 'main').trim() || 'main';
    return isValidGitBranchName(ref) ? ref : null;
  }

  explicitAdoptWorkflowEntry(fleetRepo) {
    return (
      this.workflowRules.find(
        (w) =>
          w.workflow.toLowerCase() === 'adopt-release.yml' &&
          (!fleetRepo || w.repo.toLowerCase() === fleetRepo.toLowerCase()),
      ) ||
      this.workflowRules.find((w) => w.workflow.toLowerCase() === 'adopt-release.yml') ||
      null
    );
  }

  implicitReleaseAdoptAvailable(fleetRepo) {
    if (this.cfg.releaseAdoptImplicit === false) return false;
    if (!this.github || !this.enabled) return false;
    if (!fleetRepo || fleetRepo !== this.validFleetRepo() || !this.allowed(fleetRepo)) return false;
    return Boolean(this.validFleetBaseBranch());
  }

  releaseAdoptContext(fleetRepo) {
    if (!this.github || !this.enabled) {
      return {
        configured: false,
        repo: fleetRepo,
        workflow: 'adopt-release.yml',
        ref: this.validFleetBaseBranch() || 'main',
        allowedInputs: [],
        source: null,
        unavailableReason: fleetRepo ? 'no-github' : 'no-fleet',
      };
    }
    const adoptEntry = this.explicitAdoptWorkflowEntry(fleetRepo);
    if (adoptEntry) {
      try {
        const repo = this.resolve(adoptEntry.repo);
        return {
          configured: true,
          repo,
          workflow: adoptEntry.workflow,
          ref: adoptEntry.ref,
          allowedInputs: [...adoptEntry.allowedInputs],
          source: 'allowlist',
        };
      } catch {
        // An explicit entry whose repository is not on REPOS_ALLOWLIST is not dispatchable.
      }
    }
    if (this.implicitReleaseAdoptAvailable(fleetRepo)) {
      return {
        configured: true,
        repo: fleetRepo,
        workflow: 'adopt-release.yml',
        ref: this.validFleetBaseBranch(),
        allowedInputs: ['version', 'digest', 'downgrade'],
        source: 'implicit',
      };
    }
    let unavailableReason = 'not-configured';
    if (!fleetRepo) unavailableReason = 'no-fleet';
    else if (!this.github || !this.enabled) unavailableReason = 'no-github';
    else if (this.cfg.releaseAdoptImplicit === false) unavailableReason = 'disabled';
    else if (!this.allowed(fleetRepo) || !this.validFleetBaseBranch()) {
      unavailableReason = 'not-configured';
    }
    return {
      configured: false,
      repo: fleetRepo,
      workflow: 'adopt-release.yml',
      ref: this.validFleetBaseBranch() || 'main',
      allowedInputs: [],
      source: null,
      unavailableReason,
    };
  }

  /** Allowlisted repositories the App installation can reach (and the allowlist itself). */
  async list({ actor }) {
    this.requireEnabled();
    const out = await this.cached('list', async () => {
      const all = await this.github.installationRepositories();
      const repos = all
        .filter((r) => this.allowed(r.fullName))
        .map((r) => ({
          repo: r.fullName,
          name: r.name,
          description: r.description,
          defaultBranch: r.defaultBranch,
          private: r.private,
          url: r.url,
          pushedAt: r.pushedAt,
        }))
        .sort((a, b) => (a.repo < b.repo ? -1 : 1));
      return {
        org: this.cfg.org || null,
        allowlist: this.rules.map((r) => `${r.owner}/${r.pattern}`),
        count: repos.length,
        repos,
        hubContext: this.hubContext(),
      };
    });
    await this.record(actor, '*', { op: 'list', count: out.count });
    return out;
  }

  async _fetchTree({ repo: r, path, ref, actor }) {
    const dir = validateDirPath(path);
    const gitRef = validateRef(ref);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().tree({ repo: r, path: dir, ref: gitRef });
      await this.record(actor, r, {
        op: 'tree',
        path: dir,
        ref: gitRef,
        count: out.count,
        via: 'platform-hub',
      });
      return out;
    }
    const out = await this.cached(`tree|${r}|${gitRef}|${dir}`, async () => {
      const entries = await this.github.listDirectory(r, dir, gitRef);
      if (!entries) throw new HttpError(404, 'no such directory at that ref');
      const list = entries
        .map((e) => ({ name: e.name, path: e.path, type: e.type, size: e.size, sha: e.sha }))
        .sort((a, b) =>
          a.type !== b.type ? (a.type === 'dir' ? -1 : 1) : a.path < b.path ? -1 : 1,
        );
      return { repo: r, path: dir, ref: gitRef, count: list.length, entries: list };
    });
    await this.record(actor, r, { op: 'tree', path: dir, ref: gitRef, count: out.count });
    return out;
  }

  async tree({ repo, path, ref, actor }) {
    this.requireReadable();
    const { repo: r } = this.resolveReadable(repo);
    return this._fetchTree({ repo: r, path, ref, actor });
  }

  async readSpokeTree({ slug, repo, path, ref, actor, defaultRepo = null }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    if (!this.shouldDelegate(r)) this.requireReadable();
    return this._fetchTree({ repo: r, path, ref, actor });
  }

  async _fetchFile({ repo: r, path, ref, actor }) {
    const p = validateFilePath(path);
    const gitRef = validateRef(ref);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().file({ repo: r, path: p, ref: gitRef });
      await this.record(actor, r, {
        op: 'file',
        path: p,
        ref: gitRef,
        size: out.size,
        redactions: out.redactions,
        via: 'platform-hub',
      });
      return out;
    }
    const out = await this.cached(`file|${r}|${gitRef}|${p}`, async () => {
      const entry = await this.github.contentsEntry(r, p, gitRef);
      if (!entry) throw new HttpError(404, 'no such file at that ref');
      if (Array.isArray(entry)) throw new HttpError(400, `${p} is a directory (use /tree)`);
      if (entry.type === 'submodule' || entry.type === 'symlink')
        throw new HttpError(415, `${p} is a ${entry.type}, not a file`);
      const size = Number(entry.size) || 0;
      if (size > this.cfg.maxFileBytes)
        throw new HttpError(
          413,
          `${p} is ${size} bytes; the cap is ${this.cfg.maxFileBytes} (read a narrower file or search instead)`,
        );
      if (entry.encoding !== 'base64' || typeof entry.content !== 'string')
        throw new HttpError(502, 'GitHub returned no inline content for the file');
      const buf = Buffer.from(entry.content, 'base64');
      if (!looksLikeText(buf)) throw new HttpError(415, `${p} is not a text file`);
      const red = redactSecrets(buf.toString('utf8'));
      return {
        repo: r,
        path: p,
        ref: gitRef,
        sha: entry.sha,
        size: buf.length,
        redactions: red.total,
        redactedRules: red.redactions,
        text: red.text,
        url: entry.html_url || null,
      };
    });
    await this.record(actor, r, {
      op: 'file',
      path: p,
      ref: gitRef,
      size: out.size,
      redactions: out.redactions,
    });
    return out;
  }

  async file({ repo, path, ref, actor }) {
    this.requireReadable();
    const { repo: r } = this.resolveReadable(repo);
    return this._fetchFile({ repo: r, path, ref, actor });
  }

  async readSpokeFile({ slug, repo, path, ref, actor, defaultRepo = null }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    if (!this.shouldDelegate(r)) this.requireReadable();
    return this._fetchFile({ repo: r, path, ref, actor });
  }

  async _fetchSearch({ repo: r, q, kind, page, perPage, actor, restricted }) {
    const query = validateQuery(q);
    const searchKind = validateSearchKind(kind);
    if (restricted && searchKind !== 'code') {
      throw new HttpError(
        403,
        'platform repository search is code only; open issues are the issue list',
      );
    }
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().search({
        repo: r,
        q: query,
        kind: searchKind,
        page,
        per_page: perPage,
      });
      await this.record(actor, r, {
        op: 'search',
        q: query,
        kind: searchKind,
        page: out.page,
        total: out.total,
        redactions: out.redactions,
        via: 'platform-hub',
      });
      return out;
    }
    const pg = validatePage(page, 10);
    const per = validatePerPage(
      perPage,
      searchKind === 'issues' ? 30 : this.cfg.searchPerPage,
      100,
    );
    const out = await this.cached(`search|${r}|${searchKind}|${pg}|${per}|${query}`, async () => {
      if (searchKind === 'issues') {
        const res = await this.gh(this.github.searchIssues(r, query, { perPage: per, page: pg }));
        let redactions = 0;
        const items = res.items.map((it) => {
          const red = this.redactBody(it.body);
          redactions += red.total;
          return { ...it, body: red.text };
        });
        return {
          repo: r,
          q: query,
          kind: searchKind,
          page: res.page,
          perPage: res.perPage,
          total: res.total,
          incomplete: res.incomplete,
          count: items.length,
          hasNext: pg * per < res.total,
          redactions,
          items,
        };
      }
      const res = await this.gh(this.github.searchCode(r, query, { perPage: per, page: pg }));
      let redactions = 0;
      const items = res.items.map((it) => {
        const fragments = (it.textMatches || []).map((m) => {
          const red = redactSecrets(m.fragment);
          redactions += red.total;
          return red.text.slice(0, 600);
        });
        return {
          path: it.path,
          name: it.name,
          sha: it.sha,
          url: it.url,
          score: it.score,
          fragments,
        };
      });
      return {
        repo: r,
        q: query,
        kind: searchKind,
        page: res.page,
        perPage: res.perPage,
        total: res.total,
        incomplete: res.incomplete,
        count: items.length,
        hasNext: pg * per < res.total,
        redactions,
        items,
      };
    });
    await this.record(actor, r, {
      op: 'search',
      q: query,
      kind: searchKind,
      page: pg,
      total: out.total,
      redactions: out.redactions,
    });
    return out;
  }

  async search({ repo, q, kind, page, perPage, actor, forcePlatform = false }) {
    this.requireReadable();
    const { repo: r, platformOnly } = this.resolveReadable(repo);
    return this._fetchSearch({
      repo: r,
      q,
      kind,
      page,
      perPage,
      actor,
      restricted: forcePlatform || platformOnly,
    });
  }

  async readSpokeSearch({ slug, repo, q, page, perPage, actor, defaultRepo = null }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    if (!this.shouldDelegate(r)) this.requireReadable();
    return this._fetchSearch({
      repo: r,
      q,
      kind: 'code',
      page,
      perPage,
      actor,
      restricted: true,
    });
  }

  async _fetchPulls({
    repo: r,
    state,
    page,
    perPage,
    head,
    base,
    sort,
    direction,
    actor,
    op = 'pulls',
  }) {
    const st = validatePullState(state);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, this.cfg.pullsPerPage);
    const headFilter = validateHeadFilter(head);
    const baseFilter = validateBaseFilter(base);
    const sortBy = validatePullSort(sort);
    const dir = validateDirection(direction);
    const out = await this.cached(
      `pulls|${r}|${st}|${pg}|${per}|${headFilter}|${baseFilter}|${sortBy}|${dir}`,
      async () => {
        const list = await this.gh(
          this.github.listPullRequests(r, {
            state: st,
            perPage: per,
            page: pg,
            head: headFilter || undefined,
            base: baseFilter || undefined,
            sort: sortBy,
            direction: dir,
          }),
        );
        let redactions = 0;
        const pulls = list.map((pr) => {
          const red = this.redactBody(pr.body);
          redactions += red.total;
          return { ...pr, body: red.text };
        });
        return {
          repo: r,
          state: st,
          page: pg,
          perPage: per,
          sort: sortBy,
          direction: dir,
          head: headFilter || null,
          base: baseFilter || null,
          count: pulls.length,
          hasNext: pulls.length === per,
          redactions,
          pulls,
        };
      },
    );
    await this.record(actor, r, {
      op,
      state: st,
      page: pg,
      perPage: per,
      head: headFilter || null,
      base: baseFilter || null,
      sort: sortBy,
      count: out.count,
      redactions: out.redactions,
    });
    return out;
  }

  async pulls({ repo, state, page, perPage, head, base, sort, direction, actor }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    return this._fetchPulls({
      repo: r,
      state,
      page,
      perPage,
      head,
      base,
      sort,
      direction,
      actor,
      op: 'pulls',
    });
  }

  async readSpokePulls({
    slug,
    repo,
    state,
    page,
    perPage,
    head,
    base,
    sort,
    direction,
    actor,
    defaultRepo = null,
  }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    this.requireReadable();
    return this._fetchPulls({
      repo: r,
      state,
      page,
      perPage,
      head,
      base,
      sort,
      direction,
      actor,
      op: 'spoke-pulls',
    });
  }

  /**
   * Open pull requests across every allowlisted repository the App reaches (or one `repo`), each
   * classified for the hub project sweep: bucket, stale, superseded candidate, merge class, who can
   * merge it, and a suggested next step. Read-only. Bodies are not returned. With detail off, only
   * the list fields are used (no mergeable state, checks, reviews, or class).
   */
  async pullsOverview({ staleDays, detail, repo, actor }) {
    this.requireEnabled();
    let stale;
    try {
      stale = validateStaleDays(staleDays);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    const withDetail = !(detail === false || detail === 'false' || detail === '0');
    const only = repo == null || repo === '' ? null : this.resolve(repo);
    const key = `pulls-overview|${only || '*'}|${stale}|${withDetail}`;
    const out = await this.cached(key, async () => {
      const nowMs = this.now();
      let targets;
      if (only) {
        targets = [only];
      } else {
        const installed = await this.gh(this.github.installationRepositories());
        targets = installed
          .map((r) => r.fullName)
          .filter((name) => this.allowed(name))
          .sort();
      }
      const repoRows = [];
      const listed = [];
      let truncated = false;
      for (const r of targets) {
        let count = 0;
        let repoTruncated = false;
        for (let page = 1; page <= OVERVIEW_PAGES_PER_REPO; page++) {
          const batch = await this.gh(
            this.github.listPullRequests(r, {
              state: 'open',
              perPage: 100,
              page,
              sort: 'created',
              direction: 'asc',
            }),
          );
          for (const pr of batch) {
            if (listed.length >= OVERVIEW_MAX_PULLS) {
              truncated = true;
              repoTruncated = true;
              break;
            }
            listed.push({ repo: r, pr });
            count += 1;
          }
          if (truncated || batch.length < 100) break;
          if (page === OVERVIEW_PAGES_PER_REPO) repoTruncated = true;
        }
        repoRows.push({ repo: r, open: count, truncated: repoTruncated });
        if (truncated) break;
      }

      const superseded = new Map();
      for (const r of targets) {
        const pulls = listed.filter((row) => row.repo === r).map((row) => row.pr);
        for (const [n, hit] of supersededCandidates(r, pulls)) superseded.set(`${r}#${n}`, hit);
      }

      let policy = null;
      let policyError = null;
      let reviewerLogins = [];
      if (withDetail) {
        try {
          policy = await this.mergePolicy();
        } catch (err) {
          policyError = String(err.message || err).slice(0, 200);
        }
        reviewerLogins = await this.reviewerLogins();
      }
      const humanLogins = this.cfg.mergeHumanLogins || [];
      let detailSkipped = 0;
      const rows = await mapLimit(listed, 6, async ({ repo: r, pr }, i) => {
        const base = {
          repo: r,
          number: pr.number,
          title: String(pr.title || '').slice(0, 200),
          author: pr.author,
          url: pr.url,
          draft: Boolean(pr.draft),
          headRef: pr.headRef,
          headSha: pr.headSha || null,
          baseRef: pr.baseRef,
          labels: pr.labels || [],
          createdAt: pr.createdAt,
          updatedAt: pr.updatedAt,
          ageDays: daysSince(pr.createdAt, nowMs),
          idleDays: daysSince(pr.updatedAt, nowMs),
        };
        let mergeable = pr.mergeable;
        let mergeableState = pr.mergeableState || 'unknown';
        let checks = null;
        let mergeClass = null;
        let colour = null;
        let approvals = null;
        let detailError = null;
        if (withDetail && i < OVERVIEW_MAX_DETAIL) {
          try {
            const full = await this.gh(this.github.pullRequest(r, pr.number));
            mergeable = full.mergeable;
            mergeableState = full.mergeableState || 'unknown';
            const headSha = full.headSha || pr.headSha;
            if (headSha) base.headSha = headSha;
            const read = headSha
              ? await this.readChecks(r, headSha)
              : { pending: 0, failed: 0, total: 0 };
            checks = {
              failed: read.failed,
              pending: read.pending,
              total: read.total,
              ...(read.unavailable
                ? {
                    unavailable: read.unavailable,
                    missing: read.missing,
                    ...(Array.isArray(read.missingPermissions) && read.missingPermissions.length
                      ? { missingPermissions: read.missingPermissions }
                      : {}),
                  }
                : {}),
            };
            const reviews = await this.gh(
              this.github.listPullRequestReviews(r, pr.number, { perPage: 100, page: 1 }),
            );
            approvals = approvalsOf(reviews, pr.author, { reviewerLogins, humanLogins });
            if (policy) {
              const files = await this.gh(this.github.pullRequestFiles(r, pr.number));
              ({ mergeClass, colour } = await colourWithLift({
                github: this.github,
                repo: r,
                number: pr.number,
                headSha,
                files,
                policy,
              }));
            }
          } catch (err) {
            detailError = String(err.message || err).slice(0, 200);
          }
        } else if (withDetail) {
          detailSkipped += 1;
        }
        const bucket = pullBucket({ draft: base.draft, mergeable, mergeableState, checks });
        const hit = superseded.get(`${r}#${pr.number}`) || null;
        const isStale = base.idleDays != null && base.idleDays >= stale;
        const mergePath = mergePathOf({ bucket, mergeClass, approvals });
        return {
          ...base,
          bucket,
          stale: isStale,
          mergeableState,
          checks,
          mergeClass,
          colour,
          approvals,
          mergePath,
          supersededBy: hit ? hit.by : null,
          supersededReason: hit ? hit.reason : null,
          suggest: suggestFor({
            bucket,
            stale: isStale,
            supersededBy: hit ? hit.by : null,
            mergePath,
          }),
          ...(detailError ? { detailError } : {}),
        };
      });
      return {
        generatedAt: new Date(nowMs).toISOString(),
        staleDays: stale,
        detail: withDetail,
        repos: repoRows,
        counts: overviewCounts(rows),
        truncated,
        detailSkipped,
        policyError,
        pulls: rows,
      };
    });
    await this.record(actor, only || '*', {
      op: 'pulls-overview',
      staleDays: stale,
      detail: withDetail,
      repos: out.repos.length,
      pulls: out.pulls.length,
      truncated: out.truncated,
    });
    return out;
  }

  /**
   * Check runs plus commit statuses. A 401/403 is CI unavailable, not an empty
   * successful list. `missing` names which read was refused (`checks`, `statuses`).
   * Any other error still throws.
   */
  async readChecks(repo, sha) {
    try {
      return await this.github.commitChecks(repo, sha);
    } catch (err) {
      const status = Number(err?.status) || 0;
      if (err?.permission || status === 401 || status === 403) {
        const missing = Array.isArray(err.missing)
          ? err.missing.filter((name) => name === 'checks' || name === 'statuses')
          : [];
        const missingPermissions = Array.isArray(err.missingPermissions)
          ? err.missingPermissions
          : [];
        log.warn('commit checks unavailable', { repo, status, missing, missingPermissions });
        return {
          pending: 0,
          failed: 0,
          total: 0,
          names: [],
          unavailable: 'permission',
          missing,
          ...(missingPermissions.length ? { missingPermissions } : {}),
          ...(err.partial ? { partial: err.partial } : {}),
          httpStatus: status || null,
        };
      }
      try {
        return await this.gh(Promise.reject(err));
      } catch (wrapped) {
        if (Array.isArray(err.missingPermissions) && err.missingPermissions.length) {
          wrapped.missingPermissions = err.missingPermissions;
        }
        throw wrapped;
      }
    }
  }

  /**
   * Attach `checks.diagnostic` after a head-SHA check read. Annotation fetches
   * run only for failed check runs that have no title or summary, at most 5
   * per pull, and never on a healthy head.
   */
  async attachCheckDiagnostic(repo, checks) {
    const annotations = {};
    const annotationReadErrors = {};
    const outcomes = Array.isArray(checks?.outcomes) ? checks.outcomes : [];
    const ids = [];
    for (const outcome of outcomes) {
      if (outcome?.kind !== 'check') continue;
      if (['success', 'neutral', 'skipped', 'pending'].includes(outcome.state)) continue;
      const title = typeof outcome.title === 'string' ? outcome.title.trim() : '';
      const summary = typeof outcome.summary === 'string' ? outcome.summary.trim() : '';
      if (title || summary) continue;
      if (outcome.id == null || outcome.id === '') continue;
      ids.push(String(outcome.id));
      if (ids.length >= 5) break;
    }
    for (const id of ids) {
      try {
        if (typeof this.github.checkRunAnnotations !== 'function') {
          const err = new Error('checkRunAnnotations unavailable');
          err.status = 0;
          throw err;
        }
        annotations[id] = await this.github.checkRunAnnotations(repo, id);
      } catch (err) {
        annotations[id] = null;
        annotationReadErrors[id] = { status: Number(err?.status) || null };
      }
    }
    return {
      ...checks,
      diagnostic: buildCheckFailureDiagnostic({ checks, annotations, annotationReadErrors }),
    };
  }

  async pull({ repo, number, actor, spoke = false, slug = null, defaultRepo = null }) {
    const n = validateNumber(number);
    let r;
    if (spoke) {
      r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().spokePull(n, { repo: r });
        await this.record(actor, r, {
          op: 'pull',
          number: n,
          state: out.state,
          headSha: out.headSha,
          via: 'platform-hub',
        });
        return out;
      }
      this.requireReadable();
    } else {
      this.requireEnabled();
      r = this.resolve(repo);
    }
    const pr = await this.gh(this.github.pullRequest(r, n));
    const red = this.redactBody(pr.body);
    let checks = { pending: 0, failed: 0, total: 0, names: [] };
    if (pr.headSha) {
      try {
        checks = await this.readChecks(r, pr.headSha);
      } catch (err) {
        log.warn('commit checks lookup failed', {
          repo: r,
          number: n,
          error: err?.name || err?.constructor?.name || 'Error',
        });
        const missingPermissions = Array.isArray(err?.missingPermissions)
          ? err.missingPermissions
          : [];
        checks = {
          pending: 0,
          failed: 0,
          total: 0,
          names: [],
          unavailable: 'error',
          ...(missingPermissions.length ? { missingPermissions } : {}),
        };
      }
      checks = await this.attachCheckDiagnostic(r, checks);
    }
    let reviews = [];
    try {
      reviews = await this.github.listPullRequestReviews(r, n, { perPage: 100, page: 1 });
    } catch (err) {
      log.warn('pull reviews lookup failed', { repo: r, number: n, error: err.message });
    }
    const reviewRows = reviews.map((rv) => ({ ...rv, body: this.redactBody(rv.body).text }));
    const out = {
      repo: r,
      ...pr,
      body: red.text,
      redactions: red.total,
      checks,
      reviews: reviewRows,
    };
    await this.record(actor, r, {
      op: 'pull',
      number: n,
      state: pr.state,
      draft: pr.draft,
      merged: pr.merged,
      headSha: pr.headSha,
      checks: checks.unavailable ? `unavailable:${checks.unavailable}` : checks.total,
      reviews: reviewRows.length,
      redactions: red.total,
      ...(checks.diagnostic
        ? {
            diagnostic: {
              blockReason: checks.diagnostic.blockReason,
              failures: checks.diagnostic.failures.length,
              accessError: checks.diagnostic.accessError?.code || null,
            },
          }
        : {}),
    });
    return out;
  }

  async pullFiles({
    repo,
    number,
    headSha,
    page,
    perPage,
    patchOffset,
    patchLimit,
    actor,
    spoke = false,
    slug = null,
    defaultRepo = null,
  }) {
    const n = validateNumber(number);
    let r;
    if (spoke) {
      r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
      this.requireReadable();
    } else {
      this.requireEnabled();
      r = this.resolve(repo);
    }
    const liveHeadSha = await this.assertOptionalHeadSha(r, n, headSha);
    const pg = validatePage(page, 30);
    const per = validatePerPage(perPage, 30);
    const pOffset = parseOptionalOffset(patchOffset);
    const pLimit = parseDiffLimit(patchLimit, 32 * 1024);
    const res = await this.gh(this.github.pullRequestFilesPage(r, n, { perPage: per, page: pg }));
    let redactions = 0;
    let patchesTruncated = false;
    // GitHub sends no patch for a binary file, an oversized patch, or a change with no content.
    const omittedFiles = [];
    const files = res.files.map((f) => {
      if (!f.patch) {
        omittedFiles.push(f.filename);
        return f;
      }
      const red = redactSecrets(f.patch);
      redactions += red.total;
      // Same cursor contract as paginateRedactedDiff: UTF-8 bytes, never splitting a character.
      const buf = Buffer.from(red.text, 'utf8');
      const from = utf8BoundaryAtOrBefore(buf, pOffset);
      const window = utf8Window(buf, from, from + pLimit);
      const patchTruncated = window.end < buf.length;
      if (patchTruncated) patchesTruncated = true;
      return {
        ...f,
        patch: window.text,
        patchOffset: window.start,
        patchReturnedBytes: window.end - window.start,
        patchTotalBytes: buf.length,
        patchTruncated,
        patchNextOffset: patchTruncated ? window.end : null,
      };
    });
    await this.record(actor, r, {
      op: 'pull-files',
      number: n,
      page: pg,
      count: files.length,
      redactions,
      ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
    });
    const hasNext = files.length === per;
    const paginationComplete = !hasNext && !patchesTruncated;
    return {
      repo: r,
      number: n,
      ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
      page: res.page,
      perPage: res.perPage,
      count: files.length,
      hasNext,
      patchCursorUnit: DIFF_CURSOR_UNIT,
      // paginationComplete, complete, and omittedFiles describe this file page only. Nothing here
      // carries over from an earlier page, so a caller that reads several file pages checks
      // omittedFiles and patchTruncated on every page; complete true on the last page does not
      // say that earlier pages had no omitted file.
      // No later file page and no patch with bytes left to read on this page.
      paginationComplete,
      // Also false when a file listed on this page carries no patch at all (see omittedFiles).
      complete: paginationComplete && omittedFiles.length === 0,
      omittedFiles,
      redactions,
      files,
    };
  }

  async assertOptionalHeadSha(repo, number, expectedHeadSha) {
    const raw = expectedHeadSha == null ? '' : String(expectedHeadSha).trim();
    if (raw && !SHA_RE.test(raw)) {
      throw new HttpError(400, 'headSha must be a 40-hex commit SHA');
    }
    const want = raw ? raw.toLowerCase() : null;
    if (typeof this.github?.pullRequest !== 'function') {
      return want;
    }
    const pr = await this.gh(this.github.pullRequest(repo, number));
    const live = pr?.headSha ? String(pr.headSha).toLowerCase() : null;
    if (want && (!live || live !== want)) {
      throw new HttpError(
        409,
        `pull request ${repo}#${number} head_sha moved from ${want} to ${live || 'unknown'}`,
        {
          stale: true,
          expectedHeadSha: want,
          actualHeadSha: live,
        },
      );
    }
    return live;
  }

  async pullDiff({
    repo,
    number,
    headSha,
    page,
    offset,
    limit,
    actor,
    spoke = false,
    slug = null,
    defaultRepo = null,
  }) {
    const n = validateNumber(number);
    let r;
    if (spoke) {
      r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().spokePullDiff(n, { repo: r });
        await this.record(actor, r, {
          op: 'pull-diff',
          number: n,
          via: 'platform-hub',
        });
        return out;
      }
      this.requireReadable();
    } else {
      this.requireEnabled();
      r = this.resolve(repo);
    }
    const liveHeadSha = await this.assertOptionalHeadSha(r, n, headSha);
    const hasPagination = page != null || offset != null || limit != null;
    let rawDiff;
    if (typeof this.github.pullRequestDiffPaginated === 'function') {
      rawDiff = await this.gh(this.github.pullRequestDiffPaginated(r, n));
    } else {
      const cap = 200 * 1024;
      const text = await this.gh(this.github.pullRequestDiff(r, n, cap));
      rawDiff = {
        text,
        totalBytes: text.length,
        hardTruncated: false,
        assembledFromFiles: false,
        omittedFiles: [],
      };
    }
    const paged = paginateRedactedDiff(rawDiff.text, {
      page,
      offset,
      limit,
      hardTruncated: rawDiff.hardTruncated,
      assembledFromFiles: rawDiff.assembledFromFiles,
      omittedFiles: rawDiff.omittedFiles,
    });
    await this.record(actor, r, {
      op: 'pull-diff',
      number: n,
      bytes: paged.returnedBytes,
      totalBytes: paged.totalBytes,
      page: paged.page,
      offset: paged.offset,
      redactions: paged.redactions,
      ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
    });
    // Preserve backward-compatible shape while exposing complete pagination metadata.
    const diff =
      !hasPagination && paged.hasNext
        ? `${paged.diff}\n... [diff truncated at ${paged.limit} bytes; fetch nextOffset=${paged.nextOffset} or page=${paged.nextPage} for the complete diff]\n`
        : paged.diff;
    return {
      repo: r,
      number: n,
      ...(liveHeadSha ? { headSha: liveHeadSha } : {}),
      ...paged,
      diff,
    };
  }

  async pullComments({
    repo,
    number,
    page,
    perPage,
    actor,
    spoke = false,
    slug = null,
    defaultRepo = null,
  }) {
    const n = validateNumber(number);
    let r;
    if (spoke) {
      r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().spokeComments(n, {
          repo: r,
          page: validatePage(page),
          per_page: validatePerPage(perPage, 100),
        });
        await this.record(actor, r, {
          op: 'pull-comments',
          number: n,
          via: 'platform-hub',
        });
        return out;
      }
      this.requireReadable();
    } else {
      this.requireEnabled();
      r = this.resolve(repo);
    }
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 100);
    const [issueComments, reviewComments] = await Promise.all([
      this.gh(this.github.listIssueComments(r, n, { perPage: per, page: pg })),
      this.gh(this.github.listReviewComments(r, n, { perPage: per, page: pg })),
    ]);
    const redactList = (rows) => {
      let redactions = 0;
      const comments = rows.map((c) => {
        const red = this.redactBody(c.body);
        redactions += red.total;
        return { ...c, body: red.text };
      });
      return { comments, redactions };
    };
    const issues = redactList(issueComments);
    const reviews = redactList(reviewComments);
    await this.record(actor, r, {
      op: 'pull-comments',
      number: n,
      page: pg,
      issueComments: issues.comments.length,
      reviewComments: reviews.comments.length,
      redactions: issues.redactions + reviews.redactions,
    });
    return {
      repo: r,
      number: n,
      page: pg,
      perPage: per,
      redactions: issues.redactions + reviews.redactions,
      issueComments: issues.comments,
      reviewComments: reviews.comments,
    };
  }

  async pullReviews({ repo, number, page, perPage, actor }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const pg = validatePage(page, 10);
    const per = validatePerPage(perPage, 100);
    const rows = await this.gh(
      this.github.listPullRequestReviews(r, n, { perPage: per, page: pg }),
    );
    let redactions = 0;
    const reviews = rows.map((rv) => {
      const red = this.redactBody(rv.body);
      redactions += red.total;
      return { ...rv, body: red.text };
    });
    await this.record(actor, r, {
      op: 'pull-reviews',
      number: n,
      page: pg,
      count: reviews.length,
      redactions,
    });
    return {
      repo: r,
      number: n,
      page: pg,
      perPage: per,
      count: reviews.length,
      hasNext: reviews.length === per,
      redactions,
      reviews,
    };
  }

  async issues({
    repo,
    state,
    page,
    perPage,
    cursor = null,
    actor,
    forcePlatform = false,
    from = null,
    affects = null,
    label = null,
  }) {
    this.requireReadable();
    const { repo: r, platformOnly } = this.resolveReadable(repo);
    const restricted = forcePlatform || platformOnly;
    if (
      restricted &&
      state != null &&
      state !== '' &&
      String(state).trim().toLowerCase() !== 'open'
    ) {
      throw new HttpError(403, 'the platform repo lists open issues only');
    }
    const singleLabel = label == null ? '' : String(label).trim();
    if (singleLabel) {
      if (!LABEL_RE.test(singleLabel)) {
        throw new HttpError(400, 'label is invalid');
      }
      if (restricted && singleLabel !== TESTBED_VERIFY_LABEL) {
        throw new HttpError(
          403,
          `platform repository issue queries only permit label ${TESTBED_VERIFY_LABEL}`,
        );
      }
    }
    let rawCursor = '';
    if (cursor != null && cursor !== '') {
      if (typeof cursor !== 'string') {
        throw new HttpError(400, 'invalid cursor');
      }
      rawCursor = cursor;
    }
    const fromId = from != null && from !== '' ? this.callerId(from) : '';
    const affectsId = affects != null && affects !== '' ? this.callerId(affects) : '';
    const wanted = this.coordinationLabels(from, affects);
    const listLabels =
      singleLabel && !wanted.includes(singleLabel) ? [...wanted, singleLabel] : wanted;
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 30);
    if (rawCursor && page != null && page !== '' && pg !== 1) {
      throw new HttpError(400, 'cannot combine cursor with page > 1');
    }
    if (this.shouldDelegate(r)) {
      const query = { repo: r, state: 'open', per_page: per, owner: this.cfg.issueFrom };
      if (rawCursor) {
        if (!fromId && !affectsId) {
          throw new HttpError(400, 'cursor requires a from or affects filter');
        }
        decodeNeutralListCursor(rawCursor);
        query.cursor = rawCursor;
      } else {
        query.page = pg;
      }
      if (fromId) query.from = fromId;
      if (affectsId) query.affects = affectsId;
      if (singleLabel) query.label = singleLabel;
      const out = await this.requireDelegate().issues(query);
      await this.record(actor, r, {
        op: 'issues',
        state: 'open',
        page: out.page,
        count: out.count,
        via: 'platform-hub',
        ...(listLabels.length ? { labels: listLabels } : {}),
      });
      return out;
    }
    const st = restricted ? 'open' : validatePullState(state);
    if ((fromId || affectsId) && this.issueCallerLinks) {
      const filterHash = neutralListFilterHash({
        repo: r,
        state: st,
        restricted,
        from: fromId,
        affects: affectsId,
        label: singleLabel,
      });
      const parsedCursor = rawCursor ? parseNeutralListCursor(rawCursor, filterHash) : null;
      let fromLinkedNums = fromId ? new Set() : null;
      let affectsLinkedNums = affectsId ? new Set() : null;
      try {
        if (fromId) {
          fromLinkedNums = new Set(
            await this.issueCallerLinks.issuesForCaller(r, fromId, { relation: 'from' }),
          );
        }
        if (affectsId) {
          affectsLinkedNums = new Set(
            await this.issueCallerLinks.issuesForCaller(r, affectsId, { relation: 'affects' }),
          );
        }
      } catch (err) {
        log.warn('issue caller link list lookup failed; failing closed', {
          repo: r,
          from: fromId || null,
          affects: affectsId || null,
          error: err.message,
        });
        throw new HttpError(
          503,
          'issue caller link store unavailable; cannot evaluate filtered issue list',
        );
      }
      const needNeutralFetch = Boolean(
        (fromLinkedNums && fromLinkedNums.size > 0) ||
          (affectsLinkedNums && affectsLinkedNums.size > 0),
      );
      const legacyLabelsLower = listLabels.map((lbl) => String(lbl).trim().toLowerCase());
      const singleLabelLower = singleLabel ? singleLabel.toLowerCase() : '';
      const streamL = {
        kind: 'legacy',
        labels: listLabels,
        page: parsedCursor ? parsedCursor.lp : 1,
        offset: parsedCursor ? parsedCursor.lo : 0,
        done: parsedCursor ? parsedCursor.ld === 1 : false,
        capped: parsedCursor ? parsedCursor.lc === 1 : false,
        buf: null,
        hasMorePages: true,
        pagesFetched: 0,
        budgetExhausted: false,
        peeked: null,
      };
      const streamN = {
        kind: 'neutral',
        labels: dedupeLabels([NEUTRAL_CALLER_LABEL, ...(singleLabel ? [singleLabel] : [])]),
        page: parsedCursor ? parsedCursor.np : 1,
        offset: parsedCursor ? parsedCursor.no : 0,
        done: parsedCursor
          ? parsedCursor.nd === 1 || (!needNeutralFetch && parsedCursor.nc === 0)
          : !needNeutralFetch,
        capped: parsedCursor ? parsedCursor.nc === 1 : false,
        buf: null,
        hasMorePages: true,
        pagesFetched: 0,
        budgetExhausted: false,
        peeked: null,
      };
      // Page-number requests skip a fixed number of earlier matches. Every such page,
      // including the first, must fill up with matches (or reach the end) so that the next
      // page starts where the previous one stopped. Cursor continuations keep the smaller
      // per-request budget because they resume from their saved position.
      const streamPageBudget = !parsedCursor ? GITHUB_ISSUES_MAX_PAGE : NEUTRAL_LIST_MAX_PAGES;
      const peekNext = async (stream, { allowFetch = true } = {}) => {
        if (stream.peeked || stream.done || stream.capped) return;
        while (!stream.done && !stream.capped) {
          if (!stream.buf) {
            if (!allowFetch) return;
            if (stream.page > GITHUB_ISSUES_MAX_PAGE) {
              stream.capped = true;
              return;
            }
            if (stream.pagesFetched >= streamPageBudget) {
              stream.budgetExhausted = true;
              return;
            }
            const batch = await this.gh(
              this.github.listIssues(r, {
                state: st,
                perPage: NEUTRAL_FETCH_PER_PAGE,
                page: stream.page,
                labels: stream.labels,
              }),
            );
            stream.pagesFetched += 1;
            const rows = Array.isArray(batch) ? batch : [];
            stream.buf = rows;
            stream.hasMorePages = rows.length === NEUTRAL_FETCH_PER_PAGE;
            if (rows.length === 0) {
              stream.done = true;
              stream.buf = null;
              return;
            }
            if (stream.offset >= rows.length) {
              if (!stream.hasMorePages) {
                stream.done = true;
                stream.buf = null;
                return;
              }
              if (stream.page >= GITHUB_ISSUES_MAX_PAGE) {
                stream.capped = true;
                stream.buf = null;
                return;
              }
              stream.page += 1;
              stream.offset = 0;
              stream.buf = null;
              continue;
            }
          }
          const candidatePage = stream.page;
          const candidateOffset = stream.offset;
          const candidate = stream.buf[candidateOffset];
          stream.offset += 1;
          if (stream.offset >= stream.buf.length) {
            if (!stream.hasMorePages) {
              stream.done = true;
              stream.buf = null;
            } else if (stream.page >= GITHUB_ISSUES_MAX_PAGE) {
              stream.capped = true;
              stream.buf = null;
            } else {
              stream.page += 1;
              stream.offset = 0;
              stream.buf = null;
            }
          }
          if (!candidate || candidate.number == null) continue;
          if (restricted && candidate.pullRequest) continue;
          const labelSet = new Set(
            (candidate.labels || []).map((lbl) =>
              String(lbl || '')
                .trim()
                .toLowerCase(),
            ),
          );
          if (singleLabelLower && !labelSet.has(singleLabelLower)) continue;
          if (
            stream.kind === 'neutral' &&
            legacyLabelsLower.length > 0 &&
            legacyLabelsLower.every((lbl) => labelSet.has(lbl))
          ) {
            continue;
          }
          if (fromId && !fromLinkedNums.has(candidate.number) && !labelSet.has(`from:${fromId}`)) {
            continue;
          }
          if (
            affectsId &&
            !affectsLinkedNums.has(candidate.number) &&
            !labelSet.has(`affects:${affectsId}`)
          ) {
            continue;
          }
          const rel = await this.callerRelations(r, candidate.number, candidate.labels);
          if (rel.storeFailed) {
            throw new HttpError(
              503,
              'issue caller link store unavailable; cannot evaluate filtered issue list',
            );
          }
          if (fromId && !rel.from.has(fromId)) continue;
          if (affectsId && !rel.affects.has(affectsId)) continue;
          stream.peeked = {
            issue: candidate,
            resumePage: candidatePage,
            resumeOffset: candidateOffset,
          };
          return;
        }
      };
      const seenNums = new Set();
      let skipCount = parsedCursor ? 0 : (pg - 1) * per;
      const pageItems = [];
      while (pageItems.length < per) {
        await peekNext(streamL, { allowFetch: true });
        await peekNext(streamN, { allowFetch: true });
        let chosen = null;
        if (streamL.peeked && streamN.peeked) {
          chosen =
            compareIssuesDesc(streamL.peeked.issue, streamN.peeked.issue) <= 0 ? streamL : streamN;
        } else if (streamL.peeked) {
          chosen = streamL;
        } else if (streamN.peeked) {
          chosen = streamN;
        } else {
          break;
        }
        const { issue } = chosen.peeked;
        chosen.peeked = null;
        if (seenNums.has(issue.number)) continue;
        seenNums.add(issue.number);
        if (skipCount > 0) {
          skipCount -= 1;
          continue;
        }
        pageItems.push(issue);
      }
      // In-memory-only lookahead so exact end-of-stream is reported without extra GitHub fetches.
      await peekNext(streamL, { allowFetch: false });
      await peekNext(streamN, { allowFetch: false });
      const resumeOf = (s) => {
        if (s.peeked) {
          return { page: s.peeked.resumePage, offset: s.peeked.resumeOffset, done: 0, capped: 0 };
        }
        if (s.done) return { page: 0, offset: 0, done: 1, capped: 0 };
        if (s.capped) return { page: 0, offset: 0, done: 0, capped: 1 };
        return { page: s.page, offset: s.offset, done: 0, capped: 0 };
      };
      const lState = resumeOf(streamL);
      const nState = resumeOf(streamN);
      const hasNext =
        (lState.done === 0 && lState.capped === 0) || (nState.done === 0 && nState.capped === 0);
      const truncated = lState.capped === 1 || nState.capped === 1;
      const nextCursor = hasNext
        ? encodeNeutralListCursor({
            v: 1,
            f: filterHash,
            lp: lState.page,
            lo: lState.offset,
            ld: lState.done,
            lc: lState.capped,
            np: nState.page,
            no: nState.offset,
            nd: nState.done,
            nc: nState.capped,
          })
        : null;
      let redactions = 0;
      const issues = pageItems.map((issue) => {
        const red = this.redactBody(issue.body);
        redactions += red.total;
        return { ...issue, body: red.text };
      });
      await this.record(actor, r, {
        op: 'issues',
        state: st,
        page: pg,
        count: issues.length,
        redactions,
        ...(listLabels.length ? { labels: listLabels } : {}),
      });
      return {
        repo: r,
        state: st,
        page: pg,
        perPage: per,
        count: issues.length,
        hasNext,
        nextCursor,
        truncated,
        redactions,
        issues,
      };
    }
    if (rawCursor) {
      throw new HttpError(
        400,
        fromId || affectsId
          ? 'cursor is not supported without issue caller link storage'
          : 'cursor requires a from or affects filter',
      );
    }
    const list = await this.gh(
      this.github.listIssues(r, { state: st, perPage: per, page: pg, labels: listLabels }),
    );
    let redactions = 0;
    let issues = list.map((issue) => {
      const red = this.redactBody(issue.body);
      redactions += red.total;
      return { ...issue, body: red.text };
    });
    if (restricted) issues = issues.filter((issue) => !issue.pullRequest);
    if (listLabels.length)
      issues = issues.filter((issue) =>
        listLabels.every((lbl) => (issue.labels || []).includes(lbl)),
      );
    const nonHubFilter = Boolean(
      (fromId && fromId !== 'hub') || (affectsId && affectsId !== 'hub'),
    );
    if (nonHubFilter) {
      issues = issues.filter(
        (issue) =>
          !(issue.labels || []).some(
            (lbl) =>
              String(lbl || '')
                .trim()
                .toLowerCase() === NEUTRAL_CALLER_LABEL,
          ),
      );
    }
    if (this.issueCallerLinks && (restricted || this.isIssueRepo(r))) {
      for (const issue of issues) {
        if (!issue.pullRequest) {
          await this.observeIssueAttribution(r, issue.number, issue.labels);
        }
      }
    }
    await this.record(actor, r, {
      op: 'issues',
      state: st,
      page: pg,
      count: issues.length,
      redactions,
      ...(listLabels.length ? { labels: listLabels } : {}),
    });
    const atPageCap = pg >= GITHUB_ISSUES_MAX_PAGE && list.length === per;
    return {
      repo: r,
      state: st,
      page: pg,
      perPage: per,
      count: issues.length,
      hasNext: nonHubFilter
        ? pg < GITHUB_ISSUES_MAX_PAGE && list.length === per
        : list.length === per,
      nextCursor: null,
      ...(nonHubFilter ? { truncated: atPageCap } : {}),
      redactions,
      issues,
    };
  }

  async issue({ repo, number, actor, owner = null, forcePlatform = false }) {
    this.requireReadable();
    const { repo: r, platformOnly } = this.resolveReadable(repo);
    const restricted = forcePlatform || platformOnly;
    const n = validateNumber(number);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().issue(n, {
        repo: r,
        owner: owner || this.cfg.issueFrom,
      });
      await this.record(actor, r, {
        op: 'issue',
        number: n,
        state: out.state,
        pullRequest: out.pullRequest,
        redactions: out.redactions,
        via: 'platform-hub',
      });
      return out;
    }
    const issue = await this.gh(this.github.getIssue(r, n));
    if (restricted && issue.pullRequest) {
      throw new HttpError(403, 'pull requests on the platform repo are not readable here');
    }
    if (restricted && issue.state !== 'open') {
      const caller = String(owner || this.cfg.issueFrom || '')
        .trim()
        .toLowerCase();
      if (caller) {
        this.callerLabel(caller);
        this.affectsLabel(caller);
      }
      if (!caller || !(await this.callerLinked(r, n, caller, issue.labels || []))) {
        throw new HttpError(
          403,
          'a closed platform issue is readable only when this caller filed it or is affected by it',
        );
      }
    } else if (!issue.pullRequest && (restricted || this.isIssueRepo(r))) {
      await this.observeIssueAttribution(r, n, issue.labels || []);
    }
    const red = this.redactBody(issue.body);
    await this.record(actor, r, {
      op: 'issue',
      number: n,
      state: issue.state,
      pullRequest: issue.pullRequest,
      redactions: red.total,
    });
    return { repo: r, ...issue, body: red.text, redactions: red.total };
  }

  async issueComments({
    repo,
    number,
    page,
    perPage,
    actor,
    owner = null,
    forcePlatform = false,
    spoke = false,
    slug = null,
    defaultRepo = null,
  }) {
    let r;
    let restricted;
    if (spoke) {
      r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
      restricted = this.isSpokePlatform(r);
      if (this.shouldDelegate(r)) {
        const n = validateNumber(number);
        const pg = validatePage(page);
        const per = validatePerPage(perPage, 100);
        const out = await this.requireDelegate().spokeComments(n, {
          repo: r,
          owner: owner || '',
          page: pg,
          per_page: per,
        });
        await this.record(actor, r, {
          op: 'issue-comments',
          number: n,
          page: pg,
          count: out.count,
          via: 'platform-hub',
        });
        return out;
      }
      this.requireReadable();
    } else {
      this.requireReadable();
      const resolved = this.resolveReadable(repo);
      r = resolved.repo;
      restricted = forcePlatform || resolved.platformOnly;
    }
    const n = validateNumber(number);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 100);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().issueComments(n, {
        repo: r,
        owner: owner || this.cfg.issueFrom,
        page: pg,
        per_page: per,
      });
      await this.record(actor, r, {
        op: 'issue-comments',
        number: n,
        page: pg,
        count: out.count,
        redactions: out.redactions,
        via: 'platform-hub',
      });
      return out;
    }
    if (restricted) {
      const issue = await this.gh(this.github.getIssue(r, n));
      if (issue.pullRequest) {
        throw new HttpError(403, 'pull requests on the platform repo are not readable here');
      }
      if (issue.state !== 'open') {
        const caller = String(owner || this.cfg.issueFrom || '')
          .trim()
          .toLowerCase();
        if (caller) {
          this.callerLabel(caller);
          this.affectsLabel(caller);
        }
        if (!caller || !(await this.callerLinked(r, n, caller, issue.labels || []))) {
          throw new HttpError(
            403,
            'a closed platform issue is readable only when this caller filed it or is affected by it',
          );
        }
      } else if (!issue.pullRequest) {
        await this.observeIssueAttribution(r, n, issue.labels || []);
      }
    }
    const rows = await this.gh(this.github.listIssueComments(r, n, { perPage: per, page: pg }));
    let redactions = 0;
    const comments = rows.map((c) => {
      const red = this.redactBody(c.body);
      redactions += red.total;
      return { ...c, body: red.text };
    });
    await this.record(actor, r, {
      op: 'issue-comments',
      number: n,
      page: pg,
      count: comments.length,
      redactions,
    });
    return {
      repo: r,
      number: n,
      page: pg,
      perPage: per,
      count: comments.length,
      hasNext: comments.length === per,
      redactions,
      comments,
    };
  }

  async issueEvents({ repo, number, page, perPage, actor, owner = null, forcePlatform = false }) {
    this.requireReadable();
    const { repo: r, platformOnly } = this.resolveReadable(repo);
    const restricted = forcePlatform || platformOnly;
    const n = validateNumber(number);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 100);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().issueEvents(n, {
        repo: r,
        owner: owner || this.cfg.issueFrom,
        page: pg,
        per_page: per,
      });
      await this.record(actor, r, {
        op: 'issue-events',
        number: n,
        page: pg,
        count: out.count,
        via: 'platform-hub',
      });
      return out;
    }
    if (restricted) {
      const issue = await this.gh(this.github.getIssue(r, n));
      if (issue.pullRequest) {
        throw new HttpError(403, 'pull requests on the platform repo are not readable here');
      }
      if (issue.state !== 'open') {
        const caller = String(owner || this.cfg.issueFrom || '')
          .trim()
          .toLowerCase();
        if (caller) {
          this.callerLabel(caller);
          this.affectsLabel(caller);
        }
        if (!caller || !(await this.callerLinked(r, n, caller, issue.labels || []))) {
          throw new HttpError(
            403,
            'a closed platform issue is readable only when this caller filed it or is affected by it',
          );
        }
      } else if (!issue.pullRequest) {
        await this.observeIssueAttribution(r, n, issue.labels || []);
      }
    }
    const events = await this.gh(this.github.listIssueEvents(r, n, { perPage: per, page: pg }));
    await this.record(actor, r, {
      op: 'issue-events',
      number: n,
      page: pg,
      count: events.length,
    });
    return {
      repo: r,
      number: n,
      page: pg,
      perPage: per,
      count: events.length,
      events,
    };
  }

  redactCommentRows(rows) {
    let redactions = 0;
    const comments = (Array.isArray(rows) ? rows : []).map((row) => {
      const red = this.redactBody(row.body);
      redactions += red.total;
      return { ...row, body: red.text };
    });
    return { comments, redactions };
  }

  pullHeadFields(pr) {
    const headRef = pr?.headRef || null;
    const baseRef = pr?.baseRef || null;
    return {
      headSha: pr?.headSha || null,
      headRef,
      branch: headRef,
      baseRef,
      base: baseRef,
    };
  }

  /**
   * Closed platform issues stay limited to the caller that filed them or is affected.
   * Pull requests and allowlisted non-platform repos are readable at any state.
   */
  async spokeVisibleIssue(repo, number, owner) {
    const issue = await this.gh(this.github.getIssue(repo, number));
    if (this.isSpokePlatform(repo) && !issue.pullRequest) {
      if (issue.state !== 'open') {
        const caller = String(owner || this.cfg.issueFrom || '')
          .trim()
          .toLowerCase();
        if (caller) {
          this.callerLabel(caller);
          this.affectsLabel(caller);
        }
        if (!caller || !(await this.callerLinked(repo, number, caller, issue.labels || []))) {
          throw new HttpError(
            403,
            'a closed platform issue is readable only when this caller filed it or is affected by it',
          );
        }
      } else {
        await this.observeIssueAttribution(repo, number, issue.labels || []);
      }
    }
    return issue;
  }

  async readSpokeIssues({
    slug = null,
    repo,
    state,
    page,
    perPage,
    cursor = null,
    actor,
    defaultRepo = null,
  }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    if (cursor != null && cursor !== '') {
      throw new HttpError(400, 'spoke issue lists use page and per_page; cursor is not supported');
    }
    // Spoke listings are unfiltered and paginate only by page number.
    const pageOnly = (out) => {
      if (!out || typeof out !== 'object') return out;
      const { nextCursor: _nextCursor, truncated: _truncated, ...rest } = out;
      return rest;
    };
    if (this.isSpokePlatform(r)) {
      if (state != null && state !== '' && String(state).trim().toLowerCase() !== 'open') {
        throw new HttpError(403, 'the platform repo lists open issues only');
      }
      return pageOnly(
        await this.issues({
          repo: r,
          state: 'open',
          page,
          perPage,
          actor,
          forcePlatform: true,
        }),
      );
    }
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 30);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().spokeIssues({
        repo: r,
        state: state || 'open',
        page: pg,
        per_page: per,
      });
      await this.record(actor, r, {
        op: 'spoke-issues',
        state: out.state,
        page: out.page,
        count: out.count,
        via: 'platform-hub',
      });
      return pageOnly(out);
    }
    this.requireReadable();
    const st = validatePullState(state == null || state === '' ? 'open' : state);
    const list = await this.gh(this.github.listIssues(r, { state: st, perPage: per, page: pg }));
    let redactions = 0;
    const issues = list.map((issue) => {
      const red = this.redactBody(issue.body);
      redactions += red.total;
      return { ...issue, body: red.text };
    });
    await this.record(actor, r, {
      op: 'spoke-issues',
      state: st,
      page: pg,
      count: issues.length,
      redactions,
    });
    return {
      repo: r,
      state: st,
      page: pg,
      perPage: per,
      count: issues.length,
      hasNext: list.length === per,
      redactions,
      issues,
    };
  }

  async readSpokeIssue({ slug = null, repo, number, actor, owner = null, defaultRepo = null }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    const n = validateNumber(number);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().spokeIssue(n, {
        repo: r,
        owner: owner || '',
      });
      await this.record(actor, r, {
        op: 'spoke-issue',
        number: n,
        state: out.state,
        pullRequest: out.pullRequest,
        via: 'platform-hub',
      });
      return out;
    }
    this.requireReadable();
    const issue = await this.spokeVisibleIssue(r, n, owner);
    if (this.isSpokePlatform(r) && !issue.pullRequest) {
      return this.issue({ repo: r, number: n, actor, owner, forcePlatform: true });
    }
    let head = this.pullHeadFields(null);
    let body = issue.body;
    let title = issue.title;
    let state = issue.state;
    if (issue.pullRequest) {
      const pr = await this.gh(this.github.pullRequest(r, n));
      head = this.pullHeadFields(pr);
      title = pr.title || title;
      body = pr.body || body;
      state = pr.state || state;
    }
    const listed = await this.gh(this.github.listIssueComments(r, n, { perPage: 100, page: 1 }));
    const comments = this.redactCommentRows(listed);
    const red = this.redactBody(body);
    await this.record(actor, r, {
      op: 'spoke-issue',
      number: n,
      state,
      pullRequest: issue.pullRequest,
      redactions: red.total + comments.redactions,
    });
    return {
      repo: r,
      ...issue,
      title,
      state,
      body: red.text,
      ...head,
      comments: comments.comments,
      redactions: red.total + comments.redactions,
    };
  }

  async readSpokeComments({
    slug = null,
    repo,
    number,
    page,
    perPage,
    actor,
    owner = null,
    defaultRepo = null,
  }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    const n = validateNumber(number);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 100);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().spokeComments(n, {
        repo: r,
        owner: owner || '',
        page: pg,
        per_page: per,
      });
      await this.record(actor, r, {
        op: 'spoke-comments',
        number: n,
        page: pg,
        count: out.count,
        via: 'platform-hub',
      });
      return out;
    }
    this.requireReadable();
    const issue = await this.spokeVisibleIssue(r, n, owner);
    const listed = await this.gh(this.github.listIssueComments(r, n, { perPage: per, page: pg }));
    const comments = this.redactCommentRows(listed);
    let reviewComments = [];
    let reviewRedactions = 0;
    if (issue.pullRequest && typeof this.github.listReviewComments === 'function') {
      const reviews = await this.gh(
        this.github.listReviewComments(r, n, { perPage: per, page: pg }),
      );
      const red = this.redactCommentRows(reviews);
      reviewComments = red.comments;
      reviewRedactions = red.redactions;
    }
    await this.record(actor, r, {
      op: 'spoke-comments',
      number: n,
      page: pg,
      count: comments.comments.length,
      redactions: comments.redactions + reviewRedactions,
    });
    return {
      repo: r,
      number: n,
      page: pg,
      perPage: per,
      count: comments.comments.length,
      hasNext: listed.length === per,
      redactions: comments.redactions + reviewRedactions,
      comments: comments.comments,
      reviewComments,
    };
  }

  async readSpokeComment({ slug = null, repo, id, actor, defaultRepo = null, owner = null }) {
    const r = this.resolveSpokeRepo(slug, repo, { op: 'read', defaultRepo });
    const commentId = validateCommentId(id);
    if (this.shouldDelegate(r)) {
      const out = await this.requireDelegate().spokeComment(commentId, {
        repo: r,
        owner: owner || '',
      });
      await this.record(actor, r, {
        op: 'spoke-comment',
        id: commentId,
        via: 'platform-hub',
      });
      return out;
    }
    this.requireReadable();
    let comment = null;
    try {
      comment = await this.gh(this.github.getIssueComment(r, commentId));
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
    if (!comment) {
      try {
        comment = await this.gh(this.github.getReviewComment(r, commentId));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) {
          throw new HttpError(404, `comment ${commentId} was not found in ${r}`);
        }
        throw err;
      }
    }
    // A comment id must not bypass the parent issue's visibility: a closed platform
    // issue is readable only by the spoke that filed it or is affected by it.
    const parent = Number(comment.issueNumber);
    if (!Number.isInteger(parent) || parent < 1) {
      throw new HttpError(404, `comment ${commentId} was not found in ${r}`);
    }
    await this.spokeVisibleIssue(r, parent, owner);
    const { issueNumber: _parent, ...visible } = comment;
    const red = this.redactBody(comment.body);
    await this.record(actor, r, {
      op: 'spoke-comment',
      id: commentId,
      redactions: red.total,
    });
    return {
      repo: r,
      ...visible,
      id: comment.id || commentId,
      body: red.text,
      redactions: red.total,
    };
  }

  spokeWriteLimit(cap) {
    const raw = cap != null && cap !== '' ? cap : this.cfg.spokeIssue?.dailyCap;
    const n = Number(raw);
    return Math.max(1, Number.isFinite(n) && n > 0 ? Math.floor(n) : SPOKE_ISSUE_DEFAULT_DAILY_CAP);
  }

  /** Coordination writes share one UTC-day bucket, counted the same way issue filing counts audit rows. */
  async assertSpokeWriteCap(caller, cap) {
    const limit = this.spokeWriteLimit(cap);
    const since = utcDayStartMs(this.now());
    let postedToday = 0;
    if (typeof this.audit?.countIssueFilings === 'function') {
      postedToday = await this.audit.countIssueFilings(this.cfg.hubSlug, caller, since, [
        ...SPOKE_WRITE_OPS,
      ]);
    }
    if (postedToday >= limit) {
      throw new HttpError(
        429,
        `spoke ${caller} used ${postedToday} repository writes today (cap ${limit}); try again tomorrow`,
      );
    }
    return { postedToday, cap: limit };
  }

  prepareSpokeComment(body, slug, persona, edge = null) {
    const raw = stripSpokeCommentFooter(String(body == null ? '' : body));
    if (!raw.trim()) throw new HttpError(400, 'body is required');
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw))
      throw new HttpError(400, 'body looks like a private key and was not posted');
    const red = redactSecrets(raw);
    const text = red.text.trim() ? red.text : '(body redacted)';
    const posted = stripEmailAttribution(
      `${text}\n\n${spokeCommentFooter(slug, persona, edge)}`,
      slug,
    );
    if (posted.length > MAX_ISSUE_COMMENT_CHARS) {
      throw new HttpError(
        400,
        `body exceeds ${MAX_ISSUE_COMMENT_CHARS} chars once the attribution footer is added`,
      );
    }
    return { text: posted, redactions: red.total };
  }

  assertSpokeMutableLabel(label) {
    if (isReservedAttributionLabel(label)) {
      throw new HttpError(
        403,
        'from:, affects:, and src:hub labels are applied by the hub and a spoke cannot change them',
      );
    }
  }

  /**
   * The repository's own spelling of each requested label, looked up by name so the check does
   * not depend on how many labels the repository has. A name the repository does not have is
   * absent from the result. GitHub label names are case-insensitive, so the match is too.
   */
  async existingRepoLabels(repo, labels) {
    if (typeof this.github?.getRepoLabel !== 'function') {
      throw new HttpError(503, 'repository label lookup is not configured');
    }
    const known = new Map();
    for (const label of new Set(labels)) {
      const found = await this.gh(this.github.getRepoLabel(repo, label));
      if (found?.name) known.set(label.toLowerCase(), found.name);
    }
    return known;
  }

  /**
   * A customer edge forwards the spoke slug as caller. The slug must be label-safe, must not be
   * the hub, and must not name a spoke hosted on this hub, even when that name is the edge's own
   * id: those spokes write on their own tenant routes, so a forwarded write under their name would
   * be impersonation. The verified edge is
   * recorded on every audit row and must match again for an edit or delete.
   */
  async assertForwardedSpokeCaller(caller, edge) {
    const who = String(caller || '')
      .trim()
      .toLowerCase();
    const via = String(edge || '')
      .trim()
      .toLowerCase();
    if (!via) throw new HttpError(403, 'forwarded spoke writes need the verified platform edge');
    if (!who) throw new HttpError(400, 'caller is required');
    this.callerLabel(who);
    if (who === 'hub') throw new HttpError(403, 'the platform hub does not write as a spoke');
    if (typeof this.spokeTenantExists !== 'function') {
      throw new HttpError(503, "forwarded spoke writes cannot check this hub's spokes");
    }
    if (await this.spokeTenantExists(who)) {
      throw new HttpError(
        403,
        `caller ${who} is a spoke on this hub; edge ${via} cannot write as that spoke`,
      );
    }
    return via;
  }

  /** A comment id must not reach a parent issue the spoke could not read (#2342 visibility). */
  async assertSpokeCommentParentVisible(repo, comment, caller) {
    const parent = Number(comment?.issueNumber);
    if (!Number.isInteger(parent) || parent < 1) {
      throw new HttpError(404, `comment ${String(comment?.id || '')} was not found in ${repo}`);
    }
    await this.spokeVisibleIssue(repo, parent, caller);
  }

  async assertSpokeOwnsComment(slug, commentId, edge = null) {
    if (typeof this.audit?.findRepoWrite !== 'function') {
      throw new HttpError(503, 'comment ownership cannot be checked');
    }
    const hit = await this.audit.findRepoWrite({
      slug: this.cfg.hubSlug,
      caller: slug,
      commentId: String(commentId),
      ops: ['spoke-comment'],
      edge,
    });
    if (!hit) {
      throw new HttpError(403, 'only a comment this spoke created can be edited or deleted');
    }
    return hit;
  }

  /**
   * Post a comment on an issue or pull request in the spoke allowlist. The issues API
   * covers both. The fleet GitHub App posts it. A customer edge forwards to the platform hub.
   */
  async spokeCreateComment({
    repo,
    number,
    body,
    slug,
    persona,
    actor,
    audit,
    cap,
    defaultRepo = null,
    edge = null,
  }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const via = edge != null ? await this.assertForwardedSpokeCaller(caller, edge) : null;
    const r = this.resolveSpokeRepo(via ? null : caller, repo, { op: 'comment', defaultRepo });
    const prepared = this.prepareSpokeComment(body, caller, persona, via);
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().spokeCreateComment(n, {
          repo: r,
          body: prepared.text,
          caller,
          persona: persona || '',
        });
        await this.finishWrite(actor, r, {
          op: 'spoke-comment',
          number: n,
          commentId: String(out.id),
          caller,
          chars: prepared.text.length,
          redactions: prepared.redactions,
          audit: audit?.audit,
          for: audit?.for,
          via: 'platform-hub',
        });
        return {
          repo: r,
          number: n,
          id: out.id,
          url: out.url,
          redactions: prepared.redactions,
          remainingToday: Math.max(0, room.cap - room.postedToday - 1),
        };
      }
      this.requireReadable();
      // Same visibility as the #2342 reads: a closed platform issue is only visible to the
      // spoke that filed it or is affected by it, so it is not writable by others either.
      await this.spokeVisibleIssue(r, n, caller);
      const out = await this.gh(this.github.createIssueComment(r, n, prepared.text));
      await this.finishWrite(actor, r, {
        op: 'spoke-comment',
        number: n,
        commentId: String(out.id),
        caller,
        ...(via ? { edge: via } : {}),
        chars: prepared.text.length,
        redactions: prepared.redactions,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        id: out.id,
        url: out.url,
        redactions: prepared.redactions,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  async spokeUpdateComment({
    repo,
    id,
    body,
    slug,
    persona,
    actor,
    audit,
    cap,
    defaultRepo = null,
    edge = null,
  }) {
    const commentId = validateCommentId(id);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const via = edge != null ? await this.assertForwardedSpokeCaller(caller, edge) : null;
    const r = this.resolveSpokeRepo(via ? null : caller, repo, { op: 'comment', defaultRepo });
    const prepared = this.prepareSpokeComment(body, caller, persona, via);
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      if (this.shouldDelegate(r)) {
        await this.assertSpokeOwnsComment(caller, commentId, via);
        const out = await this.requireDelegate().spokeUpdateComment(commentId, {
          repo: r,
          body: prepared.text,
          caller,
          persona: persona || '',
        });
        await this.finishWrite(actor, r, {
          op: 'spoke-comment-edit',
          commentId: String(commentId),
          caller,
          chars: prepared.text.length,
          redactions: prepared.redactions,
          audit: audit?.audit,
          for: audit?.for,
          via: 'platform-hub',
        });
        return {
          repo: r,
          id: out.id || commentId,
          url: out.url || null,
          redactions: prepared.redactions,
          remainingToday: Math.max(0, room.cap - room.postedToday - 1),
        };
      }
      this.requireReadable();
      const target = await this.gh(this.github.getIssueComment(r, commentId));
      await this.assertSpokeCommentParentVisible(r, target, caller);
      await this.assertSpokeOwnsComment(caller, commentId, via);
      const out = await this.gh(this.github.updateIssueComment(r, commentId, prepared.text));
      await this.finishWrite(actor, r, {
        op: 'spoke-comment-edit',
        commentId: String(commentId),
        caller,
        ...(via ? { edge: via } : {}),
        chars: prepared.text.length,
        redactions: prepared.redactions,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        id: out.id || commentId,
        url: out.url || null,
        redactions: prepared.redactions,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  async spokeDeleteComment({ repo, id, slug, actor, audit, cap, defaultRepo = null, edge = null }) {
    const commentId = validateCommentId(id);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const via = edge != null ? await this.assertForwardedSpokeCaller(caller, edge) : null;
    const r = this.resolveSpokeRepo(via ? null : caller, repo, { op: 'comment', defaultRepo });
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      if (this.shouldDelegate(r)) {
        await this.assertSpokeOwnsComment(caller, commentId, via);
        const out = await this.requireDelegate().spokeDeleteComment(commentId, {
          repo: r,
          caller,
        });
        await this.finishWrite(actor, r, {
          op: 'spoke-comment-delete',
          commentId: String(commentId),
          caller,
          audit: audit?.audit,
          for: audit?.for,
          via: 'platform-hub',
        });
        return {
          repo: r,
          id: commentId,
          deleted: true,
          url: out?.url || null,
          remainingToday: Math.max(0, room.cap - room.postedToday - 1),
        };
      }
      this.requireReadable();
      const target = await this.gh(this.github.getIssueComment(r, commentId));
      await this.assertSpokeCommentParentVisible(r, target, caller);
      await this.assertSpokeOwnsComment(caller, commentId, via);
      await this.gh(this.github.deleteIssueComment(r, commentId));
      await this.finishWrite(actor, r, {
        op: 'spoke-comment-delete',
        commentId: String(commentId),
        caller,
        ...(via ? { edge: via } : {}),
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        id: commentId,
        deleted: true,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  async spokeSetLabels({
    repo,
    number,
    add,
    remove,
    slug,
    actor,
    audit,
    cap,
    defaultRepo = null,
    edge = null,
  }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const via = edge != null ? await this.assertForwardedSpokeCaller(caller, edge) : null;
    const r = this.resolveSpokeRepo(via ? null : caller, repo, { op: 'labels', defaultRepo });
    const added = add == null ? [] : validateLabels(add, 'add');
    const removed = remove == null ? [] : validateLabels(remove, 'remove');
    if (!added.length && !removed.length) throw new HttpError(400, 'add or remove is required');
    for (const label of [...added, ...removed]) this.assertSpokeMutableLabel(label);
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().spokeSetLabels(n, {
          repo: r,
          add: added,
          remove: removed,
          caller,
        });
        await this.finishWrite(actor, r, {
          op: 'spoke-labels',
          number: n,
          add: added,
          remove: removed,
          caller,
          audit: audit?.audit,
          for: audit?.for,
          via: 'platform-hub',
        });
        return {
          repo: r,
          number: n,
          added: out.added || added,
          removed: out.removed || removed,
          remainingToday: Math.max(0, room.cap - room.postedToday - 1),
        };
      }
      this.requireReadable();
      await this.spokeVisibleIssue(r, n, caller);
      const known = await this.existingRepoLabels(r, [...added, ...removed]);
      for (const label of [...added, ...removed]) {
        if (!known.has(label.toLowerCase())) {
          throw new HttpError(400, `label ${label} is not on ${r}; a spoke cannot create labels`);
        }
      }
      const addNames = added.map((label) => known.get(label.toLowerCase()));
      if (addNames.length) await this.gh(this.github.addIssueLabels(r, n, addNames));
      for (const label of removed) {
        await this.gh(this.github.removeIssueLabel(r, n, known.get(label.toLowerCase())));
      }
      await this.finishWrite(actor, r, {
        op: 'spoke-labels',
        number: n,
        add: added,
        remove: removed,
        caller,
        ...(via ? { edge: via } : {}),
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        added,
        removed,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /** Policy-gated spoke pull draft/ready toggle. Default-denied unless pull-draft-ready is granted. */
  async spokeSetDraft({ repo, number, draft, slug, actor, audit, cap, defaultRepo = null }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const r = this.resolveSpokeRepo(caller, repo, { op: 'pull-draft-ready', defaultRepo });
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      this.requireReadable();
      const out = draft
        ? await this.gh(this.github.convertPullRequestToDraft(r, n))
        : await this.gh(this.github.markPullRequestReady(r, n));
      await this.finishWrite(actor, r, {
        op: draft ? 'spoke-pull-draft' : 'spoke-pull-ready',
        number: n,
        caller,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        ...out,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /** Policy-gated spoke pull review submission. Default-denied unless pull-review is granted. */
  async spokeSubmitReview({
    repo,
    number,
    event,
    body,
    slug,
    persona,
    actor,
    callerKind = '',
    audit,
    cap,
    defaultRepo = null,
  }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const r = this.resolveSpokeRepo(caller, repo, { op: 'pull-review', defaultRepo });
    const ev = String(event || '')
      .trim()
      .toUpperCase();
    if (!REVIEW_EVENTS.includes(ev)) {
      throw new HttpError(400, `event must be one of ${REVIEW_EVENTS.join(', ')}`);
    }
    if (ev === 'APPROVE') {
      await this.assertNotDispatcher({
        repo: r,
        number: n,
        actor,
        callerKind,
        op: 'self-approval',
      });
    }
    let text = ' ';
    let redactions = 0;
    if (ev !== 'APPROVE' || (body != null && String(body).trim() !== '')) {
      const prepared = this.prepareSpokeComment(body, caller, persona);
      text = prepared.text;
      redactions = prepared.redactions;
    }
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      this.requireReadable();
      const out = await this.gh(
        this.github.createPullRequestReview(r, n, { event: ev, body: text }),
      );
      await this.finishWrite(actor, r, {
        op: 'spoke-pull-review',
        number: n,
        event: ev,
        reviewId: out.id,
        caller,
        chars: text.length,
        redactions,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        id: out.id,
        state: out.state,
        url: out.url,
        event: ev,
        countsAsReviewerApproval: false,
        redactions,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /** Policy-gated spoke issue close/reopen. Default-denied unless close-issue is granted. */
  async spokeSetIssueState({ repo, number, state, slug, actor, audit, cap, defaultRepo = null }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const r = this.resolveSpokeRepo(caller, repo, { op: 'close-issue', defaultRepo });
    const st = String(state || '')
      .trim()
      .toLowerCase();
    if (st !== 'open' && st !== 'closed') {
      throw new HttpError(400, 'state must be open or closed');
    }
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      this.requireReadable();
      await this.spokeVisibleIssue(r, n, caller);
      const issue = await this.gh(this.github.updateIssue(r, n, { state: st }));
      await this.finishWrite(actor, r, {
        op: 'spoke-issue-state',
        number: n,
        state: issue.state,
        caller,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        state: issue.state,
        url: issue.url || null,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /** Policy-gated spoke pull close/reopen. Default-denied unless close-pull is granted. */
  async spokeSetPullState({ repo, number, state, slug, actor, audit, cap, defaultRepo = null }) {
    const n = validateNumber(number);
    const caller = this.callerLabel(slug).slice('from:'.length);
    const r = this.resolveSpokeRepo(caller, repo, { op: 'close-pull', defaultRepo });
    const st = String(state || '')
      .trim()
      .toLowerCase();
    if (st !== 'open' && st !== 'closed') {
      throw new HttpError(400, 'state must be open or closed');
    }
    return chainLock(this.filingLocks, `spoke-write:${caller}`, async () => {
      const room = await this.assertSpokeWriteCap(caller, this.spokeDailyCapFor(caller, cap));
      this.requireReadable();
      const pr = await this.gh(this.github.updatePullRequest(r, n, { state: st }));
      await this.finishWrite(actor, r, {
        op: 'spoke-pull-state',
        number: n,
        state: pr.state,
        caller,
        audit: audit?.audit,
        for: audit?.for,
      });
      return {
        repo: r,
        number: n,
        state: pr.state,
        merged: pr.merged,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  async commits({ repo, sha, path, page, perPage, actor }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 30);
    const ref = sha == null || sha === '' ? '' : validateRef(sha);
    const file = path == null || path === '' ? '' : validateTaskPath(path);
    const list = await this.gh(
      this.github.listCommits(r, {
        sha: ref || undefined,
        path: file || undefined,
        perPage: per,
        page: pg,
      }),
    );
    let redactions = 0;
    const commits = list.map((c) => {
      const red = redactSecrets(String(c.message || '').slice(0, 2000));
      redactions += red.total;
      return { ...c, message: red.text };
    });
    await this.record(actor, r, {
      op: 'commits',
      sha: ref || null,
      path: file || null,
      page: pg,
      count: commits.length,
      redactions,
    });
    return {
      repo: r,
      sha: ref || null,
      path: file || null,
      page: pg,
      perPage: per,
      count: commits.length,
      hasNext: commits.length === per,
      redactions,
      commits,
    };
  }

  async branches({ repo, page, perPage, actor }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const pg = validatePage(page);
    const per = validatePerPage(perPage, 30);
    const list = await this.gh(this.github.listBranches(r, { perPage: per, page: pg }));
    await this.record(actor, r, { op: 'branches', page: pg, count: list.length });
    return {
      repo: r,
      page: pg,
      perPage: per,
      count: list.length,
      hasNext: list.length === per,
      branches: list,
    };
  }

  /** Hub-agent write context. Clears the read cache so the next read sees the write. */
  writeContext(principal, auditHeader) {
    if (principal?.kind === 'tenant' || principal?.kind === 'runner')
      throw new HttpError(403, 'spoke agents and tenant tokens cannot write hub repositories');
    if (principal?.kind === 'human') {
      // Only the triage routes admit a human (app.js requireReposWrite). The audit row
      // names the signed-in person. GitHub text uses a deployment handle, never this email.
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub' || !principal.email)
        throw new HttpError(403, 'human principal not accepted on this route');
      const email = String(principal.email).trim();
      const posted = {
        audit: `Hub admin (${email})`,
        for: email,
        human: email,
        attributionSource: 'principal',
      };
      for (const key of ['displayName', 'chatHandle', 'handle']) {
        const safe = safePublicHandle(principal[key], email);
        if (safe) posted[key] = safe;
      }
      return posted;
    }
    if (principal?.kind === 'service-account') {
      // Hub-admin assistant client credentials (oidc.js already required the hub-admins group).
      // Issue filing only; other repo writes still require repos:write, which this principal does not hold.
      if (principal.binding !== 'hub' || !principal.client)
        throw new HttpError(403, 'service account not accepted on this route');
      return {
        audit: `Hub admin assistant (${principal.client})`,
        for: principal.client,
        attributionSource: 'principal',
      };
    }
    if (principal?.kind === 'assistant') {
      // Restricted row-scoped assistant session: issue filing and coordination only; other repo writes
      // remain blocked at requireAssistantRoute and requireReposWrite.
      if (principal.tier !== 'restricted' || principal.binding !== 'hub' || !principal.client)
        throw new HttpError(403, 'assistant principal not accepted on this route');
      const origin = sanitizeOriginMetadata(principal.session);
      return {
        audit: `Hub admin assistant (${principal.client})`,
        for: principal.client,
        attributionSource: 'principal',
        ...(origin ? { origin } : {}),
      };
    }
    if (principal?.kind === 'observer') {
      if (principal.binding !== 'hub' || !principal.tokenId)
        throw new HttpError(403, 'observer principal not accepted on this route');
      const label = String(principal.label || principal.tokenId).trim();
      return {
        audit: `Observer token (${label}, ${principal.tokenId})`,
        for: `observer:${principal.tokenId}`,
        attributionSource: 'principal',
      };
    }
    if (principal?.kind === 'mcp-github') {
      if (principal.slug !== 'hub' || principal.binding !== 'hub')
        throw new HttpError(403, 'spoke mcp-github callers cannot write hub repositories');
      const who = principal.persona ? `hub/${principal.persona}` : 'hub';
      return {
        audit: `mcp-github (${who})`,
        for: who,
        attributionSource: 'principal',
      };
    }
    if (principal?.kind === CODING_AGENT_KIND) {
      if (
        principal.binding !== 'hub' ||
        !SAFE_AGENT_TOOL_RE.test(String(principal.agentTool || ''))
      ) {
        throw new HttpError(403, 'coding-agent principal not accepted on this route');
      }
      return {
        audit: `Coding agent (${principal.agentTool}${principal.client ? `: ${principal.client}` : ''})`,
        for: principal.client || principal.agentTool,
        attributionSource: 'principal',
      };
    }
    if (principal?.kind === AUDITOR_KIND) {
      if (principal.binding !== 'hub') {
        throw new HttpError(403, 'auditor principal not accepted on this route');
      }
      return {
        audit: `Independent auditor (${principal.agentTool || principal.client || 'auditor'})`,
        for: principal.client || principal.agentTool || 'auditor',
        attributionSource: 'principal',
      };
    }
    const who = parseHubAgentAudit(principal, auditHeader);
    return who;
  }

  async finishWrite(actor, repo, data) {
    this.cache.clear();
    await this.recordWrite(actor, repo, data);
  }

  async comment({ repo, number, body, actor, audit, principal = null }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    let text = validateCommentBody(body);
    if (principal?.kind === AUDITOR_KIND && !text.trimStart().startsWith('maintainer:')) {
      throw new HttpError(403, 'auditor comments must start with maintainer:');
    }
    // The GitHub App is the author on GitHub. A human comment names the deployment, not the mailbox.
    if (audit.human) {
      const who = publicFooterWho(audit, this.cfg);
      text = validateCommentBody(
        stripEmailAttribution(`${text}\n\n— ${who}, via Axle MCP`, deploymentPublicSlug(this.cfg)),
      );
    }
    const out = await this.gh(this.github.createIssueComment(r, n, text));
    await this.finishWrite(actor, r, {
      op: 'comment',
      number: n,
      commentId: String(out.id),
      chars: text.length,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, id: out.id, url: out.url, audit: audit.audit };
  }

  async getComment({ repo, id, actor }) {
    this.requireReadable();
    const { repo: r } = this.resolveReadable(repo);
    const commentId = validateCommentId(id);
    let comment = null;
    try {
      comment = await this.gh(this.github.getIssueComment(r, commentId));
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
    if (!comment && typeof this.github.getReviewComment === 'function') {
      try {
        comment = await this.gh(this.github.getReviewComment(r, commentId));
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) {
          throw new HttpError(404, `comment ${commentId} was not found in ${r}`);
        }
        throw err;
      }
    }
    if (!comment) throw new HttpError(404, `comment ${commentId} was not found in ${r}`);
    const red = this.redactBody(comment.body);
    await this.record(actor, r, {
      op: 'comment',
      id: commentId,
      redactions: red.total,
    });
    return {
      repo: r,
      ...comment,
      id: comment.id || commentId,
      body: red.text,
      redactions: red.total,
    };
  }

  async updateComment({ repo, id, body, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const commentId = validateCommentId(id);
    let text = validateCommentBody(body);
    if (audit.human) {
      const who = publicFooterWho(audit, this.cfg);
      text = validateCommentBody(
        stripEmailAttribution(`${text}\n\n— ${who}, via Axle MCP`, deploymentPublicSlug(this.cfg)),
      );
    }
    if (typeof this.github.getIssueComment === 'function') {
      await this.gh(this.github.getIssueComment(r, commentId));
    }
    const out = await this.gh(this.github.updateIssueComment(r, commentId, text));
    await this.finishWrite(actor, r, {
      op: 'comment-edit',
      commentId: String(commentId),
      chars: text.length,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, id: out.id || commentId, url: out.url || null, audit: audit.audit };
  }

  async deleteComment({ repo, id, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const commentId = validateCommentId(id);
    if (typeof this.github.getIssueComment === 'function') {
      await this.gh(this.github.getIssueComment(r, commentId));
    }
    await this.gh(this.github.deleteIssueComment(r, commentId));
    await this.finishWrite(actor, r, {
      op: 'comment-delete',
      commentId: String(commentId),
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, id: commentId, deleted: true, audit: audit.audit };
  }

  /** Labels a caller may ask for on a new issue. `from:*` is platform-applied (spoke filing) only. */
  validateIssueLabels(list) {
    const labels = validateLabels(list, 'labels');
    const allowed = new Set([...DEFAULT_ISSUE_LABELS, ...(this.cfg.issueLabels || [])]);
    for (const label of labels) {
      if (isReservedAttributionLabel(label))
        throw new HttpError(
          400,
          `label ${label} is applied by the platform; pick from ${[...allowed].join(', ')}`,
        );
      if (!allowed.has(label))
        throw new HttpError(
          400,
          `label ${label} is not in the allowed set (${[...allowed].join(', ')})`,
        );
    }
    return labels;
  }

  /** `from:<id>` for a spoke slug or an edge caller id. Checked before it reaches a GitHub label. */
  callerLabel(id) {
    const label = `from:${String(id || '')
      .trim()
      .toLowerCase()}`;
    if (!SPOKE_LABEL_RE.test(label)) throw new HttpError(400, 'caller id is not label-safe');
    return label;
  }

  /** Filings already recorded today for this from: caller. Refuses at the daily cap, before GitHub. */
  async assertCallerCap(caller) {
    const cap = Math.max(
      1,
      Number(this.cfg.issueDailyCap ?? this.cfg.dailyCap) || ISSUE_DEFAULT_DAILY_CAP,
    );
    const since = utcDayStartMs(this.now());
    let filedToday = 0;
    if (typeof this.audit?.countIssueFilings === 'function') {
      // issue-create only. A spoke filing is op spoke-issue and has its own bucket.
      filedToday = await this.audit.countIssueFilings(this.cfg.hubSlug, caller, since, [
        'issue-create',
      ]);
    }
    if (filedToday >= cap) {
      throw new HttpError(
        429,
        `caller ${caller} filed ${filedToday} issues today (cap ${cap}); file again tomorrow`,
      );
    }
    return { filedToday, cap };
  }

  /**
   * Open an issue in the issue allowlist (REPOS_ISSUE_ALLOWLIST, default brightwire-ai/axle). Title
   * and body run the secret redactor; the body ends with an attribution footer naming the caller
   * (a deployment handle for a hub admin, the hub-agent audit line, the assistant client, or the
   * spoke slug) and
   * the hub request when one is linked. Every filing gets from:<caller> server-side: the edge id
   * (REPOS_ISSUE_FROM, default hub) for a hub caller, the spoke slug for spoke filing. A caller
   * cannot pass from:* itself. Hub callers are capped per UTC day (issueDailyCap, default 50). Audit:
   * repo.write, op issue-create (hub) or spoke-issue (spoke), with data.caller set.
   */
  async createIssue({
    repo,
    title,
    body,
    labels,
    requestId,
    actor,
    audit,
    spoke = null,
    affects = null,
    principal = null,
  }) {
    let r;
    if (spoke) {
      this.requireReadable();
      r = this.resolveSpokeRepo(spoke.slug, repo, {
        op: 'file-issue',
        defaultRepo: this.cfg.spokeIssue?.repo,
      });
    } else {
      this.requirePlatform();
      r = this.resolveIssue(repo);
    }
    const resolvedAudit =
      !spoke && audit == null && principal && principal.kind !== 'hub-agent'
        ? this.writeContext(principal, null)
        : audit;
    const trusted = spoke
      ? {
          audit: `spoke ${spoke.slug}`,
          for: spoke.slug,
          attributionSource: 'principal',
        }
      : trustedIssueAudit(actor, resolvedAudit);
    // requestId travels into the body footer and the audit row; a single token, so no line can be forged.
    const link = requestId == null || requestId === '' ? '' : String(requestId).trim();
    if (link && !/^[A-Za-z0-9-]{1,64}$/.test(link))
      throw new HttpError(400, 'requestId must be a request id (letters, digits, dashes)');
    const caller = spoke
      ? String(spoke.slug || '')
          .trim()
          .toLowerCase()
      : String(this.cfg.issueFrom || 'hub')
          .trim()
          .toLowerCase();
    const fromLabel = this.callerLabel(caller);
    const redTitle = redactSecrets(validateTitle(title));
    const rawBody = String(body == null ? '' : body).slice(0, MAX_ISSUE_BODY_CHARS);
    // Refuse a private key before redaction, the same way a comment does. Redaction would
    // otherwise hide the marker and the key-shaped body would be posted.
    validateCommentBody(rawBody);
    const redBody = redactSecrets(rawBody);
    // Never substitute the raw body. Redaction replaces a secret with a placeholder; if that
    // leaves the body empty, the footer still posts and the secret stays out.
    let text = redBody.text.trim() ? redBody.text : '(body redacted)';
    const who = spoke
      ? `spoke ${spoke.slug}${spoke.persona ? ` (persona ${spoke.persona})` : ''}`
      : publicFooterWho(trusted, this.cfg);
    const footer = [`— ${who}, via Axle MCP`];
    if (link) footer.push(`Request: ${link}`);
    text = stripEmailAttribution(validateCommentBody(`${text}\n\n${footer.join('\n')}`), caller);
    const asked = spoke || labels == null ? [] : this.validateIssueLabels(labels);
    // affects:<deployment> names who else is waiting. The platform hub checks it against
    // known callers. A customer edge forwards the id and does not keep that roster.
    const affectLabel = spoke
      ? ''
      : this.optionalAffects(affects, { checkKnown: !this.shouldDelegate(r) });
    const affectId = affectLabel ? affectLabel.slice('affects:'.length) : '';
    const neutralizeCaller = caller !== 'hub';
    const neutralizeAffects = Boolean(affectId && affectId !== 'hub');
    const needsPrivateLinks = neutralizeCaller || neutralizeAffects;
    const legacyApplied = dedupeLabels([
      ...asked,
      fromLabel,
      ...(affectLabel ? [affectLabel] : []),
    ]);
    const neutralApplied = dedupeLabels([
      ...asked,
      ...(neutralizeCaller ? [NEUTRAL_CALLER_LABEL] : [fromLabel]),
      ...(neutralizeAffects ? [NEUTRAL_CALLER_LABEL] : affectLabel ? [affectLabel] : []),
    ]);
    const redactions = redTitle.total + redBody.total;
    // One filing at a time per caller on this process, so the cap check and the audit row agree.
    return chainLock(this.filingLocks, caller, async () => {
      // Hub callers share one bucket per from: id. Spoke filings are capped on their support rows
      // and on spoke-issue audit rows (spoke-issue.js).
      const room = spoke ? null : await this.assertCallerCap(caller);
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().createIssue({
          repo: r,
          title: redTitle.text,
          body: text,
          labels: neutralApplied,
          caller,
          ...(affectId ? { affects: affectId } : {}),
        });
        const finalLabels = out.labels?.length ? out.labels : neutralApplied;
        await this.finishWrite(actor, r, {
          op: spoke ? 'spoke-issue' : 'issue-create',
          number: out.number,
          labels: finalLabels,
          caller,
          ...(link ? { requestId: link } : {}),
          redactions,
          audit: trusted.audit,
          for: trusted.for,
          attributionSource: trusted.attributionSource,
          ...(trusted.origin ? { origin: trusted.origin } : {}),
          via: 'platform-hub',
          ...(spoke ? { spoke: spoke.slug } : {}),
        });
        return {
          repo: r,
          number: out.number,
          url: out.url,
          labels: finalLabels,
          redactions,
          audit: trusted.audit,
          ...(room ? { remainingToday: Math.max(0, room.cap - room.filedToday - 1) } : {}),
        };
      }
      const useLegacyFallback = needsPrivateLinks && !this.issueCallerLinks;
      if (useLegacyFallback) {
        log.warn('issueCallerLinks store not configured; falling back to legacy labels', {
          repo: r,
          caller,
          affects: affectId || null,
        });
      }
      const targetLabels = useLegacyFallback ? legacyApplied : neutralApplied;
      const requiredLabels = useLegacyFallback
        ? dedupeLabels([fromLabel, ...(affectLabel ? [affectLabel] : [])])
        : dedupeLabels([
            ...(neutralizeCaller ? [NEUTRAL_CALLER_LABEL] : [fromLabel]),
            ...(neutralizeAffects ? [NEUTRAL_CALLER_LABEL] : affectLabel ? [affectLabel] : []),
          ]);
      await this.ensureAppliedLabels(r, targetLabels);
      let out = await this.gh(
        this.github.createIssue(r, { title: redTitle.text, body: text, labels: targetLabels }),
      );
      const presentLabels = new Set(
        (out.labels || []).map((lbl) =>
          String(lbl || '')
            .trim()
            .toLowerCase(),
        ),
      );
      const missingRequired = requiredLabels.filter((lbl) => !presentLabels.has(lbl.toLowerCase()));
      if (missingRequired.length) {
        const added = await this.gh(this.github.addIssueLabels(r, out.number, missingRequired));
        const names = Array.isArray(added) ? added : [];
        out = {
          ...out,
          labels: names.length ? names : dedupeLabels([...(out.labels || []), ...missingRequired]),
        };
      }
      let finalLabels = out.labels?.length ? out.labels : targetLabels;
      if (needsPrivateLinks && !useLegacyFallback) {
        const linksToRecord = [];
        const fallbackLabels = [];
        if (neutralizeCaller) {
          linksToRecord.push({ caller, relation: 'from' });
          fallbackLabels.push(fromLabel);
        }
        if (neutralizeAffects) {
          linksToRecord.push({ caller: affectId, relation: 'affects' });
          fallbackLabels.push(affectLabel);
        }
        try {
          for (const item of linksToRecord) {
            await this.issueCallerLinks.link({
              repo: r,
              issueNumber: out.number,
              caller: item.caller,
              relation: item.relation,
              source: 'filed',
            });
          }
          await this.issueCallerLinks.markMigrated(r, out.number);
        } catch (err) {
          log.warn('issue caller link write failed; falling back to legacy labels', {
            repo: r,
            number: out.number,
            caller,
            affects: affectId || null,
            error: err.message,
          });
          await this.ensureAppliedLabels(r, fallbackLabels);
          const added = await this.gh(this.github.addIssueLabels(r, out.number, fallbackLabels));
          const names = Array.isArray(added) ? added : [];
          finalLabels = names.length
            ? dedupeLabels([...names, ...fallbackLabels])
            : dedupeLabels([...finalLabels, ...fallbackLabels]);
        }
      }
      await this.finishWrite(actor, r, {
        op: spoke ? 'spoke-issue' : 'issue-create',
        number: out.number,
        labels: finalLabels,
        caller,
        ...(link ? { requestId: link } : {}),
        redactions,
        audit: trusted.audit,
        for: trusted.for,
        attributionSource: trusted.attributionSource,
        ...(trusted.origin ? { origin: trusted.origin } : {}),
        ...(spoke ? { spoke: spoke.slug } : {}),
      });
      return {
        repo: r,
        number: out.number,
        url: out.url,
        labels: finalLabels,
        redactions,
        audit: trusted.audit,
        ...(room ? { remainingToday: Math.max(0, room.cap - room.filedToday - 1) } : {}),
      };
    });
  }

  /**
   * File an issue the customer edge already redacted, labeled, and capped. This hub's
   * fleet App performs the GitHub calls. Legacy identifying `from:<caller>` / `affects:<id>`
   * labels from older edges are accepted, stripped before GitHub calls, replaced with the
   * neutral `src:hub` label, and recorded privately in `issue_caller_links`.
   * Redaction and the daily cap run again here. Audited as repo.write on this hub.
   */
  async acceptDelegatedIssue({ repo, title, body, labels, caller, affects = null, actor, edge }) {
    this.requirePlatform();
    const r = this.resolveIssue(repo);
    const who = String(caller || '')
      .trim()
      .toLowerCase();
    const fromLabel = this.callerLabel(who);
    if (who === 'hub') throw new HttpError(400, 'the platform hub files directly');
    const asked = Array.isArray(labels)
      ? labels.map((label) => String(label || '').trim()).filter(Boolean)
      : [];
    const askedFolded = asked.map((label) => label.toLowerCase());
    if (!askedFolded.includes(fromLabel) && !askedFolded.includes(NEUTRAL_CALLER_LABEL)) {
      throw new HttpError(400, `labels must include ${fromLabel} or ${NEUTRAL_CALLER_LABEL}`);
    }
    const allowed = new Set([...DEFAULT_ISSUE_LABELS, ...(this.cfg.issueLabels || [])]);
    const regularLabels = [];
    let affectCount = 0;
    let affectFromLabels = '';
    for (const label of asked) {
      const folded = label.toLowerCase();
      if (folded === fromLabel || folded === NEUTRAL_CALLER_LABEL) continue;
      if (AFFECTS_LABEL_RE.test(folded)) {
        affectCount += 1;
        if (affectCount > 1) throw new HttpError(400, 'at most one affects: label');
        const target = folded.slice('affects:'.length);
        this.assertKnownCaller(target);
        affectFromLabels = target;
        continue;
      }
      if (SPOKE_LABEL_RE.test(folded) || folded.startsWith('from:'))
        throw new HttpError(400, `label ${label} does not match caller ${who}`);
      if (folded.startsWith('affects:'))
        throw new HttpError(400, `label ${label} is not a valid affects label`);
      if (!allowed.has(label)) throw new HttpError(400, `label ${label} is not in the allowed set`);
      regularLabels.push(label);
    }
    const affectFromBodyLabel = this.optionalAffects(affects, { checkKnown: true });
    const affectFromBody = affectFromBodyLabel ? affectFromBodyLabel.slice('affects:'.length) : '';
    if (affectFromBody && affectFromLabels && affectFromBody !== affectFromLabels) {
      throw new HttpError(400, 'affects field conflicts with affects: label');
    }
    const affectId = affectFromBody || affectFromLabels;
    const affectLabel = affectId ? this.affectsLabel(affectId) : '';
    const neutralizeAffects = Boolean(affectId && affectId !== 'hub');
    const legacyApplied = dedupeLabels([
      ...regularLabels,
      fromLabel,
      ...(affectLabel ? [affectLabel] : []),
    ]);
    const neutralApplied = dedupeLabels([
      ...regularLabels,
      NEUTRAL_CALLER_LABEL,
      ...(affectId === 'hub' ? ['affects:hub'] : []),
    ]);
    const redTitle = redactSecrets(validateTitle(title));
    const rawBody = String(body == null ? '' : body).slice(0, MAX_ISSUE_BODY_CHARS);
    validateCommentBody(rawBody);
    const redBody = redactSecrets(rawBody);
    const text = stripEmailAttribution(redBody.text.trim() ? redBody.text : '(body redacted)', who);
    const redactions = redTitle.total + redBody.total;
    return chainLock(this.filingLocks, `delegated:${who}`, async () => {
      const room = await this.assertCallerCap(who);
      const useLegacyFallback = !this.issueCallerLinks;
      if (useLegacyFallback) {
        log.warn('issueCallerLinks store not configured; falling back to legacy labels', {
          repo: r,
          caller: who,
          affects: affectId || null,
        });
      }
      const targetLabels = useLegacyFallback ? legacyApplied : neutralApplied;
      const requiredLabels = useLegacyFallback
        ? dedupeLabels([fromLabel, ...(affectLabel ? [affectLabel] : [])])
        : dedupeLabels([NEUTRAL_CALLER_LABEL, ...(affectId === 'hub' ? ['affects:hub'] : [])]);
      await this.ensureAppliedLabels(r, targetLabels);
      let out = await this.gh(
        this.github.createIssue(r, { title: redTitle.text, body: text, labels: targetLabels }),
      );
      const presentLabels = new Set(
        (out.labels || []).map((lbl) =>
          String(lbl || '')
            .trim()
            .toLowerCase(),
        ),
      );
      const missingRequired = requiredLabels.filter((lbl) => !presentLabels.has(lbl.toLowerCase()));
      if (missingRequired.length) {
        const added = await this.gh(this.github.addIssueLabels(r, out.number, missingRequired));
        const names = Array.isArray(added) ? added : [];
        out = {
          ...out,
          labels: names.length ? names : dedupeLabels([...(out.labels || []), ...missingRequired]),
        };
      }
      let finalLabels = out.labels?.length ? out.labels : targetLabels;
      if (!useLegacyFallback) {
        const linksToRecord = [{ caller: who, relation: 'from' }];
        const fallbackLabels = [fromLabel];
        if (neutralizeAffects) {
          linksToRecord.push({ caller: affectId, relation: 'affects' });
          fallbackLabels.push(affectLabel);
        }
        try {
          for (const item of linksToRecord) {
            await this.issueCallerLinks.link({
              repo: r,
              issueNumber: out.number,
              caller: item.caller,
              relation: item.relation,
              source: 'filed',
            });
          }
          await this.issueCallerLinks.markMigrated(r, out.number);
        } catch (err) {
          log.warn('issue caller link write failed; falling back to legacy labels', {
            repo: r,
            number: out.number,
            caller: who,
            affects: affectId || null,
            error: err.message,
          });
          await this.ensureAppliedLabels(r, fallbackLabels);
          const added = await this.gh(this.github.addIssueLabels(r, out.number, fallbackLabels));
          const names = Array.isArray(added) ? added : [];
          finalLabels = names.length
            ? dedupeLabels([...names, ...fallbackLabels])
            : dedupeLabels([...finalLabels, ...fallbackLabels]);
        }
      }
      await this.finishWrite(actor, r, {
        op: 'issue-create',
        number: out.number,
        labels: finalLabels,
        caller: who,
        edge: edge || null,
        redactions,
        via: 'platform-edge',
      });
      return {
        repo: r,
        number: out.number,
        url: out.url,
        labels: finalLabels,
        redactions,
        remainingToday: Math.max(0, room.cap - room.filedToday - 1),
      };
    });
  }

  /** Create any label the repo does not already have. A missing label is a GitHub 422. */
  async ensureAppliedLabels(repo, labels) {
    for (const label of labels) {
      const neutral =
        String(label || '')
          .trim()
          .toLowerCase() === NEUTRAL_CALLER_LABEL;
      const attribution = SPOKE_LABEL_RE.test(label);
      const affects = AFFECTS_LABEL_RE.test(label);
      await this.gh(
        this.github.ensureIssueLabel(
          repo,
          label,
          neutral
            ? {
                color: '006B75',
                description:
                  'Hub admin bot or neutral platform issue attribution. Applied by the platform.',
              }
            : attribution
              ? {
                  color: '5319E7',
                  description:
                    'Axle caller attribution. Applied by the platform; callers cannot set this label.',
                }
              : affects
                ? {
                    color: '0E8A16',
                    description:
                      'Deployment this issue affects. Applied by the platform; callers cannot set this label.',
                  }
                : { color: 'EDEDED', description: 'Label accepted by Axle issue filing.' },
        ),
      );
    }
  }

  /**
   * Resolve `from` and `affects` caller sets for an issue across neutral (`src:hub` + private
   * links) and legacy (`from:<id>` / `affects:<id>`) labels. Lazily seeds legacy non-hub links
   * while unmigrated, and conservatively marks an issue migrated once `src:hub` is present and
   * a linked legacy label has been removed. Any store read or write failure fails closed for
   * non-hub attribution (neither `src:hub` nor legacy non-hub labels grant access), while generic
   * `from:hub` / `affects:hub` remain unchanged. When no link store is wired, legacy non-hub
   * labels are honored only on issues without `src:hub`.
   */
  async callerRelations(repo, number, labels) {
    const normalizedLabels = new Set(
      (Array.isArray(labels) ? labels : [])
        .map((lbl) =>
          String(lbl || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );
    const hasNeutral = normalizedLabels.has(NEUTRAL_CALLER_LABEL);
    const legacy = extractLegacyCallerLinks(normalizedLabels);
    const from = new Set();
    const affects = new Set();
    if (normalizedLabels.has('from:hub')) from.add('hub');
    if (normalizedLabels.has('affects:hub')) affects.add('hub');
    if (!hasNeutral && legacy.length === 0) {
      return { from, affects, migrated: false, storeFailed: false };
    }
    if (!this.issueCallerLinks) {
      if (!hasNeutral) {
        for (const item of legacy) {
          if (item.relation === 'from') from.add(item.caller);
          else if (item.relation === 'affects') affects.add(item.caller);
        }
      }
      return { from, affects, migrated: false, storeFailed: false };
    }
    let migrated = false;
    let links = [];
    let storeOk = false;
    let allowLegacy = false;
    try {
      migrated = Boolean(await this.issueCallerLinks.isMigrated(repo, number));
      links = await this.issueCallerLinks.linksForIssue(repo, number);
      if (!migrated) {
        for (const item of legacy) {
          const exists = links.some(
            (l) => l.caller === item.caller && l.relation === item.relation,
          );
          if (!exists) {
            const saved = await this.issueCallerLinks.link({
              repo,
              issueNumber: number,
              caller: item.caller,
              relation: item.relation,
              source: 'legacy',
            });
            links.push(saved);
          }
        }
        if (
          hasNeutral &&
          links.some(
            (l) => l.caller !== 'hub' && !normalizedLabels.has(`${l.relation}:${l.caller}`),
          )
        ) {
          await this.issueCallerLinks.markMigrated(repo, number);
          migrated = true;
        }
      }
      storeOk = true;
      allowLegacy = !migrated;
    } catch (err) {
      log.warn('issue caller link lookup failed; failing closed for non-hub attribution', {
        repo,
        number,
        error: err.message,
      });
      migrated = false;
      links = [];
      storeOk = false;
      allowLegacy = false;
    }
    if (hasNeutral && storeOk) {
      for (const link of links) {
        if (link.relation === 'from') from.add(link.caller);
        else if (link.relation === 'affects') affects.add(link.caller);
      }
    }
    if (allowLegacy) {
      for (const item of legacy) {
        if (item.relation === 'from') from.add(item.caller);
        else if (item.relation === 'affects') affects.add(item.caller);
      }
    }
    return { from, affects, migrated: storeOk ? migrated : false, storeFailed: !storeOk };
  }

  async callerLinked(repo, number, caller, labels) {
    const who = String(caller || '')
      .trim()
      .toLowerCase();
    if (!who) return false;
    const rel = await this.callerRelations(repo, number, labels);
    return rel.from.has(who) || rel.affects.has(who);
  }

  async observeIssueAttribution(repo, number, labels) {
    if (!this.issueCallerLinks || !Array.isArray(labels) || !labels.length) return;
    const relevant = labels.some((lbl) => {
      const folded = String(lbl || '')
        .trim()
        .toLowerCase();
      return (
        folded === NEUTRAL_CALLER_LABEL ||
        (SPOKE_LABEL_RE.test(folded) && folded !== 'from:hub') ||
        (AFFECTS_LABEL_RE.test(folded) && folded !== 'affects:hub')
      );
    });
    if (!relevant) return;
    await this.callerRelations(repo, number, labels);
  }

  /** A deployment id safe to use in from: and affects: labels. */
  callerId(id) {
    const s = String(id || '')
      .trim()
      .toLowerCase();
    if (!CALLER_ID_RE.test(s)) throw new HttpError(400, 'deployment id must look like hub or acme');
    return s;
  }

  /** `affects:<id>`. Callers pass the id; they do not pass the label. */
  affectsLabel(id) {
    const label = `affects:${this.callerId(id)}`;
    if (!AFFECTS_LABEL_RE.test(label))
      throw new HttpError(400, 'affects must be a deployment id such as hub or acme');
    return label;
  }

  /** Optional list filters. Empty inputs add nothing, so an unfiltered list is unchanged. */
  coordinationLabels(from, affects) {
    const labels = [];
    if (from != null && from !== '') labels.push(this.callerLabel(this.callerId(from)));
    if (affects != null && affects !== '') labels.push(this.affectsLabel(affects));
    return labels;
  }

  /**
   * Deployments this hub will name on an issue: itself, the platform hub, and every
   * inbound platform caller. A customer edge does not hold that roster.
   */
  knownCallers() {
    const ids = new Set(['hub']);
    const self = String(this.cfg.issueFrom || '')
      .trim()
      .toLowerCase();
    if (CALLER_ID_RE.test(self)) ids.add(self);
    for (const caller of Object.values(this.cfg.platformCallers || {})) {
      const id = String(caller || '')
        .trim()
        .toLowerCase();
      if (CALLER_ID_RE.test(id)) ids.add(id);
    }
    return ids;
  }

  assertKnownCaller(id) {
    const known = this.knownCallers();
    if (!known.has(id)) {
      throw new HttpError(
        400,
        `affects:${id} is not a known deployment (${[...known].sort().join(', ')})`,
      );
    }
  }

  optionalAffects(affects, { checkKnown }) {
    if (affects == null || affects === '') return '';
    const label = this.affectsLabel(affects);
    if (checkKnown) this.assertKnownCaller(label.slice('affects:'.length));
    return label;
  }

  /**
   * Opt-out by default: hub and verified platformCallers edges may comment on their own
   * from:/affects: issues unless REPOS_ISSUE_COMMENT_ENABLED is off or the caller is in
   * REPOS_ISSUE_COMMENT_OPT_OUT. A non-empty REPOS_ISSUE_COMMENT_CALLERS list narrows
   * comments to those callers. Unknown callers are always refused fail-closed.
   */
  assertCommentEnabled(caller) {
    if (this.cfg.issueCommentEnabled === false) {
      throw new HttpError(403, 'issue comments are disabled (REPOS_ISSUE_COMMENT_ENABLED is off)');
    }
    const optedOut = new Set(
      (this.cfg.issueCommentOptOut || []).map((id) => String(id).trim().toLowerCase()),
    );
    if (optedOut.has(caller)) {
      throw new HttpError(
        403,
        `issue comments are opted out for ${caller} (listed in REPOS_ISSUE_COMMENT_OPT_OUT)`,
      );
    }
    const explicit = (this.cfg.issueCommentCallers || [])
      .map((id) => String(id).trim().toLowerCase())
      .filter(Boolean);
    if (explicit.length) {
      if (!explicit.includes(caller)) {
        throw new HttpError(
          403,
          `issue comments are off for ${caller} (not listed in REPOS_ISSUE_COMMENT_CALLERS)`,
        );
      }
      return;
    }
    if (!this.knownCallers().has(caller)) {
      throw new HttpError(403, `issue comments are off for ${caller} (unknown deployment caller)`);
    }
  }

  async assertCommentCap(caller) {
    const cap = Math.max(
      1,
      Number(this.cfg.issueCommentDailyCap) || ISSUE_COMMENT_DEFAULT_DAILY_CAP,
    );
    const since = utcDayStartMs(this.now());
    let postedToday = 0;
    if (typeof this.audit?.countIssueFilings === 'function') {
      postedToday = await this.audit.countIssueFilings(this.cfg.hubSlug, caller, since, [
        'issue-comment',
      ]);
    }
    if (postedToday >= cap) {
      throw new HttpError(
        429,
        `caller ${caller} posted ${postedToday} issue comments today (cap ${cap}); comment again tomorrow`,
      );
    }
    return { postedToday, cap };
  }

  /** Redact, refuse a private key, and append the attribution footer. The secret never reaches GitHub. */
  prepareIssueComment(body, audit) {
    const raw = String(body == null ? '' : body);
    if (!raw.trim()) throw new HttpError(400, 'body is required');
    if (raw.length > MAX_ISSUE_COMMENT_CHARS)
      throw new HttpError(400, `body exceeds ${MAX_ISSUE_COMMENT_CHARS} chars`);
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw))
      throw new HttpError(400, 'body looks like a private key and was not posted');
    const red = redactSecrets(raw);
    const who = publicFooterWho(audit, this.cfg);
    if (!who) throw new HttpError(400, 'audit is required');
    const footer = `\n\n— ${who}, via Axle MCP`;
    const text = red.text.trim() ? red.text : '(body redacted)';
    const posted = stripEmailAttribution(`${text}${footer}`, deploymentPublicSlug(this.cfg));
    if (posted.length > MAX_ISSUE_COMMENT_CHARS) {
      throw new HttpError(
        400,
        `body exceeds ${MAX_ISSUE_COMMENT_CHARS} chars once the attribution footer is added`,
      );
    }
    return { text: posted, redactions: red.total };
  }

  async assertOwnsIssue(repo, number, caller) {
    const issue = await this.gh(this.github.getIssue(repo, number));
    if (issue.pullRequest)
      throw new HttpError(403, 'pull requests are not updated through issue coordination');
    const fromLabel = this.callerLabel(caller);
    const affects = this.affectsLabel(caller);
    const labels = issue.labels || [];
    if (!(await this.callerLinked(repo, number, caller, labels))) {
      throw new HttpError(
        403,
        `only ${fromLabel} or ${affects} may comment as this caller, and this issue carries neither; other deployments are read-only`,
      );
    }
    return issue;
  }

  /**
   * The one new write. `comment` posts a redacted status note on an issue labeled
   * from:<this caller> or affects:<this caller>. Every other action is refused
   * before GitHub is asked. Closing stays with a person or the product agent.
   */
  async issueCoordination({ repo, number, body, action, actor, audit, principal = null }) {
    const act = action == null || action === '' ? 'comment' : String(action).trim().toLowerCase();
    if (REFUSED_ISSUE_ACTIONS.includes(act)) {
      throw new HttpError(
        403,
        `edge callers cannot ${act} a platform issue; close, reopen, relabel, assign, and edit stay with a person or the product agent`,
      );
    }
    if (act !== 'comment') throw new HttpError(400, 'action must be comment');
    const resolvedAudit =
      audit == null && principal && principal.kind !== 'hub-agent'
        ? this.writeContext(principal, null)
        : audit;
    return this.issueComment({ repo, number, body, actor, audit: resolvedAudit });
  }

  /**
   * Comment on an issue this deployment filed or that is labeled affects:<this caller>.
   * A customer edge redacts, caps, and forwards; the platform hub checks the caller
   * list, the from: or affects: label, and posts.
   * Audited as repo.write op issue-comment on each edge that accepts it.
   */
  async issueComment({ repo, number, body, actor, audit }) {
    this.requirePlatform();
    const r = this.resolveIssue(repo);
    const n = validateNumber(number);
    const caller = String(this.cfg.issueFrom || 'hub')
      .trim()
      .toLowerCase();
    this.callerLabel(caller);
    const trusted = trustedIssueAudit(actor, audit);
    const prepared = this.prepareIssueComment(body, trusted);
    return chainLock(this.filingLocks, `comment:${caller}`, async () => {
      const room = await this.assertCommentCap(caller);
      if (this.shouldDelegate(r)) {
        const out = await this.requireDelegate().comment(n, {
          repo: r,
          body: prepared.text,
          caller,
        });
        await this.finishWrite(actor, r, {
          op: 'issue-comment',
          number: n,
          caller,
          chars: prepared.text.length,
          redactions: prepared.redactions,
          audit: trusted.audit,
          for: trusted.for,
          attributionSource: trusted.attributionSource,
          ...(trusted.origin ? { origin: trusted.origin } : {}),
          via: 'platform-hub',
        });
        return {
          repo: r,
          number: n,
          id: out.id,
          url: out.url,
          redactions: prepared.redactions,
          audit: trusted.audit,
          remainingToday: Math.max(0, room.cap - room.postedToday - 1),
        };
      }
      this.assertCommentEnabled(caller);
      await this.assertOwnsIssue(r, n, caller);
      const out = await this.gh(this.github.createIssueComment(r, n, prepared.text));
      await this.finishWrite(actor, r, {
        op: 'issue-comment',
        number: n,
        caller,
        chars: prepared.text.length,
        redactions: prepared.redactions,
        audit: trusted.audit,
        for: trusted.for,
        attributionSource: trusted.attributionSource,
        ...(trusted.origin ? { origin: trusted.origin } : {}),
      });
      return {
        repo: r,
        number: n,
        id: out.id,
        url: out.url,
        redactions: prepared.redactions,
        audit: trusted.audit,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /**
   * Post a comment the customer edge already redacted and capped. This hub checks
   * the caller list and that the issue is labeled from:<that caller> or
   * affects:<that caller>, then uses its own fleet App. Audited as repo.write on
   * this hub. The body is not stored.
   */
  async acceptDelegatedComment({ repo, number, body, caller, actor, edge }) {
    this.requirePlatform();
    const r = this.resolveIssue(repo);
    const n = validateNumber(number);
    const who = String(caller || '')
      .trim()
      .toLowerCase();
    const verified = String(edge || '')
      .trim()
      .toLowerCase();
    if (!who || who !== verified)
      throw new HttpError(403, 'the comment caller must be the verified platform edge');
    if (who === 'hub') throw new HttpError(400, 'the platform hub comments directly');
    this.callerLabel(who);
    this.assertCommentEnabled(who);
    const raw = String(body == null ? '' : body);
    if (!raw.trim()) throw new HttpError(400, 'body is required');
    if (raw.length > MAX_ISSUE_COMMENT_CHARS)
      throw new HttpError(400, `body exceeds ${MAX_ISSUE_COMMENT_CHARS} chars`);
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(raw))
      throw new HttpError(400, 'body looks like a private key and was not posted');
    const red = redactSecrets(raw);
    const text = stripEmailAttribution(red.text.trim() ? red.text : '(body redacted)', who);
    return chainLock(this.filingLocks, `comment:${who}`, async () => {
      const room = await this.assertCommentCap(who);
      await this.assertOwnsIssue(r, n, who);
      const out = await this.gh(this.github.createIssueComment(r, n, text));
      await this.finishWrite(actor, r, {
        op: 'issue-comment',
        number: n,
        caller: who,
        edge: verified,
        chars: text.length,
        redactions: red.total,
        via: 'platform-edge',
      });
      return {
        repo: r,
        number: n,
        id: out.id,
        url: out.url,
        redactions: red.total,
        remainingToday: Math.max(0, room.cap - room.postedToday - 1),
      };
    });
  }

  /**
   * Post a redacted `[hub-agent]` `## hub-verify:` comment and apply its authoritative
   * label diff (`computeHubVerifyLabelDiff`) for a testbed verification outcome.
   * Fail closed with 403 unless:
   *   - delegated (`edge` set): `edge` matches `caller` (case-insensitive) AND `edge` is
   *     explicitly listed in `cfg.platformTestbedCallers`; or
   *   - local (no `edge`): `cfg.deploymentTier === 'testbed'`.
   */
  async reportTestbedVerify({
    repo,
    number,
    outcome,
    build = '',
    issueUrl = '',
    checked = [],
    failed = [],
    notChecked = [],
    body = null,
    caller = null,
    actor = '',
    edge = null,
  }) {
    const r = this.resolveIssue(repo);
    const n = validateNumber(number);
    const verifiedEdge = edge == null ? '' : String(edge).trim().toLowerCase();
    const isDelegated = Boolean(verifiedEdge);
    let reportCaller;

    if (isDelegated) {
      const who = String(caller || '')
        .trim()
        .toLowerCase();
      if (!who || who !== verifiedEdge) {
        throw new HttpError(403, 'testbed verification caller must match verified platform edge');
      }
      const allowedCallers = new Set(
        (Array.isArray(this.cfg.platformTestbedCallers) ? this.cfg.platformTestbedCallers : [])
          .map((c) =>
            String(c || '')
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      );
      if (!allowedCallers.has(verifiedEdge)) {
        throw new HttpError(
          403,
          `platform edge ${verifiedEdge} is not authorized to report testbed verification (PLATFORM_REPOS_TESTBED_CALLERS)`,
        );
      }
      reportCaller = verifiedEdge;
    } else {
      if (this.cfg.deploymentTier !== 'testbed') {
        throw new HttpError(403, 'testbed verification reports are restricted to testbed hubs');
      }
      reportCaller = String(caller || this.cfg.issueFrom || 'hub')
        .trim()
        .toLowerCase();
    }

    let formatted;
    let buildVal = String(build ?? '').trim();
    if (typeof body === 'string' && body.trim()) {
      if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(body)) {
        throw new HttpError(400, 'hub-verify comment must not contain private key material');
      }
      const redacted = redactSecrets(body);
      if (redacted.text.length > MAX_ISSUE_COMMENT_CHARS) {
        throw new HttpError(
          400,
          `hub-verify comment exceeds maximum length of ${MAX_ISSUE_COMMENT_CHARS} characters`,
        );
      }
      const parsed = parseHubVerifyComment(redacted.text);
      if (!parsed) {
        throw new HttpError(400, 'body must be a valid [hub-agent] ## hub-verify comment');
      }
      if (
        outcome != null &&
        String(outcome).trim() !== '' &&
        String(outcome).trim().toUpperCase() !== parsed.outcome
      ) {
        throw new HttpError(400, 'outcome does not match hub-verify comment header');
      }
      formatted = {
        text: redacted.text,
        redactions: redacted.total,
        outcome: parsed.outcome,
      };
      if (!buildVal) buildVal = parsed.build;
    } else {
      formatted = formatHubVerifyComment({
        outcome,
        issueUrl,
        build: buildVal,
        checked,
        failed,
        notChecked,
        deployment: isDelegated ? verifiedEdge : reportCaller || this.cfg.deploymentTier,
      });
    }

    const diff = computeHubVerifyLabelDiff(formatted.outcome);

    if (!isDelegated && this.shouldDelegate(r)) {
      const out = await this.requireDelegate().reportTestbedVerify(n, {
        repo: r,
        outcome: formatted.outcome,
        build: buildVal,
        issueUrl,
        checked,
        failed,
        notChecked,
        body: formatted.text,
        caller: reportCaller,
      });
      await this.finishWrite(actor, r, {
        op: 'testbed-verify-report',
        number: n,
        outcome: formatted.outcome,
        build: buildVal,
        redactions: formatted.redactions,
        labelsAdded: out?.labelsAdded || diff.add,
        labelsRemoved: out?.labelsRemoved || diff.remove,
        caller: reportCaller,
        via: 'platform-hub',
      });
      return out;
    }

    this.requirePlatform();
    const comment = await this.gh(this.github.createIssueComment(r, n, formatted.text));
    const labelsAdded = [];
    if (diff.add.length) {
      await this.gh(this.github.addIssueLabels(r, n, diff.add));
      labelsAdded.push(...diff.add);
    }
    const labelsRemoved = [];
    for (const lbl of diff.remove) {
      try {
        await this.gh(this.github.removeIssueLabel(r, n, lbl));
        labelsRemoved.push(lbl);
      } catch (err) {
        if (Number(err?.status) !== 404) throw err;
      }
    }
    await this.finishWrite(actor, r, {
      op: 'testbed-verify-report',
      number: n,
      outcome: formatted.outcome,
      build: buildVal,
      redactions: formatted.redactions,
      labelsAdded,
      labelsRemoved,
      caller: reportCaller,
      ...(isDelegated ? { edge: verifiedEdge, via: 'platform-edge' } : {}),
    });
    return {
      repo: r,
      number: n,
      id: comment?.id ?? null,
      url: comment?.url ?? null,
      outcome: formatted.outcome,
      build: buildVal,
      redactions: formatted.redactions,
      labelsAdded,
      labelsRemoved,
    };
  }

  async openPull({ repo, title, head, base, body, draft, actor, audit, principal = null }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const t = validateTitle(title);
    let headRef = validateBranchName(head);
    const baseRef = base == null || base === '' ? 'main' : validateBranchName(base);
    const text = body == null || body === '' ? '' : validateCommentBody(body);
    // Server-side coding-agent guardrail (#2323, #2285): lock destination branch to agent/<tool>/*
    // and force draft: true unconditionally, regardless of what caller passed.
    let asDraft = draft !== false;
    if (principal?.kind === CODING_AGENT_KIND) {
      if (
        principal.binding !== 'hub' ||
        !SAFE_AGENT_TOOL_RE.test(String(principal.agentTool || ''))
      ) {
        throw new HttpError(403, 'coding-agent principal must be bound to hub with a valid tool');
      }
      try {
        headRef = validateAgentBranch(principal.agentTool, headRef);
      } catch (err) {
        throw new HttpError(403, err.message || 'head branch violates coding-agent prefix');
      }
      asDraft = true;
    }
    const pr = await this.gh(
      this.github.createPullRequest(r, {
        title: t,
        head: headRef,
        base: baseRef,
        body: text,
        draft: asDraft,
      }),
    );
    await this.finishWrite(actor, r, {
      op: 'pull-open',
      number: pr.number,
      draft: pr.draft,
      head: headRef,
      base: baseRef,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      number: pr.number,
      url: pr.url,
      state: pr.state,
      draft: pr.draft,
      head: pr.headRef,
      base: pr.baseRef,
      audit: audit.audit,
    };
  }

  async setPullState({ repo, number, state, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const st = String(state || '')
      .trim()
      .toLowerCase();
    if (st !== 'open' && st !== 'closed') throw new HttpError(400, 'state must be open or closed');
    const pr = await this.gh(this.github.updatePullRequest(r, n, { state: st }));
    await this.finishWrite(actor, r, {
      op: st === 'closed' ? 'pull-close' : 'pull-reopen',
      number: n,
      state: pr.state,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, state: pr.state, merged: pr.merged, audit: audit.audit };
  }

  async setIssueState({ repo, number, state, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const st = String(state || '')
      .trim()
      .toLowerCase();
    if (st !== 'open' && st !== 'closed') throw new HttpError(400, 'state must be open or closed');
    const issue = await this.gh(this.github.updateIssue(r, n, { state: st }));
    await this.finishWrite(actor, r, {
      op: st === 'closed' ? 'issue-close' : 'issue-reopen',
      number: n,
      state: issue.state,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      number: n,
      state: issue.state,
      url: issue.url || null,
      audit: audit.audit,
    };
  }

  async setDraft({ repo, number, draft, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const out = draft
      ? await this.gh(this.github.convertPullRequestToDraft(r, n))
      : await this.gh(this.github.markPullRequestReady(r, n));
    await this.finishWrite(actor, r, {
      op: draft ? 'pull-draft' : 'pull-ready',
      number: n,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, ...out, audit: audit.audit };
  }

  async requestReviews({ repo, number, reviewers, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const logins = validateLogins(reviewers, 'reviewers');
    const out = await this.gh(this.github.requestReviewers(r, n, logins));
    await this.finishWrite(actor, r, {
      op: 'pull-reviewers',
      number: n,
      reviewers: logins,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, requested: out.requested, audit: audit.audit };
  }

  /**
   * Post a review as the fleet App. This does not call Reviews.autoMerge and the fleet App's
   * approval does not satisfy the merge gate (that gate looks for the reviewer App or a reserved human).
   */
  async submitReview({ repo, number, event, body, actor, callerKind = '', audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const ev = String(event || '')
      .trim()
      .toUpperCase();
    if (!REVIEW_EVENTS.includes(ev))
      throw new HttpError(400, `event must be one of ${REVIEW_EVENTS.join(', ')}`);
    if (ev === 'APPROVE') {
      await this.assertNotDispatcher({
        repo: r,
        number: n,
        actor,
        callerKind,
        op: 'self-approval',
      });
    }
    const text = ev === 'APPROVE' && (body == null || body === '') ? '' : validateCommentBody(body);
    const out = await this.gh(
      this.github.createPullRequestReview(r, n, { event: ev, body: text || ' ' }),
    );
    await this.finishWrite(actor, r, {
      op: 'pull-review',
      number: n,
      event: ev,
      reviewId: out.id,
      chars: text.length,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      number: n,
      id: out.id,
      state: out.state,
      url: out.url,
      event: ev,
      countsAsReviewerApproval: false,
      audit: audit.audit,
    };
  }

  async setLabels({ repo, number, add, remove, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const added = add == null ? [] : validateLabels(add, 'add');
    const removed = remove == null ? [] : validateLabels(remove, 'remove');
    if (!added.length && !removed.length) throw new HttpError(400, 'add or remove is required');
    if (added.length) await this.gh(this.github.addIssueLabels(r, n, added));
    for (const label of removed) await this.gh(this.github.removeIssueLabel(r, n, label));
    await this.finishWrite(actor, r, {
      op: 'labels',
      number: n,
      add: added,
      remove: removed,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, added, removed, audit: audit.audit };
  }

  async updateBranch({ repo, number, expectedHeadSha, actor, audit }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const sha =
      expectedHeadSha == null || expectedHeadSha === ''
        ? ''
        : validateSha(expectedHeadSha, 'expectedHeadSha');
    const out = await this.gh(
      this.github.updatePullRequestBranch(r, n, { expectedHeadSha: sha || undefined }),
    );
    await this.finishWrite(actor, r, {
      op: 'pull-update-branch',
      number: n,
      expectedHeadSha: sha || null,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, number: n, message: out.message, url: out.url, audit: audit.audit };
  }

  /** Create a branch ref. File commits stay on the runner (POST /api/runners). */
  async createBranch({ repo, name, from, actor, audit, principal = null }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    let branch = validateBranchName(name);
    if (principal?.kind === CODING_AGENT_KIND) {
      try {
        branch = validateAgentBranch(principal.agentTool, branch);
      } catch (err) {
        throw new HttpError(403, err.message || 'branch violates coding-agent prefix');
      }
    }
    const source = String(from || '').trim();
    if (!source) throw new HttpError(400, 'from is required (a branch name or a 40-character sha)');
    const sha = SHA_RE.test(source)
      ? source.toLowerCase()
      : await this.gh(this.github.headSha(r, validateBranchName(source)));
    const out = await this.gh(this.github.createBranch(r, { name: branch, sha }));
    await this.finishWrite(actor, r, {
      op: 'branch-create',
      branch,
      sha: out.sha,
      audit: audit.audit,
      for: audit.for,
    });
    return { repo: r, ref: out.ref, sha: out.sha, push: 'POST /api/runners', audit: audit.audit };
  }

  /**
   * Runner work is a pull request the fleet GitHub App opened, or one that
   * carries a runner commit. A person's pull request with neither keeps
   * today's merge rule when the F1 flag is on. Site-preview pushes do not
   * open a pull request, so they are not this check.
   */
  async runnerAuthored(pr, repo, number) {
    if (typeof this.github?.botLogin !== 'function') return false;
    let botLogin = null;
    try {
      const bot = await this.github.botLogin();
      botLogin = bot;
      if (bot && pr?.author === bot) return true;
    } catch (err) {
      log.warn('fleet app login lookup failed', { error: err.message });
      if (/\[bot\]$/.test(String(pr?.author || ''))) return true;
    }
    if (typeof this.github.pullRequestCommits !== 'function') return false;
    let commits;
    try {
      commits = await this.github.pullRequestCommits(repo, number);
    } catch (err) {
      log.warn('pull request commits lookup failed', { repo, number, error: err.message });
      return true;
    }
    return runnerCommitPresent(commits, { botLogin, runnerAuthor: runnerAuthorOf(this.cfg) });
  }

  async runnerDispatchersFor(repo, number, headRef = null) {
    if (typeof this.runnerDispatchers !== 'function') return [];
    let resolvedHead = headRef;
    if (!resolvedHead && typeof this.github?.pullRequest === 'function') {
      try {
        const pr = await this.github.pullRequest(repo, number);
        resolvedHead = pr?.headRef || null;
      } catch {
        resolvedHead = null;
      }
    }
    const found = await this.runnerDispatchers(repo, number, resolvedHead);
    return Array.isArray(found) ? found : [];
  }

  /**
   * Fail closed when a non-exempt caller (`callerKind` not `human` or `hub`) matches a
   * runner dispatcher for `(repo, number, headRef)`.
   */
  async assertNotDispatcher({
    repo,
    number,
    headRef = null,
    actor = '',
    callerKind = '',
    op = 'merge',
  }) {
    if (isDispatcherLockExempt(callerKind)) return [];
    let dispatchers;
    try {
      dispatchers = await this.runnerDispatchersFor(repo, number, headRef);
    } catch (err) {
      throw new HttpError(
        403,
        `${op} refused: runner dispatcher could not be verified (${String(err?.message || err).slice(0, 160)})`,
      );
    }
    if (matchesDispatcherIdentity(actor, dispatchers)) {
      throw new HttpError(
        403,
        `${op} refused: dispatcher ${actor || callerKind} cannot ${op === 'merge' ? 'merge' : 'approve'} its own dispatched pull request`,
      );
    }
    return dispatchers;
  }

  /**
   * Review rows the Control API recorded for this pull request. Null when the
   * lookup fails, so the F1 gate refuses instead of trusting GitHub's commit_id.
   * An unwired lookup is an empty list: a GitHub approval alone does not pass.
   */
  async recordedApprovalsFor(repo, number, opts = {}) {
    if (typeof this.recordedApprovals !== 'function') return [];
    try {
      const rows = await this.recordedApprovals(repo, number, opts);
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      log.warn('recorded review lookup failed', { repo, number, error: err.message });
      return null;
    }
  }

  async reviewerLogins() {
    const set = new Set(this.cfg.mergeReviewerLogins || []);
    if (this.reviewerGithub && typeof this.reviewerGithub.botLogin === 'function') {
      try {
        set.add(await this.reviewerGithub.botLogin());
      } catch (err) {
        log.warn('reviewer app login lookup failed', { error: err.message });
      }
    }
    return [...set];
  }

  async mergePolicy() {
    if (this.loadPolicy) return this.loadPolicy();
    return loadMergeClasses({
      github: this.github,
      fleet: this.cfg.fleet,
      path: this.cfg.mergeClassesPath,
    });
  }

  /**
   * Explicit merge. Does not call Reviews.autoMerge and does not consult REVIEW_AUTO_MERGE.
   * Class is recomputed from the files on the current head. Class core stays refused for hub agents. An explicit fleet grant admits
   * green/a/b after green checks; otherwise existing approval rules apply.
   * When the base branch has a merge queue, the pull request is enqueued and the position
   * is returned. The queue's merge group run is the up-to-date test, so a BEHIND head is
   * not updated first. Strict status checks stay on. When the repository has no queue, a
   * BEHIND head is updated once from the base when that class is green or yellow and the
   * checks on this head are already green, then refused (409) so the caller waits for the
   * new head. Class b and core are not updated on that path.
   */
  async merge({ repo, number, sha, actor, audit, callerKind }) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const n = validateNumber(number);
    const expected = sha == null || sha === '' ? '' : validateSha(sha);
    const pr = await this.gh(this.github.pullRequest(r, n));
    if (pr.merged) throw new HttpError(409, 'pull request is already merged');
    if (pr.state !== 'open') throw new HttpError(409, `pull request is ${pr.state}`);
    if (pr.draft) throw new HttpError(409, 'pull request is a draft');
    // A behind head is often mergeable: true. Conflicts (dirty) and other states stay refused here.
    // The behind head is updated below, after the class and check gates, and only for green or yellow.
    if (pr.mergeable === false && !isBehindBase(pr))
      throw new HttpError(409, `pull request is not mergeable (${pr.mergeableState})`);
    if (expected && String(pr.headSha || '').toLowerCase() !== expected)
      throw new HttpError(409, 'head moved; re-read the pull request and merge that sha');
    let policy;
    try {
      policy = await this.mergePolicy();
    } catch (err) {
      throw new HttpError(
        403,
        `merge refused: merge class could not be read (${String(err.message || err).slice(0, 200)})`,
      );
    }
    const files = await this.gh(this.github.pullRequestFiles(r, n));
    // Path colour, then the label-free spoke-pack-pin lift (class a) read from this head's patch.
    const labelled = await colourWithLift({
      github: this.github,
      repo: r,
      number: n,
      headSha: pr.headSha,
      files,
      policy,
    });
    const mergeClass = labelled.mergeClass;
    const reviews = await this.gh(
      this.github.listPullRequestReviews(r, n, { perPage: 100, page: 1 }),
    );
    const checks = pr.headSha
      ? await this.readChecks(r, pr.headSha)
      : { pending: 0, failed: 0, total: 0, names: [] };
    if (checks.unavailable)
      throw new HttpError(
        409,
        `merge refused: CI is unavailable (${checks.unavailable}${checks.missing?.length ? `: ${checks.missing.join(', ')}` : ''}). Accept the App installation's checks:read and statuses:read grants, then retry with a token minted after that acceptance.`,
      );
    const dispatchers = await this.assertNotDispatcher({
      repo: r,
      number: n,
      headRef: pr.headRef,
      actor,
      callerKind,
      op: 'merge',
    });
    if (
      this.cfg.requireIndependentVerification === true &&
      (this.cfg.reviewAllSources === true || (await this.runnerAuthored(pr, r, n)))
    ) {
      let requiredChecks = [];
      try {
        if (typeof this.github.requiredStatusContexts !== 'function') {
          throw new Error('requiredStatusContexts is not a function');
        }
        requiredChecks = await this.github.requiredStatusContexts(r, pr.baseRef);
      } catch (err) {
        requiredChecks = [];
        log.warn('required status contexts lookup failed', {
          repo: r,
          branch: pr.baseRef,
          error: err.message,
        });
      }
      const recordedApprovals = await this.recordedApprovalsFor(r, n, {
        headRef: pr.headRef || null,
      });
      const gap =
        recordedApprovals == null
          ? { ok: false, kind: 'review', reason: 'review rows could not be read' }
          : independentMergeGap({
              checks,
              reviews,
              sha: pr.headSha,
              mergeClass,
              reviewerLogins: await this.reviewerLogins(),
              humanLogins: this.cfg.mergeHumanLogins || [],
              callerKind,
              hubAdminMergeWithoutApproval: policy.hubAdmin?.mergeWithoutApproval === true,
              requiredChecks,
              recordedApprovals,
              hubSlug: this.cfg.hubSlug,
            });
      if (!gap.ok) {
        const reason = gap.reason;
        await this.audit.append({
          slug: this.cfg.hubSlug,
          event: 'review.merge-skipped',
          actor,
          subject: `${r}#${n}`,
          data: {
            reason,
            unverified: true,
            sha: pr.headSha,
            kind: gap.kind,
            required: requiredChecks.length,
            repo: r,
            number: n,
            mergeClass,
          },
        });
        throw new HttpError(409, `merge refused: ${reason}`);
      }
    }
    const decision = assertCanMerge({
      mergeClass,
      reviews,
      checks,
      author: pr.author,
      reviewerLogins: await this.reviewerLogins(),
      humanLogins: this.cfg.mergeHumanLogins || [],
      callerKind,
      actor,
      dispatchers,
      hubAdminMergeWithoutApproval: policy.hubAdmin?.mergeWithoutApproval === true,
      hubAgentMergeClasses: policy.hubAgent?.mergeWhenGreen || [],
    });
    // Checks on this head are already green (assertCanMerge). A queue on the base branch
    // enqueues this head, including one GitHub reports BEHIND: the merge group commit is
    // the up-to-date test, and strict stays on. With no queue, a BEHIND green or yellow
    // head is updated once and not merged. Class b and core are not updated on that path.
    const queue = await this.mergeQueueStatus(r, n);
    if (isBehindBase(pr) && queue.enabled !== true)
      await this.updateBehindHead({
        repo: r,
        number: n,
        sha: pr.headSha,
        actor,
        audit,
        decision,
        colour: labelled.colour,
      });
    let result;
    try {
      result = await this.gh(
        landPullRequest(this.github, r, n, {
          method: 'squash',
          sha: pr.headSha,
          title: `${pr.title} (#${n})`,
          base: pr.baseRef,
          queueStatus: queue,
        }),
      );
    } catch (err) {
      if (err.queue === 'merge-group-failed' || err.queue === 'removed') {
        throw new HttpError(409, err.message);
      }
      if (queue.enabled !== true && isNotUpToDateRefusal(err))
        await this.updateBehindHead({
          repo: r,
          number: n,
          sha: pr.headSha,
          actor,
          audit,
          decision,
          colour: labelled.colour,
        });
      throw err;
    }
    const queued = result.queued === true;
    await this.finishWrite(actor, r, {
      op: queued ? 'enqueue' : 'merge',
      number: n,
      sha: result.sha || pr.headSha,
      head: pr.headSha,
      method: 'squash',
      mergeClass: decision.mergeClass,
      colour: labelled.colour,
      approval: decision.approval,
      ...(queued ? { position: result.position, state: result.state } : {}),
      ...(result.message ? { message: result.message } : {}),
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      number: n,
      merged: Boolean(result.merged),
      queued,
      position: result.position ?? null,
      state: result.state ?? null,
      message: result.message || '',
      sha: result.sha || pr.headSha,
      method: 'squash',
      mergeClass: decision.mergeClass,
      colour: labelled.colour,
      approval: decision.approval,
      audit: audit.audit,
    };
  }

  /**
   * Read whether the base branch has a merge queue. A client that cannot say
   * (the test double, or a lookup that failed) is treated as no queue, and the
   * direct merge says so. An unavailable queue is the same fallback.
   */
  async mergeQueueStatus(repo, number) {
    if (typeof this.github?.pullRequestQueue !== 'function') return { enabled: false };
    try {
      return await this.github.pullRequestQueue(repo, number);
    } catch (err) {
      if (classifyQueueError(err) === 'unavailable') return { enabled: false };
      log.warn('merge queue lookup failed', { repo, number, error: err.message });
      return {
        enabled: false,
        lookupFailed: true,
        message: queueLookupFailedMessage(err.message),
      };
    }
  }

  /**
   * Bring a green or yellow head up to date with its base, then refuse the merge so the caller waits
   * for the new head's checks. Red classes throw before GitHub is asked. Throws either way: this is
   * not a successful merge.
   */
  async updateBehindHead({ repo, number, sha, actor, audit, decision, colour }) {
    if (!mayUpdateBehind(decision.mergeClass)) {
      throw new HttpError(
        409,
        `head is behind the base branch; class ${decision.mergeClass} is updated by a human`,
      );
    }
    await this.gh(this.github.updatePullRequestBranch(repo, number, { expectedHeadSha: sha }));
    await this.finishWrite(actor, repo, {
      op: 'pull-update-branch',
      number,
      expectedHeadSha: sha,
      reason: 'behind',
      mergeClass: decision.mergeClass,
      colour: colour || decision.colour || null,
      audit: audit.audit,
      for: audit.for,
    });
    throw new HttpError(
      409,
      "head was behind the base branch; updated once from the base. Wait for the new head's checks, then merge that sha",
    );
  }

  /** Resolve (repo, workflow) against both REPOS_ALLOWLIST and REPOS_WORKFLOW_ALLOWLIST. */
  resolveWorkflow(repo, workflow) {
    this.requireEnabled();
    const r = this.resolve(repo);
    const wf = String(workflow || '').trim();
    if (!WORKFLOW_FILE_RE.test(wf)) {
      throw new HttpError(400, 'workflow must be a workflow file name (e.g. install.yml)');
    }
    const entry = this.workflowRules.find(
      (item) =>
        item.repo.toLowerCase() === r.toLowerCase() &&
        item.workflow.toLowerCase() === wf.toLowerCase(),
    );
    if (!entry) {
      throw new HttpError(403, `workflow ${wf} on ${r} is not in REPOS_WORKFLOW_ALLOWLIST`);
    }
    return { repo: r, entry };
  }

  /**
   * Resolve adopt-release.yml for Hub Pulse adoption and auto-update sweeps only.
   * Explicit REPOS_WORKFLOW_ALLOWLIST entries take precedence. Otherwise, when the fleet repo
   * and GitHub App are configured and the implicit permit is not disabled, permit exactly that
   * fleet repo, adopt-release.yml, and the fleet base branch. General and MCP dispatch stay
   * on resolveWorkflow and remain fail-closed.
   */
  resolveReleaseAdoptWorkflow(repo, workflow = 'adopt-release.yml') {
    this.requireEnabled();
    const wf = String(workflow || 'adopt-release.yml').trim();
    if (wf.toLowerCase() !== 'adopt-release.yml') {
      throw new HttpError(403, 'only adopt-release.yml may be dispatched from release adoption');
    }
    const fleetRepo = this.validFleetRepo();
    const requested = String(repo || '').trim();
    const explicit = requested
      ? this.workflowRules.find((item) => {
          try {
            return (
              item.repo.toLowerCase() === this.resolve(requested).toLowerCase() &&
              item.workflow.toLowerCase() === 'adopt-release.yml'
            );
          } catch {
            return false;
          }
        })
      : this.explicitAdoptWorkflowEntry(fleetRepo);
    if (explicit) {
      const r = this.resolve(explicit.repo);
      if (requested && this.resolve(requested).toLowerCase() !== r.toLowerCase()) {
        throw new HttpError(
          403,
          'release adoption is limited to the allowlisted adopt-release repository',
        );
      }
      return { repo: r, entry: explicit };
    }
    if (this.cfg.releaseAdoptImplicit === false) {
      throw new HttpError(403, 'release-adoption dispatch is explicitly disabled');
    }
    if (!this.github) {
      throw new HttpError(
        503,
        'repository access is not configured (GitHub App and REPOS_ALLOWLIST required)',
      );
    }
    if (!fleetRepo) {
      throw new HttpError(
        409,
        'adopt-release workflow repository is not configured (FLEET_REPO / REPOS_WORKFLOW_ALLOWLIST)',
      );
    }
    const base = this.validFleetBaseBranch();
    if (!base) {
      throw new HttpError(403, 'fleet base branch is malformed');
    }
    const r = this.resolve(fleetRepo);
    if (requested && this.resolve(requested).toLowerCase() !== r.toLowerCase()) {
      throw new HttpError(403, 'release adoption is limited to the configured fleet repository');
    }
    return {
      repo: r,
      entry: {
        repo: r,
        workflow: 'adopt-release.yml',
        ref: base,
        fixedInputs: Object.freeze({}),
        allowedInputs: Object.freeze(['version', 'digest', 'downgrade']),
      },
    };
  }

  /**
   * Dispatch an allowlisted GitHub Actions workflow on its configured ref.
   * Server-pinned fixedInputs always win and cannot be overridden; caller inputs must appear
   * in entry.allowedInputs and pass strict scalar validation. Audited as repo.write op workflow-dispatch.
   */
  async dispatchWorkflow({ repo, workflow, inputs, actor, audit }) {
    const { repo: r, entry } = this.resolveWorkflow(repo, workflow);
    return this.dispatchResolvedWorkflow({ repo: r, entry, inputs, actor, audit });
  }

  async dispatchReleaseAdoptWorkflow({ repo, workflow, inputs, actor, audit }) {
    const { repo: r, entry } = this.resolveReleaseAdoptWorkflow(repo, workflow);
    return this.dispatchResolvedWorkflow({ repo: r, entry, inputs, actor, audit });
  }

  async dispatchResolvedWorkflow({ repo: r, entry, inputs, actor, audit }) {
    if (typeof this.github.dispatchWorkflow !== 'function') {
      throw new HttpError(503, 'GitHub client does not support workflow dispatch');
    }
    const validated = {};
    if (inputs !== undefined && inputs !== null) {
      if (typeof inputs !== 'object' || Array.isArray(inputs)) {
        throw new HttpError(400, 'inputs must be a flat object of strings');
      }
      const pairs = Object.entries(inputs);
      if (pairs.length > 20) {
        throw new HttpError(400, 'inputs may contain at most 20 keys');
      }
      const allowedSet = new Set(entry.allowedInputs);
      for (const [k, v] of pairs) {
        if (!WORKFLOW_INPUT_KEY_RE.test(k)) {
          throw new HttpError(400, `invalid workflow input key ${k}`);
        }
        if (Object.hasOwn(entry.fixedInputs, k)) {
          throw new HttpError(400, `workflow input ${k} is server-pinned and cannot be overridden`);
        }
        if (!allowedSet.has(k)) {
          throw new HttpError(400, `workflow input ${k} is not in allowedInputs`);
        }
        if (typeof v !== 'string' || !WORKFLOW_INPUT_VAL_RE.test(v)) {
          throw new HttpError(400, `invalid workflow input value for ${k}`);
        }
        validated[k] = v;
      }
    }
    const finalInputs = { ...validated, ...entry.fixedInputs };
    const out = await this.gh(
      this.github.dispatchWorkflow(r, entry.workflow, entry.ref, finalInputs),
    );
    await this.finishWrite(actor, r, {
      op: 'workflow-dispatch',
      workflow: entry.workflow,
      ref: entry.ref,
      inputKeys: Object.keys(finalInputs).sort(),
      runId: out.runId ?? null,
      url: out.url ?? null,
      audit: audit.audit,
      for: audit.for,
    });
    return {
      repo: r,
      workflow: entry.workflow,
      ref: entry.ref,
      inputs: finalInputs,
      runId: out.runId ?? null,
      url: out.url ?? null,
      audit: audit.audit,
    };
  }

  /** List recent runs of an allowlisted workflow on its configured ref. No logs or secrets. */
  async workflowRuns({ repo, workflow, limit, actor }) {
    const { repo: r, entry } = this.resolveWorkflow(repo, workflow);
    return this.listResolvedWorkflowRuns({ repo: r, entry, limit, actor });
  }

  async workflowRunsReleaseAdopt({ repo, workflow, limit, actor }) {
    const { repo: r, entry } = this.resolveReleaseAdoptWorkflow(repo, workflow);
    return this.listResolvedWorkflowRuns({ repo: r, entry, limit, actor });
  }

  async listResolvedWorkflowRuns({ repo: r, entry, limit, actor }) {
    if (typeof this.github.listWorkflowRuns !== 'function') {
      throw new HttpError(503, 'GitHub client does not support listing workflow runs');
    }
    const perPage = validatePerPage(limit, 5, HUB_WORKFLOWS_MAX_RUNS);
    const runs = await this.gh(
      this.github.listWorkflowRuns(r, entry.workflow, { branch: entry.ref, perPage }),
    );
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'repo.read',
      actor,
      subject: r,
      data: {
        op: 'workflow-runs',
        workflow: entry.workflow,
        ref: entry.ref,
        count: runs.length,
      },
    });
    return {
      repo: r,
      workflow: entry.workflow,
      ref: entry.ref,
      runs,
    };
  }

  /**
   * Validate and build the confirmed dispatch target for 1-click Hub Pulse release adoption.
   * Refuses mutable aliases (main, latest, edge, HEAD) and unlisted workflows before any confirmation is issued.
   */
  previewReleaseAdopt({
    repo,
    workflow = 'adopt-release.yml',
    version,
    digest = null,
    downgrade = false,
  }) {
    const ctx = this.hubContext();
    const targetRepo = String(repo || ctx.adoptWorkflow.repo || ctx.fleetRepo || '').trim();
    if (!targetRepo) {
      throw new HttpError(
        409,
        'adopt-release workflow repository is not configured (FLEET_REPO / REPOS_WORKFLOW_ALLOWLIST)',
      );
    }
    const wf = String(workflow || 'adopt-release.yml').trim();
    if (wf.toLowerCase() !== 'adopt-release.yml') {
      throw new HttpError(403, 'only adopt-release.yml may be dispatched from release adoption');
    }
    const { repo: r, entry } = this.resolveReleaseAdoptWorkflow(targetRepo, wf);
    const ver = String(version || '').trim();
    if (
      !ver ||
      /^(main|latest|edge|HEAD)$/i.test(ver) ||
      !/^(?:0\.0\.0-dev\.[0-9]{14}|v?[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/.test(ver)
    ) {
      throw new HttpError(
        400,
        'version must be a concrete release version (vX.Y.Z or 0.0.0-dev.<timestamp>); mutable aliases are refused',
      );
    }
    const rawDigest =
      digest === undefined || digest === null || digest === ''
        ? null
        : String(digest).trim().toLowerCase();
    if (rawDigest !== null && !/^sha256:[0-9a-f]{64}$/.test(rawDigest)) {
      throw new HttpError(400, 'digest must be sha256:<64 hex>');
    }
    const allowDowngrade = downgrade === true;
    const allowed = new Set(entry.allowedInputs || []);
    const inputs = {};
    if (allowed.has('version')) inputs.version = ver;
    if (rawDigest && allowed.has('digest')) inputs.digest = rawDigest;
    if (allowDowngrade && allowed.has('downgrade')) inputs.downgrade = 'true';
    if (!inputs.version && !Object.hasOwn(entry.fixedInputs || {}, 'version')) {
      throw new HttpError(403, 'adopt-release.yml allowlist entry must permit the version input');
    }
    return {
      repo: r,
      workflow: entry.workflow,
      ref: entry.ref,
      version: ver,
      digest: rawDigest,
      downgrade: allowDowngrade,
      inputs,
      effect: `Dispatches ${entry.workflow} on ${r}@${entry.ref} for release ${ver}${rawDigest ? ` (${rawDigest.slice(0, 19)})` : ''}.`,
      auditEvent: 'repo.write',
    };
  }

  /**
   * Validate and build the confirmed merge target for an open `release/*` fleet adopt PR.
   * Refuses non-release PRs, closed/merged PRs, and stale SHAs before confirmation is issued or consumed.
   */
  async previewReleaseMerge({ repo, number, sha }) {
    this.requireEnabled();
    const ctx = this.hubContext();
    const targetRepo = String(repo || ctx.fleetRepo || '').trim();
    if (!targetRepo) {
      throw new HttpError(409, 'fleet repository is not configured (FLEET_REPO)');
    }
    const r = this.resolve(targetRepo);
    const n = validateNumber(number);
    const expectedSha = validateSha(sha);
    const pr = await this.gh(this.github.pullRequest(r, n));
    if (pr.merged) throw new HttpError(409, 'pull request is already merged');
    if (pr.state !== 'open') throw new HttpError(409, `pull request is ${pr.state}`);
    const headRef = String(pr.headRef || '');
    if (!headRef.startsWith('release/')) {
      throw new HttpError(403, 'only release/* adoption pull requests may be merged here');
    }
    const liveSha = String(pr.headSha || '').toLowerCase();
    if (!liveSha || liveSha !== expectedSha) {
      throw new HttpError(409, 'head moved; refresh the pull request and confirm the latest sha');
    }
    return {
      repo: r,
      number: n,
      sha: liveSha,
      title: String(pr.title || '').slice(0, 200),
      headRef,
      baseRef: String(pr.baseRef || 'main'),
      draft: Boolean(pr.draft),
      url: pr.url || null,
      effect: `${pr.draft ? 'Marks ready and merges' : 'Merges'} ${r}#${n} (${headRef} @ ${liveSha.slice(0, 8)}) into ${pr.baseRef || 'main'} to roll out via Argo CD.`,
      auditEvent: 'repo.write',
    };
  }
}
