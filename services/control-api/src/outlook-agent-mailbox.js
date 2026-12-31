// Per-spoke Outlook agent mailbox guided setup, versioned Exchange PowerShell handoff,
// read-only verification across 5 domains, synthetic round-trip gating, and activation
// lifecycle (#345).
//
// Security boundaries:
// - Zero Microsoft credentials, client secrets, passwords, tokens, message subjects, or bodies
//   are accepted, logged, audited, or stored.
// - All Exchange/Entra changes stay out of the Control API; admins run the generated versioned
//   PowerShell script directly via Microsoft's interactive sign-in flow.
// - Remote probe/verifier free-text fields and error bodies are discarded rather than stored or surfaced.

import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import {
  HUB_GRAPH_PERMISSIONS_PATH,
  normalizeManifestDoc,
  spokeGraphPermissionsPath,
} from './graph-permissions.js';
import { HttpError } from './http.js';

export const SCRIPT_VERSION = '1.0.0';

/**
 * Microsoft Graph application role IDs (not delegated scope IDs) that grant org-wide Mail.* access.
 * Verified against Microsoft Graph permissions reference (learn.microsoft.com/en-us/graph/permissions-reference).
 * Note: delegated Mail.Read is 570282fd-fa5c-430d-a7fd-fc8dc98a9dca; application Mail.Read is 810c84a8-4a9e-49e6-bf7d-12d183f40d01.
 * None of these application roles may ever be granted to a spoke's dedicated Outlook agent email app.
 */
export const ORG_WIDE_MAIL_ROLE_IDS = Object.freeze({
  '810c84a8-4a9e-49e6-bf7d-12d183f40d01': 'Mail.Read',
  'e2a3a72e-5f79-4c64-b1b1-878b674786c9': 'Mail.ReadWrite',
  'b633e1c5-b582-4048-a93e-9f11b44c7e96': 'Mail.Send',
  '6be147d2-ea4f-4b5a-a3fa-3eab6f3c140a': 'Mail.ReadBasic',
  '693c5e45-0940-467d-9b8a-1022fb9d42ef': 'Mail.ReadBasic.All',
});

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const SMTP_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;
const DISPLAY_NAME_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/;

const VALID_MODES = new Set(['existing', 'new']);
const NON_PASSING_CHECK_STATUSES = new Set([
  'pending_propagation',
  'missing_privileges',
  'unavailable',
  'action_required',
]);
const CHECK_IDS = Object.freeze([
  'mailbox_identity',
  'access_boundaries',
  'mail_flow_rules',
  'inbound_subscription',
  'governed_reply_path',
]);

const PUT_ALLOWED_KEYS = new Set([
  'mode',
  'mailboxAddress',
  'mailboxDisplayName',
  'mailboxObjectId',
  'tenantId',
  'appId',
  'servicePrincipalObjectId',
  'canaryDeniedMailbox',
]);

const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  'clientsecret',
  'client_secret',
  'password',
  'passwd',
  'secret',
  'token',
  'bearer',
  'cookie',
  'cookies',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'privatekey',
  'private_key',
  'certificate',
  'pfx',
  'apikey',
  'api_key',
  'authorization',
  'credential',
  'credentials',
]);

const CORE_ROUND_TRIP_KEYS = Object.freeze([
  'inboundTurnOnIntendedSpoke',
  'specialistUnderForwarderAuthority',
  'reviewerApproved',
  'singleReplyInOriginalThreadAndSentItems',
  'blockedReviewYieldedNoReply',
  'duplicateNotificationSuppressed',
  'crossSpokeIsolationVerified',
]);
const ALL_ROUND_TRIP_KEYS = CORE_ROUND_TRIP_KEYS;
const ROUND_TRIP_KEY_SET = new Set(ALL_ROUND_TRIP_KEYS);
const ROUND_TRIP_BINDING_KEYS = new Set([
  'slug',
  'tenantId',
  'appId',
  'servicePrincipalObjectId',
  'canaryDeniedMailbox',
  'mailboxAddress',
  'mailboxObjectId',
  'mailboxId',
  'target',
  'mailbox',
]);

function checkProbeIdentityBindings(primary, expected, envelope = null) {
  const fields = ['slug', 'tenantId', 'appId', 'servicePrincipalObjectId'];
  for (const field of fields) {
    const want = String(expected?.[field] || '')
      .trim()
      .toLowerCase();
    if (!want) return 'missing';
    const pVal = typeof primary?.[field] === 'string' ? primary[field].trim().toLowerCase() : '';
    const eVal =
      envelope && typeof envelope?.[field] === 'string' ? envelope[field].trim().toLowerCase() : '';
    if (!pVal && !eVal) return 'missing';
    if ((pVal && pVal !== want) || (eVal && eVal !== want)) return 'mismatch';
  }
  return 'ok';
}

const READY_REQUIREMENT_NOTICE =
  'Ready appears only after a live synthetic round trip succeeds. Microsoft sign-in, copying the script, or saving a draft is insufficient.';
const CREDENTIALS_POLICY =
  "Microsoft administrator credentials stay out of Pulse. Sign in directly through Microsoft's own flow in Exchange Online PowerShell.";
const REQUIRED_ROLE =
  'Exchange Administrator (and Privileged Role Administrator or Global Administrator for Entra app verification)';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isValidGuid = (v) =>
  typeof v === 'string' && GUID_RE.test(v) && v.toLowerCase() !== ZERO_GUID;

function isValidSmtpAddress(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed !== value || trimmed.length === 0 || trimmed.length > 254) return false;
  if (!SMTP_RE.test(trimmed)) return false;
  const [local, domain] = trimmed.split('@');
  if (!local || !domain) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.some((l) => !l || l.startsWith('-') || l.endsWith('-'))) return false;
  return true;
}

function assertValidSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    throw new HttpError(400, 'invalid spoke slug');
  }
  return slug;
}

function assertValidSmtp(value, fieldName) {
  if (!isValidSmtpAddress(value)) {
    throw new HttpError(
      400,
      `${fieldName} must be a valid email address with no special characters`,
    );
  }
  return value.toLowerCase();
}

function assertValidGuidField(value, fieldName) {
  if (!isValidGuid(value)) {
    throw new HttpError(400, `${fieldName} must be a valid non-empty GUID`);
  }
  return value.toLowerCase();
}

function assertValidDisplayName(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || !DISPLAY_NAME_SAFE_RE.test(value.trim())) {
    throw new HttpError(
      400,
      'mailboxDisplayName must contain only letters, numbers, spaces, and basic punctuation (._()-)',
    );
  }
  return value.trim();
}

function scopeNamesFor(slug) {
  return {
    managementScopeName: `axle-email-${slug}`,
    readWriteAssignmentName: `axle-email-${slug}-readwrite`,
    sendAssignmentName: `axle-email-${slug}-send`,
    inboundRuleName: `axle-agent-no-external-in-${slug}`,
    outboundRuleName: `axle-agent-no-external-out-${slug}`,
    customAttributeValue: `axle-email-channel-${slug}`,
    appDisplayName: `Axle Outlook agent email (${slug})`,
    multiSpokeNote:
      'Resources are scoped per spoke slug so adding or disabling another spoke in the same Microsoft organization does not replace this binding.',
  };
}

function assertEmptyBody(body) {
  if (body === undefined || body === null) return;
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  const keys = Object.keys(body);
  if (keys.length > 0) {
    for (const k of keys) {
      if (FORBIDDEN_CREDENTIAL_KEYS.has(k.toLowerCase())) {
        throw new HttpError(400, `credential field "${k}" is not accepted`);
      }
    }
    throw new HttpError(400, `unexpected field "${keys[0]}"`);
  }
}

function validatePutPayload(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      throw new HttpError(
        400,
        `credential field "${key}" is rejected; Microsoft credentials stay out of Pulse`,
      );
    }
    if (!PUT_ALLOWED_KEYS.has(key)) {
      throw new HttpError(400, `unknown field "${key}"`);
    }
  }
  const mode = body.mode;
  if (!VALID_MODES.has(mode)) {
    throw new HttpError(400, 'mode must be "existing" or "new"');
  }
  const mailboxAddress = assertValidSmtp(body.mailboxAddress, 'mailboxAddress');
  const isBlank = (v) => v === undefined || v === null || v === '';
  const mailboxDisplayName = isBlank(body.mailboxDisplayName)
    ? ''
    : assertValidDisplayName(body.mailboxDisplayName, '');
  const mailboxObjectId = isBlank(body.mailboxObjectId)
    ? ''
    : assertValidGuidField(body.mailboxObjectId, 'mailboxObjectId');
  const tenantId = isBlank(body.tenantId) ? '' : assertValidGuidField(body.tenantId, 'tenantId');
  const appId = isBlank(body.appId) ? '' : assertValidGuidField(body.appId, 'appId');
  const servicePrincipalObjectId = isBlank(body.servicePrincipalObjectId)
    ? ''
    : assertValidGuidField(body.servicePrincipalObjectId, 'servicePrincipalObjectId');
  const canaryDeniedMailbox = isBlank(body.canaryDeniedMailbox)
    ? ''
    : assertValidSmtp(body.canaryDeniedMailbox, 'canaryDeniedMailbox');
  if (canaryDeniedMailbox && canaryDeniedMailbox === mailboxAddress) {
    throw new HttpError(400, 'canaryDeniedMailbox must differ from mailboxAddress');
  }
  return {
    mode,
    mailboxAddress,
    mailboxDisplayName,
    mailboxObjectId,
    tenantId,
    appId,
    servicePrincipalObjectId,
    canaryDeniedMailbox,
  };
}

function defaultEvidence() {
  return {
    inboundTurnOnIntendedSpoke: false,
    specialistUnderForwarderAuthority: false,
    reviewerApproved: false,
    singleReplyInOriginalThreadAndSentItems: false,
    blockedReviewYieldedNoReply: false,
    duplicateNotificationSuppressed: false,
    crossSpokeIsolationVerified: false,
  };
}

function validateRoundTripPayload(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'request body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      throw new HttpError(400, `credential field "${key}" is not accepted`);
    }
    if (ROUND_TRIP_BINDING_KEYS.has(key)) {
      if (typeof body[key] !== 'string') {
        throw new HttpError(400, `${key} must be a string`);
      }
      continue;
    }
    if (key !== 'passed' && key !== 'evidence') {
      throw new HttpError(400, `unknown field "${key}"`);
    }
  }
  if (typeof body.passed !== 'boolean') {
    throw new HttpError(400, 'passed must be a boolean');
  }
  if (!isPlainObject(body.evidence)) {
    throw new HttpError(400, 'evidence must be an object of boolean flags');
  }
  for (const key of Object.keys(body.evidence)) {
    if (!ROUND_TRIP_KEY_SET.has(key)) {
      throw new HttpError(400, `unknown or disallowed evidence field "${key}"`);
    }
    if (typeof body.evidence[key] !== 'boolean') {
      throw new HttpError(400, `evidence.${key} must be a boolean`);
    }
  }
  const normalized = defaultEvidence();
  for (const key of ALL_ROUND_TRIP_KEYS) {
    if (Object.hasOwn(body.evidence, key)) {
      normalized[key] = body.evidence[key];
    }
  }
  if (body.passed === true) {
    const missing = CORE_ROUND_TRIP_KEYS.filter((k) => normalized[k] !== true);
    if (missing.length > 0) {
      throw new HttpError(
        400,
        `passed: true requires all core round-trip checks to be true (false/missing: ${missing.join(', ')})`,
      );
    }
  }
  return {
    passed: body.passed,
    status: body.passed ? 'passed' : 'failed',
    evidence: normalized,
  };
}

export function hasCompleteOutlookIdentity(row) {
  return Boolean(
    isValidSmtpAddress(row?.mailbox_address) &&
      isValidGuid(row?.tenant_id) &&
      isValidGuid(row?.app_id) &&
      isValidGuid(row?.service_principal_object_id) &&
      isValidGuid(row?.mailbox_object_id),
  );
}

/**
 * Generate a reviewable, versioned, idempotent Exchange Online PowerShell setup script
 * strictly scoped to one spoke. Refuses invalid or metacharacter-bearing inputs without interpolation.
 */
export function buildExchangeSetupScript(input = {}) {
  const slug = assertValidSlug(input.slug);
  const mode = input.mode ?? 'existing';
  if (!VALID_MODES.has(mode)) {
    throw new HttpError(400, 'mode must be "existing" or "new"');
  }
  const mailboxAddress = assertValidSmtp(input.mailboxAddress, 'mailboxAddress');
  const tenantId = assertValidGuidField(input.tenantId, 'tenantId');
  const appId = assertValidGuidField(input.appId, 'appId');
  const servicePrincipalObjectId = assertValidGuidField(
    input.servicePrincipalObjectId,
    'servicePrincipalObjectId',
  );
  const mailboxDisplayName = assertValidDisplayName(
    input.mailboxDisplayName,
    `Agent Email (${slug})`,
  );
  const canaryDeniedMailbox =
    input.canaryDeniedMailbox === undefined ||
    input.canaryDeniedMailbox === null ||
    input.canaryDeniedMailbox === ''
      ? ''
      : assertValidSmtp(input.canaryDeniedMailbox, 'canaryDeniedMailbox');
  if (canaryDeniedMailbox && canaryDeniedMailbox === mailboxAddress) {
    throw new HttpError(400, 'canaryDeniedMailbox must differ from mailboxAddress');
  }

  const names = scopeNamesFor(slug);
  const paramLines = canaryDeniedMailbox
    ? ['  [switch]$AutoApprove']
    : [
        '  [switch]$AutoApprove,',
        '  [Parameter(Mandatory = $true)]',
        '  [string]$DeniedMailboxAddress',
      ];
  const immutableIdentityLines = [
    `Set-Variable -Name ExpectedTenantId -Value '${tenantId}' -Option ReadOnly`,
    `Set-Variable -Name MailboxAddress -Value '${mailboxAddress}' -Option ReadOnly`,
    `Set-Variable -Name MailboxDisplayName -Value '${mailboxDisplayName}' -Option ReadOnly`,
    `Set-Variable -Name AppId -Value '${appId}' -Option ReadOnly`,
    `Set-Variable -Name ServicePrincipalObjectId -Value '${servicePrincipalObjectId}' -Option ReadOnly`,
    ...(canaryDeniedMailbox
      ? [`Set-Variable -Name DeniedMailboxAddress -Value '${canaryDeniedMailbox}' -Option ReadOnly`]
      : []),
  ];

  const mailboxStep =
    mode === 'new'
      ? [
          '$existingMailbox = Get-EXOMailbox -Identity $MailboxAddress -ErrorAction SilentlyContinue',
          'if ($null -eq $existingMailbox) {',
          '  if ($PSCmdlet.ShouldProcess($MailboxAddress, "Create shared mailbox")) {',
          '    $null = New-Mailbox -Shared -Name $MailboxDisplayName -DisplayName $MailboxDisplayName -PrimarySmtpAddress $MailboxAddress',
          '    Write-Host "[created] Shared mailbox $MailboxAddress"',
          '  }',
          "} elseif ($existingMailbox.RecipientTypeDetails -ne 'SharedMailbox') {",
          '  throw "Mailbox $MailboxAddress already exists with RecipientTypeDetails=$($existingMailbox.RecipientTypeDetails); expected SharedMailbox."',
          '} else {',
          '  Write-Host "[ok] Shared mailbox $MailboxAddress already exists"',
          '}',
        ]
      : [
          '$existingMailbox = Get-EXOMailbox -Identity $MailboxAddress -ErrorAction SilentlyContinue',
          'if ($null -eq $existingMailbox) {',
          '  throw "Existing shared mailbox $MailboxAddress was not found. Create it first or switch mode to new."',
          '}',
          "if ($existingMailbox.RecipientTypeDetails -ne 'SharedMailbox') {",
          '  throw "Mailbox $MailboxAddress is $($existingMailbox.RecipientTypeDetails); expected SharedMailbox."',
          '}',
          'Write-Host "[ok] Verified existing shared mailbox $MailboxAddress"',
        ];

  const lines = [
    '#Requires -Version 5.1',
    '<#',
    '.SYNOPSIS',
    `  Idempotent Exchange Online RBAC setup for Axle Outlook agent email spoke '${slug}'.`,
    '.NOTES',
    `  ScriptVersion: ${SCRIPT_VERSION}`,
    `  SpokeSlug: ${slug}`,
    `  Mode: ${mode}`,
    `  ExpectedTenantId: ${tenantId}`,
    `  MailboxAddress: ${mailboxAddress}`,
    `  DedicatedAppId: ${appId}`,
    `  ServicePrincipalObjectId: ${servicePrincipalObjectId}`,
    ...(canaryDeniedMailbox ? [`  CanaryDeniedMailbox: ${canaryDeniedMailbox}`] : []),
    `  ManagementScope: ${names.managementScopeName}`,
    '  Security: Never embeds or requests client secrets or passwords. Uses Microsoft interactive sign-in.',
    '  Important: Do NOT grant org-wide Mail.Read, Mail.ReadWrite, Mail.Send, Mail.ReadBasic, or Mail.ReadBasic.All in Entra ID.',
    '#>',
    '[CmdletBinding(SupportsShouldProcess = $true)]',
    'param(',
    ...paramLines,
    ')',
    '',
    'Set-StrictMode -Version Latest',
    "$ErrorActionPreference = 'Stop'",
    '',
    ...immutableIdentityLines,
    '',
    `$ScopeName = '${names.managementScopeName}'`,
    `$ReadWriteAssignment = '${names.readWriteAssignmentName}'`,
    `$SendAssignment = '${names.sendAssignmentName}'`,
    `$InboundRuleName = '${names.inboundRuleName}'`,
    `$OutboundRuleName = '${names.outboundRuleName}'`,
    `$CustomAttr = '${names.customAttributeValue}'`,
    `$SpDisplayName = '${names.appDisplayName}'`,
    `$ExpectedFilter = "PrimarySmtpAddress -eq '$MailboxAddress'"`,
    `$RuleOwnershipComment = "axle-email-spoke:${slug} mailbox:$MailboxAddress"`,
    '',
    'if ($DeniedMailboxAddress.ToLowerInvariant() -eq $MailboxAddress.ToLowerInvariant()) {',
    '  throw "DeniedMailboxAddress must be a different mailbox than MailboxAddress."',
    '}',
    '',
    `Write-Host "=== Axle Outlook Agent Mailbox Setup (v${SCRIPT_VERSION}) ==="`,
    `Write-Host "Spoke: ${slug} | Mode: ${mode}"`,
    'Write-Host "Expected tenant: $ExpectedTenantId"',
    'Write-Host "Mailbox: $MailboxAddress"',
    'Write-Host "Dedicated appId: $AppId | SP objectId: $ServicePrincipalObjectId"',
    'Write-Host "Scope: $ScopeName ($ExpectedFilter)"',
    'Write-Host "Role assignments: $ReadWriteAssignment, $SendAssignment"',
    'Write-Host "Transport rules: $InboundRuleName, $OutboundRuleName"',
    'Write-Host "Canary denied mailbox: $DeniedMailboxAddress"',
    '',
    'if (-not $WhatIfPreference -and -not $AutoApprove) {',
    '  $confirm = Read-Host "Type APPLY to continue"',
    "  if ($confirm -cne 'APPLY') {",
    '    Write-Host "Aborted. No Exchange Online changes were made."',
    '    return',
    '  }',
    '}',
    '',
    'if (-not (Get-Module -ListAvailable -Name ExchangeOnlineManagement)) {',
    '  throw "Install ExchangeOnlineManagement first: Install-Module ExchangeOnlineManagement -Scope CurrentUser"',
    '}',
    'Import-Module ExchangeOnlineManagement -ErrorAction Stop',
    '',
    'Connect-ExchangeOnline -Organization $ExpectedTenantId -ShowBanner:$false',
    'try {',
    '  # Verify signed-in tenant matches ExpectedTenantId before any change (StrictMode-safe).',
    '  # Prefer authoritative server-side ExternalDirectoryOrganizationId from Get-OrganizationConfig;',
    '  # fall back to Get-ConnectionInformation only when ExternalDirectoryOrganizationId is absent/empty/zero GUID.',
    "  $actualTenantId = ''",
    '  $orgConfig = Get-OrganizationConfig -ErrorAction SilentlyContinue | Select-Object -First 1',
    '  if ($null -ne $orgConfig) {',
    "    $extOrgProp = $orgConfig.PSObject.Properties['ExternalDirectoryOrganizationId']",
    '    if ($null -ne $extOrgProp -and $null -ne $extOrgProp.Value) {',
    '      $extOrgGuid = [guid]::Empty',
    '      if ([guid]::TryParse(([string]$extOrgProp.Value).Trim(), [ref]$extOrgGuid) -and $extOrgGuid -ne [guid]::Empty) {',
    '        $actualTenantId = $extOrgGuid.ToString().ToLowerInvariant()',
    '      }',
    '    }',
    '  }',
    '  if (-not $actualTenantId) {',
    '    $conn = Get-ConnectionInformation | Select-Object -First 1',
    '    if ($null -ne $conn) {',
    "      $tenantProp = $conn.PSObject.Properties['TenantID']",
    "      if ($null -eq $tenantProp) { $tenantProp = $conn.PSObject.Properties['TenantId'] }",
    '      if ($null -ne $tenantProp -and $null -ne $tenantProp.Value) {',
    '        $tenantGuid = [guid]::Empty',
    '        if ([guid]::TryParse(([string]$tenantProp.Value).Trim(), [ref]$tenantGuid) -and $tenantGuid -ne [guid]::Empty) {',
    '          $actualTenantId = $tenantGuid.ToString().ToLowerInvariant()',
    '        }',
    '      }',
    '      if (-not $actualTenantId) {',
    "        $orgProp = $conn.PSObject.Properties['Organization']",
    '        if ($null -ne $orgProp -and $null -ne $orgProp.Value) {',
    '          $orgGuid = [guid]::Empty',
    '          if ([guid]::TryParse(([string]$orgProp.Value).Trim(), [ref]$orgGuid) -and $orgGuid -ne [guid]::Empty) {',
    '            $actualTenantId = $orgGuid.ToString().ToLowerInvariant()',
    '          }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  if (-not $actualTenantId -or $actualTenantId -ne $ExpectedTenantId.ToLowerInvariant()) {',
    '    throw "Connected tenant ($actualTenantId) does not match ExpectedTenantId ($ExpectedTenantId). Aborting."',
    '  }',
    '  Write-Host "[ok] Verified connected Microsoft tenant: $actualTenantId"',
    '',
    '  # 1. Shared mailbox setup (abort on CustomAttribute1 drift, blocks sign-in reminder, MessageCopyForSentAsEnabled, CustomAttribute1).',
    ...mailboxStep.map((l) => `  ${l}`),
    '  if ($null -ne $existingMailbox) {',
    "    $attrProp = $existingMailbox.PSObject.Properties['CustomAttribute1']",
    "    $existingAttr = if ($null -ne $attrProp -and $null -ne $attrProp.Value) { ([string]$attrProp.Value).Trim() } else { '' }",
    '    if ($existingAttr -and $existingAttr -ne $CustomAttr) {',
    "      throw \"Mailbox $MailboxAddress already has CustomAttribute1='$existingAttr' (expected empty or '$CustomAttr'). Aborting to avoid clobbering another binding.\"",
    '    }',
    '  }',
    '  if ($PSCmdlet.ShouldProcess($MailboxAddress, "Ensure MessageCopyForSentAsEnabled and CustomAttribute1")) {',
    '    Set-Mailbox -Identity $MailboxAddress -MessageCopyForSentAsEnabled $true -CustomAttribute1 $CustomAttr',
    '    Write-Host "[ok] Ensured MessageCopyForSentAsEnabled and CustomAttribute1=$CustomAttr on $MailboxAddress"',
    '  }',
    '  Write-Host "[reminder] Ensure Entra sign-in is blocked (accountEnabled = false) for $MailboxAddress in Microsoft 365 Admin Center."',
    '',
    '  # 2. Exchange service principal for the spoke dedicated app (validate ownership if present).',
    '  $exoSp = Get-ServicePrincipal -Identity $ServicePrincipalObjectId -ErrorAction SilentlyContinue',
    '  if ($null -eq $exoSp) {',
    '    $exoSp = Get-ServicePrincipal -ErrorAction SilentlyContinue | Where-Object { $_.AppId -eq $AppId } | Select-Object -First 1',
    '  }',
    '  if ($null -eq $exoSp) {',
    '    if ($PSCmdlet.ShouldProcess($AppId, "Create Exchange service principal")) {',
    '      $null = New-ServicePrincipal -AppId $AppId -ObjectId $ServicePrincipalObjectId -DisplayName $SpDisplayName',
    '      Write-Host "[created] Exchange service principal $ServicePrincipalObjectId for app $AppId"',
    '    }',
    '  } else {',
    "    $spAppProp = $exoSp.PSObject.Properties['AppId']",
    "    $spObjProp = $exoSp.PSObject.Properties['ObjectId']",
    "    $existingSpAppId = if ($null -ne $spAppProp -and $null -ne $spAppProp.Value) { ([string]$spAppProp.Value).Trim().ToLowerInvariant() } else { '' }",
    "    $existingSpObjId = if ($null -ne $spObjProp -and $null -ne $spObjProp.Value) { ([string]$spObjProp.Value).Trim().ToLowerInvariant() } else { '' }",
    '    if ($existingSpAppId -ne $AppId.ToLowerInvariant()) {',
    "      throw \"Exchange service principal already exists with drifted AppId='$existingSpAppId' (expected '$AppId'). Aborting.\"",
    '    }',
    '    if ($existingSpObjId -and $existingSpObjId -ne $ServicePrincipalObjectId.ToLowerInvariant()) {',
    "      throw \"Exchange service principal already exists with drifted ObjectId='$existingSpObjId' (expected '$ServicePrincipalObjectId'). Aborting.\"",
    '    }',
    '    Write-Host "[ok] Exchange service principal already matches app $AppId ($ServicePrincipalObjectId)"',
    '  }',
    '',
    '  # 3. Per-spoke management scope strictly filtering to PrimarySmtpAddress (abort on drift).',
    '  $existingScope = Get-ManagementScope -Identity $ScopeName -ErrorAction SilentlyContinue',
    '  if ($null -eq $existingScope) {',
    '    if ($PSCmdlet.ShouldProcess($ScopeName, "Create management scope")) {',
    '      $null = New-ManagementScope -Name $ScopeName -RecipientRestrictionFilter $ExpectedFilter',
    '      Write-Host "[created] Management scope $ScopeName ($ExpectedFilter)"',
    '    }',
    '  } else {',
    "    $filterProp = $existingScope.PSObject.Properties['RecipientFilter']",
    "    if ($null -eq $filterProp) { $filterProp = $existingScope.PSObject.Properties['RecipientRestrictionFilter'] }",
    "    $existingFilter = if ($null -ne $filterProp -and $null -ne $filterProp.Value) { ([string]$filterProp.Value).Trim() } else { '' }",
    '    if ($existingFilter -ne $ExpectedFilter) {',
    "      throw \"Management scope $ScopeName already exists with drifted RecipientFilter='$existingFilter' (expected '$ExpectedFilter'). Remove or repair it manually before re-running.\"",
    '    }',
    '    Write-Host "[ok] Management scope $ScopeName already matches $ExpectedFilter"',
    '  }',
    '',
    '  # 4. Per-spoke Exchange RBAC role assignments.',
    '  $roleSpecs = @(',
    "    @{ Name = $ReadWriteAssignment; Role = 'Application Mail.ReadWrite' },",
    "    @{ Name = $SendAssignment; Role = 'Application Mail.Send' }",
    '  )',
    '  foreach ($spec in $roleSpecs) {',
    '    $existingAssignment = Get-ManagementRoleAssignment -Identity $spec.Name -ErrorAction SilentlyContinue',
    '    if ($null -eq $existingAssignment) {',
    '      if ($PSCmdlet.ShouldProcess($spec.Name, "Create role assignment $($spec.Role)")) {',
    '        $null = New-ManagementRoleAssignment -Name $spec.Name -App $AppId -Role $spec.Role -CustomResourceScope $ScopeName',
    '        Write-Host "[created] Role assignment $($spec.Name) ($($spec.Role)) on $ScopeName"',
    '      }',
    '    } else {',
    '      $scopeOk = [string]$existingAssignment.CustomResourceScope -eq $ScopeName',
    '      $roleOk = [string]$existingAssignment.Role -eq $spec.Role',
    '      $appOk = ([string]$existingAssignment.App -eq $AppId) -or ([string]$existingAssignment.App -eq $ServicePrincipalObjectId)',
    '      if ($scopeOk -and $roleOk -and $appOk) {',
    '        Write-Host "[ok] Role assignment $($spec.Name) already matches ($($spec.Role)) on $ScopeName"',
    '      } else {',
    '        throw "Role assignment $($spec.Name) already exists with drifted settings (Role=$($existingAssignment.Role), Scope=$($existingAssignment.CustomResourceScope), App=$($existingAssignment.App)). Remove or repair it before re-running."',
    '      }',
    '    }',
    '  }',
    '',
    '  # 5. Per-spoke internal-only transport rules (ownership marker + abort on drift).',
    '  $inRule = Get-TransportRule -Identity $InboundRuleName -ErrorAction SilentlyContinue',
    '  if ($null -eq $inRule) {',
    '    if ($PSCmdlet.ShouldProcess($InboundRuleName, "Create inbound internal-only transport rule")) {',
    "      $null = New-TransportRule -Name $InboundRuleName -FromScope 'NotInOrganization' -SentTo $MailboxAddress -RejectMessageReasonText 'External mail is not accepted by this internal agent mailbox.' -Comments $RuleOwnershipComment -Enabled $true",
    '      Write-Host "[created] Transport rule $InboundRuleName"',
    '    }',
    '  } else {',
    "    $inCommentsProp = $inRule.PSObject.Properties['Comments']",
    "    $inFromScopeProp = $inRule.PSObject.Properties['FromScope']",
    "    $inSentToProp = $inRule.PSObject.Properties['SentTo']",
    "    $inStateProp = $inRule.PSObject.Properties['State']",
    "    $inComments = if ($null -ne $inCommentsProp -and $null -ne $inCommentsProp.Value) { ([string]$inCommentsProp.Value).Trim() } else { '' }",
    "    $inFromScope = if ($null -ne $inFromScopeProp -and $null -ne $inFromScopeProp.Value) { ([string]$inFromScopeProp.Value).Trim() } else { '' }",
    '    $inSentTo = @()',
    '    if ($null -ne $inSentToProp -and $null -ne $inSentToProp.Value) { $inSentTo = @($inSentToProp.Value | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() } | Where-Object { $_ }) }',
    "    $inState = if ($null -ne $inStateProp -and $null -ne $inStateProp.Value) { ([string]$inStateProp.Value).Trim() } else { '' }",
    "    if ($inComments -ne $RuleOwnershipComment -or $inFromScope -ne 'NotInOrganization' -or $inSentTo.Count -ne 1 -or $inSentTo[0] -ne $MailboxAddress.ToLowerInvariant()) {",
    "      throw \"Transport rule $InboundRuleName already exists with unexpected ownership or targeting (Comments='$inComments', FromScope='$inFromScope', SentTo='$($inSentTo -join ',')'). Remove or repair it manually before re-running.\"",
    '    }',
    "    if ($inState -ne 'Enabled') {",
    '      if ($PSCmdlet.ShouldProcess($InboundRuleName, "Enable verified inbound transport rule")) {',
    '        Enable-TransportRule -Identity $InboundRuleName -Confirm:$false',
    '        Write-Host "[enabled] Transport rule $InboundRuleName"',
    '      }',
    '    } else {',
    '      Write-Host "[ok] Transport rule $InboundRuleName already matches ownership and targeting"',
    '    }',
    '  }',
    '',
    '  $outRule = Get-TransportRule -Identity $OutboundRuleName -ErrorAction SilentlyContinue',
    '  if ($null -eq $outRule) {',
    '    if ($PSCmdlet.ShouldProcess($OutboundRuleName, "Create outbound internal-only transport rule")) {',
    "      $null = New-TransportRule -Name $OutboundRuleName -From $MailboxAddress -SentToScope 'NotInOrganization' -RejectMessageReasonText 'This internal agent mailbox cannot send mail outside the organization.' -Comments $RuleOwnershipComment -Enabled $true",
    '      Write-Host "[created] Transport rule $OutboundRuleName"',
    '    }',
    '  } else {',
    "    $outCommentsProp = $outRule.PSObject.Properties['Comments']",
    "    $outSentToScopeProp = $outRule.PSObject.Properties['SentToScope']",
    "    $outFromProp = $outRule.PSObject.Properties['From']",
    "    $outStateProp = $outRule.PSObject.Properties['State']",
    "    $outComments = if ($null -ne $outCommentsProp -and $null -ne $outCommentsProp.Value) { ([string]$outCommentsProp.Value).Trim() } else { '' }",
    "    $outSentToScope = if ($null -ne $outSentToScopeProp -and $null -ne $outSentToScopeProp.Value) { ([string]$outSentToScopeProp.Value).Trim() } else { '' }",
    '    $outFrom = @()',
    '    if ($null -ne $outFromProp -and $null -ne $outFromProp.Value) { $outFrom = @($outFromProp.Value | ForEach-Object { ([string]$_).Trim().ToLowerInvariant() } | Where-Object { $_ }) }',
    "    $outState = if ($null -ne $outStateProp -and $null -ne $outStateProp.Value) { ([string]$outStateProp.Value).Trim() } else { '' }",
    "    if ($outComments -ne $RuleOwnershipComment -or $outSentToScope -ne 'NotInOrganization' -or $outFrom.Count -ne 1 -or $outFrom[0] -ne $MailboxAddress.ToLowerInvariant()) {",
    "      throw \"Transport rule $OutboundRuleName already exists with unexpected ownership or targeting (Comments='$outComments', SentToScope='$outSentToScope', From='$($outFrom -join ',')'). Remove or repair it manually before re-running.\"",
    '    }',
    "    if ($outState -ne 'Enabled') {",
    '      if ($PSCmdlet.ShouldProcess($OutboundRuleName, "Enable verified outbound transport rule")) {',
    '        Enable-TransportRule -Identity $OutboundRuleName -Confirm:$false',
    '        Write-Host "[enabled] Transport rule $OutboundRuleName"',
    '      }',
    '    } else {',
    '      Write-Host "[ok] Transport rule $OutboundRuleName already matches ownership and targeting"',
    '    }',
    '  }',
    '',
    '  # 6. Post-apply read-only verification.',
    '  if (-not $WhatIfPreference) {',
    '    Write-Host "=== Post-apply verification (read-only) ==="',
    '    $allowedCheck = Test-ServicePrincipalAuthorization -Identity $ServicePrincipalObjectId -Resource $MailboxAddress',
    '    $allowedInScope = [bool]($allowedCheck | Where-Object { $_.InScope -eq $true })',
    '    Write-Host "Allowed mailbox ($MailboxAddress) InScope: $allowedInScope"',
    '    if (-not $allowedInScope) {',
    '      Write-Warning "Allowed mailbox is not yet InScope. Exchange RBAC propagation can take up to 30-120 minutes; re-verify later in Pulse."',
    '    }',
    '',
    '    $deniedCheck = Test-ServicePrincipalAuthorization -Identity $ServicePrincipalObjectId -Resource $DeniedMailboxAddress',
    '    $deniedInScope = [bool]($deniedCheck | Where-Object { $_.InScope -eq $true })',
    '    Write-Host "Denied mailbox ($DeniedMailboxAddress) InScope: $deniedInScope"',
    '    if ($deniedInScope) {',
    '      throw "SECURITY FAILURE: Dedicated app has InScope=$true on denied mailbox $DeniedMailboxAddress. Inspect management scope and Entra app role assignments immediately."',
    '    }',
    '  }',
    '',
    '  Write-Host "[reminder] Confirm in Entra ID that NO org-wide Mail.Read, Mail.ReadWrite, Mail.Send, Mail.ReadBasic, or Mail.ReadBasic.All application roles are granted to $AppId."',
    '} finally {',
    '  Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null',
    '}',
    '',
  ];

  return lines.join('\n');
}

function buildPendingScriptNotice({
  slug,
  mode,
  mailboxAddress,
  tenantId,
  appId,
  servicePrincipalObjectId,
}) {
  const missing = [];
  if (!mailboxAddress) missing.push('mailboxAddress');
  if (!tenantId) missing.push('tenantId');
  if (!appId) missing.push('appId');
  if (!servicePrincipalObjectId) missing.push('servicePrincipalObjectId');
  return [
    '# Axle Outlook agent mailbox Exchange Online setup script',
    `# ScriptVersion: ${SCRIPT_VERSION}`,
    `# SpokeSlug: ${slug}`,
    `# Mode: ${mode || 'existing'}`,
    `# Status: awaiting required fields (${missing.join(', ')}) before generating executable commands.`,
    '# Save the complete mailbox and dedicated Entra app identity first.',
    '',
  ].join('\n');
}

/** Ordered manual instructions for Microsoft admins, spoke admins, and hub admins. */
export function buildManualInstructions(input = {}) {
  const slug = SLUG_RE.test(input.slug || '') ? input.slug : 'spoke';
  const mode = input.mode === 'new' ? 'new' : 'existing';
  const mailbox = isValidSmtpAddress(input.mailboxAddress)
    ? input.mailboxAddress
    : '<agent-mailbox@example.com>';
  const names = scopeNamesFor(slug);
  return [
    {
      step: 1,
      scope: 'tenant_prerequisite',
      title: 'Identify Microsoft Entra tenant',
      detail:
        'Confirm the target Microsoft 365 tenant GUID and ensure Exchange Online RBAC for Applications is available.',
      actor: 'microsoft_admin',
    },
    {
      step: 2,
      scope: 'per_spoke',
      title: 'Create dedicated Entra app registration for this spoke',
      detail: `Create a separate app named "${names.appDisplayName}" solely for spoke ${slug}. Do not reuse general Graph, calendar, or Outlook read apps. Do NOT grant org-wide Mail.* application roles.`,
      actor: 'microsoft_admin',
    },
    {
      step: 3,
      scope: 'per_spoke',
      title: mode === 'new' ? 'Prepare new shared mailbox' : 'Verify existing shared mailbox',
      detail:
        mode === 'new'
          ? `Create shared mailbox ${mailbox}, block interactive Entra sign-in, enable MessageCopyForSentAsEnabled, and record its Entra object ID in Pulse.`
          : `Confirm ${mailbox} exists as a SharedMailbox with interactive sign-in blocked, MessageCopyForSentAsEnabled enabled, and record its Entra object ID in Pulse.`,
      actor: 'microsoft_admin',
    },
    {
      step: 4,
      scope: 'per_spoke',
      title: 'Run the versioned Exchange Online PowerShell script',
      detail: `Review the generated v${SCRIPT_VERSION} script with -WhatIf first, then run it interactively as Exchange Administrator to create ${names.managementScopeName}, ${names.readWriteAssignmentName}, ${names.sendAssignmentName}, ${names.inboundRuleName}, and ${names.outboundRuleName}.`,
      actor: 'microsoft_admin',
    },
    {
      step: 5,
      scope: 'per_spoke',
      title: 'Verify access boundaries and no org-wide Mail.* grants',
      detail: `Confirm Test-ServicePrincipalAuthorization returns InScope = True for ${mailbox} and InScope = False for a different mailbox, and confirm zero org-wide Mail.* roles in Entra ID.`,
      actor: 'microsoft_admin',
    },
    {
      step: 6,
      scope: 'per_spoke',
      title: 'Bind email-turn consumer and inbound subscription',
      detail: `Configure EMAIL_TURN_BINDINGS and EMAIL_TURN_CONSUMER=sidecar for spoke ${slug} with the shared mailbox object ID, and verify the Graph change-notification subscription and delta sweep cursor.`,
      actor: 'hub_admin',
    },
    {
      step: 7,
      scope: 'per_spoke',
      title: 'Run verification, activate, and complete live synthetic round trip',
      detail:
        'Click Verify in Pulse until all 5 checks pass, activate the spoke binding, and execute a live synthetic round trip before the channel reports Ready.',
      actor: 'spoke_admin',
    },
  ];
}

function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((c) => isPlainObject(c) && CHECK_IDS.includes(c.id));
}

function hasAllPassedChecks(rawChecks) {
  const checks = normalizeChecks(rawChecks);
  const byId = new Map(checks.map((c) => [c.id, c]));
  return CHECK_IDS.every((id) => byId.get(id)?.status === 'passed');
}

function hasAllRoundTripEvidence(evidence) {
  return isPlainObject(evidence) && CORE_ROUND_TRIP_KEYS.every((k) => evidence[k] === true);
}

function normalizeEvidence(raw) {
  const out = defaultEvidence();
  if (!isPlainObject(raw)) return out;
  for (const key of ALL_ROUND_TRIP_KEYS) {
    out[key] = raw[key] === true;
  }
  return out;
}

/**
 * Compute overall status, ready boolean, nextAction, and nextActor from persisted state.
 * Guarantees overallStatus === 'ready' && ready === true ONLY when:
 * - activationState === 'enabled'
 * - collision.hasCollision === false
 * - all 5 checks are 'passed'
 * - liveRoundTrip.status === 'passed'
 */
export function computeOutlookAgentStatus({
  configured = false,
  activationState = 'inactive',
  identity = {},
  collision = { hasCollision: false, kind: 'none', detail: null },
  checks = [],
  liveRoundTrip = { status: 'not_run' },
} = {}) {
  const state =
    activationState === 'enabled' || activationState === 'disabled' ? activationState : 'inactive';
  if (state === 'disabled') {
    return {
      overallStatus: 'disabled',
      ready: false,
      summary: 'Outlook agent email channel is disabled for this spoke.',
      nextAction: 'Re-run verification and activate the mailbox binding when ready to resume.',
      nextActor: 'spoke_admin',
    };
  }
  if (!configured) {
    return {
      overallStatus: 'not_configured',
      ready: false,
      summary: 'Outlook agent email channel is not configured yet.',
      nextAction: 'Choose an existing or new shared mailbox and save the spoke configuration.',
      nextActor: 'spoke_admin',
    };
  }
  if (collision?.hasCollision) {
    return {
      overallStatus: 'action_required',
      ready: false,
      summary: 'Outlook agent email channel has a mailbox or identity collision.',
      nextAction:
        collision.detail || 'Choose a unique shared mailbox and dedicated per-spoke app identity.',
      nextActor: 'spoke_admin',
    };
  }
  const hasCompleteIdentity = Boolean(
    isValidGuid(identity?.tenantId) &&
      isValidGuid(identity?.appId) &&
      isValidGuid(identity?.servicePrincipalObjectId),
  );
  if (!hasCompleteIdentity) {
    return {
      overallStatus: 'draft',
      ready: false,
      summary: 'Draft saved. Dedicated Microsoft identity details are still incomplete.',
      nextAction:
        'Fill in tenantId, appId, and servicePrincipalObjectId to generate the Exchange handoff script.',
      nextActor: 'spoke_admin',
    };
  }

  const normalizedChecks = normalizeChecks(checks);
  const byId = new Map(normalizedChecks.map((c) => [c.id, c]));
  if (normalizedChecks.length === 0) {
    return {
      overallStatus: 'awaiting_admin_handoff',
      ready: false,
      summary: 'Handoff script ready. Waiting for Microsoft administrator setup and verification.',
      nextAction:
        'Hand off the generated PowerShell script to a Microsoft admin, then run Verify in Pulse.',
      nextActor: 'microsoft_admin',
    };
  }

  const ordered = CHECK_IDS.map((id) => byId.get(id)).filter(Boolean);
  const actionRequired = ordered.find((c) => c.status === 'action_required');
  if (actionRequired) {
    return {
      overallStatus: 'action_required',
      ready: false,
      summary: `Verification failed on ${actionRequired.label || actionRequired.id}.`,
      nextAction:
        actionRequired.nextAction ||
        actionRequired.summary ||
        'Fix the failing check and re-run Verify.',
      nextActor: actionRequired.actor || 'microsoft_admin',
    };
  }

  const pending = ordered.find((c) => c.status === 'pending_propagation');
  if (pending) {
    return {
      overallStatus: 'pending_propagation',
      ready: false,
      summary: `Waiting for Microsoft propagation on ${pending.label || pending.id}.`,
      nextAction: pending.nextAction || 'Wait for Exchange/Entra propagation and re-run Verify.',
      nextActor: pending.actor || 'microsoft_admin',
    };
  }

  const missingOrUnavailable = ordered.find(
    (c) => c.status === 'missing_privileges' || c.status === 'unavailable',
  );
  if (missingOrUnavailable || ordered.length < CHECK_IDS.length) {
    const first = missingOrUnavailable;
    return {
      overallStatus: 'awaiting_admin_handoff',
      ready: false,
      summary: first
        ? `Verification incomplete (${first.label || first.id}: ${first.status}).`
        : 'Verification incomplete across all 5 required domains.',
      nextAction:
        first?.nextAction || 'Complete the Microsoft admin handoff and re-run Verify in Pulse.',
      nextActor: first?.actor || 'microsoft_admin',
    };
  }

  const allPassed = ordered.every((c) => c.status === 'passed');
  if (!allPassed) {
    return {
      overallStatus: 'action_required',
      ready: false,
      summary: 'One or more verification checks did not pass.',
      nextAction: 'Resolve the failing checks and re-run Verify.',
      nextActor: 'microsoft_admin',
    };
  }

  if (state !== 'enabled') {
    return {
      overallStatus: 'verified_inactive',
      ready: false,
      summary: 'All 5 checks passed. Activation is still required.',
      nextAction: 'Activate this spoke binding, then run the live synthetic round trip.',
      nextActor: 'spoke_admin',
    };
  }

  if (liveRoundTrip?.status === 'passed') {
    if (!hasAllRoundTripEvidence(liveRoundTrip?.evidence)) {
      return {
        overallStatus: 'action_required',
        ready: false,
        summary:
          'Live synthetic round-trip evidence is incomplete; all 7 required checks must be verified.',
        nextAction:
          'Re-run the server-verified live synthetic round trip until all 7 evidence checks pass.',
        nextActor: 'spoke_admin',
      };
    }
    return {
      overallStatus: 'ready',
      ready: true,
      summary:
        'Outlook agent email channel is verified, activated, and passed its live synthetic round trip.',
      nextAction: 'No action required.',
      nextActor: 'none',
    };
  }

  if (liveRoundTrip?.status === 'failed') {
    return {
      overallStatus: 'action_required',
      ready: false,
      summary: 'The last live synthetic round trip failed.',
      nextAction:
        'Investigate the failed round trip, re-run verification if needed, and record a passing live synthetic round trip.',
      nextActor: 'spoke_admin',
    };
  }

  return {
    overallStatus: 'awaiting_round_trip',
    ready: false,
    summary: 'Verified and activated, awaiting a passing live synthetic round trip.',
    nextAction: 'Run a live synthetic round trip and record all 7 required evidence checks.',
    nextActor: 'spoke_admin',
  };
}

function isoOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function createOutlookMailboxProbes(
  env = process.env,
  { fetchImpl = fetch, readTokenFile = (p) => readFile(p, 'utf8') } = {},
) {
  const errors = [];
  const tokenFile =
    typeof env.OUTLOOK_PROBE_BEARER_FILE === 'string' ? env.OUTLOOK_PROBE_BEARER_FILE.trim() : '';

  function parseHttpsOrigin(envName) {
    const raw = typeof env[envName] === 'string' ? env[envName].trim() : '';
    if (!raw) return null;
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' || u.username || u.password) {
        errors.push(`${envName} must be an https:// URL without embedded credentials`);
        return null;
      }
      return u.toString().replace(/\/+$/, '');
    } catch {
      errors.push(`${envName} is not a valid URL`);
      return null;
    }
  }

  async function requestJson(method, url, body) {
    const headers = { accept: 'application/json' };
    if (tokenFile) {
      const token = String(await readTokenFile(tokenFile)).trim();
      if (!token) throw new Error('OUTLOOK_PROBE_BEARER_FILE is empty');
      headers.authorization = `Bearer ${token}`;
    }
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const err = new Error(`Probe returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  const exchangeUrl = parseHttpsOrigin('OUTLOOK_EXCHANGE_PROBE_URL');
  const subscriptionUrl = parseHttpsOrigin('OUTLOOK_SUBSCRIPTION_PROBE_URL');
  const mailServiceUrl = parseHttpsOrigin('OUTLOOK_MAIL_SERVICE_URL');
  const roundTripUrl = parseHttpsOrigin('OUTLOOK_ROUND_TRIP_VERIFIER_URL');

  const exchangeProbe = exchangeUrl
    ? async (params) => {
        const u = new URL(exchangeUrl);
        for (const [k, v] of Object.entries(params || {})) {
          if (v !== undefined && v !== null && String(v) !== '') u.searchParams.set(k, String(v));
        }
        return requestJson('GET', u.toString());
      }
    : null;

  const subscriptionProbe = subscriptionUrl
    ? async (params) => {
        const u = new URL(subscriptionUrl);
        for (const [k, v] of Object.entries(params || {})) {
          if (v !== undefined && v !== null && String(v) !== '') u.searchParams.set(k, String(v));
        }
        return requestJson('GET', u.toString());
      }
    : null;

  const replyPathProbe = mailServiceUrl
    ? async (params) => {
        const u = new URL(mailServiceUrl);
        for (const [k, v] of Object.entries(params || {})) {
          if (v !== undefined && v !== null && String(v) !== '') u.searchParams.set(k, String(v));
        }
        return requestJson('GET', u.toString());
      }
    : null;

  const roundTripVerifier = roundTripUrl
    ? async (params) => requestJson('POST', roundTripUrl, params)
    : null;

  return { exchangeProbe, subscriptionProbe, replyPathProbe, roundTripVerifier, errors };
}

export class OutlookAgentMailbox {
  constructor({
    pool,
    audit = null,
    github = null,
    graphClient = null,
    exchangeProbe = null,
    subscriptionProbe = null,
    replyPathProbe = null,
    roundTripVerifier = null,
    fleet = {},
    emailTurns = null,
    now = Date.now,
  } = {}) {
    this.pool = pool;
    this.audit = audit;
    this.github = github;
    this.graphClient = graphClient;
    this.exchangeProbe = exchangeProbe;
    this.subscriptionProbe = subscriptionProbe;
    this.replyPathProbe = replyPathProbe;
    this.roundTripVerifier = roundTripVerifier;
    this.fleet = { repo: fleet?.repo || '', base: fleet?.base || 'main' };
    this.emailTurns = emailTurns;
    this.now = now;
  }

  _nowIso() {
    return new Date(this.now()).toISOString();
  }

  _graphAvailable() {
    return Boolean(
      this.graphClient &&
        typeof this.graphClient.graph === 'function' &&
        this.graphClient.credentialPresent !== false,
    );
  }

  async _getRow(slug) {
    const { rows } = await this.pool.query(
      'SELECT * FROM outlook_agent_mailboxes WHERE slug = $1',
      [slug],
    );
    return rows[0] || null;
  }

  async _findActiveMailboxCollision(slug, mailboxAddress, mailboxObjectId = '') {
    if (!mailboxAddress && !mailboxObjectId) return null;
    // Include disabled rows: disabling in Control API does not revoke Exchange RBAC grants,
    // so reusing a disabled spoke's mailbox would leave the old spoke's app authorized for it.
    const { rows } = await this.pool.query(
      `SELECT slug, mailbox_address, mailbox_object_id, activation_state
         FROM outlook_agent_mailboxes
        WHERE slug <> $1
          AND (
            ($2 <> '' AND LOWER(mailbox_address) = LOWER($2))
            OR ($3 <> '' AND LOWER(mailbox_object_id) = LOWER($3))
          )
        LIMIT 1`,
      [slug, mailboxAddress || '', mailboxObjectId || ''],
    );
    return rows[0] || null;
  }

  async _findIdentityCollision(slug, appId, spId) {
    if (!appId && !spId) return null;
    // Include disabled rows: disabling in Control API does not revoke Exchange RBAC grants,
    // so reusing a disabled spoke's app/SP identity would combine mailbox access.
    const { rows } = await this.pool.query(
      `SELECT slug, app_id, service_principal_object_id, activation_state
         FROM outlook_agent_mailboxes
        WHERE slug <> $1
          AND (
            ($2 <> '' AND LOWER(app_id) = LOWER($2))
            OR ($3 <> '' AND LOWER(service_principal_object_id) = LOWER($3))
          )
        LIMIT 1`,
      [slug, appId || '', spId || ''],
    );
    return rows[0] || null;
  }

  async _checkFleetAppCollision(slug, appId, spId) {
    if (!appId && !spId) {
      return { collision: null, unavailable: false, reason: null, notice: null };
    }
    if (!this.github || !this.fleet.repo) {
      return {
        collision: null,
        unavailable: true,
        reason: 'unconfigured',
        notice:
          'Fleet repository GitHub client is not configured; cannot verify Entra identity uniqueness against fleet graph-permissions manifests.',
      };
    }
    try {
      const ref =
        typeof this.github.headSha === 'function'
          ? await this.github.headSha(this.fleet.repo, this.fleet.base)
          : this.fleet.base;
      const ownPath = spokeGraphPermissionsPath(slug);
      const manifestPaths = new Set([HUB_GRAPH_PERMISSIONS_PATH, ownPath]);
      const { rows } = await this.pool.query('SELECT slug FROM tenants WHERE slug <> $1', [slug]);
      for (const r of rows || []) {
        if (typeof r?.slug === 'string' && SLUG_RE.test(r.slug)) {
          manifestPaths.add(spokeGraphPermissionsPath(r.slug));
        }
      }
      const lowerApp = (appId || '').toLowerCase();
      const lowerSp = (spId || '').toLowerCase();
      const ownDedicatedKeys = new Set([
        `${slug}/outlook-agent-email`.toLowerCase(),
        'outlook-agent-email',
      ]);
      for (const path of manifestPaths) {
        let file = null;
        try {
          file = await this.github.getFile(this.fleet.repo, path, ref);
        } catch (err) {
          if (err?.status === 404 || err?.statusCode === 404) {
            file = null;
          } else {
            return {
              collision: null,
              unavailable: true,
              reason: 'error',
              notice: 'Could not inspect fleet graph-permissions manifests.',
            };
          }
        }
        if (!file?.text) continue;
        const parsed = parseYaml(file.text);
        const manifest = normalizeManifestDoc(parsed);
        if (!manifest?.apps?.length) continue;
        for (const app of manifest.apps) {
          const keyLower = String(app.key || '')
            .trim()
            .toLowerCase();
          if (path === ownPath && ownDedicatedKeys.has(keyLower)) continue;
          const appMatch = lowerApp && app.appId && app.appId.toLowerCase() === lowerApp;
          const spMatch =
            lowerSp &&
            app.servicePrincipalObjectId &&
            app.servicePrincipalObjectId.toLowerCase() === lowerSp;
          if (appMatch || spMatch) {
            return {
              collision: 'fleet_app_reused',
              unavailable: false,
              reason: null,
              notice:
                'Configured identity matches an existing Entra app in fleet graph-permissions manifests; a dedicated per-spoke app is required.',
            };
          }
        }
      }
      return { collision: null, unavailable: false, reason: null, notice: null };
    } catch {
      return {
        collision: null,
        unavailable: true,
        reason: 'error',
        notice: 'Could not inspect fleet graph-permissions manifests.',
      };
    }
  }

  async assertEmailTurnAllowed(slug, mailboxId, { allowUnmanaged = false } = {}) {
    assertValidSlug(slug);
    const row = await this._getRow(slug);
    if (!row) {
      if (allowUnmanaged === true) return true;
      throw new HttpError(403, 'Outlook agent mailbox is not activated for this spoke');
    }
    const gotId = String(mailboxId || '')
      .trim()
      .toLowerCase();
    const hasDistinctCanary = Boolean(
      isValidSmtpAddress(row.canary_denied_mailbox) &&
        row.canary_denied_mailbox.toLowerCase() !== String(row.mailbox_address || '').toLowerCase(),
    );
    if (
      row.activation_state !== 'enabled' ||
      !hasCompleteOutlookIdentity(row) ||
      !hasDistinctCanary ||
      String(row.mailbox_object_id).trim().toLowerCase() !== gotId ||
      !hasAllPassedChecks(row.verification_checks) ||
      !isoOrNull(row.last_verified_at)
    ) {
      throw new HttpError(403, 'Outlook agent mailbox is not activated for this spoke');
    }
    return true;
  }

  async _buildResponse(slug, row) {
    const configured = Boolean(row?.mailbox_address);
    const mode = row?.mode === 'new' ? 'new' : 'existing';
    const mailboxAddress = row?.mailbox_address || '';
    const mailboxDisplayName = row?.mailbox_display_name || '';
    const mailboxObjectId = row?.mailbox_object_id || '';
    const tenantId = row?.tenant_id || '';
    const appId = row?.app_id || '';
    const servicePrincipalObjectId = row?.service_principal_object_id || '';
    const canaryDeniedMailbox = row?.canary_denied_mailbox || '';
    const activationState =
      row?.activation_state === 'enabled' || row?.activation_state === 'disabled'
        ? row.activation_state
        : 'inactive';

    let collision = { hasCollision: false, kind: 'none', detail: null };
    if (mailboxAddress || mailboxObjectId) {
      const other = await this._findActiveMailboxCollision(slug, mailboxAddress, mailboxObjectId);
      if (other) {
        collision = {
          hasCollision: true,
          kind: 'bound_to_other_spoke',
          detail: `Mailbox ${mailboxAddress || mailboxObjectId} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
        };
      }
    }

    const checks = normalizeChecks(row?.verification_checks);
    const identityCheck = checks.find((c) => c.id === 'mailbox_identity');
    const mailboxVerified = identityCheck?.status === 'passed';
    if (!collision.hasCollision && identityCheck?.collision?.hasCollision) {
      collision = {
        hasCollision: true,
        kind: identityCheck.collision.kind || 'existing_directory_object',
        detail: identityCheck.collision.detail || 'Directory object collision detected.',
      };
    }

    const evidence = normalizeEvidence(row?.live_round_trip_evidence);
    const liveRoundTrip = {
      status:
        row?.live_round_trip_status === 'passed'
          ? hasAllRoundTripEvidence(evidence)
            ? 'passed'
            : 'failed'
          : row?.live_round_trip_status === 'failed'
            ? 'failed'
            : 'not_run',
      checkedAt: isoOrNull(row?.live_round_trip_checked_at),
      readyRequirementNotice: READY_REQUIREMENT_NOTICE,
      evidence,
    };

    const accessCheck = checks.find((c) => c.id === 'access_boundaries');
    const dedicatedAppPerSpoke = Boolean(
      isValidGuid(appId) &&
        isValidGuid(servicePrincipalObjectId) &&
        accessCheck?.status === 'passed',
    );
    const identity = {
      tenantId,
      appId,
      servicePrincipalObjectId,
      appDisplayName: `Axle Outlook agent email (${slug})`,
      dedicatedAppPerSpoke,
      canaryDeniedMailbox,
    };

    const computed = computeOutlookAgentStatus({
      configured,
      activationState,
      identity,
      collision,
      checks,
      liveRoundTrip,
    });

    const scopeNames = scopeNamesFor(slug);
    const hasScriptInputs = Boolean(
      isValidSmtpAddress(mailboxAddress) &&
        isValidGuid(tenantId) &&
        isValidGuid(appId) &&
        isValidGuid(servicePrincipalObjectId),
    );
    const powerShellScript = hasScriptInputs
      ? buildExchangeSetupScript({
          slug,
          mode,
          mailboxAddress,
          mailboxDisplayName: mailboxDisplayName || undefined,
          tenantId,
          appId,
          servicePrincipalObjectId,
          canaryDeniedMailbox: canaryDeniedMailbox || undefined,
        })
      : buildPendingScriptNotice({
          slug,
          mode,
          mailboxAddress,
          tenantId,
          appId,
          servicePrincipalObjectId,
        });

    const tenantPrerequisites = [
      {
        id: 'entra_tenant',
        label: 'Microsoft Entra tenant identified',
        status: isValidGuid(tenantId) ? 'passed' : 'action_required',
        detail: isValidGuid(tenantId)
          ? `Target Microsoft Entra tenant ID ${tenantId} is configured.`
          : 'Provide the Microsoft Entra tenant GUID before generating the handoff script.',
        actor: isValidGuid(tenantId) ? 'none' : 'microsoft_admin',
      },
    ];

    return {
      slug,
      configured,
      overallStatus: computed.overallStatus,
      ready: computed.ready,
      activationState,
      mode,
      mailbox: {
        address: mailboxAddress,
        displayName: mailboxDisplayName,
        objectId: mailboxObjectId,
        verified: mailboxVerified,
      },
      identity,
      collision,
      channelAvailability: {
        status: computed.overallStatus,
        ready: computed.ready,
        activationState,
        summary: computed.summary,
        separateFromMailboxAccess: true,
      },
      mailboxCapabilities: {
        calendarAccess: 'separate',
        inboxReadAccess: 'separate',
        draftAccess: 'separate',
        note: 'Outlook agent email channel uses its own dedicated per-spoke app identity and shared mailbox, separate from calendar, Inbox read, and draft access.',
      },
      nextAction: computed.nextAction,
      nextActor: computed.nextActor,
      lastVerifiedAt: isoOrNull(row?.last_verified_at),
      tenantPrerequisites,
      spokeScope: {
        managementScopeName: scopeNames.managementScopeName,
        readWriteAssignmentName: scopeNames.readWriteAssignmentName,
        sendAssignmentName: scopeNames.sendAssignmentName,
        inboundRuleName: scopeNames.inboundRuleName,
        outboundRuleName: scopeNames.outboundRuleName,
        multiSpokeNote: scopeNames.multiSpokeNote,
      },
      handoff: {
        scriptVersion: SCRIPT_VERSION,
        requiredRole: REQUIRED_ROLE,
        credentialsPolicy: CREDENTIALS_POLICY,
        powerShellScript,
        manualSteps: buildManualInstructions({
          slug,
          mode,
          mailboxAddress,
          tenantId,
          appId,
          servicePrincipalObjectId,
          canaryDeniedMailbox,
        }),
      },
      checks,
      liveRoundTrip,
      updatedAt: isoOrNull(row?.updated_at),
      activatedAt: isoOrNull(row?.activated_at),
      disabledAt: isoOrNull(row?.disabled_at),
    };
  }

  async _appendAudit(slug, event, actor, data = {}) {
    if (!this.audit || typeof this.audit.append !== 'function') return;
    await this.audit.append({
      slug,
      event,
      actor,
      subject: slug,
      data,
    });
  }

  async get(slug) {
    assertValidSlug(slug);
    const row = await this._getRow(slug);
    return this._buildResponse(slug, row);
  }

  async update(slug, body, actor) {
    assertValidSlug(slug);
    const input = validatePutPayload(body);

    const activeCollision = await this._findActiveMailboxCollision(
      slug,
      input.mailboxAddress,
      input.mailboxObjectId,
    );
    if (activeCollision) {
      throw new HttpError(
        409,
        `Mailbox ${input.mailboxAddress} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
        {
          error: 'mailbox_collision',
          kind: 'bound_to_other_spoke',
          message: `Mailbox ${input.mailboxAddress} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
        },
      );
    }

    const identityCollision = await this._findIdentityCollision(
      slug,
      input.appId,
      input.servicePrincipalObjectId,
    );
    if (identityCollision) {
      throw new HttpError(
        409,
        'Configured Entra app or service principal identity is already assigned to another spoke (including disabled spokes until its Exchange grants are revoked).',
        {
          error: 'identity_collision',
          kind: 'bound_to_other_spoke',
          message:
            'Configured Entra app or service principal identity is already assigned to another spoke (including disabled spokes until its Exchange grants are revoked).',
        },
      );
    }

    const fleetIdentityCollision = await this._checkFleetAppCollision(
      slug,
      input.appId,
      input.servicePrincipalObjectId,
    );
    if (fleetIdentityCollision.unavailable && fleetIdentityCollision.reason !== 'unconfigured') {
      throw new HttpError(
        503,
        'Could not verify Entra identity uniqueness against fleet graph-permissions manifests; try again once GitHub is reachable.',
        {
          error: 'fleet_collision_unavailable',
          message:
            'Could not verify Entra identity uniqueness against fleet graph-permissions manifests; try again once GitHub is reachable.',
        },
      );
    }
    if (fleetIdentityCollision.collision) {
      throw new HttpError(
        409,
        'Configured Entra app or service principal identity is already declared in fleet graph-permissions manifests; a dedicated per-spoke app is required.',
        {
          error: 'identity_collision',
          kind: 'bound_to_other_spoke',
          message:
            'Configured Entra app or service principal identity is already declared in fleet graph-permissions manifests; a dedicated per-spoke app is required.',
        },
      );
    }

    const existing = await this._getRow(slug);
    const identityChanged = Boolean(
      existing &&
        ((existing.mailbox_address || '').toLowerCase() !== input.mailboxAddress ||
          (existing.mailbox_object_id || '').toLowerCase() !== input.mailboxObjectId ||
          (existing.tenant_id || '').toLowerCase() !== input.tenantId ||
          (existing.app_id || '').toLowerCase() !== input.appId ||
          (existing.service_principal_object_id || '').toLowerCase() !==
            input.servicePrincipalObjectId ||
          (existing.canary_denied_mailbox || '').toLowerCase() !== input.canaryDeniedMailbox),
    );

    const nowIso = this._nowIso();
    let row;
    try {
      if (!existing) {
        const { rows } = await this.pool.query(
          `INSERT INTO outlook_agent_mailboxes (
             slug, mode, mailbox_address, mailbox_display_name, mailbox_object_id,
             tenant_id, app_id, service_principal_object_id, canary_denied_mailbox,
             verification_checks, last_verified_at,
             live_round_trip_status, live_round_trip_evidence, live_round_trip_checked_at,
             activation_state, updated_at, updated_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'[]'::jsonb,NULL,'not_run','{}'::jsonb,NULL,'inactive',$10,$11)
           RETURNING *`,
          [
            slug,
            input.mode,
            input.mailboxAddress,
            input.mailboxDisplayName,
            input.mailboxObjectId,
            input.tenantId,
            input.appId,
            input.servicePrincipalObjectId,
            input.canaryDeniedMailbox,
            nowIso,
            actor,
          ],
        );
        row = rows[0];
      } else {
        const nextActivationState =
          identityChanged && existing.activation_state === 'enabled'
            ? 'inactive'
            : existing.activation_state === 'disabled'
              ? 'inactive'
              : existing.activation_state;
        const query = identityChanged
          ? `UPDATE outlook_agent_mailboxes
                SET mode = $2,
                    mailbox_address = $3,
                    mailbox_display_name = $4,
                    mailbox_object_id = $5,
                    tenant_id = $6,
                    app_id = $7,
                    service_principal_object_id = $8,
                    canary_denied_mailbox = $9,
                    verification_checks = '[]'::jsonb,
                    last_verified_at = NULL,
                    live_round_trip_status = 'not_run',
                    live_round_trip_evidence = '{}'::jsonb,
                    live_round_trip_checked_at = NULL,
                    activation_state = $10,
                    activated_at = CASE WHEN $10 <> 'enabled' THEN NULL ELSE activated_at END,
                    activated_by = CASE WHEN $10 <> 'enabled' THEN NULL ELSE activated_by END,
                    updated_at = $11,
                    updated_by = $12
              WHERE slug = $1
              RETURNING *`
          : `UPDATE outlook_agent_mailboxes
                SET mode = $2,
                    mailbox_address = $3,
                    mailbox_display_name = $4,
                    mailbox_object_id = $5,
                    tenant_id = $6,
                    app_id = $7,
                    service_principal_object_id = $8,
                    canary_denied_mailbox = $9,
                    activation_state = $10,
                    updated_at = $11,
                    updated_by = $12
              WHERE slug = $1
              RETURNING *`;
        const { rows } = await this.pool.query(query, [
          slug,
          input.mode,
          input.mailboxAddress,
          input.mailboxDisplayName,
          input.mailboxObjectId,
          input.tenantId,
          input.appId,
          input.servicePrincipalObjectId,
          input.canaryDeniedMailbox,
          nextActivationState,
          nowIso,
          actor,
        ]);
        row = rows[0];
      }
    } catch (err) {
      if (err?.code === '23505') {
        const constraint = String(err?.constraint || '').toLowerCase();
        if (constraint.includes('app_id') || constraint.includes('sp_id')) {
          throw new HttpError(
            409,
            'Configured Entra app or service principal identity is already assigned to another spoke.',
            {
              error: 'identity_collision',
              kind: 'bound_to_other_spoke',
              message:
                'Configured Entra app or service principal identity is already assigned to another spoke.',
            },
          );
        }
        throw new HttpError(
          409,
          `Mailbox ${input.mailboxAddress} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
          {
            error: 'mailbox_collision',
            kind: 'bound_to_other_spoke',
            message: `Mailbox ${input.mailboxAddress} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
          },
        );
      }
      throw err;
    }

    await this._appendAudit(slug, 'outlook.agent_mailbox.updated', actor, {
      mode: input.mode,
      mailboxAddress: input.mailboxAddress,
      identityChanged,
    });

    return this._buildResponse(slug, row);
  }

  async _checkMailboxIdentity(slug, row, checkedAt) {
    const label = 'Shared mailbox identity';
    const address = row.mailbox_address || '';
    if (!isValidSmtpAddress(address)) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Configured mailbox address is missing or invalid.',
        detail: null,
        nextAction: 'Save a valid shared mailbox SMTP address.',
        actor: 'spoke_admin',
        checkedAt,
        subchecks: [],
      };
    }

    const activeCollision = await this._findActiveMailboxCollision(
      slug,
      address,
      row.mailbox_object_id || '',
    );
    if (activeCollision) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Mailbox address or object ID collides with another spoke binding.',
        detail: `Mailbox ${address} is already assigned to another spoke (including disabled spokes until Exchange grants are revoked).`,
        nextAction: 'Assign a unique shared mailbox address for this spoke.',
        actor: 'spoke_admin',
        checkedAt,
        collision: {
          hasCollision: true,
          kind: 'bound_to_other_spoke',
          detail: `Mailbox ${address} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
        },
        subchecks: [],
      };
    }

    if (!this._graphAvailable()) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'unavailable',
        summary: 'Live Microsoft Graph lookup is not configured on this hub.',
        detail:
          'Verify the shared mailbox manually in Exchange Online and confirm sign-in is blocked.',
        nextAction:
          'Run Get-EXOMailbox and confirm RecipientTypeDetails is SharedMailbox with sign-in blocked.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    let res;
    try {
      res = await this.graphClient.graph(
        `/users/${encodeURIComponent(address)}?$select=id,mail,accountEnabled,userType,onPremisesExtensionAttributes`,
      );
    } catch {
      return {
        id: 'mailbox_identity',
        label,
        status: 'unavailable',
        summary: 'Microsoft Graph lookup failed.',
        detail: 'Graph request failed before a response was received.',
        nextAction: 'Retry verification once Microsoft Graph is reachable.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }

    if (!res?.ok) {
      const httpCode = Number.isInteger(res?.status) ? res.status : 502;
      if (httpCode === 401 || httpCode === 403) {
        return {
          id: 'mailbox_identity',
          label,
          status: 'missing_privileges',
          summary:
            'Hub identity lacks permission to inspect the shared mailbox in Microsoft Graph.',
          detail: `Microsoft Graph returned HTTP ${httpCode}.`,
          nextAction:
            'Grant User.Read.All (or verify manually in Microsoft 365 Admin Center) and re-run Verify.',
          actor: 'microsoft_admin',
          checkedAt,
          subchecks: [],
        };
      }
      if (httpCode === 404) {
        return {
          id: 'mailbox_identity',
          label,
          status: 'action_required',
          summary: `Shared mailbox ${address} was not found in Microsoft Graph.`,
          detail: 'Microsoft Graph returned HTTP 404.',
          nextAction:
            row.mode === 'new'
              ? 'Run the generated PowerShell script with mode=new to create the shared mailbox, then re-run Verify.'
              : 'Confirm the shared mailbox SMTP address exists in Exchange Online, then re-run Verify.',
          actor: 'microsoft_admin',
          checkedAt,
          subchecks: [],
        };
      }
      return {
        id: 'mailbox_identity',
        label,
        status: 'unavailable',
        summary: 'Microsoft Graph could not verify the shared mailbox.',
        detail: `Microsoft Graph returned HTTP ${httpCode}.`,
        nextAction: 'Retry verification in a few minutes.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }

    const user = res.body || {};
    const remoteId = typeof user.id === 'string' ? user.id.trim().toLowerCase() : '';
    const remoteMail = typeof user.mail === 'string' ? user.mail.trim().toLowerCase() : '';
    const remoteUserType = typeof user.userType === 'string' ? user.userType.trim() : '';
    const configuredId = (row.mailbox_object_id || '').trim().toLowerCase();

    if (
      !isValidGuid(remoteId) ||
      !remoteMail ||
      typeof user.accountEnabled !== 'boolean' ||
      !remoteUserType
    ) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Microsoft Graph returned incomplete mailbox identity fields.',
        detail:
          'Expected non-empty id, mail, userType, and boolean accountEnabled from Microsoft Graph.',
        nextAction:
          'Confirm the hub identity can read id, mail, accountEnabled, and userType on the mailbox object, then re-run Verify.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    if (remoteMail !== address.toLowerCase()) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Directory mail attribute does not match the configured mailbox address.',
        detail: 'Directory mail attribute does not match the configured primary SMTP address.',
        nextAction:
          'Confirm the primary SMTP address matches this spoke mailbox before activating.',
        actor: 'spoke_admin',
        checkedAt,
        subchecks: [],
      };
    }

    if (remoteUserType !== 'Member') {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Directory object is not an internal Member mailbox.',
        detail: 'Directory object userType must be Member.',
        nextAction:
          'Select an internal dedicated shared mailbox instead of a guest or external object.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    if (configuredId && configuredId !== remoteId) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Directory object ID does not match the configured mailboxObjectId.',
        detail: `Graph returned object ID ${remoteId}, expected ${configuredId}.`,
        nextAction:
          'Update mailboxObjectId to match the shared mailbox or confirm you targeted the right mailbox.',
        actor: 'spoke_admin',
        checkedAt,
        collision: {
          hasCollision: true,
          kind: 'existing_directory_object',
          detail: `Address ${address} resolves to a different Entra directory object (${remoteId}).`,
        },
        subchecks: [],
      };
    }

    if (user.accountEnabled !== false) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Shared mailbox sign-in is still enabled.',
        detail: 'Interactive sign-in must be blocked on an agent shared mailbox.',
        nextAction:
          'Block sign-in (accountEnabled = false) for the shared mailbox in Microsoft 365 Admin Center, then re-run Verify.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    const expectedAttr = scopeNamesFor(slug).customAttributeValue;
    const rawExtAttr1 = user?.onPremisesExtensionAttributes?.extensionAttribute1;
    const extAttr1 = typeof rawExtAttr1 === 'string' ? rawExtAttr1.trim() : '';
    if (extAttr1 && extAttr1 !== expectedAttr) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Shared mailbox is already marked for another spoke or directory binding.',
        detail: `Mailbox CustomAttribute1 does not match expected spoke marker ${expectedAttr}.`,
        nextAction:
          'Choose a dedicated shared mailbox for this spoke or inspect its existing Exchange CustomAttribute1 binding before continuing.',
        actor: 'microsoft_admin',
        checkedAt,
        collision: {
          hasCollision: true,
          kind: 'existing_directory_object',
          detail: `Mailbox ${address} already carries a different Exchange CustomAttribute1 binding.`,
        },
        subchecks: [],
      };
    }
    if (!extAttr1) {
      return {
        id: 'mailbox_identity',
        label,
        status: 'action_required',
        summary: 'Shared mailbox is missing its per-spoke Exchange ownership marker.',
        detail: `Expected Exchange CustomAttribute1 (${expectedAttr}) was not found on the mailbox object.`,
        nextAction: `Run the generated PowerShell script to set CustomAttribute1=${expectedAttr} on ${address}, then re-run Verify.`,
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    return {
      id: 'mailbox_identity',
      label,
      status: 'passed',
      summary: `Shared mailbox ${address} verified with interactive sign-in blocked.`,
      detail: `objectId=${remoteId}`,
      nextAction: null,
      actor: 'none',
      checkedAt,
      subchecks: [],
    };
  }

  async _checkAccessBoundaries(slug, row, checkedAt) {
    const label = 'Scoped app & access boundaries';
    const tenantId = (row.tenant_id || '').trim().toLowerCase();
    const appId = (row.app_id || '').trim().toLowerCase();
    const spId = (row.service_principal_object_id || '').trim().toLowerCase();
    const address = row.mailbox_address || '';
    const canary = row.canary_denied_mailbox || '';

    if (!isValidGuid(tenantId) || !isValidGuid(appId) || !isValidGuid(spId)) {
      return {
        id: 'access_boundaries',
        label,
        status: 'action_required',
        summary: 'Complete tenantId, appId, and servicePrincipalObjectId are required.',
        detail: null,
        nextAction:
          'Save a valid Entra tenantId, dedicated appId, and servicePrincipalObjectId for this spoke.',
        actor: 'spoke_admin',
        checkedAt,
        subchecks: [
          {
            name: 'sp_app_tenant_binding',
            status: 'unavailable',
            detail: 'Complete Entra identity not configured.',
          },
          {
            name: 'org_wide_mail_grants_absent',
            status: 'unavailable',
            detail: 'Complete Entra identity not configured.',
          },
          {
            name: 'allowed_mailbox_probe',
            status: 'unavailable',
            detail: 'Complete Entra identity not configured.',
          },
          {
            name: 'denied_mailbox_probe',
            status: 'unavailable',
            detail: 'Complete Entra identity not configured.',
          },
        ],
      };
    }

    const dbIdentityCollision = await this._findIdentityCollision(slug, appId, spId);
    if (dbIdentityCollision) {
      return {
        id: 'access_boundaries',
        label,
        status: 'action_required',
        summary: 'App identity is already used by another active spoke.',
        detail:
          'Each spoke must use its own dedicated Entra app registration and service principal.',
        nextAction:
          'Create a dedicated Entra app for this spoke and update appId and servicePrincipalObjectId.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [
          {
            name: 'org_wide_mail_grants_absent',
            status: 'unavailable',
            detail: 'Blocked by app identity collision.',
          },
          {
            name: 'allowed_mailbox_probe',
            status: 'unavailable',
            detail: 'Blocked by app identity collision.',
          },
          {
            name: 'denied_mailbox_probe',
            status: 'unavailable',
            detail: 'Blocked by app identity collision.',
          },
        ],
      };
    }

    const fleetCheck = await this._checkFleetAppCollision(slug, appId, spId);
    if (fleetCheck.unavailable) {
      return {
        id: 'access_boundaries',
        label,
        status: 'unavailable',
        summary: 'Could not verify Entra identity uniqueness against fleet manifests.',
        detail: fleetCheck.notice,
        nextAction:
          'Retry verification once fleet graph-permissions manifests are readable from GitHub.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [
          { name: 'sp_app_tenant_binding', status: 'unavailable', detail: fleetCheck.notice },
          { name: 'org_wide_mail_grants_absent', status: 'unavailable', detail: fleetCheck.notice },
          { name: 'allowed_mailbox_probe', status: 'unavailable', detail: fleetCheck.notice },
          { name: 'denied_mailbox_probe', status: 'unavailable', detail: fleetCheck.notice },
        ],
      };
    }
    if (fleetCheck.collision) {
      return {
        id: 'access_boundaries',
        label,
        status: 'action_required',
        summary: 'Dedicated app collides with an existing fleet Entra app.',
        detail: fleetCheck.notice,
        nextAction:
          'Provision a dedicated per-spoke Entra app separate from existing hub or spoke apps.',
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [
          {
            name: 'sp_app_tenant_binding',
            status: 'unavailable',
            detail: 'Blocked by fleet app collision.',
          },
          { name: 'org_wide_mail_grants_absent', status: 'unavailable', detail: fleetCheck.notice },
          {
            name: 'allowed_mailbox_probe',
            status: 'unavailable',
            detail: 'Blocked by non-dedicated app identity.',
          },
          {
            name: 'denied_mailbox_probe',
            status: 'unavailable',
            detail: 'Blocked by non-dedicated app identity.',
          },
        ],
      };
    }

    // Subcheck 0: Service principal belongs to configured appId and tenantId.
    let bindingSubcheck;
    if (!this._graphAvailable()) {
      bindingSubcheck = {
        name: 'sp_app_tenant_binding',
        status: 'unavailable',
        detail: 'Microsoft Graph client is not configured to verify service principal binding.',
      };
    } else {
      try {
        const spRes = await this.graphClient.graph(
          `/servicePrincipals/${encodeURIComponent(spId)}?$select=id,appId,appOwnerOrganizationId`,
        );
        if (!spRes?.ok) {
          const httpCode = Number.isInteger(spRes?.status) ? spRes.status : 502;
          if (httpCode === 401 || httpCode === 403) {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'missing_privileges',
              detail: `Microsoft Graph returned HTTP ${httpCode} while reading the service principal.`,
            };
          } else if (httpCode === 404) {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'action_required',
              detail: 'Configured service principal was not found in Microsoft Graph (HTTP 404).',
            };
          } else {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'unavailable',
              detail: `Microsoft Graph returned HTTP ${httpCode} while reading the service principal.`,
            };
          }
        } else {
          const sp = spRes.body || {};
          const remoteSpId = typeof sp.id === 'string' ? sp.id.trim().toLowerCase() : '';
          const remoteAppId = typeof sp.appId === 'string' ? sp.appId.trim().toLowerCase() : '';
          const remoteOrgId =
            typeof sp.appOwnerOrganizationId === 'string'
              ? sp.appOwnerOrganizationId.trim().toLowerCase()
              : '';
          const expectedTenantId = (row.tenant_id || '').trim().toLowerCase();
          if (remoteSpId !== spId || remoteAppId !== appId) {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'action_required',
              detail:
                'Service principal object ID does not belong to the configured application ID.',
            };
          } else if (
            expectedTenantId &&
            (!isValidGuid(remoteOrgId) || remoteOrgId !== expectedTenantId)
          ) {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'action_required',
              detail:
                'Service principal appOwnerOrganizationId does not match the configured tenantId.',
            };
          } else {
            bindingSubcheck = {
              name: 'sp_app_tenant_binding',
              status: 'passed',
              detail: 'Service principal matches configured appId and tenantId.',
            };
          }
        }
      } catch {
        bindingSubcheck = {
          name: 'sp_app_tenant_binding',
          status: 'unavailable',
          detail: 'Microsoft Graph service principal lookup failed.',
        };
      }
    }

    // Subcheck 1: No additive org-wide Mail.* Graph appRoleAssignments.
    let orgWideSubcheck;
    if (!this._graphAvailable()) {
      orgWideSubcheck = {
        name: 'org_wide_mail_grants_absent',
        status: 'unavailable',
        detail: 'Microsoft Graph client is not configured to inspect appRoleAssignments.',
      };
    } else {
      try {
        const basePath = `/servicePrincipals/${encodeURIComponent(spId)}/appRoleAssignments`;
        const firstPath = `${basePath}?$select=appRoleId,resourceId`;
        let nextPath = firstPath;
        const seenPages = new Set();
        const assignments = [];
        let pageError = null;
        while (nextPath && seenPages.size < 20) {
          if (seenPages.has(nextPath)) {
            pageError = {
              status: 502,
              detail: 'Microsoft Graph appRoleAssignments pagination looped.',
            };
            break;
          }
          seenPages.add(nextPath);
          const res = await this.graphClient.graph(nextPath);
          if (!res?.ok) {
            const httpCode = Number.isInteger(res?.status) ? res.status : 502;
            pageError = {
              status: httpCode,
              detail: `Microsoft Graph returned HTTP ${httpCode} while reading appRoleAssignments.`,
            };
            break;
          }
          if (Array.isArray(res.body?.value)) assignments.push(...res.body.value);
          const nextLink = res.body?.['@odata.nextLink'];
          if (!nextLink) {
            nextPath = '';
          } else {
            try {
              const nextUrl = new URL(nextLink);
              const baseUrl = new URL(
                `${this.graphClient.graphUrl || 'https://graph.microsoft.com/v1.0'}${basePath}`,
              );
              if (nextUrl.origin !== baseUrl.origin || nextUrl.pathname !== baseUrl.pathname) {
                pageError = {
                  status: 502,
                  detail: 'Unexpected Microsoft Graph pagination target.',
                };
                break;
              }
              nextPath = `${basePath}${nextUrl.search}`;
            } catch {
              pageError = { status: 502, detail: 'Invalid Microsoft Graph pagination link.' };
              break;
            }
          }
        }
        if (!pageError && nextPath) {
          pageError = {
            status: 502,
            detail: 'Microsoft Graph appRoleAssignments pagination exceeded 20 pages.',
          };
        }
        if (pageError) {
          orgWideSubcheck = {
            name: 'org_wide_mail_grants_absent',
            status:
              pageError.status === 401 || pageError.status === 403
                ? 'missing_privileges'
                : 'unavailable',
            detail: pageError.detail,
          };
        } else {
          const badRoles = [];
          for (const a of assignments) {
            const rid = String(a?.appRoleId || '')
              .trim()
              .toLowerCase();
            if (Object.hasOwn(ORG_WIDE_MAIL_ROLE_IDS, rid)) {
              badRoles.push(ORG_WIDE_MAIL_ROLE_IDS[rid]);
            }
          }
          if (badRoles.length > 0) {
            const unique = [...new Set(badRoles)];
            orgWideSubcheck = {
              name: 'org_wide_mail_grants_absent',
              status: 'action_required',
              detail: `Org-wide Microsoft Graph Mail roles detected: ${unique.join(', ')}. Remove them immediately; use Exchange RBAC for Applications only.`,
            };
          } else {
            orgWideSubcheck = {
              name: 'org_wide_mail_grants_absent',
              status: 'passed',
              detail: 'Zero org-wide Mail.* application roles assigned in Microsoft Graph.',
            };
          }
        }
      } catch {
        orgWideSubcheck = {
          name: 'org_wide_mail_grants_absent',
          status: 'unavailable',
          detail: 'Graph appRoleAssignments lookup failed.',
        };
      }
    }

    // Subchecks 2 & 3: Positive (allowed mailbox) and negative (denied mailbox) probes.
    const hasValidCanary =
      isValidSmtpAddress(canary) && canary.toLowerCase() !== address.toLowerCase();
    let allowedSubcheck;
    let deniedSubcheck;
    if (typeof this.exchangeProbe !== 'function') {
      allowedSubcheck = {
        name: 'allowed_mailbox_probe',
        status: 'unavailable',
        detail: `No live Exchange RBAC probe wired. Run: Test-ServicePrincipalAuthorization -Identity ${spId} -Resource ${address}`,
      };
      deniedSubcheck = !hasValidCanary
        ? {
            name: 'denied_mailbox_probe',
            status: 'action_required',
            detail:
              'Configure a distinct canaryDeniedMailbox address before verifying negative mailbox access boundaries.',
          }
        : {
            name: 'denied_mailbox_probe',
            status: 'unavailable',
            detail: `No live Exchange RBAC probe wired. Run: Test-ServicePrincipalAuthorization -Identity ${spId} -Resource ${canary}`,
          };
    } else {
      try {
        const probe = await this.exchangeProbe({
          kind: 'access_boundaries',
          slug,
          tenantId: row.tenant_id || '',
          appId,
          servicePrincipalObjectId: spId,
          mailboxAddress: address,
          canaryDeniedMailbox: hasValidCanary ? canary : '',
        });
        const expectedIdentity = {
          slug,
          tenantId: row.tenant_id || '',
          appId,
          servicePrincipalObjectId: spId,
        };
        allowedSubcheck = this._normalizeProbeSubcheck(
          'allowed_mailbox_probe',
          probe?.allowedMailbox,
          { expectedInScope: true, target: address, expectedIdentity, envelope: probe },
        );
        deniedSubcheck = !hasValidCanary
          ? {
              name: 'denied_mailbox_probe',
              status: 'action_required',
              detail:
                'Configure a distinct canaryDeniedMailbox address before verifying negative mailbox access boundaries.',
            }
          : this._normalizeProbeSubcheck('denied_mailbox_probe', probe?.deniedMailbox, {
              expectedInScope: false,
              target: canary,
              expectedIdentity,
              envelope: probe,
            });
      } catch (err) {
        const status =
          err?.status === 401 || err?.status === 403 ? 'missing_privileges' : 'unavailable';
        const msg =
          status === 'missing_privileges'
            ? 'Insufficient privileges to run the Exchange RBAC probe.'
            : 'Exchange RBAC probe failed.';
        allowedSubcheck = { name: 'allowed_mailbox_probe', status, detail: msg };
        deniedSubcheck = !hasValidCanary
          ? {
              name: 'denied_mailbox_probe',
              status: 'action_required',
              detail:
                'Configure a distinct canaryDeniedMailbox address before verifying negative mailbox access boundaries.',
            }
          : { name: 'denied_mailbox_probe', status, detail: msg };
      }
    }

    const subchecks = [bindingSubcheck, orgWideSubcheck, allowedSubcheck, deniedSubcheck];
    const overall = this._rollupSubchecks(subchecks);

    let summary =
      'Dedicated app identity verified with strict mailbox boundaries and zero org-wide Mail.* grants.';
    let nextAction = null;
    let actor = 'none';
    if (bindingSubcheck.status === 'action_required') {
      summary = 'Service principal does not match configured appId or tenantId.';
      nextAction = bindingSubcheck.detail;
      actor = 'microsoft_admin';
    } else if (orgWideSubcheck.status === 'action_required') {
      summary = 'Org-wide Microsoft Graph Mail.* roles are assigned to this app.';
      nextAction = orgWideSubcheck.detail;
      actor = 'microsoft_admin';
    } else if (allowedSubcheck.status === 'action_required') {
      summary = 'Allowed mailbox positive probe failed.';
      nextAction =
        allowedSubcheck.detail ||
        'Run the generated Exchange RBAC script and verify the management scope.';
      actor = 'microsoft_admin';
    } else if (deniedSubcheck.status === 'action_required' && !hasValidCanary) {
      summary =
        'A distinct canaryDeniedMailbox address is required to verify negative mailbox boundaries.';
      nextAction =
        'Save a different mailbox email address in canaryDeniedMailbox, then re-run Verify.';
      actor = 'spoke_admin';
    } else if (deniedSubcheck.status === 'action_required') {
      summary = 'Denied mailbox negative probe failed (app can reach outside its scope).';
      nextAction =
        deniedSubcheck.detail ||
        'Restrict the management scope and remove any broader Mail.* grants immediately.';
      actor = 'microsoft_admin';
    } else if (overall === 'pending_propagation') {
      summary = 'Exchange RBAC scope changes are still propagating.';
      nextAction = 'Wait for Exchange Online RBAC propagation (30-120 minutes) and re-run Verify.';
      actor = 'microsoft_admin';
    } else if (overall === 'missing_privileges') {
      summary = 'Missing privileges to verify app role assignments or Exchange RBAC probes.';
      nextAction =
        'Grant Application.Read.All for Graph checks or run Test-ServicePrincipalAuthorization as Exchange Administrator.';
      actor = 'microsoft_admin';
    } else if (overall === 'unavailable') {
      summary = 'Live access boundary checks are not fully available from this hub.';
      nextAction = `Run Test-ServicePrincipalAuthorization in Exchange Online for ${address} (expect True) and ${canary || '<denied-mailbox>'} (expect False).`;
      actor = 'microsoft_admin';
    }

    return {
      id: 'access_boundaries',
      label,
      status: overall,
      summary,
      detail: fleetCheck.notice || null,
      nextAction,
      actor,
      checkedAt,
      subchecks,
    };
  }

  _normalizeProbeSubcheck(
    name,
    result,
    { expectedInScope, target, expectedIdentity = null, envelope = null },
  ) {
    if (!result || typeof result !== 'object') {
      return {
        name,
        status: 'unavailable',
        detail: `Probe result unavailable for ${target}.`,
      };
    }
    const rawTarget = result.target ?? result.resource ?? result.mailbox ?? result.mailboxAddress;
    const probedTarget = typeof rawTarget === 'string' ? rawTarget.trim().toLowerCase() : '';
    const expectedTarget = isValidSmtpAddress(target) ? target.toLowerCase() : '';

    if (typeof result.inScope === 'boolean' && result.inScope !== expectedInScope) {
      return {
        name,
        status: 'action_required',
        detail: expectedInScope
          ? `Allowed mailbox ${target} returned InScope = False (expected True).`
          : `Denied mailbox ${target} returned InScope = True (expected False).`,
      };
    }
    if (!probedTarget) {
      return {
        name,
        status: 'unavailable',
        detail: 'Exchange probe response omitted the verified target mailbox address.',
      };
    }
    if (!expectedTarget || probedTarget !== expectedTarget) {
      return {
        name,
        status: 'action_required',
        detail: 'Exchange probe response target did not match the configured mailbox address.',
      };
    }
    if (expectedIdentity) {
      const idCheck = checkProbeIdentityBindings(result, expectedIdentity, envelope);
      if (idCheck === 'missing') {
        return {
          name,
          status: 'unavailable',
          detail:
            'Exchange probe response omitted required spoke/tenant/app/service-principal bindings.',
        };
      }
      if (idCheck === 'mismatch') {
        return {
          name,
          status: 'action_required',
          detail:
            'Exchange probe response identity bindings did not match this spoke or dedicated app.',
        };
      }
    }

    if (result.status && NON_PASSING_CHECK_STATUSES.has(result.status)) {
      return {
        name,
        status: result.status,
        detail: `${name} reported status ${result.status} for ${target}.`,
      };
    }
    if (
      result.httpStatus === 401 ||
      result.httpStatus === 403 ||
      result.code === 401 ||
      result.code === 403
    ) {
      return {
        name,
        status: 'missing_privileges',
        detail: `Insufficient privileges to probe ${target}.`,
      };
    }
    if (typeof result.inScope === 'boolean') {
      return {
        name,
        status: 'passed',
        detail: expectedInScope
          ? `Allowed mailbox ${target} is InScope = True.`
          : `Denied mailbox ${target} is InScope = False.`,
      };
    }
    return {
      name,
      status: 'unavailable',
      detail: `No conclusive probe result for ${target}.`,
    };
  }

  _rollupSubchecks(subchecks) {
    const statuses = subchecks.map((s) => s.status);
    if (statuses.includes('action_required')) return 'action_required';
    if (statuses.includes('pending_propagation')) return 'pending_propagation';
    if (statuses.includes('missing_privileges')) return 'missing_privileges';
    if (statuses.includes('unavailable')) return 'unavailable';
    if (statuses.every((s) => s === 'passed')) return 'passed';
    return 'unavailable';
  }

  async _checkMailFlowRules(slug, row, checkedAt) {
    const label = 'Internal-only mail flow rules';
    const names = scopeNamesFor(slug);
    const verifyCmd = `Get-TransportRule -Identity '${names.inboundRuleName}','${names.outboundRuleName}' | Select-Object Name,State,FromScope,SentToScope`;

    if (typeof this.exchangeProbe !== 'function') {
      return {
        id: 'mail_flow_rules',
        label,
        status: 'unavailable',
        summary: 'Exchange Online transport rule probe is not wired on this hub.',
        detail: null,
        nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }

    try {
      const res = await this.exchangeProbe({
        kind: 'mail_flow_rules',
        slug,
        tenantId: row.tenant_id || '',
        appId: row.app_id || '',
        servicePrincipalObjectId: row.service_principal_object_id || '',
        mailboxAddress: row.mailbox_address || '',
        inboundRuleName: names.inboundRuleName,
        outboundRuleName: names.outboundRuleName,
      });
      const checkMailFlowBinding = () => {
        const resSlug = typeof res?.slug === 'string' ? res.slug.trim().toLowerCase() : '';
        const rawMailbox = res?.mailboxAddress ?? res?.target ?? res?.mailbox;
        const resMailbox = typeof rawMailbox === 'string' ? rawMailbox.trim().toLowerCase() : '';
        const resInRule =
          typeof res?.inboundRuleName === 'string' ? res.inboundRuleName.trim() : '';
        const resOutRule =
          typeof res?.outboundRuleName === 'string' ? res.outboundRuleName.trim() : '';
        if (!resSlug || !resMailbox || !resInRule || !resOutRule) {
          return {
            id: 'mail_flow_rules',
            label,
            status: 'unavailable',
            summary:
              'Exchange transport rule probe response omitted required spoke, mailbox, or rule bindings.',
            detail: null,
            nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (
          resSlug !== slug.toLowerCase() ||
          resMailbox !== (row.mailbox_address || '').trim().toLowerCase() ||
          resInRule !== names.inboundRuleName ||
          resOutRule !== names.outboundRuleName
        ) {
          return {
            id: 'mail_flow_rules',
            label,
            status: 'action_required',
            summary:
              'Exchange transport rule probe response did not match this spoke, mailbox, or transport rules.',
            detail: null,
            nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
            actor: 'microsoft_admin',
            checkedAt,
            subchecks: [],
          };
        }
        const idCheck = checkProbeIdentityBindings(res, {
          slug,
          tenantId: row.tenant_id || '',
          appId: row.app_id || '',
          servicePrincipalObjectId: row.service_principal_object_id || '',
        });
        if (idCheck === 'missing') {
          return {
            id: 'mail_flow_rules',
            label,
            status: 'unavailable',
            summary:
              'Exchange transport rule probe response omitted required spoke/tenant/app/service-principal bindings.',
            detail: null,
            nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (idCheck === 'mismatch') {
          return {
            id: 'mail_flow_rules',
            label,
            status: 'action_required',
            summary:
              'Exchange transport rule probe response identity bindings did not match this spoke or dedicated app.',
            detail: null,
            nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
            actor: 'microsoft_admin',
            checkedAt,
            subchecks: [],
          };
        }
        return null;
      };
      const mailFlowBindingError = checkMailFlowBinding();
      if (mailFlowBindingError) return mailFlowBindingError;
      if (res?.status && NON_PASSING_CHECK_STATUSES.has(res.status)) {
        return {
          id: 'mail_flow_rules',
          label,
          status: res.status,
          summary: `Mail flow rules check reported status ${res.status}.`,
          detail: null,
          nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
          actor: 'microsoft_admin',
          checkedAt,
          subchecks: [],
        };
      }
      if (
        res?.inboundEnabled === true &&
        res?.outboundEnabled === true &&
        res?.internalOnly === true
      ) {
        return {
          id: 'mail_flow_rules',
          label,
          status: 'passed',
          summary: `Both ${names.inboundRuleName} and ${names.outboundRuleName} are enabled and internal-only.`,
          detail: null,
          nextAction: null,
          actor: 'none',
          checkedAt,
          subchecks: [],
        };
      }
      return {
        id: 'mail_flow_rules',
        label,
        status: 'action_required',
        summary:
          'Internal-only transport rules are missing, disabled, or not scoped to internal mail.',
        detail: null,
        nextAction: `Re-run the generated PowerShell script or verify: ${verifyCmd}`,
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    } catch (err) {
      const status =
        err?.status === 401 || err?.status === 403 ? 'missing_privileges' : 'unavailable';
      return {
        id: 'mail_flow_rules',
        label,
        status,
        summary:
          status === 'missing_privileges'
            ? 'Insufficient privileges to read Exchange transport rules.'
            : 'Exchange transport rule probe failed.',
        detail:
          status === 'missing_privileges'
            ? 'Exchange probe returned HTTP 401/403.'
            : 'Exchange probe request failed.',
        nextAction: `Verify in Exchange Online PowerShell: ${verifyCmd}`,
        actor: 'microsoft_admin',
        checkedAt,
        subchecks: [],
      };
    }
  }

  async _checkInboundSubscription(slug, row, checkedAt) {
    const label = 'Inbound Graph subscription & delta cursor';
    const defaultNextAction =
      'Configure and verify the Microsoft Graph change-notification subscription (< 24h age, valid lifecycle URL) and healthy delta sweep cursor for this spoke.';

    if (typeof this.subscriptionProbe !== 'function') {
      return {
        id: 'inbound_subscription',
        label,
        status: 'unavailable',
        summary: 'Inbound subscription and delta sweep probe is not wired on this hub.',
        detail: null,
        nextAction: defaultNextAction,
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }

    const expectedMailboxId = (row.mailbox_object_id || '').trim().toLowerCase();
    const expectedMailboxAddr = (row.mailbox_address || '').trim().toLowerCase();
    if (!isValidGuid(expectedMailboxId)) {
      return {
        id: 'inbound_subscription',
        label,
        status: 'action_required',
        summary: 'Configure mailboxObjectId before verifying the inbound Graph subscription.',
        detail: null,
        nextAction: 'Save a valid mailboxObjectId for this shared mailbox, then re-run Verify.',
        actor: 'spoke_admin',
        checkedAt,
        subchecks: [],
      };
    }

    try {
      const res = await this.subscriptionProbe({
        slug,
        tenantId: row.tenant_id || '',
        appId: row.app_id || '',
        servicePrincipalObjectId: row.service_principal_object_id || '',
        mailboxAddress: row.mailbox_address || '',
        mailboxObjectId: row.mailbox_object_id || '',
      });
      const checkSubscriptionBinding = () => {
        const resSlug = typeof res?.slug === 'string' ? res.slug.trim().toLowerCase() : '';
        const rawMailboxId = res?.mailboxObjectId ?? res?.mailboxId;
        const resMailboxId =
          typeof rawMailboxId === 'string' ? rawMailboxId.trim().toLowerCase() : '';
        const rawMailboxAddr = res?.mailboxAddress ?? res?.target ?? res?.mailbox;
        const resMailboxAddr =
          typeof rawMailboxAddr === 'string' ? rawMailboxAddr.trim().toLowerCase() : '';
        if (!resSlug || !resMailboxId) {
          return {
            id: 'inbound_subscription',
            label,
            status: 'unavailable',
            summary:
              'Inbound subscription probe response omitted required spoke or mailboxObjectId binding.',
            detail: null,
            nextAction: defaultNextAction,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (
          resSlug !== slug.toLowerCase() ||
          resMailboxId !== expectedMailboxId ||
          (resMailboxAddr && resMailboxAddr !== expectedMailboxAddr)
        ) {
          return {
            id: 'inbound_subscription',
            label,
            status: 'action_required',
            summary: 'Inbound subscription probe response did not match this spoke or mailbox.',
            detail: null,
            nextAction: defaultNextAction,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        const idCheck = checkProbeIdentityBindings(res, {
          slug,
          tenantId: row.tenant_id || '',
          appId: row.app_id || '',
          servicePrincipalObjectId: row.service_principal_object_id || '',
        });
        if (idCheck === 'missing') {
          return {
            id: 'inbound_subscription',
            label,
            status: 'unavailable',
            summary:
              'Inbound subscription probe response omitted required spoke/tenant/app/service-principal bindings.',
            detail: null,
            nextAction: defaultNextAction,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (idCheck === 'mismatch') {
          return {
            id: 'inbound_subscription',
            label,
            status: 'action_required',
            summary:
              'Inbound subscription probe response identity bindings did not match this spoke or dedicated app.',
            detail: null,
            nextAction: defaultNextAction,
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        return null;
      };
      const subscriptionBindingError = checkSubscriptionBinding();
      if (subscriptionBindingError) return subscriptionBindingError;
      if (res?.status && NON_PASSING_CHECK_STATUSES.has(res.status)) {
        return {
          id: 'inbound_subscription',
          label,
          status: res.status,
          summary: `Inbound subscription check reported status ${res.status}.`,
          detail: null,
          nextAction: defaultNextAction,
          actor: 'hub_admin',
          checkedAt,
          subchecks: [],
        };
      }
      const active = res?.active === true;
      const ageOk = typeof res?.ageHours === 'number' ? res.ageHours < 24 : false;
      const lifecycleOk = res?.lifecycleUrlValid === true;
      const deltaOk = res?.deltaCursorHealthy === true;
      if (active && ageOk && lifecycleOk && deltaOk) {
        return {
          id: 'inbound_subscription',
          label,
          status: 'passed',
          summary:
            'Active Graph subscription (< 24h), valid lifecycle URL, and healthy delta sweep cursor verified.',
          detail: null,
          nextAction: null,
          actor: 'none',
          checkedAt,
          subchecks: [],
        };
      }
      const problems = [];
      if (!active) problems.push('subscription inactive');
      if (!ageOk) problems.push('subscription age >= 24h or unknown');
      if (!lifecycleOk) problems.push('lifecycle URL invalid');
      if (!deltaOk) problems.push('delta sweep cursor unhealthy');
      return {
        id: 'inbound_subscription',
        label,
        status: 'action_required',
        summary: `Inbound subscription check failed: ${problems.join(', ')}.`,
        detail: null,
        nextAction: defaultNextAction,
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    } catch (err) {
      const status =
        err?.status === 401 || err?.status === 403 ? 'missing_privileges' : 'unavailable';
      return {
        id: 'inbound_subscription',
        label,
        status,
        summary:
          status === 'missing_privileges'
            ? 'Insufficient privileges to inspect the inbound Graph subscription.'
            : 'Inbound subscription probe failed.',
        detail:
          status === 'missing_privileges'
            ? 'Subscription probe returned HTTP 401/403.'
            : 'Subscription probe request failed.',
        nextAction: defaultNextAction,
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }
  }

  async _checkGovernedReplyPath(slug, row, checkedAt) {
    const label = 'Governed email-turn & reply path';
    const mailboxObjectId = (row.mailbox_object_id || '').trim().toLowerCase();
    const consumerBound = this.emailTurns?.consumerBound === true;
    const binding =
      this.emailTurns?.bindings && typeof this.emailTurns.bindings.get === 'function'
        ? this.emailTurns.bindings.get(slug)
        : null;
    const bindingMatches = Boolean(
      binding &&
        mailboxObjectId &&
        String(binding.mailboxId || '')
          .trim()
          .toLowerCase() === mailboxObjectId,
    );

    if (!consumerBound) {
      return {
        id: 'governed_reply_path',
        label,
        status: 'unavailable',
        summary: 'EMAIL_TURN_CONSUMER=sidecar is not enabled on this hub.',
        detail: null,
        nextAction:
          'Enable EMAIL_TURN_CONSUMER=sidecar and bind EMAIL_TURN_BINDINGS for this spoke.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }
    if (!binding) {
      return {
        id: 'governed_reply_path',
        label,
        status: 'action_required',
        summary: `No email-turn receiver binding is configured for spoke ${slug}.`,
        detail: null,
        nextAction: `Add spoke "${slug}" with mailboxId ${mailboxObjectId || '<mailbox-object-id>'} to EMAIL_TURN_BINDINGS.`,
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }
    if (!bindingMatches) {
      return {
        id: 'governed_reply_path',
        label,
        status: 'action_required',
        summary:
          'email-turn receiver binding mailboxId does not match the configured mailboxObjectId.',
        detail: null,
        nextAction:
          'Update EMAIL_TURN_BINDINGS or mailboxObjectId so both reference the same shared mailbox object ID.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }

    if (typeof this.replyPathProbe !== 'function') {
      return {
        id: 'governed_reply_path',
        label,
        status: 'unavailable',
        summary:
          'email-turn consumer and binding match, but governed reply path probe is not wired.',
        detail: null,
        nextAction:
          'Verify the governed reply path (reviewer gate + thread reply) and wire replyPathProbe or complete verification.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }

    try {
      const res = await this.replyPathProbe({
        slug,
        tenantId: row.tenant_id || '',
        appId: row.app_id || '',
        servicePrincipalObjectId: row.service_principal_object_id || '',
        mailboxAddress: row.mailbox_address || '',
        mailboxObjectId,
      });
      const expectedMailboxAddr = (row.mailbox_address || '').trim().toLowerCase();
      const checkReplyPathBinding = () => {
        const resSlug = typeof res?.slug === 'string' ? res.slug.trim().toLowerCase() : '';
        const rawMailboxId = res?.mailboxObjectId ?? res?.mailboxId;
        const resMailboxId =
          typeof rawMailboxId === 'string' ? rawMailboxId.trim().toLowerCase() : '';
        const rawMailboxAddr = res?.mailboxAddress ?? res?.target ?? res?.mailbox;
        const resMailboxAddr =
          typeof rawMailboxAddr === 'string' ? rawMailboxAddr.trim().toLowerCase() : '';
        if (!resSlug || !resMailboxId) {
          return {
            id: 'governed_reply_path',
            label,
            status: 'unavailable',
            summary:
              'Governed reply path probe response omitted required spoke or mailboxObjectId binding.',
            detail: null,
            nextAction: 'Fix the governed reply path probe binding and re-run Verify.',
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (
          resSlug !== slug.toLowerCase() ||
          resMailboxId !== mailboxObjectId ||
          (resMailboxAddr && resMailboxAddr !== expectedMailboxAddr)
        ) {
          return {
            id: 'governed_reply_path',
            label,
            status: 'action_required',
            summary: 'Governed reply path probe response did not match this spoke or mailbox.',
            detail: null,
            nextAction: 'Fix the governed reply path probe binding and re-run Verify.',
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        const idCheck = checkProbeIdentityBindings(res, {
          slug,
          tenantId: row.tenant_id || '',
          appId: row.app_id || '',
          servicePrincipalObjectId: row.service_principal_object_id || '',
        });
        if (idCheck === 'missing') {
          return {
            id: 'governed_reply_path',
            label,
            status: 'unavailable',
            summary:
              'Governed reply path probe response omitted required spoke/tenant/app/service-principal bindings.',
            detail: null,
            nextAction: 'Fix the governed reply path probe binding and re-run Verify.',
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        if (idCheck === 'mismatch') {
          return {
            id: 'governed_reply_path',
            label,
            status: 'action_required',
            summary:
              'Governed reply path probe response identity bindings did not match this spoke or dedicated app.',
            detail: null,
            nextAction: 'Fix the governed reply path probe binding and re-run Verify.',
            actor: 'hub_admin',
            checkedAt,
            subchecks: [],
          };
        }
        return null;
      };
      const replyPathBindingError = checkReplyPathBinding();
      if (replyPathBindingError) return replyPathBindingError;
      if (res?.status && NON_PASSING_CHECK_STATUSES.has(res.status)) {
        return {
          id: 'governed_reply_path',
          label,
          status: res.status,
          summary: `Governed reply path check reported status ${res.status}.`,
          detail: null,
          nextAction: 'Verify governed reply path configuration and re-run Verify.',
          actor: 'hub_admin',
          checkedAt,
          subchecks: [],
        };
      }
      if (res?.ok === true) {
        return {
          id: 'governed_reply_path',
          label,
          status: 'passed',
          summary: 'email-turn consumer, spoke binding, and governed reply path are verified.',
          detail: null,
          nextAction: null,
          actor: 'none',
          checkedAt,
          subchecks: [],
        };
      }
      return {
        id: 'governed_reply_path',
        label,
        status: 'action_required',
        summary: 'Governed reply path is not ready.',
        detail: null,
        nextAction: 'Fix the governed reply path and re-run Verify.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    } catch (err) {
      const status =
        err?.status === 401 || err?.status === 403 ? 'missing_privileges' : 'unavailable';
      return {
        id: 'governed_reply_path',
        label,
        status,
        summary: 'Governed reply path probe failed.',
        detail:
          status === 'missing_privileges'
            ? 'Governed reply path probe returned HTTP 401/403.'
            : 'Governed reply path probe request failed.',
        nextAction: 'Retry verification once the governed reply path is reachable.',
        actor: 'hub_admin',
        checkedAt,
        subchecks: [],
      };
    }
  }

  async verify(slug, body, actor) {
    assertValidSlug(slug);
    assertEmptyBody(body);
    const row = await this._getRow(slug);
    if (!row?.mailbox_address) {
      throw new HttpError(409, 'Outlook agent mailbox is not configured for this spoke');
    }

    const checkedAt = this._nowIso();
    const checks = [
      await this._checkMailboxIdentity(slug, row, checkedAt),
      await this._checkAccessBoundaries(slug, row, checkedAt),
      await this._checkMailFlowRules(slug, row, checkedAt),
      await this._checkInboundSubscription(slug, row, checkedAt),
      await this._checkGovernedReplyPath(slug, row, checkedAt),
    ];

    const { rows } = await this.pool.query(
      `UPDATE outlook_agent_mailboxes
          SET verification_checks = $2::jsonb,
              last_verified_at = $3,
              updated_at = $3,
              updated_by = $4
        WHERE slug = $1
          AND updated_at IS NOT DISTINCT FROM $5::timestamptz
          AND mailbox_address = $6
          AND mailbox_object_id = $7
          AND tenant_id = $8
          AND app_id = $9
          AND service_principal_object_id = $10
          AND canary_denied_mailbox = $11
          AND activation_state = $12
        RETURNING *`,
      [
        slug,
        JSON.stringify(checks),
        checkedAt,
        actor,
        isoOrNull(row.updated_at),
        row.mailbox_address,
        row.mailbox_object_id,
        row.tenant_id,
        row.app_id,
        row.service_principal_object_id,
        row.canary_denied_mailbox,
        row.activation_state,
      ],
    );
    if (rows.length === 0) {
      throw new HttpError(
        409,
        'Outlook agent mailbox configuration or state changed while verification was in flight; re-run Verify.',
        { error: 'stale_write' },
      );
    }

    const summary = Object.fromEntries(checks.map((c) => [c.id, c.status]));
    await this._appendAudit(slug, 'outlook.agent_mailbox.verified', actor, {
      checks: summary,
      checkedAt,
    });

    return this._buildResponse(slug, rows[0]);
  }

  async recordRoundTrip(slug, body, actor) {
    assertValidSlug(slug);
    assertEmptyBody(body);
    const row = await this._getRow(slug);
    if (!row?.mailbox_address) {
      throw new HttpError(409, 'Outlook agent mailbox is not configured for this spoke');
    }
    if (row.activation_state !== 'enabled') {
      throw new HttpError(
        409,
        'Activate this verified spoke binding before running the live synthetic round-trip check.',
      );
    }
    if (!hasAllPassedChecks(row.verification_checks) || !isoOrNull(row.last_verified_at)) {
      throw new HttpError(
        409,
        'All 5 verification checks must pass before running the live synthetic round-trip check.',
      );
    }
    if (typeof this.roundTripVerifier !== 'function') {
      throw new HttpError(
        503,
        'Live synthetic round-trip verification is not configured on this hub yet; Ready cannot be self-attested from Pulse.',
        {
          error: 'round_trip_verifier_unavailable',
          message:
            'Live synthetic round-trip verification is not configured on this hub yet; Ready cannot be self-attested from Pulse.',
        },
      );
    }

    let rawResult;
    try {
      rawResult = await this.roundTripVerifier({
        slug,
        mailboxAddress: row.mailbox_address,
        mailboxObjectId: row.mailbox_object_id || null,
        tenantId: row.tenant_id || null,
        appId: row.app_id || null,
        servicePrincipalObjectId: row.service_principal_object_id || null,
        canaryDeniedMailbox: row.canary_denied_mailbox || null,
      });
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) {
        throw new HttpError(503, 'Live synthetic round-trip verifier rejected hub credentials.');
      }
      if (Number.isInteger(err?.status)) {
        throw new HttpError(502, `Live synthetic round-trip verifier returned HTTP ${err.status}.`);
      }
      throw new HttpError(502, 'Live synthetic round-trip verifier request failed.');
    }

    let verified;
    try {
      verified = validateRoundTripPayload(rawResult);
    } catch {
      throw new HttpError(
        502,
        'Live synthetic round-trip verifier returned an invalid or incomplete evidence payload.',
      );
    }

    const rawAddr = rawResult?.mailboxAddress ?? rawResult?.target ?? rawResult?.mailbox;
    const resAddr = typeof rawAddr === 'string' ? rawAddr.trim().toLowerCase() : '';
    const rawObjId = rawResult?.mailboxObjectId ?? rawResult?.mailboxId;
    const resObjId = typeof rawObjId === 'string' ? rawObjId.trim().toLowerCase() : '';
    const expectedAddr = (row.mailbox_address || '').trim().toLowerCase();
    const expectedObjId = (row.mailbox_object_id || '').trim().toLowerCase();
    const idCheck = checkProbeIdentityBindings(rawResult, {
      slug,
      tenantId: row.tenant_id || '',
      appId: row.app_id || '',
      servicePrincipalObjectId: row.service_principal_object_id || '',
    });
    if (
      idCheck !== 'ok' ||
      !resAddr ||
      !resObjId ||
      resAddr !== expectedAddr ||
      resObjId !== expectedObjId
    ) {
      throw new HttpError(
        502,
        'Live synthetic round-trip verifier response did not match this spoke or mailbox.',
      );
    }

    const checkedAt = this._nowIso();
    const { rows } = await this.pool.query(
      `UPDATE outlook_agent_mailboxes
          SET live_round_trip_status = $2,
              live_round_trip_evidence = $3::jsonb,
              live_round_trip_checked_at = $4,
              updated_at = $4,
              updated_by = $5
        WHERE slug = $1
          AND updated_at IS NOT DISTINCT FROM $6::timestamptz
          AND last_verified_at IS NOT DISTINCT FROM $7::timestamptz
          AND activation_state = 'enabled'
          AND mailbox_address = $8
          AND mailbox_object_id = $9
          AND tenant_id = $10
          AND app_id = $11
          AND service_principal_object_id = $12
          AND canary_denied_mailbox = $13
        RETURNING *`,
      [
        slug,
        verified.status,
        JSON.stringify(verified.evidence),
        checkedAt,
        actor,
        isoOrNull(row.updated_at),
        isoOrNull(row.last_verified_at),
        row.mailbox_address,
        row.mailbox_object_id,
        row.tenant_id,
        row.app_id,
        row.service_principal_object_id,
        row.canary_denied_mailbox,
      ],
    );
    if (rows.length === 0) {
      throw new HttpError(
        409,
        'Outlook agent mailbox configuration or activation state changed while the live round trip was in flight; re-run Verify and retry.',
        { error: 'stale_write' },
      );
    }

    await this._appendAudit(slug, 'outlook.agent_mailbox.round_trip_verified', actor, {
      status: verified.status,
      evidence: verified.evidence,
      checkedAt,
    });

    return this._buildResponse(slug, rows[0]);
  }

  async activate(slug, body, actor) {
    assertValidSlug(slug);
    assertEmptyBody(body);
    const row = await this._getRow(slug);
    if (!row?.mailbox_address) {
      throw new HttpError(409, 'Outlook agent mailbox is not configured for this spoke', {
        blockingChecks: [
          {
            id: 'mailbox_identity',
            status: 'action_required',
            nextAction: 'Configure the shared mailbox before activating.',
          },
        ],
      });
    }

    if (!hasCompleteOutlookIdentity(row)) {
      throw new HttpError(
        409,
        'Complete mailbox identity (mailboxAddress, mailboxObjectId, tenantId, appId, and servicePrincipalObjectId) is required before activating.',
        {
          blockingChecks: [
            {
              id: 'access_boundaries',
              status: 'action_required',
              nextAction:
                'Save valid mailboxObjectId, tenantId, appId, and servicePrincipalObjectId, then re-run Verify before activating.',
            },
          ],
        },
      );
    }

    if (
      !isValidSmtpAddress(row.canary_denied_mailbox) ||
      row.canary_denied_mailbox.toLowerCase() === row.mailbox_address.toLowerCase()
    ) {
      throw new HttpError(
        409,
        'A distinct canaryDeniedMailbox address is required before activating.',
        {
          blockingChecks: [
            {
              id: 'access_boundaries',
              status: 'action_required',
              nextAction:
                'Save a distinct canaryDeniedMailbox address and re-run Verify before activating.',
            },
          ],
        },
      );
    }

    const activeCollision = await this._findActiveMailboxCollision(
      slug,
      row.mailbox_address,
      row.mailbox_object_id,
    );
    if (activeCollision) {
      throw new HttpError(
        409,
        `Mailbox ${row.mailbox_address} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
        {
          error: 'mailbox_collision',
          kind: 'bound_to_other_spoke',
          message: `Mailbox ${row.mailbox_address} is already bound to another spoke (including disabled spokes until Exchange grants are revoked).`,
          blockingChecks: [
            {
              id: 'mailbox_identity',
              status: 'action_required',
              nextAction: 'Assign a unique shared mailbox address for this spoke.',
            },
          ],
        },
      );
    }

    const identityCollision = await this._findIdentityCollision(
      slug,
      row.app_id,
      row.service_principal_object_id,
    );
    if (identityCollision) {
      throw new HttpError(
        409,
        'Configured Entra app or service principal identity is already assigned to another spoke (including disabled spokes until its Exchange grants are revoked).',
        {
          error: 'identity_collision',
          kind: 'bound_to_other_spoke',
          message:
            'Configured Entra app or service principal identity is already assigned to another spoke (including disabled spokes until its Exchange grants are revoked).',
          blockingChecks: [
            {
              id: 'access_boundaries',
              status: 'action_required',
              nextAction:
                'Configure a dedicated Entra app and service principal identity for this spoke.',
            },
          ],
        },
      );
    }

    const fleetCollision = await this._checkFleetAppCollision(
      slug,
      row.app_id,
      row.service_principal_object_id,
    );
    if (fleetCollision.unavailable) {
      throw new HttpError(
        503,
        'Could not verify Entra identity uniqueness against fleet graph-permissions manifests; activation is blocked until GitHub is reachable.',
        {
          error: 'fleet_collision_unavailable',
          message:
            'Could not verify Entra identity uniqueness against fleet graph-permissions manifests; activation is blocked until GitHub is reachable.',
          blockingChecks: [
            {
              id: 'access_boundaries',
              status: 'unavailable',
              nextAction:
                'Retry verification and activation once fleet graph-permissions manifests are readable.',
            },
          ],
        },
      );
    }
    if (fleetCollision.collision) {
      throw new HttpError(
        409,
        'Configured Entra app or service principal identity is already declared in fleet graph-permissions manifests; a dedicated per-spoke app is required.',
        {
          error: 'identity_collision',
          kind: 'bound_to_other_spoke',
          message:
            'Configured Entra app or service principal identity is already declared in fleet graph-permissions manifests; a dedicated per-spoke app is required.',
          blockingChecks: [
            {
              id: 'access_boundaries',
              status: 'action_required',
              nextAction:
                'Configure a dedicated Entra app and service principal identity for this spoke.',
            },
          ],
        },
      );
    }

    const checks = normalizeChecks(row.verification_checks);
    const byId = new Map(checks.map((c) => [c.id, c]));
    const blockingChecks = [];
    for (const id of CHECK_IDS) {
      const check = byId.get(id);
      if (check?.status !== 'passed') {
        blockingChecks.push({
          id,
          status: check?.status || 'unavailable',
          nextAction: check?.nextAction || `Run Verify and ensure ${id} passes before activating.`,
        });
      }
    }
    if (blockingChecks.length > 0) {
      throw new HttpError(
        409,
        `Cannot activate until all 5 verification checks pass (blocking: ${blockingChecks.map((b) => b.id).join(', ')}).`,
        { blockingChecks },
      );
    }

    const nowIso = this._nowIso();
    const { rows } = await this.pool.query(
      `UPDATE outlook_agent_mailboxes
          SET activation_state = 'enabled',
              activated_at = $2,
              activated_by = $3,
              disabled_at = NULL,
              disabled_by = NULL,
              updated_at = $2,
              updated_by = $3
        WHERE slug = $1
          AND updated_at IS NOT DISTINCT FROM $4::timestamptz
          AND last_verified_at IS NOT DISTINCT FROM $5::timestamptz
          AND activation_state = $6
          AND mailbox_address = $7
          AND mailbox_object_id = $8
          AND tenant_id = $9
          AND app_id = $10
          AND service_principal_object_id = $11
          AND canary_denied_mailbox = $12
        RETURNING *`,
      [
        slug,
        nowIso,
        actor,
        isoOrNull(row.updated_at),
        isoOrNull(row.last_verified_at),
        row.activation_state,
        row.mailbox_address,
        row.mailbox_object_id,
        row.tenant_id,
        row.app_id,
        row.service_principal_object_id,
        row.canary_denied_mailbox,
      ],
    );
    if (rows.length === 0) {
      throw new HttpError(
        409,
        'Outlook agent mailbox configuration or verification state changed while activation was in flight; re-run Verify and retry.',
        { error: 'stale_write' },
      );
    }

    await this._appendAudit(slug, 'outlook.agent_mailbox.activated', actor, {
      mailboxAddress: row.mailbox_address,
      activatedAt: nowIso,
    });

    return this._buildResponse(slug, rows[0]);
  }

  async disable(slug, body, actor) {
    assertValidSlug(slug);
    assertEmptyBody(body);
    const row = await this._getRow(slug);
    if (!row) {
      throw new HttpError(409, 'Outlook agent mailbox is not configured for this spoke');
    }

    const nowIso = this._nowIso();
    const { rows } = await this.pool.query(
      `UPDATE outlook_agent_mailboxes
          SET activation_state = 'disabled',
              disabled_at = $2,
              disabled_by = $3,
              updated_at = $2,
              updated_by = $3
        WHERE slug = $1
        RETURNING *`,
      [slug, nowIso, actor],
    );

    await this._appendAudit(slug, 'outlook.agent_mailbox.disabled', actor, {
      mailboxAddress: row.mailbox_address,
      disabledAt: nowIso,
    });

    return this._buildResponse(slug, rows[0]);
  }
}
