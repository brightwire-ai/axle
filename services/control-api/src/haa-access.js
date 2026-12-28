// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Bash script lines use ${var} syntax.
// haa-access.js — Hub Admin Assistant access template, live diff, and copy-paste Cloud Shell
// grant scripts for Pulse Admin > Integrations (#2199).
//
// Source of truth: kit/hub-admin-assistant/access-template.yaml, one file every deployment
// reads from the Control API image. Least privilege is the default tier. read-only, operate,
// and deploy are opt-in. Nothing here grants access. The script is add-only and is run by
// an admin in Cloud Shell. No secret is placed on the card or in the script.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { HttpError } from './http.js';

export const TEMPLATE_REL = 'kit/hub-admin-assistant/access-template.yaml';
export const TIERS = Object.freeze(['least', 'read-only', 'operate', 'deploy']);
export const OPT_IN_TIERS = Object.freeze(['read-only', 'operate', 'deploy']);

const REPO_TEMPLATE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../',
  TEMPLATE_REL,
);
const IMAGE_TEMPLATE = '/kit/hub-admin-assistant/access-template.yaml';

/** Image path first, then the repo checkout used by tests. */
export function resolveTemplatePath(explicit) {
  if (explicit) return explicit;
  if (process.env.AXLE_KIT_DIR) {
    const fromEnv = path.join(process.env.AXLE_KIT_DIR, 'access-template.yaml');
    if (existsSync(fromEnv)) return fromEnv;
  }
  if (existsSync(IMAGE_TEMPLATE)) return IMAGE_TEMPLATE;
  if (existsSync(REPO_TEMPLATE)) return REPO_TEMPLATE;
  return IMAGE_TEMPLATE;
}

const ID_RE = /^[a-z0-9][a-z0-9.-]{0,80}$/;
const GCP_ROLE_RE = /^roles\/[a-zA-Z][a-zA-Z0-9.]{0,80}$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const GCP_MEMBER_EMAIL_RE =
  /^(user|serviceAccount|group):[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const GCP_MEMBER_PRINCIPAL_RE =
  /^(principal|principalSet):\/\/iam\.googleapis\.com\/[A-Za-z0-9._~/-]{1,300}$/;
const AZURE_CLUSTER_RE =
  /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[A-Za-z0-9._()-]{1,90}\/providers\/Microsoft\.ContainerService\/managedClusters\/[A-Za-z0-9._()-]{1,63}$/;
const PRINTABLE_RE = /^[\x20-\x7E]+$/;
const SECRET_RE =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/-]{12,}|ya29\.[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}/g;

const DENY_GCP = new Set([
  'roles/owner',
  'roles/editor',
  'roles/container.admin',
  'roles/iam.securityAdmin',
  'roles/secretmanager.admin',
  'roles/secretmanager.secretAccessor',
]);
const DENY_AZURE = new Set([
  '8e3af657-a8ff-443c-a75c-2fe8c4bcb635',
  '18d7d88d-d35e-4fb5-a5c3-7773c20a72d9',
  '4633458b-17de-408a-b874-0445c86b69e6',
  'b86a8fe4-44ce-4948-aee5-eccb2c155cd7',
]);
const DENY_GITHUB = new Set(['administration', 'secrets', 'workflows']);
const PRINCIPAL_KINDS = new Set(['user', 'service-principal', 'workload-identity']);

export function scrubAccessText(text) {
  return String(text ?? '').replace(SECRET_RE, '[REDACTED]');
}

function scrubValue(value) {
  if (typeof value === 'string') return scrubAccessText(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v);
    return out;
  }
  return value;
}

export function haaAccessSettings(env = {}) {
  const rawTiers = String(env.HAA_ACCESS_TIERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const tiers = [];
  const ignoredTiers = [];
  for (const tier of rawTiers) {
    if (OPT_IN_TIERS.includes(tier) && !tiers.includes(tier)) tiers.push(tier);
    else if (tier !== 'least' && !ignoredTiers.includes(tier)) ignoredTiers.push(tier);
  }
  const kind = String(env.HAA_ACCESS_PRINCIPAL_KIND || '').trim();
  return {
    principal: String(env.HAA_ACCESS_PRINCIPAL || '').trim(),
    principalKind: PRINCIPAL_KINDS.has(kind) ? kind : '',
    ignoredPrincipalKind: kind && !PRINCIPAL_KINDS.has(kind) ? kind : '',
    tiers,
    ignoredTiers,
    clusterScope: String(env.HAA_ACCESS_CLUSTER_SCOPE || '').trim(),
  };
}

function printable(value, min, max) {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    PRINTABLE_RE.test(value)
  );
}

function validateEntry(entry, index, errors) {
  const at = `entries[${index}]`;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    errors.push(`${at}: must be a mapping`);
    return;
  }
  if (!ID_RE.test(entry.id || '')) errors.push(`${at}.id: invalid`);
  if (!['gcp', 'azure', 'any'].includes(entry.cloud)) errors.push(`${at}.cloud: invalid`);
  if (!TIERS.includes(entry.tier)) errors.push(`${at}.tier: invalid`);
  if (!['gcp-iam', 'azure-rbac', 'checklist'].includes(entry.kind))
    errors.push(`${at}.kind: invalid`);
  if (!printable(entry.reason, 8, 500)) errors.push(`${at}.reason: required`);
  if (entry.kind === 'gcp-iam') {
    if (entry.cloud !== 'gcp') errors.push(`${at}: gcp-iam must be cloud gcp`);
    if (!GCP_ROLE_RE.test(entry.role || '') || DENY_GCP.has(entry.role))
      errors.push(`${at}.role: refused`);
    if (entry.scope !== 'project') errors.push(`${at}.scope: gcp grants are project scope`);
  }
  if (entry.kind === 'azure-rbac') {
    if (entry.cloud !== 'azure') errors.push(`${at}: azure-rbac must be cloud azure`);
    const roleId = String(entry.roleDefinitionId || '').toLowerCase();
    if (!GUID_RE.test(roleId) || DENY_AZURE.has(roleId))
      errors.push(`${at}.roleDefinitionId: refused`);
    if (!printable(entry.role, 2, 120)) errors.push(`${at}.role: required`);
    if (!['subscription', 'cluster'].includes(entry.scope)) errors.push(`${at}.scope: invalid`);
    if (entry.scope === 'cluster' && entry.narrowToCluster)
      errors.push(`${at}: cluster scope is already narrow`);
  }
  if (entry.kind === 'checklist') {
    if (!['github-app', 'argocd'].includes(entry.surface)) errors.push(`${at}.surface: invalid`);
    if (!printable(entry.name, 2, 40)) errors.push(`${at}.name: required`);
    if (!['read', 'write'].includes(entry.level)) errors.push(`${at}.level: invalid`);
    if (entry.surface === 'github-app' && DENY_GITHUB.has(entry.name)) {
      errors.push(`${at}: ${entry.name} is not an assistant permission`);
    }
    if (entry.surface === 'github-app' && entry.level === 'write' && entry.tier === 'least') {
      errors.push(`${at}: write is not in the least tier`);
    }
    if (entry.surface === 'argocd' && (entry.name !== 'applications' || entry.level !== 'read')) {
      errors.push(`${at}: Argo CD sync and admin are not in this template`);
    }
    if (!Array.isArray(entry.steps) || entry.steps.length < 1 || entry.steps.length > 6) {
      errors.push(`${at}.steps: one to six console steps`);
    } else if (entry.steps.some((s) => !printable(s, 8, 240))) {
      errors.push(`${at}.steps: each step is one printable line`);
    }
  }
}

export function parseTemplate(doc) {
  const errors = [];
  if (!doc || typeof doc !== 'object' || doc.version !== 1) errors.push('version: must be 1');
  if (!Array.isArray(doc?.entries) || doc.entries.length < 1) errors.push('entries: required');
  const entries = Array.isArray(doc?.entries) ? doc.entries : [];
  const seen = new Set();
  entries.forEach((entry, i) => {
    validateEntry(entry, i, errors);
    if (entry?.id && seen.has(entry.id)) errors.push(`entries[${i}].id: duplicate`);
    if (entry?.id) seen.add(entry.id);
  });
  if (errors.length) {
    const err = new Error('invalid_haa_access');
    err.errors = errors;
    throw err;
  }
  return {
    version: 1,
    entries: entries.map((entry) => ({
      id: entry.id,
      cloud: entry.cloud,
      tier: entry.tier,
      kind: entry.kind,
      role: entry.role || '',
      roleDefinitionId: String(entry.roleDefinitionId || '').toLowerCase(),
      scope: entry.scope || '',
      narrowToCluster: entry.narrowToCluster === true,
      surface: entry.surface || '',
      name: entry.name || '',
      level: entry.level || '',
      reason: String(entry.reason).replace(/\s+/g, ' ').trim(),
      steps: Array.isArray(entry.steps) ? entry.steps.map((s) => String(s).trim()) : [],
    })),
  };
}

export function loadTemplate(filePath = REPO_TEMPLATE) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    const error = new Error(`access template unreadable: ${err.message}`);
    error.code = 'ENOENT';
    throw error;
  }
  let doc;
  try {
    doc = parseYaml(text);
  } catch (err) {
    const error = new Error('invalid_haa_access');
    error.errors = [`not valid YAML: ${err.message}`];
    throw error;
  }
  return parseTemplate(doc);
}

export function enabledTierSet(tiers) {
  const on = new Set(['least']);
  for (const tier of tiers || []) {
    if (OPT_IN_TIERS.includes(tier)) on.add(tier);
  }
  return on;
}

export function principalValid(cloud, principal) {
  if (cloud === 'gcp')
    return GCP_MEMBER_EMAIL_RE.test(principal) || GCP_MEMBER_PRINCIPAL_RE.test(principal);
  if (cloud === 'azure') return GUID_RE.test(String(principal || '').toLowerCase());
  return false;
}

export function clusterScopeValid(cloud, scope) {
  if (!scope) return false;
  if (cloud === 'azure') return AZURE_CLUSTER_RE.test(scope);
  return false;
}

function subscriptionScope(subscriptionId) {
  return `/subscriptions/${String(subscriptionId || '').toLowerCase()}`;
}

/** Resolved resource the script will grant, or null when a required scope is missing. */
export function resolveScope(entry, ctx) {
  if (entry.kind === 'gcp-iam') {
    if (!PROJECT_RE.test(ctx.project || '')) return null;
    return `projects/${ctx.project}`;
  }
  if (entry.kind !== 'azure-rbac') return null;
  if (!GUID_RE.test(String(ctx.subscriptionId || '').toLowerCase())) return null;
  if (entry.scope === 'cluster') {
    return clusterScopeValid('azure', ctx.clusterScope) ? ctx.clusterScope : null;
  }
  if (entry.narrowToCluster && clusterScopeValid('azure', ctx.clusterScope))
    return ctx.clusterScope;
  return subscriptionScope(ctx.subscriptionId);
}

function cloudMatches(entry, cloud) {
  return entry.cloud === 'any' || entry.cloud === cloud;
}

export function diffGrants(
  entries,
  { cloud, tiers, live, targetReady, clusterScope, project, subscriptionId },
) {
  const on = enabledTierSet(tiers);
  const liveRows = Array.isArray(live) ? live : [];
  const grants = [];
  const checklist = [];
  const off = [];
  const claimed = new Set();

  for (const entry of entries) {
    if (!cloudMatches(entry, cloud)) continue;
    if (!on.has(entry.tier)) {
      off.push({
        id: entry.id,
        tier: entry.tier,
        kind: entry.kind,
        role: entry.role || entry.name,
        level: entry.level || '',
        reason: entry.reason,
      });
      continue;
    }
    if (entry.kind === 'checklist') {
      checklist.push({
        id: entry.id,
        tier: entry.tier,
        surface: entry.surface,
        name: entry.name,
        level: entry.level,
        reason: entry.reason,
        steps: entry.steps,
      });
      continue;
    }
    const scopeResource = resolveScope(entry, { project, subscriptionId, clusterScope });
    const roleKey = entry.kind === 'azure-rbac' ? entry.roleDefinitionId : entry.role;
    let status = 'unknown';
    if (scopeResource && targetReady && live) {
      const hit = liveRows.some(
        (row) =>
          String(row.role || '').toLowerCase() === roleKey.toLowerCase() &&
          String(row.scope || '').toLowerCase() === scopeResource.toLowerCase() &&
          !row.conditional,
      );
      status = hit ? 'granted' : 'missing';
      if (hit) claimed.add(`${roleKey.toLowerCase()}|${scopeResource.toLowerCase()}`);
    } else if (!scopeResource) {
      status = 'needs-scope';
    }
    grants.push({
      id: entry.id,
      tier: entry.tier,
      kind: entry.kind,
      role: entry.role,
      roleDefinitionId: entry.roleDefinitionId,
      scope: scopeResource
        ? entry.scope === 'cluster' ||
          (entry.narrowToCluster && clusterScopeValid(cloud, clusterScope))
          ? 'cluster'
          : entry.scope
        : entry.scope,
      scopeResource: scopeResource || '',
      reason: entry.reason,
      status,
    });
  }

  const extra = [];
  if (live && targetReady) {
    for (const row of liveRows) {
      const key = `${String(row.role || '').toLowerCase()}|${String(row.scope || '').toLowerCase()}`;
      if (!row.role || (claimed.has(key) && !row.conditional)) continue;
      extra.push({
        role: scrubAccessText(String(row.role)),
        scope: scrubAccessText(String(row.scope || '')),
        conditional: row.conditional === true,
        reason: row.conditional
          ? 'Conditional binding is not the declared grant. The script does not remove it.'
          : 'Granted to the assistant and not in the enabled tiers. The script does not remove it.',
      });
    }
  }

  return { grants, checklist, off, extra };
}

function shellQuote(value) {
  const text = String(value);
  if (
    !PRINTABLE_RE.test(text) ||
    text.includes("'") ||
    text.includes('\\') ||
    text.includes('`') ||
    text.includes('$')
  ) {
    return null;
  }
  return `'${text}'`;
}

function scriptable(grant) {
  return (
    grant.status !== 'needs-scope' &&
    grant.scopeResource &&
    (grant.kind === 'gcp-iam' || grant.kind === 'azure-rbac')
  );
}

export function buildCloudShellScript({
  cloud,
  project,
  subscriptionId,
  tenantId,
  principal,
  grants,
}) {
  const rows = (grants || []).filter(scriptable);
  if (rows.length === 0) return '';
  if (cloud === 'gcp') return buildGcloudScript({ project, principal, grants: rows });
  if (cloud === 'azure')
    return buildAzScript({ subscriptionId, tenantId, principal, grants: rows });
  return '';
}

function buildGcloudScript({ project, principal, grants }) {
  if (!PROJECT_RE.test(project || '') || !principalValid('gcp', principal)) return '';
  const qProject = shellQuote(project);
  const qMember = shellQuote(principal);
  if (!qProject || !qMember) return '';
  const lines = [
    '#!/usr/bin/env bash',
    '# Hub Admin Assistant access for Google Cloud Shell.',
    '# Checks the project first. Adds only missing roles. Never removes a binding.',
    '# Pass --yes to skip the confirmation prompt. A second run changes nothing.',
    'set -euo pipefail',
    `EXPECTED_PROJECT=${qProject}`,
    `MEMBER=${qMember}`,
    'ACTUAL_PROJECT="$(gcloud config get-value project 2>/dev/null || true)"',
    'ACTUAL_PROJECT="${ACTUAL_PROJECT//$\'\\r\'/}"',
    'if [[ "$ACTUAL_PROJECT" != "$EXPECTED_PROJECT" ]]; then',
    "  echo \"ERROR: gcloud project is '${ACTUAL_PROJECT:-unset}', expected '$EXPECTED_PROJECT'.\" >&2",
    '  exit 1',
    'fi',
    'echo "Verified project: $ACTUAL_PROJECT"',
    'POLICY_JSON="$(gcloud projects get-iam-policy "$EXPECTED_PROJECT" --format=json)"',
    'binding_present() {',
    "  printf '%s' \"$POLICY_JSON\" | python3 -c 'import json,sys",
    'role, member = sys.argv[1], sys.argv[2]',
    'policy = json.load(sys.stdin)',
    'for b in policy.get("bindings") or []:',
    '    if b.get("condition"):',
    '        continue',
    '    if b.get("role") == role and member in (b.get("members") or []):',
    '        sys.exit(0)',
    'sys.exit(1)\' "$1" "$MEMBER"',
    '}',
    'print_final() {',
    '  echo "Final grants:"',
    '  gcloud projects get-iam-policy "$EXPECTED_PROJECT" --format=json | python3 -c \'import json,sys',
    'member = sys.argv[1]',
    'policy = json.load(sys.stdin)',
    'seen = []',
    'for b in policy.get("bindings") or []:',
    '    if member in (b.get("members") or []) and b.get("role") not in seen:',
    '        seen.append(b.get("role"))',
    '        print(b.get("role"))',
    'if not seen:',
    '    print("(none)")\' "$MEMBER"',
    '}',
    'MISSING_ROLES=()',
  ];
  for (const grant of grants) {
    const qRole = shellQuote(grant.role);
    if (!qRole || !GCP_ROLE_RE.test(grant.role) || DENY_GCP.has(grant.role)) return '';
    lines.push(`if binding_present ${qRole}; then`);
    lines.push(`  echo "already granted: ${grant.role}"`);
    lines.push('else');
    lines.push(`  echo "missing: ${grant.role}"`);
    lines.push(`  MISSING_ROLES+=(${qRole})`);
    lines.push('fi');
  }
  lines.push(
    'if (( ${#MISSING_ROLES[@]} == 0 )); then',
    '  echo "No changes."',
    '  print_final',
    '  exit 0',
    'fi',
    'echo "Missing ${#MISSING_ROLES[@]} grant(s). Type grant to add them. Nothing is removed."',
    'if [[ "${1:-}" != "--yes" ]]; then',
    '  read -r answer || true',
    '  if [[ "$answer" != "grant" ]]; then',
    '    echo "Aborted. No grants were changed."',
    '    exit 1',
    '  fi',
    'fi',
    'for role in "${MISSING_ROLES[@]}"; do',
    '  gcloud projects add-iam-policy-binding "$EXPECTED_PROJECT" --member="$MEMBER" --role="$role" --condition=None --quiet >/dev/null',
    '  echo "granted: $role"',
    'done',
    'print_final',
  );
  return `${lines.join('\n')}\n`;
}

function buildAzScript({ subscriptionId, tenantId, principal, grants }) {
  const sub = String(subscriptionId || '').toLowerCase();
  const tenant = String(tenantId || '').toLowerCase();
  const who = String(principal || '').toLowerCase();
  if (!GUID_RE.test(sub) || !GUID_RE.test(tenant) || !GUID_RE.test(who)) return '';
  const seenScopes = new Set();
  const lines = [
    '#!/usr/bin/env bash',
    '# Hub Admin Assistant access for Azure Cloud Shell.',
    '# Checks the tenant and subscription first. Adds only missing roles. Never removes a grant.',
    '# Pass --yes to skip the confirmation prompt. A second run changes nothing.',
    'set -euo pipefail',
    `EXPECTED_TENANT=${shellQuote(tenant)}`,
    `EXPECTED_SUB=${shellQuote(sub)}`,
    `PRINCIPAL=${shellQuote(who)}`,
    'ACCOUNT_JSON="$(az account show -o json)"',
    'ACTUAL_TENANT="$(printf \'%s\' "$ACCOUNT_JSON" | python3 -c \'import json,sys; print((json.load(sys.stdin).get("tenantId") or "").lower())\')"',
    'ACTUAL_SUB="$(printf \'%s\' "$ACCOUNT_JSON" | python3 -c \'import json,sys; print((json.load(sys.stdin).get("id") or "").lower())\')"',
    'if [[ "$ACTUAL_TENANT" != "$EXPECTED_TENANT" || "$ACTUAL_SUB" != "$EXPECTED_SUB" ]]; then',
    '  echo "ERROR: signed in to tenant ${ACTUAL_TENANT:-unset} subscription ${ACTUAL_SUB:-unset}; expected tenant $EXPECTED_TENANT subscription $EXPECTED_SUB." >&2',
    '  exit 1',
    'fi',
    'echo "Verified tenant $ACTUAL_TENANT subscription $ACTUAL_SUB"',
    'assignment_present() {',
    '  local found',
    '  found="$(az role assignment list --assignee-object-id "$PRINCIPAL" --role "$1" --scope "$2" --query \'[].id\' -o tsv)" || exit 1',
    '  [[ -n "${found//$\'\\r\'/}" ]]',
    '}',
    'print_final() {',
    '  echo "Final grants:"',
    '  local scope',
    '  for scope in "${CHECK_SCOPES[@]}"; do',
    '    az role assignment list --assignee-object-id "$PRINCIPAL" --scope "$scope" --query \'[].{role:roleDefinitionName,scope:scope}\' -o table',
    '  done',
    '}',
    'MISSING_ROLES=()',
    'MISSING_SCOPES=()',
    'MISSING_LABELS=()',
    'CHECK_SCOPES=()',
  ];
  for (const grant of grants) {
    const roleId = grant.roleDefinitionId;
    const scope = grant.scopeResource;
    if (!GUID_RE.test(roleId) || DENY_AZURE.has(roleId)) return '';
    if (!AZURE_CLUSTER_RE.test(scope) && scope !== subscriptionScope(sub)) return '';
    const qRole = shellQuote(roleId);
    const qScope = shellQuote(scope);
    const qLabel = shellQuote(grant.role);
    if (!qRole || !qScope || !qLabel) return '';
    if (!seenScopes.has(scope)) {
      seenScopes.add(scope);
      lines.push(`CHECK_SCOPES+=(${qScope})`);
    }
    lines.push(`if assignment_present ${qRole} ${qScope}; then`);
    lines.push(`  echo "already granted: ${grant.role}"`);
    lines.push('else');
    lines.push(`  echo "missing: ${grant.role}"`);
    lines.push(`  MISSING_ROLES+=(${qRole})`);
    lines.push(`  MISSING_SCOPES+=(${qScope})`);
    lines.push(`  MISSING_LABELS+=(${qLabel})`);
    lines.push('fi');
  }
  lines.push(
    'if (( ${#MISSING_ROLES[@]} == 0 )); then',
    '  echo "No changes."',
    '  print_final',
    '  exit 0',
    'fi',
    'echo "Missing ${#MISSING_ROLES[@]} grant(s). Type grant to add them. Nothing is removed."',
    'if [[ "${1:-}" != "--yes" ]]; then',
    '  read -r answer || true',
    '  if [[ "$answer" != "grant" ]]; then',
    '    echo "Aborted. No grants were changed."',
    '    exit 1',
    '  fi',
    'fi',
    'for i in "${!MISSING_ROLES[@]}"; do',
    '  az role assignment create --assignee-object-id "$PRINCIPAL" --role "${MISSING_ROLES[$i]}" --scope "${MISSING_SCOPES[$i]}" >/dev/null',
    '  echo "granted: ${MISSING_LABELS[$i]}"',
    'done',
    'print_final',
  );
  return `${lines.join('\n')}\n`;
}

function roleFromDefinition(id) {
  const text = String(id || '');
  const parts = text.split('/');
  return parts[parts.length - 1].toLowerCase();
}

export async function readGcpIam({ project, principal, token, fetchImpl = fetch }) {
  if (!PROJECT_RE.test(project || '') || !token) {
    return { ok: false, status: 0, grants: [] };
  }
  const url = `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:getIamPolicy`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
  } catch {
    return { ok: false, status: 0, grants: [] };
  }
  if (!res.ok) return { ok: false, status: res.status || 0, grants: [] };
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: 502, grants: [] };
  }
  const grants = [];
  for (const binding of body?.bindings || []) {
    const members = Array.isArray(binding?.members) ? binding.members : [];
    if (!members.includes(principal)) continue;
    if (!GCP_ROLE_RE.test(binding.role || '')) continue;
    grants.push({
      role: binding.role,
      scope: `projects/${project}`,
      conditional: Boolean(binding.condition),
    });
  }
  return { ok: true, status: 200, grants };
}

export async function readAzureIam({ subscriptionId, principal, token, fetchImpl = fetch }) {
  const sub = String(subscriptionId || '').toLowerCase();
  const who = String(principal || '').toLowerCase();
  if (!GUID_RE.test(sub) || !GUID_RE.test(who) || !token) {
    return { ok: false, status: 0, grants: [] };
  }
  const filter = encodeURIComponent(`principalId eq '${who}'`);
  let next = `https://management.azure.com/subscriptions/${sub}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&$filter=${filter}`;
  const grants = [];
  const seen = new Set();
  for (let page = 0; page < 5 && next; page += 1) {
    if (seen.has(next)) return { ok: false, status: 502, grants: [] };
    seen.add(next);
    let res;
    try {
      res = await fetchImpl(next, { headers: { authorization: `Bearer ${token}` } });
    } catch {
      return { ok: false, status: 0, grants: [] };
    }
    if (!res.ok) return { ok: false, status: res.status || 0, grants: [] };
    let body;
    try {
      body = await res.json();
    } catch {
      return { ok: false, status: 502, grants: [] };
    }
    for (const row of body?.value || []) {
      const props = row?.properties || {};
      grants.push({
        role: roleFromDefinition(props.roleDefinitionId),
        scope: String(props.scope || ''),
        conditional: false,
      });
    }
    const link = body?.nextLink ? String(body.nextLink) : '';
    if (!link) {
      next = '';
    } else if (!link.startsWith(`https://management.azure.com/subscriptions/${sub}/`)) {
      return { ok: false, status: 502, grants: [] };
    } else {
      next = link;
    }
  }
  if (next) return { ok: false, status: 502, grants: [] };
  return { ok: true, status: 200, grants };
}

export function createCloudProbe({ identity, fetchImpl = fetch } = {}) {
  return async (ctx) => {
    try {
      if (ctx.cloud === 'gcp') {
        const token = await identity.token('objects');
        return await readGcpIam({ ...ctx, token, fetchImpl });
      }
      if (ctx.cloud === 'azure') {
        const token = await identity.token('management');
        return await readAzureIam({ ...ctx, token, fetchImpl });
      }
    } catch {
      return { ok: false, status: 0, grants: [] };
    }
    return { ok: false, status: 0, grants: [] };
  };
}

const LIVE_NOTICE = {
  unavailable: 'Live IAM is not configured. The script checks current grants before it adds any.',
  insufficient_privileges:
    'The hub identity cannot read IAM. The script still checks before it adds. Re-check after that identity can read policy.',
  error: 'Live IAM could not be listed. No grant was marked missing.',
};

export class HaaAccess {
  constructor({
    templatePath = '',
    cloud = 'gcp',
    project = '',
    subscriptionId = '',
    tenantId = '',
    principal = '',
    principalKind = '',
    tiers = [],
    ignoredTiers = [],
    clusterScope = '',
    hubSlug = 'hub',
    probe = null,
    now = () => Date.now(),
  } = {}) {
    this.templatePath = resolveTemplatePath(templatePath);
    this.cloud = cloud === 'azure' ? 'azure' : 'gcp';
    this.project = project || '';
    this.subscriptionId = String(subscriptionId || '').toLowerCase();
    this.tenantId = String(tenantId || '').toLowerCase();
    this.principal = String(principal || '').trim();
    this.principalKind = PRINCIPAL_KINDS.has(principalKind) ? principalKind : '';
    this.tiers = [...enabledTierSet(tiers)].filter((t) => t !== 'least');
    this.ignoredTiers = ignoredTiers || [];
    this.clusterScope = clusterScope || '';
    this.hubSlug = hubSlug || 'hub';
    this.probe = probe;
    this.now = now;
    try {
      this.template = loadTemplate(this.templatePath);
      this.loadError = null;
    } catch (err) {
      this.template = null;
      this.loadError = err;
    }
  }

  get enabled() {
    return this.template != null;
  }

  targetReady() {
    if (!principalValid(this.cloud, this.principal)) return false;
    if (this.cloud === 'gcp') return PROJECT_RE.test(this.project);
    return GUID_RE.test(this.subscriptionId) && GUID_RE.test(this.tenantId);
  }

  async read(slug) {
    if (!this.enabled) {
      throw new HttpError(503, 'Hub Admin Assistant access template is not available', {
        errors: this.loadError?.errors || [this.loadError?.message || 'template missing'],
      });
    }
    if (slug !== this.hubSlug) {
      return scrubValue({
        configured: false,
        reason: 'hub_only',
        templatePath: TEMPLATE_REL,
        templateVersion: this.template.version,
        cloud: this.cloud,
        grants: [],
        extra: [],
        checklist: [],
        off: [],
        cloudShellScript: '',
        counts: {
          declared: 0,
          granted: 0,
          missing: 0,
          unknown: 0,
          extra: 0,
          checklist: 0,
          needsScope: 0,
        },
      });
    }
    const ready = this.targetReady();
    let live = null;
    let liveStatus;
    if (!ready) {
      liveStatus = 'unavailable';
    } else if (!this.probe) {
      liveStatus = 'unavailable';
    } else {
      const probed = await this.probe({
        cloud: this.cloud,
        project: this.project,
        subscriptionId: this.subscriptionId,
        tenantId: this.tenantId,
        principal: this.cloud === 'azure' ? this.principal.toLowerCase() : this.principal,
      });
      if (probed?.ok) {
        liveStatus = 'checked';
        live = probed.grants || [];
      } else if (probed?.status === 401 || probed?.status === 403) {
        liveStatus = 'insufficient_privileges';
      } else {
        liveStatus = 'error';
      }
    }
    const diff = diffGrants(this.template.entries, {
      cloud: this.cloud,
      tiers: ['least', ...this.tiers],
      live: liveStatus === 'checked' ? live : null,
      targetReady: ready,
      clusterScope: this.clusterScope,
      project: this.project,
      subscriptionId: this.subscriptionId,
    });
    const script = ready
      ? buildCloudShellScript({
          cloud: this.cloud,
          project: this.project,
          subscriptionId: this.subscriptionId,
          tenantId: this.tenantId,
          principal: this.principal,
          grants: diff.grants,
        })
      : '';
    const counts = {
      declared: diff.grants.filter((g) => g.status !== 'needs-scope').length,
      granted: diff.grants.filter((g) => g.status === 'granted').length,
      missing: diff.grants.filter((g) => g.status === 'missing').length,
      unknown: diff.grants.filter((g) => g.status === 'unknown').length,
      extra: diff.extra.length,
      checklist: diff.checklist.length,
      needsScope: diff.grants.filter((g) => g.status === 'needs-scope').length,
    };
    const notices = [];
    if (!ready) {
      notices.push(
        this.cloud === 'gcp'
          ? 'Name the assistant principal and the project before a script is shown.'
          : 'Name the assistant principal, tenant, and subscription before a script is shown.',
      );
    } else {
      notices.push(LIVE_NOTICE[liveStatus]);
    }
    if (this.ignoredTiers.length) notices.push('Ignored unknown tier names.');
    if (liveStatus === 'error') {
      for (const grant of diff.grants) {
        if (grant.status === 'missing') grant.status = 'unknown';
      }
      counts.missing = 0;
      counts.unknown = diff.grants.filter((g) => g.status === 'unknown').length;
    }
    return scrubValue({
      configured: true,
      reason: null,
      templatePath: TEMPLATE_REL,
      templateVersion: this.template.version,
      cloud: this.cloud,
      project: this.cloud === 'gcp' ? this.project : '',
      subscriptionId: this.cloud === 'azure' ? this.subscriptionId : '',
      tenantId: this.cloud === 'azure' ? this.tenantId : '',
      principal: ready
        ? this.cloud === 'azure'
          ? this.principal.toLowerCase()
          : this.principal
        : '',
      principalKind: this.principalKind,
      enabledTiers: ['least', ...this.tiers],
      liveStatus,
      liveNotice: notices.filter(Boolean).join(' '),
      checkedAt: new Date(this.now()).toISOString(),
      counts,
      grants: diff.grants,
      extra: liveStatus === 'error' ? [] : diff.extra,
      checklist: diff.checklist,
      off: diff.off,
      scriptKind: script ? (this.cloud === 'gcp' ? 'gcloud' : 'az') : '',
      cloudShellScript: script,
    });
  }
}
