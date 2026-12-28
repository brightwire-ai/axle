#!/usr/bin/env bash
# access.sh open [registry]|close  Let this runner reach the installation's Key Vaults and container registry for one
# run, and check that it can reach the AKS API. `open registry` (the adopt-release workflow) opens the registry only. The vaults deny every address but the nodes subnet and Terraform operator_ip_ranges, and a
# GitHub-hosted runner has no fixed address (static runner addresses need GitHub Enterprise Cloud), so `open` adds
# this runner's public IPv4 address to each vault's firewall and `close` (an always() step) removes it again. Only the
# rules `open` added are removed: an address that was already allowed (a workstation in operator_ip_ranges) stays.
# The installer identity holds Key Vault Contributor on these vaults for this (modules/identities, installer_vaults).
#
# With api_server_authorized_ip_ranges set, `open` also adds the runner's /32 to the AKS API allowlist and `close`
# removes that entry again (an AKS update takes a few minutes each way); the installer holds the custom role
# axle-<prefix>-installer-aks-access for it (modules/identities). ACCESS_AKS=0 stops instead of updating the cluster.
#
# A Premium registry with operator_ip_ranges denies every other address too (EC, C1): `open` adds the runner's address
# to the registry firewall when its default action is Deny and `close` removes it; the installer and release-importer
# hold axle-<prefix>-registry-network on the registry for it (modules/identities). An open registry is left alone.
# State: $RUN/access.state.
. "$(dirname "$0")/lib.sh"
need python3
mode="${1:-}" scope="${2:-all}"
[ "$scope" = all ] || [ "$scope" = registry ] || die "usage: access.sh open [registry]|close"
state="$RUN/access.state"

vaults() { # platform, admin, then every tenant vault named by spokes/<slug>/values.yaml secrets.azure.vaultUrl
  meta platformVault; meta adminVault
  python3 - "$FLEET" "$AXLE/tools/fleet" <<'PY'
import pathlib, re, sys
sys.path.insert(0, sys.argv[2])
from fleetlib import yamlio
for p in sorted(pathlib.Path(sys.argv[1], "spokes").glob("*/values.yaml")):
    url = (((yamlio.load_file(p) or {}).get("secrets") or {}).get("azure") or {}).get("vaultUrl") or ""
    m = re.fullmatch(r"https://([a-z0-9-]{3,24})\.vault\.azure\.net/?", url)
    if m:
        print(m.group(1))
PY
}

registry() { # $1 = this runner's address
  local ip="$1" acr default have ok
  acr=$(meta acrLoginServer); acr="${acr%%.*}"
  [ -n "$acr" ] || die ".axle-fleet.yaml has no acrLoginServer"
  default=$("$AZ" acr show --name "$acr" --query "networkRuleSet.defaultAction" -o tsv 2> /dev/null) ||
    die "az acr show $acr failed (the identity needs axle-<prefix>-registry-network on it: Terraform modules/identities, then apply)"
  if [ "$default" != Deny ]; then
    log "registry $acr accepts every address; nothing to open"
    return 0
  fi
  have=$("$AZ" acr show --name "$acr" --query "networkRuleSet.ipRules[].ipAddressOrRange" -o tsv 2> /dev/null)
  if printf '%s\n' "$have" | grep -qxE "$ip(/32)?"; then
    log "registry $acr already allows $ip"
  else
    # The registry stores a single address without /32; add and remove it in that form.
    "$AZ" acr network-rule add --name "$acr" --ip-address "$ip" -o none > /dev/null ||
      die "az acr network-rule add $acr failed (the identity needs axle-<prefix>-registry-network on it: Terraform modules/identities, then apply)"
    echo "acr $acr" >> "$state"
    log "registry $acr allows $ip for this run"
  fi
  ok=0
  for _ in $(seq "${ACCESS_TRIES:-12}"); do
    if "$AZ" acr repository list --name "$acr" --top 1 -o none > /dev/null 2>&1; then ok=1; break; fi
    sleep "${ACCESS_SLEEP:-10}"
  done
  [ "$ok" = 1 ] || die "registry $acr still refuses this runner ($ip) after the firewall change"
  log "runner $ip reaches registry $acr"
}

case "$mode" in
open)
  ip=$(curl -fsS --retry 3 https://api.ipify.org) || die "cannot read this runner's public address (https://api.ipify.org)"
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "this runner's public address is not IPv4: $ip"
  mkdir -p "$RUN"; : > "$state"; echo "ip $ip" >> "$state"
  if [ "$scope" = registry ]; then
    registry "$ip"
    exit 0
  fi
  rg=$(meta resourceGroup) cluster=$(meta clusterName)
  ranges=$("$AZ" aks show --resource-group "$rg" --name "$cluster" --query "apiServerAccessProfile.authorizedIpRanges" -o tsv 2> /dev/null | tr '\t\n' '  ')
  # shellcheck disable=SC2086  # whitespace-separated CIDRs passed as separate argv
  if [ -n "${ranges// /}" ] && ! python3 - "$ip" $ranges <<'PY'
import ipaddress, sys
ip = ipaddress.ip_address(sys.argv[1])
sys.exit(0 if any(ip in ipaddress.ip_network(c, strict=False) for c in sys.argv[2:]) else 1)
PY
  then
    [ "${ACCESS_AKS:-1}" != 0 ] ||
      die "the AKS API of $cluster allows only: $ranges. This runner is $ip (ACCESS_AKS=0: not added)"
    # shellcheck disable=SC2086  # whitespace-separated CIDRs passed as separate argv
    list=$(printf '%s,' $ranges "$ip/32"); list=${list%,}
    log "adding $ip/32 to the AKS API allowlist of $cluster (a few minutes)"
    "$AZ" aks update --resource-group "$rg" --name "$cluster" --api-server-authorized-ip-ranges "$list" -o none > /dev/null ||
      die "az aks update $cluster failed (the installer needs the role axle-<prefix>-installer-aks-access: Terraform modules/identities, then apply)"
    echo "aks $ip/32" >> "$state"
  fi
  while read -r v; do
    [ -n "$v" ] || continue
    have=$("$AZ" keyvault show --name "$v" --query "properties.networkAcls.ipRules[].value" -o tsv 2> /dev/null) ||
      die "az keyvault show $v failed (the installer needs Key Vault Contributor on it: Terraform modules/identities, then apply)"
    if printf '%s\n' "$have" | grep -qxE "$ip(/32)?"; then
      log "vault $v already allows $ip"
      continue
    fi
    "$AZ" keyvault network-rule add --name "$v" --ip-address "$ip/32" -o none > /dev/null ||
      die "az keyvault network-rule add $v failed (the installer needs Key Vault Contributor on it)"
    echo "vault $v" >> "$state"
    log "vault $v allows $ip for this run"
  done < <(vaults)
  # A firewall change takes up to a minute to reach the data plane.
  while read -r v; do
    [ -n "$v" ] || continue
    ok=0
    for _ in $(seq "${ACCESS_TRIES:-12}"); do
      if "$AZ" keyvault secret list --vault-name "$v" --maxresults 1 -o none > /dev/null 2>&1; then ok=1; break; fi
      sleep "${ACCESS_SLEEP:-10}"
    done
    [ "$ok" = 1 ] || die "vault $v still refuses this runner ($ip) after the firewall change"
  done < <(vaults)
  log "runner $ip reaches every vault"
  registry "$ip"
  ;;
close)
  [ -f "$state" ] || { log "no access to remove"; exit 0; }
  ip=$(awk '$1=="ip"{print $2}' "$state") rc=0
  if grep -q '^aks ' "$state"; then
    rg=$(meta resourceGroup) cluster=$(meta clusterName)
    rest=$("$AZ" aks show --resource-group "$rg" --name "$cluster" --query "apiServerAccessProfile.authorizedIpRanges" -o tsv 2> /dev/null |
      tr '\t' '\n' | grep -vxF "$ip/32" | paste -sd, -)
    if [ -n "$rest" ] && "$AZ" aks update --resource-group "$rg" --name "$cluster" --api-server-authorized-ip-ranges "$rest" -o none > /dev/null; then
      log "AKS API of $cluster no longer allows $ip"
    else
      echo "::warning::could not remove $ip/32 from the AKS API allowlist of $cluster; the next terraform apply removes it" >&2; rc=1
    fi
  fi
  while read -r kind v; do
    [ "$kind" = vault ] || continue
    if "$AZ" keyvault network-rule remove --name "$v" --ip-address "$ip/32" -o none > /dev/null; then
      log "vault $v no longer allows $ip"
    else
      echo "::warning::could not remove $ip from vault $v; the next terraform apply removes it" >&2; rc=1
    fi
  done < "$state"
  while read -r kind v; do
    [ "$kind" = acr ] || continue
    if "$AZ" acr network-rule remove --name "$v" --ip-address "$ip" -o none > /dev/null; then
      log "registry $v no longer allows $ip"
    else
      echo "::warning::could not remove $ip from registry $v; the next terraform apply removes it" >&2; rc=1
    fi
  done < "$state"
  rm -f "$state"
  exit "$rc"
  ;;
*) die "usage: access.sh open [registry]|close" ;;
esac
