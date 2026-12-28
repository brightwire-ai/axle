// Explicit merges (POST /api/repos/:repo/pulls/:number/merge).
// This is not auto-merge. Reviews.autoMerge and REVIEW_AUTO_MERGE are untouched:
// earlier packs pull requests merged themselves against the brief, and this path
// must not add another way for that to happen.
//
// Colour follows policies/merge-classes.yaml, recomputed from the current head
// (colourWithLift: the path colour plus the label-free spoke-pack-pin lift, so a fleet PR that
// only bumps one spoke's pack pin is class a), not from a cached review class.
// Green is a `green` glob in that file, or a tenant routine path the file does
// not place in a higher class. Class b and core are red (including .github/**).
// Spoke admin, spoke user, and tenant callers are refused before a merge.
// An unreadable policy fails closed.
// Hub-admin sessions retain the separate hubAdmin.mergeWithoutApproval grant.
// Explicit hub-agent merges may use a fleet hubAgent.mergeWhenGreen grant for
// green/a/b only. Core never uses that grant. Every path requires completed
// green checks on the current head and preserves GitHub branch protection.
// Without the grant, existing reviewer/human approval rules apply: class a
// (yellow) and green need a hub-reviewer or reserved-human GitHub approval.
// Class b and core stay with the hub-admin human. A hub token may merge them
// only when a reserved human has already approved on GitHub.

import { HttpError } from './http.js';
import { classOf } from './mergeclasses.js';

export const HUB_AGENT_AUDIT_RE = /^Hub agent \([^)\n]{1,80}\) for [^)\n]{1,80}$/;

const RED = new Set(['b', 'core']);
const AGENT_MERGE = new Set(['a', 'green']);

/** Strict status checks report this when the head is behind the base (`mergeable_state`). */
export function isBehindBase(pr) {
  return String(pr?.mergeableState || '').toLowerCase() === 'behind';
}

/** The merge refusal GitHub answers for a behind head ("Head branch is out of date" / "not up to date"). */
export function isNotUpToDateRefusal(err) {
  return /\b(out of date|not up to date)\b/i.test(String(err?.message || err?.body || ''));
}

/** Green and class a (yellow) may be brought up to date. Class b and core may not. */
export function mayUpdateBehind(mergeClass) {
  return AGENT_MERGE.has(mergeClass);
}

/** Audit line for a write. Hub agents must name who they act for. The hub token may omit it. */
export function parseHubAgentAudit(principal, raw) {
  const line = String(raw || '').trim();
  if (principal?.kind === 'hub') {
    if (line && !HUB_AGENT_AUDIT_RE.test(line))
      throw new HttpError(400, 'audit must look like Hub agent (<name>) for <person>');
    return { audit: line || 'hub', for: line ? personOf(line) : null };
  }
  if (principal?.kind !== 'hub-agent')
    throw new HttpError(403, 'hub repository writes are limited to hub agents');
  if (!HUB_AGENT_AUDIT_RE.test(line))
    throw new HttpError(
      403,
      'hub agent write requires the audit line Hub agent (<name>) for <person>',
    );
  return { audit: line, for: personOf(line) };
}

function personOf(line) {
  const at = line.lastIndexOf(' for ');
  return at >= 0 ? line.slice(at + 5) : null;
}

const MERGERS = new Set(['hub', 'hub-agent', 'human', 'assistant', 'observer']);

function isAssistantAccount(principal, assistantAccounts) {
  if (!Array.isArray(assistantAccounts) || !assistantAccounts.length) return false;
  const email = String(principal?.email || '')
    .trim()
    .toLowerCase();
  if (!email) return false;
  const actor = `human:${email}`;
  return assistantAccounts.some(
    (entry) =>
      String(entry || '')
        .trim()
        .toLowerCase() === actor,
  );
}

/**
 * Caller kind for assertCanMerge. A hub-admin human bound to hub is `human`,
 * unless their principal is listed in `assistantAccounts` (dedicated unattended
 * assistant account), in which case it is `assistant`. Any other human is
 * spoke-admin or spoke-user and is refused. Tenant and runner kinds pass through
 * and are refused.
 */
export function mergeCallerKind(principal, assistantAccounts = []) {
  if (!principal) return '';
  if (principal.kind === 'human') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') {
      return isAssistantAccount(principal, assistantAccounts) ? 'assistant' : 'human';
    }
    if (principal.role === 'spoke-user') return 'spoke-user';
    return 'spoke-admin';
  }
  if (principal.kind === 'mcp-github') {
    return principal.slug === 'hub' ? 'hub-agent' : 'tenant';
  }
  return principal.kind || '';
}

/**
 * Caller kinds exempt from the agent dispatcher self-approval / self-merge lock:
 * - `human`: authenticated hub-admin operator (dedicated assistant accounts are mapped
 *   to `assistant` by `mergeCallerKind`, so they remain enforced).
 * - `hub`: the single fleet operator / admin HUB_TOKEN (consistent across Reviews.decide,
 *   Repos.submitReview, Repos.spokeSubmitReview, Repos.merge, and assertCanMerge).
 */
export function isDispatcherLockExempt(callerKind) {
  return callerKind === 'human' || callerKind === 'hub';
}

/**
 * Parse an actor or requester string into comparable identity fields across `hub`,
 * `hub-agent:<persona>`, `mcp-github:<slug>[/<persona>]`, `tenant:<slug>[/<persona>]`,
 * `assistant:<id>`, `human:<email>`, and bare persona names.
 */
export function parseActorIdentity(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (!s) return null;
  if (s === 'hub') return { raw: s, kind: 'hub', slug: 'hub', persona: null };
  let m = /^hub-agent:([a-z0-9-]+)$/.exec(s);
  if (m) return { raw: s, kind: 'hub-agent', slug: 'hub', persona: m[1] };
  m = /^mcp-github:([^/]+)\/([a-z0-9-]+)$/.exec(s);
  if (m) return { raw: s, kind: 'mcp-github', slug: m[1], persona: m[2] };
  m = /^mcp-github:([^/]+)$/.exec(s);
  if (m) return { raw: s, kind: 'mcp-github', slug: m[1], persona: null };
  m = /^tenant:([^/]+)\/([a-z0-9-]+)$/.exec(s);
  if (m) return { raw: s, kind: 'tenant', slug: m[1], persona: m[2] };
  m = /^tenant:([^/]+)$/.exec(s);
  if (m) return { raw: s, kind: 'tenant', slug: m[1], persona: null };
  m = /^assistant:(.+)$/.exec(s);
  if (m) return { raw: s, kind: 'assistant', slug: 'hub', persona: null, id: m[1] };
  m = /^human:(.+?)(?:\s+via\s+.+)?$/.exec(s);
  if (m) return { raw: s, kind: 'human', slug: null, persona: null, email: m[1] };
  if (/^[a-z0-9-]+$/.test(s)) return { raw: s, kind: 'persona', slug: null, persona: s };
  return { raw: s, kind: 'other', slug: null, persona: null };
}

/**
 * True when `callerActor` refers to the same agent/dispatcher identity as any
 * entry in `dispatchers` (e.g. `hub-agent:<persona>` <-> `mcp-github:hub/<persona>`
 * or `tenant:<slug>/<persona>` <-> `mcp-github:<slug>/<persona>`). Strictly requires
 * matching tenant/hub slugs — never wildcard-matches `hub` or bare personas across tenants.
 */
export function matchesDispatcherIdentity(callerActor, dispatchers = []) {
  const caller = parseActorIdentity(callerActor);
  if (!caller || !Array.isArray(dispatchers) || !dispatchers.length) return false;
  for (const entry of dispatchers) {
    const disp = parseActorIdentity(entry);
    if (!disp) continue;
    if (caller.raw === disp.raw) return true;
    if (
      caller.kind === 'human' &&
      disp.kind === 'human' &&
      caller.email &&
      caller.email === disp.email
    ) {
      return true;
    }
    if (
      caller.persona &&
      disp.persona &&
      caller.slug &&
      disp.slug &&
      caller.slug === disp.slug &&
      caller.persona === disp.persona
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @param {object} o
 * @param {string} o.mergeClass green | a | b | core
 * @param {Array<{author: string|null, state: string}>} o.reviews
 * @param {{pending: number, failed: number, total: number}} o.checks
 * @param {string|null} o.author pull request author login
 * @param {string[]} o.reviewerLogins approvals that count as the hub reviewer
 * @param {string[]} o.humanLogins approvals that count as a reserved human (Casey)
 * @param {boolean} o.hubAdminMergeWithoutApproval explicit fleet policy grant (hub-admin sessions only)
 * @param {string} o.callerKind hub | hub-agent | human | assistant | observer | tenant | spoke-admin | spoke-user
 * @param {string} [o.actor] authenticated caller actor string
 * @param {string[]} [o.dispatchers] runner requester strings that dispatched work on this PR
 */
export function assertCanMerge({
  mergeClass,
  reviews,
  checks,
  author,
  reviewerLogins,
  humanLogins,
  callerKind,
  actor = '',
  dispatchers = [],
  hubAdminMergeWithoutApproval = false,
  hubAgentMergeClasses = [],
}) {
  const cls = mergeClass || 'b';
  if (!MERGERS.has(callerKind)) {
    throw new HttpError(
      403,
      'merge refused: spoke admin, spoke user, and tenant callers cannot merge',
    );
  }
  if (!isDispatcherLockExempt(callerKind) && matchesDispatcherIdentity(actor, dispatchers)) {
    throw new HttpError(
      403,
      `merge refused: dispatcher ${actor || callerKind} cannot merge its own dispatched pull request`,
    );
  }
  if (!checks || checks.failed > 0)
    throw new HttpError(409, 'merge refused: checks failed on the head commit');
  if (checks.unavailable)
    throw new HttpError(409, `merge refused: CI is unavailable (${checks.unavailable})`);
  if (checks.pending > 0) throw new HttpError(409, 'merge refused: checks are still pending');
  if (!checks.total)
    throw new HttpError(409, 'merge refused: no completed checks on the head commit');
  if (
    callerKind === 'human' &&
    hubAdminMergeWithoutApproval === true &&
    (RED.has(cls) || AGENT_MERGE.has(cls))
  ) {
    return { mergeClass: cls, approval: 'hub-admin' };
  }
  // Explicit fleet grant for hub agents and testbed observer tokens. Core can never enter this path.
  if (
    (callerKind === 'hub-agent' || callerKind === 'observer') &&
    ['a', 'b', 'green'].includes(cls) &&
    hubAgentMergeClasses.includes(cls)
  ) {
    return {
      mergeClass: cls,
      approval: callerKind === 'observer' ? 'observer-policy' : 'hub-agent-policy',
    };
  }
  const approved = (Array.isArray(reviews) ? reviews : []).filter(
    (r) => String(r.state || '').toUpperCase() === 'APPROVED' && r.author && r.author !== author,
  );
  const humans = new Set(humanLogins || []);
  const reviewers = new Set(reviewerLogins || []);
  const humanOk = approved.some((r) => humans.has(r.author));
  const reviewerOk = approved.some((r) => reviewers.has(r.author));
  if (RED.has(cls)) {
    if (callerKind === 'human') return { mergeClass: cls, approval: 'human' };
    if (callerKind === 'assistant') {
      throw new HttpError(
        403,
        `merge refused: class ${cls} is reserved for a human approval of record; assistant accounts do not merge it`,
      );
    }
    if (callerKind === 'hub-agent') {
      throw new HttpError(
        403,
        `merge refused: class ${cls} is reserved for a human approval of record; hub agents do not merge it`,
      );
    }
    if (callerKind === 'observer' && cls === 'core') {
      throw new HttpError(
        403,
        'merge refused: class core is reserved for a human approval of record; observer tokens never merge core',
      );
    }
    if (!humans.size)
      throw new HttpError(
        403,
        'merge refused: class b and core need REPOS_MERGE_HUMAN_LOGINS and a human GitHub approval',
      );
    if (!humanOk)
      throw new HttpError(
        403,
        `merge refused: class ${cls} needs an approving review from a reserved human login`,
      );
    return { mergeClass: cls, approval: 'human' };
  }
  if (!AGENT_MERGE.has(cls))
    throw new HttpError(403, `merge refused: class ${cls} is not an agent merge`);
  if (!reviewerOk && !humanOk) {
    const why =
      reviewers.size || humans.size
        ? 'needs an approving review from the hub reviewer or a reserved human login'
        : 'no reviewer identity is configured (the reviewer GitHub App, or REPOS_MERGE_REVIEWER_LOGINS)';
    throw new HttpError(403, `merge refused: class ${cls} ${why}`);
  }
  return {
    mergeClass: cls,
    colour: cls === 'a' ? 'yellow' : 'green',
    approval: reviewerOk ? 'reviewer' : 'human',
  };
}

/** Class of the files a pull request touches. Empty files and an unknown repo follow the policy default (b). */
export function mergeClassOf(repo, files, policy) {
  return classOf(repo, files, policy);
}
