// #2506: Owner-gated Platform Capabilities & opt-ins read model + GitOps fleet PR service.
// Never mutates live Kubernetes pods directly. All changes open a signed GitOps PR updating
// `hub/values.yaml` in the configured fleet repository while preserving YAML comments and layout.
// Fails closed (401/403) for non-owners (`!coreApproval`), spokes, and non-human principals.

import { isMap, isScalar, parseDocument } from 'yaml';
import { HttpError } from './http.js';

export const CAPABILITY_KEYS = Object.freeze([
  'partnerTelemetry',
  'reviewAllSources',
  'githubPlatformExtensions',
  'antigravityDispatch',
  'agentProfiles',
  'spokeHandoffs',
  'githubGovernance',
  'publishRunner',
]);

export const ANTIGRAVITY_TRANSPORTS = Object.freeze(['webhook', 'queue']);
export const DEFAULT_PUBLISH_RUNNER_LABEL = 'axle-publish-runner';
export const DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE = 'arc-systems';
export const DEFAULT_PUBLISH_RUNNER_NAMESPACE = 'arc-runners';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const RUNNER_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const K8S_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_LIST_ITEMS = 50;
const MAX_EMAIL_ITEMS = 25;

const ALLOWED_FIELDS = Object.freeze({
  partnerTelemetry: new Set(['enabled']),
  reviewAllSources: new Set(['enabled']),
  githubPlatformExtensions: new Set(['enabled', 'subIssuesLinkEnabled']),
  antigravityDispatch: new Set(['enabled', 'allowedRepos', 'transport']),
  agentProfiles: new Set(['enabled']),
  spokeHandoffs: new Set(['enabled']),
  githubGovernance: new Set(['enabled', 'trackedRepos', 'policyRepo', 'ownerEmails']),
  publishRunner: new Set(['enabled', 'runnerLabel', 'systemNamespace', 'runnerNamespace']),
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function assertAllowedKeys(obj, allowed, label) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new HttpError(400, `unknown field ${label}.${k}`);
    }
  }
}

function assertBoolean(val, label) {
  if (typeof val !== 'boolean') {
    throw new HttpError(400, `${label} must be a boolean`);
  }
  return val;
}

function normalizeRepoList(raw, label) {
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `${label} must be an array of owner/repo strings`);
  }
  if (raw.length > MAX_LIST_ITEMS) {
    throw new HttpError(400, `${label} may contain at most ${MAX_LIST_ITEMS} repositories`);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, `${label} entries must be owner/repo strings`);
    }
    const clean = item.trim();
    if (!REPO_RE.test(clean)) {
      throw new HttpError(400, `${label} entry "${clean}" must match owner/repo`);
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function normalizeEmailList(raw, label) {
  if (!Array.isArray(raw)) {
    throw new HttpError(400, `${label} must be an array of email addresses`);
  }
  if (raw.length > MAX_EMAIL_ITEMS) {
    throw new HttpError(400, `${label} may contain at most ${MAX_EMAIL_ITEMS} emails`);
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, `${label} entries must be email strings`);
    }
    const clean = item.trim().toLowerCase();
    if (!EMAIL_RE.test(clean) || clean.length > 254) {
      throw new HttpError(400, `${label} entry "${clean}" is not a valid email address`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizePolicyRepo(raw, label) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${label} must be a string`);
  }
  const clean = raw.trim();
  if (clean && !REPO_RE.test(clean)) {
    throw new HttpError(400, `${label} must be empty or match owner/repo`);
  }
  return clean;
}

function arrayEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cleanStringList(raw, { lowercase = false } = {}) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const val = lowercase ? item.trim().toLowerCase() : item.trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(val);
    }
  }
  return out;
}

function countSpokeHandoffRoutes(rawRoutes) {
  if (Array.isArray(rawRoutes)) return rawRoutes.length;
  const text = String(rawRoutes || '').trim();
  if (!text) return 0;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function setYamlPath(doc, path, value) {
  for (let i = 0; i < path.length - 1; i += 1) {
    const prefix = path.slice(0, i + 1);
    const node = doc.getIn(prefix, true);
    if (node == null || (isScalar(node) && node.value == null)) {
      const mapNode = doc.createNode({});
      mapNode.flow = false;
      doc.setIn(prefix, mapNode);
    } else if (isMap(node)) {
      if (node.flow && node.items.length === 0) node.flow = false;
    } else {
      throw new HttpError(422, `fleet values path ${prefix.join('.')} is not a YAML mapping`);
    }
  }
  if (Array.isArray(value)) {
    const seqNode = doc.createNode(value);
    if (value.length > 0) seqNode.flow = false;
    doc.setIn(path, seqNode);
  } else {
    doc.setIn(path, value);
  }
}

/**
 * Extract the 8 managed capability states from a parsed `hub/values.yaml` object.
 */
export function extractCapabilitiesFromObject(obj = {}) {
  const root = isPlainObject(obj) ? obj : {};
  const pt = isPlainObject(root.partnerTelemetry) ? root.partnerTelemetry : {};
  const ca = isPlainObject(root.controlApi) ? root.controlApi : {};
  const rv = isPlainObject(ca.reviewer) ? ca.reviewer : {};
  const gpe = isPlainObject(root.githubPlatformExtensions) ? root.githubPlatformExtensions : {};
  const agd = isPlainObject(root.antigravityDispatch) ? root.antigravityDispatch : {};
  const ap = isPlainObject(root.agentProfiles) ? root.agentProfiles : {};
  const sh = isPlainObject(root.spokeHandoffs) ? root.spokeHandoffs : {};
  const gg = isPlainObject(root.githubGovernance) ? root.githubGovernance : {};
  const cloudObj = isPlainObject(root.cloud) ? root.cloud : {};
  const azureObj = isPlainObject(cloudObj.azure) ? cloudObj.azure : {};
  const psObj = isPlainObject(root.platformSecrets) ? root.platformSecrets : {};
  const extraNamespaces = cleanStringList(psObj.extraNamespaces);
  const runnerLabel =
    typeof azureObj.publishRunner === 'string' ? azureObj.publishRunner.trim() : '';

  const gpeEnabled = gpe.enabled === true;
  const agdTransport = ANTIGRAVITY_TRANSPORTS.includes(agd.transport) ? agd.transport : 'webhook';

  return {
    partnerTelemetry: { enabled: pt.enabled === true },
    reviewAllSources: { enabled: rv.reviewAllSources === true },
    githubPlatformExtensions: {
      enabled: gpeEnabled,
      subIssuesLinkEnabled: gpeEnabled && gpe.subIssuesLinkEnabled === true,
    },
    antigravityDispatch: {
      enabled: agd.enabled === true,
      allowedRepos: cleanStringList(agd.allowedRepos),
      transport: agdTransport,
    },
    agentProfiles: { enabled: ap.enabled === true },
    spokeHandoffs: { enabled: sh.enabled === true },
    githubGovernance: {
      enabled: gg.enabled === true,
      trackedRepos: cleanStringList(gg.trackedRepos),
      policyRepo: typeof gg.policyRepo === 'string' ? gg.policyRepo.trim() : '',
      ownerEmails: cleanStringList(gg.ownerEmails, { lowercase: true }),
    },
    publishRunner: {
      enabled: Boolean(runnerLabel),
      runnerLabel,
      systemNamespace: DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE,
      runnerNamespace: DEFAULT_PUBLISH_RUNNER_NAMESPACE,
      extraNamespaces,
    },
  };
}

/**
 * Validate requested capability toggles and patch `hub/values.yaml` in place while preserving
 * YAML comments, formatting, and untouched sections. Fails closed on unknown keys, invalid
 * formats, unsatisfied dependencies, or no-op proposals.
 */
export function applyCapabilitiesProposal(currentYamlText, proposal = {}) {
  if (!isPlainObject(proposal)) {
    throw new HttpError(400, 'proposal body must be a JSON object');
  }
  assertAllowedKeys(proposal, new Set(['capabilities', 'reason']), 'body');
  if (!isPlainObject(proposal.capabilities) || Object.keys(proposal.capabilities).length === 0) {
    throw new HttpError(400, 'capabilities object with at least one capability change is required');
  }
  if (proposal.reason !== undefined && typeof proposal.reason !== 'string') {
    throw new HttpError(400, 'reason must be a string');
  }

  const allowedTop = new Set(CAPABILITY_KEYS);
  assertAllowedKeys(proposal.capabilities, allowedTop, 'capabilities');

  const rawText = String(currentYamlText || '');
  if (!rawText.trim()) {
    throw new HttpError(404, 'fleet hub/values.yaml is empty');
  }
  const doc = parseDocument(rawText);
  if (doc.errors?.length) {
    throw new HttpError(422, `fleet hub/values.yaml is invalid: ${doc.errors[0].message}`);
  }
  const parsed = doc.toJS();
  if (!isPlainObject(parsed)) {
    throw new HttpError(422, 'fleet hub/values.yaml must be a YAML mapping');
  }

  const before = extractCapabilitiesFromObject(parsed);
  const after = {
    partnerTelemetry: { ...before.partnerTelemetry },
    reviewAllSources: { ...before.reviewAllSources },
    githubPlatformExtensions: { ...before.githubPlatformExtensions },
    antigravityDispatch: {
      ...before.antigravityDispatch,
      allowedRepos: [...before.antigravityDispatch.allowedRepos],
    },
    agentProfiles: { ...before.agentProfiles },
    spokeHandoffs: { ...before.spokeHandoffs },
    githubGovernance: {
      ...before.githubGovernance,
      trackedRepos: [...before.githubGovernance.trackedRepos],
      ownerEmails: [...before.githubGovernance.ownerEmails],
    },
    publishRunner: {
      ...before.publishRunner,
      extraNamespaces: [...before.publishRunner.extraNamespaces],
    },
  };

  const changes = [];
  const caps = proposal.capabilities;

  if (caps.partnerTelemetry !== undefined) {
    if (!isPlainObject(caps.partnerTelemetry)) {
      throw new HttpError(400, 'capabilities.partnerTelemetry must be an object');
    }
    assertAllowedKeys(
      caps.partnerTelemetry,
      ALLOWED_FIELDS.partnerTelemetry,
      'capabilities.partnerTelemetry',
    );
    if (caps.partnerTelemetry.enabled !== undefined) {
      const next = assertBoolean(
        caps.partnerTelemetry.enabled,
        'capabilities.partnerTelemetry.enabled',
      );
      if (next !== before.partnerTelemetry.enabled) {
        setYamlPath(doc, ['partnerTelemetry', 'enabled'], next);
        after.partnerTelemetry.enabled = next;
        changes.push(`partnerTelemetry.enabled: ${before.partnerTelemetry.enabled} -> ${next}`);
      }
    }
  }

  if (caps.reviewAllSources !== undefined) {
    if (!isPlainObject(caps.reviewAllSources)) {
      throw new HttpError(400, 'capabilities.reviewAllSources must be an object');
    }
    assertAllowedKeys(
      caps.reviewAllSources,
      ALLOWED_FIELDS.reviewAllSources,
      'capabilities.reviewAllSources',
    );
    if (caps.reviewAllSources.enabled !== undefined) {
      const next = assertBoolean(
        caps.reviewAllSources.enabled,
        'capabilities.reviewAllSources.enabled',
      );
      if (next !== before.reviewAllSources.enabled) {
        setYamlPath(doc, ['controlApi', 'reviewer', 'reviewAllSources'], next);
        after.reviewAllSources.enabled = next;
        changes.push(
          `controlApi.reviewer.reviewAllSources: ${before.reviewAllSources.enabled} -> ${next}`,
        );
      }
    }
  }

  if (caps.githubPlatformExtensions !== undefined) {
    if (!isPlainObject(caps.githubPlatformExtensions)) {
      throw new HttpError(400, 'capabilities.githubPlatformExtensions must be an object');
    }
    assertAllowedKeys(
      caps.githubPlatformExtensions,
      ALLOWED_FIELDS.githubPlatformExtensions,
      'capabilities.githubPlatformExtensions',
    );
    const nextEnabled =
      caps.githubPlatformExtensions.enabled !== undefined
        ? assertBoolean(
            caps.githubPlatformExtensions.enabled,
            'capabilities.githubPlatformExtensions.enabled',
          )
        : before.githubPlatformExtensions.enabled;
    const rawSub =
      caps.githubPlatformExtensions.subIssuesLinkEnabled !== undefined
        ? assertBoolean(
            caps.githubPlatformExtensions.subIssuesLinkEnabled,
            'capabilities.githubPlatformExtensions.subIssuesLinkEnabled',
          )
        : undefined;
    if (!nextEnabled && rawSub === true) {
      throw new HttpError(
        400,
        'githubPlatformExtensions.subIssuesLinkEnabled requires githubPlatformExtensions.enabled to be true',
      );
    }
    const nextSub = !nextEnabled
      ? false
      : rawSub !== undefined
        ? rawSub
        : before.githubPlatformExtensions.subIssuesLinkEnabled;

    if (nextEnabled !== before.githubPlatformExtensions.enabled) {
      setYamlPath(doc, ['githubPlatformExtensions', 'enabled'], nextEnabled);
      after.githubPlatformExtensions.enabled = nextEnabled;
      changes.push(
        `githubPlatformExtensions.enabled: ${before.githubPlatformExtensions.enabled} -> ${nextEnabled}`,
      );
    }
    if (nextSub !== before.githubPlatformExtensions.subIssuesLinkEnabled) {
      setYamlPath(doc, ['githubPlatformExtensions', 'subIssuesLinkEnabled'], nextSub);
      after.githubPlatformExtensions.subIssuesLinkEnabled = nextSub;
      changes.push(
        `githubPlatformExtensions.subIssuesLinkEnabled: ${before.githubPlatformExtensions.subIssuesLinkEnabled} -> ${nextSub}`,
      );
    }
  }

  if (caps.antigravityDispatch !== undefined) {
    if (!isPlainObject(caps.antigravityDispatch)) {
      throw new HttpError(400, 'capabilities.antigravityDispatch must be an object');
    }
    assertAllowedKeys(
      caps.antigravityDispatch,
      ALLOWED_FIELDS.antigravityDispatch,
      'capabilities.antigravityDispatch',
    );
    const nextEnabled =
      caps.antigravityDispatch.enabled !== undefined
        ? assertBoolean(
            caps.antigravityDispatch.enabled,
            'capabilities.antigravityDispatch.enabled',
          )
        : before.antigravityDispatch.enabled;
    const nextRepos =
      caps.antigravityDispatch.allowedRepos !== undefined
        ? normalizeRepoList(
            caps.antigravityDispatch.allowedRepos,
            'capabilities.antigravityDispatch.allowedRepos',
          )
        : before.antigravityDispatch.allowedRepos;
    let nextTransport = before.antigravityDispatch.transport;
    if (caps.antigravityDispatch.transport !== undefined) {
      const t = String(caps.antigravityDispatch.transport);
      if (!ANTIGRAVITY_TRANSPORTS.includes(t)) {
        throw new HttpError(
          400,
          `capabilities.antigravityDispatch.transport must be one of ${ANTIGRAVITY_TRANSPORTS.join(', ')}`,
        );
      }
      nextTransport = t;
    }
    if (nextEnabled && nextRepos.length === 0) {
      throw new HttpError(
        400,
        'antigravityDispatch.allowedRepos must list at least one owner/repo when enabled',
      );
    }

    if (nextEnabled !== before.antigravityDispatch.enabled) {
      setYamlPath(doc, ['antigravityDispatch', 'enabled'], nextEnabled);
      after.antigravityDispatch.enabled = nextEnabled;
      changes.push(
        `antigravityDispatch.enabled: ${before.antigravityDispatch.enabled} -> ${nextEnabled}`,
      );
    }
    if (!arrayEqual(nextRepos, before.antigravityDispatch.allowedRepos)) {
      setYamlPath(doc, ['antigravityDispatch', 'allowedRepos'], nextRepos);
      after.antigravityDispatch.allowedRepos = nextRepos;
      changes.push(
        `antigravityDispatch.allowedRepos: [${before.antigravityDispatch.allowedRepos.join(', ')}] -> [${nextRepos.join(', ')}]`,
      );
    }
    if (nextTransport !== before.antigravityDispatch.transport) {
      setYamlPath(doc, ['antigravityDispatch', 'transport'], nextTransport);
      after.antigravityDispatch.transport = nextTransport;
      changes.push(
        `antigravityDispatch.transport: ${before.antigravityDispatch.transport} -> ${nextTransport}`,
      );
    }
  }

  if (caps.agentProfiles !== undefined) {
    if (!isPlainObject(caps.agentProfiles)) {
      throw new HttpError(400, 'capabilities.agentProfiles must be an object');
    }
    assertAllowedKeys(
      caps.agentProfiles,
      ALLOWED_FIELDS.agentProfiles,
      'capabilities.agentProfiles',
    );
    if (caps.agentProfiles.enabled !== undefined) {
      const next = assertBoolean(caps.agentProfiles.enabled, 'capabilities.agentProfiles.enabled');
      if (next !== before.agentProfiles.enabled) {
        setYamlPath(doc, ['agentProfiles', 'enabled'], next);
        after.agentProfiles.enabled = next;
        changes.push(`agentProfiles.enabled: ${before.agentProfiles.enabled} -> ${next}`);
      }
    }
  }

  if (caps.spokeHandoffs !== undefined) {
    if (!isPlainObject(caps.spokeHandoffs)) {
      throw new HttpError(400, 'capabilities.spokeHandoffs must be an object');
    }
    assertAllowedKeys(
      caps.spokeHandoffs,
      ALLOWED_FIELDS.spokeHandoffs,
      'capabilities.spokeHandoffs',
    );
    if (caps.spokeHandoffs.enabled !== undefined) {
      const next = assertBoolean(caps.spokeHandoffs.enabled, 'capabilities.spokeHandoffs.enabled');
      if (next !== before.spokeHandoffs.enabled) {
        setYamlPath(doc, ['spokeHandoffs', 'enabled'], next);
        after.spokeHandoffs.enabled = next;
        changes.push(`spokeHandoffs.enabled: ${before.spokeHandoffs.enabled} -> ${next}`);
      }
    }
  }

  if (caps.githubGovernance !== undefined) {
    if (!isPlainObject(caps.githubGovernance)) {
      throw new HttpError(400, 'capabilities.githubGovernance must be an object');
    }
    assertAllowedKeys(
      caps.githubGovernance,
      ALLOWED_FIELDS.githubGovernance,
      'capabilities.githubGovernance',
    );
    const nextEnabled =
      caps.githubGovernance.enabled !== undefined
        ? assertBoolean(caps.githubGovernance.enabled, 'capabilities.githubGovernance.enabled')
        : before.githubGovernance.enabled;
    const nextTracked =
      caps.githubGovernance.trackedRepos !== undefined
        ? normalizeRepoList(
            caps.githubGovernance.trackedRepos,
            'capabilities.githubGovernance.trackedRepos',
          )
        : before.githubGovernance.trackedRepos;
    const nextPolicyRepo =
      caps.githubGovernance.policyRepo !== undefined
        ? normalizePolicyRepo(
            caps.githubGovernance.policyRepo,
            'capabilities.githubGovernance.policyRepo',
          )
        : before.githubGovernance.policyRepo;
    const nextOwners =
      caps.githubGovernance.ownerEmails !== undefined
        ? normalizeEmailList(
            caps.githubGovernance.ownerEmails,
            'capabilities.githubGovernance.ownerEmails',
          )
        : before.githubGovernance.ownerEmails;

    if (nextEnabled && nextTracked.length === 0) {
      throw new HttpError(
        400,
        'githubGovernance.trackedRepos must list at least one owner/repo when enabled',
      );
    }
    if (nextEnabled && nextOwners.length === 0) {
      throw new HttpError(
        400,
        'githubGovernance.ownerEmails must list at least one owner email when enabled',
      );
    }

    if (nextEnabled !== before.githubGovernance.enabled) {
      setYamlPath(doc, ['githubGovernance', 'enabled'], nextEnabled);
      after.githubGovernance.enabled = nextEnabled;
      changes.push(
        `githubGovernance.enabled: ${before.githubGovernance.enabled} -> ${nextEnabled}`,
      );
    }
    if (!arrayEqual(nextTracked, before.githubGovernance.trackedRepos)) {
      setYamlPath(doc, ['githubGovernance', 'trackedRepos'], nextTracked);
      after.githubGovernance.trackedRepos = nextTracked;
      changes.push(
        `githubGovernance.trackedRepos: [${before.githubGovernance.trackedRepos.join(', ')}] -> [${nextTracked.join(', ')}]`,
      );
    }
    if (nextPolicyRepo !== before.githubGovernance.policyRepo) {
      setYamlPath(doc, ['githubGovernance', 'policyRepo'], nextPolicyRepo);
      after.githubGovernance.policyRepo = nextPolicyRepo;
      changes.push(
        `githubGovernance.policyRepo: "${before.githubGovernance.policyRepo}" -> "${nextPolicyRepo}"`,
      );
    }
    if (!arrayEqual(nextOwners, before.githubGovernance.ownerEmails)) {
      setYamlPath(doc, ['githubGovernance', 'ownerEmails'], nextOwners);
      after.githubGovernance.ownerEmails = nextOwners;
      changes.push(
        `githubGovernance.ownerEmails: ${before.githubGovernance.ownerEmails.length} -> ${nextOwners.length} owner(s)`,
      );
    }
  }

  if (caps.publishRunner !== undefined) {
    if (!isPlainObject(caps.publishRunner)) {
      throw new HttpError(400, 'capabilities.publishRunner must be an object');
    }
    assertAllowedKeys(
      caps.publishRunner,
      ALLOWED_FIELDS.publishRunner,
      'capabilities.publishRunner',
    );
    const nextEnabled =
      caps.publishRunner.enabled !== undefined
        ? assertBoolean(caps.publishRunner.enabled, 'capabilities.publishRunner.enabled')
        : before.publishRunner.enabled;
    let nextLabel = before.publishRunner.runnerLabel;
    if (caps.publishRunner.runnerLabel !== undefined) {
      if (typeof caps.publishRunner.runnerLabel !== 'string') {
        throw new HttpError(400, 'capabilities.publishRunner.runnerLabel must be a string');
      }
      nextLabel = caps.publishRunner.runnerLabel.trim();
    }
    let nextSystemNamespace = DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE;
    if (caps.publishRunner.systemNamespace !== undefined) {
      if (typeof caps.publishRunner.systemNamespace !== 'string') {
        throw new HttpError(400, 'capabilities.publishRunner.systemNamespace must be a string');
      }
      nextSystemNamespace = caps.publishRunner.systemNamespace.trim();
      if (!K8S_NAME_RE.test(nextSystemNamespace)) {
        throw new HttpError(
          400,
          'capabilities.publishRunner.systemNamespace must be a valid Kubernetes namespace name',
        );
      }
    }
    let nextRunnerNamespace = DEFAULT_PUBLISH_RUNNER_NAMESPACE;
    if (caps.publishRunner.runnerNamespace !== undefined) {
      if (typeof caps.publishRunner.runnerNamespace !== 'string') {
        throw new HttpError(400, 'capabilities.publishRunner.runnerNamespace must be a string');
      }
      nextRunnerNamespace = caps.publishRunner.runnerNamespace.trim();
      if (!K8S_NAME_RE.test(nextRunnerNamespace)) {
        throw new HttpError(
          400,
          'capabilities.publishRunner.runnerNamespace must be a valid Kubernetes namespace name',
        );
      }
    }

    if (nextEnabled) {
      const effectiveLabel = nextLabel || DEFAULT_PUBLISH_RUNNER_LABEL;
      if (!RUNNER_LABEL_RE.test(effectiveLabel)) {
        throw new HttpError(
          400,
          'capabilities.publishRunner.runnerLabel must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
        );
      }
      if (effectiveLabel !== before.publishRunner.runnerLabel) {
        setYamlPath(doc, ['cloud', 'azure', 'publishRunner'], effectiveLabel);
        after.publishRunner.runnerLabel = effectiveLabel;
        after.publishRunner.enabled = true;
        changes.push(
          `cloud.azure.publishRunner: "${before.publishRunner.runnerLabel}" -> "${effectiveLabel}"`,
        );
      }
      const nextExtra = [...before.publishRunner.extraNamespaces];
      for (const ns of [nextSystemNamespace, nextRunnerNamespace]) {
        if (!nextExtra.includes(ns)) nextExtra.push(ns);
      }
      if (!arrayEqual(nextExtra, before.publishRunner.extraNamespaces)) {
        setYamlPath(doc, ['platformSecrets', 'extraNamespaces'], nextExtra);
        after.publishRunner.extraNamespaces = nextExtra;
        after.publishRunner.systemNamespace = nextSystemNamespace;
        after.publishRunner.runnerNamespace = nextRunnerNamespace;
        changes.push(
          `platformSecrets.extraNamespaces: [${before.publishRunner.extraNamespaces.join(', ')}] -> [${nextExtra.join(', ')}]`,
        );
      }
    } else {
      if (before.publishRunner.runnerLabel !== '') {
        setYamlPath(doc, ['cloud', 'azure', 'publishRunner'], '');
        after.publishRunner.runnerLabel = '';
        after.publishRunner.enabled = false;
        changes.push(`cloud.azure.publishRunner: "${before.publishRunner.runnerLabel}" -> ""`);
      }
      const removeSet = new Set([nextSystemNamespace, nextRunnerNamespace]);
      if (before.publishRunner.extraNamespaces.some((ns) => removeSet.has(ns))) {
        const nextExtra = before.publishRunner.extraNamespaces.filter((ns) => !removeSet.has(ns));
        setYamlPath(doc, ['platformSecrets', 'extraNamespaces'], nextExtra);
        after.publishRunner.extraNamespaces = nextExtra;
        after.publishRunner.systemNamespace = nextSystemNamespace;
        after.publishRunner.runnerNamespace = nextRunnerNamespace;
        changes.push(
          `platformSecrets.extraNamespaces: [${before.publishRunner.extraNamespaces.join(', ')}] -> [${nextExtra.join(', ')}]`,
        );
      }
    }
  }

  if (changes.length === 0) {
    throw new HttpError(400, 'proposed platform capabilities match current fleet values.yaml');
  }

  const nextYaml = doc.toString({ lineWidth: 0 });
  const verifyDoc = parseDocument(nextYaml);
  if (verifyDoc.errors?.length) {
    throw new HttpError(
      500,
      `patched fleet values.yaml failed validation: ${verifyDoc.errors[0].message}`,
    );
  }

  return {
    yaml: nextYaml,
    changes,
    before,
    after,
  };
}

export class PlatformCapabilitiesService {
  constructor({
    config = {},
    github = null,
    fleetRepo = '',
    fleetBase = 'main',
    valuesPath = 'hub/values.yaml',
    audit = null,
    hubSlug = 'hub',
    now = Date.now,
  } = {}) {
    this.config = config || {};
    this.github = github;
    this.fleetRepo = REPO_RE.test(String(fleetRepo || '').trim()) ? String(fleetRepo).trim() : '';
    this.fleetBase = String(fleetBase || 'main').trim() || 'main';
    this.valuesPath = String(valuesPath || 'hub/values.yaml').trim() || 'hub/values.yaml';
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.now = now;
  }

  _assertOwner(principal) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (
      principal.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub' &&
      principal.coreApproval === true
    ) {
      return;
    }
    throw new HttpError(
      403,
      'owner hub-admin authentication with coreApproval is required for platform capabilities',
    );
  }

  async getCapabilities(principal) {
    this._assertOwner(principal);
    const cfg = this.config || {};
    const ag = cfg.antigravityBridge || {};
    const ap = cfg.agentProfiles || {};
    const sh = cfg.spokeHandoffs || {};
    const gg = cfg.githubGovernance || {};
    const gpe = cfg.githubPlatformExtensions || {};
    const rv = cfg.reviews || {};

    return {
      fleetConfigured: Boolean(
        this.github?.getFile && this.github?.openPullRequest && this.fleetRepo,
      ),
      fleetRepo: this.fleetRepo,
      valuesPath: this.valuesPath,
      capabilities: {
        partnerTelemetry: {
          enabled: Boolean(cfg.partnerTelemetry?.enabled),
        },
        reviewAllSources: {
          enabled: Boolean(rv.reviewAllSources),
          requireIndependentVerification: Boolean(rv.requireIndependentVerification),
        },
        githubPlatformExtensions: {
          enabled: Boolean(gpe.enabled),
          subIssuesLinkEnabled: Boolean(gpe.allowSubIssueLink),
        },
        antigravityDispatch: {
          enabled: Boolean(ag.enabled),
          allowedRepos: cleanStringList(ag.allowedRepos),
          transport: ag.webhookUrl ? 'webhook' : 'queue',
          webhookConfigured: Boolean(ag.webhookUrl && ag.webhookSecret),
        },
        agentProfiles: {
          enabled: Boolean(ap.enabled),
          gitPushEnabled: Boolean(ap.gitPushEnabled),
          allowedRepos: cleanStringList(ap.allowedRepos),
          clientCount: Array.isArray(ap.clients) ? ap.clients.length : 0,
        },
        spokeHandoffs: {
          enabled: Boolean(sh.enabled),
          routeCount: countSpokeHandoffRoutes(sh.routes),
        },
        githubGovernance: {
          enabled: Boolean(gg.enabled),
          trackedRepos: cleanStringList(gg.trackedRepos),
          policyRepo: typeof gg.policyRepo === 'string' ? gg.policyRepo.trim() : '',
          policyPath:
            typeof gg.policyPath === 'string' && gg.policyPath.trim()
              ? gg.policyPath.trim()
              : '.github/maintainer-policy.yml',
          ownerEmails: cleanStringList(gg.ownerEmails, { lowercase: true }),
          stalledHours: Math.max(1, Number(gg.stalledHours) || 4),
        },
        publishRunner: {
          enabled: Boolean(cfg.cloud?.azure?.publishRunner),
          runnerLabel:
            typeof cfg.cloud?.azure?.publishRunner === 'string'
              ? cfg.cloud.azure.publishRunner.trim()
              : '',
          systemNamespace: DEFAULT_PUBLISH_RUNNER_SYSTEM_NAMESPACE,
          runnerNamespace: DEFAULT_PUBLISH_RUNNER_NAMESPACE,
          cloudProvider: String(cfg.cloud?.provider || 'gcp'),
        },
      },
    };
  }

  async proposePr(principal, body) {
    this._assertOwner(principal);
    if (!this.github?.getFile || !this.github?.openPullRequest || !this.fleetRepo) {
      throw new HttpError(503, 'fleet GitHub integration is not configured for capability PRs');
    }

    const currentFile = await this.github.getFile(this.fleetRepo, this.valuesPath, this.fleetBase);
    const rawText =
      typeof currentFile === 'string'
        ? currentFile
        : String(currentFile?.text ?? currentFile?.content ?? '');
    if (!rawText.trim()) {
      throw new HttpError(
        404,
        `${this.valuesPath} not found on ${this.fleetRepo}@${this.fleetBase}`,
      );
    }

    const edited = applyCapabilitiesProposal(rawText, body);
    const requester = String(principal.email || principal.subject || 'owner')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    const reason =
      typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason
            .replace(/[\r\n]+/g, ' ')
            .trim()
            .slice(0, 500)
        : 'Updated via HubPulse Platform Capabilities opt-in controls.';

    const stamp = new Date(this.now())
      .toISOString()
      .replace(/[-:T.Z]/g, '')
      .slice(0, 14);
    const branch = `capabilities/platform-opt-ins-${stamp}`;
    const changedSections = [...new Set(edited.changes.map((c) => c.split(':')[0].split('.')[0]))];
    const title = `chore(hub): update platform capabilities (${changedSections.join(', ')})`.slice(
      0,
      120,
    );
    const commitMessage = `${title}\n\nSigned-off-by: ${requester}`;
    const publishRunnerChanged = edited.changes.some(
      (c) =>
        c.startsWith('cloud.azure.publishRunner:') ||
        c.startsWith('platformSecrets.extraNamespaces:'),
    );
    const prBody = [
      'Proposed via **HubPulse -> /admin/github -> Platform capabilities & opt-ins** (#2506; GitOps PR, never a live pod mutation).',
      '',
      `- **Owner:** \`${requester}\``,
      `- **Reason:** ${reason}`,
      `- **Target file:** \`${this.valuesPath}\``,
      '',
      '### Requested changes',
      ...edited.changes.map((c) => `- \`${c}\``),
      ...(publishRunnerChanged
        ? [
            '',
            '### Azure publish runner follow-up',
            'See `docs/runbooks/azure-publish-runner.md` to enable `publishRunner` in `bootstrap/values/axle-platform.yaml`, add `arc-systems` and `arc-runners` to `hubProject.destinations` in `bootstrap/values/axle-argocd-bootstrap.yaml`, map the `publish-runner-github-app` ExternalSecret in `arc-runners`, and deploy the ARC controller and runner scale set.',
          ]
        : []),
      '',
      'Ensure the fleet pins an `axle-hub` chart version whose schema declares these keys before merging. Merging reconciles via Argo CD GitOps.',
    ].join('\n');

    const pr = await this.github.openPullRequest({
      repo: this.fleetRepo,
      base: this.fleetBase,
      branch,
      files: { [this.valuesPath]: edited.yaml },
      title,
      commitMessage,
      body: prBody,
      draft: false,
    });

    if (this.audit?.append) {
      await this.audit.append({
        slug: this.hubSlug,
        event: 'platform_capabilities.pr_opened',
        actor: `human:${requester} via pulse`,
        subject: `${this.fleetRepo}#${pr.number}`,
        data: {
          repo: this.fleetRepo,
          path: this.valuesPath,
          branch: pr.branch || branch,
          prNumber: pr.number,
          prUrl: pr.url,
          changes: edited.changes,
        },
      });
    }

    return {
      pr: {
        number: pr.number,
        url: pr.url,
        branch: pr.branch || branch,
        draft: false,
        reused: Boolean(pr.reused),
      },
      repo: this.fleetRepo,
      path: this.valuesPath,
      changes: edited.changes,
      before: edited.before,
      pending: edited.after,
    };
  }
}
