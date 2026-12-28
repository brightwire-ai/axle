// #2325: Pulse GitHub governance dashboard & owner-gated auto-merge policy PR service.
// Default off unless opted in. Non-owner callers fail closed (401/403) on policy mutations.
// Policy changes never apply live; they open an audited DRAFT PR against the policy file.

import { parseDocument } from 'yaml';
import { HttpError } from './http.js';

export const TRACKED_ISSUE_LABELS = Object.freeze([
  'needs-triage',
  'accepted',
  'agent:running',
  'awaiting:maintainer',
]);

export const TRACKED_PR_LABELS = Object.freeze([
  'needs-triage',
  'accepted',
  'agent:running',
  'awaiting:maintainer',
  'tier:green',
  'tier:yellow',
  'tier:red',
]);

export const SOURCE_ATTRIBUTION_LABELS = Object.freeze([
  'src:factory',
  'src:hub',
  'src:agent',
  'src:scrub',
  'src:human',
]);

export const ALLOWED_GREEN_MODES = Object.freeze(['auto_when_green', 'owner_only']);
export const ALLOWED_YELLOW_MODES = Object.freeze(['maintainer_four_locks', 'owner_only']);
export const ALLOWED_SPOKE_LANES = Object.freeze(['delegated', 'triage_only', 'disabled']);
export const ALLOWED_HUB_BOT_LANES = Object.freeze(['disabled', 'green_only', 'green_yellow']);

export const GOVERNANCE_PRESETS = Object.freeze({
  strict: {
    id: 'strict',
    label: 'Strict (Owner-only)',
    description: 'All PR tiers and automated bot lanes require explicit owner merge.',
    tiers: { green: 'owner_only', yellow: 'owner_only', red: 'owner_only' },
    lanes: { maintenanceSpoke: 'triage_only', hubAdminBot: 'disabled', codingAgents: 'draft_only' },
    mergePacingMinutes: 6,
  },
  standard: {
    id: 'standard',
    label: 'Standard (Tier-delegated)',
    description:
      'Green and Yellow delegated with Software Factory verification gates; Red and owner-held paths stay owner-only.',
    tiers: { green: 'auto_when_green', yellow: 'maintainer_four_locks', red: 'owner_only' },
    lanes: { maintenanceSpoke: 'delegated', hubAdminBot: 'disabled', codingAgents: 'draft_only' },
    mergePacingMinutes: 6,
  },
});

const DEFAULT_OWNER_ONLY_MERGES = Object.freeze([
  'a change to a maintainer policy file',
  'an identity, authentication, or delegated-auth change',
  'a change under .github/workflows',
  'tier:red / Trusted Computing Base (TCB) paths',
]);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DAY_MS = 24 * 3600_000;
const WEEK_MS = 7 * DAY_MS;
const MAX_PR_CHECK_PROBES = 25;

const GOV_COMMENT_START = '# pulse-governance:start';
const GOV_COMMENT_END = '# pulse-governance:end';

function emptyLabelMap(keys) {
  const out = {};
  for (const k of keys) out[k] = 0;
  return out;
}

function labelsOf(item) {
  if (!Array.isArray(item?.labels)) return [];
  return item.labels
    .map((l) => (typeof l === 'string' ? l : l?.name))
    .filter((s) => typeof s === 'string' && s.trim());
}

function tsMs(iso) {
  if (!iso) return Number.NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 100) / 100;
}

function sourceAttributionOf(labels) {
  for (const s of SOURCE_ATTRIBUTION_LABELS) {
    if (labels.includes(s)) return s;
  }
  return 'unknown';
}

export function commitChecksToState(checks) {
  if (!checks || typeof checks !== 'object') return 'unknown';
  const failed = Number(checks.failed) || 0;
  const pending = Number(checks.pending) || 0;
  const total = Number(checks.total) || 0;
  if (failed > 0) return 'failing';
  if (pending > 0) return 'pending';
  if (total > 0) return 'passing';
  return 'unknown';
}

function checkStateOf(pr) {
  const raw = String(pr?.checksState || pr?.checks?.state || '')
    .trim()
    .toLowerCase();
  if (raw === 'failure' || raw === 'failing' || raw === 'error') return 'failing';
  if (raw === 'success' || raw === 'passing' || raw === 'passed') return 'passing';
  if (raw === 'pending') return 'pending';
  if (
    pr?.checks &&
    typeof pr.checks === 'object' &&
    ('failed' in pr.checks || 'pending' in pr.checks || 'total' in pr.checks)
  ) {
    return commitChecksToState(pr.checks);
  }
  return 'unknown';
}

function parseGovernanceCommentBlock(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText) return {};
  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.trim() === GOV_COMMENT_START);
  if (startIdx < 0) return {};
  const endIdx = lines.findIndex((l, idx) => idx > startIdx && l.trim() === GOV_COMMENT_END);
  if (endIdx < 0) return {};

  const out = { tiers: {}, lanes: {} };
  for (let i = startIdx + 1; i < endIdx; i += 1) {
    const m = lines[i].match(/^\s*#\s*([A-Za-z0-9_.]+)\s*:\s*([A-Za-z0-9_-]+)\s*$/);
    if (!m) continue;
    const [, key, val] = m;
    if (key === 'tiers.green') out.tiers.green = val;
    else if (key === 'tiers.yellow') out.tiers.yellow = val;
    else if (key === 'lanes.maintenanceSpoke') out.lanes.maintenanceSpoke = val;
    else if (key === 'lanes.hubAdminBot') out.lanes.hubAdminBot = val;
    else if (key === 'mergePacingMinutes') out.mergePacingMinutes = Number(val);
  }
  return out;
}

function formatGovernanceCommentBlock({ tiers, lanes, mergePacingMinutes }) {
  return [
    GOV_COMMENT_START,
    `# tiers.green: ${tiers.green}`,
    `# tiers.yellow: ${tiers.yellow}`,
    '# tiers.red: owner_only',
    `# lanes.maintenanceSpoke: ${lanes.maintenanceSpoke}`,
    `# lanes.hubAdminBot: ${lanes.hubAdminBot}`,
    '# lanes.codingAgents: draft_only',
    `# mergePacingMinutes: ${mergePacingMinutes}`,
    GOV_COMMENT_END,
  ];
}

function upsertGovernanceCommentBlock(yamlText, next) {
  const blockLines = formatGovernanceCommentBlock(next);
  const lines = String(yamlText || '').split(/\r?\n/);
  const startIdx = lines.findIndex((l) => l.trim() === GOV_COMMENT_START);
  const endIdx =
    startIdx >= 0
      ? lines.findIndex((l, idx) => idx > startIdx && l.trim() === GOV_COMMENT_END)
      : -1;

  if (startIdx >= 0 && endIdx > startIdx) {
    const updated = [...lines.slice(0, startIdx), ...blockLines, ...lines.slice(endIdx + 1)];
    const joined = updated.join('\n');
    return joined.endsWith('\n') ? joined : `${joined}\n`;
  }
  const trimmed = String(yamlText || '').replace(/\s*$/, '');
  return `${trimmed}\n\n${blockLines.join('\n')}\n`;
}

function failClosedPolicy({
  repo = '',
  path = '.github/maintainer-policy.yml',
  parseError = false,
} = {}) {
  return {
    repo,
    path,
    tiers: { green: 'owner_only', yellow: 'owner_only', red: 'owner_only' },
    lanes: { maintenanceSpoke: 'triage_only', hubAdminBot: 'disabled', codingAgents: 'draft_only' },
    mergePacingMinutes: 6,
    ownerOnlyMerges: [...DEFAULT_OWNER_ONLY_MERGES],
    locked: {
      redTier: true,
      codingAgents: true,
      ownerOnlyPaths: true,
    },
    ...(parseError ? { parseError: true } : {}),
  };
}

/**
 * Compute per-repository status, CI health, velocity metrics, and recent bot merges (#2325).
 */
export function computeRepoGovernanceMetrics({
  repo,
  openIssues = [],
  closedIssues = [],
  openPulls = [],
  mergedPulls = [],
  defaultBranchHealth = 'unknown',
  stalledThresholdHours = 4,
  now = Date.now,
} = {}) {
  const nowMs = now();
  const stalledCutoffMs = nowMs - Math.max(1, Number(stalledThresholdHours) || 4) * 3600_000;
  const dayAgoMs = nowMs - DAY_MS;
  const weekAgoMs = nowMs - WEEK_MS;

  const issueRows = (Array.isArray(openIssues) ? openIssues : []).filter((i) => !i?.pullRequest);
  const closedIssueRows = (Array.isArray(closedIssues) ? closedIssues : []).filter(
    (i) => !i?.pullRequest,
  );
  const prRows = Array.isArray(openPulls) ? openPulls : [];
  const mergedRows = Array.isArray(mergedPulls) ? mergedPulls : [];

  const issueLabels = emptyLabelMap(TRACKED_ISSUE_LABELS);
  let stalledAgentClaims = 0;
  let issuesOpened7d = 0;

  for (const issue of issueRows) {
    const labels = labelsOf(issue);
    for (const k of TRACKED_ISSUE_LABELS) {
      if (labels.includes(k)) issueLabels[k] += 1;
    }
    const createdMs = tsMs(issue.createdAt);
    if (Number.isFinite(createdMs) && createdMs >= weekAgoMs) issuesOpened7d += 1;
    const updatedMs = tsMs(issue.updatedAt || issue.createdAt);
    if (
      labels.includes('agent:running') &&
      Number.isFinite(updatedMs) &&
      updatedMs < stalledCutoffMs
    ) {
      stalledAgentClaims += 1;
    }
  }

  let issuesClosed7d = 0;
  for (const issue of closedIssueRows) {
    const closedMs = tsMs(issue.closedAt || issue.updatedAt);
    if (Number.isFinite(closedMs) && closedMs >= weekAgoMs) issuesClosed7d += 1;
  }

  const prLabels = emptyLabelMap(TRACKED_PR_LABELS);
  let failingCheckPrs = 0;
  let blockedOnOwnerReview = 0;

  for (const pr of prRows) {
    const labels = labelsOf(pr);
    for (const k of TRACKED_PR_LABELS) {
      if (labels.includes(k)) prLabels[k] += 1;
    }
    if (checkStateOf(pr) === 'failing') failingCheckPrs += 1;
    const updatedMs = tsMs(pr.updatedAt || pr.createdAt);
    if (
      labels.includes('agent:running') &&
      Number.isFinite(updatedMs) &&
      updatedMs < stalledCutoffMs
    ) {
      stalledAgentClaims += 1;
    }
    if (labels.includes('tier:red') || labels.includes('awaiting:maintainer')) {
      blockedOnOwnerReview += 1;
    }
  }

  let prsMerged24h = 0;
  let prsMerged7d = 0;
  const mergeDurationsHours = [];
  const recentMerges = [];

  const sortedMerged = [...mergedRows].sort(
    (a, b) => (tsMs(b.mergedAt) || 0) - (tsMs(a.mergedAt) || 0),
  );
  for (const pr of sortedMerged) {
    const mergedMs = tsMs(pr.mergedAt);
    const createdMs = tsMs(pr.createdAt);
    if (Number.isFinite(mergedMs)) {
      if (mergedMs >= dayAgoMs) prsMerged24h += 1;
      if (mergedMs >= weekAgoMs) {
        prsMerged7d += 1;
        if (Number.isFinite(createdMs) && mergedMs >= createdMs) {
          mergeDurationsHours.push((mergedMs - createdMs) / 3600_000);
        }
      }
    }
    if (recentMerges.length < 10) {
      const labels = labelsOf(pr);
      recentMerges.push({
        repo: String(repo || ''),
        number: Number(pr.number) || 0,
        title: String(pr.title || '').slice(0, 160),
        url: typeof pr.url === 'string' ? pr.url : null,
        author: pr.author ? String(pr.author) : null,
        sourceLabel: sourceAttributionOf(labels),
        mergedAt: pr.mergedAt || null,
      });
    }
  }

  const prsMergedPerDay = Math.round((prsMerged7d / 7) * 100) / 100;
  return {
    repo: String(repo || ''),
    openIssues: {
      total: issueRows.length,
      byLabel: issueLabels,
    },
    openPulls: {
      total: prRows.length,
      byLabel: prLabels,
    },
    ciHealth: {
      defaultBranch: defaultBranchHealth || 'unknown',
      failingCheckPrs,
      stalledAgentClaims,
      blockedOnOwnerReview,
    },
    velocity: {
      prsMerged24h,
      prsMerged7d,
      prsMergedPerDay,
      medianTimeToMergeHours: median(mergeDurationsHours),
      issuesOpened7d,
      issuesClosed7d,
      mergeQueueThroughput7d: prsMerged7d,
    },
    recentMerges,
    _mergeDurationsHours: mergeDurationsHours,
  };
}

/**
 * Roll up per-repo governance metrics across tracked repositories.
 */
export function rollupGovernanceMetrics(repoRows = []) {
  const issueLabels = emptyLabelMap(TRACKED_ISSUE_LABELS);
  const prLabels = emptyLabelMap(TRACKED_PR_LABELS);
  let openIssuesTotal = 0;
  let openPullsTotal = 0;
  let failingCheckPrs = 0;
  let stalledAgentClaims = 0;
  let blockedOnOwnerReview = 0;
  let prsMerged24h = 0;
  let prsMerged7d = 0;
  let issuesOpened7d = 0;
  let issuesClosed7d = 0;
  const allDurations = [];
  const allMerges = [];

  for (const row of repoRows) {
    openIssuesTotal += row.openIssues?.total || 0;
    openPullsTotal += row.openPulls?.total || 0;
    for (const k of TRACKED_ISSUE_LABELS) issueLabels[k] += row.openIssues?.byLabel?.[k] || 0;
    for (const k of TRACKED_PR_LABELS) prLabels[k] += row.openPulls?.byLabel?.[k] || 0;
    failingCheckPrs += row.ciHealth?.failingCheckPrs || 0;
    stalledAgentClaims += row.ciHealth?.stalledAgentClaims || 0;
    blockedOnOwnerReview += row.ciHealth?.blockedOnOwnerReview || 0;
    prsMerged24h += row.velocity?.prsMerged24h || 0;
    prsMerged7d += row.velocity?.prsMerged7d || 0;
    issuesOpened7d += row.velocity?.issuesOpened7d || 0;
    issuesClosed7d += row.velocity?.issuesClosed7d || 0;
    if (Array.isArray(row._mergeDurationsHours)) allDurations.push(...row._mergeDurationsHours);
    if (Array.isArray(row.recentMerges)) allMerges.push(...row.recentMerges);
  }

  allMerges.sort((a, b) => (tsMs(b.mergedAt) || 0) - (tsMs(a.mergedAt) || 0));

  return {
    repoCount: repoRows.length,
    openIssues: { total: openIssuesTotal, byLabel: issueLabels },
    openPulls: { total: openPullsTotal, byLabel: prLabels },
    ciHealth: { failingCheckPrs, stalledAgentClaims, blockedOnOwnerReview },
    velocity: {
      prsMerged24h,
      prsMerged7d,
      prsMergedPerDay: Math.round((prsMerged7d / 7) * 100) / 100,
      medianTimeToMergeHours: median(allDurations),
      issuesOpened7d,
      issuesClosed7d,
      mergeQueueThroughput7d: prsMerged7d,
    },
    recentMerges: allMerges.slice(0, 15),
  };
}

/**
 * Parse `.github/maintainer-policy.yml` into normalized Pulse GitHub governance policy controls.
 * Fails closed to owner-only / triage-only defaults when YAML is missing or malformed.
 */
export function extractGovernancePolicy(
  yamlText,
  { repo = '', path = '.github/maintainer-policy.yml' } = {},
) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    return failClosedPolicy({ repo, path, parseError: false });
  }
  const doc = parseDocument(yamlText);
  if (doc.errors?.length) {
    return failClosedPolicy({ repo, path, parseError: true });
  }
  const obj = doc.toJS();
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return failClosedPolicy({ repo, path, parseError: true });
  }

  const gov = parseGovernanceCommentBlock(yamlText);
  const classes = Array.isArray(obj?.mergeClasses?.classes) ? obj.mergeClasses.classes : [];
  const greenClass = classes.find((c) => c?.id === 'green');
  const yellowClass = classes.find((c) => c?.id === 'yellow');
  const redClass = classes.find((c) => c?.id === 'red');

  const green = ALLOWED_GREEN_MODES.includes(gov?.tiers?.green)
    ? gov.tiers.green
    : greenClass?.mergeAfterRuleset === 'maintainer'
      ? 'auto_when_green'
      : 'owner_only';
  const yellow = ALLOWED_YELLOW_MODES.includes(gov?.tiers?.yellow)
    ? gov.tiers.yellow
    : yellowClass?.mergeAfterRuleset === 'maintainer'
      ? 'maintainer_four_locks'
      : 'owner_only';
  // Red PRs and owner-held paths remain owner-only.
  const red = 'owner_only';

  const maintenanceSpoke = ALLOWED_SPOKE_LANES.includes(gov?.lanes?.maintenanceSpoke)
    ? gov.lanes.maintenanceSpoke
    : green === 'owner_only' && yellow === 'owner_only'
      ? 'triage_only'
      : 'delegated';
  const hubAdminBot = ALLOWED_HUB_BOT_LANES.includes(gov?.lanes?.hubAdminBot)
    ? gov.lanes.hubAdminBot
    : 'disabled';
  const pacingRaw = Number(gov?.mergePacingMinutes);
  const mergePacingMinutes =
    Number.isInteger(pacingRaw) && pacingRaw >= 0 && pacingRaw <= 1440 ? pacingRaw : 6;

  const ownerOnlyList = [
    ...(Array.isArray(redClass?.ownerOnlyMerges) ? redClass.ownerOnlyMerges.map(String) : []),
    ...(Array.isArray(obj?.decisionRights?.ownerOnly)
      ? obj.decisionRights.ownerOnly.map((r) => String(r?.summary || r?.id || '')).filter(Boolean)
      : []),
  ];

  return {
    repo,
    path,
    tiers: { green, yellow, red },
    lanes: { maintenanceSpoke, hubAdminBot, codingAgents: 'draft_only' },
    mergePacingMinutes,
    ownerOnlyMerges: ownerOnlyList.length
      ? [...new Set(ownerOnlyList)]
      : [...DEFAULT_OWNER_ONLY_MERGES],
    locked: {
      redTier: true,
      codingAgents: true,
      ownerOnlyPaths: true,
    },
  };
}

/**
 * Apply an owner-gated GitHub auto-merge policy proposal to `.github/maintainer-policy.yml`,
 * strictly conforming to `ci/maintainer_policy_lint.py` (no unknown top-level keys and no
 * schema-invalid `mergeAfterRuleset` mutations) and failing closed (403) on any attempt to
 * loosen red/coding-agent locks.
 */
export function applyGovernancePolicyProposal(currentYamlText, proposal = {}) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    throw new HttpError(400, 'proposal body must be an object');
  }
  if (proposal.preset === 'buildout') {
    throw new HttpError(
      403,
      'buildout preset allowing bot auto-merge on red PRs requires explicit owner policy change and is refused',
    );
  }
  if (proposal.ownerOnlyMerges !== undefined) {
    throw new HttpError(403, 'cannot weaken ownerOnlyMerges via UI policy proposal');
  }
  if (proposal.tiers?.red !== undefined && proposal.tiers.red !== 'owner_only') {
    throw new HttpError(
      403,
      'cannot delegate tier:red auto-merge; red PRs and owner-held paths remain owner-gated',
    );
  }
  if (proposal.lanes?.codingAgents !== undefined && proposal.lanes.codingAgents !== 'draft_only') {
    throw new HttpError(403, 'codingAgents lane is permanently locked to draft_only');
  }

  const rawText = String(currentYamlText || '');
  if (!rawText.trim()) {
    throw new HttpError(400, 'current policy YAML is empty');
  }
  const doc = parseDocument(rawText);
  if (doc.errors?.length) {
    throw new HttpError(400, `current policy YAML is invalid: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJS();
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'current policy YAML must be a mapping');
  }
  const before = extractGovernancePolicy(rawText);

  let nextTiers = { ...before.tiers };
  let nextLanes = { ...before.lanes };
  let nextPacing = before.mergePacingMinutes;

  if (proposal.preset !== undefined) {
    const preset = GOVERNANCE_PRESETS[String(proposal.preset)];
    if (!preset) {
      throw new HttpError(
        400,
        `preset must be one of ${Object.keys(GOVERNANCE_PRESETS).join(', ')}`,
      );
    }
    nextTiers = { ...preset.tiers };
    nextLanes = { ...preset.lanes };
    nextPacing = preset.mergePacingMinutes;
  }

  if (proposal.tiers?.green !== undefined) {
    if (!ALLOWED_GREEN_MODES.includes(proposal.tiers.green)) {
      throw new HttpError(400, `tiers.green must be one of ${ALLOWED_GREEN_MODES.join(', ')}`);
    }
    nextTiers.green = proposal.tiers.green;
  }
  if (proposal.tiers?.yellow !== undefined) {
    if (!ALLOWED_YELLOW_MODES.includes(proposal.tiers.yellow)) {
      throw new HttpError(400, `tiers.yellow must be one of ${ALLOWED_YELLOW_MODES.join(', ')}`);
    }
    nextTiers.yellow = proposal.tiers.yellow;
  }
  if (proposal.lanes?.maintenanceSpoke !== undefined) {
    if (!ALLOWED_SPOKE_LANES.includes(proposal.lanes.maintenanceSpoke)) {
      throw new HttpError(
        400,
        `lanes.maintenanceSpoke must be one of ${ALLOWED_SPOKE_LANES.join(', ')}`,
      );
    }
    nextLanes.maintenanceSpoke = proposal.lanes.maintenanceSpoke;
  }
  if (proposal.lanes?.hubAdminBot !== undefined) {
    if (!ALLOWED_HUB_BOT_LANES.includes(proposal.lanes.hubAdminBot)) {
      throw new HttpError(
        400,
        `lanes.hubAdminBot must be one of ${ALLOWED_HUB_BOT_LANES.join(', ')}`,
      );
    }
    nextLanes.hubAdminBot = proposal.lanes.hubAdminBot;
  }
  if (proposal.mergePacingMinutes !== undefined) {
    const p = Number(proposal.mergePacingMinutes);
    if (!Number.isInteger(p) || p < 0 || p > 1440) {
      throw new HttpError(400, 'mergePacingMinutes must be an integer between 0 and 1440');
    }
    nextPacing = p;
  }

  const unchanged =
    nextTiers.green === before.tiers.green &&
    nextTiers.yellow === before.tiers.yellow &&
    nextLanes.maintenanceSpoke === before.lanes.maintenanceSpoke &&
    nextLanes.hubAdminBot === before.lanes.hubAdminBot &&
    nextPacing === before.mergePacingMinutes;
  if (unchanged) {
    throw new HttpError(400, 'proposed GitHub governance policy matches current policy');
  }

  const nextYaml = upsertGovernanceCommentBlock(rawText, {
    tiers: nextTiers,
    lanes: nextLanes,
    mergePacingMinutes: nextPacing,
  });

  return {
    yaml: nextYaml,
    before: {
      tiers: before.tiers,
      lanes: before.lanes,
      mergePacingMinutes: before.mergePacingMinutes,
    },
    after: { tiers: nextTiers, lanes: nextLanes, mergePacingMinutes: nextPacing },
  };
}

function normalizeSpokeRepos(spokeRepos) {
  const out = new Map();
  if (!spokeRepos || typeof spokeRepos !== 'object') return out;
  const entries = spokeRepos instanceof Map ? spokeRepos.entries() : Object.entries(spokeRepos);
  for (const [slug, repos] of entries) {
    const cleanSlug = String(slug || '').trim();
    if (!cleanSlug) continue;
    const list = Array.isArray(repos) ? repos : typeof repos === 'string' ? [repos] : [];
    const valid = [
      ...new Set(list.map((r) => String(r || '').trim()).filter((r) => REPO_RE.test(r))),
    ];
    if (valid.length) out.set(cleanSlug, valid);
  }
  return out;
}

export class GithubGovernanceService {
  constructor({
    enabled = false,
    trackedRepos = [],
    spokeRepos = {},
    policyRepo = '',
    policyPath = '.github/maintainer-policy.yml',
    ownerEmails = [],
    spokeOptInSlugs = [],
    stalledHours = 4,
    github = null,
    audit = null,
    hubSlug = 'hub',
    now = Date.now,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.trackedRepos = [
      ...new Set(
        (trackedRepos || []).map((r) => String(r || '').trim()).filter((r) => REPO_RE.test(r)),
      ),
    ];
    this.spokeRepos = normalizeSpokeRepos(spokeRepos);
    this.policyRepo = REPO_RE.test(String(policyRepo || '').trim())
      ? String(policyRepo).trim()
      : this.trackedRepos[0] || '';
    this.policyPath = String(policyPath || '.github/maintainer-policy.yml').trim();
    this.ownerEmails = [
      ...new Set(
        (ownerEmails || [])
          .map((e) =>
            String(e || '')
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      ),
    ];
    this.spokeOptInSlugs = [
      ...new Set((spokeOptInSlugs || []).map((s) => String(s || '').trim()).filter(Boolean)),
    ];
    this.stalledHours = Math.max(1, Number(stalledHours) || 4);
    this.github = github;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.now = now;
  }

  _isOwner(principal) {
    if (!principal) return false;
    if (
      principal.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub' ||
      principal.coreApproval !== true
    ) {
      return false;
    }
    if (this.ownerEmails.length === 0) {
      return false;
    }
    const email = String(principal.email || '')
      .trim()
      .toLowerCase();
    return Boolean(email && this.ownerEmails.includes(email));
  }

  _assertHubReader(principal) {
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
    throw new HttpError(403, 'hub-admin session required for GitHub governance');
  }

  _assertOwnerCaller(principal) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (!this._isOwner(principal)) {
      throw new HttpError(
        403,
        'owner authentication required to propose GitHub auto-merge policy changes',
      );
    }
  }

  _resolveRepos(requested, allowedRepos = this.trackedRepos) {
    const allowed = Array.isArray(allowedRepos) ? allowedRepos : [];
    if (!requested) return allowed;
    const list = String(requested)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => REPO_RE.test(s));
    if (!list.length) return allowed;
    return list.filter((r) => allowed.includes(r));
  }

  async _defaultBranchHealth(repo) {
    if (!this.github?.defaultBranch || !this.github?.headSha || !this.github?.commitChecks) {
      return 'unknown';
    }
    try {
      const branch = await this.github.defaultBranch(repo);
      const sha = await this.github.headSha(repo, branch);
      const checks = await this.github.commitChecks(repo, sha);
      return commitChecksToState(checks);
    } catch {
      return 'unknown';
    }
  }

  async _enrichPullChecks(repo, openPulls) {
    const rows = Array.isArray(openPulls) ? openPulls : [];
    if (!this.github?.commitChecks) return rows;
    const out = [];
    let probed = 0;
    for (const pr of rows) {
      if (checkStateOf(pr) !== 'unknown' || !pr?.headSha || probed >= MAX_PR_CHECK_PROBES) {
        out.push(pr);
        continue;
      }
      probed += 1;
      try {
        const checks = await this.github.commitChecks(repo, pr.headSha);
        out.push({ ...pr, checksState: commitChecksToState(checks) });
      } catch {
        out.push({ ...pr, checksState: 'unknown' });
      }
    }
    return out;
  }

  async _collectDashboard({
    allowedRepos = this.trackedRepos,
    reposFilter = '',
    canMutatePolicy = false,
    includePolicy = true,
  } = {}) {
    if (!this.enabled) {
      return {
        enabled: false,
        trackedRepos: [],
        canMutatePolicy: false,
        repos: [],
        rollup: rollupGovernanceMetrics([]),
        policy: includePolicy
          ? extractGovernancePolicy('', { repo: this.policyRepo, path: this.policyPath })
          : null,
        presets: includePolicy ? Object.values(GOVERNANCE_PRESETS) : [],
        unavailable: {},
      };
    }
    const targetRepos = this._resolveRepos(reposFilter, allowedRepos);
    const unavailable = {};
    const repoRows = [];
    for (const repo of targetRepos) {
      try {
        const [openIssues, closedIssues, openPullsRaw, mergedPulls, defaultBranchHealth] =
          await Promise.all([
            this.github?.listIssues
              ? this.github.listIssues(repo, { state: 'open', perPage: 100, page: 1 })
              : [],
            this.github?.listIssues
              ? this.github.listIssues(repo, { state: 'closed', perPage: 50, page: 1 })
              : [],
            this.github?.listPullRequests
              ? this.github.listPullRequests(repo, { state: 'open', perPage: 100, page: 1 })
              : [],
            this.github?.listPullRequests
              ? this.github.listPullRequests(repo, { state: 'closed', perPage: 50, page: 1 })
              : [],
            this._defaultBranchHealth(repo),
          ]);
        const openPulls = await this._enrichPullChecks(repo, openPullsRaw);
        const merged = (Array.isArray(mergedPulls) ? mergedPulls : []).filter(
          (p) => p?.merged || p?.mergedAt,
        );
        const metrics = computeRepoGovernanceMetrics({
          repo,
          openIssues,
          closedIssues,
          openPulls,
          mergedPulls: merged,
          defaultBranchHealth,
          stalledThresholdHours: this.stalledHours,
          now: this.now,
        });
        repoRows.push(metrics);
      } catch (err) {
        unavailable[repo] = String(err?.message || 'GitHub read failed').slice(0, 180);
      }
    }

    let policy = null;
    if (includePolicy) {
      let policyText = '';
      if (this.policyRepo && this.github?.getFile) {
        try {
          const file = await this.github.getFile(this.policyRepo, this.policyPath, 'main');
          policyText = typeof file === 'string' ? file : String(file?.text ?? file?.content ?? '');
        } catch (err) {
          unavailable.policy = String(err?.message || 'policy read failed').slice(0, 180);
        }
      }
      policy = extractGovernancePolicy(policyText, {
        repo: this.policyRepo,
        path: this.policyPath,
      });
      if (policy.parseError && !unavailable.policy) {
        unavailable.policy = 'policy YAML failed to parse (fail-closed defaults applied)';
      }
    }

    const rollup = rollupGovernanceMetrics(repoRows);
    const publicRepos = repoRows.map(({ _mergeDurationsHours: _m, ...rest }) => rest);

    return {
      enabled: true,
      trackedRepos: [...allowedRepos],
      canMutatePolicy,
      repos: publicRepos,
      rollup,
      policy,
      presets: includePolicy ? Object.values(GOVERNANCE_PRESETS) : [],
      unavailable,
    };
  }

  async getHubDashboard(principal, opts = {}) {
    this._assertHubReader(principal);
    return this._collectDashboard({
      allowedRepos: this.trackedRepos,
      reposFilter: opts.repos,
      canMutatePolicy: this._isOwner(principal),
      includePolicy: true,
    });
  }

  async getSpokeDashboard(principal, slug, opts = {}) {
    if (!principal) throw new HttpError(401, 'authentication required');
    const allowedPrincipal =
      principal.kind === 'hub' ||
      (principal.kind === 'tenant' && principal.slug === slug) ||
      (principal.kind === 'human' &&
        ((principal.role === 'hub-admin' && principal.binding === 'hub') ||
          (principal.role === 'spoke-admin' && principal.binding === `tenant:${slug}`)));
    if (!allowedPrincipal) throw new HttpError(403, 'not authorized for spoke GitHub governance');
    if (!this.enabled || !this.spokeOptInSlugs.includes(slug)) {
      throw new HttpError(403, 'GitHub governance is not opted in for this spoke');
    }
    const allowedRepos = this.spokeRepos.get(slug) || [];
    return this._collectDashboard({
      allowedRepos,
      reposFilter: opts.repos,
      canMutatePolicy: false,
      includePolicy: false,
    });
  }

  async proposePolicyPr(principal, body) {
    this._assertOwnerCaller(principal);
    if (!this.enabled) {
      throw new HttpError(403, 'GitHub governance is not enabled');
    }
    if (!this.github?.getFile || !this.github?.openPullRequest || !this.policyRepo) {
      throw new HttpError(503, 'GitHub integration is not configured for governance policy PRs');
    }
    const currentFile = await this.github.getFile(this.policyRepo, this.policyPath, 'main');
    const rawText =
      typeof currentFile === 'string'
        ? currentFile
        : String(currentFile?.text ?? currentFile?.content ?? '');
    if (!rawText.trim()) {
      throw new HttpError(404, `${this.policyPath} not found on ${this.policyRepo}@main`);
    }

    const requester = String(principal.email || principal.subject || 'owner');
    const edited = applyGovernancePolicyProposal(rawText, body);
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 500)
        : 'Updated via Pulse GitHub Governance page.';

    const stamp = new Date(this.now())
      .toISOString()
      .replace(/[-:T.Z]/g, '')
      .slice(0, 14);
    const branch = `policy/github-governance-${stamp}`;
    const title = `chore(policy): update GitHub auto-merge governance (${edited.after.tiers.green}/${edited.after.tiers.yellow})`;
    const prBody = [
      'Proposed via **Pulse -> GitHub Governance** (#2325; owner-gated draft PR, never a live toggle).',
      '',
      `- **Owner:** \`${requester}\``,
      `- **Reason:** ${reason}`,
      `- **\`tiers.green\`:** \`${edited.before.tiers.green}\` -> \`${edited.after.tiers.green}\``,
      `- **\`tiers.yellow\`:** \`${edited.before.tiers.yellow}\` -> \`${edited.after.tiers.yellow}\``,
      `- **\`tiers.red\`:** \`${edited.after.tiers.red}\` (locked owner-held)`,
      `- **\`lanes.maintenanceSpoke\`:** \`${edited.before.lanes.maintenanceSpoke}\` -> \`${edited.after.lanes.maintenanceSpoke}\``,
      `- **\`lanes.hubAdminBot\`:** \`${edited.before.lanes.hubAdminBot}\` -> \`${edited.after.lanes.hubAdminBot}\``,
      `- **\`mergePacingMinutes\`:** \`${edited.before.mergePacingMinutes}\` -> \`${edited.after.mergePacingMinutes}\``,
      '',
      'Merging this draft PR activates the updated policy after owner review.',
    ].join('\n');

    const pr = await this.github.openPullRequest({
      repo: this.policyRepo,
      base: 'main',
      branch,
      files: { [this.policyPath]: edited.yaml },
      title,
      body: prBody,
      draft: true,
    });

    if (this.audit?.append) {
      await this.audit.append({
        slug: this.hubSlug,
        event: 'github_governance.pr_opened',
        actor: `human:${requester} via pulse`,
        subject: `${this.policyRepo}#${pr.number}`,
        data: {
          repo: this.policyRepo,
          path: this.policyPath,
          branch,
          prNumber: pr.number,
          prUrl: pr.url,
          draft: true,
          before: edited.before,
          after: edited.after,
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
    };
  }
}
