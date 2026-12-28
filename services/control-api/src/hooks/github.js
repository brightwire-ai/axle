// Reconciled GitHub webhook receiver: `POST /api/hooks/github` and `POST /api/github/webhooks`.
//
// Strictly optional (503 unless GITHUB_WEBHOOK_SECRET is configured and mode !== 'off').
// Both paths mount the same verified raw-body HMAC-SHA256 handler so signature checking,
// delivery deduplication, metadata-only classification, and metrics behave identically:
//
//   - HMAC-SHA256 verification against exact raw wire bytes (`X-Hub-Signature-256: sha256=...`)
//     in constant time (supports `previousSecret` during rotation); missing or wrong signature -> 401.
//   - Delivery deduplication via `X-GitHub-Delivery` (fallback: SHA-256 of raw body) inside
//     the replay window; duplicates answer 202 `duplicate: true` and emit zero wakes.
//   - Metadata-only classification for `issues`, `issue_comment` (non-PR), and `pull_request`
//     (`opened`, `synchronize`, `reopened`, `closed`, `ready_for_review`, `converted_to_draft`,
//     `labeled`). Raw issue/PR title, body, and comment text are never logged or audited.

import { createHash, createHmac } from 'node:crypto';
import { safeEqual } from '../auth.js';
import { HttpError } from '../http.js';
import { log } from '../log.js';

const ISSUE_ACTIONS = new Set(['opened', 'reopened', 'closed', 'labeled', 'unlabeled']);
export const PULL_REQUEST_ACTIONS = Object.freeze([
  'opened',
  'synchronize',
  'reopened',
  'closed',
  'ready_for_review',
  'converted_to_draft',
  'labeled',
]);
export const PULL_REQUEST_REVIEW_ACTIONS = Object.freeze(['submitted', 'edited', 'dismissed']);
const PR_ACTION_SET = new Set(PULL_REQUEST_ACTIONS);
const PR_REVIEW_ACTION_SET = new Set(PULL_REQUEST_REVIEW_ACTIONS);
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SIG_RE = /^sha256=([0-9a-f]{64})$/i;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_SEEN_ENTRIES = 10_000;

/** Verify GitHub's `X-Hub-Signature-256` against exact raw request bytes in constant time. */
export function verifyGithubSignature(rawBody, signatureHeader, secret) {
  if (!secret || typeof secret !== 'string') return false;
  const sig = String(signatureHeader || '').trim();
  if (!SIG_RE.test(sig)) return false;
  const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
  return safeEqual(sig.toLowerCase(), expected.toLowerCase());
}

function verifyAnySignature(rawBody, signatureHeader, secrets) {
  const candidates = (secrets || []).filter((s) => typeof s === 'string' && s.length > 0);
  if (!candidates.length) return false;
  let matched = false;
  for (const s of candidates) {
    if (verifyGithubSignature(rawBody, signatureHeader, s)) matched = true;
  }
  return matched;
}

/**
 * Classify a GitHub webhook event for issue watch wakeups (issues and non-PR issue_comment).
 * Returns `{ kind: 'ping' }`, `{ kind: 'issue', event, action, repo, number }`, or `null`.
 */
export function parseGithubIssueWebhook(event, body) {
  const ev = String(event || '')
    .trim()
    .toLowerCase();
  if (ev === 'ping') return { kind: 'ping' };
  if (ev !== 'issues' && ev !== 'issue_comment') return null;

  const action = String(body?.action || '')
    .trim()
    .toLowerCase();
  if (ev === 'issue_comment' && action !== 'created') return null;
  if (ev === 'issues' && !ISSUE_ACTIONS.has(action)) return null;

  const issue = body?.issue;
  if (!issue || typeof issue !== 'object') return null;
  // GitHub sends `issue_comment` for both issues and pull requests; skip PRs.
  if (issue.pull_request) return null;

  const number = Number(issue.number);
  const repo = String(body?.repository?.full_name || '').trim();
  if (!Number.isInteger(number) || number <= 0 || !REPO_RE.test(repo)) return null;

  return { kind: 'issue', event: ev, action, repo, number };
}

/**
 * Classify a signed GitHub webhook event with metadata only (`ping`, `issues`, `issue_comment`,
 * `pull_request`, or `pull_request_review`). Never extracts raw issue/PR titles, bodies, or
 * review/comment text.
 */
export function parseGithubWebhook(event, body) {
  const issueParsed = parseGithubIssueWebhook(event, body);
  if (issueParsed) return issueParsed;

  const ev = String(event || '')
    .trim()
    .toLowerCase();
  if (ev === 'pull_request_review') {
    const action = String(body?.action || '')
      .trim()
      .toLowerCase();
    if (!PR_REVIEW_ACTION_SET.has(action)) return null;

    const pr = body?.pull_request;
    const review = body?.review;
    if (!pr || typeof pr !== 'object' || !review || typeof review !== 'object') return null;
    const number = Number(pr.number);
    const repo = String(body?.repository?.full_name || '').trim();
    if (!Number.isInteger(number) || number <= 0 || !REPO_RE.test(repo)) return null;

    const rawHeadSha = String(pr.head?.sha || '').trim();
    const headSha = HEX_SHA_RE.test(rawHeadSha) ? rawHeadSha.toLowerCase() : null;
    const rawCommitId = String(review.commit_id || '').trim();
    const reviewCommitId = HEX_SHA_RE.test(rawCommitId) ? rawCommitId.toLowerCase() : null;
    const reviewId = Number(review.id);
    const reviewState = String(review.state || '')
      .trim()
      .toUpperCase();
    const reviewer = String(review.user?.login || '')
      .trim()
      .slice(0, 100);

    return {
      kind: 'pull_request_review',
      event: 'pull_request_review',
      action,
      repo,
      number,
      state: pr.state === 'closed' ? 'closed' : 'open',
      draft: Boolean(pr.draft),
      merged: Boolean(pr.merged),
      headSha,
      reviewId: Number.isInteger(reviewId) && reviewId > 0 ? reviewId : null,
      reviewState,
      reviewCommitId,
      reviewer,
    };
  }

  if (ev !== 'pull_request') return null;

  const action = String(body?.action || '')
    .trim()
    .toLowerCase();
  if (!PR_ACTION_SET.has(action)) return null;

  const pr = body?.pull_request;
  if (!pr || typeof pr !== 'object') return null;
  const number = Number(pr.number);
  const repo = String(body?.repository?.full_name || '').trim();
  if (!Number.isInteger(number) || number <= 0 || !REPO_RE.test(repo)) return null;

  const rawSha = String(pr.head?.sha || '').trim();
  const headSha = HEX_SHA_RE.test(rawSha) ? rawSha.toLowerCase() : null;

  return {
    kind: 'pull_request',
    event: 'pull_request',
    action,
    repo,
    number,
    state: pr.state === 'closed' ? 'closed' : 'open',
    draft: Boolean(pr.draft),
    merged: Boolean(pr.merged),
    headSha,
  };
}

function normalizeAllowlist(allowlist) {
  if (!allowlist) return null;
  const items = [...allowlist]
    .map((r) =>
      String(r || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
  return items.length ? new Set(items) : null;
}

function blankCounters() {
  return {
    received: 0,
    rejected: { missing_signature: 0, bad_signature: 0 },
    deduped: 0,
    routed: 0,
    dropped: 0,
    unmapped: 0,
    ignored: { self: 0, repo: 0, event: 0, action: 0 },
    failed: 0,
    lastDeliveryAt: null,
    lastPingAt: null,
  };
}

export function createGithubHook({
  secret = '',
  previousSecret = '',
  mode = 'auto',
  allowlist = null,
  botLogin = '',
  resolveBotLogin = null,
  prWakesEnabled = false,
  issueWatcher = null,
  spokeRouter = null,
  onPullRequest = null,
  onPullRequestReview = null,
  audit = null,
  hubSlug = 'hub',
  now = Date.now,
  replayWindowSeconds = 3600,
} = {}) {
  const seen = new Map(); // delivery key -> expiresAtMs
  const windowMs = Math.max(60, Number(replayWindowSeconds) || 3600) * 1000;
  const allowedRepos = normalizeAllowlist(allowlist);
  let selfLogin = String(botLogin || '')
    .trim()
    .toLowerCase();
  let botLoginRetryAfter = 0;
  const prWakesOn = prWakesEnabled === true;
  const counts = blankCounters();

  const getSelfLogin = async (t) => {
    if (selfLogin) return selfLogin;
    if (typeof resolveBotLogin !== 'function') return '';
    if (t < botLoginRetryAfter) return '';
    try {
      const resolved = String((await resolveBotLogin()) || '')
        .trim()
        .toLowerCase();
      if (resolved) {
        selfLogin = resolved;
        return selfLogin;
      }
    } catch (err) {
      botLoginRetryAfter = t + 60_000;
      log.warn('github webhook botLogin lookup failed', { error: err?.message || 'unknown' });
    }
    return '';
  };

  const sweepSeen = (t) => {
    if (seen.size >= 512) {
      for (const [k, exp] of seen) {
        if (exp <= t) seen.delete(k);
      }
    }
    while (seen.size >= MAX_SEEN_ENTRIES) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  };

  async function handle({ body, rawBody, headers }) {
    if (mode === 'off' || !secret) throw new HttpError(503, 'github webhook not configured');
    counts.received += 1;

    const payload = Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from(JSON.stringify(body ?? {}), 'utf8');
    const sigHeader = headers?.['x-hub-signature-256'];
    if (!sigHeader || !String(sigHeader).trim()) {
      counts.rejected.missing_signature += 1;
      throw new HttpError(401, 'invalid github webhook signature');
    }
    if (!verifyAnySignature(payload, sigHeader, [secret, previousSecret])) {
      counts.rejected.bad_signature += 1;
      throw new HttpError(401, 'invalid github webhook signature');
    }

    const t = now();
    const tsIso = new Date(t).toISOString();
    counts.lastDeliveryAt = tsIso;

    const event = String(headers?.['x-github-event'] || '')
      .trim()
      .toLowerCase()
      .slice(0, 60);
    if (event === 'ping') counts.lastPingAt = tsIso;

    const deliveryHeader = String(headers?.['x-github-delivery'] || '')
      .trim()
      .slice(0, 120);
    const deliveryKey = deliveryHeader || createHash('sha256').update(payload).digest('hex');

    sweepSeen(t);
    if ((seen.get(deliveryKey) || 0) > t) {
      counts.deduped += 1;
      return { status: 202, body: { accepted: true, duplicate: true, event } };
    }

    const parsed = parseGithubWebhook(event, body);
    if (parsed?.kind === 'ping') {
      seen.set(deliveryKey, t + windowMs);
      return { status: 200, body: { ok: true, pong: true } };
    }

    let spokeSummary = null;
    if (spokeRouter?.enabled) {
      let spokeRes;
      try {
        spokeRes = await spokeRouter.handleWebhook({
          event,
          deliveryId: deliveryHeader,
          payload: body,
          rawBody: payload,
        });
      } catch (err) {
        counts.failed += 1;
        if (err instanceof HttpError) throw err;
        throw new HttpError(503, 'github spoke routing failed');
      }
      if (spokeRes?.handled) {
        if (spokeRes.decision === 'rejected') {
          counts.dropped += 1;
          const status = spokeRes.httpStatus || 403;
          throw new HttpError(
            status,
            `github spoke routing rejected: ${spokeRes.suppressionReason}`,
            {
              code: spokeRes.suppressionReason,
              decision: 'rejected',
              reason: spokeRes.suppressionReason,
              deliveryId: spokeRes.deliveryId,
            },
          );
        }

        const parsedRepoAllowed =
          Boolean(parsed) && (!allowedRepos || allowedRepos.has(parsed.repo.toLowerCase()));
        const hasLegacyHandler =
          parsedRepoAllowed &&
          ((parsed.kind === 'pull_request_review' && typeof onPullRequestReview === 'function') ||
            (parsed.kind === 'pull_request' &&
              prWakesOn &&
              Boolean(allowedRepos) &&
              (typeof onPullRequest === 'function' || Boolean(issueWatcher))) ||
            (parsed.kind === 'issue' && Boolean(issueWatcher)));
        const continueToLegacy =
          hasLegacyHandler && (spokeRouter.dryRun || spokeRes.decision === 'suppressed');

        spokeSummary = {
          deliveryId: spokeRes.deliveryId,
          bindingId: spokeRes.bindingId,
          tenantSlug: spokeRes.tenantSlug,
          decision: spokeRes.decision,
          dryRun: Boolean(spokeRes.dryRun),
          duplicate: Boolean(spokeRes.duplicate),
          suppressionReason: spokeRes.suppressionReason || null,
          targetPersona: spokeRes.targetPersona || null,
          coverageStatus: spokeRes.coverageStatus,
          enforcedTools: spokeRes.enforcedTools || [],
          directiveId: spokeRes.directiveId || null,
          inboxAckStatus: spokeRes.inboxAckStatus,
          turnProofStatus: spokeRes.turnProofStatus,
        };

        if (!continueToLegacy) {
          if (spokeRes.duplicate) {
            counts.deduped += 1;
            seen.set(deliveryKey, t + windowMs);
            return {
              status: 202,
              body: {
                accepted: true,
                duplicate: true,
                event,
                spokeRouting: spokeSummary,
              },
            };
          }
          seen.set(deliveryKey, t + windowMs);
          if (spokeRes.decision === 'routed') counts.routed += 1;
          else counts.dropped += 1;
          return {
            status: 202,
            body: {
              accepted: true,
              event: spokeRes.event || event,
              action: spokeRes.action || '',
              repo: spokeRes.repo || '',
              number: spokeRes.entityNumber ?? null,
              ...(spokeRes.headSha ? { headSha: spokeRes.headSha } : {}),
              woke: spokeRes.decision === 'routed',
              spokeRouting: spokeSummary,
            },
          };
        }
      }
    }

    const withSpoke = (res) =>
      spokeSummary ? { ...res, body: { ...res.body, spokeRouting: spokeSummary } } : res;

    const senderLogin = String(body?.sender?.login || '')
      .trim()
      .toLowerCase();
    const currentSelfLogin = senderLogin ? await getSelfLogin(t) : '';
    if (currentSelfLogin && senderLogin && senderLogin === currentSelfLogin) {
      seen.set(deliveryKey, t + windowMs);
      counts.ignored.self += 1;
      return withSpoke({
        status: 202,
        body: { accepted: true, ignored: true, reason: 'self', event },
      });
    }

    if (!parsed) {
      seen.set(deliveryKey, t + windowMs);
      if (
        event === 'issues' ||
        event === 'issue_comment' ||
        event === 'pull_request' ||
        event === 'pull_request_review'
      ) {
        counts.ignored.action += 1;
      } else {
        counts.ignored.event += 1;
      }
      return withSpoke({ status: 202, body: { accepted: true, ignored: true, event } });
    }

    if (parsed.kind === 'pull_request_review' && typeof onPullRequestReview !== 'function') {
      seen.set(deliveryKey, t + windowMs);
      counts.ignored.event += 1;
      return withSpoke({
        status: 202,
        body: { accepted: true, ignored: true, reason: 'review-handler-unavailable', event },
      });
    }

    if (parsed.kind === 'pull_request') {
      if (!prWakesOn) {
        seen.set(deliveryKey, t + windowMs);
        counts.ignored.event += 1;
        return withSpoke({
          status: 202,
          body: { accepted: true, ignored: true, reason: 'pr-wakes-disabled', event },
        });
      }
      if (!allowedRepos) {
        seen.set(deliveryKey, t + windowMs);
        counts.ignored.repo += 1;
        return withSpoke({
          status: 202,
          body: { accepted: true, ignored: true, reason: 'pr-allowlist-required', event },
        });
      }
    }

    if (allowedRepos && !allowedRepos.has(parsed.repo.toLowerCase())) {
      seen.set(deliveryKey, t + windowMs);
      counts.ignored.repo += 1;
      return withSpoke({
        status: 202,
        body: { accepted: true, ignored: true, reason: 'repo', event },
      });
    }

    if (audit?.append) {
      try {
        await audit.append({
          slug: hubSlug,
          event: 'hook.github.received',
          actor: 'github-webhook',
          subject: `${parsed.repo}#${parsed.number}`,
          data: {
            kind: parsed.kind,
            event: parsed.event,
            action: parsed.action,
            repo: parsed.repo,
            ...(parsed.kind === 'pull_request'
              ? {
                  pullNumber: parsed.number,
                  state: parsed.state,
                  draft: parsed.draft,
                  merged: parsed.merged,
                  ...(parsed.headSha ? { headSha: parsed.headSha } : {}),
                }
              : parsed.kind === 'pull_request_review'
                ? {
                    pullNumber: parsed.number,
                    state: parsed.state,
                    merged: parsed.merged,
                    ...(parsed.headSha ? { headSha: parsed.headSha } : {}),
                    ...(parsed.reviewId ? { reviewId: parsed.reviewId } : {}),
                    ...(parsed.reviewState ? { reviewState: parsed.reviewState } : {}),
                    ...(parsed.reviewCommitId ? { reviewCommitId: parsed.reviewCommitId } : {}),
                  }
                : { issueNumber: parsed.number }),
            delivery: deliveryKey,
          },
        });
      } catch (err) {
        counts.failed += 1;
        log.warn('github webhook audit failed', {
          kind: parsed.kind,
          repo: parsed.repo,
          number: parsed.number,
          error: err?.message || 'audit failed',
        });
        throw new HttpError(503, 'github webhook audit failed');
      }
    }

    let check = { checked: false, woke: false, skipReason: 'watcher-unavailable' };
    try {
      if (parsed.kind === 'pull_request') {
        if (typeof onPullRequest === 'function') {
          check = await onPullRequest(parsed, { delivery: deliveryKey });
        } else if (issueWatcher && typeof issueWatcher.checkPullRequest === 'function') {
          check = await issueWatcher.checkPullRequest(parsed, { delivery: deliveryKey });
        }
      } else if (parsed.kind === 'pull_request_review') {
        if (typeof onPullRequestReview === 'function') {
          check = await onPullRequestReview(parsed, { delivery: deliveryKey });
        }
      } else if (issueWatcher && typeof issueWatcher.checkIssue === 'function') {
        check = await issueWatcher.checkIssue(parsed.repo, parsed.number);
      }
    } catch (err) {
      counts.failed += 1;
      log.warn('github webhook wake failed', {
        kind: parsed.kind,
        repo: parsed.repo,
        number: parsed.number,
        error: err?.message || 'wake failed',
      });
      throw new HttpError(503, 'github webhook wake failed');
    }

    if (check?.skipReason === 'read-error' || check?.skipReason === 'error') {
      counts.failed += 1;
      log.warn('github webhook wake failed', {
        kind: parsed.kind,
        repo: parsed.repo,
        number: parsed.number,
        skipReason: check.skipReason,
      });
      throw new HttpError(503, 'github webhook wake failed');
    }

    // Mark delivery seen only after audit and wake handling succeed so GitHub redeliveries
    // of failed deliveries are never deduped and silently dropped.
    seen.set(deliveryKey, t + windowMs);

    if (check.woke) {
      counts.routed += 1;
    } else if (check.skipReason === 'not-watched') {
      counts.dropped += 1;
      counts.unmapped += 1;
    }

    log.info('github webhook', {
      kind: parsed.kind,
      event: parsed.event,
      action: parsed.action,
      repo: parsed.repo,
      number: parsed.number,
      woke: Boolean(check.woke),
      received: counts.received,
      deduped: counts.deduped,
      routed: counts.routed,
      dropped: counts.dropped,
    });

    return withSpoke({
      status: 202,
      body: {
        accepted: true,
        event: parsed.event,
        action: parsed.action,
        repo: parsed.repo,
        number: parsed.number,
        ...(parsed.headSha ? { headSha: parsed.headSha } : {}),
        checked: Boolean(check.checked),
        woke: Boolean(check.woke),
        ...(check.route ? { route: check.route } : {}),
        ...(check.skipReason ? { skipReason: check.skipReason } : {}),
      },
    });
  }

  handle.metrics = () => structuredClone(counts);
  return handle;
}

/**
 * Mount the single verified GitHub webhook handler on both `/api/hooks/github` and
 * `/api/github/webhooks` so both paths share raw-body HMAC verification, dedupe, and metrics.
 */
export function buildGithubHooks(opts = {}) {
  const handler = createGithubHook(opts);
  return {
    '/api/hooks/github': handler,
    '/api/github/webhooks': handler,
  };
}
