// Software Factory Phase 1 (unit S107, plan 3.3 / F18).
// Report-only commit status `sf/evidence` posted on pull request heads when
// softwareFactory.enabled and softwareFactory.evidenceLog are both on.
//
// CRITICAL (F18): `sf/evidence` MUST ALWAYS post state `'success'` — NEVER
// `'failure'`, `'pending'`, or `'error'` — so a report-only status can never
// block governed merges.

import { log } from './log.js';
import { validateVerifyEvidence } from './run-evidence.js';

export const SF_EVIDENCE_STATUS_CONTEXT = 'sf/evidence';
export const MAX_STATUS_DESCRIPTION = 140;

/**
 * Format the report-only `sf/evidence` commit status payload.
 * Always returns `state: 'success'` and a description <= 140 chars.
 */
export function formatEvidenceStatus(verify) {
  const valid = validateVerifyEvidence(verify);
  let description;
  if (valid) {
    description =
      valid.failed > 0
        ? `evidence ${valid.passed} of ${valid.total} lines (${valid.failed} failed)`
        : `evidence ${valid.passed} of ${valid.total} lines`;
  } else {
    description = 'report-only: no evidence';
  }
  return {
    state: 'success',
    context: SF_EVIDENCE_STATUS_CONTEXT,
    description: description.slice(0, MAX_STATUS_DESCRIPTION),
  };
}

/**
 * Best-effort commit status post for `sf/evidence` using the reviewer GitHub
 * client (the same client that posts `axle/independent-review`).
 * Always posts `state: 'success'` and never throws.
 */
export async function postEvidenceStatus({ github, repo, sha, verify, hasVerifyLines } = {}) {
  if (!github || typeof github.createCommitStatus !== 'function') return null;
  if (typeof repo !== 'string' || !repo || typeof sha !== 'string' || !sha) return null;
  const status = formatEvidenceStatus(verify);
  try {
    return await github.createCommitStatus(repo, sha, status);
  } catch (err) {
    log.warn('sf evidence status failed', {
      repo,
      sha,
      hasVerifyLines: Boolean(hasVerifyLines),
      error: String(err?.message || err).slice(0, 200),
    });
    return null;
  }
}
