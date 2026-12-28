// AX13 Merge-permission matrix (PRD hub-admin-assistant-kit 9.14, 9.15, AK-D5, A21):
// Computes the 5x5 merge-permission matrix from the exact same `assertCanMerge` decision
// function used by direct merges, plus resolved `assistant_merge` and the security floor
// protected-set paths (`PROTECTED_PATHS` + overlay `protected_paths`).

import { parseDocument } from 'yaml';
import { HttpError } from './http.js';
import { resolveHubAdminPolicy } from './hub-admin-policy.js';
import { ASSISTANT_PROTECTED_PATHS, DEFAULT_SECURITY_FLOOR_VERSION } from './plans-contract.js';
import { assertCanMerge } from './repomerge.js';

export const ALLOWED_CLASS_A_MODES = Object.freeze(['never', 'plan', 'auto_when_green']);
export const ALLOWED_CLASS_B_MODES = Object.freeze(['never', 'plan_own', 'plan']);
const LOCKED_PROPOSAL_KEYS = Object.freeze(['core', 'protected_set', 'protected_paths']);

export const MERGE_PERMISSION_COLUMNS = Object.freeze([
  { id: 'class_a', label: 'Class A / green' },
  { id: 'class_b_own', label: 'Class B (own PR)' },
  { id: 'class_b_other', label: 'Class B (other PR)' },
  { id: 'core', label: 'Core' },
  { id: 'protected_set', label: 'Protected set (floor)' },
]);

const FIXTURE_GREEN_CHECKS = Object.freeze({ total: 1, passed: 1, failed: 0, pending: 0 });
const REVIEWER_APPROVAL = Object.freeze([{ state: 'APPROVED', author: 'hub-reviewer' }]);
const HUMAN_APPROVAL = Object.freeze([{ state: 'APPROVED', author: 'human-approver' }]);

function probeDirectMerge({
  mergeClass,
  callerKind,
  reviews,
  hubAdminMergeWithoutApproval,
  hubAgentMergeClasses,
}) {
  try {
    assertCanMerge({
      mergeClass,
      reviews,
      checks: FIXTURE_GREEN_CHECKS,
      author: 'pr-author',
      reviewerLogins: ['hub-reviewer'],
      humanLogins: ['human-approver'],
      callerKind,
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Derive a cell's merge mode directly from `assertCanMerge` (PRD 9.15, A21).
 */
function cellFromAssertCanMerge({
  mergeClass,
  callerKind,
  hubAdminMergeWithoutApproval,
  hubAgentMergeClasses,
  sourceFile,
  sourceSymbol,
  enforcement = 'enforced',
  locked = false,
  note = '',
}) {
  const withoutReview = probeDirectMerge({
    mergeClass,
    callerKind,
    reviews: [],
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
  });
  if (withoutReview) {
    return {
      mode: 'green_only',
      label: note || 'Green checks (no GitHub approval required)',
      enforcement,
      locked,
      source: { file: sourceFile, symbol: sourceSymbol },
    };
  }
  const withReviewer = probeDirectMerge({
    mergeClass,
    callerKind,
    reviews: REVIEWER_APPROVAL,
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
  });
  if (withReviewer) {
    return {
      mode: 'approval_required',
      label: note || 'Green checks + reviewer or reserved-human approval',
      enforcement,
      locked,
      source: { file: sourceFile, symbol: sourceSymbol },
    };
  }
  const withHuman = probeDirectMerge({
    mergeClass,
    callerKind,
    reviews: HUMAN_APPROVAL,
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
  });
  if (withHuman) {
    return {
      mode: 'human_approval_required',
      label: note || 'Green checks + reserved-human approval',
      enforcement,
      locked,
      source: { file: sourceFile, symbol: sourceSymbol },
    };
  }
  return {
    mode: 'never',
    label: note || 'Never (refused by server)',
    enforcement,
    locked,
    source: { file: sourceFile, symbol: sourceSymbol },
  };
}

function normalizeAssistantCellMode(raw, fallback = 'never') {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  if (v === 'plan' || v === 'auto_when_green' || v === 'never') return v;
  return fallback;
}

function assistantModeLabel(mode) {
  if (mode === 'plan') return 'Plan + human approve (merge-pr at head SHA)';
  if (mode === 'auto_when_green') return 'Auto when green (routine authority)';
  return 'Never (human merges)';
}

/**
 * Compute the PRD 9.14 / 9.15 merge-permissions matrix from live `merge-classes.yaml`
 * and resolved `policies/hub-admin.yaml` policy + security floor.
 */
export function computeMergePermissionsMatrix({
  mergePolicy = {},
  adminPolicy = {},
  now = Date.now,
} = {}) {
  const hubAdminMergeWithoutApproval = Boolean(mergePolicy?.hubAdmin?.mergeWithoutApproval);
  const hubAgentMergeClasses = Array.isArray(mergePolicy?.hubAgent?.mergeWhenGreen)
    ? mergePolicy.hubAgent.mergeWhenGreen
    : [];
  const mergeClassesPath = String(mergePolicy?.path || 'policies/merge-classes.yaml');
  const mergeClassesSha = String(mergePolicy?.sha || mergePolicy?.commit || '');

  const resolvedObj =
    adminPolicy?.resolved && typeof adminPolicy.resolved === 'object'
      ? adminPolicy.resolved
      : adminPolicy?.policy && typeof adminPolicy.policy === 'object'
        ? adminPolicy.policy
        : {};
  const resolvedSha = String(adminPolicy?.resolvedSha || adminPolicy?.sha || '');
  const securityFloorVersion = String(
    adminPolicy?.securityFloorVersion || DEFAULT_SECURITY_FLOOR_VERSION,
  );
  const kitVersion = String(adminPolicy?.kit?.version || adminPolicy?.kitVersion || '1.0.0');
  const stale = Boolean(adminPolicy?.stale);
  const adminPolicyPath = String(adminPolicy?.path || 'policies/hub-admin.yaml');

  const assistantMerge =
    resolvedObj.assistant_merge && typeof resolvedObj.assistant_merge === 'object'
      ? resolvedObj.assistant_merge
      : {};
  const extraProtected = Array.isArray(resolvedObj.protected_paths)
    ? resolvedObj.protected_paths.map(String).filter(Boolean)
    : [];
  const protectedPaths = [...new Set([...ASSISTANT_PROTECTED_PATHS, ...extraProtected])];

  // Row 1: Spoke agent (callerKind: 'tenant')
  const spokeAgentCells = {
    class_a: cellFromAssertCanMerge({
      mergeClass: 'a',
      callerKind: 'tenant',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
      locked: true,
    }),
    class_b_own: cellFromAssertCanMerge({
      mergeClass: 'b',
      callerKind: 'tenant',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
      locked: true,
    }),
    class_b_other: cellFromAssertCanMerge({
      mergeClass: 'b',
      callerKind: 'tenant',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
      locked: true,
    }),
    core: cellFromAssertCanMerge({
      mergeClass: 'core',
      callerKind: 'tenant',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
      locked: true,
    }),
    protected_set: {
      mode: 'never',
      label: 'Never (security floor)',
      enforcement: 'enforced',
      locked: true,
      source: {
        file: 'services/control-api/src/plans-contract.js',
        symbol: 'ASSISTANT_PROTECTED_PATHS',
      },
    },
  };

  // Row 2: Hub agent (callerKind: 'hub-agent')
  const hubAgentClassB = cellFromAssertCanMerge({
    mergeClass: 'b',
    callerKind: 'hub-agent',
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
    sourceFile: mergeClassesPath,
    sourceSymbol: 'hubAgent.mergeWhenGreen',
  });
  const hubAgentCells = {
    class_a: cellFromAssertCanMerge({
      mergeClass: 'a',
      callerKind: 'hub-agent',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
    }),
    class_b_own: hubAgentClassB,
    class_b_other: hubAgentClassB,
    core: cellFromAssertCanMerge({
      mergeClass: 'core',
      callerKind: 'hub-agent',
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
      sourceFile: 'services/control-api/src/repomerge.js',
      sourceSymbol: 'assertCanMerge',
      locked: true,
    }),
    protected_set: {
      mode: 'never',
      label: 'Never (security floor)',
      enforcement: 'enforced',
      locked: true,
      source: {
        file: 'services/control-api/src/plans-contract.js',
        symbol: 'ASSISTANT_PROTECTED_PATHS',
      },
    },
  };

  // Row 3: Hub admin assistant, unattended (poller / restricted kind, enforced via PlansService)
  const modeA = normalizeAssistantCellMode(assistantMerge.class_a, 'never');
  const rawClassB = String(assistantMerge.class_b || '')
    .trim()
    .toLowerCase();
  const modeBOwn =
    rawClassB === 'plan_own' || rawClassB === 'plan'
      ? 'plan'
      : normalizeAssistantCellMode(assistantMerge.class_b_own, 'never');
  const modeBOther = rawClassB === 'plan' ? 'plan' : 'never';
  const assistantUnattendedCells = {
    class_a: {
      mode: modeA,
      label: assistantModeLabel(modeA),
      enforcement: 'enforced',
      locked: false,
      source: { file: adminPolicyPath, symbol: 'assistant_merge.class_a' },
    },
    class_b_own: {
      mode: modeBOwn,
      label: assistantModeLabel(modeBOwn),
      enforcement: 'enforced',
      locked: false,
      source: { file: adminPolicyPath, symbol: 'assistant_merge.class_b' },
    },
    class_b_other: {
      mode: modeBOther,
      label: assistantModeLabel(modeBOther),
      enforcement: 'enforced',
      locked: false,
      source: { file: adminPolicyPath, symbol: 'assistant_merge.class_b' },
    },
    core: {
      mode: 'never',
      label: 'Never (security floor)',
      enforcement: 'enforced',
      locked: true,
      source: {
        file: 'kit/hub-admin-assistant/security-floor.yaml',
        symbol: 'assistant_merge.core',
      },
    },
    protected_set: {
      mode: 'never',
      label: 'Never (security floor; enforced on assistant kind)',
      enforcement: 'enforced',
      locked: true,
      source: { file: 'services/control-api/src/plans-contract.js', symbol: 'PROTECTED_PATHS' },
    },
  };

  // Row 4: Hub admin assistant, attended (operator terminal under human sign-in -> guidance only!)
  const guidanceSource = {
    file: 'docs/prd/hub-admin-assistant-kit-prd.md',
    symbol: '9.14-merge-permission-matrix',
  };
  const assistantAttendedCells = {
    class_a: {
      mode: 'guidance_green',
      label: 'Green checks (CLI prompt; operator sign-in)',
      enforcement: 'guidance',
      locked: false,
      source: guidanceSource,
    },
    class_b_own: {
      mode: 'guidance_green',
      label: 'Green checks (CLI prompt; operator sign-in)',
      enforcement: 'guidance',
      locked: false,
      source: guidanceSource,
    },
    class_b_other: {
      mode: 'guidance_ask_human',
      label: 'Ask hub admin at the prompt (guidance only)',
      enforcement: 'guidance',
      locked: false,
      source: guidanceSource,
    },
    core: {
      mode: 'guidance_ask_human',
      label: 'Ask hub admin at the prompt (guidance only)',
      enforcement: 'guidance',
      locked: false,
      source: guidanceSource,
    },
    protected_set: {
      mode: 'guidance_human_only',
      label: 'Hub admin merges directly (guidance only; shares human session)',
      enforcement: 'guidance',
      locked: true,
      source: guidanceSource,
    },
  };

  // Row 5: Hub admin human (callerKind: 'human', governed by assertCanMerge + mergeWithoutApproval + CODEOWNERS)
  const humanA = cellFromAssertCanMerge({
    mergeClass: 'a',
    callerKind: 'human',
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
    sourceFile: mergeClassesPath,
    sourceSymbol: 'hubAdmin.mergeWithoutApproval',
  });
  const humanB = cellFromAssertCanMerge({
    mergeClass: 'b',
    callerKind: 'human',
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
    sourceFile: mergeClassesPath,
    sourceSymbol: 'hubAdmin.mergeWithoutApproval',
  });
  const humanCore = cellFromAssertCanMerge({
    mergeClass: 'core',
    callerKind: 'human',
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
    sourceFile: mergeClassesPath,
    sourceSymbol: 'hubAdmin.mergeWithoutApproval',
  });
  const humanProtected = cellFromAssertCanMerge({
    mergeClass: 'core',
    callerKind: 'human',
    hubAdminMergeWithoutApproval,
    hubAgentMergeClasses,
    sourceFile: '.github/CODEOWNERS',
    sourceSymbol: 'ruleset+CODEOWNERS',
    note: hubAdminMergeWithoutApproval
      ? 'Green checks + live CODEOWNERS ruleset'
      : 'Green checks + reserved-human approval + CODEOWNERS ruleset',
  });

  const rows = [
    { id: 'spoke_agent', label: 'Spoke agent', cells: spokeAgentCells },
    {
      id: 'hub_agent',
      label: 'Hub agent (main, engineering, reviewer, reliability)',
      cells: hubAgentCells,
    },
    {
      id: 'assistant_unattended',
      label: 'Hub admin assistant (unattended)',
      cells: assistantUnattendedCells,
    },
    {
      id: 'assistant_attended',
      label: 'Hub admin assistant (attended)',
      cells: assistantAttendedCells,
    },
    {
      id: 'hub_admin_human',
      label: 'Hub admin human',
      cells: {
        class_a: humanA,
        class_b_own: humanB,
        class_b_other: humanB,
        core: humanCore,
        protected_set: humanProtected,
      },
    },
  ];

  return {
    columns: MERGE_PERMISSION_COLUMNS,
    rows,
    protectedPaths,
    resolvedSha,
    mergeClassesSha,
    kitVersion,
    securityFloorVersion,
    stale,
    readAt: new Date(now()).toISOString(),
    sources: {
      mergeClassesPath,
      adminPolicyPath,
      serverRule: 'services/control-api/src/repomerge.js#assertCanMerge',
    },
  };
}

/**
 * Apply a validated `assistant_merge` selector proposal to raw `policies/hub-admin.yaml` text
 * while preserving YAML comments and rejecting any attempt to loosen locked security-floor cells
 * (AX13 v2, PRD hub-admin-assistant-kit 9.15).
 */
export function applyAssistantMergeProposal(currentYamlText, proposal = {}) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    throw new HttpError(400, 'proposal body must be an object');
  }
  for (const lockedKey of LOCKED_PROPOSAL_KEYS) {
    if (proposal[lockedKey] !== undefined) {
      throw new HttpError(
        403,
        `cannot modify security-floor locked merge permission '${lockedKey}'`,
      );
    }
  }
  const hasA = proposal.class_a !== undefined;
  const hasB = proposal.class_b !== undefined;
  if (!hasA && !hasB) {
    throw new HttpError(400, 'at least one of class_a or class_b is required');
  }
  if (hasA && !ALLOWED_CLASS_A_MODES.includes(proposal.class_a)) {
    throw new HttpError(400, `class_a must be one of ${ALLOWED_CLASS_A_MODES.join(', ')}`);
  }
  if (hasB && !ALLOWED_CLASS_B_MODES.includes(proposal.class_b)) {
    throw new HttpError(400, `class_b must be one of ${ALLOWED_CLASS_B_MODES.join(', ')}`);
  }

  const doc = parseDocument(String(currentYamlText || ''));
  if (doc.errors?.length) {
    throw new HttpError(400, `current hub-admin.yaml is invalid YAML: ${doc.errors[0].message}`);
  }
  const beforeObj = doc.toJS() || {};
  const beforeMerge =
    beforeObj.assistant_merge && typeof beforeObj.assistant_merge === 'object'
      ? beforeObj.assistant_merge
      : {};
  const before = {
    class_a: ALLOWED_CLASS_A_MODES.includes(beforeMerge.class_a) ? beforeMerge.class_a : 'never',
    class_b: ALLOWED_CLASS_B_MODES.includes(beforeMerge.class_b) ? beforeMerge.class_b : 'never',
  };
  const nextA = hasA ? proposal.class_a : before.class_a;
  const nextB = hasB ? proposal.class_b : before.class_b;
  if (nextA === before.class_a && nextB === before.class_b) {
    throw new HttpError(400, 'proposed merge permissions match current policy');
  }

  if (hasA) doc.setIn(['assistant_merge', 'class_a'], nextA);
  if (hasB) doc.setIn(['assistant_merge', 'class_b'], nextB);

  const afterObj = doc.toJS();
  const resolved = resolveHubAdminPolicy(afterObj);
  if (resolved.errors?.length) {
    throw new HttpError(
      400,
      `proposed policy fails schema or security-floor validation: ${resolved.errors.join('; ')}`,
    );
  }
  return {
    yaml: doc.toString(),
    before,
    after: { class_a: nextA, class_b: nextB },
    resolvedSha: resolved.resolvedSha,
  };
}

/**
 * Service backing `GET /api/hub/merge-permissions` (v1) and
 * `POST /api/hub/merge-permissions/propose-pr` (v2, PRD 9.15).
 */
export class MergePermissionsService {
  constructor({
    loadMergePolicy = null,
    loadAdminPolicy = null,
    github = null,
    fleetRepo = '',
    audit = null,
    hubSlug = 'hub',
    now = Date.now,
  } = {}) {
    this.loadMergePolicy = loadMergePolicy;
    this.loadAdminPolicy = loadAdminPolicy;
    this.github = github;
    this.fleetRepo = String(fleetRepo || '').trim();
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.now = now;
  }

  _assertCaller(principal) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (principal.kind === 'hub') return;
    if (
      principal.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    ) {
      return;
    }
    if (
      principal.kind === 'assistant' &&
      principal.tier === 'restricted' &&
      principal.binding === 'hub'
    ) {
      return;
    }
    throw new HttpError(403, 'hub-admin session required for merge permissions');
  }

  _assertHumanAdmin(principal) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (
      principal.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    ) {
      return;
    }
    throw new HttpError(
      403,
      'human hub-admin session required to propose a merge-permissions policy PR',
    );
  }

  async get(principal) {
    this._assertCaller(principal);
    let mergePolicy = {};
    let adminPolicy = {};
    let stale = false;
    if (typeof this.loadMergePolicy === 'function') {
      try {
        mergePolicy = (await this.loadMergePolicy()) || {};
      } catch {
        stale = true;
      }
    }
    if (typeof this.loadAdminPolicy === 'function') {
      try {
        adminPolicy = (await this.loadAdminPolicy()) || {};
      } catch {
        stale = true;
      }
    }
    return computeMergePermissionsMatrix({
      mergePolicy,
      adminPolicy: { ...adminPolicy, stale: Boolean(adminPolicy?.stale || stale) },
      now: this.now,
    });
  }

  /**
   * AX13 v2 (PRD 9.15): open a DRAFT fleet PR updating editable `assistant_merge` cells in
   * `policies/hub-admin.yaml`. Never a live toggle; CODEOWNERS `/policies/` requires human merge.
   */
  async proposePolicyPr(principal, body) {
    this._assertHumanAdmin(principal);
    if (!this.github?.getFile || !this.github?.openPullRequest || !this.fleetRepo) {
      throw new HttpError(503, 'fleet GitHub integration is not configured for policy PRs');
    }
    const adminPolicy =
      typeof this.loadAdminPolicy === 'function' ? (await this.loadAdminPolicy()) || {} : {};
    if (adminPolicy.stale) {
      throw new HttpError(409, 'hub admin policy is stale; refresh before proposing a policy PR');
    }
    const adminPolicyPath = String(adminPolicy.path || 'policies/hub-admin.yaml');
    const currentFile = await this.github.getFile(this.fleetRepo, adminPolicyPath, 'main');
    const rawText =
      typeof currentFile === 'string'
        ? currentFile
        : String(currentFile?.text ?? currentFile?.content ?? '');
    if (!rawText.trim()) {
      throw new HttpError(404, `${adminPolicyPath} not found on ${this.fleetRepo}@main`);
    }

    const requester = String(principal.email || principal.subject || 'hub-admin');
    const edited = applyAssistantMergeProposal(rawText, { ...body, requester });
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 500)
        : 'Updated via Hub Pulse merge-permissions selector.';

    const stamp = new Date(this.now())
      .toISOString()
      .replace(/[-:T.Z]/g, '')
      .slice(0, 14);
    const branch = `policy/merge-permissions-${stamp}`;
    const title = `chore(policy): update assistant_merge permissions (${edited.after.class_a}/${edited.after.class_b})`;
    const prBody = [
      'Proposed via **Hub Pulse -> Merge permissions** (AX13 v2; never a live toggle).',
      '',
      `- **Requester:** \`${requester}\``,
      `- **Reason:** ${reason}`,
      `- **\`assistant_merge.class_a\`:** \`${edited.before.class_a}\` -> \`${edited.after.class_a}\``,
      `- **\`assistant_merge.class_b\`:** \`${edited.before.class_b}\` -> \`${edited.after.class_b}\``,
      '- **Security-floor cells (`core`, `protected_set`):** locked (unchanged)',
      `- **Proposed resolved policy SHA:** \`${edited.resolvedSha}\``,
      '',
      'Merging this draft PR (subject to `/policies/` CODEOWNERS review) activates the updated policy on next resolution.',
    ].join('\n');

    const pr = await this.github.openPullRequest({
      repo: this.fleetRepo,
      base: 'main',
      branch,
      files: { [adminPolicyPath]: edited.yaml },
      title,
      body: prBody,
      draft: true,
    });

    if (this.audit?.append) {
      await this.audit.append({
        slug: this.hubSlug,
        event: 'merge_permissions.pr_opened',
        actor: `human:${requester} via pulse`,
        subject: `${this.fleetRepo}#${pr.number}`,
        data: {
          repo: this.fleetRepo,
          path: adminPolicyPath,
          branch,
          prNumber: pr.number,
          prUrl: pr.url,
          draft: true,
          before: edited.before,
          after: edited.after,
          proposedResolvedSha: edited.resolvedSha,
        },
      });
    }

    return {
      pr: {
        number: pr.number,
        url: pr.url,
        branch: pr.branch || branch,
        draft: true,
        reused: Boolean(pr.reused),
      },
      before: edited.before,
      pending: edited.after,
      resolvedSha: String(adminPolicy.resolvedSha || ''),
      proposedResolvedSha: edited.resolvedSha,
    };
  }
}
