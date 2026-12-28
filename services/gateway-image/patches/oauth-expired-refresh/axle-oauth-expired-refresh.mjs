/**
 * Forced OAuth refresh after a provider rejection that one refresh-token
 * exchange can fix (Model sign-ins, MS12).
 *
 * OpenClaw refreshes an OAuth profile only when the stored expiry is inside
 * its margin (5 minutes). A provider can reject the access token earlier
 * ("Your authentication token has expired") or report "invalidated oauth
 * token" while a refresh token is still stored. This module decides which
 * messages are that case, and allows at most one in-flight refresh and one
 * forced refresh per profile per 10 minutes so a 401 cannot loop.
 *
 * It never logs. Callers must not log the task result: it can be a credential.
 */

export const FORCED_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

// "Your authentication token has expired" (ChatGPT/Codex) and the same
// sentence with "access" / "oauth" / "bearer". A bare "expired" (session,
// signature, code) does not qualify.
const EXPIRED_TOKEN_RE =
  /\b(?:authentication|access|oauth|bearer|auth)\s+token\s+(?:has\s+)?expired\b|\btoken\s+has\s+expired\b/i;
// OpenAI: "Encountered invalidated oauth token". Word order matters.
// "oauth token was invalidated" is a revoke and is not this phrase.
const INVALIDATED_OAUTH_RE = /invalidated\s+oauth\s+token/i;
// A revoked refresh token cannot be exchanged. Checked after the OpenAI phrase.
const REVOKED_REFRESH_RE =
  /\b(?:refresh[_\s-]?token|access\s+token|authentication\s+token)\b[^.\n]{0,80}\b(?:revoked|invalidated)\b|\b(?:revoked|invalidated)\b[^.\n]{0,80}\brefresh[_\s-]?token\b|\boauth\s+token\b[^.\n]{0,40}\b(?:was\s+)?(?:revoked|invalidated)\b/i;

/**
 * True when the message is an expired-token HTTP 401, or OpenAI's
 * "invalidated oauth token" phrase. Revoked refresh tokens are false.
 * The caller still requires a stored refresh token before exchanging.
 */
export function shouldForceOAuthRefresh(message) {
  const text = String(message ?? '');
  if (INVALIDATED_OAUTH_RE.test(text)) return true;
  if (REVOKED_REFRESH_RE.test(text)) return false;
  if (!/\b401\b/.test(text)) return false;
  return EXPIRED_TOKEN_RE.test(text);
}

/**
 * One in-flight `task` per profile, and at most one start per `intervalMs`.
 * A joined caller awaits the same promise. The interval is reserved when the
 * task starts, including when it fails, so a failing refresh cannot loop.
 * `task` errors are not returned (they can quote credential material).
 */
export function createForcedRefreshGate({
  now = () => Date.now(),
  intervalMs = FORCED_REFRESH_INTERVAL_MS,
} = {}) {
  const lastAt = new Map();
  const inflight = new Map();
  return {
    async run(profileId, task) {
      const key = String(profileId ?? '');
      if (!key) return { status: 'skipped', reason: 'no-profile' };
      const pending = inflight.get(key);
      if (pending) return pending;
      const at = lastAt.get(key);
      const t = now();
      if (typeof at === 'number' && t - at < intervalMs)
        return { status: 'skipped', reason: 'interval' };
      let settle;
      const promise = new Promise((resolve) => {
        settle = resolve;
      });
      inflight.set(key, promise);
      lastAt.set(key, t);
      Promise.resolve()
        .then(task)
        .then(
          (value) => settle({ status: 'ok', value }),
          () => settle({ status: 'failed' }),
        )
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key);
        });
      return promise;
    },
  };
}

const processGate = createForcedRefreshGate();

/** Process-wide gate. One gateway process shares it across runs. */
export function runForcedOAuthRefresh(profileId, task) {
  return processGate.run(profileId, task);
}
