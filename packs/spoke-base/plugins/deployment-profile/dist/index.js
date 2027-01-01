"use strict";
/**
 * deployment-profile — Phase 0 enterprise meta-harness gate
 *
 * Core OpenClaw config schema is strict (no top-level deployment.*).
 * This plugin owns:
 *   plugins.entries.deployment-profile.config.profile
 *     = "managed-cloud" | "enterprise-single-tenant"
 *   default: managed-cloud
 *
 * Enterprise-only features (Phases 1–5) MUST call:
 *   api.runtime.deploymentProfile.assertEnterpriseFeature(name)
 * or import helpers from this module in tests.
 *
 * Fail-closed: missing/invalid profile → managed-cloud.
 */

const LOG_PREFIX = "[deployment-profile]";
const PROFILES = Object.freeze(["managed-cloud", "enterprise-single-tenant"]);
const DEFAULT_PROFILE = "managed-cloud";
const SIGNED_ADOPTION_RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._:+/@-]{0,127}$/;

/** @type {string} */
let ACTIVE_PROFILE = DEFAULT_PROFILE;

/** @type {string | null} */
let ACTIVE_SIGNED_ADOPTION_RELEASE = null;

/**
 * @param {unknown} raw
 * @returns {"managed-cloud"|"enterprise-single-tenant"}
 */
function normalizeProfile(raw) {
  if (typeof raw !== "string") return DEFAULT_PROFILE;
  const v = raw.trim();
  if (PROFILES.includes(v)) return /** @type {"managed-cloud"|"enterprise-single-tenant"} */ (v);
  return DEFAULT_PROFILE;
}

/**
 * Normalize an active signed-adoption release identifier.
 * Fail-closed: missing, non-string, empty, malformed, or oversized values → null.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeSignedAdoptionRelease(raw) {
  if (typeof raw !== "string") return null;
  const v = raw.trim();
  if (!SIGNED_ADOPTION_RELEASE_RE.test(v)) return null;
  return v;
}

/**
 * @returns {"managed-cloud"|"enterprise-single-tenant"}
 */
function getProfile() {
  return /** @type {"managed-cloud"|"enterprise-single-tenant"} */ (ACTIVE_PROFILE);
}

/**
 * Resolve the active signed-adoption release.
 * Precedence: AXLE_SIGNED_ADOPTION_RELEASE (platform/chart-injected) → pluginConfig.signedAdoptionRelease → null.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
function getSignedAdoptionRelease(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  const fromEnv = normalizeSignedAdoptionRelease(e.AXLE_SIGNED_ADOPTION_RELEASE);
  if (fromEnv !== null) {
    return fromEnv;
  }
  return ACTIVE_SIGNED_ADOPTION_RELEASE;
}

function isEnterpriseProfile() {
  return getProfile() === "enterprise-single-tenant";
}

function isManagedCloudProfile() {
  return getProfile() === "managed-cloud";
}

/**
 * Gate for enterprise-only capabilities (cross-spoke collab, etc.).
 * Always throws under managed-cloud.
 *
 * @param {string} featureName
 */
function assertEnterpriseFeature(featureName) {
  const name = String(featureName || "unknown-feature");
  if (!isEnterpriseProfile()) {
    const err = new Error(
      `${LOG_PREFIX} feature "${name}" requires deployment profile ` +
        `enterprise-single-tenant (active=${getProfile()})`
    );
    err.code = "DEPLOYMENT_PROFILE_DENIED";
    err.feature = name;
    err.profile = getProfile();
    throw err;
  }
}

/**
 * Whether a named enterprise feature is enabled.
 * @param {string} _featureName
 */
function isEnterpriseFeatureEnabled(_featureName) {
  return isEnterpriseProfile();
}

/**
 * Cross-spoke composition / session-link APIs — hard deny on managed-cloud.
 * Phase 5 will add IT-grant checks under enterprise; until then enterprise
 * still defaults to deny unless an explicit grant path is implemented.
 *
 * @param {{ fromSlug?: string, toSlug?: string, grantId?: string }} [opts]
 * @returns {{ allowed: boolean, reason: string }}
 */
function evaluateCrossSpokeAccess(opts = {}) {
  if (!isEnterpriseProfile()) {
    return {
      allowed: false,
      reason: "cross-spoke access denied: managed-cloud profile (default-deny)",
    };
  }
  // Phase 0: profile gate only. Phase 5 adds IT grant registry.
  if (!opts.grantId) {
    return {
      allowed: false,
      reason:
        "cross-spoke access denied: enterprise profile requires explicit IT grant (Phase 5)",
    };
  }
  return {
    allowed: true,
    reason: `cross-spoke access allowed under enterprise grant ${opts.grantId}`,
  };
}

/**
 * Build the structured status payload for deployment_profile_status.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
function getStatus(env = process.env) {
  return {
    profile: getProfile(),
    enterpriseFeaturesEnabled: isEnterpriseProfile(),
    crossSpokeDefault: evaluateCrossSpokeAccess({}),
    signedAdoptionRelease: getSignedAdoptionRelease(env),
  };
}

/**
 * Wrap a structured payload in the OpenClaw tool result contract
 * (`content` array of text blocks + `details`).
 *
 * @param {unknown} payload
 */
function jsonResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    details: payload,
  };
}

const api = {
  getProfile,
  getSignedAdoptionRelease,
  getStatus,
  isEnterpriseProfile,
  isManagedCloudProfile,
  assertEnterpriseFeature,
  isEnterpriseFeatureEnabled,
  evaluateCrossSpokeAccess,
  PROFILES,
  DEFAULT_PROFILE,
};

/**
 * OpenClaw plugin entry.
 * @param {any} pluginApi
 */
function register(pluginApi) {
  const cfg = (pluginApi && pluginApi.pluginConfig) || {};
  ACTIVE_PROFILE = normalizeProfile(cfg.profile);
  ACTIVE_SIGNED_ADOPTION_RELEASE = normalizeSignedAdoptionRelease(cfg.signedAdoptionRelease);
  console.log(
    `${LOG_PREFIX} active profile=${ACTIVE_PROFILE} signedAdoptionRelease=${getSignedAdoptionRelease() || "unset"}`
  );

  // Expose helpers for other plugins / future phases.
  try {
    if (pluginApi && pluginApi.runtime && typeof pluginApi.runtime === "object") {
      pluginApi.runtime.deploymentProfile = api;
    }
  } catch (_) {
    /* non-fatal */
  }

  // Optional: register a tiny diagnostic tool if tool API present
  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") {
      pluginApi.registerTool({
        name: "deployment_profile_status",
        description:
          "Return the active Brightwire deployment profile (managed-cloud | enterprise-single-tenant) and active signed-adoption release.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        async execute() {
          return jsonResult(getStatus());
        },
      });
    }
  } catch (e) {
    console.warn(`${LOG_PREFIX} registerTool skipped:`, e && e.message ? e.message : e);
  }
}

module.exports = register;
module.exports.register = register;
module.exports.api = api;
module.exports.normalizeProfile = normalizeProfile;
module.exports.normalizeSignedAdoptionRelease = normalizeSignedAdoptionRelease;
module.exports.getProfile = getProfile;
module.exports.getSignedAdoptionRelease = getSignedAdoptionRelease;
module.exports.getStatus = getStatus;
module.exports.jsonResult = jsonResult;
module.exports.isEnterpriseProfile = isEnterpriseProfile;
module.exports.isManagedCloudProfile = isManagedCloudProfile;
module.exports.assertEnterpriseFeature = assertEnterpriseFeature;
module.exports.isEnterpriseFeatureEnabled = isEnterpriseFeatureEnabled;
module.exports.evaluateCrossSpokeAccess = evaluateCrossSpokeAccess;
module.exports._setProfileForTests = (p) => {
  ACTIVE_PROFILE = normalizeProfile(p);
};
module.exports._setSignedAdoptionReleaseForTests = (r) => {
  ACTIVE_SIGNED_ADOPTION_RELEASE = normalizeSignedAdoptionRelease(r);
};
