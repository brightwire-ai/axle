#requires -Version 7.0
<#
.SYNOPSIS
  Compare or grant one spoke's Sites.Selected site roles from its Microsoft 365 manifest.

.DESCRIPTION
  Draft for ADR-013 and docs/runbooks/microsoft-365-entra-baseline.md.
  Not wired to CI. This file does not target a tenant.

  -Check reads Graph and writes a report. It does not POST, PATCH, or DELETE.
  -Apply creates a missing site permission at the manifest role, or raises a
  permission whose roles are exactly "read" to "write". It does not delete,
  downgrade, consent an application permission, or change a site while an
  unexcepted application permission is present or unreadable.

  The sign-in is Microsoft Graph PowerShell (Microsoft Graph Command Line Tools).
  Scopes requested for that sign-in, never for the spoke application:
    Sites.FullControl.All, Application.Read.All, DelegatedPermissionGrant.Read.All

.PARAMETER Manifest
  Merged manifest.json from the Pulse zip, or a local merge a hub admin wrote
  and did not commit. The fleet YAML alone has no tenant fields. This script
  does not read Secret Manager and does not write tenant id, application id,
  host, or site names to the host stream. When omitted, uses manifest.json
  beside this script (the zip layout).

.PARAMETER Check
  Read-only drift report. Exit 0 when nothing drifts.

.PARAMETER Apply
  Grant missing site roles. Refuses while application-permission drift is unread or unexcepted.

.PARAMETER Report
  Write the full JSON report to this path. The success stream is a summary
  without tenant id, application id, host, or site names. The report file
  contains those identifiers and must not be committed or pasted into a log.
#>
[CmdletBinding()]
param(
  [string] $Manifest,
  [switch] $Check,
  [switch] $Apply,
  [string] $Report
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$BaselineScopes = @('Sites.Selected')
$AdminScopes = @('Sites.FullControl.All', 'Application.Read.All', 'DelegatedPermissionGrant.Read.All')
$GraphAppId = '00000003-0000-0000-c000-000000000000'
$GuidRe = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
$HostRe = '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
$PathRe = '^/(sites|teams)/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
$SiteIdRe = '^[^/\s]+,[0-9a-fA-F-]{36},[0-9a-fA-F-]{36}$'
$PermIdRe = '^[A-Za-z0-9+/=_-]{1,400}$'

function Fail([string] $Message, [int] $Code = 2) {
  Write-Host "error: $Message"
  exit $Code
}

if ($Check -eq $Apply) {
  Fail 'Pass exactly one of -Check or -Apply.'
}
if (-not $Manifest) {
  $beside = Join-Path $PSScriptRoot 'manifest.json'
  if (Test-Path -LiteralPath $beside) { $Manifest = $beside }
  else { Fail 'Pass -Manifest, or place manifest.json beside this script (the Pulse zip does).' }
}
if (-not (Test-Path -LiteralPath $Manifest)) { Fail "Manifest not found: $Manifest" }

$raw = Get-Content -Raw -LiteralPath $Manifest
foreach ($banned in @('clientSecret', 'client_secret', 'password', 'refresh_token', 'refreshToken', 'access_token', 'accessToken', 'private_key', 'privateKey')) {
  if ($raw -match ('(?i)[''"]?' + [regex]::Escape($banned) + '[''"]?\s*:')) {
    Fail "Manifest contains '$banned'. This file must not hold secrets."
  }
}

function KeysOf($obj) {
  # A one-element array returned from a function unwraps, and foreach would then
  # walk the characters of that one key. A List stays one object.
  $keys = [System.Collections.Generic.List[string]]::new()
  if ($null -eq $obj) { return $keys }
  if ($obj -is [System.Collections.IDictionary]) {
    foreach ($k in @($obj.Keys)) { $keys.Add([string] $k) }
  } else {
    foreach ($p in @($obj.PSObject.Properties)) { $keys.Add([string] $p.Name) }
  }
  return $keys
}

function Prop($obj, [string] $name) {
  if ($null -eq $obj) { return $null }
  if ($obj -is [System.Collections.IDictionary]) {
    if ($obj.Contains($name)) { return $obj[$name] }
    return $null
  }
  $p = $obj.PSObject.Properties[$name]
  if ($p) { return $p.Value }
  return $null
}

function AsList($value) {
  if ($null -eq $value) { return @() }
  if ($value -is [string] -or $value -is [System.Collections.IDictionary]) { return @($value) }
  return @($value)
}

function Read-ManifestFile([string] $RawText) {
  $trim = $RawText.TrimStart()
  if ($trim.StartsWith('{')) {
    return ($trim | ConvertFrom-Json -AsHashtable)
  }
  if (-not (Get-Module -ListAvailable -Name powershell-yaml)) {
    Fail 'A YAML manifest needs: Install-Module powershell-yaml -Scope CurrentUser'
  }
  Import-Module powershell-yaml
  return (ConvertFrom-Yaml $RawText)
}

function Test-Manifest($doc) {
  $errors = [System.Collections.Generic.List[string]]::new()
  $allowed = @('version', 'spoke', 'baseline', 'secret', 'secretVersion', 'capabilities', 'tenantId', 'appId', 'appDisplayName', 'sharePointHost', 'sites', 'exceptions')
  foreach ($key in (KeysOf $doc)) {
    if ($allowed -notcontains [string] $key) { $errors.Add("unknown field '$key'") }
  }
  if ([int](Prop $doc 'version') -ne 1) { $errors.Add('version must be 1') }
  if ([int](Prop $doc 'baseline') -ne 1) { $errors.Add('baseline must be 1') }
  $spoke = [string](Prop $doc 'spoke')
  if ($spoke -notmatch '^[a-z][a-z0-9-]{0,62}$') { $errors.Add('spoke must be a fleet slug') }
  $secret = [string](Prop $doc 'secret')
  if ($secret -cne "int--m365-grant--$spoke--CONFIG") { $errors.Add('secret must name this spoke grant record') }
  $secretVersion = [string](Prop $doc 'secretVersion')
  if ($secretVersion -and $secretVersion -notmatch '^[0-9]{1,12}$') { $errors.Add('secretVersion must be a version number') }
  $caps = Prop $doc 'capabilities'
  foreach ($key in (KeysOf $caps)) {
    if ([string] $key -cne 'sharepoint') { $errors.Add('capabilities has an unknown flag') }
  }
  if ((Prop $caps 'sharepoint') -ne $true) { $errors.Add('capabilities.sharepoint must be true') }
  foreach ($pair in @('tenantId', 'appId')) {
    $v = [string](Prop $doc $pair)
    if (-not $v) {
      $errors.Add("$pair is missing. Use the Pulse grant pack or a local merged file. This script does not read Secret Manager.")
    } elseif ($v -notmatch $GuidRe) {
      $errors.Add("$pair must be a GUID")
    }
  }
  $hostName = [string](Prop $doc 'sharePointHost')
  if ($hostName -cnotmatch $HostRe) { $errors.Add('sharePointHost must be a lowercase hostname') }
  $sites = AsList (Prop $doc 'sites')
  if ($sites.Count -lt 1) { $errors.Add('sites must list at least one enrolled site') }
  $names = @{}
  $paths = @{}
  foreach ($site in $sites) {
    $name = [string](Prop $site 'name')
    $path = [string](Prop $site 'path')
    $role = [string](Prop $site 'role')
    if (-not $name) { $errors.Add('a site is missing name') }
    if ($path -notmatch $PathRe) { $errors.Add('a site path must look like /sites/Name or /teams/Name') }
    if (@('read', 'write') -notcontains $role) { $errors.Add('a site role must be read or write') }
    if ($name -and $names.ContainsKey($name)) { $errors.Add('duplicate site name') }
    if ($path -and $paths.ContainsKey($path)) { $errors.Add('duplicate site path') }
    if ($name) { $names[$name] = $true }
    if ($path) { $paths[$path] = $true }
  }
  $exceptions = AsList (Prop $doc 'exceptions')
  foreach ($ex in $exceptions) {
    $id = [string](Prop $ex 'id')
    $card = [string](Prop $ex 'card')
    $kind = [string](Prop $ex 'kind')
    $reason = [string](Prop $ex 'reason')
    if ($id -notmatch '^[A-Z0-9][A-Z0-9-]{0,63}$') { $errors.Add('an exception id must be uppercase letters, digits, and dashes') }
    if ($card.Length -lt 3) { $errors.Add('an exception needs a card') }
    if (@('application-scope', 'site-role') -notcontains $kind) { $errors.Add('an exception kind is not application-scope or site-role') }
    if (-not $reason) { $errors.Add('an exception needs a reason') }
    if ($kind -eq 'application-scope' -and -not (Prop $ex 'scope')) { $errors.Add('an application-scope exception needs scope') }
    if ($kind -eq 'site-role') {
      $siteName = [string](Prop $ex 'site')
      $role = [string](Prop $ex 'role')
      if (-not $names.ContainsKey($siteName)) { $errors.Add('a site-role exception names an unknown site') }
      if (@('read', 'write', 'owner') -notcontains $role) { $errors.Add('a site-role exception role is not read, write, or owner') }
    }
  }
  foreach ($site in $sites) {
    $name = [string](Prop $site 'name')
    $role = [string](Prop $site 'role')
    if ($role -eq 'read') {
      $covered = $false
      foreach ($ex in $exceptions) {
        if ((Prop $ex 'kind') -eq 'site-role' -and (Prop $ex 'site') -eq $name -and (Prop $ex 'role') -eq 'read' -and (Prop $ex 'card')) {
          $covered = $true
        }
      }
      if (-not $covered) { $errors.Add('a site is read and needs a site-role exception with a card') }
    }
  }
  return $errors
}

function Graph-ErrorCode($err) {
  $msg = ''
  if ($err.ErrorDetails -and $err.ErrorDetails.Message) { $msg = [string] $err.ErrorDetails.Message }
  elseif ($err.Exception) { $msg = [string] $err.Exception.Message }
  if ($msg.Length -gt 400) { $msg = $msg.Substring(0, 400) }
  $msg = [regex]::Replace($msg, 'Bearer\s+\S+', 'Bearer [redacted]')
  if ($msg -match '"code"\s*:\s*"([^"]+)"') { return $Matches[1] }
  # A Graph message can carry the request URL (host and site path). Keep the code only.
  return 'graph-error'
}

function Invoke-Graph([string] $Method, [string] $Uri, $BodyObj) {
  $params = @{ Method = $Method; Uri = $Uri }
  if ($null -ne $BodyObj) {
    $params.Body = ($BodyObj | ConvertTo-Json -Depth 8 -Compress)
    $params.ContentType = 'application/json'
  }
  return Invoke-MgGraphRequest @params
}

function Get-GraphCollection([string] $Uri) {
  $items = @()
  $next = $Uri
  $pages = 0
  while ($next) {
    $pages++
    if ($pages -gt 20) { throw 'Graph result exceeded 20 pages' }
    $page = Invoke-Graph GET $next
    $value = Prop $page 'value'
    if ($null -ne $value) { $items += AsList $value }
    $next = Prop $page '@odata.nextLink'
  }
  return $items
}

function Get-Roles($permission) {
  $roles = @()
  foreach ($role in (AsList (Prop $permission 'roles'))) {
    if ($role) { $roles += ([string] $role).ToLowerInvariant() }
  }
  return $roles
}

function Get-GranteeAppIds($permission) {
  $ids = @()
  foreach ($bucketName in @('grantedToIdentitiesV2', 'grantedToIdentities')) {
    foreach ($ident in (AsList (Prop $permission $bucketName))) {
      $app = Prop $ident 'application'
      $id = [string](Prop $app 'id')
      if ($id) { $ids += $id.ToLowerInvariant() }
    }
  }
  return $ids
}

function Find-AppPermissions($permissions, [string] $AppId) {
  $want = $AppId.ToLowerInvariant()
  $hits = @()
  foreach ($permission in $permissions) {
    if ((Get-GranteeAppIds $permission) -contains $want) { $hits += $permission }
  }
  return $hits
}

function Test-SiteRoleAllowed($exceptions, [string] $SiteName, [string[]] $Actual, [string] $Desired) {
  $actualSet = @($Actual | Select-Object -Unique)
  if ($actualSet.Count -eq 1 -and $actualSet[0] -eq $Desired) { return $true }
  foreach ($ex in $exceptions) {
    if ((Prop $ex 'kind') -ne 'site-role') { continue }
    if (([string](Prop $ex 'site')) -ne $SiteName) { continue }
    $allowed = ([string](Prop $ex 'role')).ToLowerInvariant()
    if ($actualSet.Count -eq 1 -and $actualSet[0] -eq $allowed) { return $true }
  }
  return $false
}

try {
  $doc = Read-ManifestFile $raw
} catch {
  Fail 'Manifest is not valid JSON or YAML. The parser message is not shown.'
}
$problems = @(Test-Manifest $doc)
if ($problems.Count -gt 0) {
  Fail ("Manifest is not valid:`n - " + ($problems -join "`n - "))
}

$spoke = [string](Prop $doc 'spoke')
$tenantId = [string](Prop $doc 'tenantId')
$appId = [string](Prop $doc 'appId')
$hostName = [string](Prop $doc 'sharePointHost')
$displayName = [string](Prop $doc 'appDisplayName')
if (-not $displayName) { $displayName = "Axle $spoke" }
$sites = AsList (Prop $doc 'sites')
$exceptions = AsList (Prop $doc 'exceptions')
$allowedScopes = [System.Collections.Generic.HashSet[string]]::new([string[]] $BaselineScopes, [StringComparer]::OrdinalIgnoreCase)
foreach ($ex in $exceptions) {
  if ((Prop $ex 'kind') -eq 'application-scope') { [void] $allowedScopes.Add([string](Prop $ex 'scope')) }
}

$secretName = [string](Prop $doc 'secret')
$secretVersion = [string](Prop $doc 'secretVersion')
Write-Host "Spoke $spoke"
Write-Host "Secret $secretName"
if ($secretVersion) { Write-Host "Secret version $secretVersion" }
Write-Host ("Mode " + $(if ($Check) { 'check (read-only)' } else { 'apply' }))
Write-Host "Connecting Microsoft Graph PowerShell. Consent is for that tool, not the spoke application."

Import-Module Microsoft.Graph.Authentication
Connect-MgGraph -TenantId $tenantId -Scopes $AdminScopes -NoWelcome -ContextScope Process | Out-Null
$ctx = Get-MgContext
if (-not $ctx) { Fail 'Connect-MgGraph did not establish a context.' 1 }
$connected = [string] $ctx.TenantId
if ($connected.ToLowerInvariant() -ne $tenantId.ToLowerInvariant()) {
  Fail 'Connected tenant does not match the manifest tenant. No site was changed.' 1
}
$grantedScopes = @($ctx.Scopes)
if ($grantedScopes.Count -eq 1 -and [string] $grantedScopes[0] -match ' ') {
  $grantedScopes = ([string] $grantedScopes[0]).Split(' ')
}
$scopeSet = [System.Collections.Generic.HashSet[string]]::new([string[]] $grantedScopes, [StringComparer]::OrdinalIgnoreCase)
if (-not $scopeSet.Contains('Sites.FullControl.All')) {
  Fail 'The sign-in is missing Sites.FullControl.All. Site permissions were not read.' 1
}

$report = [ordered]@{
  spoke        = $spoke
  tenantId     = $tenantId
  appId        = $appId
  sharePointHost = $hostName
  mode         = $(if ($Check) { 'check' } else { 'apply' })
  appPermissions = $null
  delegatedGrants = $null
  sites        = @()
  blocked      = $false
  drift        = $false
}

function Mark-Drift { $script:report['drift'] = $true }

$org = Get-GraphCollection "https://graph.microsoft.com/v1.0/organization?`$select=id"
if ($org.Count -ne 1 -or ([string](Prop $org[0] 'id')).ToLowerInvariant() -ne $tenantId.ToLowerInvariant()) {
  Fail 'Graph organization id does not match the manifest tenant. No site was changed.' 1
}

$appReadable = $scopeSet.Contains('Application.Read.All')
$delegatedReadable = $scopeSet.Contains('DelegatedPermissionGrant.Read.All')
$appDrift = $false

if (-not $appReadable) {
  $report.appPermissions = @{ status = 'unreadable'; missingScope = 'Application.Read.All' }
  $appDrift = $true
  Mark-Drift
} else {
  $filter = [uri]::EscapeDataString("appId eq '$appId'")
  $sps = Get-GraphCollection "https://graph.microsoft.com/v1.0/servicePrincipals?`$filter=$filter&`$select=id,appId,displayName"
  if ($sps.Count -ne 1) {
    $report.appPermissions = @{ status = 'unresolved'; count = $sps.Count }
    $appDrift = $true
    Mark-Drift
  } else {
    $spId = [string](Prop $sps[0] 'id')
    if ($spId -notmatch $GuidRe) { Fail 'Service principal id is not a GUID. No site was changed.' 1 }
    $graphFilter = [uri]::EscapeDataString("appId eq '$GraphAppId'")
    $graphSps = Get-GraphCollection "https://graph.microsoft.com/v1.0/servicePrincipals?`$filter=$graphFilter&`$select=id,appRoles"
    if ($graphSps.Count -ne 1) {
      $report.appPermissions = @{ status = 'unreadable'; detail = 'graph-service-principal' }
      $appDrift = $true
      Mark-Drift
    } else {
      $roleName = @{}
      foreach ($role in (AsList (Prop $graphSps[0] 'appRoles'))) {
        $roleName[[string](Prop $role 'id')] = [string](Prop $role 'value')
      }
      $assignments = Get-GraphCollection "https://graph.microsoft.com/v1.0/servicePrincipals/$spId/appRoleAssignments"
      $granted = @()
      $unexpected = @()
      foreach ($assignment in $assignments) {
        $roleId = [string](Prop $assignment 'appRoleId')
        $value = $roleName[$roleId]
        if (-not $value) { $value = $roleId }
        $granted += $value
        if (-not $allowedScopes.Contains($value)) { $unexpected += $value }
      }
      $report.appPermissions = @{ status = 'read'; granted = $granted; unexpected = $unexpected }
      if ($unexpected.Count -gt 0) { $appDrift = $true; Mark-Drift }
      if ($delegatedReadable) {
        $grantFilter = [uri]::EscapeDataString("clientId eq '$spId'")
        $oauth = Get-GraphCollection "https://graph.microsoft.com/v1.0/oauth2PermissionGrants?`$filter=$grantFilter"
        $delegated = @()
        $delegatedDrift = @()
        foreach ($grant in $oauth) { $delegated += [string](Prop $grant 'scope') }
        foreach ($scopeText in $delegated) {
          foreach ($scope in ($scopeText -split '\s+' | Where-Object { $_ })) {
            if (-not $allowedScopes.Contains($scope)) { $delegatedDrift += $scope }
          }
        }
        $report.delegatedGrants = @{ status = 'read'; scopes = $delegated; unexpected = $delegatedDrift }
        if ($delegatedDrift.Count -gt 0) { $appDrift = $true; Mark-Drift }
      } else {
        $report.delegatedGrants = @{ status = 'unreadable'; missingScope = 'DelegatedPermissionGrant.Read.All' }
        $appDrift = $true
        Mark-Drift
      }
    }
  }
}

if ($Apply -and $appDrift) {
  $report.blocked = $true
  Write-Host 'Apply refused: application permissions are unreadable or outside the baseline and its exceptions. No site was changed.'
}

foreach ($site in $sites) {
  $name = [string](Prop $site 'name')
  $path = [string](Prop $site 'path')
  $desired = ([string](Prop $site 'role')).ToLowerInvariant()
  $row = [ordered]@{ name = $name; path = $path; desired = $desired; status = 'unread'; action = 'none' }
  try {
    # A trailing colon keeps a later query string from being read as part of the path.
    $resolved = Invoke-Graph GET "https://graph.microsoft.com/v1.0/sites/${hostName}:${path}:?`$select=id"
    $siteId = [string](Prop $resolved 'id')
    if ($siteId -notmatch $SiteIdRe) { throw "refusing site id that is not hostname,collection,web" }
    $row.siteId = $siteId
    $permissions = Get-GraphCollection "https://graph.microsoft.com/v1.0/sites/$siteId/permissions"
    $hits = @(Find-AppPermissions $permissions $appId)
    if ($hits.Count -gt 1) {
      $row.status = 'ambiguous'
      $row.permissionIds = @($hits | ForEach-Object { [string](Prop $_ 'id') })
    } elseif ($hits.Count -eq 0) {
      $row.status = 'missing'
      $row.actual = @()
      if ($Apply -and -not $report.blocked) {
        $created = Invoke-Graph POST "https://graph.microsoft.com/v1.0/sites/$siteId/permissions" @{
          roles = @($desired)
          grantedToIdentities = @(@{ application = @{ id = $appId; displayName = $displayName } })
        }
        $row.action = 'created'
        $row.permissionId = [string](Prop $created 'id')
        $row.actual = Get-Roles $created
        $row.status = 'in-sync'
      } else {
        $row.action = $(if ($Apply) { 'blocked' } else { 'would-create' })
      }
    } else {
      $hit = $hits[0]
      $permId = [string](Prop $hit 'id')
      $actual = @(Get-Roles $hit)
      $row.permissionId = $permId
      $row.actual = $actual
      if (Test-SiteRoleAllowed $exceptions $name $actual $desired) {
        $row.status = 'in-sync'
        $row.action = 'none'
      } elseif ($actual.Count -eq 1 -and $actual[0] -eq 'read' -and $desired -eq 'write') {
        $row.status = 'read'
        if ($permId -notmatch $PermIdRe) { throw 'refusing permission id with unexpected characters' }
        if ($Apply -and -not $report.blocked) {
          $patched = Invoke-Graph PATCH "https://graph.microsoft.com/v1.0/sites/$siteId/permissions/$permId" @{ roles = @('write') }
          $row.action = 'patched'
          $row.actual = Get-Roles $patched
          $row.status = 'in-sync'
        } else {
          $row.action = $(if ($Apply) { 'blocked' } else { 'would-patch' })
        }
      } else {
        $row.status = 'role-drift'
        $row.action = 'none'
      }
    }
  } catch {
    $row.status = 'error'
    $row.error = Graph-ErrorCode $_
    $row.action = 'none'
  }
  if ($row.status -ne 'in-sync') { Mark-Drift }
  $report.sites += $row
}

$counts = @{}
foreach ($row in $report.sites) {
  $st = [string] $row.status
  if (-not $counts.ContainsKey($st)) { $counts[$st] = 0 }
  $counts[$st]++
}
$parts = @()
foreach ($k in ($counts.Keys | Sort-Object)) { $parts += "$k=$($counts[$k])" }
Write-Host ("Sites " + $report.sites.Count + $(if ($parts.Count) { ' ' + ($parts -join ' ') } else { '' }))

$json = $report | ConvertTo-Json -Depth 8
if ($Report) {
  Set-Content -LiteralPath $Report -Value $json -Encoding utf8
  Write-Host "Wrote the report to disk. It contains identifiers. Do not commit it or paste it into a log."
} else {
  Write-Host 'Pass -Report to keep the full JSON on this machine. It is not printed here.'
}
$summary = [ordered]@{
  spoke         = $spoke
  mode          = $(if ($Check) { 'check' } else { 'apply' })
  secret        = $secretName
  secretVersion = $(if ($secretVersion) { $secretVersion } else { $null })
  drift         = [bool] $report.drift
  blocked       = [bool] $report.blocked
  sites         = @($report.sites).Count
}
Write-Output ($summary | ConvertTo-Json -Compress)
if ($report.drift) { exit 1 }
exit 0
