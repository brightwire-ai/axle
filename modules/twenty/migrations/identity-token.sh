# shellcheck shell=bash
# Axle identity provider for shell hooks (plan unit A2). Source this file; do not execute it.
#
#   axle_identity_token [scope]   prints one access token on stdout, nothing else
#
# AXLE_CLOUD_PROVIDER selects the provider (default gcp):
#   gcp    the pod's Workload Identity through the metadata server
#          (AXLE_METADATA_TOKEN_URL overrides the endpoint; scope is ignored)
#   azure  Entra Workload Identity: client_credentials with the projected token in
#          AZURE_FEDERATED_TOKEN_FILE as the client assertion, POSTed to
#          <AZURE_AUTHORITY_HOST>/<AZURE_TENANT_ID>/oauth2/v2.0/token for the scope
#
# scope is one of objects | secrets | graph | management | foundry (mapped below) or a
# full Azure scope string. curl only; the token is parsed with sed, never written to disk
# or argv, and every error goes to stderr with the status, never the body.
#
# The copies under modules/*/chart/files, modules/*/migrations, modules/*/sync and
# charts/axle-hub/files/chat are byte-identical to tools/identity/identity-token.sh
# (tools/identity/test.sh checks); edit the original and copy.

axle_identity_scope() {
  case "${1:-objects}" in
    objects) printf '%s' 'https://storage.azure.com/.default' ;;
    secrets) printf '%s' 'https://vault.azure.net/.default' ;;
    graph) printf '%s' 'https://graph.microsoft.com/.default' ;;
    management) printf '%s' 'https://management.azure.com/.default' ;;
    foundry) printf '%s' 'https://cognitiveservices.azure.com/.default' ;;
    *) printf '%s' "$1" ;;
  esac
}

axle_identity_token() {
  local provider scope body url tok
  provider="${AXLE_CLOUD_PROVIDER:-gcp}"
  case "$provider" in
    gcp)
      url="${AXLE_METADATA_TOKEN_URL:-http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token}"
      body=$(curl -fsS --max-time "${AXLE_IDENTITY_TIMEOUT:-15}" -H 'Metadata-Flavor: Google' "$url") \
        || { echo "identity: metadata token request failed" >&2; return 1; }
      ;;
    azure)
      : "${AZURE_TENANT_ID:?identity: AZURE_TENANT_ID is required on azure}"
      : "${AZURE_CLIENT_ID:?identity: AZURE_CLIENT_ID is required on azure}"
      : "${AZURE_FEDERATED_TOKEN_FILE:?identity: AZURE_FEDERATED_TOKEN_FILE is required on azure}"
      [ -r "$AZURE_FEDERATED_TOKEN_FILE" ] || { echo "identity: cannot read AZURE_FEDERATED_TOKEN_FILE" >&2; return 1; }
      scope=$(axle_identity_scope "${1:-objects}")
      scope=${scope//:/%3A}; scope=${scope//\//%2F}
      url="${AZURE_AUTHORITY_HOST:-https://login.microsoftonline.com}"
      url="${url%/}/${AZURE_TENANT_ID}/oauth2/v2.0/token"
      # The assertion (a JWT: base64url, no reserved characters) travels on stdin, not argv.
      body=$(printf 'client_id=%s&scope=%s&grant_type=client_credentials&client_assertion_type=urn%%3Aietf%%3Aparams%%3Aoauth%%3Aclient-assertion-type%%3Ajwt-bearer&client_assertion=%s' \
          "$AZURE_CLIENT_ID" "$scope" "$(tr -d '\n\r' < "$AZURE_FEDERATED_TOKEN_FILE")" \
        | curl -fsS --max-time "${AXLE_IDENTITY_TIMEOUT:-15}" -H 'Content-Type: application/x-www-form-urlencoded' --data-binary @- "$url") \
        || { echo "identity: entra token request failed" >&2; return 1; }
      ;;
    *) echo "identity: unknown AXLE_CLOUD_PROVIDER '$provider'" >&2; return 1 ;;
  esac
  tok=$(printf '%s' "$body" | tr -d '\n' | sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p')
  [ -n "$tok" ] || { echo "identity: no access_token in the $provider token response" >&2; return 1; }
  printf '%s' "$tok"
}
