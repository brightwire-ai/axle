// Single source of truth for Hub Admin Assistant blast-radius risk tiers,
// escalation policy, Auto Mode (#95) guardrails, and verified approver checks (#70).
//
// Pure Node stdlib + ./globs.js (zero external dependencies) so both control-api
// and mcp-axle can import it without extra packages.
//
// Non-negotiable security invariants:
// 1. Fail-closed unknown tier: any unrecognized, empty, or malformed action/kind
//    resolves to T3_VERIFIED (human-only, never autonomous, never Auto Mode).
// 2. Highest matching tier always wins: T3_ATTENDED > T3_VERIFIED > T2 > T1 > T0.
// 3. Policy overlays can tighten (upgrade tier / add protected paths), NEVER downgrade
//    below the security floor.
// 4. Auto Mode ON (#95) unlocks ONLY T1 routine handling. T2, T3_VERIFIED, T3_ATTENDED,
//    protected effects, protected paths, human-only/protected request kinds, hard-limit
//    park reasons, gated card labels, and tenant/request exclusions are NEVER weakened.
// 5. Verified approver authority belongs exclusively to a hub-realm human hub-admin
//    session (never free chat text, assistant, service-account, hub-agent, tenant,
//    observer, partner-telemetry, or spoke-*).

import { matchesAny } from './globs.js';

export const APPROVAL_TIERS = Object.freeze(['T0', 'T1', 'T2', 'T3_VERIFIED', 'T3_ATTENDED']);

export const TIER_RANK = Object.freeze({
  T0: 0,
  T1: 1,
  T2: 2,
  T3_VERIFIED: 3,
  T3_ATTENDED: 4,
});

export const DEFAULT_UNKNOWN_TIER = 'T3_VERIFIED';

/**
 * Security floor minimum protected set (PRD hub-admin-assistant-kit 9.7, A11).
 * Cannot be removed by any overlay and is checked against the full diff
 * (including both old and new paths on renames).
 */
export const ASSISTANT_PROTECTED_PATHS = Object.freeze([
  'policies/**',
  'kit/**',
  'schemas/**',
  'docs/skills/**',
  'docs/routines/**',
  'tools/axle-assistant/**',
  'services/mcp-axle/**',
  'services/control-api/src/auth*',
  'services/control-api/src/oidc*',
  'services/control-api/src/scopes*',
  'services/control-api/src/allowed-tools*',
  'services/control-api/src/repomerge*',
  'services/control-api/src/repos*',
  'services/control-api/src/hub-admin-policy*',
  'services/control-api/src/mention-*',
  'services/control-api/src/plans*',
  'services/control-api/src/audit*',
  'charts/**',
  'fleet-template/**',
  'ci/**',
  '.github/**',
  'hub/**',
  'bootstrap/**',
  'versions.yaml',
  'roster.yaml',
]);

export const PROTECTED_EFFECTS = Object.freeze([
  'request-approve',
  'request-reject',
  'breakglass',
  'terraform-apply',
  'irreversible-delete',
  'iam-change',
  'role-change',
  'network-change',
  'firewall-change',
  'data-restore',
  'site-publish',
  'dns.zone.ns',
  'customer.go-live',
]);

export const HUMAN_ONLY_REQUEST_KINDS = Object.freeze(['site-publish']);

export const PROTECTED_REQUEST_KINDS = Object.freeze([
  'image-pin',
  'secret-rotate',
  'policy',
  'budget',
]);

export const HARD_LIMIT_PARK_REASONS = Object.freeze([
  'secret',
  'spend',
  'delete',
  'publish',
  'tenant-scope',
  'policy',
  'shell',
  'iam',
  'data-write',
  'paid-api',
  'unclassified',
]);

export const CARD_GATED_LABELS = Object.freeze([
  'human-only',
  'protected',
  'core-approval',
  'hard-limit',
  'no-auto',
  'site-publish',
  'image-pin',
  'secret-rotate',
  'policy',
  'budget',
]);

/** Protected categories exposed to Pulse / admin settings UI as immutable Auto Mode guardrails. */
export const PROTECTED_CATEGORIES = Object.freeze([
  'site-publish',
  'image-pin',
  'secret-rotate',
  'policy',
  'budget',
  'cloud-power',
  'core-merge',
  'iam-and-access',
  'destructive-infra',
  'excluded-tenants',
  'unknown-actions',
]);

export const AUTO_MODE_GUARDRAILS = Object.freeze([
  Object.freeze({
    id: 'tier-boundary',
    summary:
      'Auto mode unlocks T1 routine handling only; T2, T3_VERIFIED, and T3_ATTENDED remain human-gated.',
  }),
  Object.freeze({
    id: 'protected-kinds',
    summary:
      'Human-only and protected request kinds (site-publish, image-pin, secret-rotate, policy, budget) never auto-approve.',
  }),
  Object.freeze({
    id: 'protected-paths',
    summary:
      'Core/security-floor protected paths and C72 topology files always require explicit human approval.',
  }),
  Object.freeze({
    id: 'hard-limits',
    summary:
      'Hard-limit cues (secrets, spend, delete, publish, tenant-scope, policy, shell, IAM, data-write, paid-api, unclassified) fail closed to human review.',
  }),
  Object.freeze({
    id: 'unknown-fail-closed',
    summary: 'Any unknown or malformed action/request kind defaults to T3_VERIFIED (human-only).',
  }),
  Object.freeze({
    id: 'verified-session-only',
    summary:
      'Approvals require a verified hub-realm human hub-admin OIDC session or enrolled admin command; free chat text never approves.',
  }),
]);

const HUMAN_ONLY_KIND_SET = new Set(HUMAN_ONLY_REQUEST_KINDS);
const PROTECTED_KIND_SET = new Set(PROTECTED_REQUEST_KINDS);
const HARD_LIMIT_REASON_SET = new Set(HARD_LIMIT_PARK_REASONS);
const CARD_GATED_LABEL_SET = new Set(CARD_GATED_LABELS);

const entry = (tier, opts = {}) =>
  Object.freeze({
    tier,
    humanOnly: Boolean(opts.humanOnly || tier === 'T3_ATTENDED'),
    attendedOnly: tier === 'T3_ATTENDED',
    requiresConfirmationStep: tier === 'T3_VERIFIED' || tier === 'T3_ATTENDED',
    autoEligible: tier === 'T0' || tier === 'T1',
    category: opts.category || 'general',
  });

/** Canonical action and request-kind tier catalog. Unlisted entries fail closed to T3_VERIFIED. */
export const ACTION_TIER_CATALOG = Object.freeze({
  // T0 — Autonomous read & propose (zero mutating blast radius)
  'diagnostics:read': entry('T0', { category: 'read' }),
  'fleet:read': entry('T0', { category: 'read' }),
  'audit:read': entry('T0', { category: 'read' }),
  'repos:read': entry('T0', { category: 'read' }),
  'planka:read': entry('T0', { category: 'read' }),
  'triage:read': entry('T0', { category: 'read' }),
  plan_record: entry('T0', { category: 'propose' }),
  plan_list: entry('T0', { category: 'read' }),
  plan_close: entry('T0', { category: 'propose' }),
  'issues:create': entry('T0', { category: 'propose' }),
  'status:note': entry('T0', { category: 'propose' }),

  // T1 — Routine / low-risk reversible (Auto Mode ON eligible within existing bounds)
  'argocd-hard-refresh': entry('T1', { category: 'routine-ops' }),
  'force-sync': entry('T1', { category: 'routine-ops' }),
  support: entry('T1', { category: 'support' }),
  'review-return': entry('T1', { category: 'routine-board' }),
  'blocker-unblock': entry('T1', { category: 'routine-board' }),
  // Low-risk draft PR dispatch. Applies only when the run opens a draft PR, touches
  // no protected path, is not topology/roster/decommission, and is not a merge or rollout.
  'runner.dispatch.draft_pr': entry('T1', { category: 'routine-ops' }),

  // T2 — Medium-risk scoped write (always escalates / requires verified human hub-admin approval)
  'aks-rollout-restart': entry('T2', { category: 'scoped-write' }),
  'gke-rollout-restart': entry('T2', { category: 'scoped-write' }),
  'argocd-sync': entry('T2', { category: 'scoped-write' }),
  'fleet-adopt-release': entry('T2', { category: 'release' }),
  'merge-pr': entry('T2', { category: 'code-merge' }),
  budget: entry('T2', { category: 'budget' }),
  persona: entry('T2', { category: 'tenant-config' }),
  'module-optin': entry('T2', { category: 'tenant-config' }),
  integration: entry('T2', { category: 'integration' }),
  'pack-pin': entry('T2', { category: 'release' }),
  'rag-source': entry('T2', { category: 'tenant-config' }),
  'seat-activation': entry('T2', { category: 'tenant-config' }),
  'model-policy': entry('T2', { category: 'tenant-config' }),
  'egress-add': entry('T2', { category: 'policy' }),
  'knowledge-pack': entry('T2', { category: 'tenant-config' }),
  'agent-create': entry('T2', { category: 'tenant-config' }),
  'tool-grant': entry('T2', { category: 'tenant-config' }),
  'card.approve': entry('T2', { category: 'review-board' }),

  // T3_VERIFIED — High-risk / governance / security / human-only (verified session + confirmation)
  'cloud-power-pause': entry('T3_VERIFIED', { category: 'cloud-power' }),
  'cloud-power-resume': entry('T3_VERIFIED', { category: 'cloud-power' }),
  'site-publish': entry('T3_VERIFIED', { humanOnly: true, category: 'site-publish' }),
  'prod-rollback': entry('T3_VERIFIED', { humanOnly: true, category: 'site-publish' }),
  'image-pin': entry('T3_VERIFIED', { humanOnly: true, category: 'image-pin' }),
  'secret-rotate': entry('T3_VERIFIED', { humanOnly: true, category: 'secret-rotate' }),
  'secrets:write-value': entry('T3_VERIFIED', { humanOnly: true, category: 'secret-rotate' }),
  policy: entry('T3_VERIFIED', { humanOnly: true, category: 'policy' }),
  'idp-enable': entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  'idp-disable': entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  'hub-mfa-reset': entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  'tokens:mint': entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  'observer-tokens': entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  breakglass: entry('T3_VERIFIED', { humanOnly: true, category: 'iam-and-access' }),
  'release-auto-update': entry('T3_VERIFIED', { humanOnly: true, category: 'policy' }),
  'assistant-settings-update': entry('T3_VERIFIED', { humanOnly: true, category: 'policy' }),
  'request-approve': entry('T3_VERIFIED', { humanOnly: true, category: 'governance' }),
  'request-reject': entry('T3_VERIFIED', { humanOnly: true, category: 'governance' }),

  // T3_ATTENDED — Out-of-band destructive / root (operator terminal only; never in-hub)
  'terraform-apply': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'irreversible-delete': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'iam-change': entry('T3_ATTENDED', { humanOnly: true, category: 'iam-and-access' }),
  'role-change': entry('T3_ATTENDED', { humanOnly: true, category: 'iam-and-access' }),
  'network-change': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'firewall-change': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'data-restore': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'dns.zone.ns': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
  'customer.go-live': entry('T3_ATTENDED', { humanOnly: true, category: 'destructive-infra' }),
});

/** Normalize a tier string, failing closed to DEFAULT_UNKNOWN_TIER (T3_VERIFIED). */
export function normalizeTier(tier) {
  return typeof tier === 'string' && Object.hasOwn(TIER_RANK, tier) ? tier : DEFAULT_UNKNOWN_TIER;
}

/** Return the highest-severity tier among all arguments. Any unknown tier defaults to T3_VERIFIED. */
export function maxTier(...tiers) {
  if (!tiers.length) return DEFAULT_UNKNOWN_TIER;
  let best = 'T0';
  for (const raw of tiers) {
    if (raw == null) continue;
    const t = normalizeTier(raw);
    if (TIER_RANK[t] > TIER_RANK[best]) best = t;
  }
  return best;
}

/**
 * Map a canonical tier code to the locked Pulse UI risk-tier enum:
 *   T0 / T1 -> 'low'
 *   T2 -> 'medium'
 *   T3_VERIFIED -> 'human-only' (when humanOnly/unknown) or 'high'
 *   T3_ATTENDED -> 'human-only'
 */
export function uiRiskTier(tier, { humanOnly = false } = {}) {
  if (typeof tier !== 'string' || !Object.hasOwn(TIER_RANK, tier)) return 'human-only';
  if (tier === 'T0' || tier === 'T1') return 'low';
  if (tier === 'T2') return 'medium';
  if (tier === 'T3_VERIFIED') return humanOnly ? 'human-only' : 'high';
  return 'human-only';
}

/** Normalize a repository-relative path before matching against the protected set. */
export function normalizeProtectedRepoPath(p) {
  return String(p || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\\/g, '/');
}

/** True when a single path falls inside the security-floor protected set or extra overlay patterns. */
export function matchesFloorProtectedPath(filePath, extraPatterns = []) {
  const norm = normalizeProtectedRepoPath(filePath);
  if (!norm) return false;
  if (matchesAny(norm, ASSISTANT_PROTECTED_PATHS)) return true;
  const extras = Array.isArray(extraPatterns) ? extraPatterns.filter(Boolean) : [];
  return extras.length > 0 && matchesAny(norm, extras);
}

/** Inspect file list (strings or GitHub file objects) for protected-set hits on both old & new names. */
export function findFloorProtectedPaths(files, extraPatterns = []) {
  const hits = new Set();
  for (const entryItem of Array.isArray(files) ? files : []) {
    const candidates =
      typeof entryItem === 'string'
        ? [entryItem]
        : [
            entryItem?.filename,
            entryItem?.path,
            entryItem?.previous_filename,
            entryItem?.previousFilename,
          ];
    for (const c of candidates) {
      const norm = normalizeProtectedRepoPath(c);
      if (norm && matchesFloorProtectedPath(norm, extraPatterns)) hits.add(norm);
    }
  }
  return [...hits].sort();
}

function cardLabelNames(card) {
  const raw = Array.isArray(card?.labels) ? card.labels : [];
  return raw
    .map((label) =>
      String(typeof label === 'string' ? label : label?.name || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/**
 * Classify an action, request, or Planka card into the single canonical blast-radius tier.
 *
 * Fail-closed guarantees:
 * - Missing, unknown, or malformed input -> T3_VERIFIED (humanOnly: true, riskTier: 'human-only').
 * - Highest matching tier always wins across actionId, request kind, protected paths, card labels,
 *   hard-limit gap classifier results, exclusions, and policy overlays.
 * - Policy overlays can ONLY raise the tier (e.g. escalation.cost_over_usd, protected_paths,
 *   minTier), NEVER downgrade below the catalog / security floor.
 */
export function classifyActionTier(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      tier: DEFAULT_UNKNOWN_TIER,
      riskTier: 'human-only',
      humanOnly: true,
      attendedOnly: false,
      requiresConfirmationStep: true,
      autoEligible: false,
      gated: true,
      category: 'unknown-actions',
      reason: 'malformed_input',
      reasons: ['malformed_input'],
      protectedPaths: [],
    };
  }

  const {
    actionId = '',
    kind = '',
    request = null,
    card = null,
    files = null,
    extraProtectedPaths = [],
    policy = null,
    gap = null,
    decisionGap = null,
    excludeIds = [],
    excludeSlugs = [],
    coreApprovalRequired = false,
    spendUsd = null,
  } = input;

  const lookupKey = String(actionId || kind || request?.kind || '').trim();
  const reasons = [];
  let tier = null;
  let humanOnly = false;
  let category = 'unknown-actions';
  let gated = false;

  if (!lookupKey) {
    tier = DEFAULT_UNKNOWN_TIER;
    humanOnly = true;
    gated = true;
    reasons.push('unknown_action');
  } else if (Object.hasOwn(ACTION_TIER_CATALOG, lookupKey)) {
    const def = ACTION_TIER_CATALOG[lookupKey];
    tier = def.tier;
    humanOnly = def.humanOnly;
    category = def.category;
    if (TIER_RANK[tier] >= TIER_RANK.T2) gated = true;
  } else {
    tier = DEFAULT_UNKNOWN_TIER;
    humanOnly = true;
    gated = true;
    reasons.push('unknown_action');
  }

  // Request-level metadata checks
  const reqObj = request && typeof request === 'object' ? request : null;
  const reqId = String(reqObj?.id || card?.id || '').trim();
  const reqSlug = String(
    reqObj?.slug || card?.state?.tenant || card?.state?.slug || input.slug || '',
  ).trim();
  const reqKind = String(reqObj?.kind || kind || '').trim();

  if (reqId && Array.isArray(excludeIds) && excludeIds.some((p) => p && reqId.startsWith(p))) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    category = 'excluded-tenants';
    reasons.push('request_excluded');
  }
  if (reqSlug && Array.isArray(excludeSlugs) && excludeSlugs.includes(reqSlug)) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    category = 'excluded-tenants';
    reasons.push('tenant_excluded');
  }
  if (reqKind && HUMAN_ONLY_KIND_SET.has(reqKind)) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    reasons.push('human_only_kind');
  }
  if (reqKind && PROTECTED_KIND_SET.has(reqKind)) {
    tier = maxTier(tier, reqKind === 'budget' ? 'T2' : 'T3_VERIFIED');
    if (reqKind !== 'budget') humanOnly = true;
    gated = true;
    reasons.push('protected_kind');
  }
  if (
    coreApprovalRequired === true ||
    reqObj?.policyClassification?.coreApprovalRequired === true ||
    reqObj?.approval?.coreApprovalRequired === true ||
    card?.state?.coreApprovalRequired === true
  ) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    category = 'core-merge';
    reasons.push('core_approval_required');
  }

  // Card-level metadata checks
  if (card && typeof card === 'object') {
    for (const label of cardLabelNames(card)) {
      if (CARD_GATED_LABEL_SET.has(label)) {
        tier = maxTier(tier, 'T3_VERIFIED');
        humanOnly = true;
        gated = true;
        reasons.push(`protected_label:${label}`);
      }
    }
    if (
      card.state?.protected === true ||
      String(card.state?.approval || '')
        .trim()
        .toLowerCase() === 'human-only'
    ) {
      tier = maxTier(tier, 'T3_VERIFIED');
      humanOnly = true;
      gated = true;
      reasons.push('human_only_card');
    }
  }

  // Protected path check (e.g. PR files on merge-pr or core changes)
  const overlayPaths = Array.isArray(policy?.protected_paths)
    ? policy.protected_paths
    : Array.isArray(policy?.protectedPaths)
      ? policy.protectedPaths
      : [];
  const protectedPaths = Array.isArray(files)
    ? findFloorProtectedPaths(files, [...(extraProtectedPaths || []), ...overlayPaths])
    : [];
  if (protectedPaths.length > 0) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    category = 'core-merge';
    reasons.push('protected_path');
  }

  // Support-gap hard-limit cues (structured request gap and optional narrowing decisionText gap)
  for (const g of [gap, decisionGap]) {
    if (g && g.action === 'park' && HARD_LIMIT_REASON_SET.has(g.reason)) {
      tier = maxTier(tier, 'T3_VERIFIED');
      humanOnly = true;
      gated = true;
      reasons.push(`hard_limit:${g.reason}`);
    }
  }

  // Policy overlay escalation thresholds (strictly monotonic — can only raise tier, never lower)
  const costOverUsd = Number(policy?.escalation?.cost_over_usd ?? policy?.costOverUsd);
  const candidateSpend = Number(
    spendUsd ?? reqObj?.payload?.monthlyUsd ?? reqObj?.payload?.amountUsd,
  );
  if (
    Number.isFinite(costOverUsd) &&
    costOverUsd > 0 &&
    Number.isFinite(candidateSpend) &&
    candidateSpend > costOverUsd
  ) {
    tier = maxTier(tier, 'T3_VERIFIED');
    humanOnly = true;
    gated = true;
    category = 'budget';
    reasons.push('cost_over_threshold');
  }

  if (policy?.minTier && Object.hasOwn(TIER_RANK, policy.minTier)) {
    tier = maxTier(tier, policy.minTier);
  }
  if (Array.isArray(policy?.neverAutoRun) && lookupKey && policy.neverAutoRun.includes(lookupKey)) {
    tier = maxTier(tier, 'T2');
    gated = true;
    reasons.push('policy_never_auto_run');
  }

  const finalTier = normalizeTier(tier);
  const attendedOnly = finalTier === 'T3_ATTENDED';
  if (attendedOnly) {
    humanOnly = true;
    gated = true;
  }
  const requiresConfirmationStep = finalTier === 'T3_VERIFIED' || finalTier === 'T3_ATTENDED';
  const autoEligible = !gated && (finalTier === 'T0' || finalTier === 'T1');
  const primaryReason = reasons[0] || (autoEligible ? 'routine' : `tier:${finalTier}`);

  return {
    tier: finalTier,
    riskTier: uiRiskTier(finalTier, { humanOnly }),
    humanOnly,
    attendedOnly,
    requiresConfirmationStep,
    autoEligible,
    gated: gated || TIER_RANK[finalTier] >= TIER_RANK.T2,
    category,
    reason: primaryReason,
    reasons,
    protectedPaths,
  };
}

/**
 * Evaluate the escalation policy given a tier classification and Auto Mode (#95) state.
 *
 * Auto Mode ON unlocks ONLY T1 routine handling (when not gated).
 * T0 is always autonomous; T2, T3_VERIFIED, and T3_ATTENDED are NEVER weakened by Auto Mode.
 */
export function evaluateEscalationPolicy({
  classification,
  autoModeEnabled = false,
  policy = null,
} = {}) {
  const cls =
    classification && typeof classification === 'object' && classification.tier
      ? classification
      : classifyActionTier(classification);
  const tier = normalizeTier(cls.tier);
  const autoOn = autoModeEnabled === true;

  if (tier === 'T3_ATTENDED') {
    return {
      mode: 'attended-only',
      target: 'attended',
      allowAuto: false,
      requiresHumanApproval: true,
      requiresConfirmationStep: true,
      tier,
      riskTier: 'human-only',
      reason: cls.reason || 'attended_only',
    };
  }
  if (tier === 'T3_VERIFIED') {
    return {
      mode: 'human-only',
      target: 'human',
      allowAuto: false,
      requiresHumanApproval: true,
      requiresConfirmationStep: true,
      tier,
      riskTier: cls.riskTier || uiRiskTier(tier, { humanOnly: cls.humanOnly }),
      reason: cls.reason || 'tier_t3_verified',
    };
  }
  if (tier === 'T2') {
    return {
      mode: 'escalate',
      target: 'human',
      allowAuto: false,
      requiresHumanApproval: true,
      requiresConfirmationStep: false,
      tier,
      riskTier: 'medium',
      reason: cls.reason || 'tier_t2_requires_approval',
    };
  }
  if (tier === 'T0' && !cls.gated) {
    return {
      mode: 'autonomous',
      target: 'assistant',
      allowAuto: true,
      requiresHumanApproval: false,
      requiresConfirmationStep: false,
      tier,
      riskTier: 'low',
      reason: 'tier_t0_autonomous',
    };
  }
  // T1 (or gated T0): Auto Mode ON unlocks ONLY non-gated T1 routine handling.
  if (tier === 'T1' && !cls.gated) {
    const policyAllows = policy?.valid !== false;
    if (autoOn && policyAllows) {
      return {
        mode: 'autonomous',
        target: 'assistant',
        allowAuto: true,
        requiresHumanApproval: false,
        requiresConfirmationStep: false,
        tier,
        riskTier: 'low',
        reason: 'auto_mode_t1_routine',
      };
    }
    return {
      mode: 'escalate',
      target: 'human',
      allowAuto: false,
      requiresHumanApproval: true,
      requiresConfirmationStep: false,
      tier,
      riskTier: 'low',
      reason: policyAllows ? 'auto_mode_off' : 'policy_invalid',
    };
  }
  // Fail-closed fallback
  return {
    mode: 'human-only',
    target: 'human',
    allowAuto: false,
    requiresHumanApproval: true,
    requiresConfirmationStep: true,
    tier: DEFAULT_UNKNOWN_TIER,
    riskTier: 'human-only',
    reason: cls.reason || 'gated_fail_closed',
  };
}

/**
 * Verify whether `principal` is allowed to approve an action at `tier` over `surface`.
 *
 * Strictly enforces:
 * - T3_ATTENDED is ALWAYS refused (403 attended_only) in-hub.
 * - Only hub-realm `human` with `role === 'hub-admin'`, `binding === 'hub'`, verified email,
 *   MFA (when mfaRequired is not explicitly false), and NOT in `assistantAccounts` may approve.
 * - `assistant` (poller/restricted), `service-account`, `hub-agent`, `tenant`, `observer`,
 *   `partner-telemetry`, `runner`, and spoke-* humans are ALWAYS refused (403).
 */
export function assertApproverAllowed({
  tier,
  principal,
  assistantAccounts = [],
  surface = '',
  mfaRequired = true,
} = {}) {
  const normTier = normalizeTier(tier);
  if (normTier === 'T3_ATTENDED') {
    return {
      ok: false,
      status: 403,
      code: 'attended_only',
      reason: 'T3_ATTENDED actions require an attended operator terminal (axle-kit run --attended)',
    };
  }
  if (!principal || typeof principal !== 'object') {
    return {
      ok: false,
      status: 401,
      code: 'unauthenticated',
      reason: 'authenticated hub-admin human session is required',
    };
  }
  if (principal.kind !== 'human') {
    return {
      ok: false,
      status: 403,
      code: 'human_session_required',
      reason: `principal kind ${String(principal.kind || 'unknown')} cannot approve (${surface || 'approval'})`,
    };
  }
  if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
    return {
      ok: false,
      status: 403,
      code: 'hub_admin_required',
      reason: 'hub-realm hub-admin human session bound to hub is required',
    };
  }
  const email = String(principal.email || '')
    .trim()
    .toLowerCase();
  if (!email) {
    return {
      ok: false,
      status: 403,
      code: 'missing_verified_email',
      reason: 'verified human email claim is required for approval',
    };
  }
  const mfaChecked = principal.mfa === true || principal.mfaVerified === true;
  if (mfaRequired && (principal.mfa === false || principal.mfaVerified === false)) {
    return {
      ok: false,
      status: 403,
      code: 'mfa_required',
      reason: 'multi-factor authentication is required for hub-admin approval',
    };
  }
  const humanActor = `human:${email}`;
  const blocked = (Array.isArray(assistantAccounts) ? assistantAccounts : []).some((acc) => {
    const norm = String(acc || '')
      .trim()
      .toLowerCase();
    return norm === email || norm === humanActor;
  });
  if (blocked) {
    return {
      ok: false,
      status: 403,
      code: 'assistant_account_refused',
      reason: 'assistant account cannot grant human approval',
    };
  }
  return {
    ok: true,
    tier: normTier,
    actor: humanActor,
    email,
    subject: String(principal.subject || email),
    client: String(principal.authorizedParty || principal.client || ''),
    mfaVerified: mfaChecked ? true : null,
    authTime: principal.authTime || principal.auth_time || null,
  };
}

const DECOMMISSION_RE = /\b(decommission(?:ed|ing)?|retired)\b/i;

function decommissionText(value) {
  return String(value || '').replace(/_/g, '-');
}

function labelText(label) {
  if (typeof label === 'string') return label;
  if (label && typeof label === 'object') return String(label.name || label.title || '');
  return '';
}

/**
 * True when a draft-PR dispatch is a decommission or retired-tenant change.
 * Unknown or malformed decommission input fails closed.
 */
export function isDecommissionDispatch({
  decommission = false,
  owns = [],
  files = null,
  title = '',
  brief = '',
  description = '',
  labels = [],
} = {}) {
  if (decommission === true) return true;
  if (decommission != null && decommission !== false) return true;
  if (owns != null && !Array.isArray(owns)) return true;
  if (files != null && !Array.isArray(files)) return true;
  const paths = [...(Array.isArray(owns) ? owns : []), ...(Array.isArray(files) ? files : [])];
  if (
    paths.some((path) => typeof path === 'string' && DECOMMISSION_RE.test(decommissionText(path)))
  ) {
    return true;
  }
  if ([title, brief, description].some((text) => DECOMMISSION_RE.test(decommissionText(text)))) {
    return true;
  }
  const labelList = Array.isArray(labels) ? labels : [];
  return labelList.some((label) => DECOMMISSION_RE.test(decommissionText(labelText(label))));
}

/**
 * Classify a card-first runner dispatch. `runner.dispatch.draft_pr` is T1 only
 * when the run opens a draft pull request, touches no protected path, is not a
 * topology/roster/decommission change, and is not a merge or rollout.
 */
export function classifyDraftPrDispatch({
  pullRequest = true,
  draft = true,
  owns = [],
  files = null,
  merge = false,
  rollout = false,
  topology = false,
  decommission = false,
  title = '',
  brief = '',
  description = '',
  labels = [],
} = {}) {
  const ownsList = Array.isArray(owns) ? owns : [];
  const fileList = Array.isArray(files) ? files : ownsList;
  if (merge === true || rollout === true) {
    return classifyActionTier({
      actionId: merge ? 'merge-pr' : 'aks-rollout-restart',
      files: fileList,
    });
  }
  if (
    topology === true ||
    isDecommissionDispatch({ decommission, owns, files, title, brief, description, labels })
  ) {
    return classifyActionTier({
      actionId: 'runner.dispatch.draft_pr',
      files: fileList,
      card: { state: { protected: true } },
    });
  }
  if (pullRequest === false || draft === false) {
    return classifyActionTier({ actionId: '' });
  }
  return classifyActionTier({
    actionId: 'runner.dispatch.draft_pr',
    files: fileList,
    card: { labels },
  });
}

/** True when `principal` is a verified human hub-admin session bound to hub. */
export function isVerifiedHumanHubAdmin(principal, assistantAccounts = []) {
  return assertApproverAllowed({
    tier: 'T1',
    principal,
    assistantAccounts,
    surface: 'instruction',
    mfaRequired: false,
  }).ok;
}
