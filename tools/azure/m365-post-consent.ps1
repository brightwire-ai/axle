<#
.SYNOPSIS
  The one scripted Global Administrator step of an Axle install on Azure (plan unit A14, human step 5).

.DESCRIPTION
  Applies the Microsoft 365 settings that Terraform (terraform/azure/modules/entra) cannot reach:

    1. Exchange Application RBAC for each site-forms mail app: an Exchange service principal pointer, a
       management scope on the listed mailboxes and the "Application Mail.Send" role on that scope. The mail
       apps have no Entra Mail.Send grant, so they can send as those mailboxes and no other. The same
       section scopes each spoke Graph app's "Application Mail.ReadWrite" and "Application Calendars.ReadWrite"
       to graph_mailboxes. Those roles are not an org-wide Graph grant.
    2. Sites.Selected grants: each tenant Graph app, and the hub SharePoint reader when it has sites, gets
       the listed role on each listed SharePoint site.
    3. Teams: the application access policy that lets the Graph apps read meetings, granted to the
       meeting-transcript group, and the tenant transcript API setting.

  Input is the module output, written once by the operator:

    terraform output -json m365_post_consent_inputs > m365.json

  Idempotent: every object is read first and created or corrected only when it differs. Safe to re-run
  after adding a tenant, a mailbox or a site. -WhatIf prints the changes without making them.

  Needs PowerShell 7 and the modules ExchangeOnlineManagement (3.x), Microsoft.Graph.Authentication (2.x)
  and MicrosoftTeams (6.x). Sign in as a Global Administrator (or Exchange + SharePoint + Teams
  administrators) of the customer tenant when prompted.

.PARAMETER InputPath
  JSON file from `terraform output -json m365_post_consent_inputs`.

.PARAMETER Skip
  Sections to leave out: Exchange, SharePoint, Teams.

.EXAMPLE
  ./m365-post-consent.ps1 -InputPath ./m365.json -WhatIf
  ./m365-post-consent.ps1 -InputPath ./m365.json
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)]
  [string] $InputPath,

  [ValidateSet('Exchange', 'SharePoint', 'Teams')]
  [string[]] $Skip = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$cfg = Get-Content -Raw -Path $InputPath | ConvertFrom-Json
if (-not $cfg.tenantId) { throw "$InputPath has no tenantId; pass the output of 'terraform output -json m365_post_consent_inputs'." }

$mailApps = @($cfg.mailApps | Where-Object { $_ })
$graphMailboxApps = @()
if ($cfg.PSObject.Properties.Name -contains 'graphMailboxApps') {
  $graphMailboxApps = @($cfg.graphMailboxApps | Where-Object { $_ })
}
$siteGrants = @($cfg.siteGrants | Where-Object { $_ })
$transcripts = $cfg.meetingTranscripts

function Assert-Module([string] $Name) {
  if (-not (Get-Module -ListAvailable -Name $Name)) {
    throw "PowerShell module $Name is missing: Install-Module $Name -Scope CurrentUser"
  }
  Import-Module $Name -ErrorAction Stop | Out-Null
}

# --- 1. Exchange Application RBAC (mail apps) -------------------------------------------

function Set-ScopedRole {
  param(
    [string] $AppObjectId,
    [string] $ScopeName,
    [string] $AssignmentName,
    [string] $RoleName
  )
  $ra = Get-ManagementRoleAssignment -Identity $AssignmentName -ErrorAction SilentlyContinue
  if (-not $ra) {
    if ($PSCmdlet.ShouldProcess($AssignmentName, "New-ManagementRoleAssignment $RoleName on $ScopeName")) {
      New-ManagementRoleAssignment -Name $AssignmentName -App $AppObjectId -Role $RoleName -CustomResourceScope $ScopeName | Out-Null
    }
  }
  elseif ($ra.CustomResourceScope -ne $ScopeName) {
    if ($PSCmdlet.ShouldProcess($AssignmentName, "Set-ManagementRoleAssignment scope $ScopeName")) {
      Set-ManagementRoleAssignment -Identity $AssignmentName -CustomResourceScope $ScopeName
    }
  }
}

function Set-MailboxScope {
  param(
    [string] $ScopeName,
    [string[]] $Mailboxes
  )
  $filter = ($Mailboxes | ForEach-Object { "PrimarySmtpAddress -eq '$_'" }) -join ' -or '
  $scope = Get-ManagementScope -Identity $ScopeName -ErrorAction SilentlyContinue
  if (-not $scope) {
    if ($PSCmdlet.ShouldProcess($ScopeName, "New-ManagementScope ($filter)")) {
      New-ManagementScope -Name $ScopeName -RecipientRestrictionFilter $filter | Out-Null
    }
  }
  else {
    $current = @([regex]::Matches([string] $scope.RecipientFilter, "PrimarySmtpAddress -eq '([^']+)'") |
        ForEach-Object { $_.Groups[1].Value.ToLowerInvariant() } | Sort-Object) -join ','
    $wanted = @($Mailboxes | ForEach-Object { $_.ToLowerInvariant() } | Sort-Object) -join ','
    if ($current -ne $wanted -and $PSCmdlet.ShouldProcess($ScopeName, "Set-ManagementScope ($filter)")) {
      Set-ManagementScope -Identity $ScopeName -RecipientRestrictionFilter $filter
    }
  }
}

function Set-MailAppRbac {
  if ($mailApps.Count -eq 0 -and $graphMailboxApps.Count -eq 0) {
    Write-Host 'Exchange: no mail apps and no Graph mailbox scopes, skipped.'
    return
  }
  Assert-Module ExchangeOnlineManagement
  Connect-ExchangeOnline -ShowBanner:$false

  foreach ($app in $mailApps) {
    $slug = $app.slug
    $mailboxes = @($app.mailboxes | Where-Object { $_ })
    if ($mailboxes.Count -eq 0) {
      Write-Warning "Exchange: mail app $slug has no mailboxes (mail_mailboxes); it cannot send until one is listed."
      continue
    }

    foreach ($mb in $mailboxes) {
      $box = Get-EXOMailbox -Identity $mb -ErrorAction SilentlyContinue
      if (-not $box) { throw "Exchange: mailbox $mb (tenant $slug) does not exist." }
      if ($box.RecipientTypeDetails -ne 'SharedMailbox') {
        Write-Warning "Exchange: $mb is $($box.RecipientTypeDetails), not a shared mailbox (site-form plan expects a shared mailbox)."
      }
    }

    # Exchange keeps its own pointer to the Entra service principal.
    $sp = Get-ServicePrincipal -Identity $app.servicePrincipalObjectId -ErrorAction SilentlyContinue
    if (-not $sp) {
      if ($PSCmdlet.ShouldProcess($app.displayName, 'New-ServicePrincipal (Exchange)')) {
        New-ServicePrincipal -AppId $app.appId -ObjectId $app.servicePrincipalObjectId -DisplayName $app.displayName | Out-Null
      }
    }

    $scopeName = "axle-mail-$slug"
    Set-MailboxScope -ScopeName $scopeName -Mailboxes $mailboxes
    Set-ScopedRole -AppObjectId $app.servicePrincipalObjectId -ScopeName $scopeName -AssignmentName "axle-mail-$slug-send" -RoleName 'Application Mail.Send'

    if (-not $WhatIfPreference) {
      foreach ($mb in $mailboxes) {
        $t = Test-ServicePrincipalAuthorization -Identity $app.servicePrincipalObjectId -Resource $mb -ErrorAction SilentlyContinue |
          Where-Object { $_.RoleName -eq 'Application Mail.Send' }
        $inScope = [bool]($t | Where-Object { $_.InScope })
        Write-Host "Exchange: $slug may send as ${mb}: $inScope (RBAC replication can take up to two hours)."
      }
    }
  }

  foreach ($app in $graphMailboxApps) {
    $slug = $app.slug
    $mailboxes = @($app.mailboxes | Where-Object { $_ })
    $roles = @($app.roles | Where-Object { $_ })
    if ($roles.Count -eq 0) { continue }
    if ($mailboxes.Count -eq 0) {
      Write-Warning "Exchange: Graph app $slug has no mailboxes (graph_mailboxes); mailbox and calendar write stay unscoped until one is listed. Do not grant Mail.ReadWrite or Calendars.ReadWrite tenant-wide."
      continue
    }
    foreach ($mb in $mailboxes) {
      $box = Get-EXOMailbox -Identity $mb -ErrorAction SilentlyContinue
      if (-not $box) { throw "Exchange: mailbox $mb (Graph app $slug) does not exist." }
    }
    $sp = Get-ServicePrincipal -Identity $app.servicePrincipalObjectId -ErrorAction SilentlyContinue
    if (-not $sp) {
      if ($PSCmdlet.ShouldProcess($app.displayName, 'New-ServicePrincipal (Exchange)')) {
        New-ServicePrincipal -AppId $app.appId -ObjectId $app.servicePrincipalObjectId -DisplayName $app.displayName | Out-Null
      }
    }
    $scopeName = "axle-graph-$slug"
    Set-MailboxScope -ScopeName $scopeName -Mailboxes $mailboxes
    foreach ($role in $roles) {
      $suffix = if ($role -eq 'Application Calendars.ReadWrite') { 'cal' } else { 'mail' }
      Set-ScopedRole -AppObjectId $app.servicePrincipalObjectId -ScopeName $scopeName -AssignmentName "axle-graph-$slug-$suffix" -RoleName $role
      if (-not $WhatIfPreference) {
        foreach ($mb in $mailboxes) {
          $t = Test-ServicePrincipalAuthorization -Identity $app.servicePrincipalObjectId -Resource $mb -ErrorAction SilentlyContinue |
            Where-Object { $_.RoleName -eq $role }
          $inScope = [bool]($t | Where-Object { $_.InScope })
          Write-Host "Exchange: $slug $role on ${mb}: $inScope (RBAC replication can take up to two hours)."
        }
      }
    }
  }

  Disconnect-ExchangeOnline -Confirm:$false | Out-Null
}

# --- 2. Sites.Selected grants (Graph apps) ----------------------------------------------

function Set-SiteGrants {
  if ($siteGrants.Count -eq 0) { Write-Host 'SharePoint: no site grants, skipped.'; return }
  Assert-Module Microsoft.Graph.Authentication
  Connect-MgGraph -TenantId $cfg.tenantId -Scopes 'Sites.FullControl.All' -NoWelcome

  foreach ($g in $siteGrants) {
    foreach ($entry in @($g.sites)) {
      $role = if ($entry.role) { $entry.role } else { 'write' }
      # "<host>:/sites/<path>" and composite site ids both work as /sites/{id}.
      $site = Invoke-MgGraphRequest -Method GET -Uri "v1.0/sites/$($entry.site)?`$select=id,webUrl"
      $perms = (Invoke-MgGraphRequest -Method GET -Uri "v1.0/sites/$($site.id)/permissions").value
      $mine = @($perms | Where-Object {
          $ids = @()
          if ($_.grantedToIdentitiesV2) { $ids += $_.grantedToIdentitiesV2 | ForEach-Object { $_.application.id } }
          if ($_.grantedToIdentities) { $ids += $_.grantedToIdentities | ForEach-Object { $_.application.id } }
          $ids -contains $g.appId
        })

      if ($mine.Count -eq 0) {
        if ($PSCmdlet.ShouldProcess($site.webUrl, "grant $role to $($g.displayName)")) {
          $body = @{
            roles               = @($role)
            grantedToIdentities = @(@{ application = @{ id = $g.appId; displayName = $g.displayName } })
          } | ConvertTo-Json -Depth 5
          Invoke-MgGraphRequest -Method POST -Uri "v1.0/sites/$($site.id)/permissions" -Body $body -ContentType 'application/json' | Out-Null
        }
      }
      elseif (@($mine[0].roles) -notcontains $role) {
        if ($PSCmdlet.ShouldProcess($site.webUrl, "set $($g.displayName) role to $role")) {
          $body = @{ roles = @($role) } | ConvertTo-Json
          Invoke-MgGraphRequest -Method PATCH -Uri "v1.0/sites/$($site.id)/permissions/$($mine[0].id)" -Body $body -ContentType 'application/json' | Out-Null
        }
      }
      else {
        Write-Host "SharePoint: $($g.displayName) already has $role on $($site.webUrl)."
      }
    }
  }

  Disconnect-MgGraph | Out-Null
}

# --- 3. Teams application access policy and transcript API ------------------------------

function Set-TeamsMeetingAccess {
  if (-not $transcripts) { Write-Host 'Teams: meeting transcripts off (meeting_transcripts_enabled = false), skipped.'; return }
  Assert-Module MicrosoftTeams
  Connect-MicrosoftTeams -TenantId $cfg.tenantId | Out-Null

  $name = $transcripts.policyName
  $appIds = @($transcripts.appIds | Where-Object { $_ })
  $policy = Get-CsApplicationAccessPolicy -Identity $name -ErrorAction SilentlyContinue
  if (-not $policy) {
    if ($PSCmdlet.ShouldProcess($name, "New-CsApplicationAccessPolicy ($($appIds -join ', '))")) {
      New-CsApplicationAccessPolicy -Identity $name -AppIds $appIds -Description 'Axle Graph apps (terraform/azure/modules/entra)' | Out-Null
    }
  }
  else {
    $missing = @($appIds | Where-Object { @($policy.AppIds) -notcontains $_ })
    if ($missing.Count -gt 0 -and $PSCmdlet.ShouldProcess($name, "add $($missing -join ', ')")) {
      Set-CsApplicationAccessPolicy -Identity $name -AppIds @{ Add = $missing }
    }
  }

  # Granted to the meeting-transcript group only, never -Global (services/mcp/ms-teams/README.md).
  $assigned = Get-CsGroupPolicyAssignment -GroupId $transcripts.groupObjectId -PolicyType ApplicationAccessPolicy -ErrorAction SilentlyContinue
  if (-not $assigned -or $assigned.PolicyName -ne $name) {
    if ($PSCmdlet.ShouldProcess($transcripts.groupObjectId, "Grant-CsApplicationAccessPolicy $name")) {
      $grant = @{ PolicyName = $name; Group = $transcripts.groupObjectId }
      if ((Get-Command Grant-CsApplicationAccessPolicy).Parameters.ContainsKey('Rank')) { $grant.Rank = 1 }
      Grant-CsApplicationAccessPolicy @grant
    }
  }

  # Tenant transcript API (Teams admin center > Meetings > Meeting settings > Transcript API access).
  $cmd = Get-Command Set-CsTeamsMeetingConfiguration -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Parameters.ContainsKey('EnableGraphTranscriptAccess')) {
    $conf = Get-CsTeamsMeetingConfiguration
    if (-not $conf.EnableGraphTranscriptAccess -and $PSCmdlet.ShouldProcess('tenant', 'EnableGraphTranscriptAccess = $true')) {
      Set-CsTeamsMeetingConfiguration -EnableGraphTranscriptAccess $true
    }
  }
  else {
    Write-Warning 'Teams: this MicrosoftTeams module cannot set the transcript API; turn on Transcript API access in the Teams admin center (Meetings > Meeting settings).'
  }

  Disconnect-MicrosoftTeams | Out-Null
}

if ($Skip -notcontains 'Exchange') { Set-MailAppRbac }
if ($Skip -notcontains 'SharePoint') { Set-SiteGrants }
if ($Skip -notcontains 'Teams') { Set-TeamsMeetingAccess }
Write-Host 'm365-post-consent: done.'
