// Runner-side wiring for the coder outer loop. Decisions stay in coder-loop.mjs.
// This module is opt-in: coderLoopEnabled is true only for RUNNER_CODER_LOOP=true.
// Callers inject runPass / afterPass / runReview so tests do not spawn a coder.

import {
  decideNextPass,
  decideReviewRetry,
  freshPassContext,
  hasCompletionMarker,
  LOOP_DEFAULTS,
  parseTypedReview,
  reviewBlocksPullRequest,
} from './coder-loop.mjs';

const MIN_PASS_MS = 1_000;

/** True only when the opt-in flag is exactly `true` after trim. Anything else stays off. */
export function coderLoopEnabled(env = process.env) {
  return String(env?.RUNNER_CODER_LOOP ?? '').trim() === 'true';
}

/** Map a coder result onto decideNextPass's exit names. Ceiling and pace stops fail closed. */
export function coderExitKind(coder) {
  if (!coder || typeof coder !== 'object') return 'error';
  if (coder.ceilingStopped === true || coder.paceStopped === true) return 'error';
  if (coder.error && coder.timedOut !== true) return 'error';
  if (coder.timedOut === true) return 'timeout';
  return 'exited';
}

/** Milliseconds left before `deadlineMs`. Below MIN_PASS_MS the next pass does not start. */
export function remainingPassTimeoutMs(deadlineMs, nowMs, minMs = MIN_PASS_MS) {
  const deadline = Number(deadlineMs);
  const now = Number(nowMs);
  const floor = Number.isFinite(minMs) && minMs > 0 ? minMs : MIN_PASS_MS;
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) return 0;
  const left = deadline - now;
  return left >= floor ? left : 0;
}

/** Durable card fields a fresh pass may see. Prior transcripts are dropped. */
export function cardStateFromClaim(claim) {
  const task = claim?.task && typeof claim.task === 'object' ? claim.task : {};
  const paths = claim?.paths && typeof claim.paths === 'object' ? claim.paths : {};
  return {
    checklist: Array.isArray(task.checklist) ? task.checklist : [],
    brief: typeof task.brief === 'string' ? task.brief : '',
    verify: Array.isArray(task.verify) ? task.verify : [],
    owns: Array.isArray(paths.owns) ? paths.owns : [],
  };
}

function coderOutput(coder) {
  if (typeof coder?.stdout === 'string' && coder.stdout.length) return coder.stdout;
  if (typeof coder?.stdoutTail === 'string') return coder.stdoutTail;
  return '';
}

/**
 * Run bounded coder passes until the completion marker, a fail reason, or the pass cap.
 * `afterPass` keeps in-scope work. `runChecks`, when given, decides green after a complete loop.
 */
export async function runCoderLoop({
  maxPasses = LOOP_DEFAULTS.maxPasses,
  deadlineMs,
  now = Date.now,
  cardState,
  runPass,
  afterPass,
  runChecks = null,
} = {}) {
  if (typeof runPass !== 'function') {
    return { action: 'fail', reason: 'invalid-input', coder: null, keepCount: 0 };
  }
  let pass = 1;
  let markerSeenBefore = false;
  let lastCoder = null;
  let keepCount = 0;
  const started = typeof now === 'function' ? now() : Date.now();
  const deadline = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : started;

  while (pass >= 1 && pass <= maxPasses) {
    const clock = typeof now === 'function' ? now() : Date.now();
    const timeoutMs = remainingPassTimeoutMs(deadline, clock);
    if (timeoutMs <= 0) {
      return {
        action: 'fail',
        reason: 'timeout',
        coder: lastCoder,
        keepCount,
        pass,
      };
    }
    const context = freshPassContext({ pass, cardState }).state;
    const coder = await runPass({ pass, timeoutMs, context });
    lastCoder = coder;
    const output = coderOutput(coder);
    if (typeof afterPass === 'function') {
      const kept = await afterPass({ pass, coder, output });
      if (kept && Number.isFinite(Number(kept.keepCount))) keepCount = Number(kept.keepCount);
      else if (kept && kept.kept === true && keepCount === 0) keepCount = 1;
    }
    const exit = coderExitKind(coder);
    const decision = decideNextPass({
      pass,
      maxPasses,
      output,
      exit,
      markerSeenBefore,
    });
    if (hasCompletionMarker(output)) markerSeenBefore = true;
    if (decision.action === 'complete') {
      if (typeof runChecks === 'function') {
        const checks = await runChecks({ coder, pass });
        if (checks?.ok !== true) {
          return {
            action: 'fail',
            reason: 'checks-failed',
            coder,
            keepCount,
            pass,
            verifyFailed: true,
            checks,
          };
        }
      }
      return {
        action: 'complete',
        reason: decision.reason,
        coder,
        keepCount,
        pass,
        verifyFailed: false,
      };
    }
    if (decision.action !== 'continue') {
      return {
        action: 'fail',
        reason: decision.reason,
        coder,
        keepCount,
        pass,
      };
    }
    pass = decision.nextPass;
  }
  return { action: 'fail', reason: 'pass-cap', coder: lastCoder, keepCount, pass };
}

/** One typed review, with a single retry on a bad object. Findings stay on the result. */
export async function runTypedReviewLoop({ runReview } = {}) {
  if (typeof runReview !== 'function') {
    return { action: 'fail', reason: 'invalid-input', attempts: 0, review: null, blocking: true };
  }
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const text = await runReview({ attempt });
    const parsed = parseTypedReview(text);
    const decision = decideReviewRetry({ attempt, parsed });
    if (decision.action === 'accept') {
      return {
        action: 'accept',
        reason: 'accepted',
        attempts: attempt,
        review: parsed.review,
        blocking: decision.blocking === true,
      };
    }
    if (decision.action !== 'retry') {
      return {
        action: 'fail',
        reason: decision.reason,
        attempts: attempt,
        review: null,
        blocking: true,
        error: parsed.error || decision.reason,
      };
    }
  }
  return {
    action: 'fail',
    reason: 'review-schema',
    attempts: 2,
    review: null,
    blocking: true,
  };
}

/**
 * A failed loop still has to report a pushed checkpoint. When in-scope work or
 * a checkpoint remains, the finish is partial so main() uses the existing
 * partial-result path. A complete loop keeps the finish llmFinish already chose.
 */
export function finishAfterCoderLoop({
  loopResult,
  finish,
  keepCount = 0,
  checkpoint = false,
} = {}) {
  if (loopResult?.action !== 'fail') return finish;
  const kept = Number(keepCount) > 0 || Boolean(checkpoint);
  if (kept) return { action: 'partial', reason: loopResult.reason || 'loop' };
  return { action: 'fail', reason: loopResult.reason || 'loop' };
}

/** Compact review object for the runner result and the persisted report. */
export function reviewResultField(reviewOutcome) {
  const review = reviewOutcome?.review;
  if (!review || typeof review !== 'object') return null;
  return {
    summary: String(review.summary || ''),
    score: review.score,
    blockingFindings: Array.isArray(review.blockingFindings) ? [...review.blockingFindings] : [],
    blocking: reviewOutcome.blocking === true,
    attempts: reviewOutcome.attempts ?? null,
  };
}

/** Prompt for the single typed review pass. The reviewer returns JSON only. */
export function composeReviewBrief({ claim, keep = [] } = {}) {
  const brief = String(claim?.task?.brief || '')
    .trim()
    .split('\n')[0]
    .slice(0, 200);
  const files = Array.isArray(keep) ? keep.slice(0, 40) : [];
  return [
    '# Typed review (Axle runner)',
    '',
    'Review the checkout. Do not edit files. Do not run git commit, git push, or gh.',
    `Task: ${brief || '(none)'}`,
    `Files: ${files.length ? files.join(', ') : '(none)'}`,
    '',
    'Reply with one JSON object and no other text:',
    '{"summary":"<short summary>","score":0,"blockingFindings":[]}',
    'score is an integer from 0 to 10. blockingFindings is a list of strings.',
    'blockingFindings lists defects that must be fixed before the change is ready.',
  ].join('\n');
}

export { reviewBlocksPullRequest };
