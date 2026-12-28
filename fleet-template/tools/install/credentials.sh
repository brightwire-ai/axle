#!/usr/bin/env bash
# Kubeconfig for the hub cluster as the signed-in Azure identity (the install workflow's installer, after azure/login):
# az aks get-credentials (Azure Kubernetes Service Cluster User Role) and kubelogin's azurecli mode (Entra token from
# the az login; AKS has local accounts off). Then checks the identity is a cluster admin (RBAC Cluster Admin).
. "$(dirname "$0")/lib.sh"
need python3
KUBELOGIN="${KUBELOGIN:-kubelogin}"
rg=$(meta resourceGroup) cluster=$(meta clusterName)
"$AZ" aks get-credentials --resource-group "$rg" --name "$cluster" --file "$KUBECONFIG" --overwrite-existing > /dev/null ||
  die "az aks get-credentials $rg/$cluster failed (the installer needs Azure Kubernetes Service Cluster User Role)"
"$KUBELOGIN" convert-kubeconfig -l azurecli --kubeconfig "$KUBECONFIG" ||
  die "kubelogin convert-kubeconfig failed"
# Right after access.sh changes the API allowlist the API server can refuse connections for a minute or two (U17):
# retry, and report kubectl's own answer rather than calling every failure "not a cluster admin".
for i in $(seq "${CREDENTIALS_TRIES:-12}"); do
  ans=$("$KUBECTL" auth can-i '*' '*' --all-namespaces 2>&1) && break
  [ "$ans" = no ] && break
  sleep "${CREDENTIALS_SLEEP:-10}"
done
[ "$ans" = yes ] || {
  [ "$ans" = no ] && die "the signed-in identity is not a cluster admin on $cluster (Azure Kubernetes Service RBAC Cluster Admin)"
  die "cannot ask $cluster whether the signed-in identity is a cluster admin: ${ans:0:300}"
}
log "kubeconfig for $rg/$cluster in $KUBECONFIG (cluster admin)"
