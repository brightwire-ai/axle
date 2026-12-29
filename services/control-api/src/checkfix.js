// Bounded correction-context assembly (Work-Topology unit 5: F14, F18) and
// machine-enforced check-fix loop on hub and tenant routes (Work-Topology unit 7: F19;
// Spoke Build Lane Phase 2 unit L219: PL F11).
//
// Deterministic, model-free coordination:
//   1. First red check on a head SHA triggers at most 1 automatic rerun (without spending coder
//      tokens) when GitHub Actions rerun is available.
//   2. Remaining red checks dispatch a correction runner generation on the SAME branch/PR with a
//      bounded, secret-redacted correction context (never full chat transcripts or card history),
//      preserving `parentRunId` and `buildId` for the L217 run ledger, up to 2 fix rounds.
//   3. Same check failing twice across fix attempts stops the card immediately
//      (`same_check_failed_twice`) and emits a clear failure report requiring a person to resume.
//   4. Reaching the 2-fix-round cap stops the card immediately (`max_fix_rounds_reached`) and
//      reports what failed, requiring a person.
//   5. Dollar spend thresholds (default $5 Quick / $15 Full) warn (`checkfix.spend-warning`) and
//      NEVER halt the loop. Unknown spend stays null and never warns falsely.
//   6. Green checks return `green` / `readyForReviewer: true` without dispatching a coder.
//   7. Inert when `RUNNER_CHECKFIX_ENABLED` is false (default). Strict tenant isolation via `slug`.

import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { ownerFromRequester, ownerIdentityForPrincipal } from './issue-ownership.js';
import { redactSecrets } from './redact.js';
import { redactReportText } from './reporting.js';
import { normalizeRunSpendUsd, resolveBuildId } from './run-ledger.js';
import { formatPullCheckResults } from './tenant-review-independence.js';

export const DEFAULT_MAX_AUTO_RERUNS = 1;
export const DEFAULT_MAX_FIX_ROUNDS = 2;

export const DEFAULT_SPEND_WARN_USD = Object.freeze({
  quick: 5,
  full: 15,
  default: 5,
});

export const CORRECTION_CONTEXT_DEFAULTS = Object.freeze({
  maxChars: 4000,
  maxLines: 80,
  maxChecks: 10,
  maxFindings: 10,
  maxSummaryChars: 300,
  maxReportChars: 1200,
  maxBriefChars: 600,
});

export const CHECKFIX_EVENTS = Object.freeze({
  RERUN: 'checkfix.rerun',
  FIX_DISPATCHED: 'checkfix.fix-dispatched',
  STOPPED: 'checkfix.stopped',
  GREEN: 'checkfix.green',
  SPEND_WARNING: 'checkfix.spend-warning',
});

export const STOP_REASONS = Object.freeze({
  SAME_CHECK_FAILED_TWICE: 'same_check_failed_twice',
  MAX_FIX_ROUNDS_REACHED: 'max_fix_rounds_reached',
});

const ACTIVE_RUNNER_STATES = new Set(['queued', 'running', 'partial']);
const PASSING_CHECK_STATES = new Set(['success', 'neutral', 'skipped']);
const EXTRA_SECRET_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._+/=-]{8,}/gi;

const roundUsd4 = (n) => Math.round(n * 10_000) / 10_000;

/**
 * Belt-and-braces secret redaction for any text entering a correction brief, failure report,
 * or check-fix audit event. Combines `redactSecrets` (gitleaks patterns + Axle tokens) with
 * `redactReportText` and Bearer/Basic header scrubbing.
 */
export function redactCheckFixText(input) {
  const raw = String(input ?? '');
  const first = redactSecrets(raw);
  const second = redactReportText(first.text);
  let extra = 0;
  const text = second.replace(EXTRA_SECRET_RE, () => {
    extra += 1;
    return '[redacted:auth-header]';
  });
  const redactions = { ...first.redactions };
  if (extra > 0) redactions['auth-header'] = (redactions['auth-header'] || 0) + extra;
  const reportDiff = second !== first.text ? 1 : 0;
  if (reportDiff > 0) redactions['runner-token'] = (redactions['runner-token'] || 0) + reportDiff;
  return {
    text,
    redactions,
    total: first.total + extra + reportDiff,
  };
}

function mergeRedactions(target, src) {
  if (!src) return;
  target.total += src.total || 0;
  for (const [rule, count] of Object.entries(src.redactions || {})) {
    target.rules[rule] = (target.rules[rule] || 0) + count;
  }
}

function cleanSingleLine(value, maxChars, redactionBag = null) {
  const r = redactCheckFixText(
    String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (redactionBag) mergeRedactions(redactionBag, r);
  if (r.text.length <= maxChars) return r.text;
  return `${r.text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanMultiLine(value, maxChars, redactionBag = null) {
  const r = redactCheckFixText(
    String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .trim(),
  );
  if (redactionBag) mergeRedactions(redactionBag, r);
  if (r.text.length <= maxChars) return r.text;
  let cut = r.text.slice(0, maxChars);
  const nl = cut.lastIndexOf('\n');
  if (nl > maxChars / 2) cut = cut.slice(0, nl);
  return `${cut.trimEnd()}…`;
}

function sanitizeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 500) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    // Strip query tokens/signatures so no pre-signed URL ever leaks into a brief or audit event.
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

function parseJsonColumn(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  }
  return typeof val === 'object' ? val : null;
}

/**
 * Resolve the single branch for a card/PR across generations (WT F16):
 * PR headRef > explicit branch > runner PR branch > runner branch > `card/<cardId>`.
 * Never mints a second branch or second pull request when an existing branch is known.
 */
export function resolveCheckFixBranch({
  pr = null,
  runner = null,
  cardId = null,
  branch = '',
} = {}) {
  const candidates = [
    pr?.headRef,
    branch,
    runner?.pr?.branch,
    runner?.branch,
    cardId || runner?.cardId ? `card/${String(cardId || runner?.cardId).trim()}` : null,
  ];
  for (const cand of candidates) {
    if (typeof cand !== 'string') continue;
    const trimmed = cand.trim();
    if (trimmed && trimmed !== 'main' && trimmed !== 'master') return trimmed;
  }
  return null;
}

function normalizeFailedCheck(raw, maxSummaryChars, redactionBag) {
  if (!raw || typeof raw !== 'object') return null;
  const name = cleanSingleLine(raw.name || raw.context || '', 160, redactionBag);
  if (!name) return null;
  const kind = raw.kind === 'status' ? 'status' : 'check';
  const conclusion = cleanSingleLine(
    raw.conclusion || raw.state || 'failure',
    40,
    redactionBag,
  ).toLowerCase();
  const title = raw.title ? cleanSingleLine(raw.title, 160, redactionBag) : null;
  const rawSummary = raw.summary || raw.description || raw.log || '';
  const summary = rawSummary ? cleanSingleLine(rawSummary, maxSummaryChars, redactionBag) : null;
  const url = sanitizeUrl(raw.url || raw.html_url || raw.target_url);
  return {
    name,
    kind,
    conclusion: conclusion || 'failure',
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(url ? { url } : {}),
  };
}

function normalizeFinding(raw, maxSummaryChars, redactionBag) {
  if (typeof raw === 'string') {
    const problem = cleanSingleLine(raw, maxSummaryChars, redactionBag);
    return problem ? { file: null, line: null, problem, requiredChange: null } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const file = raw.file ? cleanSingleLine(raw.file, 200, redactionBag) : null;
  const line =
    raw.line != null && raw.line !== ''
      ? cleanSingleLine(String(raw.line), 32, redactionBag)
      : null;
  const problem = cleanSingleLine(
    raw.problem || raw.message || raw.summary || '',
    maxSummaryChars,
    redactionBag,
  );
  const requiredChange =
    (raw.requiredChange ?? raw.required_change)
      ? cleanSingleLine(raw.requiredChange ?? raw.required_change, maxSummaryChars, redactionBag)
      : null;
  if (!problem && !requiredChange) return null;
  return { file, line, problem: problem || '(finding)', requiredChange };
}

/**
 * Work-Topology Unit 5 (WT F14, F18): assemble a bounded, secret-redacted correction context
 * for generation N+1 from the previous run report, structured reviewer findings, and structured
 * failing check results (L207 / `commitChecks`). Explicitly drops full chat transcripts and
 * full card history so prompt size stays bounded across generations.
 */
export function buildCorrectionContext(input = {}, limits = {}) {
  const cfg = { ...CORRECTION_CONTEXT_DEFAULTS, ...limits };
  const maxChars = Math.max(400, Number(cfg.maxChars) || CORRECTION_CONTEXT_DEFAULTS.maxChars);
  const maxLines = Math.max(10, Number(cfg.maxLines) || CORRECTION_CONTEXT_DEFAULTS.maxLines);
  const maxChecks = Math.max(1, Number(cfg.maxChecks) || CORRECTION_CONTEXT_DEFAULTS.maxChecks);
  const maxFindings = Math.max(
    1,
    Number(cfg.maxFindings) || CORRECTION_CONTEXT_DEFAULTS.maxFindings,
  );
  const maxSummaryChars = Math.max(
    40,
    Number(cfg.maxSummaryChars) || CORRECTION_CONTEXT_DEFAULTS.maxSummaryChars,
  );
  const maxReportChars = Math.max(
    120,
    Number(cfg.maxReportChars) || CORRECTION_CONTEXT_DEFAULTS.maxReportChars,
  );
  const maxBriefChars = Math.max(
    120,
    Number(cfg.maxBriefChars) || CORRECTION_CONTEXT_DEFAULTS.maxBriefChars,
  );

  // Explicit allowlist only: chat transcripts, full card history, and raw comment feeds are NEVER read.
  const redactionBag = { total: 0, rules: {} };
  const runner = input.previousRun || input.runner || null;
  const pr = input.pr || runner?.pr || null;
  const cardId = input.cardId ?? input.card?.id ?? runner?.cardId ?? null;
  const cardUrl = sanitizeUrl(input.cardUrl ?? input.card?.url ?? runner?.card);
  const branch = resolveCheckFixBranch({ pr, runner, cardId, branch: input.branch });
  const headSha =
    cleanSingleLine(input.headSha || pr?.headSha || pr?.sha || '', 64, redactionBag) || null;
  const prNumber = Number.isInteger(Number(input.prNumber ?? pr?.number))
    ? Number(input.prNumber ?? pr?.number)
    : null;
  const prUrl = sanitizeUrl(input.prUrl ?? pr?.url);
  const checkFixRound = Math.max(1, Number(input.checkFixRound) || 1);
  const generation = Math.max(
    2,
    Number(input.generation) || (Number(runner?.dispatchGeneration) || 1) + 1,
  );

  const rawFailedChecks = Array.isArray(input.failedChecks)
    ? input.failedChecks
    : Array.isArray(input.checks?.failedChecks)
      ? input.checks.failedChecks
      : Array.isArray(input.checks?.outcomes)
        ? input.checks.outcomes.filter(
            (o) =>
              o &&
              o.state !== 'pending' &&
              !PASSING_CHECK_STATES.has(String(o.state).toLowerCase()),
          )
        : [];

  let truncated = false;
  if (rawFailedChecks.length > maxChecks) truncated = true;
  const failedChecks = rawFailedChecks
    .slice(0, maxChecks)
    .map((c) => normalizeFailedCheck(c, maxSummaryChars, redactionBag))
    .filter(Boolean);

  const rawFindings = Array.isArray(input.findings) ? input.findings : [];
  if (rawFindings.length > maxFindings) truncated = true;
  const findings = rawFindings
    .slice(0, maxFindings)
    .map((f) => normalizeFinding(f, maxSummaryChars, redactionBag))
    .filter(Boolean);

  const runnerResult = parseJsonColumn(runner?.result);
  const prevReportRaw =
    input.previousReport ?? runnerResult?.report ?? runnerResult?.error ?? runner?.error ?? '';
  const prevReport = prevReportRaw
    ? cleanMultiLine(prevReportRaw, maxReportChars, redactionBag)
    : null;
  const prevSpendUsd = normalizeRunSpendUsd(runner);
  const previousRun = runner
    ? {
        id: cleanSingleLine(runner.id || '', 64, redactionBag) || null,
        status: cleanSingleLine(runner.status || '', 32, redactionBag) || null,
        generation: Number(runner.dispatchGeneration ?? runner.dispatch_generation) || 1,
        spendUsd: prevSpendUsd,
        error: runnerResult?.error
          ? cleanSingleLine(runnerResult.error, maxSummaryChars, redactionBag)
          : null,
        report: prevReport,
      }
    : null;

  const cardBriefRaw = input.cardBrief ?? input.card?.brief ?? '';
  const cardBrief = cardBriefRaw ? cleanMultiLine(cardBriefRaw, maxBriefChars, redactionBag) : null;
  const scoutPlanRaw = input.scoutPlan ?? '';
  const scoutPlan = scoutPlanRaw ? cleanMultiLine(scoutPlanRaw, maxBriefChars, redactionBag) : null;
  const questionAnswerRaw = input.questionAnswer ?? '';
  const questionAnswer = questionAnswerRaw
    ? cleanMultiLine(questionAnswerRaw, maxBriefChars, redactionBag)
    : null;

  const headerLines = [
    `## Correction context (check-fix round ${checkFixRound}, generation ${generation})`,
    '',
    `Branch: ${branch || '(unresolved)'}${prNumber ? ` · PR #${prNumber}` : ''}${prUrl ? ` (${prUrl})` : ''}${headSha ? ` · Head: ${headSha}` : ''}`,
    ...(cardUrl
      ? [`Card: ${cardUrl}`]
      : cardId
        ? [`Card ID: ${cleanSingleLine(cardId, 64, redactionBag)}`]
        : []),
    '',
    branch
      ? `Check out existing branch \`${branch}\`, fix the failing checks and findings below, and push to \`${branch}\` without opening a second pull request.`
      : 'Check out the existing pull request branch, fix the failing checks and findings below, and push to the same branch without opening a second pull request.',
  ];

  const sections = [];
  if (failedChecks.length) {
    const sLines = ['### Failing checks'];
    for (const c of failedChecks) {
      const parts = [`- **${c.name}** (${c.kind}, ${c.conclusion})`];
      if (c.title) parts.push(`— ${c.title}`);
      if (c.summary) parts.push(`: ${c.summary}`);
      if (c.url) parts.push(`(${c.url})`);
      sLines.push(parts.join(' '));
    }
    sections.push({ weight: 3, lines: sLines });
  }

  if (findings.length) {
    const sLines = ['### Reviewer findings'];
    for (const f of findings) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : '';
      const req = f.requiredChange ? ` Required: ${f.requiredChange}` : '';
      sLines.push(`- ${loc}${f.problem}${req}`);
    }
    sections.push({ weight: 3, lines: sLines });
  }

  if (previousRun) {
    const sLines = ['### Previous run'];
    const meta = [
      previousRun.id ? `runner \`${previousRun.id}\`` : null,
      previousRun.status ? `status \`${previousRun.status}\`` : null,
      `generation ${previousRun.generation}`,
      previousRun.spendUsd != null
        ? `spend USD ${previousRun.spendUsd.toFixed(2)}`
        : 'spend unknown',
    ].filter(Boolean);
    sLines.push(`- ${meta.join(' · ')}`);
    if (previousRun.error) sLines.push(`- Error: ${previousRun.error}`);
    if (previousRun.report && previousRun.report !== previousRun.error) {
      for (const rLine of previousRun.report.split('\n')) {
        sLines.push(`  ${rLine}`);
      }
    }
    sections.push({ weight: 2, lines: sLines });
  }

  if (cardBrief) {
    sections.push({ weight: 1, lines: ['### Card brief', ...cardBrief.split('\n')] });
  }
  if (scoutPlan) {
    sections.push({ weight: 1, lines: ['### Accepted scout plan', ...scoutPlan.split('\n')] });
  }
  if (questionAnswer) {
    sections.push({ weight: 1, lines: ['### Owner answer', ...questionAnswer.split('\n')] });
  }

  // Allocate fair per-section budgets when total exceeds maxChars or maxLines so verbose failing
  // checks never starve reviewer findings or previous run metadata (WT F14).
  const headerText = headerLines.join('\n');
  const rawTotalChars =
    headerText.length + sections.reduce((acc, s) => acc + 2 + s.lines.join('\n').length, 0);
  const rawTotalLines =
    headerLines.length + sections.reduce((acc, s) => acc + 1 + s.lines.length, 0);

  const lines = [...headerLines];
  if (sections.length) {
    const needsBudgeting = rawTotalChars > maxChars || rawTotalLines > maxLines;
    const totalWeight = sections.reduce((acc, s) => acc + s.weight, 0);
    const remainingChars = Math.max(
      sections.length * 120,
      maxChars - headerText.length - sections.length * 4 - 48,
    );
    const remainingLines = Math.max(
      sections.length * 3,
      maxLines - headerLines.length - sections.length - 2,
    );

    for (const sec of sections) {
      let sLines = sec.lines;
      if (needsBudgeting) {
        const lineBudget = Math.max(3, Math.floor((remainingLines * sec.weight) / totalWeight));
        const charBudget = Math.max(140, Math.floor((remainingChars * sec.weight) / totalWeight));
        if (sLines.length > lineBudget) {
          truncated = true;
          sLines = [...sLines.slice(0, lineBudget - 1), '  … (section truncated)'];
        }
        let joined = sLines.join('\n');
        if (joined.length > charBudget) {
          truncated = true;
          const suffix = '\n  … (section truncated)';
          const cutBudget = Math.max(40, charBudget - suffix.length);
          let cut = joined.slice(0, cutBudget);
          const nl = cut.lastIndexOf('\n');
          if (nl > cutBudget / 3) cut = cut.slice(0, nl);
          joined = `${cut.trimEnd()}${suffix}`;
          sLines = joined.split('\n');
        }
      }
      lines.push('', ...sLines);
    }
  }

  // Final hard-cap enforcement on both lines and chars.
  let boundedLines = lines;
  if (boundedLines.length > maxLines) {
    truncated = true;
    boundedLines = [
      ...boundedLines.slice(0, maxLines - 1),
      `… (context truncated at ${maxLines} lines)`,
    ];
  }
  let text = boundedLines.join('\n');
  if (text.length > maxChars) {
    truncated = true;
    const suffix = `\n… (context truncated at ${maxChars} chars)`;
    const budget = Math.max(0, maxChars - suffix.length);
    let cut = text.slice(0, budget);
    const nl = cut.lastIndexOf('\n');
    if (nl > budget / 2) cut = cut.slice(0, nl);
    text = `${cut.trimEnd()}${suffix}`;
  }

  const finalLines = text.split('\n').length;
  return {
    branch,
    headSha,
    prNumber,
    prUrl,
    cardId: cardId ? String(cardId) : null,
    generation,
    checkFixRound,
    previousRun,
    failedChecks,
    findings,
    text,
    truncated,
    redactions: { total: redactionBag.total, rules: redactionBag.rules },
    stats: {
      chars: text.length,
      lines: finalLines,
      failedChecks: failedChecks.length,
      findings: findings.length,
    },
  };
}

/**
 * PL F11 spend warning evaluator: emits warnings when cumulative metered spend meets or exceeds
 * the track threshold ($5 Quick / $15 Full by default) and NEVER halts the check-fix loop.
 * Unknown/null spend never triggers a warning.
 */
export function evaluateSpendWarnings({ spendUsd = null, track = null, thresholds = null } = {}) {
  if (spendUsd === null || spendUsd === undefined || spendUsd === 'unknown') return [];
  const amount = Number(spendUsd);
  if (!Number.isFinite(amount) || amount <= 0) return [];
  const effectiveTrack = track === 'full' ? 'full' : track === 'quick' ? 'quick' : 'default';
  let thresholdUsd;
  if (typeof thresholds === 'number' && Number.isFinite(thresholds)) {
    thresholdUsd = thresholds;
  } else if (thresholds && typeof thresholds === 'object') {
    thresholdUsd = Number(
      thresholds[effectiveTrack] ?? thresholds.default ?? DEFAULT_SPEND_WARN_USD[effectiveTrack],
    );
  } else {
    thresholdUsd = DEFAULT_SPEND_WARN_USD[effectiveTrack];
  }
  if (!Number.isFinite(thresholdUsd) || thresholdUsd <= 0) return [];
  if (amount < thresholdUsd) return [];
  const rounded = roundUsd4(amount);
  const trackLabel = effectiveTrack === 'default' ? 'quick' : effectiveTrack;
  return [
    {
      code: 'spend_threshold_exceeded',
      track: trackLabel,
      spendUsd: rounded,
      thresholdUsd,
      halted: false,
      message: `Build runner spend (USD ${rounded.toFixed(2)}) reached warning threshold (USD ${thresholdUsd.toFixed(2)} for ${trackLabel} track); continuing — dollar figures warn and never halt (PL F11).`,
    },
  ];
}

/**
 * Build a clear, secret-free failure report naming the exact failing checks, summaries, and URLs,
 * and stating that a person is required to resume.
 */
export function buildFailureReport({
  reason,
  failedChecks = [],
  repeatedChecks = [],
  rerunsUsed = 0,
  fixRoundsUsed = 0,
  maxFixRounds = DEFAULT_MAX_FIX_ROUNDS,
  headSha = null,
  prUrl = null,
  prNumber = null,
  branch = null,
} = {}) {
  const redactionBag = { total: 0, rules: {} };
  const cleanedChecks = (Array.isArray(failedChecks) ? failedChecks : [])
    .slice(0, 20)
    .map((c) => normalizeFailedCheck(c, 300, redactionBag))
    .filter(Boolean);
  const cleanedRepeated = [
    ...new Set(
      (Array.isArray(repeatedChecks) ? repeatedChecks : [])
        .map((n) => cleanSingleLine(n, 160, redactionBag))
        .filter(Boolean),
    ),
  ];
  const checkNames = cleanedChecks.map((c) => c.name);
  const headline =
    reason === STOP_REASONS.SAME_CHECK_FAILED_TWICE
      ? `Check-fix loop stopped: check${cleanedRepeated.length > 1 ? 's' : ''} ${cleanedRepeated.map((n) => `"${n}"`).join(', ')} failed twice across fix attempts (PL F11). A person must inspect and resume.`
      : `Check-fix loop stopped after ${fixRoundsUsed}/${maxFixRounds} fix rounds with failing check${checkNames.length !== 1 ? 's' : ''}: ${checkNames.length ? checkNames.map((n) => `"${n}"`).join(', ') : '(unknown)'} (WT F19 / PL F11). A person must inspect and resume.`;

  const mdLines = [
    '## Check-fix loop stopped (needs human)',
    '',
    headline,
    '',
    `- Reason: \`${reason}\``,
    `- Auto-reruns used: ${rerunsUsed}`,
    `- Fix rounds used: ${fixRoundsUsed} / ${maxFixRounds}`,
    ...(branch ? [`- Branch: \`${branch}\``] : []),
    ...(prNumber ? [`- PR: #${prNumber}${prUrl ? ` (${prUrl})` : ''}`] : []),
    ...(headSha ? [`- Head SHA: \`${headSha}\``] : []),
  ];
  if (cleanedChecks.length) {
    mdLines.push('', '### Failing checks');
    for (const c of cleanedChecks) {
      const parts = [`- **${c.name}** (${c.kind}, ${c.conclusion})`];
      if (c.title) parts.push(`— ${c.title}`);
      if (c.summary) parts.push(`: ${c.summary}`);
      if (c.url) parts.push(`(${c.url})`);
      mdLines.push(parts.join(' '));
    }
  }
  return {
    reason,
    needsHuman: true,
    repeatedChecks: cleanedRepeated,
    failedChecks: cleanedChecks,
    rerunsUsed,
    fixRoundsUsed,
    maxFixRounds,
    headSha: headSha || null,
    summary: headline,
    markdown: mdLines.join('\n'),
  };
}

function normalizeChecksInput(checks) {
  if (!checks || typeof checks !== 'object') {
    return {
      state: 'none',
      failedChecks: [],
      summary: { total: 0, passed: 0, failed: 0, pending: 0 },
      headSha: null,
    };
  }
  if (typeof checks.state === 'string' && Array.isArray(checks.failedChecks)) {
    return checks;
  }
  // Support raw `commitChecks` shape directly in unit tests / callers.
  return formatPullCheckResults({
    review: { id: '', slug: '', repo: '', prNumber: 0, prUrl: '' },
    pr: null,
    headSha: checks.headSha || null,
    rawChecks: checks,
  });
}

export function emptyCheckFixState(limits = {}) {
  const maxAutoReruns = Number.isInteger(limits.maxAutoReruns)
    ? Math.max(0, limits.maxAutoReruns)
    : DEFAULT_MAX_AUTO_RERUNS;
  const maxFixRounds = Number.isInteger(limits.maxFixRounds)
    ? Math.max(1, limits.maxFixRounds)
    : DEFAULT_MAX_FIX_ROUNDS;
  return {
    rerunsUsed: 0,
    rerunHeads: [],
    fixRoundsUsed: 0,
    fixHistory: [],
    failingCheckHistory: [],
    stopped: false,
    stopReason: null,
    repeatedChecks: [],
    failureReport: null,
    spendWarnings: [],
    greenHeadSha: null,
    lastHeadSha: null,
    lastAction: null,
    lastRunnerId: null,
    limits: {
      maxAutoReruns,
      maxFixRounds,
      spendWarnUsd: {
        quick:
          Number(limits.spendWarnUsd?.quick ?? limits.spendWarnQuickUsd) ||
          DEFAULT_SPEND_WARN_USD.quick,
        full:
          Number(limits.spendWarnUsd?.full ?? limits.spendWarnFullUsd) ||
          DEFAULT_SPEND_WARN_USD.full,
      },
    },
  };
}

/**
 * Pure deterministic decision engine for the check-fix loop (WT F19 + PL F11).
 * Calls no model, performs no I/O, and returns the exact next action and updated state.
 */
export function decideCheckFixAction({
  checks: rawChecks,
  state: rawState = null,
  limits = {},
  spend = null,
  rerunAvailable = true,
  activeFixRunner = null,
  headSha: explicitHeadSha = null,
  prUrl = null,
  prNumber = null,
  branch = null,
} = {}) {
  const maxAutoReruns = Number.isInteger(limits.maxAutoReruns)
    ? Math.max(0, limits.maxAutoReruns)
    : DEFAULT_MAX_AUTO_RERUNS;
  const maxFixRounds = Number.isInteger(limits.maxFixRounds)
    ? Math.max(1, limits.maxFixRounds)
    : DEFAULT_MAX_FIX_ROUNDS;
  const spendWarnUsd = limits.spendWarnUsd ?? {
    quick: Number(limits.spendWarnQuickUsd) || DEFAULT_SPEND_WARN_USD.quick,
    full: Number(limits.spendWarnFullUsd) || DEFAULT_SPEND_WARN_USD.full,
  };

  const base = {
    ...emptyCheckFixState({ maxAutoReruns, maxFixRounds, spendWarnUsd }),
    ...(rawState || {}),
  };
  const state = {
    ...base,
    rerunHeads: Array.isArray(base.rerunHeads) ? [...base.rerunHeads] : [],
    fixHistory: Array.isArray(base.fixHistory) ? [...base.fixHistory] : [],
    failingCheckHistory: Array.isArray(base.failingCheckHistory)
      ? [...base.failingCheckHistory]
      : [],
    spendWarnings: Array.isArray(base.spendWarnings) ? [...base.spendWarnings] : [],
  };

  const checks = normalizeChecksInput(rawChecks);
  const headSha = explicitHeadSha || checks.headSha || null;

  // PL F11: dollar figures warn and NEVER halt.
  const spendWarnings = evaluateSpendWarnings({
    spendUsd: spend?.spendUsd ?? null,
    track: spend?.track ?? null,
    thresholds: spendWarnUsd,
  });

  // Already stopped -> stay stopped until a person intervenes.
  if (state.stopped) {
    return {
      action: 'stop',
      status: 'stopped',
      reason: state.stopReason || STOP_REASONS.MAX_FIX_ROUNDS_REACHED,
      alreadyStopped: true,
      needsHuman: true,
      readyForReviewer: false,
      repeatedChecks: state.repeatedChecks || [],
      failedChecks: checks.failedChecks || [],
      failureReport: state.failureReport || null,
      spendWarnings,
      nextState: state,
    };
  }

  if (checks.state === 'unavailable') {
    return {
      action: 'unavailable',
      status: 'unavailable',
      reason: checks.unavailable || 'unavailable',
      needsHuman: false,
      readyForReviewer: false,
      failedChecks: [],
      spendWarnings,
      nextState: { ...state, lastHeadSha: headSha, lastAction: 'unavailable' },
    };
  }

  if (activeFixRunner && ACTIVE_RUNNER_STATES.has(String(activeFixRunner.status || ''))) {
    return {
      action: 'wait',
      status: 'fix_in_progress',
      reason: 'fix_runner_active',
      activeRunnerId: activeFixRunner.id || null,
      needsHuman: false,
      readyForReviewer: false,
      failedChecks: checks.failedChecks || [],
      spendWarnings,
      nextState: { ...state, lastHeadSha: headSha, lastAction: 'wait' },
    };
  }

  if (checks.state === 'passing') {
    return {
      action: 'green',
      status: 'green',
      reason: 'all_checks_passed',
      needsHuman: false,
      readyForReviewer: true,
      failedChecks: [],
      spendWarnings,
      nextState: {
        ...state,
        greenHeadSha: headSha,
        lastHeadSha: headSha,
        lastAction: 'green',
      },
    };
  }

  if (checks.state === 'pending') {
    return {
      action: 'wait',
      status: 'pending',
      reason: 'checks_pending',
      needsHuman: false,
      readyForReviewer: false,
      failedChecks: [],
      spendWarnings,
      nextState: { ...state, lastHeadSha: headSha, lastAction: 'wait' },
    };
  }

  if (checks.state === 'none' || !checks.failedChecks?.length) {
    return {
      action: 'noop',
      status: 'no_checks',
      reason: 'no_checks_reported',
      needsHuman: false,
      readyForReviewer: false,
      failedChecks: [],
      spendWarnings,
      nextState: { ...state, lastHeadSha: headSha, lastAction: 'noop' },
    };
  }

  // Failing checks present.
  const failedChecks = checks.failedChecks;
  const currentFailedNames = [];
  const seenCurrent = new Set();
  for (const c of failedChecks) {
    const name = String(c?.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenCurrent.has(key)) continue;
    seenCurrent.add(key);
    currentFailedNames.push(name);
  }

  // Rule (c): Same check failing twice across fix attempts -> STOP immediately!
  const priorFixFailed = new Set();
  for (const entry of state.fixHistory) {
    const names = Array.isArray(entry?.failedChecks) ? entry.failedChecks : [];
    for (const n of names) {
      const k = String(n || '')
        .trim()
        .toLowerCase();
      if (k) priorFixFailed.add(k);
    }
  }
  const repeatedChecks = currentFailedNames.filter((name) =>
    priorFixFailed.has(name.toLowerCase()),
  );
  if (repeatedChecks.length > 0) {
    const failureReport = buildFailureReport({
      reason: STOP_REASONS.SAME_CHECK_FAILED_TWICE,
      failedChecks,
      repeatedChecks,
      rerunsUsed: state.rerunsUsed,
      fixRoundsUsed: state.fixRoundsUsed,
      maxFixRounds,
      headSha,
      prUrl,
      prNumber,
      branch,
    });
    return {
      action: 'stop',
      status: 'stopped',
      reason: STOP_REASONS.SAME_CHECK_FAILED_TWICE,
      alreadyStopped: false,
      needsHuman: true,
      readyForReviewer: false,
      repeatedChecks,
      failedChecks,
      failureReport,
      spendWarnings,
      nextState: {
        ...state,
        stopped: true,
        stopReason: STOP_REASONS.SAME_CHECK_FAILED_TWICE,
        repeatedChecks,
        failureReport,
        failingCheckHistory: [
          ...state.failingCheckHistory,
          { headSha, phase: 'stopped', failedChecks: currentFailedNames },
        ],
        lastHeadSha: headSha,
        lastAction: 'stop',
      },
    };
  }

  // Rule (d): Hard cap after maxFixRounds (default 2) -> 3rd red round stops and reports.
  if (state.fixRoundsUsed >= maxFixRounds) {
    const failureReport = buildFailureReport({
      reason: STOP_REASONS.MAX_FIX_ROUNDS_REACHED,
      failedChecks,
      repeatedChecks: [],
      rerunsUsed: state.rerunsUsed,
      fixRoundsUsed: state.fixRoundsUsed,
      maxFixRounds,
      headSha,
      prUrl,
      prNumber,
      branch,
    });
    return {
      action: 'stop',
      status: 'stopped',
      reason: STOP_REASONS.MAX_FIX_ROUNDS_REACHED,
      alreadyStopped: false,
      needsHuman: true,
      readyForReviewer: false,
      repeatedChecks: [],
      failedChecks,
      failureReport,
      spendWarnings,
      nextState: {
        ...state,
        stopped: true,
        stopReason: STOP_REASONS.MAX_FIX_ROUNDS_REACHED,
        repeatedChecks: [],
        failureReport,
        failingCheckHistory: [
          ...state.failingCheckHistory,
          { headSha, phase: 'stopped', failedChecks: currentFailedNames },
        ],
        lastHeadSha: headSha,
        lastAction: 'stop',
      },
    };
  }

  // Rule (a): First red check triggers at most 1 automatic rerun without spending coder tokens.
  const alreadyReranHead = Boolean(headSha && state.rerunHeads.includes(headSha));
  if (rerunAvailable && state.rerunsUsed < maxAutoReruns && !alreadyReranHead) {
    const nextRerunsUsed = state.rerunsUsed + 1;
    const nextRerunHeads = headSha ? [...state.rerunHeads, headSha] : [...state.rerunHeads];
    return {
      action: 'rerun',
      status: 'rerunning',
      reason: 'first_red_auto_rerun',
      rerunAttempt: nextRerunsUsed,
      failedChecks,
      needsHuman: false,
      readyForReviewer: false,
      spendWarnings,
      nextState: {
        ...state,
        rerunsUsed: nextRerunsUsed,
        rerunHeads: nextRerunHeads,
        failingCheckHistory: [
          ...state.failingCheckHistory,
          { headSha, phase: 'rerun', failedChecks: currentFailedNames },
        ],
        lastHeadSha: headSha,
        lastAction: 'rerun',
      },
    };
  }

  // Rule (b): Dispatch correction runner generation (fix round 1..maxFixRounds).
  const fixRound = state.fixRoundsUsed + 1;
  const historyEntry = { round: fixRound, headSha, failedChecks: currentFailedNames };
  return {
    action: 'dispatch_fix',
    status: 'fix_dispatched',
    reason: 'checks_failed_fix_round',
    fixRound,
    failedChecks,
    needsHuman: false,
    readyForReviewer: false,
    spendWarnings,
    nextState: {
      ...state,
      fixRoundsUsed: fixRound,
      fixHistory: [...state.fixHistory, historyEntry],
      failingCheckHistory: [
        ...state.failingCheckHistory,
        { headSha, phase: `fix-${fixRound}`, failedChecks: currentFailedNames },
      ],
      lastHeadSha: headSha,
      lastAction: 'dispatch_fix',
    },
  };
}

/**
 * Reconstruct durable check-fix loop state from append-only `checkfix.*` audit events for one
 * `(slug, reviewId)`. Uses existing Control API audit storage (PL N4: no new DB/table/volume).
 */
export function foldCheckFixEvents(events, { slug, reviewId, limits = {} } = {}) {
  const state = emptyCheckFixState(limits);
  const matching = (Array.isArray(events) ? events : [])
    .filter((ev) => ev && ev.slug === slug && ev.subject === reviewId)
    .sort((a, b) => Date.parse(a.ts || 0) - Date.parse(b.ts || 0));

  for (const ev of matching) {
    const d = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const headSha = typeof d.headSha === 'string' && d.headSha ? d.headSha : null;
    if (ev.event === CHECKFIX_EVENTS.RERUN) {
      state.rerunsUsed += 1;
      if (headSha && !state.rerunHeads.includes(headSha)) state.rerunHeads.push(headSha);
      const failedNames = Array.isArray(d.failedChecks) ? d.failedChecks.map(String) : [];
      state.failingCheckHistory.push({
        headSha,
        phase: 'rerun',
        failedChecks: failedNames,
        ts: ev.ts || null,
      });
      state.lastHeadSha = headSha || state.lastHeadSha;
      state.lastAction = 'rerun';
    } else if (ev.event === CHECKFIX_EVENTS.FIX_DISPATCHED) {
      const round = Number(d.fixRound) || state.fixRoundsUsed + 1;
      state.fixRoundsUsed = Math.max(state.fixRoundsUsed, round);
      const failedNames = Array.isArray(d.failedChecks) ? d.failedChecks.map(String) : [];
      state.fixHistory.push({
        round,
        headSha,
        failedChecks: failedNames,
        runnerId: d.runnerId || null,
        parentRunId: d.parentRunId || null,
        buildId: d.buildId || null,
        branch: d.branch || null,
        ts: ev.ts || null,
      });
      state.failingCheckHistory.push({
        headSha,
        phase: `fix-${round}`,
        failedChecks: failedNames,
        ts: ev.ts || null,
      });
      if (d.runnerId) state.lastRunnerId = d.runnerId;
      state.lastHeadSha = headSha || state.lastHeadSha;
      state.lastAction = 'dispatch_fix';
    } else if (ev.event === CHECKFIX_EVENTS.STOPPED) {
      state.stopped = true;
      state.stopReason = d.reason || STOP_REASONS.MAX_FIX_ROUNDS_REACHED;
      state.repeatedChecks = Array.isArray(d.repeatedChecks) ? d.repeatedChecks.map(String) : [];
      const failedNames = Array.isArray(d.failedChecks)
        ? d.failedChecks.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean)
        : [];
      state.failingCheckHistory.push({
        headSha,
        phase: 'stopped',
        failedChecks: failedNames,
        ts: ev.ts || null,
      });
      state.failureReport = {
        reason: state.stopReason,
        needsHuman: true,
        repeatedChecks: state.repeatedChecks,
        failedChecks: Array.isArray(d.failedChecks) ? d.failedChecks : [],
        rerunsUsed: state.rerunsUsed,
        fixRoundsUsed: state.fixRoundsUsed,
        maxFixRounds: state.limits.maxFixRounds,
        headSha,
        summary: typeof d.summary === 'string' ? d.summary : '',
      };
      state.lastHeadSha = headSha || state.lastHeadSha;
      state.lastAction = 'stop';
    } else if (ev.event === CHECKFIX_EVENTS.GREEN) {
      state.greenHeadSha = headSha || state.greenHeadSha;
      state.lastHeadSha = headSha || state.lastHeadSha;
      state.lastAction = 'green';
    } else if (ev.event === CHECKFIX_EVENTS.SPEND_WARNING) {
      state.spendWarnings.push({
        code: d.code || 'spend_threshold_exceeded',
        track: d.track || 'quick',
        spendUsd: d.spendUsd ?? null,
        thresholdUsd: d.thresholdUsd ?? null,
        halted: false,
        ts: ev.ts || null,
      });
    }
  }
  return state;
}

function isRerunUnavailableError(err) {
  const status = Number(err?.status);
  return status === 403 || status === 404 || status === 422 || Boolean(err?.permission);
}

/**
 * Stateful check-fix loop service for both hub and tenant reviews (WT unit 7 + PL unit L219).
 * Persists loop transitions via append-only tenant-scoped `checkfix.*` audit events and updates
 * `runners.check_fix_rounds` on dispatched correction generations.
 */
export class CheckFixLoop {
  constructor({
    pool = null,
    audit,
    github = null,
    reviews = null,
    runners = null,
    dispatchFix = null,
    config = {},
    now = Date.now,
  }) {
    this.pool = pool;
    this.audit = audit;
    this.github = github;
    this.reviews = reviews;
    this.runners = runners;
    this.dispatchFix = dispatchFix;
    this.now = now;
    this.cfg = {
      enabled: false,
      maxAutoReruns: DEFAULT_MAX_AUTO_RERUNS,
      maxFixRounds: DEFAULT_MAX_FIX_ROUNDS,
      spendWarnQuickUsd: DEFAULT_SPEND_WARN_USD.quick,
      spendWarnFullUsd: DEFAULT_SPEND_WARN_USD.full,
      hubSlug: 'hub',
      ...config,
    };
    this.locks = new Map();
  }

  get enabled() {
    return this.cfg.enabled === true;
  }

  requireEnabled() {
    if (!this.enabled) {
      throw new HttpError(503, 'check-fix loop is disabled (RUNNER_CHECKFIX_ENABLED)');
    }
  }

  limits() {
    return {
      maxAutoReruns: this.cfg.maxAutoReruns,
      maxFixRounds: this.cfg.maxFixRounds,
      spendWarnUsd: {
        quick: this.cfg.spendWarnQuickUsd,
        full: this.cfg.spendWarnFullUsd,
      },
    };
  }

  async withLock(key, fn) {
    const prev = this.locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.locks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  async loadState(review) {
    let events = [];
    if (typeof this.audit?.list === 'function') {
      const listed = await this.audit.list(review.slug, {
        eventPrefix: 'checkfix.',
        q: review.id,
        limit: 200,
      });
      if (Array.isArray(listed)) events = listed;
    }
    const folded = foldCheckFixEvents(events, {
      slug: review.slug,
      reviewId: review.id,
      limits: this.limits(),
    });
    if (!folded.lastRunnerId && review.runnerId) folded.lastRunnerId = review.runnerId;
    return folded;
  }

  async loadRunnerLineage(review, state) {
    const runnerIds = new Set();
    if (review.runnerId) runnerIds.add(review.runnerId);
    for (const h of state.fixHistory || []) {
      if (h.runnerId) runnerIds.add(h.runnerId);
    }

    const byId = new Map();
    const loadOne = async (id) => {
      if (!id || byId.has(id)) return;
      let row = null;
      if (typeof this.runners?.get === 'function') {
        row = await this.runners.get(id);
      } else if (typeof this.pool?.query === 'function') {
        const { rows } = await this.pool.query(`SELECT * FROM runners WHERE id = $1`, [id]);
        row = rows[0] || null;
      }
      // Strict tenant isolation: never cross tenant slugs when resolving runner lineage.
      if (row && row.slug === review.slug) byId.set(row.id, row);
    };

    for (const id of runnerIds) await loadOne(id);

    const seed =
      (state.lastRunnerId && byId.get(state.lastRunnerId)) ||
      (review.runnerId && byId.get(review.runnerId)) ||
      [...byId.values()].at(-1) ||
      null;

    const buildId =
      seed?.buildId ??
      seed?.build_id ??
      resolveBuildId({
        cardId: seed?.cardId ?? seed?.card_id ?? null,
        target: seed?.target ?? null,
        runnerId: seed?.id ?? review.runnerId ?? null,
      });

    // Pull sibling runs in the same build (same slug only) for accurate cumulative spend.
    if (buildId && typeof this.pool?.query === 'function') {
      try {
        const { rows } = await this.pool.query(
          `SELECT id, slug, requester, status, branch, card, card_id AS "cardId",
                  canonical_issue AS "canonicalIssue", budget_usd AS "budgetUsd",
                  timeout_seconds AS "timeoutSeconds", tier, owns, task, result, pr,
                  dispatch_generation AS "dispatchGeneration", check_fix_rounds AS "checkFixRounds",
                  build_id AS "buildId", parent_run_id AS "parentRunId", target, track
           FROM runners WHERE slug = $1 AND build_id = $2`,
          [review.slug, buildId],
        );
        for (const r of rows) {
          if (r && r.slug === review.slug && !byId.has(r.id)) byId.set(r.id, r);
        }
      } catch {
        /* minimal pool without runners table */
      }
    }

    const allRuns = [...byId.values()];
    let spendSum = 0;
    let hasKnownSpend = false;
    for (const r of allRuns) {
      const s = normalizeRunSpendUsd(r);
      if (s != null) {
        hasKnownSpend = true;
        spendSum += s;
      }
    }

    let activeFixRunner = null;
    for (let i = (state.fixHistory || []).length - 1; i >= 0; i -= 1) {
      const rid = state.fixHistory[i]?.runnerId;
      if (!rid) continue;
      const r = byId.get(rid);
      if (r && ACTIVE_RUNNER_STATES.has(String(r.status || ''))) {
        activeFixRunner = { id: r.id, status: r.status };
        break;
      }
    }

    const latestFixId = [...(state.fixHistory || [])].reverse().find((h) => h.runnerId)?.runnerId;
    const latestRunner =
      (latestFixId && byId.get(latestFixId)) ||
      (review.runnerId && byId.get(review.runnerId)) ||
      seed;

    return {
      latestRunner,
      activeFixRunner,
      buildId,
      track: latestRunner?.track || seed?.track || 'quick',
      target: latestRunner?.target || seed?.target || null,
      cumulativeSpendUsd: hasKnownSpend ? roundUsd4(spendSum) : null,
      runs: allRuns,
    };
  }

  async loadReviewFindings(review, latestRunner, inputFindings = []) {
    const out = [];
    if (Array.isArray(inputFindings) && inputFindings.length) {
      out.push(...inputFindings);
    }
    if (typeof this.pool?.query === 'function') {
      try {
        const { rows } = await this.pool.query(
          `SELECT file, line, problem, required_change AS "requiredChange", head_sha AS "headSha"
           FROM review_findings WHERE slug = $1 AND review_id = $2 ORDER BY created_at DESC LIMIT 20`,
          [review.slug, review.id],
        );
        if (rows?.length) out.push(...rows);
      } catch {
        /* review_findings may not exist in lightweight test pools */
      }
      if (!out.length && latestRunner?.id) {
        try {
          const { rows } = await this.pool.query(
            `SELECT file, line, problem, required_change AS "requiredChange", head_sha AS "headSha"
             FROM review_findings WHERE slug = $1 AND runner_id = $2 ORDER BY created_at DESC LIMIT 20`,
            [review.slug, latestRunner.id],
          );
          if (rows?.length) out.push(...rows);
        } catch {
          /* ignore */
        }
      }
    }
    return out;
  }

  /** Inspect current check-fix loop state for a hub or tenant review (GET .../check-fix). */
  async state(review) {
    this.requireEnabled();
    const folded = await this.loadState(review);
    const lineage = await this.loadRunnerLineage(review, folded);
    return {
      reviewId: review.id,
      slug: review.slug,
      repo: review.repo,
      prNumber: review.prNumber,
      prUrl: review.prUrl,
      buildId: lineage.buildId,
      track: lineage.track,
      cumulativeSpendUsd: lineage.cumulativeSpendUsd,
      activeFixRunner: lineage.activeFixRunner,
      ...folded,
    };
  }

  /**
   * Evaluate live checks for `review` and advance the check-fix loop by one deterministic step
   * (POST .../check-fix). Serialized per `(slug, review.id)` so concurrent calls cannot double-rerun
   * or double-dispatch.
   */
  async step(review, { principal = null, input = {} } = {}) {
    this.requireEnabled();
    if (!this.reviews || typeof this.reviews.checks !== 'function') {
      throw new HttpError(503, 'reviews service is not configured for check-fix');
    }
    const lockKey = `${review.slug}:${review.id}`;
    return this.withLock(lockKey, async () => {
      const actor = principal ? actorOf(principal) : 'control-api';
      const state = await this.loadState(review);
      const lineage = await this.loadRunnerLineage(review, state);
      const track =
        input?.track === 'full' || input?.track === 'quick' ? input.track : lineage.track;
      const checks = await this.reviews.checks(review.id, { review });
      const headSha = checks.headSha || review.headSha || null;
      const pr =
        typeof this.github?.pullRequest === 'function'
          ? await this.github.pullRequest(review.repo, review.prNumber).catch(() => null)
          : null;
      const branch = resolveCheckFixBranch({
        pr,
        runner: lineage.latestRunner,
        cardId: lineage.latestRunner?.cardId ?? lineage.latestRunner?.card_id ?? null,
      });

      let rerunAvailable = typeof this.github?.rerunFailedJobs === 'function';
      let decision = decideCheckFixAction({
        checks,
        state,
        limits: this.limits(),
        spend: { spendUsd: lineage.cumulativeSpendUsd, track },
        rerunAvailable,
        activeFixRunner: lineage.activeFixRunner,
        headSha,
        prUrl: review.prUrl,
        prNumber: review.prNumber,
        branch,
      });

      // PL F11: always emit spend warnings on active steps, NEVER halt because of them.
      if (!decision.alreadyStopped) {
        for (const warning of decision.spendWarnings) {
          await this.audit.append({
            slug: review.slug,
            event: CHECKFIX_EVENTS.SPEND_WARNING,
            actor,
            subject: review.id,
            data: {
              reviewId: review.id,
              repo: review.repo,
              prNumber: review.prNumber,
              headSha,
              buildId: lineage.buildId,
              code: warning.code,
              track: warning.track,
              spendUsd: warning.spendUsd,
              thresholdUsd: warning.thresholdUsd,
              halted: false,
            },
          });
        }
      }

      // Action 1: automatic rerun (at most once).
      if (decision.action === 'rerun') {
        let rerunResult = null;
        try {
          rerunResult = await this.github.rerunFailedJobs(review.repo, { headSha });
        } catch (err) {
          if (!isRerunUnavailableError(err)) throw err;
          rerunResult = { rerun: false, runIds: [], count: 0 };
        }
        if (rerunResult?.rerun) {
          const failedNames = (decision.failedChecks || [])
            .map((c) => cleanSingleLine(c?.name || '', 160))
            .filter(Boolean);
          await this.audit.append({
            slug: review.slug,
            event: CHECKFIX_EVENTS.RERUN,
            actor,
            subject: review.id,
            data: {
              reviewId: review.id,
              repo: review.repo,
              prNumber: review.prNumber,
              headSha,
              buildId: lineage.buildId,
              rerunAttempt: decision.rerunAttempt,
              runIds: Array.isArray(rerunResult.runIds) ? rerunResult.runIds : [],
              failedChecks: failedNames,
            },
          });
          const updatedState = await this.loadState(review);
          return {
            action: 'rerun',
            status: 'rerunning',
            reason: decision.reason,
            reviewId: review.id,
            slug: review.slug,
            repo: review.repo,
            prNumber: review.prNumber,
            headSha,
            branch,
            buildId: lineage.buildId,
            needsHuman: false,
            readyForReviewer: false,
            rerun: {
              attempt: decision.rerunAttempt,
              runIds: rerunResult.runIds || [],
              count: rerunResult.count || 0,
            },
            spendWarnings: decision.spendWarnings,
            checks,
            state: updatedState,
          };
        }
        // Rerun unavailable/not applicable -> fall through immediately to fix round decision.
        rerunAvailable = false;
        decision = decideCheckFixAction({
          checks,
          state,
          limits: this.limits(),
          spend: { spendUsd: lineage.cumulativeSpendUsd, track },
          rerunAvailable,
          activeFixRunner: lineage.activeFixRunner,
          headSha,
          prUrl: review.prUrl,
          prNumber: review.prNumber,
          branch,
        });
      }

      // Action 2: dispatch correction runner generation on the SAME branch/PR.
      if (decision.action === 'dispatch_fix') {
        const findings = await this.loadReviewFindings(
          review,
          lineage.latestRunner,
          input?.findings,
        );
        const correctionContext = buildCorrectionContext({
          branch,
          headSha,
          pr,
          prNumber: review.prNumber,
          prUrl: review.prUrl,
          previousRun: lineage.latestRunner,
          findings,
          failedChecks: decision.failedChecks,
          checkFixRound: decision.fixRound,
          generation: (Number(lineage.latestRunner?.dispatchGeneration) || 1) + 1,
          cardBrief: input?.cardBrief,
          scoutPlan: input?.scoutPlan,
          questionAnswer: input?.questionAnswer,
        });
        const dispatched = await this.dispatchCorrectionRunner({
          review,
          lineage,
          branch: correctionContext.branch || branch,
          headSha,
          fixRound: decision.fixRound,
          correctionContext,
          principal,
          track,
        });
        const failedNames = (decision.failedChecks || [])
          .map((c) => cleanSingleLine(c?.name || '', 160))
          .filter(Boolean);
        await this.audit.append({
          slug: review.slug,
          event: CHECKFIX_EVENTS.FIX_DISPATCHED,
          actor,
          subject: review.id,
          data: {
            reviewId: review.id,
            repo: review.repo,
            prNumber: review.prNumber,
            headSha,
            branch: dispatched.branch,
            buildId: dispatched.buildId,
            parentRunId: dispatched.parentRunId,
            runnerId: dispatched.id,
            fixRound: decision.fixRound,
            dispatchGeneration: dispatched.dispatchGeneration,
            failedChecks: failedNames,
          },
        });
        const updatedState = await this.loadState(review);
        return {
          action: 'dispatch_fix',
          status: 'fix_dispatched',
          reason: decision.reason,
          reviewId: review.id,
          slug: review.slug,
          repo: review.repo,
          prNumber: review.prNumber,
          headSha,
          branch: dispatched.branch,
          buildId: dispatched.buildId,
          fixRound: decision.fixRound,
          needsHuman: false,
          readyForReviewer: false,
          runner: dispatched,
          correctionContext,
          spendWarnings: decision.spendWarnings,
          checks,
          state: updatedState,
        };
      }

      // Action 3: stop (same check failed twice or max fix rounds reached).
      if (decision.action === 'stop') {
        if (!decision.alreadyStopped) {
          const redactedReportChecks = (decision.failureReport?.failedChecks || []).map((c) => ({
            name: c.name,
            kind: c.kind,
            conclusion: c.conclusion,
            ...(c.url ? { url: c.url } : {}),
            ...(c.summary ? { summary: c.summary } : {}),
          }));
          await this.audit.append({
            slug: review.slug,
            event: CHECKFIX_EVENTS.STOPPED,
            actor,
            subject: review.id,
            data: {
              reviewId: review.id,
              repo: review.repo,
              prNumber: review.prNumber,
              headSha,
              branch,
              buildId: lineage.buildId,
              reason: decision.reason,
              needsHuman: true,
              repeatedChecks: decision.repeatedChecks || [],
              failedChecks: redactedReportChecks,
              rerunsUsed: state.rerunsUsed,
              fixRoundsUsed: state.fixRoundsUsed,
              summary: decision.failureReport?.summary || '',
            },
          });
        }
        const updatedState = await this.loadState(review);
        return {
          action: 'stop',
          status: 'stopped',
          reason: decision.reason,
          alreadyStopped: Boolean(decision.alreadyStopped),
          reviewId: review.id,
          slug: review.slug,
          repo: review.repo,
          prNumber: review.prNumber,
          headSha,
          branch,
          buildId: lineage.buildId,
          needsHuman: true,
          readyForReviewer: false,
          repeatedChecks: decision.repeatedChecks || [],
          failureReport: decision.failureReport,
          spendWarnings: decision.spendWarnings,
          checks,
          state: updatedState,
        };
      }

      // Action 4: green checks -> ready for reviewer, zero coder tokens spent.
      if (decision.action === 'green') {
        if (state.greenHeadSha !== headSha) {
          await this.audit.append({
            slug: review.slug,
            event: CHECKFIX_EVENTS.GREEN,
            actor,
            subject: review.id,
            data: {
              reviewId: review.id,
              repo: review.repo,
              prNumber: review.prNumber,
              headSha,
              branch,
              buildId: lineage.buildId,
              rerunsUsed: state.rerunsUsed,
              fixRoundsUsed: state.fixRoundsUsed,
              readyForReviewer: true,
            },
          });
        }
        const updatedState = await this.loadState(review);
        return {
          action: 'green',
          status: 'green',
          reason: decision.reason,
          reviewId: review.id,
          slug: review.slug,
          repo: review.repo,
          prNumber: review.prNumber,
          headSha,
          branch,
          buildId: lineage.buildId,
          needsHuman: false,
          readyForReviewer: true,
          spendWarnings: decision.spendWarnings,
          checks,
          state: updatedState,
        };
      }

      // Action 5: wait / unavailable / noop.
      return {
        action: decision.action,
        status: decision.status,
        reason: decision.reason,
        reviewId: review.id,
        slug: review.slug,
        repo: review.repo,
        prNumber: review.prNumber,
        headSha,
        branch,
        buildId: lineage.buildId,
        needsHuman: false,
        readyForReviewer: false,
        ...(decision.activeRunnerId ? { activeRunnerId: decision.activeRunnerId } : {}),
        spendWarnings: decision.spendWarnings,
        checks,
        state,
      };
    });
  }

  async dispatchCorrectionRunner({
    review,
    lineage,
    branch,
    headSha,
    fixRound,
    correctionContext,
    principal,
    track,
    submission = null,
    inventoryReader = null,
    extraInventoryRows = null,
  }) {
    const prev = lineage.latestRunner || null;
    const parentRunId = prev?.id || review.runnerId || null;
    const buildId =
      lineage.buildId ||
      resolveBuildId({
        cardId: prev?.cardId ?? prev?.card_id ?? null,
        target: lineage.target,
        runnerId: parentRunId,
      });
    const prevTask = parseJsonColumn(prev?.task) || {};
    const owns = Array.isArray(prev?.owns)
      ? prev.owns
      : Array.isArray(parseJsonColumn(prev?.owns))
        ? parseJsonColumn(prev?.owns)
        : [];
    const targetBranch =
      branch ||
      prev?.branch ||
      (prev?.cardId ? `card/${prev.cardId}` : `checkfix/pr-${review.prNumber}`);

    // Preserve policy paths without widening them.
    let paths = Array.isArray(prevTask.paths) ? [...prevTask.paths] : null;
    if (!paths && this.runners?.cfg) {
      if (review.slug !== this.cfg.hubSlug) {
        const tPol = this.runners.cfg.tenantPolicies?.[review.slug]?.[review.repo];
        if (Array.isArray(tPol?.paths)) paths = [...tPol.paths];
      } else {
        const rPol = this.runners.cfg.repoPolicies?.[review.repo];
        if (Array.isArray(rPol?.paths)) paths = [...rPol.paths];
      }
    }

    const task = {
      kind: 'llm',
      brief: correctionContext.text,
      verify: Array.isArray(prevTask.verify) ? [...prevTask.verify] : [],
      resume: true,
      existingHead: { branch: targetBranch, prNumber: review.prNumber, headSha },
      ...(prevTask.draft === true ? { draft: true } : {}),
      ...(prevTask.modelTier ? { modelTier: prevTask.modelTier } : {}),
      ...(paths ? { paths } : {}),
    };

    const rawTitle = prev?.title
      ? `${String(prev.title).slice(0, 95)} (check-fix #${fixRound})`
      : `PR #${review.prNumber} check-fix #${fixRound}`;
    const runnerInput = {
      repo: review.repo,
      base: prev?.base || 'main',
      branch: targetBranch,
      title: rawTitle.slice(0, 120),
      body: correctionContext.text.slice(0, 7500),
      task,
      reason: `check-fix round ${fixRound} for PR #${review.prNumber} (${headSha ? headSha.slice(0, 12) : 'head'})`,
      ticket: prev?.ticket || '',
      review: true,
      pullRequest: true,
      card: prev?.card || null,
      cardId: prev?.cardId ?? prev?.card_id ?? null,
      canonicalIssue: prev?.canonicalIssue ?? prev?.canonical_issue ?? null,
      cardHash: prev?.cardHash
        ? `${prev.cardHash}:checkfix:${fixRound}:${(headSha || '').slice(0, 12)}`
        : headSha
          ? `checkfix:${review.id}:${fixRound}:${headSha.slice(0, 12)}`
          : null,
      budgetUsd: prev?.budgetUsd ?? prev?.budget_usd ?? null,
      timeoutSeconds: prev?.timeoutSeconds ?? prev?.timeout_seconds ?? null,
      tier: prev?.tier || null,
      owns,
      buildId,
      parentRunId,
      reviewId: review.id,
      target: lineage.target || prev?.target || null,
      track: track || prev?.track || null,
    };

    let created;
    if (typeof this.dispatchFix === 'function') {
      created = await this.dispatchFix({
        review,
        runnerInput,
        correctionContext,
        fixRound,
        principal,
      });
    } else if (this.runners && typeof this.runners.create === 'function') {
      const dispatchPrincipal =
        principal ||
        (review.slug === this.cfg.hubSlug
          ? { kind: 'hub', slug: null }
          : { kind: 'tenant', slug: review.slug, persona: 'checkfix' });
      const isAutomatedCheckfix =
        !principal ||
        principal.kind === 'hub' ||
        (principal.kind === 'hub-agent' && principal.persona === 'control-api') ||
        (principal.kind === 'tenant' && principal.persona === 'checkfix');
      const isInternalOwner = (owner) =>
        !owner ||
        owner === 'hub' ||
        owner === 'hub-agent:control-api' ||
        owner.endsWith('/checkfix');
      let priorOwner = '';
      if (isAutomatedCheckfix) {
        const candidates = [prev, ...(Array.isArray(lineage?.runs) ? lineage.runs : [])];
        for (const run of candidates) {
          const derived = ownerFromRequester(run?.requester);
          if (!isInternalOwner(derived)) {
            priorOwner = derived;
            break;
          }
        }
      }
      const expectedOwner =
        priorOwner ||
        ownerIdentityForPrincipal(dispatchPrincipal) ||
        (review.slug === this.cfg.hubSlug ? 'hub' : `tenant:${review.slug}`);
      created = await this.runners.create(runnerInput, dispatchPrincipal, {
        slug: review.slug,
        expectedOwner,
        ...(submission ? { submission } : {}),
        ...(inventoryReader ? { inventoryReader } : {}),
        ...(extraInventoryRows ? { extraInventoryRows } : {}),
      });
    } else {
      throw new HttpError(503, 'runners service is not configured for check-fix dispatch');
    }

    if (created?.id && typeof this.pool?.query === 'function') {
      try {
        await this.pool.query(`UPDATE runners SET check_fix_rounds = $2 WHERE id = $1`, [
          created.id,
          fixRound,
        ]);
      } catch {
        /* best-effort ledger sync */
      }
    }

    return {
      id: created?.id || null,
      status: created?.status || 'queued',
      branch: created?.branch || targetBranch,
      buildId: created?.buildId || buildId,
      parentRunId: created?.parentRunId || parentRunId,
      reviewId: created?.reviewId || review.id,
      dispatchGeneration: Number(created?.dispatchGeneration) || correctionContext.generation,
      checkFixRounds: fixRound,
    };
  }
}
