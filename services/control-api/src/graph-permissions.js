// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Bash script template uses ${var} syntax.
// graph-permissions.js — declared vs live Microsoft Graph permissions and copy-paste Azure Cloud Shell
// grant scripts for Pulse Admin > Integrations (#1644, #1716).
//
// Source of truth: hub/graph-permissions.yaml (hub deployment) or spokes/<slug>/graph-permissions.yaml
// (spoke), rendered by tools/fleet/new-fleet.py from Terraform's graph_permissions output.
// Live state: read-only Microsoft Graph GET calls using the hub identity (Application.Read.All).
// Nothing here writes to Microsoft Graph or grants consent; the generated Cloud Shell Bash block is
// reviewed and run by a Privileged Role Administrator or Global Administrator.

import { parse as parseYaml } from 'yaml';
import { scrubSecrets } from './chat.js';
import { HttpError } from './http.js';

export const GRAPH_APP_ID = '00000003-0000-0000-c000-000000000000';
export const HUB_GRAPH_PERMISSIONS_PATH = 'hub/graph-permissions.yaml';
export const spokeGraphPermissionsPath = (slug) => `spokes/${slug}/graph-permissions.yaml`;

const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
const PERM_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,80}$/;
const OPERATOR_ROLE_APP = 'Privileged Role Administrator or Global Administrator';
const OPERATOR_ROLE_DELEGATED = 'Global Administrator (or Privileged Role Administrator)';
const OPERATOR_ROLE_EXCHANGE = 'Exchange Administrator or Global Administrator';
const OPERATOR_ROLE_SHAREPOINT = 'SharePoint Administrator or Global Administrator';
const GRAPH_SP_CACHE_TTL_MS = 10 * 60_000;
const MAX_GRAPH_PAGES = 50;

/**
 * Stable Microsoft Graph permission metadata aligned with tools/azure/entra_consent_catalog.json.
 * Parity is enforced by test/graph-permissions.test.js.
 */
export const PERMISSION_CATALOG = Object.freeze({
  'application:Team.ReadBasic.All': {
    id: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e',
    purpose: 'List Microsoft Teams names and metadata for hub and spoke Teams integrations.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Channel.ReadBasic.All': {
    id: '59a6b24b-4225-4393-8165-ebaec5f55d7a',
    purpose: 'Resolve Teams channel names and descriptions without reading message bodies.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:ChannelMessage.Read.All': {
    id: '7b2449af-6ccd-4f4d-9f78-e550c193f0d1',
    purpose: 'Read Teams channel threads and message context for bots and mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Channel.Create': {
    id: 'f3a65bd4-b703-46df-8f7e-0174fea562aa',
    purpose: 'Create standard or private channels in Teams when channel administration is enabled.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:ChannelMember.ReadWrite.All': {
    id: '35930dcf-aceb-4bd1-b99a-8ffed403c974',
    purpose: 'List and update private channel membership in Teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamMember.Read.All': {
    id: '660b7406-55f1-41ca-a0ed-0b035e182f3e',
    purpose: 'Verify team membership before adding members to a private channel.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:ChannelSettings.ReadWrite.All': {
    id: '243cded2-bd16-4fd6-a953-ff8177894c3d',
    purpose: 'Update channel display names and descriptions through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamSettings.ReadWrite.All': {
    id: 'bdd80a03-d9bc-451d-b7c4-ce7c63fe3c8f',
    purpose: 'Read and update team settings through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamMember.ReadWrite.All': {
    id: '0121dc95-1b9f-4aed-8bac-58c5ac466691',
    purpose: 'Manage team membership through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamsTab.Read.All': {
    id: '46890524-499a-4bb2-ad64-1476b4f3e1cf',
    purpose: 'List tabs on Teams channels through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamsTab.Create': {
    id: '49981c42-fd7b-4530-be03-e77b21aed25e',
    purpose: 'Add tabs to Teams channels through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamsTab.ReadWriteForTeam.All': {
    id: '6163d4f4-fbf8-43da-a7b4-060fe85ed148',
    purpose: 'Update and remove tabs on Teams channels through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:TeamsAppInstallation.ReadWriteForTeam.All': {
    id: '5dad17ba-f6cc-4954-a5a2-a0dcc95154f0',
    purpose: 'List and manage apps installed in teams through mcp-ms-teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:OnlineMeetings.Read.All': {
    id: 'c1684f21-1984-47fa-9d61-2dc8c296bb70',
    purpose: 'Look up Teams online meetings when meeting_transcripts_enabled is on.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:OnlineMeetingTranscript.Read.All': {
    id: 'a4a80d8d-d283-4bd8-8504-555ec3870630',
    purpose: 'Read Teams meeting transcripts scoped by a Teams application access policy.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Group.ReadWrite.All': {
    id: '62a82d76-70ea-41e2-9197-370581804d09',
    purpose: 'Create and manage Microsoft 365 groups backing Teams.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:User.Read.All': {
    id: 'df021288-bdef-4463-88db-98f22de89214',
    purpose: 'Resolve Entra user names, emails, and object ids for bots and Graph agents.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Sites.Selected': {
    id: '883ea226-0bf2-4a8f-9f9d-92c9162a727d',
    purpose: 'Access only explicitly granted SharePoint sites (requires per-site follow-up grant).',
    scope: 'selected-sites',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Sites.Create.All': {
    id: '80819dd8-2b3b-4551-a1ad-2700fc44f533',
    purpose: 'Create SharePoint sites through mcp-sharepoint.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Calendars.ReadWrite': {
    id: 'ef54d2bf-783f-4e0f-bca1-3210c0444d99',
    purpose:
      'Scoped to named mailboxes via Exchange RBAC for Applications (never tenant-wide Graph consent).',
    scope: 'named-mailboxes',
    operatorRole: OPERATOR_ROLE_EXCHANGE,
  },
  'application:Mail.ReadWrite': {
    id: 'e2a3a72e-5f79-4c64-b1b1-878b674786c9',
    purpose:
      'Scoped to named mailboxes via Exchange RBAC for Applications (never tenant-wide Graph consent).',
    scope: 'named-mailboxes',
    operatorRole: OPERATOR_ROLE_EXCHANGE,
  },
  'application:Files.Read.All': {
    id: '01d4889c-1287-42c6-ac1f-5d1e02578ef6',
    purpose:
      'Tenant-wide file read (RAG per-item ACL verifier or optional spoke-bot attachment fallback).',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Chat.Read.All': {
    id: '6b7d71aa-70aa-4810-a8d9-5d9fb2830017',
    purpose: 'Optional spoke-bot tenant-wide chat read for channel-image fallback.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:GroupMember.Read.All': {
    id: '98830695-27a2-44f7-8c18-0c3ebc9698f6',
    purpose: 'Resolve transitive group membership for RAG per-item ACL verification.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'application:Mail.Send': {
    id: 'b633e1c5-b582-4048-a93e-9f11b44c7e96',
    purpose:
      'Send site-form email scoped to named mailboxes via Exchange RBAC (never tenant-wide Graph consent).',
    scope: 'named-mailboxes',
    operatorRole: OPERATOR_ROLE_EXCHANGE,
  },
  'application:Application.Read.All': {
    id: '9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30',
    purpose: 'Read Entra service principal app role assignments for live Pulse permission checks.',
    scope: 'tenant',
    operatorRole: OPERATOR_ROLE_APP,
  },
  'delegated:openid': {
    id: '37f7f235-527c-4136-accd-4a02d197296e',
    purpose: 'OpenID Connect sign-in through Entra ID.',
    scope: 'signed-in-user',
    operatorRole: OPERATOR_ROLE_DELEGATED,
  },
  'delegated:profile': {
    id: '14dad69e-099b-42c9-810b-d002981feec1',
    purpose: 'Read signed-in user display name claims during SSO.',
    scope: 'signed-in-user',
    operatorRole: OPERATOR_ROLE_DELEGATED,
  },
  'delegated:email': {
    id: '64a6cdd6-aab1-4aaf-94b8-3cc8405e90d0',
    purpose: 'Read signed-in user email claim during SSO.',
    scope: 'signed-in-user',
    operatorRole: OPERATOR_ROLE_DELEGATED,
  },
  'delegated:offline_access': {
    id: '7427e0e9-2fba-42fe-b0c0-848c9e6a8182',
    purpose: 'Maintain signed-in user session refresh tokens for Twenty CRM.',
    scope: 'signed-in-user',
    operatorRole: OPERATOR_ROLE_DELEGATED,
  },
  'delegated:User.Read': {
    id: 'e1fe6dd8-ba31-4d61-89e7-88639da4683d',
    purpose: 'Read the signed-in user basic profile during SSO.',
    scope: 'signed-in-user',
    operatorRole: OPERATOR_ROLE_DELEGATED,
  },
});

const ROLE_NAME_BY_ID = Object.freeze(
  Object.fromEntries(
    Object.entries(PERMISSION_CATALOG)
      .filter(([k]) => k.startsWith('application:'))
      .map(([k, v]) => [v.id.toLowerCase(), k.slice('application:'.length)]),
  ),
);

function metaFor(type, name) {
  return (
    PERMISSION_CATALOG[`${type}:${name}`] || {
      id: '',
      purpose:
        type === 'delegated'
          ? 'Delegated Microsoft Graph scope declared by the Azure template.'
          : 'Microsoft Graph application permission declared by the Azure template.',
      scope: type === 'delegated' ? 'signed-in-user' : 'tenant',
      operatorRole: type === 'delegated' ? OPERATOR_ROLE_DELEGATED : OPERATOR_ROLE_APP,
    }
  );
}

function followUpMeta(kind, name) {
  if (kind === 'exchange-rbac') {
    return {
      kind,
      name,
      purpose:
        metaFor('application', name).purpose ||
        'Scope mailbox access via Exchange RBAC for Applications instead of org-wide Graph consent.',
      operatorRole: OPERATOR_ROLE_EXCHANGE,
      scope: 'named-mailboxes',
      action:
        'Run tools/azure/m365-post-consent.ps1 with m365_post_consent_inputs (never grant org-wide in Entra).',
    };
  }
  return {
    kind: kind || 'sharepoint-site-grant',
    name,
    purpose: 'Grant site-level access on each listed SharePoint site for Sites.Selected.',
    operatorRole: OPERATOR_ROLE_SHAREPOINT,
    scope: 'selected-sites',
    action:
      'Run tools/azure/m365-post-consent.ps1 with m365_post_consent_inputs to assign per-site permissions.',
  };
}

export function isGuid(v) {
  return typeof v === 'string' && GUID_RE.test(v.trim());
}

/** Validate and normalise a parsed graph-permissions.yaml document. */
export function normalizeManifestDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const tenantId = typeof doc.tenantId === 'string' ? doc.tenantId.trim() : '';
  const release = typeof doc.release === 'string' ? doc.release.trim() : '';
  const adminConsentEnabled = doc.adminConsentEnabled === true;
  const rawApps = Array.isArray(doc.apps) ? doc.apps : [];
  const apps = [];
  for (const raw of rawApps) {
    if (!raw || typeof raw !== 'object') continue;
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    const appId = typeof raw.appId === 'string' ? raw.appId.trim() : '';
    const spId =
      typeof raw.servicePrincipalObjectId === 'string' ? raw.servicePrincipalObjectId.trim() : '';
    if (!key) continue;
    const applicationRoles = (Array.isArray(raw.applicationRoles) ? raw.applicationRoles : [])
      .filter((r) => r && typeof r.name === 'string' && typeof r.id === 'string')
      .map((r) => {
        const name = r.name.trim();
        const id = r.id.trim().toLowerCase();
        const m = metaFor('application', name);
        return {
          name,
          id,
          type: 'application',
          purpose: typeof r.purpose === 'string' && r.purpose.trim() ? r.purpose.trim() : m.purpose,
          scope: m.scope,
          operatorRole: m.operatorRole,
        };
      })
      .filter((r) => PERM_NAME_RE.test(r.name) && isGuid(r.id));
    const delegatedScopes = (Array.isArray(raw.delegatedScopes) ? raw.delegatedScopes : [])
      .filter((s) => s && typeof s.name === 'string' && typeof s.id === 'string')
      .map((s) => {
        const name = s.name.trim();
        const id = s.id.trim().toLowerCase();
        const m = metaFor('delegated', name);
        return {
          name,
          id,
          type: 'delegated',
          purpose: typeof s.purpose === 'string' && s.purpose.trim() ? s.purpose.trim() : m.purpose,
          scope: m.scope,
          operatorRole: m.operatorRole,
        };
      })
      .filter((s) => PERM_NAME_RE.test(s.name) && isGuid(s.id));
    const followUps = (Array.isArray(raw.followUps) ? raw.followUps : [])
      .filter((f) => f && typeof f.name === 'string')
      .map((f) => followUpMeta(String(f.kind || 'sharepoint-site-grant').trim(), f.name.trim()));
    apps.push({
      key,
      tenant: typeof raw.tenant === 'string' && raw.tenant.trim() ? raw.tenant.trim() : null,
      displayName:
        typeof raw.displayName === 'string' && raw.displayName.trim()
          ? raw.displayName.trim()
          : key,
      appId,
      servicePrincipalObjectId: spId,
      applicationRoles,
      delegatedScopes,
      followUps,
    });
  }
  return {
    schemaVersion: Number(doc.schemaVersion) || 1,
    release,
    tenantId,
    adminConsentEnabled,
    apps,
  };
}

/**
 * Diff one app's declared permissions against live Graph grants.
 * live: null when live state could not be read; otherwise { graphSpId, appRoleAssignments, oauth2PermissionGrants }.
 */
export function diffAppPermissions(app, live) {
  const graphSpId = live?.graphSpId ? String(live.graphSpId).toLowerCase() : '';
  const liveChecked = Boolean(live && graphSpId);

  const effectiveRoleIds = new Set();
  const extra = [];
  if (liveChecked) {
    const declaredRoleIds = new Set(app.applicationRoles.map((r) => r.id.toLowerCase()));
    for (const a of Array.isArray(live.appRoleAssignments) ? live.appRoleAssignments : []) {
      const rid = String(a?.appRoleId || '').toLowerCase();
      const resId = String(a?.resourceId || '').toLowerCase();
      if (!rid) continue;
      if (resId === graphSpId) {
        effectiveRoleIds.add(rid);
        if (!declaredRoleIds.has(rid)) {
          extra.push({
            type: 'application',
            name: ROLE_NAME_BY_ID[rid] || rid,
            id: rid,
            reason: 'Granted on Microsoft Graph but not declared in this release manifest.',
          });
        }
      } else {
        extra.push({
          type: 'application',
          name: ROLE_NAME_BY_ID[rid] || rid,
          id: rid,
          resourceId: resId || null,
          reason: 'Granted on a non-Graph resource API; review separately.',
        });
      }
    }
  }

  const effectiveScopes = new Set();
  if (liveChecked) {
    const declaredScopes = new Set(app.delegatedScopes.map((s) => s.name));
    for (const g of Array.isArray(live.oauth2PermissionGrants) ? live.oauth2PermissionGrants : []) {
      const resId = String(g?.resourceId || '').toLowerCase();
      const consentType = String(g?.consentType || '');
      const scopes = String(g?.scope || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (resId === graphSpId && consentType === 'AllPrincipals') {
        for (const sc of scopes) {
          effectiveScopes.add(sc);
          if (!declaredScopes.has(sc)) {
            extra.push({
              type: 'delegated',
              name: sc,
              consentType,
              reason: 'Tenant-wide delegated scope granted on Graph but not declared.',
            });
          }
        }
      } else if (scopes.length > 0) {
        extra.push({
          type: 'delegated',
          name: scopes.join(' '),
          consentType: consentType || 'unknown',
          resourceId: resId || null,
          reason:
            consentType === 'Principal'
              ? 'Per-user delegated grant (not tenant-wide AllPrincipals admin consent).'
              : 'Non-Graph delegated permission grant; review separately.',
        });
      }
    }
  }

  const applicationRoles = app.applicationRoles.map((r) => ({
    ...r,
    status: !liveChecked
      ? 'unknown'
      : effectiveRoleIds.has(r.id.toLowerCase())
        ? 'granted'
        : 'missing',
  }));
  const delegatedScopes = app.delegatedScopes.map((s) => ({
    ...s,
    status: !liveChecked ? 'unknown' : effectiveScopes.has(s.name) ? 'granted' : 'missing',
  }));

  const missingCount =
    applicationRoles.filter((r) => r.status === 'missing').length +
    delegatedScopes.filter((s) => s.status === 'missing').length;
  const grantedCount =
    applicationRoles.filter((r) => r.status === 'granted').length +
    delegatedScopes.filter((s) => s.status === 'granted').length;
  const declaredCount = applicationRoles.length + delegatedScopes.length;

  let status = 'ok';
  if (declaredCount === 0 && extra.length === 0) status = 'follow_up_only';
  else if (!liveChecked) status = 'unchecked';
  else if (missingCount > 0) status = 'missing';
  else if (extra.length > 0) status = 'extra';

  return {
    key: app.key,
    tenant: app.tenant,
    displayName: app.displayName,
    appId: app.appId,
    servicePrincipalObjectId: app.servicePrincipalObjectId,
    status,
    counts: {
      declared: declaredCount,
      granted: grantedCount,
      missing: missingCount,
      extra: extra.length,
      followUps: app.followUps.length,
    },
    applicationRoles,
    delegatedScopes,
    extra,
    followUps: app.followUps,
  };
}

function shellSafeLabel(s) {
  return String(s || '')
    .replace(/[\r\n'"`$\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Generate one idempotent, copy-paste Azure Cloud Shell (Bash) script for the given tenant and apps.
 * Validates signed-in tenant and identities, previews missing declarations and grants, flags unexpected
 * grants without removing them, confirms before applying, and verifies effective grants afterwards.
 * Never includes credentials or bearer tokens, and never grants Exchange-scoped or SharePoint follow-ups.
 */
export function buildCloudShellScript({ tenantId, apps, adminConsentEnabled = false }) {
  const validApps = (Array.isArray(apps) ? apps : []).filter(
    (a) =>
      isGuid(a.appId) &&
      isGuid(a.servicePrincipalObjectId) &&
      ((a.applicationRoles?.length || 0) > 0 || (a.delegatedScopes?.length || 0) > 0),
  );
  if (!isGuid(tenantId) || validApps.length === 0) return '';

  const lines = [
    '#!/usr/bin/env bash',
    '# Axle Microsoft Graph permissions setup for Azure Cloud Shell (Bash).',
    '# Idempotent and additive only: previews missing grants, asks for confirmation,',
    '# preserves unrelated grants, flags unexpected grants, and verifies effective state.',
    '# Required operator role: Privileged Role Administrator or Global Administrator.',
    '# Pass --yes to skip the interactive confirmation prompt.',
    'set -euo pipefail',
    '',
    'AUTO_YES=0',
    'if [[ "${1:-}" == "--yes" ]]; then AUTO_YES=1; fi',
    '',
    `EXPECTED_TENANT_ID='${tenantId.toLowerCase()}'`,
    `GRAPH_APP_ID='${GRAPH_APP_ID}'`,
    '',
    'ACTUAL_TENANT_ID="$(az account show --query tenantId -o tsv | tr "[:upper:]" "[:lower:]")"',
    'if [[ "$ACTUAL_TENANT_ID" != "$EXPECTED_TENANT_ID" ]]; then',
    '  echo "ERROR: signed into tenant $ACTUAL_TENANT_ID, expected $EXPECTED_TENANT_ID." >&2',
    '  echo "Run: az login --tenant $EXPECTED_TENANT_ID" >&2',
    '  exit 1',
    'fi',
    'echo "Verified signed-in Entra tenant: $ACTUAL_TENANT_ID"',
    '',
    'GRAPH_SP_ID="$(az rest --method GET \\',
    '  --url "https://graph.microsoft.com/v1.0/servicePrincipals?\\$filter=appId%20eq%20\x27${GRAPH_APP_ID}\x27&\\$select=id" \\',
    '  --query "value[0].id" -o tsv)" || {',
    '  echo "ERROR: could not read Microsoft Graph service principal (insufficient privileges)." >&2',
    '  exit 1',
    '}',
    'if [[ -z "$GRAPH_SP_ID" ]]; then',
    '  echo "ERROR: Microsoft Graph service principal not found in tenant $ACTUAL_TENANT_ID." >&2',
    '  exit 1',
    'fi',
    '',
    'PENDING_ACTIONS=()',
    'FAILED_COUNT=0',
    '',
    'preview_and_queue_app() {',
    '  local label="$1" app_id="$2" sp_id="$3" roles_csv="$4" scopes_csv="$5"',
    '  echo ""',
    '  echo "=== $label (appId=$app_id, sp=$sp_id) ==="',
    '  az ad app show --id "$app_id" --query id -o tsv >/dev/null || { echo "ERROR: app $app_id not found." >&2; exit 1; }',
    '  az rest --method GET --url "https://graph.microsoft.com/v1.0/servicePrincipals/${sp_id}?\\$select=id" --query id -o tsv >/dev/null || { echo "ERROR: service principal $sp_id not found." >&2; exit 1; }',
    '  local declared_ids granted_roles existing_scopes',
    '  declared_ids="$(az ad app show --id "$app_id" --query "requiredResourceAccess[?resourceAppId==\x27${GRAPH_APP_ID}\x27].resourceAccess[].id" -o tsv | tr "[:upper:]" "[:lower:]")"',
    '  granted_roles="$(az rest --method GET --url "https://graph.microsoft.com/v1.0/servicePrincipals/${sp_id}/appRoleAssignments?\\$select=appRoleId,resourceId" --query "value[?resourceId==\x27${GRAPH_SP_ID}\x27].appRoleId" -o tsv | tr "[:upper:]" "[:lower:]")"',
    '  existing_scopes="$(az rest --method GET --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?\\$filter=clientId%20eq%20\x27${sp_id}\x27&\\$select=id,scope,resourceId,consentType" --query "value[?resourceId==\x27${GRAPH_SP_ID}\x27 && consentType==\x27AllPrincipals\x27].scope" -o tsv)"',
    '  local expected_role_ids=""',
    '  if [[ -n "$roles_csv" ]]; then',
    '    IFS="," read -r -a pairs <<< "$roles_csv"',
    '    for pair in "${pairs[@]}"; do',
    '      local rname="${pair%%=*}" rid="${pair#*=}"',
    '      expected_role_ids="${expected_role_ids} ${rid}"',
    '      if ! grep -Fxq "$rid" <<< "$declared_ids"; then',
    '        echo "  [missing declaration] Role $rname ($rid)"',
    '        PENDING_ACTIONS+=("DECLARE_ROLE|${label}|${app_id}|${sp_id}|${rname}|${rid}")',
    '      fi',
    '      if grep -Fxq "$rid" <<< "$granted_roles"; then',
    '        echo "  [already granted] Role $rname ($rid)"',
    '      else',
    '        echo "  [missing grant]   Role $rname ($rid)"',
    '        PENDING_ACTIONS+=("GRANT_ROLE|${label}|${app_id}|${sp_id}|${rname}|${rid}")',
    '      fi',
    '    done',
    '  fi',
    '  while IFS= read -r existing_rid; do',
    '    [[ -z "$existing_rid" ]] && continue',
    '    if [[ " $expected_role_ids " != *" $existing_rid "* ]]; then',
    '      echo "  [unexpected grant - preserved for review] Role id $existing_rid"',
    '    fi',
    '  done <<< "$granted_roles"',
    '  if [[ -n "$scopes_csv" ]]; then',
    '    IFS="," read -r -a spairs <<< "$scopes_csv"',
    '    local missing_scopes=()',
    '    for pair in "${spairs[@]}"; do',
    '      local sname="${pair%%=*}" sid="${pair#*=}"',
    '      if ! grep -Fxq "$sid" <<< "$declared_ids"; then',
    '        echo "  [missing declaration] Scope $sname ($sid)"',
    '        PENDING_ACTIONS+=("DECLARE_SCOPE|${label}|${app_id}|${sp_id}|${sname}|${sid}")',
    '      fi',
    '      if [[ " $existing_scopes " == *" $sname "* ]]; then',
    '        echo "  [already granted] Scope $sname"',
    '      else',
    '        echo "  [missing grant]   Scope $sname"',
    '        missing_scopes+=("$sname")',
    '      fi',
    '    done',
    '    if (( ${#missing_scopes[@]} > 0 )); then',
    '      PENDING_ACTIONS+=("GRANT_SCOPES|${label}|${app_id}|${sp_id}|${missing_scopes[*]}|")',
    '    fi',
    '  fi',
    '}',
    '',
  ];

  for (const app of validApps) {
    const label = shellSafeLabel(`${app.displayName} (${app.key})`);
    const rolesCsv = (app.applicationRoles || [])
      .filter((r) => PERM_NAME_RE.test(r.name) && isGuid(r.id))
      .map((r) => `${r.name}=${r.id.toLowerCase()}`)
      .join(',');
    const scopesCsv = (app.delegatedScopes || [])
      .filter((s) => PERM_NAME_RE.test(s.name) && isGuid(s.id))
      .map((s) => `${s.name}=${s.id.toLowerCase()}`)
      .join(',');
    lines.push(
      `preview_and_queue_app '${label}' '${app.appId.toLowerCase()}' '${app.servicePrincipalObjectId.toLowerCase()}' '${rolesCsv}' '${scopesCsv}'`,
    );
  }

  const followUps = validApps.flatMap((a) =>
    (a.followUps || []).map((f) => `${a.key}: ${f.kind} (${f.name})`),
  );
  if (followUps.length > 0) {
    lines.push('');
    lines.push('echo ""');
    lines.push(
      'echo "Follow-ups NOT granted org-wide here (run tools/azure/m365-post-consent.ps1):"',
    );
    for (const f of followUps) {
      lines.push(`echo "  - ${shellSafeLabel(f)}"`);
    }
  }

  if (adminConsentEnabled) {
    lines.push('');
    lines.push(
      'echo "NOTE: entra_admin_consent_enabled is true in Terraform. Import pasted grants (terraform import) to avoid 409 RoleAssignmentExists on next apply."',
    );
  }

  lines.push(
    '',
    'if (( ${#PENDING_ACTIONS[@]} == 0 )); then',
    '  echo ""',
    '  echo "All declared Microsoft Graph permissions are already granted (0 changes)."',
    '  exit 0',
    'fi',
    '',
    'echo ""',
    'echo "Planned additions: ${#PENDING_ACTIONS[@]}"',
    'if (( AUTO_YES == 0 )); then',
    '  read -r -p "Apply these Microsoft Graph permission additions? [y/N] " REPLY',
    '  if [[ ! "$REPLY" =~ ^[Yy]$ ]]; then',
    '    echo "Aborted. No grants were changed."',
    '    exit 0',
    '  fi',
    'fi',
    '',
    'for entry in "${PENDING_ACTIONS[@]}"; do',
    '  IFS="|" read -r kind label app_id sp_id pname pid <<< "$entry"',
    '  case "$kind" in',
    '    DECLARE_ROLE)',
    '      if az ad app permission add --id "$app_id" --api "$GRAPH_APP_ID" --api-permissions "${pid}=Role" >/dev/null; then',
    '        echo "  [declared] Role $pname on $label"',
    '      else',
    '        echo "  [failed]   Declare Role $pname on $label" >&2; FAILED_COUNT=$((FAILED_COUNT + 1))',
    '      fi',
    '      ;;',
    '    DECLARE_SCOPE)',
    '      if az ad app permission add --id "$app_id" --api "$GRAPH_APP_ID" --api-permissions "${pid}=Scope" >/dev/null; then',
    '        echo "  [declared] Scope $pname on $label"',
    '      else',
    '        echo "  [failed]   Declare Scope $pname on $label" >&2; FAILED_COUNT=$((FAILED_COUNT + 1))',
    '      fi',
    '      ;;',
    '    GRANT_ROLE)',
    '      body="{\\"principalId\\":\\"${sp_id}\\",\\"resourceId\\":\\"${GRAPH_SP_ID}\\",\\"appRoleId\\":\\"${pid}\\"}"',
    '      if az rest --method POST --url "https://graph.microsoft.com/v1.0/servicePrincipals/${sp_id}/appRoleAssignments" --headers "Content-Type=application/json" --body "$body" >/dev/null; then',
    '        echo "  [granted]  Role $pname on $label"',
    '      else',
    '        echo "  [failed]   Grant Role $pname on $label" >&2; FAILED_COUNT=$((FAILED_COUNT + 1))',
    '      fi',
    '      ;;',
    '    GRANT_SCOPES)',
    '      grant_id="$(az rest --method GET --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?\\$filter=clientId%20eq%20\x27${sp_id}\x27&\\$select=id,scope,resourceId,consentType" --query "value[?resourceId==\x27${GRAPH_SP_ID}\x27 && consentType==\x27AllPrincipals\x27].id | [0]" -o tsv)"',
    '      cur_scopes="$(az rest --method GET --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?\\$filter=clientId%20eq%20\x27${sp_id}\x27&\\$select=id,scope,resourceId,consentType" --query "value[?resourceId==\x27${GRAPH_SP_ID}\x27 && consentType==\x27AllPrincipals\x27].scope | [0]" -o tsv)"',
    '      merged="$(printf "%s %s\\n" "$cur_scopes" "$pname" | tr " " "\\n" | awk "NF && !seen[\\$0]++" | paste -sd " " -)"',
    '      if [[ -n "$grant_id" ]]; then',
    '        body="{\\"scope\\":\\"${merged}\\"}"',
    '        if az rest --method PATCH --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants/${grant_id}" --headers "Content-Type=application/json" --body "$body" >/dev/null; then',
    '          echo "  [granted]  Scopes ($pname) on $label"',
    '        else',
    '          echo "  [failed]   Update delegated scopes on $label" >&2; FAILED_COUNT=$((FAILED_COUNT + 1))',
    '        fi',
    '      else',
    '        body="{\\"clientId\\":\\"${sp_id}\\",\\"consentType\\":\\"AllPrincipals\\",\\"resourceId\\":\\"${GRAPH_SP_ID}\\",\\"scope\\":\\"${merged}\\"}"',
    '        if az rest --method POST --url "https://graph.microsoft.com/v1.0/oauth2PermissionGrants" --headers "Content-Type=application/json" --body "$body" >/dev/null; then',
    '          echo "  [granted]  Scopes ($pname) on $label"',
    '        else',
    '          echo "  [failed]   Create delegated grant on $label" >&2; FAILED_COUNT=$((FAILED_COUNT + 1))',
    '        fi',
    '      fi',
    '      ;;',
    '  esac',
    'done',
    '',
    'echo ""',
    'echo "=== Verification (re-reading effective grants from Microsoft Graph) ==="',
    'PENDING_ACTIONS=()',
  );

  for (const app of validApps) {
    const label = shellSafeLabel(`${app.displayName} (${app.key})`);
    const rolesCsv = (app.applicationRoles || [])
      .filter((r) => PERM_NAME_RE.test(r.name) && isGuid(r.id))
      .map((r) => `${r.name}=${r.id.toLowerCase()}`)
      .join(',');
    const scopesCsv = (app.delegatedScopes || [])
      .filter((s) => PERM_NAME_RE.test(s.name) && isGuid(s.id))
      .map((s) => `${s.name}=${s.id.toLowerCase()}`)
      .join(',');
    lines.push(
      `preview_and_queue_app '${label}' '${app.appId.toLowerCase()}' '${app.servicePrincipalObjectId.toLowerCase()}' '${rolesCsv}' '${scopesCsv}'`,
    );
  }

  lines.push(
    '',
    'if (( FAILED_COUNT > 0 || ${#PENDING_ACTIONS[@]} > 0 )); then',
    '  echo "SUMMARY: failed=${FAILED_COUNT}, pending=${#PENDING_ACTIONS[@]} (Entra replication can take a few seconds; re-check in Pulse)." >&2',
    '  exit 1',
    'fi',
    'echo "SUMMARY: all declared Microsoft Graph permissions verified granted."',
    '',
  );

  return lines.join('\n');
}

export class GraphPermissions {
  /**
   * github: GitHub App client (headSha, getFile)
   * graphClient: optional TeamsBotClient-compatible object with .credentialPresent and .graph(path) (GET only)
   * fleet: { repo, base }
   * hub: { slug }
   */
  constructor({ github = null, graphClient = null, fleet = {}, hub = {}, now = Date.now } = {}) {
    this.github = github;
    this.graphClient = graphClient;
    this.fleet = { repo: fleet?.repo || '', base: fleet?.base || 'main' };
    this.hub = { slug: hub?.slug || 'hub' };
    this.now = now;
    this.graphSpCache = null;
  }

  get enabled() {
    return Boolean(this.github && this.fleet.repo);
  }

  async _graphCollection(path) {
    const rows = [];
    let next = path;
    const seen = new Set();
    while (next) {
      if (seen.has(next) || seen.size >= MAX_GRAPH_PAGES) {
        return { ok: false, status: 502, reason: 'Graph pagination incomplete' };
      }
      seen.add(next);
      const r = await this.graphClient.graph(next);
      if (!r?.ok) {
        return {
          ok: false,
          status: r?.status || 502,
          reason: scrubSecrets(String(r?.reason || `Graph returned HTTP ${r?.status || 502}`)),
        };
      }
      if (!Array.isArray(r.body?.value)) {
        return { ok: false, status: 502, reason: 'Unexpected Microsoft Graph response shape' };
      }
      rows.push(...r.body.value);
      next = '';
      if (r.body['@odata.nextLink']) {
        try {
          const nextUrl = new URL(r.body['@odata.nextLink']);
          const base = new URL(
            `${this.graphClient.graphUrl || 'https://graph.microsoft.com/v1.0'}${path}`,
          );
          if (nextUrl.origin !== base.origin || nextUrl.pathname !== base.pathname) {
            return { ok: false, status: 502, reason: 'Unexpected Graph pagination target' };
          }
          next = `${path.split('?')[0]}${nextUrl.search}`;
        } catch {
          return { ok: false, status: 502, reason: 'Invalid Graph pagination link' };
        }
      }
    }
    return { ok: true, rows };
  }

  async _resolveGraphSpId() {
    if (this.graphSpCache && this.now() - this.graphSpCache.at < GRAPH_SP_CACHE_TTL_MS) {
      return { ok: true, id: this.graphSpCache.id };
    }
    const filter = encodeURIComponent(`appId eq '${GRAPH_APP_ID}'`);
    const r = await this.graphClient.graph(`/servicePrincipals?$filter=${filter}&$select=id`);
    if (!r?.ok) {
      return {
        ok: false,
        status: r?.status || 502,
        reason: scrubSecrets(String(r?.reason || `Graph returned HTTP ${r?.status || 502}`)),
      };
    }
    const id = String(r.body?.value?.[0]?.id || '')
      .trim()
      .toLowerCase();
    if (!isGuid(id)) {
      return { ok: false, status: 502, reason: 'Microsoft Graph service principal id missing' };
    }
    this.graphSpCache = { id, at: this.now() };
    return { ok: true, id };
  }

  async _fetchLive(apps) {
    if (!this.graphClient?.credentialPresent) {
      return {
        liveStatus: 'unavailable',
        liveNotice:
          'Live Graph inspection is not configured on this hub. Review the declared permissions and run the Cloud Shell block below.',
        byKey: new Map(),
      };
    }
    const spRes = await this._resolveGraphSpId();
    if (!spRes.ok) {
      const denied = spRes.status === 401 || spRes.status === 403;
      return {
        liveStatus: denied ? 'insufficient_privileges' : 'error',
        liveNotice: denied
          ? 'Live Graph inspection requires Application.Read.All on the hub identity. Review declared permissions and run the Cloud Shell block below.'
          : spRes.reason,
        byKey: new Map(),
      };
    }
    const graphSpId = spRes.id;
    const byKey = new Map();
    let deniedCount = 0;
    let errorMsg = '';

    for (const app of apps) {
      if (!isGuid(app.servicePrincipalObjectId)) continue;
      const spId = app.servicePrincipalObjectId.toLowerCase();
      const [rolesRes, scopesRes] = await Promise.all([
        this._graphCollection(
          `/servicePrincipals/${spId}/appRoleAssignments?$select=appRoleId,resourceId`,
        ),
        this._graphCollection(
          `/oauth2PermissionGrants?$filter=${encodeURIComponent(`clientId eq '${spId}'`)}&$select=scope,resourceId,consentType`,
        ),
      ]);
      if (!rolesRes.ok || !scopesRes.ok) {
        const failed = !rolesRes.ok ? rolesRes : scopesRes;
        if (failed.status === 401 || failed.status === 403) deniedCount++;
        else if (!errorMsg) errorMsg = failed.reason;
        continue;
      }
      byKey.set(app.key, {
        graphSpId,
        appRoleAssignments: rolesRes.rows,
        oauth2PermissionGrants: scopesRes.rows,
      });
    }

    if (byKey.size === 0 && deniedCount > 0) {
      return {
        liveStatus: 'insufficient_privileges',
        liveNotice:
          'Live Graph inspection returned 403. Grant Application.Read.All on the hub identity to see live grant status in Pulse.',
        byKey,
      };
    }
    if (byKey.size === 0 && errorMsg) {
      return { liveStatus: 'error', liveNotice: errorMsg, byKey };
    }
    return {
      liveStatus: 'checked',
      liveNotice:
        deniedCount > 0
          ? 'Some service principals could not be read from Microsoft Graph (403).'
          : null,
      byKey,
    };
  }

  /** Read declared permissions from fleet git, diff against live Graph grants, and attach Cloud Shell scripts. */
  async read(slug) {
    if (!this.enabled) {
      throw new HttpError(
        503,
        'Microsoft permissions status is not configured (GitHub App and FLEET_REPO)',
      );
    }
    const isHub = slug === this.hub.slug;
    const path = isHub ? HUB_GRAPH_PERMISSIONS_PATH : spokeGraphPermissionsPath(slug);
    const sha = await this.github.headSha(this.fleet.repo, this.fleet.base);
    let file = null;
    try {
      file = await this.github.getFile(this.fleet.repo, path, sha);
    } catch {
      file = null;
    }
    if (!file?.text) {
      return {
        configured: false,
        reason: 'no_fleet_file',
        scope: isHub ? 'hub' : 'spoke',
        sourcePath: path,
        sourceSha: sha,
        liveStatus: 'unavailable',
        liveNotice: null,
        checkedAt: new Date(this.now()).toISOString(),
        tenantId: null,
        release: null,
        adminConsentEnabled: false,
        requiredOperatorRole: OPERATOR_ROLE_APP,
        apps: [],
        cloudShellScript: '',
      };
    }

    let parsed;
    try {
      parsed = parseYaml(file.text);
    } catch (err) {
      throw new HttpError(422, 'invalid_graph_permissions', {
        errors: [`${path} is not valid YAML: ${err.message}`],
      });
    }

    const manifest = normalizeManifestDoc(parsed);
    if (!manifest || manifest.apps.length === 0) {
      return {
        configured: false,
        reason: 'no_apps',
        scope: isHub ? 'hub' : 'spoke',
        sourcePath: path,
        sourceSha: sha,
        liveStatus: 'unavailable',
        liveNotice: null,
        checkedAt: new Date(this.now()).toISOString(),
        tenantId: manifest?.tenantId || null,
        release: manifest?.release || null,
        adminConsentEnabled: manifest?.adminConsentEnabled ?? false,
        requiredOperatorRole: OPERATOR_ROLE_APP,
        apps: [],
        cloudShellScript: '',
      };
    }

    const live = await this._fetchLive(manifest.apps);
    const apps = manifest.apps.map((app) => {
      const diffed = diffAppPermissions(app, live.byKey.get(app.key) || null);
      return {
        ...diffed,
        cloudShellScript: buildCloudShellScript({
          tenantId: manifest.tenantId,
          apps: [app],
          adminConsentEnabled: manifest.adminConsentEnabled,
        }),
      };
    });

    const appsNeedingScript = manifest.apps.filter((_app, idx) => {
      const d = apps[idx];
      return d.counts.missing > 0 || (d.status === 'unchecked' && d.counts.declared > 0);
    });
    const combinedScript = buildCloudShellScript({
      tenantId: manifest.tenantId,
      apps: appsNeedingScript.length > 0 ? appsNeedingScript : manifest.apps,
      adminConsentEnabled: manifest.adminConsentEnabled,
    });

    const totals = apps.reduce(
      (acc, a) => ({
        apps: acc.apps + 1,
        declared: acc.declared + a.counts.declared,
        granted: acc.granted + a.counts.granted,
        missing: acc.missing + a.counts.missing,
        extra: acc.extra + a.counts.extra,
        followUps: acc.followUps + a.counts.followUps,
      }),
      { apps: 0, declared: 0, granted: 0, missing: 0, extra: 0, followUps: 0 },
    );

    return {
      configured: true,
      reason: null,
      scope: isHub ? 'hub' : 'spoke',
      sourcePath: path,
      sourceSha: sha,
      liveStatus: live.liveStatus,
      liveNotice: live.liveNotice,
      checkedAt: new Date(this.now()).toISOString(),
      tenantId: manifest.tenantId || null,
      release: manifest.release || null,
      adminConsentEnabled: manifest.adminConsentEnabled,
      requiredOperatorRole: OPERATOR_ROLE_APP,
      terraformOwnershipNotice: manifest.adminConsentEnabled
        ? 'entra_admin_consent_enabled is true in Terraform. Import pasted grants (terraform import) before the next apply, or run terraform state rm on grants before flipping entra_admin_consent_enabled to false.'
        : 'entra_admin_consent_enabled is false in Terraform, so Cloud Shell grants do not collide with Terraform plans.',
      totals,
      apps,
      cloudShellScript: combinedScript,
    };
  }
}
