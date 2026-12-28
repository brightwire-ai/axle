"use strict";
/**
 * policy-engine verdict constants + helpers.
 * Verdicts: ALLOW | DENY | ASK
 */

const VERDICT = Object.freeze({
  ALLOW: "ALLOW",
  DENY: "DENY",
  ASK: "ASK",
});

/**
 * @param {unknown} v
 * @returns {boolean}
 */
function isVerdict(v) {
  return v === VERDICT.ALLOW || v === VERDICT.DENY || v === VERDICT.ASK;
}

/**
 * Normalize a policy result into a standard shape.
 * @param {unknown} raw
 * @returns {{ verdict: string, reason?: string, data?: any, policy?: string }}
 */
function normalizeResult(raw) {
  if (!raw || typeof raw !== "object") {
    return { verdict: VERDICT.ALLOW };
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const verdict = isVerdict(obj.verdict) ? /** @type {string} */ (obj.verdict) : VERDICT.ALLOW;
  /** @type {{ verdict: string, reason?: string, data?: any, policy?: string }} */
  const out = { verdict };
  if (typeof obj.reason === "string") out.reason = obj.reason;
  if (Object.prototype.hasOwnProperty.call(obj, "data")) out.data = obj.data;
  if (typeof obj.policy === "string") out.policy = obj.policy;
  return out;
}

/**
 * @param {string} [reason]
 * @param {object} [extra]
 */
function allow(reason, extra) {
  return normalizeResult({ verdict: VERDICT.ALLOW, reason, ...(extra || {}) });
}

/**
 * @param {string} [reason]
 * @param {object} [extra]
 */
function deny(reason, extra) {
  return normalizeResult({ verdict: VERDICT.DENY, reason, ...(extra || {}) });
}

/**
 * @param {string} [reason]
 * @param {object} [extra]
 */
function ask(reason, extra) {
  return normalizeResult({ verdict: VERDICT.ASK, reason, ...(extra || {}) });
}

module.exports = {
  VERDICT,
  isVerdict,
  normalizeResult,
  allow,
  deny,
  ask,
};
