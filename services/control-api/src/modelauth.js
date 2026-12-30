// Model sign-ins (Planka "Model sign-ins", card MS01; contract v1 2026-10-08). Subscription OAuth for tenant
// gateways (OpenAI ChatGPT/Codex device code, xAI SuperGrok OAuth): the tokens never leave the gateway auth store.
// The Control API carries three things:
//   1. the `model-auth` directive lane (model-auth-login | -logout | -refresh | -clear-cooldown | -probe): concurrent with the serial lane,
//      logout may name profileIds (only those profiles) and agentId `*` (every agent);
//      at most one in flight per tenant, dispatched through annotation `axle.dev/model-auth-directive`,
//      timed out after 1200 s (directives.js);
//   2. sign-in progress the sidecar posts while a login is dispatched (stage, device code, verification URL);
//      the code and the URL are dropped from the stored record once the directive is terminal or the code expired;
//   3. a per-tenant status store the sidecar PUTs (providers per agent, health, usage), read by hub Pulse and by the
//      tenant itself (its own slug), with a derived `state` per provider. Each spoke signs in with its own subscription
//      account (Casey, 2026-10-08, MS04b), so the tenant sees its own account email too.
// Audit never carries a device code, an email or a token.
//
// Subscription default-model picker (C90.1, parent card 1899324838560924916): each reported provider may carry
// `models` (ids the signed-in subscription exposes, read by the sidecar from the gateway), `gatewayModels` (ids the
// running gateway image serves for that family) and `defaultModel` (the fleet's modelAuthChain value). The Pulse
// Integrations tab builds one picker per signed-in subscription from them; `POST .../model-auth/default-model`
// opens a DRAFT fleet PR that changes that one spoke key (never merged, synced or restarted from here).
// The hub Save (Casey 2026-11-19) is the sibling route `POST .../model-auth/default-model/save`: the same C90.1
// checks, the same one-key edit, but the Control API merges the pull request itself when its checks are green,
// under the fleet's hubAgent.mergeWhenGreen grant (assertCanMerge as a hub agent; spokes/** is class b), refusing
// any wider diff. It leaves no draft for the same hub admin to approve. The hub tenant's file is
// hub/agents-values.yaml (the hub gateway), and the pull request names the hub seats the reconciler leads.
// A spoke stays on spokes/<slug>/values.yaml. The target is the gateway the slug names: hub or that spoke.
// A spoke change also adds the subscription egress hosts the hub already allows, on that spoke's allowlist.
// A target with no working sign-in for the provider is refused, so the gateway cannot stay on the LiteLLM
// default alias. Hub credentials are never copied onto a spoke.
//
// Connecting a spoke that never signed in. Such a gateway reports no subscription provider at all, so
// the status report also carries `capabilities` (the families the running image can serve, each with the sidecar's
// live CONNECT probe of the provider hosts through the spoke egress proxy) and `seats` (each seat's model policy
// from the chain reconciler). From those, `GET .../model-auth/connect` answers whether a hub admin may start the
// owner's sign-in, and `POST .../model-auth/egress` is the scoped fleet change when the hosts are refused: one
// pull request that adds only that family's host class to the spoke allowlist, merged when green under the same
// hubAgent.mergeWhenGreen grant as the Save. `GET /api/fleet/model-auth/overview` is the same fleet status with no
// account, quota, model list or directive in it, for a read-only viewer. With `spokeWrites` off, a tenant token may
// no longer start a sign-in, a sign-out, a cooldown clear or a default-model proposal for its own slug: the hub
// manages subscriptions, and the spoke keeps the reads and the status refresh.

import { actorOf } from './auth.js';
import {
  codingBillingRoute,
  effectiveCodingHarness,
  isGatewaySubscriptionRef,
  providersFromStatus,
  codingTransportReady as transportReadyFor,
} from './coding-route.js';
import {
  decideDefaultModelSaveResponse,
  SAVE_RESPONSE_BUDGET_MS,
} from './default-model-save-response.js';
import { setPathScalar } from './fleet.js';
import { ClassicBranchProtectionPermissionError } from './github.js';
import { HttpError } from './http.js';
import { INDEPENDENT_REVIEW_CONTEXT } from './independent-review.js';
import { log as defaultLog } from './log.js';
import { landPullRequest } from './merge-queue.js';
import { classOf, loadMergeClasses } from './mergeclasses.js';
import {
  REGISTRY_ASSISTANT_PROVIDERS,
  REGISTRY_AUTH_CHOICES,
  REGISTRY_DEFAULT_MODEL_KEYS,
  REGISTRY_EGRESS_APEX,
  REGISTRY_EGRESS_CLASS,
  REGISTRY_GATEWAY_PROVIDERS,
  REGISTRY_LOGOUT_PROVIDERS,
  REGISTRY_PICKER_FAMILIES,
  REGISTRY_PROBE_HOSTS,
  REGISTRY_VERIFICATION_HOSTS,
} from './modelproviders.js';
import { assertCanMerge, isBehindBase } from './repomerge.js';

export const MODEL_AUTH_LANE = 'model-auth';
export const SERIAL_LANE = 'serial';
export const MODEL_AUTH_TYPES = Object.freeze([
  'model-auth-login',
  'model-auth-logout',
  'model-auth-refresh',
  'model-auth-clear-cooldown',
  'model-auth-probe',
]);
export const MODEL_AUTH_TIMEOUT_SECONDS = 1200;
export const MODEL_AUTH_ANNOTATION = 'axle.dev/model-auth-directive';
export const AUTH_CHOICES = REGISTRY_AUTH_CHOICES;
export const LOGOUT_PROVIDERS = REGISTRY_LOGOUT_PROVIDERS;
// Model probe (openai-subscription-model-probe-plan OP03): the on-demand `model-auth-probe` directive rides the same
// lane and the same hub-admin dispatch scope as the other model-auth types. openai only for now — the plan gates the
// OpenAI chain rung; a probe for the xAI rung is an open follow-up (plan §8), not a supported provider yet.
export const PROBE_PROVIDERS = Object.freeze(['openai']);
// A probe outcome (plan §4): `served`, `served-on-fallback`, or `failed` with a bounded reason suffix
// (auth, billing, rate_limit, timeout, rpc).
const PROBE_OUTCOME_RE = /^(?:served|served-on-fallback|failed(?::[A-Za-z0-9_.-]{1,32})?)$/;
export const PROGRESS_STAGES = Object.freeze([
  'starting',
  'device-code',
  'browser-link',
  'awaiting-code',
  'waiting',
  'saving',
]);
export const PROVIDER_STATUSES = Object.freeze([
  'ok',
  'expiring',
  'expired',
  'missing',
  'static',
  'unknown',
]);
export const ASSISTANT_STATUSES = Object.freeze([
  ...PROVIDER_STATUSES,
  'signin-required',
  'cooldown',
]);
export const DERIVED_STATES = Object.freeze([
  'ok',
  'cooldown',
  'signin-required',
  'expiring',
  'unknown',
]);
export const MAX_PROGRESS_BYTES = 4 * 1024;
export const MAX_STATUS_BYTES = 32 * 1024;
export const STALE_AFTER_MS = 15 * 60 * 1000;
// Verification links Pulse may show next to a device code: https on these hosts (or their subdomains) only, so a
// compromised sidecar cannot put a phishing link in front of a hub admin. MODEL_AUTH_VERIFICATION_HOSTS narrows it.
export const DEFAULT_VERIFICATION_HOSTS = REGISTRY_VERIFICATION_HOSTS;

export const HUB_ASSISTANT_SLUG = 'hub-assistant';
export const isHubAssistantSlug = (slug) => slug === HUB_ASSISTANT_SLUG;
export const transportOf = (slug, lane) =>
  isHubAssistantSlug(slug) && lane === MODEL_AUTH_LANE ? 'pull' : 'k8s';
export const ASSISTANT_PROVIDERS = REGISTRY_ASSISTANT_PROVIDERS;
export const DEFAULT_ASSISTANT_FAILOVER_ORDER = REGISTRY_ASSISTANT_PROVIDERS;
export const GATEWAY_PROVIDERS = REGISTRY_GATEWAY_PROVIDERS;
export const DEFAULT_GATEWAY_FAILOVER_ORDER = REGISTRY_GATEWAY_PROVIDERS;
export const ASSISTANT_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const AUTH_CODE_TTL_SECONDS = 180;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are intentionally rejected in one-time codes
export const AUTH_CODE_RE = /^[^\s\u0000-\u001f\u007f]{4,256}$/;

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// Same shape as the sidecar: `openai:ada@example.com`, `openai-codex:…`, `xai:…`. Existence is checked on the
// gateway; this only checks the shape and that the id's provider prefix belongs to params.provider.
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}:[A-Za-z0-9._%+@-]{1,200}$/;
const MAX_LOGOUT_PROFILES = 16;
const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CODE_RE = /^[A-Za-z0-9-]{4,32}$/;
const REASON_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SECRET_KEYS = ['userCode', 'verificationUrl'];
const COOLDOWN_REASONS = new Set(['billing', 'rate_limit']);
const AUTH_REASONS = new Set(['auth_permanent', 'auth']);
// Picker (C90.1): `<family>/<id>`, the same shape the chart's values.schema.json accepts for modelAuthChain keys.
export const MODEL_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9._:-]{1,120}$/;
export const MAX_MODEL_IDS = 64;
export const PICKER_FAMILIES = REGISTRY_PICKER_FAMILIES;
/** Roles that may pin a subscription ref. `coding` is the runner, not a gateway seat. */
export const ROLE_MODEL_IDS = Object.freeze(['main', 'reviewer', 'engineering', 'coding']);
export const DEFAULT_MODEL_KEYS = REGISTRY_DEFAULT_MODEL_KEYS;
/** The hub gateway is an axle-spoke release. Its values file is this fleet path, not spokes/<slug>/values.yaml. */
export const HUB_AGENTS_VALUES_PATH = 'hub/agents-values.yaml';
const VALUES_PATH_RE = /^(?!\/)(?!.*\.\.)[a-z0-9][a-z0-9._/-]{0,160}\.ya?ml$/;
/** What the sidecar's egress probe may say about one host that did not answer 200 (services/sidecar egressprobe.js). */
export const EGRESS_PROBE_REASONS = Object.freeze(['denied', 'unreachable', 'timeout', 'error']);
/** Seat model policies the chain reconciler reports (services/sidecar modelchain.js seatPolicies). */
export const SEAT_POLICIES = Object.freeze([
  'subscription',
  'coding',
  'tier',
  'kept',
  'pinned',
  'unmanaged',
]);
const SEAT_POLICY_NOTES = Object.freeze({
  coding: 'coding seat; stays on the coding alias',
  tier: 'specialist on its own model tier',
  kept: 'kept as written',
  pinned: 'pinned chain',
  unmanaged: 'own model, not a managed seat',
});
const MAX_PROBE_HOSTS = 8;
const HOSTNAME_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** Model-auth directive types a tenant token may not start once the hub manages subscriptions (spokeWrites off). */
export const SPOKE_WRITE_TYPES = Object.freeze([
  'model-auth-login',
  'model-auth-logout',
  'model-auth-clear-cooldown',
  'model-auth-probe',
]);
export const SPOKE_WRITES_OFF =
  'subscription sign-ins for this spoke are managed from Hub Pulse; ask a hub admin';

/**
 * Fleet file the subscription default key lives in. The hub's gateway reads `hub/agents-values.yaml`.
 * A spoke reads `spokes/<slug>/values.yaml`.
 */
export function fleetValuesPath(
  slug,
  { hubSlug = 'hub', hubAgentsValuesPath = HUB_AGENTS_VALUES_PATH } = {},
) {
  const path = slug === hubSlug ? hubAgentsValuesPath : `spokes/${slug}/values.yaml`;
  if (!VALUES_PATH_RE.test(path))
    throw new HttpError(500, 'subscription model values path is not a fleet file');
  return path;
}

/** Apex hosts already on the hub verification list, per subscription family. */
const SUBSCRIPTION_EGRESS_APEX = REGISTRY_EGRESS_APEX;
/** Class name written into a spoke egress allowlist for one family. */
export const SUBSCRIPTION_EGRESS_CLASS = REGISTRY_EGRESS_CLASS;
/** Required sign-in and API hosts per subscription family (same hosts the sidecar probes). */
export const SUBSCRIPTION_PROBE_HOSTS = REGISTRY_PROBE_HOSTS;

/**
 * Spoke-proxy host rules for one subscription family. Each name is an apex the hub already
 * allows (`DEFAULT_VERIFICATION_HOSTS`), written with a leading dot so the spoke proxy admits
 * that name and its subdomains (the same dstdomain rule the chart documents).
 */
export function subscriptionEgressHosts(family) {
  const apex = SUBSCRIPTION_EGRESS_APEX[family] || [];
  return apex.filter((host) => DEFAULT_VERIFICATION_HOSTS.includes(host)).map((host) => `.${host}`);
}

/** `spokes/<slug>/egress-allowlist.yaml`, the spoke proxy's host classes. */
export function egressAllowlistPath(slug) {
  const path = `spokes/${slug}/egress-allowlist.yaml`;
  if (!VALUES_PATH_RE.test(path))
    throw new HttpError(500, 'subscription egress path is not a fleet file');
  return path;
}

/**
 * `hub` when `slug` is the hub tenant, otherwise `spoke`. An explicit `requested` target must
 * match. A spoke is never written as the hub gateway file, and a missing target does not
 * become the hub when the slug is a spoke.
 */
export function assertDefaultModelTarget(slug, requested, hubSlug = 'hub') {
  const actual = slug === hubSlug ? 'hub' : 'spoke';
  if (requested == null || requested === '') return actual;
  if (requested !== 'hub' && requested !== 'spoke')
    throw new HttpError(400, 'target must be hub or spoke');
  if (requested !== actual) {
    const meant = actual === 'spoke' ? `spoke gateway ${slug}` : `hub gateway ${slug}`;
    throw new HttpError(
      409,
      `target ${requested} does not match the ${meant}; a spoke change does not write the hub gateway file`,
    );
  }
  return actual;
}

/**
 * Returns `null` when at least one provider entry of `family` has working gateway auth
 * (`deriveState` is `ok` or `expiring`), `'missing'` when no provider of `family` is reported,
 * or the non-working derived state (`signin-required`, `cooldown`, `unknown`) otherwise.
 */
export function subscriptionAuthGap(agents, family, nowMs = Date.now()) {
  let nonWorkingState = null;
  for (const a of agents || []) {
    for (const p of a?.providers || []) {
      if (familyOf(p?.provider) !== family) continue;
      const state = deriveState(p, nowMs);
      if (state === 'ok' || state === 'expiring') return null;
      if (!nonWorkingState) nonWorkingState = state;
    }
  }
  return nonWorkingState ?? 'missing';
}

/** 409 when the chosen gateway has no working sign-in for the provider. Nothing is written. */
export function refuseWithoutSubscriptionAuth(slug, target, family, agents, nowMs = Date.now()) {
  const gap = subscriptionAuthGap(agents, family, nowMs);
  if (!gap) return;
  const who = target === 'hub' ? `hub gateway ${slug}` : `spoke gateway ${slug}`;
  const detail = gap === 'missing' ? '' : ` (state: ${gap})`;
  throw new HttpError(
    409,
    `${who} has no working ${family} subscription auth${detail}, so this change would fall back to the LiteLLM default alias. Refusing. No hub credential is copied.`,
  );
}

/**
 * Normalise a Squid `dstdomain` allowlist rule (`api.example.com` or `.example.com`).
 * Accepts case-insensitive DNS names with an optional single trailing FQDN dot.
 * Rejects ports, comments, wildcards (`*.example.com`), schemes, paths, and malformed labels
 * so invalid rules always fail closed (Squid `dstdomain` never accepts ports or glob wildcards).
 */
function normalizeEgressRule(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!s || s.endsWith('.')) return null;
  const wildcard = s.startsWith('.');
  const bare = wildcard ? s.slice(1) : s;
  if (!bare || bare.startsWith('.') || !HOSTNAME_RE.test(bare)) return null;
  return wildcard ? `.${bare}` : bare;
}

/**
 * Normalise a concrete target hostname for Squid `dstdomain` matching.
 * Trims whitespace, lowercases, strips an optional valid `:port` (`1..65535`) and an optional
 * single trailing FQDN dot, and rejects leading dots, invalid ports, comments, or malformed names.
 */
function normalizeEgressHost(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.includes(':')) {
    const m = /^([^:\s]+):(\d{1,5})$/.exec(s);
    if (!m) return null;
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    s = m[1];
  }
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!s || !HOSTNAME_RE.test(s)) return null;
  return s;
}

/**
 * Parse one YAML scalar host entry from a `hosts:` list item (block or inline flow).
 * Enforces matching quotes and requires whitespace before an inline `#` comment.
 */
function parseYamlHostToken(raw, { allowComment = true } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let value = null;
  if (s.startsWith("'")) {
    const m = allowComment ? /^'([^']*)'(?:\s+#.*)?$/.exec(s) : /^'([^']*)'$/.exec(s);
    if (!m) return null;
    value = m[1];
  } else if (s.startsWith('"')) {
    const m = allowComment ? /^"([^"]*)"(?:\s+#.*)?$/.exec(s) : /^"([^"]*)"$/.exec(s);
    if (!m) return null;
    value = m[1];
  } else if (allowComment) {
    const m = /^(\S+)(?:\s+#.*)?$/.exec(s);
    if (!m) return null;
    value = m[1];
  } else {
    value = s;
  }
  return normalizeEgressRule(value);
}

/**
 * Extract normalised Squid `dstdomain` host rules from `hosts:` lists (block, same-indent, or
 * inline flow) in a spoke `egress-allowlist.yaml`. Comments and malformed entries are ignored.
 */
export function extractAllowlistHosts(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const hosts = [];
  let hostsIndent = -1;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.match(/^ */)[0].length;
    if (hostsIndent >= 0) {
      if (indent < hostsIndent || (indent === hostsIndent && !/^-\s+/.test(trimmed))) {
        hostsIndent = -1;
      } else {
        const m = /^-\s+(.+)$/.exec(trimmed);
        if (m) {
          const rule = parseYamlHostToken(m[1], { allowComment: true });
          if (rule) hosts.push(rule);
        }
        continue;
      }
    }
    const inline = /^hosts:\s*\[([^\]]*)\](?:\s+#.*)?$/.exec(trimmed);
    if (inline) {
      for (const item of inline[1].split(',')) {
        const rule = parseYamlHostToken(item, { allowComment: false });
        if (rule) hosts.push(rule);
      }
      continue;
    }
    if (/^hosts:(?:\s+#.*)?$/.test(trimmed)) {
      hostsIndent = indent;
    }
  }
  return hosts;
}

/**
 * Single Squid `dstdomain` host matcher shared across preflight, egress fix, and default-model paths:
 * - A leading-dot rule (`.example.com`) matches `example.com` and any subdomain (`api.example.com`).
 * - An exact rule (`api.example.com`) matches ONLY `api.example.com` (never subdomains, parent, or
 *   suffix collisions such as `evil-api.example.com` or `notexample.com`).
 * - Case-insensitive, handles trailing FQDN dots and concrete host `:port` suffixes safely, and
 *   fails closed on malformed entries, comments, or ports inside allowlist rules.
 */
export function egressHostMatches(rule, host) {
  const normRule = normalizeEgressRule(rule);
  const normHost = normalizeEgressHost(host);
  if (!normRule || !normHost) return false;
  if (normRule.startsWith('.')) {
    const apex = normRule.slice(1);
    return normHost === apex || normHost.endsWith(normRule);
  }
  return normHost === normRule;
}

/** Squid `dstdomain` match against a list of allowlist rules. */
export function hostCoveredByAllowlist(allowlistHosts, requiredHost) {
  const target = normalizeEgressHost(requiredHost);
  if (!target || !Array.isArray(allowlistHosts)) return false;
  return allowlistHosts.some((entry) => egressHostMatches(entry, target));
}

/**
 * True when adding a leading-dot `candidateRule` to a Squid `dstdomain` ACL alongside
 * `existingRules` would fatal Squid with a subdomain overlap error (covers existing exact hosts,
 * exact apex entries, and existing leading-dot subdomains such as `.accounts.x.ai` under `.x.ai`).
 */
function egressRuleOverlaps(candidateRule, existingRules) {
  const candidate = normalizeEgressRule(candidateRule);
  if (!candidate?.startsWith('.')) return false;
  return (existingRules || []).some((entry) => {
    const existing = normalizeEgressRule(entry);
    if (!existing || existing === candidate) return false;
    const bare = existing.startsWith('.') ? existing.slice(1) : existing;
    return egressHostMatches(candidate, bare);
  });
}

/**
 * Subscription host rules missing from a spoke `egress-allowlist.yaml` for `family`.
 * Shared by the Connect preflight, the scoped egress fix, and the default-model path so they
 * cannot disagree. Treats exact required hosts (`accounts.x.ai`, `api.x.ai`, `auth.openai.com`,
 * `chatgpt.com`) as satisfying coverage under Squid `dstdomain` semantics, and falls back to
 * adding only the missing exact host whenever adding the leading-dot apex would collide with an
 * existing rule in Squid.
 */
export function missingSubscriptionEgress(text, family) {
  const dotRules = subscriptionEgressHosts(family);
  const probeHosts = SUBSCRIPTION_PROBE_HOSTS[family] || [];
  const cls = SUBSCRIPTION_EGRESS_CLASS[family];
  if (!dotRules.length || !cls) return [];
  const existingHosts = extractAllowlistHosts(text);
  const required = probeHosts.length ? probeHosts : dotRules.map((h) => h.slice(1));
  const missing = [];
  for (const host of required) {
    if (hostCoveredByAllowlist(existingHosts, host)) continue;
    const dotRule = dotRules.find((r) => egressHostMatches(r, host));
    const toAdd = dotRule && !egressRuleOverlaps(dotRule, existingHosts) ? dotRule : host;
    if (!missing.includes(toAdd)) missing.push(toAdd);
  }
  return missing;
}

/**
 * Add missing subscription host rules for `family` to a spoke `egress-allowlist.yaml`.
 * Uses the shared `missingSubscriptionEgress` matcher so preflight, egress fix, and default-model
 * paths always agree and never introduce Squid subdomain overlaps.
 */
export function ensureSubscriptionEgress(text, family) {
  const dotRules = subscriptionEgressHosts(family);
  const cls = SUBSCRIPTION_EGRESS_CLASS[family];
  if (!dotRules.length || !cls) return { text: text ?? '', added: [] };
  let src = typeof text === 'string' ? text : '';
  if (!src.trim()) src = 'egress:\n  allowlist: []\n';
  if (!src.endsWith('\n')) src += '\n';

  const missing = missingSubscriptionEgress(src, family);
  if (!missing.length) return { text: src, added: [] };
  const classRe = new RegExp(`^(\\s*)-\\s+class:\\s+${reEsc(cls)}\\s*(#.*)?$`, 'm');
  const classMatch = classRe.exec(src);
  if (classMatch) {
    const lines = src.split('\n');
    const classLine = src.slice(0, classMatch.index).split('\n').length - 1;
    const classIndent = classMatch[1].length;
    let hostsLine = -1;
    for (let i = classLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const indent = line.match(/^ */)[0].length;
      if (indent <= classIndent) break;
      if (/^hosts:\s*(#.*)?$/.test(line.trim())) {
        hostsLine = i;
        break;
      }
    }
    if (hostsLine < 0) {
      lines.splice(classLine + 1, 0, `${' '.repeat(classIndent + 2)}hosts:`);
      hostsLine = classLine + 1;
    }
    const hostIndent = ' '.repeat(classIndent + 4);
    let insertAt = hostsLine + 1;
    for (let i = hostsLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || line.trim().startsWith('#')) {
        insertAt = i + 1;
        continue;
      }
      if (line.match(/^ */)[0].length < classIndent + 4) break;
      insertAt = i + 1;
    }
    lines.splice(insertAt, 0, ...missing.map((host) => `${hostIndent}- ${host}`));
    const next = lines.join('\n');
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: missing };
  }
  const block = [
    `    - class: ${cls}`,
    '      hosts:',
    ...missing.map((host) => `        - ${host}`),
  ];
  const emptyList = /^(\s*)allowlist:\s*\[\s*\]\s*(#.*)?$/m;
  if (emptyList.test(src)) {
    const next = src.replace(emptyList, (_, indent, comment) => {
      const note = comment || '';
      return `${indent}allowlist:${note}\n${block.join('\n')}`;
    });
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: missing };
  }
  const marker = src.indexOf('# >>> axle-generated:');
  if (marker >= 0) {
    const next = `${src.slice(0, marker)}${block.join('\n')}\n${src.slice(marker)}`;
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: missing };
  }
  if (/^egress:\s*(#.*)?$/m.test(src) && /^\s+allowlist:\s*(#.*)?$/m.test(src)) {
    const next = `${src}${block.join('\n')}\n`;
    return { text: next, added: missing };
  }
  const next = `${src}egress:\n  allowlist:\n${block.join('\n')}\n`;
  return { text: next, added: missing };
}

const changedDiffLines = (patch) =>
  String(patch ?? '')
    .split('\n')
    .filter(
      (line) =>
        (line.startsWith('+') || line.startsWith('-')) &&
        !line.startsWith('+++') &&
        !line.startsWith('---'),
    )
    .map((line) => line.replace(/\r$/, ''));

/**
 * The egress file in a default-model pull request may only add this family's subscription
 * host class (or fill an empty `allowlist: []`). Any other line refuses the merge.
 */
export function assertSubscriptionEgressDiff(file, { path, family, hosts }) {
  const cls = SUBSCRIPTION_EGRESS_CLASS[family];
  if (!cls) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
  if (file?.filename !== path)
    throw new HttpError(409, `refusing to merge: egress file must be ${path}`);
  const changed = changedDiffLines(file.patch);
  if (!changed.length)
    throw new HttpError(409, 'refusing to merge: the egress allowlist shows no readable diff');
  const familyAllowed = new Set([
    ...subscriptionEgressHosts(family),
    ...(SUBSCRIPTION_PROBE_HOSTS[family] || []),
  ]);
  for (const host of hosts || []) {
    if (!familyAllowed.has(host))
      throw new HttpError(
        409,
        `refusing to merge: ${host} is not an allowed ${family} subscription host`,
      );
  }
  const hostSet = new Set(hosts);
  const allowed = (body) => {
    const t = body.trim();
    if (!t) return true;
    if (t === 'egress:' || t === 'allowlist:' || t === 'hosts:' || t === 'allowlist: []')
      return true;
    if (t === `class: ${cls}` || t === `- class: ${cls}`) return true;
    const host = /^-\s+(\S+)\s*(#.*)?$/.exec(t);
    return Boolean(host && hostSet.has(host[1]));
  };
  for (const line of changed) {
    const body = line.slice(1);
    if (line.startsWith('-')) {
      const t = body.trim();
      if (t === 'allowlist: []' || t === '') continue;
      throw new HttpError(
        409,
        'refusing to merge: the egress allowlist removes more than an empty allowlist',
      );
    }
    if (!allowed(body)) {
      throw new HttpError(
        409,
        'refusing to merge: the egress allowlist changes more than the subscription hosts',
      );
    }
  }
  for (const host of hosts) {
    if (!changed.some((line) => line.startsWith('+') && line.includes(host))) {
      throw new HttpError(409, `refusing to merge: the pull request does not add ${host}`);
    }
  }
  return true;
}

/**
 * Seats the subscription reconciler will lead with the saved model, from the last status report.
 * A seat is affected when its chain is subscription refs plus a LiteLLM tail (the reconciler's own
 * shape), including engineering when its chain is subscription refs plus a LiteLLM tail, or
 * LiteLLM only. Any other chain is a pin and is left alone. The LiteLLM tail itself is not
 * part of the edit.
 */
export function subscriptionSeatEffect(agents, seats = null) {
  const affected = [];
  const unchanged = [];
  const seen = new Set();
  // The reconciler's own answer wins when the sidecar reported it: it covers every seat,
  // including a spoke that has not signed in yet, where the status report names the default agent only.
  if (Array.isArray(seats) && seats.length) {
    for (const seat of seats) {
      const id = typeof seat?.agentId === 'string' ? seat.agentId : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (seat.policy === 'subscription') affected.push(id);
      else unchanged.push(`${id} (${SEAT_POLICY_NOTES[seat.policy] || 'separate policy'})`);
    }
    return { affected, unchanged };
  }
  for (const a of agents || []) {
    const id = typeof a?.agentId === 'string' ? a.agentId : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const chain = Array.isArray(a.chain) ? a.chain.filter((r) => typeof r === 'string' && r) : [];
    const owned =
      chain.length > 0 &&
      chain.every((r) => /^(?:openai|xai|litellm)\//.test(r)) &&
      chain.some((r) => r.startsWith('litellm/'));
    if (owned) affected.push(id);
    else if (chain.length) unchanged.push(`${id} (pinned chain)`);
  }
  return { affected, unchanged };
}

/**
 * Which seats take a subscription default and which have a policy of their own, for Hub Pulse.
 * `source` is `reported` when the sidecar sent the reconciler's seat policies, `derived` when this is read from
 * the reported chains (an older sidecar), and `unknown` when neither says anything.
 */
export function seatSummary(agents, seats = null) {
  if (Array.isArray(seats) && seats.length) {
    const inherits = [];
    const separate = [];
    for (const seat of seats) {
      if (typeof seat?.agentId !== 'string') continue;
      if (seat.policy === 'subscription') inherits.push(seat.agentId);
      else
        separate.push({
          agentId: seat.agentId,
          policy: seat.policy,
          note: SEAT_POLICY_NOTES[seat.policy] || 'separate policy',
          model: seat.model ?? null,
        });
    }
    return { source: 'reported', inherits, separate };
  }
  const inherits = [];
  const separate = [];
  const seen = new Set();
  for (const a of agents || []) {
    const id = typeof a?.agentId === 'string' ? a.agentId : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const chain = Array.isArray(a.chain) ? a.chain.filter((r) => typeof r === 'string' && r) : [];
    if (!chain.length) continue;
    const owned =
      chain.every((r) => /^(?:openai|xai|litellm)\//.test(r)) &&
      chain.some((r) => r.startsWith('litellm/'));
    if (owned) inherits.push(id);
    else
      separate.push({
        agentId: id,
        policy: 'pinned',
        note: SEAT_POLICY_NOTES.pinned,
        model: chain[0],
      });
  }
  return {
    source: inherits.length || separate.length ? 'derived' : 'unknown',
    inherits,
    separate,
  };
}

/** `capabilities` of a status PUT: at most one entry per family, each with an optional egress probe. */
function validateCapabilities(raw) {
  if (!Array.isArray(raw) || raw.length > PICKER_FAMILIES.length)
    throw new HttpError(
      400,
      `capabilities must be a list of at most ${PICKER_FAMILIES.length} families`,
    );
  const seen = new Set();
  return raw.map((c, i) => {
    const where = `capabilities[${i}]`;
    if (!c || typeof c !== 'object' || Array.isArray(c))
      throw new HttpError(400, `${where} must be an object`);
    if (!PICKER_FAMILIES.includes(c.family) || seen.has(c.family))
      throw new HttpError(
        400,
        `${where}.family must be one of ${PICKER_FAMILIES.join(', ')}, once each`,
      );
    seen.add(c.family);
    const out = { family: c.family };
    if (c.egress != null) {
      const e = c.egress;
      if (typeof e !== 'object' || Array.isArray(e))
        throw new HttpError(400, `${where}.egress must be an object`);
      const checkedAt = isoOf(e.checkedAt, `${where}.egress.checkedAt`);
      if (!checkedAt) throw new HttpError(400, `${where}.egress.checkedAt is required`);
      if (!Array.isArray(e.hosts) || !e.hosts.length || e.hosts.length > MAX_PROBE_HOSTS)
        throw new HttpError(
          400,
          `${where}.egress.hosts must be a list of 1 to ${MAX_PROBE_HOSTS} hosts`,
        );
      const hosts = e.hosts.map((h, j) => {
        const at = `${where}.egress.hosts[${j}]`;
        if (!h || typeof h !== 'object' || typeof h.host !== 'string' || !HOSTNAME_RE.test(h.host))
          throw new HttpError(400, `${at}.host must be a lowercase host name`);
        if (typeof h.ok !== 'boolean') throw new HttpError(400, `${at}.ok must be a boolean`);
        if (h.ok) return { host: h.host, ok: true };
        if (!EGRESS_PROBE_REASONS.includes(h.reason))
          throw new HttpError(
            400,
            `${at}.reason must be one of ${EGRESS_PROBE_REASONS.join(', ')}`,
          );
        return { host: h.host, ok: false, reason: h.reason };
      });
      out.egress = { checkedAt, hosts };
    }
    return out;
  });
}

/** `seats` of a status PUT: each seat's model policy, at most 64. */
/**
 * Seat policies are display data riding the status report. An entry that does not conform (an agent id outside the
 * pattern, an unknown policy, a repeat, anything past 64) is dropped, and an unreadable model is left out: one odd
 * seat must never make the whole report, and with it the sign-in state, fail to store.
 */
function validateSeats(raw) {
  if (!Array.isArray(raw)) throw new HttpError(400, 'seats must be a list');
  const seen = new Set();
  const out = [];
  for (const seat of raw) {
    if (out.length >= 64) break;
    if (!seat || typeof seat !== 'object' || Array.isArray(seat)) continue;
    if (typeof seat.agentId !== 'string' || !AGENT_ID_RE.test(seat.agentId)) continue;
    if (seen.has(seat.agentId) || !SEAT_POLICIES.includes(seat.policy)) continue;
    seen.add(seat.agentId);
    const entry = { agentId: seat.agentId, policy: seat.policy };
    if (typeof seat.model === 'string' && seat.model && seat.model.length <= 160)
      entry.model = seat.model;
    out.push(entry);
  }
  return out;
}

/**
 * The egress file of a scoped subscription-egress pull request: that one file, and in it only this
 * family's subscription host class.
 */
export function assertEgressOnlyDiff(files, { path, family, hosts }) {
  if (!Array.isArray(files) || files.length !== 1 || files[0]?.filename !== path)
    throw new HttpError(409, `refusing to merge: the pull request must change only ${path}`);
  return assertSubscriptionEgressDiff(files[0], { path, family, hosts });
}

/**
 * Add `family` to `gateway.bundledProviderPlugins` in a spoke or hub values file (`spokes/<slug>/values.yaml`
 * or `hub/agents-values.yaml`), preserving every other byte and comment. Only gateway-supported families from
 * the shared provider registry (`openai`, `xai`) are allowed; non-gateway harnesses (`anthropic`, `google`,
 * `claude`, `antigravity`, `codex`) are rejected.
 */
export function ensureBundledProviderPlugin(text, family) {
  if (!PICKER_FAMILIES.includes(family))
    throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
  let src = typeof text === 'string' ? text : '';
  if (!src.endsWith('\n') && src.length > 0) src += '\n';
  const lines = src ? src.split('\n') : [];
  const gwIdx = lines.findIndex((l) => /^gateway:\s*(\{\s*\}\s*)?(#.*)?$/.test(l));
  if (gwIdx < 0) {
    const tail = src.endsWith('\n') || src === '' ? '' : '\n';
    return {
      text: `${src}${tail}gateway:\n  bundledProviderPlugins:\n    - ${family}\n`,
      added: true,
    };
  }
  const emptyGwMatch = /^gateway:\s*\{\s*\}\s*(#.*)?$/.exec(lines[gwIdx]);
  if (emptyGwMatch) {
    const comment = emptyGwMatch[1] ? ` ${emptyGwMatch[1]}` : '';
    lines.splice(gwIdx, 1, `gateway:${comment}`, '  bundledProviderPlugins:', `    - ${family}`);
    const next = lines.join('\n');
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: true };
  }
  let gwEnd = lines.length;
  let propIdx = -1;
  for (let i = gwIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const indent = l.match(/^ */)[0].length;
    if (indent === 0) {
      gwEnd = i;
      break;
    }
    if (indent === 2 && /^ {2}bundledProviderPlugins\s*:/.test(l)) {
      propIdx = i;
      break;
    }
  }
  if (propIdx < 0) {
    lines.splice(gwIdx + 1, 0, '  bundledProviderPlugins:', `    - ${family}`);
    const next = lines.join('\n');
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: true };
  }
  const propLine = lines[propIdx];
  const inlineMatch = /^ {2}bundledProviderPlugins:\s*\[([^\]]*)\]\s*(#.*)?$/.exec(propLine);
  if (inlineMatch) {
    const existing = inlineMatch[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    if (existing.includes(family)) return { text: src, added: false };
    const comment = inlineMatch[2] ? ` ${inlineMatch[2]}` : '';
    if (existing.length === 0) {
      lines.splice(propIdx, 1, `  bundledProviderPlugins:${comment}`, `    - ${family}`);
    } else {
      lines[propIdx] = `  bundledProviderPlugins: [${[...existing, family].join(', ')}]${comment}`;
    }
    const next = lines.join('\n');
    return { text: next.endsWith('\n') ? next : `${next}\n`, added: true };
  }
  // Block sequence under `  bundledProviderPlugins:`
  const existing = [];
  let insertAt = propIdx + 1;
  for (let i = propIdx + 1; i < gwEnd; i++) {
    const l = lines[i];
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const indent = l.match(/^ */)[0].length;
    if (indent <= 2) break;
    const item = /^-\s+['"]?([A-Za-z0-9._-]+)['"]?\s*(#.*)?$/.exec(l.trim());
    if (item) existing.push(item[1].toLowerCase());
    insertAt = i + 1;
  }
  if (existing.includes(family)) return { text: src, added: false };
  lines.splice(insertAt, 0, `    - ${family}`);
  const next = lines.join('\n');
  return { text: next.endsWith('\n') ? next : `${next}\n`, added: true };
}

/**
 * The values file diff of a scoped provider-plugin enablement PR: exactly `path`, changing only
 * `gateway.bundledProviderPlugins` to add `family`. Any other file, key, or provider refuses the merge.
 */
export function assertBundledProviderPluginDiff(files, { path, family }) {
  if (!PICKER_FAMILIES.includes(family))
    throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
  if (!Array.isArray(files) || files.length !== 1 || files[0]?.filename !== path)
    throw new HttpError(409, `refusing to merge: the pull request must change only ${path}`);
  const changed = changedDiffLines(files[0].patch);
  if (!changed.length)
    throw new HttpError(409, 'refusing to merge: the values file shows no readable diff');
  const parseInline = (t) => {
    const m = /^bundledProviderPlugins:\s*\[([^\]]*)\]\s*(#.*)?$/.exec(t);
    if (!m) return null;
    return m[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  };
  const removedInline = [];
  const addedInline = [];
  let sawAddedFamily = false;
  for (const line of changed) {
    const t = line.slice(1).trim();
    if (line.startsWith('-')) {
      if (
        !t ||
        /^gateway:\s*\{\s*\}\s*(#.*)?$/.test(t) ||
        /^bundledProviderPlugins:\s*\[\s*\]\s*(#.*)?$/.test(t)
      )
        continue;
      const items = parseInline(t);
      if (items) {
        removedInline.push(items);
        continue;
      }
      throw new HttpError(
        409,
        'refusing to merge: the plugin pull request removes more than bundledProviderPlugins',
      );
    }
    if (!t || t === 'gateway:' || /^bundledProviderPlugins:\s*(#.*)?$/.test(t)) continue;
    const item = /^-\s+['"]?([A-Za-z0-9._-]+)['"]?\s*(#.*)?$/.exec(t);
    if (item && item[1] === family) {
      sawAddedFamily = true;
      continue;
    }
    const items = parseInline(t);
    if (items) {
      addedInline.push(items);
      continue;
    }
    throw new HttpError(
      409,
      'refusing to merge: the pull request changes more than gateway.bundledProviderPlugins',
    );
  }
  if (removedInline.length || addedInline.length) {
    if (removedInline.length !== 1 || addedInline.length !== 1)
      throw new HttpError(
        409,
        'refusing to merge: unexpected inline bundledProviderPlugins change',
      );
    const before = removedInline[0];
    const after = addedInline[0];
    if (
      after.length !== before.length + 1 ||
      !before.every((x) => after.includes(x)) ||
      !after.includes(family)
    )
      throw new HttpError(
        409,
        `refusing to merge: inline bundledProviderPlugins must only add ${family}`,
      );
    sawAddedFamily = true;
  }
  if (!sawAddedFamily)
    throw new HttpError(
      409,
      `refusing to merge: the pull request does not add ${family} to bundledProviderPlugins`,
    );
  return true;
}

export function laneOf(type) {
  return MODEL_AUTH_TYPES.includes(type) ? MODEL_AUTH_LANE : SERIAL_LANE;
}
export const isModelAuthType = (type) => MODEL_AUTH_TYPES.includes(type);

/** `login` | `logout` | `refresh`: the audit verb for a model-auth directive type. */
export function opOf(type) {
  return String(type).replace(/^model-auth-/, '');
}

function plainObject(v, what) {
  if (v == null) return {};
  if (typeof v !== 'object' || Array.isArray(v))
    throw new HttpError(400, `${what} must be an object`);
  return v;
}

function agentIdOf(raw, { required }) {
  if (raw == null || raw === '') {
    if (required) throw new HttpError(400, 'params.agentId is required');
    return null;
  }
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!AGENT_ID_RE.test(id))
    throw new HttpError(400, 'params.agentId must match ^[a-z0-9][a-z0-9_-]{0,63}$');
  return id;
}

/** Validate and normalise the params of a model-auth directive (unknown keys are dropped). */
export function validateModelAuthParams(type, raw) {
  const p = plainObject(raw, `${type} params`);
  if (type === 'model-auth-login') {
    const agentId = agentIdOf(p.agentId, { required: true });
    if (!Object.hasOwn(AUTH_CHOICES, p.authChoice))
      throw new HttpError(
        400,
        `params.authChoice must be one of ${Object.keys(AUTH_CHOICES).join(', ')}`,
      );
    return { agentId, authChoice: p.authChoice };
  }
  if (type === 'model-auth-logout') {
    const agentId = p.agentId === '*' ? '*' : agentIdOf(p.agentId, { required: true });
    if (!LOGOUT_PROVIDERS.includes(p.provider))
      throw new HttpError(400, `params.provider must be one of ${LOGOUT_PROVIDERS.join(', ')}`);
    const profileIds = logoutProfileIds(p.profileIds, p.provider);
    return profileIds
      ? { agentId, provider: p.provider, profileIds }
      : { agentId, provider: p.provider };
  }
  if (type === 'model-auth-refresh') {
    const agentId = agentIdOf(p.agentId, { required: false });
    return agentId ? { agentId } : {};
  }
  if (type === 'model-auth-clear-cooldown') {
    const agentId = agentIdOf(p.agentId, { required: true });
    if (
      typeof p.profileId !== 'string' ||
      !PROFILE_ID_RE.test(p.profileId) ||
      !profileFamily(p.profileId)
    ) {
      throw new HttpError(400, 'params.profileId must be one subscription profile id');
    }
    return { agentId, profileId: p.profileId };
  }
  if (type === 'model-auth-probe') {
    if (!PROBE_PROVIDERS.includes(p.provider))
      throw new HttpError(400, `params.provider must be one of ${PROBE_PROVIDERS.join(', ')}`);
    const agentId = agentIdOf(p.agentId, { required: false });
    return agentId ? { provider: p.provider, agentId } : { provider: p.provider };
  }
  throw new HttpError(400, `${type} is not a model-auth directive`);
}

function profileFamily(profileId) {
  const prefix = String(profileId).slice(0, String(profileId).indexOf(':')).toLowerCase();
  for (const f of LOGOUT_PROVIDERS) if (prefix === f || prefix.startsWith(`${f}-`)) return f;
  return null;
}

/** Optional profileIds: omitted means every removable profile. Present means only those, each belonging to provider. */
function logoutProfileIds(raw, provider) {
  if (raw == null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LOGOUT_PROFILES) {
    throw new HttpError(
      400,
      `params.profileIds must be 1-${MAX_LOGOUT_PROFILES} profile ids for that provider`,
    );
  }
  const ids = [];
  const seen = new Set();
  for (const id of raw) {
    if (
      typeof id !== 'string' ||
      !PROFILE_ID_RE.test(id) ||
      profileFamily(id) !== provider ||
      seen.has(id)
    ) {
      throw new HttpError(400, 'params.profileIds must be profile ids for that provider');
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** The provider a model-auth directive is about (for audit and the Pulse table), or null for refresh. */
export function providerOf(directive) {
  const p = directive?.params || {};
  if (p.authChoice && AUTH_CHOICES[p.authChoice]) return AUTH_CHOICES[p.authChoice];
  if (LOGOUT_PROVIDERS.includes(p.provider)) return p.provider;
  if (typeof p.profileId === 'string') return profileFamily(p.profileId);
  return null;
}

function isoOf(v, what) {
  if (v == null || v === '') return null;
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new HttpError(400, `${what} must be an ISO-8601 timestamp`);
  return new Date(ms).toISOString();
}

/** Epoch ms or ISO string in, ISO string out (health timestamps come from the gateway as ms). */
function timeOf(v, what) {
  if (v == null || v === '') return null;
  return isoOf(v, what);
}

function shortString(v, what, max) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw new HttpError(400, `${what} must be a string`);
  const s = v.trim();
  if (s.length > max) throw new HttpError(400, `${what} is at most ${max} characters`);
  return s || null;
}

function hostAllowed(host, allowed) {
  const h = host.toLowerCase();
  return allowed.some((a) => h === a || h.endsWith(`.${a}`));
}

/**
 * Validate a progress post: `{progress:{stage, verificationUrl?, userCode?, expiresAt?, message?}}`, at most 4 KB.
 * Returns the normalised progress object (unknown keys dropped).
 */
export function validateProgressInput(
  body,
  { verificationHosts = DEFAULT_VERIFICATION_HOSTS } = {},
) {
  if (JSON.stringify(body ?? {}).length > MAX_PROGRESS_BYTES)
    throw new HttpError(413, `progress body is at most ${MAX_PROGRESS_BYTES} bytes`);
  const p = body?.progress;
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'progress object required');
  if (!PROGRESS_STAGES.includes(p.stage))
    throw new HttpError(400, `progress.stage must be one of ${PROGRESS_STAGES.join(', ')}`);
  const out = { stage: p.stage };
  if (p.verificationUrl != null && p.verificationUrl !== '') {
    let u;
    try {
      u = new URL(String(p.verificationUrl));
    } catch {
      throw new HttpError(400, 'progress.verificationUrl must be a URL');
    }
    if (
      String(p.verificationUrl).length > 2048 ||
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      !hostAllowed(u.hostname, verificationHosts)
    ) {
      throw new HttpError(
        400,
        `progress.verificationUrl must be https on ${verificationHosts.join(', ')}`,
      );
    }
    out.verificationUrl = u.toString();
  }
  if (p.userCode != null && p.userCode !== '') {
    if (typeof p.userCode !== 'string' || !CODE_RE.test(p.userCode.trim()))
      throw new HttpError(400, 'progress.userCode must be 4-32 letters, digits or dashes');
    out.userCode = p.userCode.trim();
  }
  const expiresAt = isoOf(p.expiresAt, 'progress.expiresAt');
  if (expiresAt) out.expiresAt = expiresAt;
  const message = shortString(p.message, 'progress.message', 500);
  if (message) out.message = message;
  return out;
}

/** Validate a one-time OAuth confirmation code pasted by a hub-admin human (4-256 non-whitespace chars). */
export function validateAuthCodeInput(body) {
  const b = plainObject(body, 'body');
  if (typeof b.code !== 'string') throw new HttpError(400, 'code must be a string');
  const code = b.code.trim();
  if (!AUTH_CODE_RE.test(code)) {
    throw new HttpError(400, 'code must be 4-256 non-whitespace characters');
  }
  return { code };
}

/** Validate an ordered unique subset of `['cursor', 'claude', 'codex']`. */
export function validateFailoverOrder(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ASSISTANT_PROVIDERS.length) {
    throw new HttpError(
      400,
      `failoverOrder must be a non-empty ordered subset of ${ASSISTANT_PROVIDERS.join(', ')}`,
    );
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !ASSISTANT_PROVIDERS.includes(item) || seen.has(item)) {
      throw new HttpError(
        400,
        `failoverOrder must be a unique subset of ${ASSISTANT_PROVIDERS.join(', ')}`,
      );
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Validate an ordered unique subset of gateway subscription providers `['xai', 'openai']`, normalized to full order. */
export function validateGatewayFailoverOrder(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > GATEWAY_PROVIDERS.length) {
    throw new HttpError(
      400,
      `failoverOrder must be a non-empty ordered subset of ${GATEWAY_PROVIDERS.join(', ')}`,
    );
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !GATEWAY_PROVIDERS.includes(item) || seen.has(item)) {
      throw new HttpError(
        400,
        `failoverOrder must be a unique subset of ${GATEWAY_PROVIDERS.join(', ')}`,
      );
    }
    seen.add(item);
    out.push(item);
  }
  for (const p of DEFAULT_GATEWAY_FAILOVER_ORDER) {
    if (!seen.has(p)) out.push(p);
  }
  return out;
}

/** Normalise an assistant provider id (`openai` / `openai-codex` -> `codex`, `agy` / `google-antigravity` -> `antigravity`). */
export function normalizeAssistantProvider(raw) {
  const p = String(raw || '')
    .trim()
    .toLowerCase();
  if (ASSISTANT_PROVIDERS.includes(p)) return p;
  if (p === 'openai' || p === 'openai-codex') return 'codex';
  if (p === 'agy' || p === 'google-antigravity') return 'antigravity';
  return null;
}

/** Drop the device code and verification link from a progress object. */
export function stripProgressSecrets(progress) {
  if (!progress || typeof progress !== 'object') return progress ?? null;
  const out = { ...progress };
  for (const k of SECRET_KEYS) delete out[k];
  return out;
}

function progressExpired(progress, nowMs) {
  const exp = progress?.expiresAt ? Date.parse(progress.expiresAt) : NaN;
  return Number.isFinite(exp) && exp <= nowMs;
}

/**
 * Directive record as read: for a model-auth directive the code and link are dropped once terminal or expired.
 * The account email stays: the readers are hub principals or the tenant whose own account it is (MS04b).
 */
export function sanitizeDirective(d, { terminal, nowMs = Date.now() } = {}) {
  if (!d || !isModelAuthType(d.type)) return d;
  const out = { ...d };
  if (isHubAssistantSlug(out.slug)) out.transport = 'pull';
  if (out.progress && (terminal?.has(out.status) || progressExpired(out.progress, nowMs)))
    out.progress = stripProgressSecrets(out.progress);
  return out;
}

/**
 * Result of a `model-auth-probe` directive (plan §4): `{provider, outcome, at?, latencyMs?, reason?}` plus the
 * bounded failure detail `code`/`cancelled`. A probe result keeps only these fields — never the account email, a
 * URL or free text: the outcome and `reason` classify the failure, so unlike a login result there is no `error` and
 * no `accountEmail` to keep. Detected by the presence of `outcome`; the other model-auth results never carry one.
 */
function sanitizeProbeResult(r) {
  const out = {};
  if (typeof r.provider === 'string' && PROVIDER_RE.test(r.provider)) out.provider = r.provider;
  if (typeof r.outcome === 'string' && PROBE_OUTCOME_RE.test(r.outcome)) out.outcome = r.outcome;
  if (r.at != null) {
    try {
      const at = isoOf(r.at, 'result.at');
      if (at) out.at = at;
    } catch {
      /* dropped */
    }
  }
  if (
    typeof r.latencyMs === 'number' &&
    Number.isInteger(r.latencyMs) &&
    r.latencyMs >= 0 &&
    r.latencyMs <= Number.MAX_SAFE_INTEGER
  )
    out.latencyMs = r.latencyMs;
  if (typeof r.reason === 'string' && REASON_RE.test(r.reason)) out.reason = r.reason;
  if (typeof r.code === 'string' && REASON_RE.test(r.code)) out.code = r.code;
  if (r.cancelled === true) out.cancelled = true;
  return out;
}

/**
 * Result of a model-auth directive, kept to known fields so a token can never be stored:
 * `{provider, status, expiresAt?, accountEmail?}` plus failure detail (`error`, `code`, `cancelled`).
 * A probe result (one carrying `outcome`) keeps only its scrubbed probe fields (sanitizeProbeResult).
 */
export function sanitizeModelAuthResult(result) {
  const r = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  if (r.outcome !== undefined) return sanitizeProbeResult(r);
  const out = {};
  if (typeof r.provider === 'string' && PROVIDER_RE.test(r.provider)) out.provider = r.provider;
  if (typeof r.status === 'string' && PROVIDER_STATUSES.includes(r.status)) out.status = r.status;
  if (r.expiresAt != null) {
    try {
      const iso = isoOf(r.expiresAt, 'result.expiresAt');
      if (iso) out.expiresAt = iso;
    } catch {
      /* dropped */
    }
  }
  if (
    typeof r.accountEmail === 'string' &&
    r.accountEmail.length <= 254 &&
    /^[^\s@]+@[^\s@]+$/.test(r.accountEmail)
  )
    out.accountEmail = r.accountEmail;
  if (typeof r.code === 'string' && REASON_RE.test(r.code)) out.code = r.code;
  if (typeof r.error === 'string' && r.error.trim()) out.error = r.error.trim().slice(0, 300);
  if (typeof r.message === 'string' && r.message.trim())
    out.message = r.message.trim().slice(0, 300);
  if (r.cancelled === true) out.cancelled = true;
  return out;
}

/** Audit-safe projection of a model-auth result: no email, no free text. A probe adds outcome/latency only. */
export function auditResult(result) {
  const r = sanitizeModelAuthResult(result);
  const out = {};
  for (const k of [
    'provider',
    'status',
    'expiresAt',
    'code',
    'cancelled',
    'outcome',
    'at',
    'latencyMs',
    'reason',
  ])
    if (r[k] !== undefined) out[k] = r[k];
  return out;
}

// ---------------------------------------------------------------------------
// Status store

function nonNegativeInt(v, what) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > Number.MAX_SAFE_INTEGER)
    throw new HttpError(400, `${what} must be a non-negative integer`);
  return v;
}

function tokenRow(row, what) {
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new HttpError(400, `${what} must be an object`);
  if (typeof row.agentId !== 'string' || !AGENT_ID_RE.test(row.agentId))
    throw new HttpError(400, `${what}.agentId must match ^[a-z0-9][a-z0-9_-]{0,63}$`);
  return {
    agentId: row.agentId,
    prompt: nonNegativeInt(row.prompt, `${what}.prompt`),
    completion: nonNegativeInt(row.completion, `${what}.completion`),
    total: nonNegativeInt(row.total, `${what}.total`),
  };
}

function primitiveRecord(v, what, { maxKeys = 16 } = {}) {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new HttpError(400, `${what} must be an object`);
  const keys = Object.keys(v);
  if (keys.length > maxKeys) throw new HttpError(400, `${what} has more than ${maxKeys} keys`);
  const out = {};
  for (const k of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k))
      throw new HttpError(400, `${what}.${k} is not a valid key`);
    const x = v[k];
    if (x == null) continue;
    if (typeof x === 'number' || typeof x === 'boolean') out[k] = x;
    else if (typeof x === 'string') out[k] = x.slice(0, 200);
    else throw new HttpError(400, `${what}.${k} must be a string, number or boolean`);
  }
  return out;
}

/**
 * A picker model list (C90.1): `{ids:[ref…], readAt?}` (at most 64 unique `<family>/<id>` refs) or
 * `{error:<reason>}` when the sidecar could not read it. Undefined when absent.
 */
function modelListOf(v, where, { isAssistant = false } = {}) {
  if (v == null) return undefined;
  if (isAssistant && Array.isArray(v)) {
    if (v.length > MAX_MODEL_IDS)
      throw new HttpError(400, `${where} must be a list of at most ${MAX_MODEL_IDS} model ids`);
    const ids = [];
    for (const id of v) {
      if (typeof id !== 'string' || !ASSISTANT_MODEL_ID_RE.test(id))
        throw new HttpError(400, `${where} must contain valid model ids`);
      if (!ids.includes(id)) ids.push(id);
    }
    return { ids };
  }
  if (typeof v !== 'object' || Array.isArray(v))
    throw new HttpError(400, `${where} must be an object`);
  if (v.error != null && v.error !== '') {
    if (typeof v.error !== 'string' || !REASON_RE.test(v.error))
      throw new HttpError(400, `${where}.error is malformed`);
    return { error: v.error };
  }
  if (!Array.isArray(v.ids) || v.ids.length > MAX_MODEL_IDS)
    throw new HttpError(400, `${where}.ids must be a list of at most ${MAX_MODEL_IDS} model refs`);
  const idRe = isAssistant ? ASSISTANT_MODEL_ID_RE : MODEL_REF_RE;
  const ids = [];
  for (const id of v.ids) {
    if (typeof id !== 'string' || !idRe.test(id))
      throw new HttpError(
        400,
        isAssistant
          ? `${where}.ids must contain valid model ids`
          : `${where}.ids must be <provider>/<id> refs`,
      );
    if (!ids.includes(id)) ids.push(id);
  }
  const out = { ids };
  const readAt = timeOf(v.readAt, `${where}.readAt`);
  if (readAt) out.readAt = readAt;
  return out;
}

function validateProvider(p, where, { isAssistant = false } = {}) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, `${where} must be an object`);
  if (typeof p.provider !== 'string' || !PROVIDER_RE.test(p.provider))
    throw new HttpError(400, `${where}.provider is required`);
  const allowedStatuses = isAssistant ? ASSISTANT_STATUSES : PROVIDER_STATUSES;
  if (!allowedStatuses.includes(p.status))
    throw new HttpError(400, `${where}.status must be one of ${allowedStatuses.join(', ')}`);
  const out = { provider: p.provider, status: p.status };
  const models = modelListOf(p.models, `${where}.models`, { isAssistant });
  if (models) out.models = models;
  const gatewayModels = modelListOf(p.gatewayModels, `${where}.gatewayModels`, { isAssistant });
  if (gatewayModels) out.gatewayModels = gatewayModels;
  if (p.defaultModel != null && p.defaultModel !== '') {
    const modelRe = isAssistant ? ASSISTANT_MODEL_ID_RE : MODEL_REF_RE;
    if (typeof p.defaultModel !== 'string' || !modelRe.test(p.defaultModel))
      throw new HttpError(
        400,
        isAssistant
          ? `${where}.defaultModel must match ${ASSISTANT_MODEL_ID_RE}`
          : `${where}.defaultModel must be a <provider>/<id> ref`,
      );
    out.defaultModel = p.defaultModel;
  }
  if (p.priority != null) {
    if (!Number.isInteger(p.priority) || p.priority < 1 || p.priority > 64)
      throw new HttpError(400, `${where}.priority must be an integer between 1 and 64`);
    out.priority = p.priority;
  }
  if (p.reasonCode != null && p.reasonCode !== '') {
    if (typeof p.reasonCode !== 'string' || !REASON_RE.test(p.reasonCode))
      throw new HttpError(400, `${where}.reasonCode is malformed`);
    out.reasonCode = p.reasonCode;
  }
  const expiresAt = timeOf(p.expiresAt, `${where}.expiresAt`);
  if (expiresAt) out.expiresAt = expiresAt;
  const health = {};
  if (p.health != null) {
    const h = plainObject(p.health, `${where}.health`);
    const cooldownUntil = timeOf(h.cooldownUntil, `${where}.health.cooldownUntil`);
    const disabledUntil = timeOf(h.disabledUntil, `${where}.health.disabledUntil`);
    if (cooldownUntil) health.cooldownUntil = cooldownUntil;
    if (disabledUntil) health.disabledUntil = disabledUntil;
    if (h.disabledReason != null && h.disabledReason !== '') {
      if (typeof h.disabledReason !== 'string' || !REASON_RE.test(h.disabledReason))
        throw new HttpError(400, `${where}.health.disabledReason is malformed`);
      health.disabledReason = h.disabledReason;
    }
  }
  if (isAssistant && p.cooldownUntil != null && p.cooldownUntil !== '') {
    const cooldownUntil = timeOf(p.cooldownUntil, `${where}.cooldownUntil`);
    if (cooldownUntil && !health.cooldownUntil) health.cooldownUntil = cooldownUntil;
  }
  if (Object.keys(health).length) out.health = health;
  if (p.accountEmail != null && p.accountEmail !== '') {
    if (
      typeof p.accountEmail !== 'string' ||
      p.accountEmail.length > 254 ||
      !/^[^\s@]+@[^\s@]+$/.test(p.accountEmail)
    )
      throw new HttpError(400, `${where}.accountEmail is malformed`);
    out.accountEmail = p.accountEmail;
  }
  if (isAssistant && p.quota != null) {
    out.quota = primitiveRecord(p.quota, `${where}.quota`);
  }
  if (p.usage != null) {
    const u = plainObject(p.usage, `${where}.usage`);
    const usage = {};
    const plan = shortString(u.plan, `${where}.usage.plan`, 80);
    if (plan) usage.plan = plan;
    if (u.windows != null) {
      if (!Array.isArray(u.windows) || u.windows.length > 12)
        throw new HttpError(400, `${where}.usage.windows must be a list of at most 12`);
      usage.windows = u.windows.map((w, i) => primitiveRecord(w, `${where}.usage.windows[${i}]`));
    }
    if (u.fallbacks != null)
      usage.fallbacks = nonNegativeInt(u.fallbacks, `${where}.usage.fallbacks`);
    if (u.exhausted === true) usage.exhausted = true;
    else if (u.exhausted != null && u.exhausted !== false)
      throw new HttpError(400, `${where}.usage.exhausted must be a boolean`);
    if (u.tokensByAgent != null) {
      if (!Array.isArray(u.tokensByAgent) || u.tokensByAgent.length > 32)
        throw new HttpError(400, `${where}.usage.tokensByAgent must be a list of at most 32`);
      usage.tokensByAgent = u.tokensByAgent.map((row, i) =>
        tokenRow(row, `${where}.usage.tokensByAgent[${i}]`),
      );
    }
    if (Object.keys(usage).length) out.usage = usage;
  }
  return out;
}

/**
 * Validate a status PUT (≤32 KB): `{reportedAt, agents:[{agentId, chain?, providers:[...]}], capabilities?, seats?}`.
 * Unknown keys are dropped at every level, so nothing but the documented fields is stored.
 */
export function validateStatusInput(body, { nowMs = Date.now(), target = null } = {}) {
  if (JSON.stringify(body ?? {}).length > MAX_STATUS_BYTES)
    throw new HttpError(413, `status body is at most ${MAX_STATUS_BYTES} bytes`);
  const reportedAt = isoOf(body?.reportedAt, 'reportedAt');
  if (!reportedAt) throw new HttpError(400, 'reportedAt is required');
  if (Date.parse(reportedAt) > nowMs + 5 * 60 * 1000)
    throw new HttpError(400, 'reportedAt is in the future');
  if (!Array.isArray(body.agents) || body.agents.length > 64)
    throw new HttpError(400, 'agents must be a list of at most 64');
  const isAssistant = isHubAssistantSlug(target);
  const seen = new Set();
  const agents = body.agents.map((a, i) => {
    const where = `agents[${i}]`;
    if (!a || typeof a !== 'object' || Array.isArray(a))
      throw new HttpError(400, `${where} must be an object`);
    if (typeof a.agentId !== 'string' || !AGENT_ID_RE.test(a.agentId))
      throw new HttpError(400, `${where}.agentId must match ^[a-z0-9][a-z0-9_-]{0,63}$`);
    if (seen.has(a.agentId)) throw new HttpError(400, `${where}.agentId ${a.agentId} is repeated`);
    seen.add(a.agentId);
    const out = { agentId: a.agentId };
    if (a.chain != null) {
      if (
        !Array.isArray(a.chain) ||
        a.chain.length > 32 ||
        !a.chain.every((m) => typeof m === 'string' && m.length > 0 && m.length <= 160)
      ) {
        throw new HttpError(400, `${where}.chain must be a list of at most 32 model refs`);
      }
      out.chain = [...a.chain];
    }
    if (!Array.isArray(a.providers) || a.providers.length > 16)
      throw new HttpError(400, `${where}.providers must be a list of at most 16`);
    out.providers = a.providers.map((p, j) =>
      validateProvider(p, `${where}.providers[${j}]`, { isAssistant }),
    );
    return out;
  });
  const out = { reportedAt, agents };
  if (body.failoverOrder != null) {
    out.failoverOrder = validateFailoverOrder(body.failoverOrder);
  }
  // Absent on an older sidecar and on hub-assistant: stored as "not reported", never as "none".
  if (!isAssistant && body.capabilities != null)
    out.capabilities = validateCapabilities(body.capabilities);
  if (!isAssistant && body.seats != null) out.seats = validateSeats(body.seats);
  return out;
}

/**
 * Derived per-provider state (contract MS01):
 *   signin-required  status expired|missing|signin-required, or health.disabledReason auth_permanent|auth
 *   cooldown         status cooldown, or cooldownUntil/disabledUntil in the future and reason billing|rate_limit
 *                    (a future cooldownUntil with no reason given counts as cooldown)
 *   expiring         status expiring
 *   ok               status ok|static
 *   unknown          anything else
 */
export function deriveState(p, nowMs = Date.now()) {
  const h = p?.health || {};
  const reason = h.disabledReason || p?.reasonCode || '';
  if (
    p?.status === 'expired' ||
    p?.status === 'missing' ||
    p?.status === 'signin-required' ||
    AUTH_REASONS.has(h.disabledReason)
  )
    return 'signin-required';
  if (p?.status === 'cooldown') return 'cooldown';
  const future = (t) => Boolean(t) && Date.parse(t) > nowMs;
  const cooling = future(h.cooldownUntil) || future(h.disabledUntil);
  if (cooling && (COOLDOWN_REASONS.has(reason) || (!reason && future(h.cooldownUntil))))
    return 'cooldown';
  if (p?.status === 'expiring') return 'expiring';
  if (p?.status === 'ok' || p?.status === 'static') return 'ok';
  return 'unknown';
}

function withStates(agents, nowMs) {
  return (agents || []).map((a) => ({
    ...a,
    providers: (a.providers || []).map((p) => ({ ...p, state: deriveState(p, nowMs) })),
  }));
}

/** `${agentId}/${provider}` -> derived state, for transition audit. */
export function stateMap(agents, nowMs = Date.now()) {
  const m = new Map();
  for (const a of agents || [])
    for (const p of a.providers || []) m.set(`${a.agentId}/${p.provider}`, deriveState(p, nowMs));
  return m;
}

/** Summary of the latest model-auth directive for the status read (no code or link once terminal or expired). */
function lastDirectiveView(d, { terminal, nowMs }) {
  if (!d) return null;
  const s = sanitizeDirective(d, { terminal, nowMs });
  const out = {
    id: s.id,
    type: s.type,
    status: s.status,
    provider: providerOf(s),
    agentId: s.params?.agentId ?? null,
    requester: s.requester,
    createdAt: s.createdAt,
    dispatchedAt: s.dispatchedAt ?? null,
    completedAt: s.completedAt ?? null,
  };
  if (s.progress) out.progress = s.progress;
  if (s.progressAt) out.progressAt = s.progressAt;
  if (s.result) out.result = s.result;
  return out;
}

// ---------------------------------------------------------------------------
// Subscription default-model picker (C90.1)

/** Keep only gateway subscription refs for the known roles. Anything else is inherit. */
export function normalizeRoleModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const role of ROLE_MODEL_IDS) {
    const ref = raw[role];
    if (typeof ref === 'string' && isGatewaySubscriptionRef(ref)) out[role] = ref;
  }
  return out;
}

function familySignedIn(agents, family, nowMs) {
  for (const agent of agents || []) {
    for (const provider of agent.providers || []) {
      if (familyOf(provider.provider) !== family) continue;
      const state = deriveState(provider, nowMs);
      if (state === 'ok' || state === 'expiring') return true;
    }
  }
  return false;
}

/**
 * Pins the sidecar and coding route may apply. A pin the healthy gateway no
 * longer serves is omitted so the seat or coding job inherits. A seat pin whose
 * family is signed out stays, so that seat keeps its LiteLLM tail.
 */
export function runtimeRoleModels(raw, agents, nowMs = Date.now()) {
  const stored = normalizeRoleModels(raw);
  const allowed = new Set(roleModelChoices(agents, nowMs).map((opt) => opt.id));
  const out = {};
  for (const [role, ref] of Object.entries(stored)) {
    if (allowed.has(ref)) {
      out[role] = ref;
      continue;
    }
    if (role === 'coding') continue;
    const family = ref.split('/')[0];
    if (!familySignedIn(agents, family, nowMs)) out[role] = ref;
  }
  return out;
}

/**
 * Models a role control may offer: submittable ids from each signed-in gateway
 * family. A LiteLLM name and a family the gateway cannot serve are omitted.
 */
export function roleModelChoices(agents, nowMs = Date.now()) {
  const options = [];
  for (const family of PICKER_FAMILIES) {
    const picker = pickerFor(agents, family, nowMs);
    if (!picker.readable) continue;
    for (const opt of picker.options) {
      if (!opt.submittable || !isGatewaySubscriptionRef(opt.id)) continue;
      if (options.some((item) => item.id === opt.id)) continue;
      options.push({ id: opt.id, family });
    }
  }
  return options;
}

/** `openai` | `xai` for a reported provider id (`openai-codex` -> openai), else null. */
export function familyOf(provider) {
  const p = String(provider || '').toLowerCase();
  for (const f of PICKER_FAMILIES) if (p === f || p.startsWith(`${f}-`)) return f;
  return null;
}

/**
 * The picker state for one family from a stored status report: the first signed-in provider entry of that family
 * (agent `main` first) that carries `models`. Mirrors Pulse's view (lib/model-auth.ts subscriptionModelPicker) so
 * the server enforces what the browser shows:
 *   readable  false when no entry has a readable list (control disabled, reason given);
 *   options   the subscription's ids plus the current default when absent; `submittable` only when the running
 *             gateway image lists the id (an unreadable gateway list makes nothing submittable).
 */
export function pickerFor(agents, family, nowMs = Date.now()) {
  const ordered = [...(agents || [])].sort((a, b) =>
    a.agentId === 'main' ? -1 : b.agentId === 'main' ? 1 : 0,
  );
  let entry = null;
  let fallback = null;
  let nonWorking = null;
  let nonWorkingState = null;
  for (const a of ordered) {
    for (const p of a.providers || []) {
      if (familyOf(p.provider) !== family) continue;
      const state = deriveState(p, nowMs);
      if (state !== 'ok' && state !== 'expiring') {
        if (!nonWorking) {
          nonWorking = p;
          nonWorkingState = state;
        }
        continue;
      }
      if (!p.models) continue;
      if (p.models.ids && !entry) entry = p;
      if (!fallback) fallback = p;
    }
  }
  const p = entry || fallback;
  if (!p) {
    if (nonWorking) {
      return {
        family,
        readable: false,
        reason: `no working ${family} subscription auth (state: ${nonWorkingState})`,
        current: nonWorking.defaultModel ?? null,
        options: [],
      };
    }
    return {
      family,
      readable: false,
      reason: 'no signed-in subscription has reported a model list',
      current: null,
      options: [],
    };
  }
  if (!p.models.ids)
    return {
      family,
      readable: false,
      reason: `the subscription model list could not be read (${p.models.error})`,
      current: p.defaultModel ?? null,
      options: [],
    };
  const known = p.gatewayModels?.ids ? new Set(p.gatewayModels.ids) : null;
  const current = p.defaultModel ?? null;
  const ids = [...p.models.ids];
  if (current && !ids.includes(current)) ids.push(current);
  const options = ids.map((id) => {
    const submittable = known ? known.has(id) : false;
    const reason = submittable
      ? null
      : known
        ? "not available on this workspace's gateway version yet"
        : 'the gateway model list could not be read, so this cannot be confirmed';
    return { id, current: id === current, submittable, ...(reason ? { reason } : {}) };
  });
  return { family, readable: true, reason: null, current, options };
}

/**
 * `spokes/<slug>/values.yaml` with `sidecar.modelAuthChain.<family>Model: <model>`: the existing line is replaced
 * (fleet.setPathScalar, comments kept); an absent key is added under `sidecar.modelAuthChain` (or that block is
 * created under a top-level `sidecar:`). No other byte changes.
 */
export function setSubscriptionModel(text, family, model) {
  const key = DEFAULT_MODEL_KEYS[family];
  if (!key) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
  if (!MODEL_REF_RE.test(model) || !model.startsWith(`${family}/`))
    throw new HttpError(400, `model must be a ${family}/<id> ref`);
  try {
    return setPathScalar(text, `sidecar.modelAuthChain.${key}`, model);
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 422 && /has no /.test(err.message))) throw err;
  }
  const lines = text.split('\n');
  const top = lines.findIndex((l) => /^sidecar:\s*(#.*)?$/.test(l));
  if (top < 0) {
    const tail = text.endsWith('\n') || text === '' ? '' : '\n';
    return `${text}${tail}sidecar:\n  modelAuthChain:\n    ${key}: ${model}\n`;
  }
  let end = lines.length;
  let block = -1;
  for (let i = top + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trim().startsWith('#')) continue;
    const indent = l.match(/^ */)[0].length;
    if (indent === 0) {
      end = i;
      break;
    }
    if (indent === 2 && /^ {2}modelAuthChain:\s*(#.*)?$/.test(l)) block = i;
    else if (indent === 2 && block >= 0) {
      end = i;
      break;
    }
  }
  if (block >= 0) lines.splice(block + 1, 0, `    ${key}: ${model}`);
  else lines.splice(end, 0, '  modelAuthChain:', `    ${key}: ${model}`);
  return lines.join('\n');
}

const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The only diff the hub Save may merge (Casey 2026-11-19): exactly one file, `path`, whose changed lines are only the
 * `sidecar.modelAuthChain.<family>Model` key line (plus the `sidecar:` / `modelAuthChain:` block lines
 * setSubscriptionModel adds when the key is absent), one of which sets the key to `model`. Any other file, any other
 * key, or no patch at all refuses the merge. Exported for the tests.
 */
export function assertOneKeyDiff(files, { path, family, model }) {
  const key = DEFAULT_MODEL_KEYS[family];
  if (!key) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
  if (!Array.isArray(files) || files.length !== 1 || files[0]?.filename !== path) {
    throw new HttpError(409, `refusing to merge: the pull request must change only ${path}`);
  }
  const changed = String(files[0].patch ?? '')
    .split('\n')
    .filter(
      (l) =>
        (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'),
    )
    .map((l) => l.replace(/\r$/, ''));
  if (!changed.length)
    throw new HttpError(409, 'refusing to merge: the pull request shows no readable diff');
  const keyLine = new RegExp(`^\\s*${reEsc(key)}\\s*:`);
  const blockLine = /^\s*(modelAuthChain|sidecar)\s*:(\s*#.*)?$/;
  for (const l of changed) {
    if (!keyLine.test(l.slice(1)) && !blockLine.test(l.slice(1))) {
      throw new HttpError(
        409,
        'refusing to merge: the pull request changes more than the one subscription model key',
      );
    }
  }
  const setsModel = new RegExp(`^\\s*${reEsc(key)}\\s*:\\s*${reEsc(model)}(\\s+#.*)?$`);
  if (!changed.some((l) => l.startsWith('+') && setsModel.test(l.slice(1)))) {
    throw new HttpError(409, `refusing to merge: the pull request does not set ${key} to ${model}`);
  }
  return true;
}

/**
 * The Save may merge the one model key, and, when a spoke's allowlist gained subscription hosts,
 * that egress file and nothing else.
 */
export function assertDefaultModelDiff(
  files,
  { path, family, model, egressPath = null, hosts = [] },
) {
  const list = Array.isArray(files) ? files : [];
  const allowed = new Set([path, ...(egressPath && hosts.length ? [egressPath] : [])]);
  const names = list.map((file) => file?.filename);
  if (
    !list.length ||
    names.some((name) => !allowed.has(name)) ||
    names.length !== new Set(names).size
  ) {
    throw new HttpError(
      409,
      `refusing to merge: the pull request must change only ${[...allowed].join(' and ')}`,
    );
  }
  assertOneKeyDiff(
    list.filter((file) => file?.filename === path),
    { path, family, model },
  );
  if (egressPath && hosts.length) {
    const egress = list.find((file) => file?.filename === egressPath);
    if (!egress)
      throw new HttpError(409, `refusing to merge: the pull request does not update ${egressPath}`);
    assertSubscriptionEgressDiff(egress, { path: egressPath, family, hosts });
  }
  return true;
}

const sameSha = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
const reviewsForHeadCommit = (reviews, headSha) => {
  const head = typeof headSha === 'string' ? headSha.trim() : '';
  if (!head || !Array.isArray(reviews)) return [];
  return reviews.filter((r) => {
    const commitId = typeof r?.commitId === 'string' ? r.commitId.trim() : '';
    return Boolean(commitId) && sameSha(commitId, head);
  });
};
// Bounded backoff when GitHub's PR head metadata briefly lags behind a branch ref update.
const DEFAULT_HEAD_SYNC_DELAYS_MS = Object.freeze([250, 500, 1000, 1500, 2000]);
const WAITING_SAVE_STATES = new Set(['pending-review', 'pending-checks', 'checks-not-started']);
const ACTIVE_PENDING_SAVE_STATES = new Set([
  'pending-review',
  'pending-checks',
  'checks-not-started',
  'queued',
]);
const RECOVERABLE_PENDING_SAVE_STATES = new Set([
  'failed-checks',
  'behind-base',
  'draft',
  'checks-unavailable',
]);
const TERMINAL_PENDING_SAVE_STATES = new Set(['not-merged', 'head-moved', 'expired', 'closed']);
const TOLERATED_OPTIONAL_CHECK_STATES = new Set(['skipped', 'neutral']);

export const CLASSIC_BRANCH_PROTECTION_FORBIDDEN_MESSAGE =
  'branch protection returned 403 because the fleet GitHub App lacks administration (read) permission; grant Administration: Read-only or set MODEL_SAVE_REQUIRED_CHECKS';

/**
 * Parse MODEL_SAVE_REQUIRED_CHECKS (comma-separated required status check names used only
 * when classic branch protection returns 403 due to missing administration permission while
 * branch rulesets are readable with no required checks). Trims whitespace, ignores empty
 * entries, deduplicates preserving order, and returns `[]` (treated as unset -> fail closed)
 * when empty or containing no check names.
 */
export function parseModelSaveRequiredChecks(raw) {
  if (raw == null) return [];
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    if (typeof part !== 'string') continue;
    const name = part.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function normalizeChecksForSaveDecision(checks, requiredContexts = []) {
  if (!checks || typeof checks !== 'object' || Array.isArray(checks)) return null;
  const required = Array.isArray(requiredContexts)
    ? requiredContexts.filter((name) => typeof name === 'string' && name)
    : [];
  if (Array.isArray(checks.outcomes)) {
    if (!required.length) {
      const outcomes = checks.outcomes.map((o) => {
        if (
          o &&
          typeof o === 'object' &&
          !Array.isArray(o) &&
          typeof o.name === 'string' &&
          o.name &&
          o.name !== INDEPENDENT_REVIEW_CONTEXT &&
          TOLERATED_OPTIONAL_CHECK_STATES.has(o.state)
        ) {
          return { ...o, state: 'success' };
        }
        return o;
      });
      return { ...checks, required: [], outcomes };
    }
    return { ...checks, required };
  }
  if (!required.length) {
    return { ...checks, required: [] };
  }
  const names = Array.isArray(checks.names) ? checks.names : null;
  if (!checks.total || !names || required.some((ctx) => !names.includes(ctx))) {
    return { ...checks, required };
  }
  return { ...checks, required: [] };
}

function pendingReasonFor(decision, checks, requiredContexts = []) {
  if (decision.state === 'pending-review') {
    const names = decision.outstanding.length ? decision.outstanding : [INDEPENDENT_REVIEW_CONTEXT];
    const hasPending =
      (checks?.pending ?? 0) > 0 ||
      (Array.isArray(checks?.outcomes) && checks.outcomes.some((o) => o?.state === 'pending'));
    return hasPending
      ? `checks are still pending on the head commit (${names.slice(0, 5).join(', ')})`
      : `waiting for required checks on the head commit (${names.slice(0, 5).join(', ')})`;
  }
  if (decision.state === 'pending-checks') {
    const names = decision.outstanding.length
      ? decision.outstanding
      : Array.isArray(checks?.names)
        ? checks.names
        : [];
    return `checks are still pending on the head commit${names.length ? ` (${names.slice(0, 5).join(', ')})` : ''}`;
  }
  if (decision.state === 'checks-not-started') {
    const names = decision.outstanding.length ? decision.outstanding : requiredContexts;
    return `waiting for checks to start on the head commit${names.length ? ` (${names.slice(0, 5).join(', ')})` : ''}`;
  }
  if (decision.state === 'checks-unavailable') {
    if (checks?.unavailable) {
      return typeof checks.unavailable === 'string' && checks.unavailable.trim()
        ? `CI is unavailable (${checks.unavailable})`
        : 'commit checks are unavailable on the head commit';
    }
    if (decision.outstanding.length) {
      return `required checks did not conclude success on the head commit (${decision.outstanding.slice(0, 5).join(', ')})`;
    }
    return 'required checks could not be read on the head commit';
  }
  return decision.reason || null;
}

function reportedDefaultModelForAgents(agents, family, nowMs = Date.now()) {
  return pickerFor(agents, family, nowMs).current ?? null;
}

function cleanLoginList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    const login = typeof entry === 'string' ? entry.trim() : '';
    if (login && !seen.has(login)) {
      seen.add(login);
      out.push(login);
    }
  }
  return out;
}

function isAwaitingApprovalRefusal(
  err,
  { mergeClass, hubAgentMergeClasses = [], reviewerLogins = [], humanLogins = [] },
) {
  if (!(err instanceof HttpError) || err.status !== 403) return false;
  if (mergeClass !== 'a' && mergeClass !== 'green') return false;
  if (hubAgentMergeClasses.includes(mergeClass)) return false;
  if (!reviewerLogins.length && !humanLogins.length) return false;
  return /needs an approving review/.test(err.message);
}

const PENDING_SAVE_SELECT_COLS = `slug, family, target, requested_model AS "requestedModel", from_model AS "fromModel", path, key, egress_path AS "egressPath", egress_hosts AS "egressHosts", pr_number AS "prNumber", pr_url AS "prUrl", pr_branch AS "prBranch", pr_sha AS "prSha", state, outstanding, reason, merged, merge_sha AS "mergeSha", reconciled, actor, seats, unchanged, attempts, next_attempt_at AS "nextAttemptAt", created_at AS "createdAt", updated_at AS "updatedAt"`;

/** Picker state for one hub-assistant provider from the stored report + persisted defaultModel. */
export function assistantPickerFor(agents, provider, savedDefault = null) {
  const ordered = [...(agents || [])].sort((a, b) =>
    a.agentId === 'main' ? -1 : b.agentId === 'main' ? 1 : 0,
  );
  let entry = null;
  let fallback = null;
  for (const a of ordered) {
    for (const p of a.providers || []) {
      if (normalizeAssistantProvider(p.provider) !== provider) continue;
      if (!p.models && p.defaultModel == null && !fallback) fallback = p;
      if (!p.models) continue;
      if (p.models.ids && !entry) entry = p;
      if (!fallback) fallback = p;
    }
  }
  const p = entry || fallback;
  const current = savedDefault ?? p?.defaultModel ?? null;
  if (!p?.models)
    return {
      family: provider,
      provider,
      readable: false,
      reason: 'no signed-in subscription has reported a model list',
      current,
      options: [],
    };
  if (!p.models.ids)
    return {
      family: provider,
      provider,
      readable: false,
      reason: `the subscription model list could not be read (${p.models.error})`,
      current,
      options: [],
    };
  const ids = [...p.models.ids];
  if (current && !ids.includes(current)) ids.push(current);
  const options = ids.map((id) => ({ id, current: id === current, submittable: true }));
  return { family: provider, provider, readable: true, reason: null, current, options };
}

export class ModelAuthStatus {
  // `github` + `fleet` ({repo, base}): the fleet PR opener for the picker (C90.1) and the Save (Casey 2026-11-19);
  // absent = 503 on propose and on save. `mergeWaitSeconds`/`mergePollSeconds`/`sleep` bound the Save's wait for
  // the pull request's checks (the same inline wait as a site promotion).
  constructor({
    pool,
    audit,
    directives = null,
    tenants = null,
    github = null,
    reviewerGithub = null,
    mergeReviewerLogins = [],
    mergeHumanLogins = [],
    fleet = null,
    hubSlug,
    now = () => Date.now(),
    mergeWaitSeconds = 300,
    mergePollSeconds = 5,
    saveResponseBudgetMs = SAVE_RESPONSE_BUDGET_MS,
    backgroundPollSeconds = 15,
    pendingSaveTtlMs = 24 * 60 * 60 * 1000,
    recoverableSaveTtlMs = 6 * 60 * 60 * 1000,
    headSyncDelaysMs = DEFAULT_HEAD_SYNC_DELAYS_MS,
    sleep = null,
    log = defaultLog,
    spokeWrites = true,
    saveRequiredChecks = [],
    expectIndependentReview = false,
    codingHarness = '',
    coderCommand = '',
    runnerModel = 'coder',
    spokeCoding = null,
    codingGateway = null,
  }) {
    // `spokeWrites`: false once the hub manages subscriptions for this deployment. A tenant token may
    // then no longer start a sign-in, a sign-out, a cooldown clear or a default-model proposal for its own slug.
    this.spokeWrites = spokeWrites !== false;
    this.saveRequiredChecks = Object.freeze(parseModelSaveRequiredChecks(saveRequiredChecks));
    this.expectIndependentReview = Boolean(expectIndependentReview);
    // Same harness, runner model, and transport claim uses. Empty is unsupported.
    this.codingHarness = effectiveCodingHarness({ harness: codingHarness, coderCommand });
    this.runnerModel = String(runnerModel || 'coder');
    this.spokeCoding = spokeCoding;
    this.codingGateway = codingGateway;
    this.pool = pool;
    this.audit = audit;
    this.directives = directives;
    this.tenants = tenants;
    this.github = github;
    this.reviewerGithub = reviewerGithub;
    this.mergeReviewerLogins = cleanLoginList(mergeReviewerLogins);
    this.mergeHumanLogins = cleanLoginList(mergeHumanLogins);
    this.fleetCfg = fleet;
    // Management still defaults a missing slug to hub. Transport does not:
    // a missing topology fails closed instead of being treated as the hub.
    this.codingHubSlug = typeof hubSlug === 'string' ? hubSlug.trim() : '';
    this.hubSlug = this.codingHubSlug || 'hub';
    this.hubAgentsValuesPath = fleet?.hubAgentsValuesPath || HUB_AGENTS_VALUES_PATH;
    this.now = now;
    this.mergeWaitSeconds = Math.max(0, Number(mergeWaitSeconds) || 0);
    this.mergePollSeconds = Math.max(1, Number(mergePollSeconds) || 5);
    this.saveResponseBudgetMs = Math.max(0, Number(saveResponseBudgetMs) || 0);
    this.backgroundPollSeconds = Math.max(1, Number(backgroundPollSeconds) || 15);
    this.pendingSaveTtlMs = Math.max(0, Number(pendingSaveTtlMs) || 0);
    this.recoverableSaveTtlMs = Math.max(0, Number(recoverableSaveTtlMs) || 0);
    this.log = log || defaultLog;
    this.headSyncDelaysMs = Array.isArray(headSyncDelaysMs)
      ? headSyncDelaysMs.map((d) => Math.max(0, Number(d) || 0))
      : [...DEFAULT_HEAD_SYNC_DELAYS_MS];
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this._saveLocks = new Map();
    this._reconciling = new Set();
  }

  _withSaveLock(slug, family, fn) {
    const key = `${slug}/${family}`;
    const prev = this._saveLocks.get(key) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run
      .catch(() => {})
      .finally(() => {
        if (this._saveLocks.get(key) === tail) this._saveLocks.delete(key);
      });
    this._saveLocks.set(key, tail);
    return run;
  }

  /** `GET /api/tenants/:slug/model-auth/pickers`: the picker state per family, from the stored report. */
  async pickers(slug) {
    const row = await this.row(slug);
    if (isHubAssistantSlug(slug)) {
      const prefs = await this.getAssistantPrefs();
      return {
        slug,
        transport: 'pull',
        failoverOrder: prefs.persisted
          ? prefs.failoverOrder
          : row?.failoverOrder || prefs.failoverOrder,
        defaultModels: prefs.defaultModels,
        pickers: ASSISTANT_PROVIDERS.map((p) =>
          assistantPickerFor(row?.agents, p, prefs.defaultModels[p] ?? null),
        ),
      };
    }
    const nowMs = this.now();
    const pendingRows = await this.pendingSavesForSlug(slug);
    const pendingSaves = await this.buildPendingSavesMap(slug, row?.agents, pendingRows, nowMs);
    return {
      slug,
      pickers: PICKER_FAMILIES.map((f) => ({
        ...pickerFor(row?.agents, f, nowMs),
        ...(pendingSaves[f] ? { pendingSave: pendingSaves[f] } : {}),
      })),
      seats: seatSummary(row?.agents, row?.seats),
      ...(Object.keys(pendingSaves).length ? { pendingSaves } : {}),
    };
  }

  /** Who manages this target's subscriptions: `spoke` (its own Pulse may write) or `hub` (Hub Pulse only). */
  management(slug) {
    return this.spokeWrites || isHubAssistantSlug(slug) || slug === this.hubSlug ? 'spoke' : 'hub';
  }

  /** 403 for a tenant token's subscription write once the hub manages subscriptions. Reads and refresh stay. */
  assertSpokeWrite(principal, slug) {
    if (principal?.kind === 'tenant' && this.management(slug) === 'hub')
      throw new HttpError(403, SPOKE_WRITES_OFF);
  }

  /**
   * `GET /api/tenants/:slug/model-auth/connect?family=`: what a hub admin needs before asking a
   * subscription owner to authorize. From the last status report: whether the gateway image can serve the family
   * (`supported`; null when the sidecar predates the report), the connection state, the live egress probe, and the
   * seats that would take the default. From the fleet repository, for a spoke: which subscription hosts its
   * allowlist still lacks. `egress.state` is
   *   ok               every probed host answered through the proxy
   *   blocked          the proxy refuses a host, or the fleet allowlist lacks one and nothing was probed
   *   rollout-pending  the proxy still refuses a host, but the fleet allowlist already lists them all
   *   unreachable      the proxy admits the hosts and could not reach one
   *   unknown          nothing was probed and the fleet allowlist covers the hosts (or says nothing)
   * `ready` is false for blocked and rollout-pending, when the image cannot serve the family, and when the report
   * is stale or absent: an old probe proves nothing, and a sign-in needs a sidecar that answers anyway.
   */
  async connectPreflight(slug, query) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(400, 'hub-assistant sign-ins have no gateway preflight');
    const family = PICKER_FAMILIES.includes(query?.family) ? query.family : null;
    if (!family) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
    const target = slug === this.hubSlug ? 'hub' : 'spoke';
    const nowMs = this.now();
    const row = await this.row(slug);
    const reportedAt = row?.reportedAt ? new Date(row.reportedAt).toISOString() : null;
    const caps = Array.isArray(row?.capabilities) ? row.capabilities : null;
    const cap = caps?.find((c) => c.family === family) ?? null;
    const gap = subscriptionAuthGap(row?.agents, family, nowMs);
    const live = cap?.egress ?? null;
    const refused = live
      ? live.hosts.filter((h) => !h.ok && h.reason === 'denied').map((h) => h.host)
      : [];
    const failing = live
      ? live.hosts.filter((h) => !h.ok && h.reason !== 'denied').map((h) => h.host)
      : [];
    const requiredHosts = SUBSCRIPTION_PROBE_HOSTS[family] || [];
    const probedHosts = live
      ? new Set(live.hosts.map((h) => normalizeEgressHost(h.host)).filter(Boolean))
      : null;
    const liveCoversAll =
      Boolean(live) &&
      (requiredHosts.length === 0 || requiredHosts.every((h) => probedHosts.has(h)));
    // Prefer a complete live egress probe when one exists and admitted every host; fall back to
    // the spoke allowlist file only when no complete live probe exists or the proxy refused a host.
    const needsFleetCheck =
      target === 'spoke' &&
      Boolean(this.github && this.fleetCfg?.repo) &&
      (!live || refused.length > 0 || !liveCoversAll);
    let fleet = null;
    if (needsFleetCheck) {
      const path = egressAllowlistPath(slug);
      try {
        const existing = await this.github.getFile(this.fleetCfg.repo, path, this.fleetCfg.base);
        const missing = missingSubscriptionEgress(existing?.text ?? '', family);
        fleet = {
          path,
          missing,
          exists: Boolean(String(existing?.text || '').trim()),
        };
      } catch {
        fleet = { path, missing: null, exists: null };
      }
    }
    const fleetLacks = Array.isArray(fleet?.missing) && fleet.missing.length > 0;
    const fleetComplete = Array.isArray(fleet?.missing) && fleet.missing.length === 0;
    let state;
    if (refused.length) state = fleetComplete ? 'rollout-pending' : 'blocked';
    else if (live && !liveCoversAll && fleetLacks) state = 'blocked';
    else if (failing.length) state = 'unreachable';
    else if (live && liveCoversAll) state = 'ok';
    else if (!live && fleetLacks) state = 'blocked';
    else state = 'unknown';
    const supported = caps ? Boolean(cap) : null;
    const agents = (row?.agents || []).map((a) => a.agentId);
    const stale = !reportedAt || nowMs - Date.parse(reportedAt) > STALE_AFTER_MS;
    return {
      slug,
      family,
      target,
      supported,
      connection: gap === null ? 'connected' : gap === 'missing' ? 'not-connected' : gap,
      // Spoke sign-ins go to the shared auth store of the default seat.
      agentId: agents.includes('main') || !agents.length ? 'main' : agents[0],
      reportedAt,
      stale,
      egress: {
        state,
        required: subscriptionEgressHosts(family),
        live,
        refused,
        failing,
        fleet,
        // True when the spoke supports the family but sent no live egress probe (older chart without AXLE_EGRESS_PROXY_URL).
        probeUnavailable: target === 'spoke' && supported === true && !live,
        // A scoped change can be offered only when egress is blocked and the spoke allowlist lacks a host.
        changeAvailable: state === 'blocked' && fleetLacks,
      },
      seats: seatSummary(row?.agents, row?.seats),
      management: this.management(slug),
      ready: !stale && supported !== false && state !== 'blocked' && state !== 'rollout-pending',
    };
  }

  /**
   * `POST /api/tenants/:slug/model-auth/egress` `{family}`: the scoped fleet change a hub admin
   * approves in the Connect dialog. One non-draft pull request that adds only this family's subscription host class
   * to `spokes/<slug>/egress-allowlist.yaml`, verified to be exactly that, then merged when its checks are green
   * under the fleet's hubAgent.mergeWhenGreen grant (the same gate as the default-model Save). Nothing is synced or
   * restarted from here: the spoke's egress proxy picks the allowlist up on its normal sync, and the next status
   * report carries the new probe. A spoke whose allowlist already lists the hosts is refused, and so is the hub.
   */
  async saveSubscriptionEgress(slug, body, principal) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(400, 'hub-assistant has no spoke egress allowlist');
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const family = PICKER_FAMILIES.includes(b.family) ? b.family : null;
    if (!family) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
    if (slug === this.hubSlug)
      throw new HttpError(409, `the hub gateway ${slug} has no spoke egress allowlist to change`);
    if (!this.github || !this.fleetCfg?.repo)
      throw new HttpError(503, 'fleet pull requests are not configured');
    const repo = this.fleetCfg.repo;
    const path = egressAllowlistPath(slug);
    const existing = await this.github.getFile(repo, path, this.fleetCfg.base);
    const ensured = ensureSubscriptionEgress(existing?.text ?? '', family);
    if (!ensured.added.length)
      throw new HttpError(
        409,
        `${path} already lists the ${family} subscription hosts; if the spoke still refuses them, the change has not rolled out yet`,
      );
    const created = !String(existing?.text || '').trim();
    const title = `model-auth(spoke ${slug}): allow ${family} subscription hosts`;
    const prBody = [
      'Subscription egress for a first sign-in (hub Pulse -> Models & Subscriptions -> Connect).',
      '',
      `Target: spoke gateway (\`${slug}\`). This pull request changes only \`${path}\`.`,
      '',
      `Adds the \`${SUBSCRIPTION_EGRESS_CLASS[family]}\` host class: ${ensured.added.join(', ')}.`,
      'These are hosts the hub already allows for this provider. No credential is copied, and no model is changed.',
      ...(created
        ? [
            '',
            'The allowlist file was absent, so this pull request creates it. Confirm it does not drop host classes that belong in this file.',
          ]
        : []),
      '',
      'A hub admin approved this change in Hub Pulse. The Control API merges it once its checks are green, under the fleet hubAgent.mergeWhenGreen grant (spokes/** is class b). The spoke egress proxy picks it up on its normal sync; nothing is restarted from here.',
    ].join('\n');
    const branch = `model-auth/${slug}/${family}-egress`;
    // Approving again while the checks run must not push: a new head commit would restart them every time.
    const pr =
      (await this.pendingBranchPr(
        repo,
        branch,
        { [path]: ensured.text },
        { title, body: prBody, draft: false },
      )) ??
      (await this.github.openPullRequest({
        repo,
        base: this.fleetCfg.base,
        branch,
        files: { [path]: ensured.text },
        title,
        body: prBody,
        author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
        draft: false,
      }));
    const fresh = await this.freshPullRequest(pr);
    const head = await this.github.getFile(repo, path, fresh.headSha);
    if (!head || head.text !== ensured.text)
      throw new HttpError(
        409,
        'refusing to merge: the egress allowlist is not the subscription-host change that was composed',
      );
    const page = await this.github.pullRequestFilesPage(repo, pr.number, { perPage: 5, page: 1 });
    assertEgressOnlyDiff(page?.files, { path, family, hosts: ensured.added });
    const landed = await this.landWhenGreen(fresh, pr, [path], 'apply');
    const out = {
      slug,
      family,
      path,
      added: ensured.added,
      created,
      pr: {
        number: pr.number,
        url: pr.url,
        branch: pr.branch,
        sha: pr.sha,
        reused: pr.reused === true,
        draft: false,
      },
      ...landed,
    };
    await this.audit.append({
      slug,
      event: 'model-auth.egress.saved',
      actor: actorOf(principal),
      subject: family,
      data: {
        path,
        added: ensured.added,
        created,
        merged: out.merged,
        pr: {
          number: out.pr.number,
          url: out.pr.url,
          branch: out.pr.branch,
          merged: out.merged,
          mergeSha: out.mergeSha ?? null,
        },
        ...(out.reason ? { reason: out.reason } : {}),
      },
    });
    return out;
  }

  /**
   * `POST /api/tenants/:slug/model-auth/plugin` `{family}`: scoped fleet change that enables one
   * bundled OpenClaw subscription provider plugin (`gateway.bundledProviderPlugins`) in `spokes/<slug>/values.yaml`
   * (or `hub/agents-values.yaml` for the hub). Strictly limited to gateway-supported families (`openai`, `xai`) from
   * `schemas/model-providers.v1.json`, verified via `assertBundledProviderPluginDiff`, and merged when green under
   * the fleet's `hubAgent.mergeWhenGreen` grant. Never restarts or syncs the pod directly.
   */
  async enableProviderPlugin(slug, body, principal) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(400, 'hub-assistant does not use OpenClaw gateway provider plugins');
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const family = PICKER_FAMILIES.includes(b.family) ? b.family : null;
    if (!family) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
    if (!this.github || !this.fleetCfg?.repo)
      throw new HttpError(503, 'fleet pull requests are not configured');
    const repo = this.fleetCfg.repo;
    const path = this.valuesPath(slug);
    const existing = await this.github.getFile(repo, path, this.fleetCfg.base);
    if (!existing) throw new HttpError(422, `${path} is not in the fleet repository`);
    const ensured = ensureBundledProviderPlugin(existing.text, family);
    if (!ensured.added)
      throw new HttpError(
        409,
        `${path} already enables the ${family} provider plugin; if the gateway still reports it missing, the change has not rolled out yet`,
      );
    const target = slug === this.hubSlug ? 'hub' : 'spoke';
    const who = target === 'hub' ? 'hub gateway' : `spoke ${slug}`;
    const title = `model-auth(${who}): enable ${family} provider plugin`;
    const prBody = [
      'Enable bundled subscription provider plugin (hub Pulse -> Models & Subscriptions).',
      '',
      `Target: ${who} (\`${slug}\`). This pull request changes only \`${path}\`.`,
      '',
      `Adds \`${family}\` to \`gateway.bundledProviderPlugins\`. No credential is copied, and no other setting is changed.`,
      '',
      'A hub admin approved this change in Hub Pulse. The Control API merges it once its checks are green, under the fleet hubAgent.mergeWhenGreen grant. The gateway picks it up on its normal sync; nothing is restarted from here.',
    ].join('\n');
    const branch = `model-auth/${slug}/${family}-plugin`;
    const pr =
      (await this.pendingBranchPr(
        repo,
        branch,
        { [path]: ensured.text },
        { title, body: prBody, draft: false },
      )) ??
      (await this.github.openPullRequest({
        repo,
        base: this.fleetCfg.base,
        branch,
        files: { [path]: ensured.text },
        title,
        body: prBody,
        author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
        draft: false,
      }));
    const fresh = await this.freshPullRequest(pr);
    const head = await this.github.getFile(repo, path, fresh.headSha);
    if (!head || head.text !== ensured.text)
      throw new HttpError(
        409,
        'refusing to merge: the values file is not the provider-plugin change that was composed',
      );
    const page = await this.github.pullRequestFilesPage(repo, pr.number, { perPage: 5, page: 1 });
    assertBundledProviderPluginDiff(page?.files, { path, family });
    const landed = await this.landWhenGreen(fresh, pr, [path], 'enable');
    const out = {
      slug,
      family,
      path,
      target,
      added: [family],
      pr: {
        number: pr.number,
        url: pr.url,
        branch: pr.branch,
        sha: pr.sha,
        reused: pr.reused === true,
        draft: false,
      },
      ...landed,
    };
    await this.audit.append({
      slug,
      event: 'model-auth.plugin.enabled',
      actor: actorOf(principal),
      subject: family,
      data: {
        path,
        target,
        family,
        merged: out.merged,
        pr: {
          number: out.pr.number,
          url: out.pr.url,
          branch: out.pr.branch,
          merged: out.merged,
          mergeSha: out.mergeSha ?? null,
        },
        ...(out.reason ? { reason: out.reason } : {}),
      },
    });
    return out;
  }

  /** Refresh an open pull request's title/body when stale. No-op when unchanged or unsupported. */
  async syncPullRequestMetadata(repo, pr, { title = null, body = null } = {}) {
    if (typeof this.github.updatePullRequest !== 'function') return null;
    const patch = {};
    if (title != null && pr.title !== title) patch.title = title;
    if (body != null && pr.body !== body) patch.body = body;
    if (!Object.keys(patch).length) return null;
    return this.github.updatePullRequest(repo, pr.number, patch);
  }

  /**
   * The open pull request on `branch` whose head already carries exactly `files` ({path: text}), or null.
   * When reusing an open PR whose title or body is stale, refreshes them without pushing a duplicate commit.
   * Any doubt (no listing, another head repository, branch ref moved away from the PR head, draft mismatch,
   * or a differing file) returns null so the caller pushes as before.
   */
  async pendingBranchPr(repo, branch, files, { title = null, body = null, draft = null } = {}) {
    if (typeof this.github.listPullRequests !== 'function') return null;
    const entries = Object.entries(files || {});
    if (!entries.length) return null;
    try {
      const open = await this.github.listPullRequests(repo, {
        state: 'open',
        head: `${repo.split('/')[0]}:${branch}`,
        perPage: 5,
      });
      const hit = (open || []).find(
        (p) =>
          p.headRef === branch &&
          p.headSha &&
          (!p.headRepo || p.headRepo === repo) &&
          (draft == null || Boolean(p.draft) === Boolean(draft)),
      );
      if (!hit) return null;
      if (typeof this.github.headSha === 'function') {
        try {
          const refSha = await this.github.headSha(repo, branch);
          if (refSha && !sameSha(refSha, hit.headSha)) return null;
        } catch {
          return null;
        }
      }
      for (const [filePath, expected] of entries) {
        const head = await this.github.getFile(repo, filePath, hit.headSha);
        if (head?.text !== expected) return null;
      }
      await this.syncPullRequestMetadata(repo, hit, { title, body });
      return { number: hit.number, url: hit.url, branch, sha: hit.headSha, reused: true };
    } catch {
      return null;
    }
  }

  /**
   * The pull request as GitHub has it now: open, not a draft, and still at the head that was pushed.
   * After pushing to an existing PR branch, GitHub's PR metadata (`head.sha`) can briefly lag behind
   * the branch ref. While the branch ref still points to `pr.sha`, retry reading the PR
   * with bounded backoff. If the branch ref diverged or the PR head still disagrees after the retries,
   * fail closed with 409.
   */
  async freshPullRequest(pr) {
    const repo = this.fleetCfg.repo;
    const read = async () => {
      const fresh = await this.github.pullRequest(repo, pr.number);
      if (!fresh)
        throw new HttpError(502, `fleet pull request ${pr.number} could not be read back`);
      if (fresh.merged) throw new HttpError(409, 'pull request is already merged');
      if (fresh.state !== 'open') throw new HttpError(409, `pull request is ${fresh.state}`);
      if (fresh.draft) throw new HttpError(409, 'pull request is a draft');
      return fresh;
    };
    let fresh = await read();
    if (sameSha(fresh.headSha, pr.sha)) return fresh;

    const branch = pr.branch || fresh.headRef || null;
    if (branch && pr.sha && typeof this.github.headSha === 'function') {
      for (const delayMs of this.headSyncDelaysMs) {
        let refSha = null;
        try {
          refSha = await this.github.headSha(repo, branch);
        } catch {
          refSha = null;
        }
        if (!sameSha(refSha, pr.sha)) break;
        await this.sleep(delayMs);
        fresh = await read();
        if (sameSha(fresh.headSha, pr.sha)) return fresh;
      }
    }
    throw new HttpError(
      409,
      'the pull request head moved after the change was pushed; read it before saving again',
    );
  }

  /**
   * Load the PR's head-commit reviews and configured approver logins (`reviewerLogins`, `humanLogins`)
   * for `assertCanMerge`. Shared by the synchronous (`landWhenGreen`) and background
   * (`reconcilePendingSave`) merge paths so both enforce the exact same approval state.
   * When policy grants the merge without review approval (`hubAgent.mergeWhenGreen` for classes
   * `a`, `b`, or `green`; never `core`), skips loading reviews and reviewer App identity.
   * When approval is required, only reviews whose `commitId` matches `headSha` count (missing or
   * null `commitId` is excluded), and any failure to read reviews or reviewer App identity fails
   * closed (502).
   */
  async loadMergeApprovalData(
    repo,
    prNumber,
    { mergeClass, hubAgentMergeClasses = [], headSha = null } = {},
  ) {
    const needsApproval = !(
      ['a', 'b', 'green'].includes(mergeClass) &&
      Array.isArray(hubAgentMergeClasses) &&
      hubAgentMergeClasses.includes(mergeClass)
    );
    if (!needsApproval) {
      return {
        reviews: [],
        reviewerLogins: [],
        humanLogins: [],
      };
    }

    let reviews = [];
    if (typeof this.github?.listPullRequestReviewsAll === 'function') {
      let listed;
      try {
        listed = await this.github.listPullRequestReviewsAll(repo, prNumber, {
          perPage: 100,
          maxPages: 50,
        });
      } catch (err) {
        throw new HttpError(
          502,
          `merge refused: pull request reviews could not be read (${String(err?.message || err).slice(0, 200)})`,
        );
      }
      if (listed?.complete !== true || !Array.isArray(listed.items)) {
        throw new HttpError(
          502,
          'merge refused: pull request reviews could not be completely read',
        );
      }
      reviews = listed.items;
    } else if (typeof this.github?.listPullRequestReviews === 'function') {
      const all = [];
      const maxPages = 50;
      let complete = false;
      for (let page = 1; page <= maxPages; page++) {
        let batch;
        try {
          batch = await this.github.listPullRequestReviews(repo, prNumber, {
            perPage: 100,
            page,
          });
        } catch (err) {
          throw new HttpError(
            502,
            `merge refused: pull request reviews could not be read (${String(err?.message || err).slice(0, 200)})`,
          );
        }
        if (!Array.isArray(batch)) {
          throw new HttpError(502, 'merge refused: pull request reviews returned malformed data');
        }
        all.push(...batch);
        if (batch.length < 100) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        throw new HttpError(
          502,
          'merge refused: pull request reviews could not be completely read',
        );
      }
      reviews = all;
    } else {
      throw new HttpError(502, 'merge refused: pull request reviews could not be read');
    }

    const headReviews = reviewsForHeadCommit(reviews, headSha);

    const reviewerSet = new Set(this.mergeReviewerLogins);
    if (this.reviewerGithub && typeof this.reviewerGithub.botLogin === 'function') {
      let login;
      try {
        login = await this.reviewerGithub.botLogin();
      } catch (err) {
        throw new HttpError(
          502,
          `merge refused: reviewer login could not be read (${String(err?.message || err).slice(0, 200)})`,
        );
      }
      if (typeof login !== 'string' || !login.trim()) {
        throw new HttpError(502, 'merge refused: reviewer login could not be read');
      }
      reviewerSet.add(login.trim());
    }
    return {
      reviews: headReviews,
      reviewerLogins: [...reviewerSet],
      humanLogins: [...this.mergeHumanLogins],
    };
  }

  /**
   * Read required status context names for `baseRef`, failing closed if branch protection
   * or ruleset metadata cannot be read or returns malformed data. A successfully read empty
   * list `[]` (an unprotected branch) returns `{ ok: true, contexts }` with
   * `INDEPENDENT_REVIEW_CONTEXT` added when `expectIndependentReview` is enabled.
   * When classic branch protection returns 403 due to missing administration permission while
   * rulesets were read successfully with no required checks (`ClassicBranchProtectionPermissionError`),
   * uses the explicit `MODEL_SAVE_REQUIRED_CHECKS` list when configured (combining with any
   * ruleset contexts and `INDEPENDENT_REVIEW_CONTEXT`), and otherwise fails closed with a clear
   * message naming the missing administration permission and `MODEL_SAVE_REQUIRED_CHECKS`.
   */
  async readRequiredStatusContexts(repo, baseRef) {
    const requiredSet = new Set();
    if (typeof this.github?.requiredStatusContexts === 'function') {
      const branch = typeof baseRef === 'string' ? baseRef.trim() : '';
      if (!branch) {
        return {
          ok: false,
          reason: 'required status checks could not be read: pull request base branch is missing',
        };
      }
      try {
        const raw = await this.github.requiredStatusContexts(repo, branch);
        if (!Array.isArray(raw)) {
          return {
            ok: false,
            reason: 'required status checks returned malformed data',
          };
        }
        for (const name of raw) {
          if (typeof name !== 'string' || !name.trim()) {
            return {
              ok: false,
              reason: 'required status checks returned malformed data',
            };
          }
          requiredSet.add(name);
        }
      } catch (err) {
        if (err instanceof ClassicBranchProtectionPermissionError && err.rulesetRead === true) {
          if (!Array.isArray(err.rulesetContexts)) {
            return {
              ok: false,
              reason: 'required status checks returned malformed data',
            };
          }
          for (const name of err.rulesetContexts) {
            if (typeof name !== 'string' || !name.trim()) {
              return {
                ok: false,
                reason: 'required status checks returned malformed data',
              };
            }
            requiredSet.add(name);
          }
          if (!this.saveRequiredChecks.length) {
            return {
              ok: false,
              classicProtectionForbidden: true,
              reason: CLASSIC_BRANCH_PROTECTION_FORBIDDEN_MESSAGE,
            };
          }
          for (const name of this.saveRequiredChecks) {
            requiredSet.add(name);
          }
        } else {
          const detail = String(err?.message || err || 'unknown error').slice(0, 200);
          return {
            ok: false,
            reason: `required status checks could not be read (${detail})`,
          };
        }
      }
    }
    if (this.expectIndependentReview) requiredSet.add(INDEPENDENT_REVIEW_CONTEXT);
    return { ok: true, contexts: [...requiredSet] };
  }

  /**
   * Wait (bounded) for the head's checks (including initial check registration and required contexts such as
   * `axle/independent-review`), then merge under the hub-agent grant: the same gate as a hub agent's merge, so
   * spokes/** (class b) merges only under an explicit fleet grant and nothing wider ever does. Shared by the
   * default-model Save, scoped egress change, and scoped plugin enablement, after each has verified its own diff.
   * Pending or not-yet-registered checks leave the pull request open with the reason (never a premature 409).
   */
  async landWhenGreen(fresh, pr, mergePaths, again = 'save', opts = {}) {
    const repo = this.fleetCfg.repo;
    let policy;
    try {
      policy = await loadMergeClasses({ github: this.github, fleet: this.fleetCfg });
    } catch (err) {
      throw new HttpError(
        403,
        `merge refused: merge class could not be read (${String(err.message || err).slice(0, 200)})`,
      );
    }
    const mergeClass = classOf(repo, mergePaths, policy);
    const bounded = opts && opts.maxWaitMs != null;
    const requiredRead = await this.readRequiredStatusContexts(repo, fresh.baseRef);
    if (!requiredRead.ok) {
      this.log.warn('model-auth required status contexts unreadable', {
        repo,
        baseRef: fresh.baseRef ?? null,
        prNumber: pr.number,
        error: requiredRead.reason,
      });
      if (bounded) {
        return {
          merged: false,
          mergeSha: null,
          reason: requiredRead.reason,
          _checks: null,
          _requiredContexts: [],
        };
      }
      if (requiredRead.classicProtectionForbidden) {
        return {
          merged: false,
          mergeSha: null,
          reason: requiredRead.reason,
        };
      }
      throw new HttpError(502, `merge refused: ${requiredRead.reason}`);
    }
    const requiredContexts = requiredRead.contexts;

    const waitStart = opts?.startedAt ?? this.now();
    const deadline = bounded
      ? waitStart + Math.max(0, opts.maxWaitMs)
      : this.now() + this.mergeWaitSeconds * 1000;
    const promptReturnOnPendingReview = Boolean(opts?.promptReturnOnPendingReview);

    const evaluate = (c) =>
      decideDefaultModelSaveResponse({
        landed: null,
        checks: normalizeChecksForSaveDecision(c, requiredContexts),
        pr: {
          number: pr.number,
          url: pr.url,
          branch: pr.branch,
          reused: pr.reused === true,
        },
        currentModel: opts?.currentModel ?? null,
        requestedModel: opts?.requestedModel ?? null,
        elapsedMs: Math.max(0, this.now() - waitStart),
      });

    const waitState = (c) => {
      if (!c || c.unavailable || c.failed > 0) return { waiting: false, kind: 'done', missing: [] };
      const outcomes = Array.isArray(c.outcomes) ? c.outcomes : null;
      const reportedNames = outcomes
        ? outcomes.map((o) => o?.name)
        : Array.isArray(c.names)
          ? c.names
          : null;
      const missing = requiredContexts.length
        ? reportedNames
          ? requiredContexts.filter((ctx) => !reportedNames.includes(ctx))
          : [...requiredContexts]
        : [];
      const pendingRequired =
        outcomes && requiredContexts.length
          ? requiredContexts.filter((ctx) =>
              outcomes.some((o) => o.name === ctx && o.state === 'pending'),
            )
          : [];
      const pendingAny = outcomes ? outcomes.some((o) => o?.state === 'pending') : false;
      if (c.pending > 0 || pendingRequired.length > 0 || pendingAny)
        return { waiting: true, kind: 'pending', missing: [] };
      if (!c.total) return { waiting: true, kind: 'none', missing: requiredContexts };
      if (missing.length > 0) return { waiting: true, kind: 'missing-required', missing };
      return { waiting: false, kind: 'done', missing: [] };
    };

    const readChecksBounded = async () => {
      try {
        return { checks: await this.github.commitChecks(repo, fresh.headSha), error: null };
      } catch (err) {
        return { checks: null, error: err };
      }
    };

    let checks;
    if (bounded) {
      let read = await readChecksBounded();
      checks = read.checks;
      let decision = read.error ? null : evaluate(checks);
      while (
        !read.error &&
        WAITING_SAVE_STATES.has(decision.state) &&
        !(promptReturnOnPendingReview && decision.state === 'pending-review') &&
        this.now() < deadline
      ) {
        const remaining = deadline - this.now();
        const sleepMs = Math.min(this.mergePollSeconds * 1000, remaining);
        if (sleepMs <= 0) break;
        await this.sleep(sleepMs);
        read = await readChecksBounded();
        checks = read.checks;
        decision = read.error ? null : evaluate(checks);
      }
      if (read.error) {
        const detail = String(read.error?.message || read.error || 'unknown error').slice(0, 200);
        this.log.warn('model-auth commit checks unreadable during Save', {
          repo,
          prNumber: pr.number,
          headSha: fresh.headSha,
          error: detail,
        });
        return {
          merged: false,
          mergeSha: null,
          reason: `commit checks could not be read (${detail})`,
          _checks: null,
          _requiredContexts: requiredContexts,
        };
      }
      if (WAITING_SAVE_STATES.has(decision.state)) {
        return {
          merged: false,
          mergeSha: null,
          reason: pendingReasonFor(decision, checks, requiredContexts),
          _checks: checks,
          _requiredContexts: requiredContexts,
        };
      }
      if (decision.state === 'failed-checks') {
        throw new HttpError(409, 'merge refused: checks failed on the head commit');
      }
      if (decision.state === 'checks-unavailable') {
        if (checks && !checks.unavailable && decision.outstanding.length > 0) {
          throw new HttpError(
            409,
            'merge refused: required checks did not conclude success on the head commit',
          );
        }
        return {
          merged: false,
          mergeSha: null,
          reason: pendingReasonFor(decision, checks, requiredContexts),
          _checks: checks,
          _requiredContexts: requiredContexts,
        };
      }
    } else {
      checks = await this.github.commitChecks(repo, fresh.headSha);
      let wait = waitState(checks);
      while (wait.waiting && this.now() < deadline) {
        await this.sleep(this.mergePollSeconds * 1000);
        checks = await this.github.commitChecks(repo, fresh.headSha);
        wait = waitState(checks);
      }
      if (wait.waiting) {
        if (wait.kind === 'pending') {
          return {
            merged: false,
            mergeSha: null,
            reason: `checks are still pending on the head commit${checks.names?.length ? ` (${checks.names.slice(0, 5).join(', ')})` : ''}`,
          };
        }
        if (wait.kind === 'missing-required') {
          return {
            merged: false,
            mergeSha: null,
            reason: `waiting for required checks on the head commit (${wait.missing.slice(0, 5).join(', ')})`,
          };
        }
        return {
          merged: false,
          mergeSha: null,
          reason: `waiting for checks to start on the head commit${requiredContexts.length ? ` (${requiredContexts.slice(0, 5).join(', ')})` : ''}`,
        };
      }
      const finalDecision = evaluate(checks);
      if (finalDecision.state === 'failed-checks') {
        throw new HttpError(409, 'merge refused: checks failed on the head commit');
      }
      if (finalDecision.state === 'checks-unavailable' && checks && !checks.unavailable) {
        throw new HttpError(
          409,
          'merge refused: required checks did not conclude success on the head commit',
        );
      }
    }
    const hubAgentMergeClasses = policy.hubAgent?.mergeWhenGreen || [];
    const { reviews, reviewerLogins, humanLogins } = await this.loadMergeApprovalData(
      repo,
      pr.number,
      { mergeClass, hubAgentMergeClasses, headSha: fresh.headSha },
    );
    let decision;
    try {
      decision = assertCanMerge({
        mergeClass,
        reviews,
        checks,
        author: fresh.author,
        reviewerLogins,
        humanLogins,
        callerKind: 'hub-agent',
        hubAgentMergeClasses,
      });
    } catch (err) {
      if (
        bounded &&
        isAwaitingApprovalRefusal(err, {
          mergeClass,
          hubAgentMergeClasses,
          reviewerLogins,
          humanLogins,
        })
      ) {
        return {
          merged: false,
          mergeSha: null,
          reason: err.message,
          _checks: checks,
          _requiredContexts: requiredContexts,
          _awaitingApproval: true,
        };
      }
      throw err;
    }
    // Strict stays on. A merge queue tests the combination, so a behind head is
    // enqueued instead of refused. With no queue, the head is not merged.
    let queueOn = false;
    if (typeof this.github.pullRequestQueue === 'function') {
      try {
        queueOn = (await this.github.pullRequestQueue(repo, pr.number)).enabled === true;
      } catch {
        queueOn = false;
      }
    }
    if (isBehindBase(fresh) && !queueOn) {
      throw new HttpError(
        409,
        `the fleet base branch moved; the pull request is behind and was not merged. Bring it up to date, then ${again} again`,
      );
    }
    const result = await landPullRequest(this.github, repo, pr.number, {
      method: 'squash',
      sha: fresh.headSha,
      title: `${fresh.title} (#${pr.number})`,
      base: fresh.baseRef,
    });
    if (result.queued && !result.merged) {
      return {
        merged: false,
        queued: true,
        position: result.position ?? null,
        mergeSha: null,
        reason: result.message || 'enqueued in the merge queue',
        mergeClass: decision.mergeClass,
        approval: decision.approval,
        ...(bounded ? { _checks: checks, _requiredContexts: requiredContexts } : {}),
      };
    }
    if (!result.merged)
      throw new HttpError(409, `GitHub refused the merge: ${result.message || 'unknown reason'}`);
    return {
      merged: true,
      mergeSha: result.sha || fresh.headSha,
      mergeClass: decision.mergeClass,
      approval: decision.approval,
      ...(bounded ? { _checks: checks, _requiredContexts: requiredContexts } : {}),
    };
  }

  /**
   * The C90.1 checks the spoke Propose change and the hub Save share: `{family, model}` in; the family and the model
   * ref validated; the picker read from the stored report — the subscription list must be readable, the model must be
   * on that list, and the running gateway image must know the id. Returns `{family, model, picker}`.
   */
  async checkedDefaultModel(slug, body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const family = PICKER_FAMILIES.includes(b.family) ? b.family : familyOf(b.provider);
    if (!family) throw new HttpError(400, `family must be one of ${PICKER_FAMILIES.join(', ')}`);
    const model = typeof b.model === 'string' ? b.model.trim() : '';
    if (!MODEL_REF_RE.test(model) || !model.startsWith(`${family}/`))
      throw new HttpError(400, `model must be a ${family}/<id> ref`);
    const target = assertDefaultModelTarget(slug, b.target, this.hubSlug);
    const nowMs = this.now();
    const row = await this.row(slug);
    refuseWithoutSubscriptionAuth(slug, target, family, row?.agents, nowMs);
    const picker = pickerFor(row?.agents, family, nowMs);
    if (!picker.readable)
      throw new HttpError(409, `cannot change the ${family} default: ${picker.reason}`);
    const option = picker.options.find((o) => o.id === model);
    if (!option)
      throw new HttpError(
        422,
        `${model} is not in the signed-in ${family} subscription's model list`,
      );
    if (option.current) throw new HttpError(409, `${model} is already the ${family} default`);
    if (!option.submittable)
      throw new HttpError(422, `${model} cannot be submitted: ${option.reason}`);
    return { family, model, picker, target, agents: row?.agents, seatPolicies: row?.seats };
  }

  /**
   * The values edit, plus (spoke only) the subscription egress hosts when that spoke's allowlist
   * does not already list them. The hub gateway file is never the target of a spoke change.
   */
  async composeDefaultModelChange(slug, family, model, target) {
    const repo = this.fleetCfg.repo;
    const base = this.fleetCfg.base;
    const path = this.valuesPath(slug);
    const file = await this.github.getFile(repo, path, base);
    if (!file) throw new HttpError(422, `${path} is not in the fleet repository`);
    const text = setSubscriptionModel(file.text, family, model);
    const files = { [path]: text };
    let egress = null;
    if (target === 'spoke') {
      const egressPath = egressAllowlistPath(slug);
      const existing = await this.github.getFile(repo, egressPath, base);
      const ensured = ensureSubscriptionEgress(existing?.text ?? '', family);
      egress = {
        path: egressPath,
        added: ensured.added,
        hosts: subscriptionEgressHosts(family),
        created: !String(existing?.text || '').trim(),
        text: ensured.added.length ? ensured.text : null,
      };
      if (ensured.added.length) files[egressPath] = ensured.text;
    }
    return {
      path,
      baseText: file.text,
      text,
      files,
      egress,
      key: `sidecar.modelAuthChain.${DEFAULT_MODEL_KEYS[family]}`,
    };
  }

  defaultModelCopy({ mode, target, slug, path, key, family, model, from, egress, seats }) {
    const who = target === 'hub' ? 'hub gateway' : `spoke ${slug}`;
    const title = `model-auth(${who}): ${family} subscription default -> ${model}`;
    const scope =
      target === 'hub'
        ? `Target: hub gateway (\`${slug}\`). This pull request changes only \`${path}\`. It does not change a spoke.`
        : `Target: spoke gateway (\`${slug}\`). This pull request changes \`${path}\` for that spoke. It does not change the hub gateway file \`${HUB_AGENTS_VALUES_PATH}\`.`;
    const intro =
      mode === 'save'
        ? 'Subscription default-model Save (hub Pulse -> Model sign-ins, Casey 2026-11-19).'
        : 'Subscription default-model picker (Pulse Admin -> Integrations, C90.1).';
    const egressLines = [];
    if (target === 'spoke' && egress) {
      if (egress.added?.length) {
        egressLines.push(
          '',
          `Egress: added subscription hosts to \`${egress.path}\`: ${egress.added.join(', ')}.`,
          'These hosts are the ones the hub already allows for this provider. No hub credential is copied.',
          ...(egress.created
            ? [
                'The allowlist file was absent, so this pull request creates it. Confirm it does not drop host classes that belong in this file.',
              ]
            : []),
        );
      } else {
        egressLines.push(
          '',
          `Egress: \`${egress.path}\` already lists the subscription hosts this provider needs (${egress.hosts.join(', ')}).`,
        );
      }
      egressLines.push(
        '',
        'Auth: this spoke reported a working subscription sign-in for this provider. Without that sign-in the gateway stays on the LiteLLM default alias, and this change is refused.',
      );
    }
    const spokeSeatLines =
      mode === 'save' && target === 'spoke' && (seats?.affected?.length || seats?.unchanged?.length)
        ? [
            `| Seats | ${seats.affected?.length ? seats.affected.join(', ') : '(none in the last report)'} |`,
            `| Unchanged | ${seats.unchanged?.length ? seats.unchanged.join(', ') : '(none reported)'} |`,
            '',
            'The named seats take this model at the front of their chain on the next reconcile. The LiteLLM fallback tail is not edited. A seat under Unchanged keeps its own model policy.',
            '',
          ]
        : null;
    const seatLines = spokeSeatLines
      ? spokeSeatLines
      : mode === 'save' && target === 'hub'
        ? [
            `| Seats | ${seats?.affected?.length ? seats.affected.join(', ') : '(none in the last report)'} |`,
            `| Unchanged | ${seats?.unchanged?.length ? seats.unchanged.join(', ') : '(none reported)'} |`,
            '',
            'This edits the hub gateway fleet file only. The named seats, including engineering, take this model at the front of their chain on the next reconcile. The LiteLLM fallback tail is not edited. A pinned chain stays. Rollback: save the From model again, or revert this pull request. The reconciler follows the fleet value on its next tick.',
            '',
          ]
        : [''];
    const close =
      mode === 'save'
        ? target === 'hub'
          ? "The Control API merges this pull request itself once its checks are green, under the fleet hubAgent.mergeWhenGreen grant, and only when this file's class is in that grant. No draft is left for a person to approve. The hub gateway picks the change up on its normal sync; nothing is restarted from here."
          : 'The Control API merges this pull request itself once its checks are green, under the fleet hubAgent.mergeWhenGreen grant (spokes/** is class b). No draft is left for a person to approve. The spoke gateway picks the change up on its normal sync; nothing is restarted from here.'
        : 'Draft: review and merge by hand. Nothing is synced or restarted by the Control API.';
    const label = target === 'hub' ? 'Hub gateway' : 'Spoke gateway';
    const body = [
      intro,
      '',
      scope,
      '',
      `| ${label} | ${slug} |`,
      '|---|---|',
      `| File | ${path} |`,
      `| Key | ${key} |`,
      `| From | ${from ?? '(chart default)'} |`,
      `| To | ${model} |`,
      ...seatLines,
      ...egressLines,
      close,
    ].join('\n');
    return { title, body };
  }

  valuesPath(slug) {
    return fleetValuesPath(slug, {
      hubSlug: this.hubSlug,
      hubAgentsValuesPath: this.hubAgentsValuesPath,
    });
  }

  /**
   * `POST /api/tenants/:slug/model-auth/default-model` `{family, model}`: open (or refresh) a DRAFT fleet PR that sets
   * `sidecar.modelAuthChain.<family>Model` in the spoke's `spokes/<slug>/values.yaml`, or `hub/agents-values.yaml`
   * when the slug is the hub. The model must be in the signed-in subscription's reported list and known to the
   * running gateway image; nothing is merged, synced or restarted. Audit carries the model, the file and the PR
   * number: no email.
   */
  async proposeDefaultModel(slug, body, principal) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(
        400,
        'hub-assistant uses default-model/save instead of fleet pull requests',
      );
    this.assertSpokeWrite(principal, slug);
    const { family, model, picker, target } = await this.checkedDefaultModel(slug, body);
    if (!this.github || !this.fleetCfg?.repo)
      throw new HttpError(503, 'fleet pull requests are not configured');
    const composed = await this.composeDefaultModelChange(slug, family, model, target);
    const { path, key } = composed;
    const copy = this.defaultModelCopy({
      mode: 'propose',
      target,
      slug,
      path,
      key,
      family,
      model,
      from: picker.current,
      egress: composed.egress,
    });
    const branch = `model-auth/${slug}/${family}-model`;
    const pr =
      (await this.pendingBranchPr(this.fleetCfg.repo, branch, composed.files, {
        title: copy.title,
        body: copy.body,
        draft: true,
      })) ??
      (await this.github.openPullRequest({
        repo: this.fleetCfg.repo,
        base: this.fleetCfg.base,
        branch,
        files: composed.files,
        title: copy.title,
        body: copy.body,
        author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
        draft: true,
      }));
    const out = {
      slug,
      family,
      model,
      from: picker.current,
      path,
      key,
      pr: {
        number: pr.number,
        url: pr.url,
        branch: pr.branch,
        sha: pr.sha,
        reused: pr.reused === true,
        draft: true,
      },
    };
    await this.audit.append({
      slug,
      event: 'model-auth.default-model.proposed',
      actor: principal.kind === 'tenant' ? `tenant:${slug} (pulse)` : actorOf(principal),
      subject: family,
      data: { model, from: picker.current, path, pr: out.pr },
    });
    return out;
  }

  /**
   * `POST /api/tenants/:slug/model-auth/default-model/save` `{family, model, target?}` (Casey 2026-11-19): the hub
   * admin's Save on Model sign-ins. The same C90.1 checks as proposeDefaultModel. `target` is `hub` or `spoke`
   * and must match the slug: a spoke is never written to the hub gateway file. The edit sets
   * `sidecar.modelAuthChain.<family>Model`. A spoke's file is `spokes/<slug>/values.yaml`, and the same pull
   * request adds that spoke's subscription egress hosts when the allowlist does not already list them. The hub's
   * file is `hub/agents-values.yaml`, and the pull request names the hub seats the reconciler leads plus the seats
   * it leaves alone. This path merges the pull request itself once its checks are green — under the fleet's
   * hubAgent.mergeWhenGreen grant, through the same assertCanMerge gate as a hub agent's merge (a spoke file is
   * class b when spokes/** is; the hub file takes its own class; core never). No draft is left for the same hub
   * admin to approve. The merge is refused for any other file or any other key in the diff, and for an egress
   * diff that is not the subscription host class. A target with no working sign-in for the provider is refused
   * before a pull request is opened. Checks still pending past the bounded wait leave the pull request open
   * (never a draft) with the reason; the gateway rolls on its normal sync, nothing is restarted from here. Audit
   * carries the model ref, the file and the pull request number; no account email.
   */
  async saveDefaultModel(slug, body, principal) {
    if (isHubAssistantSlug(slug)) return this.saveAssistantDefaultModel(body, principal);
    const { family, model, picker, target, agents, seatPolicies } = await this.checkedDefaultModel(
      slug,
      body,
    );
    if (!this.github || !this.fleetCfg?.repo)
      throw new HttpError(503, 'fleet pull requests are not configured');
    const actor = actorOf(principal);
    return this._withSaveLock(slug, family, async () => {
      const startedAt = this.now();
      const existingSave = await this.getPendingSave(slug, family);
      if (
        existingSave &&
        existingSave.merged === true &&
        existingSave.reconciled === false &&
        existingSave.requestedModel === model
      ) {
        return {
          slug,
          family,
          model,
          from: picker.current,
          currentModel: picker.current,
          requestedModel: model,
          path: existingSave.path,
          key: existingSave.key,
          target: existingSave.target,
          seats: Array.isArray(existingSave.seats) ? existingSave.seats : [],
          unchanged: Array.isArray(existingSave.unchanged) ? existingSave.unchanged : [],
          pr: {
            number: existingSave.prNumber,
            url: existingSave.prUrl,
            branch: existingSave.prBranch,
            sha: existingSave.prSha,
            reused: true,
            draft: false,
          },
          merged: true,
          mergeSha: existingSave.mergeSha ?? null,
          state: 'merged',
          applied: false,
          reconciled: false,
          outstanding: [],
          continueOutsideRequest: false,
          reason:
            existingSave.reason || 'pull request merged; waiting for the gateway to reconcile',
        };
      }
      const repo = this.fleetCfg.repo;
      const seats = subscriptionSeatEffect(agents, seatPolicies);
      const composed = await this.composeDefaultModelChange(slug, family, model, target);
      if (composed.text === composed.baseText && !composed.egress?.added?.length) {
        throw new HttpError(
          409,
          `${model} is already set in ${composed.path} and waiting for the gateway to reconcile`,
        );
      }
      const { path, key, text } = composed;
      const copy = this.defaultModelCopy({
        mode: 'save',
        target,
        slug,
        path,
        key,
        family,
        model,
        from: picker.current,
        egress: composed.egress,
        seats,
      });
      // A branch of its own: the spoke Propose change branch holds a DRAFT pull request, and a draft cannot merge.
      const branch = `model-auth/${slug}/${family}-model-save`;
      // Repeated identical saves while checks run must not push a duplicate commit.
      const pr =
        (await this.pendingBranchPr(repo, branch, composed.files, {
          title: copy.title,
          body: copy.body,
          draft: false,
        })) ??
        (await this.github.openPullRequest({
          repo,
          base: this.fleetCfg.base,
          branch,
          files: composed.files,
          title: copy.title,
          body: copy.body,
          author: { name: 'axle-control-api', email: 'control-api@axle.invalid' },
          draft: false,
        }));
      const out = await this.mergeDefaultModelPr(slug, {
        family,
        model,
        picker,
        path,
        key,
        text,
        pr,
        target,
        seats,
        egress: composed.egress,
        title: copy.title,
        body: copy.body,
        actor,
        startedAt,
      });
      await this.audit.append({
        slug,
        event: 'model-auth.default-model.saved',
        actor,
        subject: family,
        data: {
          model,
          from: picker.current,
          path,
          key,
          target: out.target,
          seats: out.seats,
          unchanged: out.unchanged,
          merged: out.merged,
          state: out.state,
          applied: out.applied,
          reconciled: out.reconciled,
          outstanding: out.outstanding,
          pr: {
            number: out.pr.number,
            url: out.pr.url,
            branch: out.pr.branch,
            merged: out.merged,
            mergeSha: out.mergeSha ?? null,
          },
          ...(out.reason ? { reason: out.reason } : {}),
        },
      });
      return out;
    });
  }

  /** Verify and merge the Save's pull request: the one model key, and a spoke's subscription hosts. */
  async mergeDefaultModelPr(
    slug,
    {
      family,
      model,
      picker,
      path,
      key,
      text,
      pr,
      target = 'spoke',
      seats = null,
      egress = null,
      title = null,
      body = null,
      actor = '',
      startedAt = this.now(),
    },
  ) {
    const repo = this.fleetCfg.repo;
    let fresh = await this.freshPullRequest(pr);
    if (pr.reused && (title != null || body != null)) {
      const updated = await this.syncPullRequestMetadata(repo, fresh, { title, body });
      if (updated) {
        fresh = {
          ...fresh,
          title: updated.title ?? title ?? fresh.title,
          body: updated.body ?? body ?? fresh.body,
        };
      }
    }
    const head = await this.github.getFile(repo, path, fresh.headSha);
    if (!head || head.text !== text)
      throw new HttpError(
        409,
        'refusing to merge: the head file is not the one-key change that was composed',
      );
    if (egress?.text) {
      const egressHead = await this.github.getFile(repo, egress.path, fresh.headSha);
      if (!egressHead || egressHead.text !== egress.text)
        throw new HttpError(
          409,
          'refusing to merge: the egress allowlist is not the subscription-host change that was composed',
        );
    }
    const page = await this.github.pullRequestFilesPage(repo, pr.number, { perPage: 5, page: 1 });
    assertDefaultModelDiff(page?.files, {
      path,
      family,
      model,
      egressPath: egress?.added?.length ? egress.path : null,
      hosts: egress?.added || [],
    });
    const mergePaths = [path, ...(egress?.added?.length ? [egress.path] : [])];
    const maxWaitMs = Math.min(this.mergeWaitSeconds * 1000, this.saveResponseBudgetMs);
    const landedRaw = await this.landWhenGreen(fresh, pr, mergePaths, 'save', {
      maxWaitMs,
      startedAt,
      promptReturnOnPendingReview: true,
      currentModel: picker.current,
      requestedModel: model,
    });
    const { _checks, _requiredContexts, _awaitingApproval, ...cleanLanded } = landedRaw;
    const prView = {
      number: pr.number,
      url: pr.url,
      branch: pr.branch,
      sha: pr.sha,
      reused: pr.reused === true,
      draft: false,
    };
    const decision = decideDefaultModelSaveResponse({
      landed: cleanLanded,
      checks: normalizeChecksForSaveDecision(_checks, _requiredContexts),
      pr: prView,
      currentModel: picker.current,
      requestedModel: model,
      elapsedMs: Math.max(0, this.now() - startedAt),
    });
    const merged = cleanLanded.merged === true;
    const reconciled = merged && picker.current === model;
    const applied = reconciled;
    const reason = merged
      ? cleanLanded.reason || 'pull request merged; waiting for the gateway to reconcile'
      : cleanLanded.reason || decision.reason;
    const outstanding = merged || _awaitingApproval ? [] : decision.outstanding;
    const state = merged ? 'merged' : _awaitingApproval ? 'pending-review' : decision.state;
    const continueOutsideRequest = merged
      ? false
      : _awaitingApproval
        ? true
        : decision.continueOutsideRequest;
    await this.upsertPendingSave({
      slug,
      family,
      target,
      requestedModel: model,
      fromModel: picker.current,
      path,
      key,
      egressPath: egress?.added?.length ? egress.path : null,
      egressHosts: egress?.added || [],
      prNumber: pr.number,
      prUrl: pr.url,
      prBranch: pr.branch,
      prSha: pr.sha,
      state,
      outstanding,
      reason,
      merged,
      mergeSha: merged ? (cleanLanded.mergeSha ?? null) : null,
      reconciled,
      actor,
      seats: seats?.affected ?? [],
      unchanged: seats?.unchanged ?? [],
    });
    return {
      slug,
      family,
      model,
      from: picker.current,
      currentModel: picker.current,
      requestedModel: model,
      path,
      key,
      target,
      seats: seats?.affected ?? [],
      unchanged: seats?.unchanged ?? [],
      pr: prView,
      ...cleanLanded,
      ...(!merged && reason ? { reason } : {}),
      state,
      applied,
      reconciled,
      outstanding,
      continueOutsideRequest,
    };
  }

  async getPendingSave(slug, family) {
    if (typeof this.pool?.query !== 'function') return null;
    const { rows } = await this.pool.query(
      `SELECT ${PENDING_SAVE_SELECT_COLS} FROM model_auth_pending_saves WHERE slug = $1 AND family = $2`,
      [slug, family],
    );
    return rows[0] || null;
  }

  async pendingSavesForSlug(slug) {
    if (typeof this.pool?.query !== 'function') return [];
    const { rows } = await this.pool.query(
      `SELECT ${PENDING_SAVE_SELECT_COLS} FROM model_auth_pending_saves WHERE slug = $1 AND reconciled = false`,
      [slug],
    );
    return rows || [];
  }

  nextPendingSaveBackoffMs(state, attempts = 1) {
    const idx = Math.max(0, (Number(attempts) || 1) - 1);
    if (ACTIVE_PENDING_SAVE_STATES.has(state)) {
      const base = this.backgroundPollSeconds * 1000;
      const schedule = [base, base * 2, Math.max(60_000, base * 4)];
      return schedule[Math.min(idx, schedule.length - 1)];
    }
    if (TERMINAL_PENDING_SAVE_STATES.has(state)) {
      const schedule = [60_000, 120_000, 240_000, 300_000, 900_000, 3_600_000];
      return schedule[Math.min(idx, schedule.length - 1)];
    }
    const schedule = [60_000, 120_000, 240_000, 300_000];
    return schedule[Math.min(idx, schedule.length - 1)];
  }

  async allUnreconciledSaves() {
    if (typeof this.pool?.query !== 'function') return [];
    const { rows } = await this.pool.query(
      `SELECT ${PENDING_SAVE_SELECT_COLS} FROM model_auth_pending_saves WHERE reconciled = false ORDER BY updated_at ASC, slug ASC, family ASC`,
    );
    return rows || [];
  }

  async upsertPendingSave(rec) {
    if (typeof this.pool?.query !== 'function') return false;
    const nowDate = new Date(this.now());
    const res = await this.pool.query(
      `INSERT INTO model_auth_pending_saves (slug, family, target, requested_model, from_model, path, key, egress_path, egress_hosts, pr_number, pr_url, pr_branch, pr_sha, state, outstanding, reason, merged, merge_sha, reconciled, actor, seats, unchanged, attempts, next_attempt_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, 0, NULL, $23, $23)
       ON CONFLICT (slug, family) DO UPDATE SET
         target = EXCLUDED.target,
         requested_model = EXCLUDED.requested_model,
         from_model = EXCLUDED.from_model,
         path = EXCLUDED.path,
         key = EXCLUDED.key,
         egress_path = EXCLUDED.egress_path,
         egress_hosts = EXCLUDED.egress_hosts,
         pr_number = EXCLUDED.pr_number,
         pr_url = EXCLUDED.pr_url,
         pr_branch = EXCLUDED.pr_branch,
         pr_sha = EXCLUDED.pr_sha,
         state = EXCLUDED.state,
         outstanding = EXCLUDED.outstanding,
         reason = EXCLUDED.reason,
         merged = EXCLUDED.merged,
         merge_sha = EXCLUDED.merge_sha,
         reconciled = EXCLUDED.reconciled,
         actor = EXCLUDED.actor,
         seats = EXCLUDED.seats,
         unchanged = EXCLUDED.unchanged,
         attempts = 0,
         next_attempt_at = NULL,
         created_at = CASE
           WHEN model_auth_pending_saves.pr_sha <> EXCLUDED.pr_sha
             OR model_auth_pending_saves.requested_model <> EXCLUDED.requested_model
             OR model_auth_pending_saves.state IN ('expired', 'not-merged', 'head-moved', 'closed')
           THEN EXCLUDED.created_at
           ELSE model_auth_pending_saves.created_at
         END,
         updated_at = EXCLUDED.updated_at
       WHERE model_auth_pending_saves.merged = false
         OR model_auth_pending_saves.pr_number <> EXCLUDED.pr_number`,
      [
        rec.slug,
        rec.family,
        rec.target,
        rec.requestedModel,
        rec.fromModel ?? null,
        rec.path,
        rec.key,
        rec.egressPath ?? null,
        JSON.stringify(rec.egressHosts || []),
        rec.prNumber,
        rec.prUrl,
        rec.prBranch,
        rec.prSha,
        rec.state,
        JSON.stringify(rec.outstanding || []),
        rec.reason ?? null,
        Boolean(rec.merged),
        rec.mergeSha ?? null,
        Boolean(rec.reconciled),
        rec.actor || '',
        JSON.stringify(rec.seats || []),
        JSON.stringify(rec.unchanged || []),
        nowDate,
      ],
    );
    return Boolean(res && res.rowCount > 0);
  }

  async updatePendingSaveState(
    slug,
    family,
    {
      state,
      outstanding = [],
      reason = null,
      merged = false,
      mergeSha = null,
      reconciled = false,
      expectedPrSha = null,
      attempts = null,
      nextAttemptAt = null,
    },
  ) {
    if (typeof this.pool?.query !== 'function') return false;
    const nowDate = new Date(this.now());
    const nextAt = nextAttemptAt
      ? nextAttemptAt instanceof Date
        ? nextAttemptAt
        : new Date(nextAttemptAt)
      : null;
    const params = [
      slug,
      family,
      state,
      JSON.stringify(outstanding || []),
      reason ?? null,
      Boolean(merged),
      mergeSha ?? null,
      Boolean(reconciled),
      attempts == null ? null : Number(attempts),
      nextAt,
      nowDate,
    ];
    let sql = `UPDATE model_auth_pending_saves SET state = $3, outstanding = $4, reason = $5, merged = $6, merge_sha = $7, reconciled = $8, attempts = COALESCE($9, attempts), next_attempt_at = $10, updated_at = $11 WHERE slug = $1 AND family = $2 AND merged = false`;
    if (expectedPrSha) {
      params.push(expectedPrSha);
      sql += ` AND pr_sha = $${params.length}`;
    }
    const res = await this.pool.query(sql, params);
    return Boolean(res && res.rowCount > 0);
  }

  async recordPendingSaveBackoff(
    slug,
    family,
    expectedPrSha,
    currentAttempts = 0,
    state = 'failed-checks',
  ) {
    if (typeof this.pool?.query !== 'function') return false;
    const attempts = (Number(currentAttempts) || 0) + 1;
    const delayMs = this.nextPendingSaveBackoffMs(state, attempts);
    const nowDate = new Date(this.now());
    const nextAttemptAt = new Date(this.now() + delayMs);
    const res = await this.pool.query(
      `UPDATE model_auth_pending_saves SET attempts = $4, next_attempt_at = $5, updated_at = $6 WHERE slug = $1 AND family = $2 AND pr_sha = $3 AND merged = false`,
      [slug, family, expectedPrSha, attempts, nextAttemptAt, nowDate],
    );
    return Boolean(res && res.rowCount > 0);
  }

  async markPendingSaveReconciled(slug, family, expectedRequestedModel = null) {
    if (typeof this.pool?.query !== 'function') return;
    const nowDate = new Date(this.now());
    if (expectedRequestedModel) {
      await this.pool.query(
        `UPDATE model_auth_pending_saves SET reconciled = true, next_attempt_at = NULL, updated_at = $3 WHERE slug = $1 AND family = $2 AND (merged = true OR state = 'closed') AND requested_model = $4`,
        [slug, family, nowDate, expectedRequestedModel],
      );
      return;
    }
    await this.pool.query(
      `UPDATE model_auth_pending_saves SET reconciled = true, next_attempt_at = NULL, updated_at = $3 WHERE slug = $1 AND family = $2 AND (merged = true OR state = 'closed')`,
      [slug, family, nowDate],
    );
  }

  async buildPendingSavesMap(slug, agents, rows, nowMs = this.now()) {
    const out = {};
    if (!Array.isArray(rows) || !rows.length) return out;
    for (const r of rows) {
      if (!r || r.reconciled || r.state === 'closed') continue;
      const liveCurrent = reportedDefaultModelForAgents(agents, r.family, nowMs);
      if (r.merged === true && liveCurrent && liveCurrent === r.requestedModel) {
        await this.markPendingSaveReconciled(slug, r.family, r.requestedModel).catch(() => {});
        continue;
      }
      out[r.family] = {
        family: r.family,
        state: r.state,
        applied: false,
        reconciled: false,
        merged: r.merged === true,
        mergeSha: r.mergeSha ?? null,
        currentModel: liveCurrent ?? r.fromModel ?? null,
        requestedModel: r.requestedModel,
        outstanding: Array.isArray(r.outstanding) ? r.outstanding : [],
        reason: r.reason ?? null,
        pr: {
          number: r.prNumber,
          url: r.prUrl,
          branch: r.prBranch,
          sha: r.prSha,
        },
        updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
      };
    }
    return out;
  }

  async reconcilePendingSaves() {
    if (!this.github || !this.fleetCfg?.repo || typeof this.pool?.query !== 'function') {
      return { checked: 0, merged: 0, pending: 0, reconciled: 0, deferred: 0, errors: 0 };
    }
    const rows = await this.allUnreconciledSaves();
    const counts = { checked: 0, merged: 0, pending: 0, reconciled: 0, deferred: 0, errors: 0 };
    for (const row of rows) {
      const key = `${row.slug}/${row.family}`;
      if (this._reconciling.has(key)) continue;
      this._reconciling.add(key);
      try {
        const result = await this._withSaveLock(row.slug, row.family, () =>
          this.reconcilePendingSave(row),
        );
        if (result?.action === 'deferred') {
          counts.deferred += 1;
          continue;
        }
        if (result?.action === 'stale' || result?.action === 'skipped') {
          continue;
        }
        counts.checked += 1;
        if (result?.action === 'merged') counts.merged += 1;
        else if (result?.action === 'reconciled') counts.reconciled += 1;
        else if (result?.action === 'pending' || result?.action === 'queued') counts.pending += 1;
      } catch (err) {
        counts.checked += 1;
        counts.errors += 1;
        this.log.warn('model-auth pending save reconcile row failed', {
          slug: row.slug,
          family: row.family,
          prNumber: row.prNumber,
          error: err?.message || String(err),
        });
        await this.recordPendingSaveBackoff(row.slug, row.family, row.prSha, row.attempts).catch(
          () => {},
        );
      } finally {
        this._reconciling.delete(key);
      }
    }
    return counts;
  }

  async reconcilePendingSave(saved) {
    const current = await this.getPendingSave(saved.slug, saved.family);
    if (!current || current.reconciled === true) {
      return { action: 'skipped' };
    }
    if (
      !sameSha(current.prSha, saved.prSha) ||
      current.requestedModel !== saved.requestedModel ||
      Number(current.prNumber) !== Number(saved.prNumber)
    ) {
      return { action: 'stale' };
    }
    const repo = this.fleetCfg.repo;
    const statusRow = await this.row(current.slug);
    const currentModel = reportedDefaultModelForAgents(
      statusRow?.agents,
      current.family,
      this.now(),
    );
    const gatewayMatches = Boolean(currentModel && currentModel === current.requestedModel);
    if (current.merged === true) {
      if (gatewayMatches) {
        await this.markPendingSaveReconciled(current.slug, current.family, current.requestedModel);
        return { action: 'reconciled' };
      }
      return { action: 'awaiting-reconcile' };
    }
    if (current.state === 'closed') {
      await this.markPendingSaveReconciled(current.slug, current.family, current.requestedModel);
      return { action: 'reconciled' };
    }
    const isTerminal = TERMINAL_PENDING_SAVE_STATES.has(current.state);
    if (
      (isTerminal && !gatewayMatches) ||
      (!isTerminal &&
        !ACTIVE_PENDING_SAVE_STATES.has(current.state) &&
        !RECOVERABLE_PENDING_SAVE_STATES.has(current.state))
    ) {
      return { action: 'skipped' };
    }
    const nowMs = this.now();
    const nextAttemptMs = current.nextAttemptAt ? Date.parse(current.nextAttemptAt) : null;
    if (nextAttemptMs != null && Number.isFinite(nextAttemptMs) && nowMs < nextAttemptMs) {
      return { action: 'deferred' };
    }
    if (!isTerminal) {
      const createdMs = current.createdAt ? Date.parse(current.createdAt) : nowMs;
      const ttlMs = RECOVERABLE_PENDING_SAVE_STATES.has(current.state)
        ? this.recoverableSaveTtlMs
        : this.pendingSaveTtlMs;
      if (ttlMs > 0 && Number.isFinite(createdMs) && nowMs - createdMs >= ttlMs) {
        const nextAttempts = (Number(current.attempts) || 0) + 1;
        const updated = await this.updatePendingSaveState(current.slug, current.family, {
          state: 'expired',
          outstanding: Array.isArray(current.outstanding) ? current.outstanding : [],
          reason:
            'pending save expired while waiting for checks or review; check the pull request or save again',
          merged: false,
          mergeSha: null,
          reconciled: false,
          expectedPrSha: current.prSha,
          attempts: nextAttempts,
          nextAttemptAt: gatewayMatches
            ? new Date(nowMs + this.nextPendingSaveBackoffMs('expired', 1))
            : null,
        });
        return { action: updated ? 'expired' : 'stale' };
      }
    }
    const nextBackoffFor = (nextState) => {
      const recovering =
        RECOVERABLE_PENDING_SAVE_STATES.has(current.state) &&
        ACTIVE_PENDING_SAVE_STATES.has(nextState);
      const attempts = recovering ? 1 : (Number(current.attempts) || 0) + 1;
      const delayMs = this.nextPendingSaveBackoffMs(nextState, attempts);
      return {
        attempts,
        nextAttemptAt: new Date(this.now() + delayMs),
      };
    };
    const fresh = await this.github.pullRequest(repo, current.prNumber);
    if (!fresh) {
      await this.recordPendingSaveBackoff(
        current.slug,
        current.family,
        current.prSha,
        current.attempts,
      );
      return { action: 'pending' };
    }
    if (fresh.merged === true) {
      const mergeSha = fresh.mergeCommitSha || current.prSha;
      const reconciled = gatewayMatches;
      const reason = reconciled
        ? 'pull request merged and gateway reconciled'
        : 'pull request merged; waiting for the gateway to reconcile';
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'merged',
        outstanding: [],
        reason,
        merged: true,
        mergeSha,
        reconciled,
        expectedPrSha: current.prSha,
        nextAttemptAt: null,
      });
      if (!updated) return { action: 'stale' };
      await this.audit.append({
        slug: current.slug,
        event: 'model-auth.default-model.merged',
        actor: current.actor || 'system:model-auth-reconciler',
        subject: current.family,
        data: {
          model: current.requestedModel,
          from: currentModel ?? current.fromModel ?? null,
          path: current.path,
          pr: {
            number: current.prNumber,
            url: current.prUrl,
            branch: current.prBranch,
            merged: true,
            mergeSha,
          },
        },
      });
      return { action: reconciled ? 'reconciled' : 'merged' };
    }
    if (fresh.state === 'closed') {
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'closed',
        outstanding: [],
        reason: 'pull request was closed without merging',
        merged: false,
        mergeSha: null,
        reconciled: true,
        expectedPrSha: current.prSha,
        nextAttemptAt: null,
      });
      return { action: updated ? 'closed' : 'stale' };
    }
    if (fresh.state !== 'open') {
      await this.recordPendingSaveBackoff(
        current.slug,
        current.family,
        current.prSha,
        current.attempts,
      );
      return { action: 'pending' };
    }
    if (isTerminal) {
      await this.recordPendingSaveBackoff(
        current.slug,
        current.family,
        current.prSha,
        current.attempts,
        current.state,
      );
      return { action: 'pending' };
    }
    if (fresh.draft) {
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'draft',
        outstanding: [],
        reason: 'pull request is a draft',
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        ...nextBackoffFor('draft'),
      });
      return { action: updated ? 'blocked' : 'stale' };
    }
    if (!sameSha(fresh.headSha, current.prSha)) {
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'head-moved',
        outstanding: [],
        reason:
          'the pull request head moved after the change was pushed; read it before saving again',
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        nextAttemptAt: null,
      });
      return { action: updated ? 'blocked' : 'stale' };
    }
    const requiredRead = await this.readRequiredStatusContexts(repo, fresh.baseRef);
    if (!requiredRead.ok) {
      this.log.warn('model-auth pending save required status contexts unreadable', {
        slug: current.slug,
        family: current.family,
        prNumber: current.prNumber,
        error: requiredRead.reason,
      });
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'checks-unavailable',
        outstanding: [],
        reason: requiredRead.reason,
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        ...nextBackoffFor('checks-unavailable'),
      });
      return { action: updated ? 'pending' : 'stale' };
    }
    const requiredContexts = requiredRead.contexts;

    const checks = await this.github.commitChecks(repo, fresh.headSha);
    const decision = decideDefaultModelSaveResponse({
      landed: null,
      checks: normalizeChecksForSaveDecision(checks, requiredContexts),
      pr: {
        number: current.prNumber,
        url: current.prUrl,
        branch: current.prBranch,
        reused: true,
      },
      currentModel: currentModel ?? current.fromModel ?? null,
      requestedModel: current.requestedModel,
      elapsedMs: this.saveResponseBudgetMs,
    });
    if (decision.state === 'failed-checks') {
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'failed-checks',
        outstanding: decision.outstanding,
        reason:
          pendingReasonFor(decision, checks, requiredContexts) ||
          'checks failed on the head commit',
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        ...nextBackoffFor('failed-checks'),
      });
      return { action: updated ? 'failed' : 'stale' };
    }
    if (
      decision.state === 'pending-review' ||
      decision.state === 'pending-checks' ||
      decision.state === 'checks-not-started' ||
      decision.state === 'checks-unavailable'
    ) {
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: decision.state,
        outstanding: decision.outstanding,
        reason: pendingReasonFor(decision, checks, requiredContexts),
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        ...nextBackoffFor(decision.state),
      });
      return { action: updated ? 'pending' : 'stale' };
    }

    try {
      const egressHosts = Array.isArray(current.egressHosts) ? current.egressHosts : [];
      const egressPath = current.egressPath || null;
      const page = await this.github.pullRequestFilesPage(repo, current.prNumber, {
        perPage: 5,
        page: 1,
      });
      assertDefaultModelDiff(page?.files, {
        path: current.path,
        family: current.family,
        model: current.requestedModel,
        egressPath: egressPath && egressHosts.length ? egressPath : null,
        hosts: egressHosts,
      });
      const policy = await loadMergeClasses({ github: this.github, fleet: this.fleetCfg });
      const mergePaths = [current.path, ...(egressPath && egressHosts.length ? [egressPath] : [])];
      const mergeClass = classOf(repo, mergePaths, policy);
      const hubAgentMergeClasses = policy.hubAgent?.mergeWhenGreen || [];
      const { reviews, reviewerLogins, humanLogins } = await this.loadMergeApprovalData(
        repo,
        current.prNumber,
        { mergeClass, hubAgentMergeClasses, headSha: fresh.headSha },
      );
      let gate;
      try {
        gate = assertCanMerge({
          mergeClass,
          reviews,
          checks,
          author: fresh.author,
          reviewerLogins,
          humanLogins,
          callerKind: 'hub-agent',
          hubAgentMergeClasses,
        });
      } catch (err) {
        if (
          isAwaitingApprovalRefusal(err, {
            mergeClass,
            hubAgentMergeClasses,
            reviewerLogins,
            humanLogins,
          })
        ) {
          const updated = await this.updatePendingSaveState(current.slug, current.family, {
            state: 'pending-review',
            outstanding: [],
            reason: err.message,
            merged: false,
            mergeSha: null,
            reconciled: false,
            expectedPrSha: current.prSha,
            ...nextBackoffFor('pending-review'),
          });
          return { action: updated ? 'pending' : 'stale' };
        }
        throw err;
      }
      let queueOn = false;
      if (typeof this.github.pullRequestQueue === 'function') {
        try {
          queueOn = (await this.github.pullRequestQueue(repo, current.prNumber)).enabled === true;
        } catch {
          queueOn = false;
        }
      }
      if (isBehindBase(fresh) && !queueOn) {
        const updated = await this.updatePendingSaveState(current.slug, current.family, {
          state: 'behind-base',
          outstanding: [],
          reason: 'the fleet base branch moved; the pull request is behind and was not merged',
          merged: false,
          mergeSha: null,
          reconciled: false,
          expectedPrSha: current.prSha,
          ...nextBackoffFor('behind-base'),
        });
        return { action: updated ? 'blocked' : 'stale' };
      }
      const result = await landPullRequest(this.github, repo, current.prNumber, {
        method: 'squash',
        sha: fresh.headSha,
        title: `${fresh.title} (#${current.prNumber})`,
        base: fresh.baseRef,
      });
      if (result.queued && !result.merged) {
        const updated = await this.updatePendingSaveState(current.slug, current.family, {
          state: 'queued',
          outstanding: [],
          reason: result.message || 'enqueued in the merge queue',
          merged: false,
          mergeSha: null,
          reconciled: false,
          expectedPrSha: current.prSha,
          ...nextBackoffFor('queued'),
        });
        return { action: updated ? 'queued' : 'stale' };
      }
      if (result.merged) {
        const mergeSha = result.sha || fresh.headSha;
        const reconciled = gatewayMatches;
        const reason = reconciled
          ? 'pull request merged and gateway reconciled'
          : 'pull request merged; waiting for the gateway to reconcile';
        const updated = await this.updatePendingSaveState(current.slug, current.family, {
          state: 'merged',
          outstanding: [],
          reason,
          merged: true,
          mergeSha,
          reconciled,
          expectedPrSha: current.prSha,
          nextAttemptAt: null,
        });
        if (!updated) return { action: 'stale' };
        await this.audit.append({
          slug: current.slug,
          event: 'model-auth.default-model.merged',
          actor: current.actor || 'system:model-auth-reconciler',
          subject: current.family,
          data: {
            model: current.requestedModel,
            from: currentModel ?? current.fromModel ?? null,
            path: current.path,
            pr: {
              number: current.prNumber,
              url: current.prUrl,
              branch: current.prBranch,
              merged: true,
              mergeSha,
            },
            mergeClass: gate.mergeClass,
            approval: gate.approval,
          },
        });
        return { action: 'merged' };
      }
      const updated = await this.updatePendingSaveState(current.slug, current.family, {
        state: 'not-merged',
        outstanding: [],
        reason: `GitHub refused the merge: ${result.message || 'unknown reason'}`,
        merged: false,
        mergeSha: null,
        reconciled: false,
        expectedPrSha: current.prSha,
        nextAttemptAt: null,
      });
      return { action: updated ? 'refused' : 'stale' };
    } catch (err) {
      if (err instanceof HttpError && (err.status === 403 || err.status === 409)) {
        const updated = await this.updatePendingSaveState(current.slug, current.family, {
          state: 'not-merged',
          outstanding: [],
          reason: err.message,
          merged: false,
          mergeSha: null,
          reconciled: false,
          expectedPrSha: current.prSha,
          nextAttemptAt: null,
        });
        return { action: updated ? 'refused' : 'stale' };
      }
      throw err;
    }
  }

  async getAssistantPrefs() {
    const { rows } = await this.pool.query(
      `SELECT slug, failover_order AS "failoverOrder", default_models AS "defaultModels",
              updated_by AS "updatedBy", updated_at AS "updatedAt"
       FROM assistant_model_prefs WHERE slug = $1`,
      [HUB_ASSISTANT_SLUG],
    );
    const row = rows[0] || null;
    const failoverOrder =
      Array.isArray(row?.failoverOrder) && row.failoverOrder.length
        ? row.failoverOrder
        : [...DEFAULT_ASSISTANT_FAILOVER_ORDER];
    const defaultModels =
      row?.defaultModels &&
      typeof row.defaultModels === 'object' &&
      !Array.isArray(row.defaultModels)
        ? { ...row.defaultModels }
        : {};
    return { persisted: Boolean(row), failoverOrder, defaultModels };
  }

  async getAssistantConfig() {
    const { failoverOrder, defaultModels } = await this.getAssistantPrefs();
    return { failoverOrder, defaultModels };
  }

  async getGatewayPrefs(slug) {
    const { rows } = await this.pool.query(
      `SELECT slug, failover_order AS "failoverOrder", default_models AS "defaultModels",
              role_models AS "roleModels",
              updated_by AS "updatedBy", updated_at AS "updatedAt"
       FROM assistant_model_prefs WHERE slug = $1`,
      [slug],
    );
    const row = rows[0] || null;
    let failoverOrder = [...DEFAULT_GATEWAY_FAILOVER_ORDER];
    if (Array.isArray(row?.failoverOrder) && row.failoverOrder.length) {
      try {
        failoverOrder = validateGatewayFailoverOrder(row.failoverOrder);
      } catch {
        failoverOrder = [...DEFAULT_GATEWAY_FAILOVER_ORDER];
      }
    }
    return {
      persisted: Boolean(row),
      failoverOrder,
      roleModels: normalizeRoleModels(row?.roleModels),
      defaultModels:
        row?.defaultModels &&
        typeof row.defaultModels === 'object' &&
        !Array.isArray(row.defaultModels)
          ? row.defaultModels
          : {},
    };
  }

  async getTenantConfig(slug) {
    if (isHubAssistantSlug(slug)) return this.getAssistantConfig();
    const { failoverOrder, roleModels } = await this.getGatewayPrefs(slug);
    const row = await this.row(slug);
    return {
      failoverOrder,
      roleModels: runtimeRoleModels(roleModels, row?.agents, this.now()),
    };
  }

  /**
   * Roles and the subscription models this gateway can actually serve.
   * `model: null` on a role means inherit.
   */
  async readRoleModels(slug) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(400, 'hub-assistant has no gateway role models');
    const nowMs = this.now();
    const row = await this.row(slug);
    const { roleModels } = await this.getGatewayPrefs(slug);
    return {
      slug,
      roles: [...ROLE_MODEL_IDS],
      roleModels,
      options: roleModelChoices(row?.agents, nowMs),
    };
  }

  /**
   * Set or clear one role's subscription ref. `model` null or `inherit` clears it.
   * The ref must be a submittable model on a signed-in gateway subscription.
   * The default-model fleet save does not write this map.
   */
  async saveRoleModel(slug, body, principal) {
    if (isHubAssistantSlug(slug))
      throw new HttpError(400, 'hub-assistant has no gateway role models');
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const role = typeof b.role === 'string' ? b.role.trim() : '';
    if (!ROLE_MODEL_IDS.includes(role))
      throw new HttpError(400, `role must be one of ${ROLE_MODEL_IDS.join(', ')}`);
    const raw = b.model;
    const clearing = raw == null || raw === '' || raw === 'inherit';
    let model = null;
    if (!clearing) {
      model = typeof raw === 'string' ? raw.trim() : '';
      if (!isGatewaySubscriptionRef(model))
        throw new HttpError(400, 'model must be a subscription ref or inherit');
      const family = model.split('/')[0];
      const nowMs = this.now();
      const row = await this.row(slug);
      refuseWithoutSubscriptionAuth(
        slug,
        slug === this.hubSlug ? 'hub' : 'spoke',
        family,
        row?.agents,
        nowMs,
      );
      const allowed = roleModelChoices(row?.agents, nowMs);
      if (!allowed.some((opt) => opt.id === model))
        throw new HttpError(422, `${model} is not a model this gateway's subscription can serve`);
    }
    const prev = await this.getGatewayPrefs(slug);
    const actor = actorOf(principal);
    // One statement updates a single role. A concurrent save of another role
    // must not replace the whole map with a stale copy.
    if (model) {
      await this.pool.query(
        `INSERT INTO assistant_model_prefs (slug, failover_order, default_models, role_models, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, jsonb_build_object($4::text, $5::text), $6, now())
         ON CONFLICT (slug) DO UPDATE SET
           role_models = jsonb_set(COALESCE(assistant_model_prefs.role_models, '{}'::jsonb), ARRAY[$4::text], to_jsonb($5::text), true),
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          slug,
          JSON.stringify(prev.failoverOrder),
          JSON.stringify(prev.defaultModels || {}),
          role,
          model,
          actor,
        ],
      );
    } else {
      await this.pool.query(
        `INSERT INTO assistant_model_prefs (slug, failover_order, default_models, role_models, updated_by, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, '{}'::jsonb, $4, now())
         ON CONFLICT (slug) DO UPDATE SET
           role_models = COALESCE(assistant_model_prefs.role_models, '{}'::jsonb) - $5::text,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()`,
        [
          slug,
          JSON.stringify(prev.failoverOrder),
          JSON.stringify(prev.defaultModels || {}),
          actor,
          role,
        ],
      );
    }
    const roleModels = (await this.getGatewayPrefs(slug)).roleModels;
    await this.audit.append({
      slug,
      event: 'model-auth.role-model.saved',
      actor,
      subject: role,
      data: { role, model, previous: prev.roleModels[role] ?? null, roleModels },
    });
    let refreshed = false;
    if (this.directives?.create) {
      try {
        await this.directives.create(
          slug,
          {
            type: 'model-auth-refresh',
            params: {},
            reason: `role model saved by ${actor}`,
          },
          principal,
        );
        refreshed = true;
      } catch {
        // The next sidecar tick still loads the saved map.
      }
    }
    return { slug, role, model, roleModels, inherited: !model, refreshed };
  }

  async saveGatewayFailover(slug, body, principal) {
    const b = plainObject(body, 'body');
    const failoverOrder = validateGatewayFailoverOrder(b.failoverOrder);
    const prev = await this.getGatewayPrefs(slug);
    const actor = actorOf(principal);
    await this.pool.query(
      `INSERT INTO assistant_model_prefs (slug, failover_order, default_models, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (slug) DO UPDATE SET failover_order = EXCLUDED.failover_order, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [slug, JSON.stringify(failoverOrder), JSON.stringify({}), actor],
    );
    await this.audit.append({
      slug,
      event: 'model-auth.failover.saved',
      actor,
      subject: 'failover',
      data: { failoverOrder, previousOrder: prev.failoverOrder },
    });
    let refreshed = false;
    if (this.directives?.create) {
      try {
        await this.directives.create(
          slug,
          {
            type: 'model-auth-refresh',
            params: {},
            reason: `failover order saved by ${actor}`,
          },
          principal,
        );
        refreshed = true;
      } catch {
        // Best-effort immediate hot-reload; next sidecar tick applies it if a directive is in flight.
      }
    }
    return {
      slug,
      failoverOrder,
      refreshed,
    };
  }

  async saveAssistantFailover(body, principal) {
    const b = plainObject(body, 'body');
    const failoverOrder = validateFailoverOrder(b.failoverOrder);
    const prev = await this.getAssistantPrefs();
    const actor = actorOf(principal);
    await this.pool.query(
      `INSERT INTO assistant_model_prefs (slug, failover_order, default_models, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (slug) DO UPDATE SET failover_order = EXCLUDED.failover_order, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [
        HUB_ASSISTANT_SLUG,
        JSON.stringify(failoverOrder),
        JSON.stringify(prev.defaultModels),
        actor,
      ],
    );
    await this.audit.append({
      slug: HUB_ASSISTANT_SLUG,
      event: 'model-auth.failover.saved',
      actor,
      subject: 'failover',
      data: { failoverOrder, previousOrder: prev.failoverOrder },
    });
    return {
      slug: HUB_ASSISTANT_SLUG,
      failoverOrder,
      defaultModels: prev.defaultModels,
    };
  }

  async saveAssistantDefaultModel(body, principal) {
    const b = plainObject(body, 'body');
    const provider = normalizeAssistantProvider(b.provider ?? b.family);
    if (!provider) {
      throw new HttpError(400, `provider must be one of ${ASSISTANT_PROVIDERS.join(', ')}`);
    }
    const rawModel = b.model ?? b.modelId;
    const model = typeof rawModel === 'string' ? rawModel.trim() : '';
    if (!ASSISTANT_MODEL_ID_RE.test(model)) {
      throw new HttpError(400, `modelId must match ${ASSISTANT_MODEL_ID_RE}`);
    }
    const prev = await this.getAssistantPrefs();
    const previous = prev.defaultModels[provider] ?? null;
    const defaultModels = { ...prev.defaultModels, [provider]: model };
    const actor = actorOf(principal);
    await this.pool.query(
      `INSERT INTO assistant_model_prefs (slug, failover_order, default_models, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (slug) DO UPDATE SET default_models = EXCLUDED.default_models, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [
        HUB_ASSISTANT_SLUG,
        JSON.stringify(prev.failoverOrder),
        JSON.stringify(defaultModels),
        actor,
      ],
    );
    await this.audit.append({
      slug: HUB_ASSISTANT_SLUG,
      event: 'model-auth.default-model.saved',
      actor,
      subject: provider,
      data: {
        provider,
        model,
        from: previous,
        target: HUB_ASSISTANT_SLUG,
        persisted: true,
      },
    });
    return {
      slug: HUB_ASSISTANT_SLUG,
      target: HUB_ASSISTANT_SLUG,
      family: provider,
      provider,
      model,
      modelId: model,
      from: previous,
      merged: true,
      persisted: true,
      failoverOrder: prev.failoverOrder,
      defaultModels,
    };
  }

  async row(slug) {
    const { rows } = await this.pool.query(
      `SELECT slug, reported_at AS "reportedAt", agents, failover_order AS "failoverOrder", capabilities, seats, received_at AS "receivedAt" FROM model_auth_status WHERE slug = $1`,
      [slug],
    );
    return rows[0] || null;
  }

  /** Store the sidecar's report; audit one `model-auth.state.changed` per provider whose derived state moved. */
  async put(slug, input, principal) {
    const nowMs = this.now();
    const before = await this.row(slug);
    const failoverJson = input.failoverOrder ? JSON.stringify(input.failoverOrder) : null;
    await this.pool.query(
      // capabilities and seats are replaced by every report, never kept from an older one: a report without them
      // (an older sidecar) stores NULL, which reads as "not reported".
      `INSERT INTO model_auth_status (slug, reported_at, agents, failover_order, capabilities, seats, received_at) VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (slug) DO UPDATE SET reported_at = EXCLUDED.reported_at, agents = EXCLUDED.agents, failover_order = COALESCE(EXCLUDED.failover_order, model_auth_status.failover_order), capabilities = EXCLUDED.capabilities, seats = EXCLUDED.seats, received_at = now()`,
      [
        slug,
        input.reportedAt,
        JSON.stringify(input.agents),
        failoverJson,
        input.capabilities ? JSON.stringify(input.capabilities) : null,
        input.seats ? JSON.stringify(input.seats) : null,
      ],
    );
    const prev = stateMap(before?.agents, nowMs);
    const next = stateMap(input.agents, nowMs);
    const actor = principal.kind === 'tenant' ? `sidecar:${principal.slug}` : actorOf(principal);
    const changes = [];
    for (const key of new Set([...prev.keys(), ...next.keys()])) {
      const from = prev.get(key) ?? null;
      const to = next.get(key) ?? null;
      if (from === to) continue;
      const [agentId, provider] = key.split('/');
      changes.push({ agentId, provider, from, to });
    }
    for (const c of changes)
      await this.audit.append({
        slug,
        event: 'model-auth.state.changed',
        actor,
        subject: `${c.agentId}/${c.provider}`,
        data: c,
      });
    const pendingRows = await this.pendingSavesForSlug(slug);
    for (const pending of pendingRows) {
      if (pending.merged !== true && pending.state !== 'closed') continue;
      const reported = reportedDefaultModelForAgents(input.agents, pending.family, nowMs);
      if (reported && reported === pending.requestedModel) {
        await this.markPendingSaveReconciled(slug, pending.family, pending.requestedModel).catch(
          () => {},
        );
      }
    }
    return {
      slug,
      reportedAt: input.reportedAt,
      agents: input.agents.length,
      changes: changes.length,
    };
  }

  async lastDirective(slug) {
    if (!this.directives) return null;
    const [d] = await this.directives.list(slug, { limit: 1, types: MODEL_AUTH_TYPES });
    return d || null;
  }

  /** Spoke jobs need the sidecar. Hub jobs need the hub gateway. No topology is not ready. */
  codingTransportReady(slug) {
    return transportReadyFor({
      hubSlug: this.codingHubSlug,
      slug,
      spokeCoding: this.spokeCoding,
      codingGateway: this.codingGateway,
    });
  }

  /** Same hop claim uses, including a spoke sidecar that advertises /coding-turn. */
  async codingTransportReadyNow(slug) {
    if (!this.codingTransportReady(slug)) return false;
    if (typeof this.spokeCoding?.supports !== 'function') return true;
    const hub = String(this.codingHubSlug || '').trim();
    const job = String(slug || '').trim();
    if (!hub || !job || job === hub) return true;
    return this.spokeCoding.supports(slug);
  }

  view(slug, row, last, prefs = null, transportReady = undefined, pendingSaves = null) {
    const nowMs = this.now();
    const reportedAt = row?.reportedAt ? new Date(row.reportedAt).toISOString() : null;
    const terminal = this.directives?.terminal;
    const base = {
      slug,
      reportedAt,
      stale: !reportedAt || nowMs - Date.parse(reportedAt) > STALE_AFTER_MS,
      agents: withStates(row?.agents, nowMs),
      lastDirective: lastDirectiveView(last, { terminal, nowMs }),
    };
    if (!isHubAssistantSlug(slug)) {
      // null means the sidecar has not reported it (an older image), never "none".
      base.capabilities = Array.isArray(row?.capabilities) ? row.capabilities : null;
      base.seats = Array.isArray(row?.seats) ? row.seats : null;
      base.management = this.management(slug);
      const failover = prefs?.persisted ? prefs.failoverOrder : row?.failoverOrder;
      base.codingRoute = codingBillingRoute({
        configuredModel: this.runnerModel,
        order: failover,
        providers: providersFromStatus(base),
        harness: this.codingHarness,
        transportReady:
          typeof transportReady === 'boolean' ? transportReady : this.codingTransportReady(slug),
        codingModel: runtimeRoleModels(prefs?.roleModels, base.agents, nowMs).coding || null,
      });
      base.roleModels = normalizeRoleModels(prefs?.roleModels);
      const offered = new Set(roleModelChoices(base.agents, nowMs).map((opt) => opt.id));
      base.unavailableRoleModels = Object.keys(base.roleModels).filter(
        (role) => !offered.has(base.roleModels[role]),
      );
      if (pendingSaves && Object.keys(pendingSaves).length > 0) {
        base.pendingSaves = pendingSaves;
      }
    }
    if (isHubAssistantSlug(slug) && prefs) {
      base.transport = 'pull';
      base.failoverOrder = prefs.persisted
        ? prefs.failoverOrder
        : row?.failoverOrder || prefs.failoverOrder;
      base.defaultModels = prefs.defaultModels;
    } else if (!isHubAssistantSlug(slug) && prefs?.persisted) {
      base.failoverOrder = prefs.failoverOrder;
    }
    return base;
  }

  /** `GET /api/tenants/:slug/model-auth` (hub readers, or the tenant token of that slug). */
  async read(slug) {
    const [row, last, prefs, pendingRows] = await Promise.all([
      this.row(slug),
      this.lastDirective(slug),
      isHubAssistantSlug(slug) ? this.getAssistantPrefs() : this.getGatewayPrefs(slug),
      isHubAssistantSlug(slug) ? Promise.resolve([]) : this.pendingSavesForSlug(slug),
    ]);
    const pendingSaves = isHubAssistantSlug(slug)
      ? null
      : await this.buildPendingSavesMap(slug, row?.agents, pendingRows, this.now());
    return this.view(
      slug,
      row,
      last,
      prefs,
      await this.codingTransportReadyNow(slug),
      pendingSaves,
    );
  }

  /** `GET /api/fleet/model-auth`: every tenant in the read model, same shape, hub readers only. */
  async fleet() {
    const list = this.tenants ? await this.tenants.list() : [];
    const [{ rows }, prefsRes, allPending] = await Promise.all([
      this.pool.query(
        `SELECT slug, reported_at AS "reportedAt", agents, failover_order AS "failoverOrder", capabilities, seats, received_at AS "receivedAt" FROM model_auth_status`,
      ),
      this.pool.query(
        `SELECT slug, failover_order AS "failoverOrder", default_models AS "defaultModels",
                role_models AS "roleModels" FROM assistant_model_prefs`,
      ),
      this.allUnreconciledSaves(),
    ]);
    const bySlug = new Map(rows.map((r) => [r.slug, r]));
    const prefsBySlug = new Map((prefsRes?.rows || []).map((r) => [r.slug, r]));
    const pendingBySlug = new Map();
    for (const p of allPending || []) {
      if (!pendingBySlug.has(p.slug)) pendingBySlug.set(p.slug, []);
      pendingBySlug.get(p.slug).push(p);
    }
    const slugs = [...new Set([...list.map((t) => t.slug), ...rows.map((r) => r.slug)])].sort();
    const assistantPrefs = slugs.includes(HUB_ASSISTANT_SLUG)
      ? await this.getAssistantPrefs()
      : null;
    const nowMs = this.now();
    const tenants = [];
    for (const slug of slugs) {
      let prefs = null;
      if (isHubAssistantSlug(slug)) {
        prefs = assistantPrefs;
      } else {
        const prefRow = prefsBySlug.get(slug);
        let failoverOrder = [...DEFAULT_GATEWAY_FAILOVER_ORDER];
        if (Array.isArray(prefRow?.failoverOrder) && prefRow.failoverOrder.length) {
          try {
            failoverOrder = validateGatewayFailoverOrder(prefRow.failoverOrder);
          } catch {
            failoverOrder = [...DEFAULT_GATEWAY_FAILOVER_ORDER];
          }
        }
        prefs = {
          persisted: Boolean(prefRow),
          failoverOrder,
          roleModels: normalizeRoleModels(prefRow?.roleModels),
        };
      }
      const statusRow = bySlug.get(slug);
      const pendingSaves = isHubAssistantSlug(slug)
        ? null
        : await this.buildPendingSavesMap(slug, statusRow?.agents, pendingBySlug.get(slug), nowMs);
      tenants.push(
        this.view(
          slug,
          statusRow,
          await this.lastDirective(slug),
          prefs,
          await this.codingTransportReadyNow(slug),
          pendingSaves,
        ),
      );
    }
    return { tenants };
  }

  /**
   * `GET /api/fleet/model-auth/overview`: the fleet status a read-only viewer may see. Per tenant
   * and provider only the state, expiry, cooldown and default model; the served families with their egress probe;
   * the seat policies. No account, quota, usage, model list, or directive.
   */
  async overview() {
    const { tenants } = await this.fleet();
    return {
      tenants: tenants.map((t) => {
        const out = {
          slug: t.slug,
          reportedAt: t.reportedAt,
          stale: t.stale,
          agents: (t.agents || []).map((a) => ({
            agentId: a.agentId,
            ...(Array.isArray(a.chain) ? { chain: a.chain } : {}),
            providers: (a.providers || []).map((p) => ({
              provider: p.provider,
              status: p.status ?? null,
              state: p.state,
              ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
              ...(p.health ? { health: p.health } : {}),
              ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
            })),
          })),
        };
        for (const k of [
          'transport',
          'failoverOrder',
          'capabilities',
          'seats',
          'management',
          'codingRoute',
          'roleModels',
          'unavailableRoleModels',
        ])
          if (t[k] !== undefined) out[k] = t[k];
        return out;
      }),
    };
  }
}

const ACTOR_EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+$/;
const ACTOR_MAX = 200;

/**
 * Spoke Pulse (MS04b) starts and cancels model sign-ins with the tenant token and names the signed-in Pulse admin in
 * an optional body `actor: {email, name?}` (each at most 200 characters). Returns the principal to hand to
 * Directives.create / cancel: requester `tenant:<slug> (pulse: <email>)` plus `onBehalfOf` for the audit data.
 * The actor is a claim by the tenant's own Pulse, recorded for attribution, never used for authorization.
 */
export function pulseActorOf(principal, raw) {
  if (raw == null) return principal;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(400, 'actor must be an object {email, name?}');
  const email = typeof raw.email === 'string' ? raw.email.trim() : '';
  if (!email || email.length > ACTOR_MAX || !ACTOR_EMAIL_RE.test(email))
    throw new HttpError(
      400,
      `actor.email must be an email address of at most ${ACTOR_MAX} characters`,
    );
  let name = null;
  if (raw.name != null && raw.name !== '') {
    if (typeof raw.name !== 'string') throw new HttpError(400, 'actor.name must be a string');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    name = raw.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (name.length > ACTOR_MAX)
      throw new HttpError(400, `actor.name is at most ${ACTOR_MAX} characters`);
  }
  const onBehalfOf = name ? { via: 'pulse', email, name } : { via: 'pulse', email };
  return { ...principal, requester: `${actorOf(principal)} (pulse: ${email})`, onBehalfOf };
}

/** MODEL_AUTH_VERIFICATION_HOSTS: comma list of host suffixes; empty = the defaults. */
export function parseVerificationHosts(raw) {
  const list = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const h of list)
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h))
      throw new Error(`MODEL_AUTH_VERIFICATION_HOSTS: ${h} is not a host name`);
  return list.length ? list : [...DEFAULT_VERIFICATION_HOSTS];
}
