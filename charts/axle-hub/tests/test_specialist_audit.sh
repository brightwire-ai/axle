#!/usr/bin/env bash
# Metadata audit is opt-in, uses file-mounted service credentials, and never flips passthrough.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
render --set controlApi.enabled=true --set controlApi.db.host=example-db --set governedGateway.enabled=true > "$out"
assert_not_grep 'AUDIT_SINK_URL|SPECIALIST_AUDIT_SINK_URL|SPECIALIST_AUDIT_TOKEN_FILE|GATEWAY_AUDIT_TOKEN_FILE' "$out" 'audit disabled by default'
render --set controlApi.enabled=true --set controlApi.db.host=example-db --set governedGateway.enabled=true \
  --set controlApi.gatewayAudit.enabled=true --set controlApi.gatewayAudit.tokenSecret=example-gateway-audit \
  --set governedGateway.auditSinkUrl=http://legacy.example/custom/audit \
  --set governedGateway.specialistAudit.enabled=true --set governedGateway.specialistAudit.url=http://control-api:8080/api/specialist-audit --set governedGateway.specialistAudit.tokenSecret=example-gateway-audit > "$out"
assert_grep 'http://legacy.example/custom/audit' "$out" 'both sinks can coexist'
assert_grep 'name: SPECIALIST_AUDIT_TOKEN_FILE' "$out" 'gateway file auth'
assert_grep 'name: GATEWAY_AUDIT_TOKEN_FILE' "$out" 'ingest service principal file'
assert_grep '/api/specialist-audit' "$out" 'dedicated endpoint'
assert_grep 'secretName: example-gateway-audit' "$out" 'optional secret references'
assert_not_grep 'actorPassthrough.*true' "$out" 'no passthrough enable'
if render --set governedGateway.enabled=true --set governedGateway.specialistAudit.enabled=true --set governedGateway.specialistAudit.url=http://control-api:8080/api/specialist-audit > "$out" 2>&1; then fail 'URL without dedicated secret must fail'; fi
if render --set controlApi.enabled=true --set controlApi.db.host=example-db --set controlApi.gatewayAudit.enabled=true > "$out" 2>&1; then fail 'ingest enabled without secret must fail'; fi
if render --set governedGateway.enabled=true --set governedGateway.specialistAudit.enabled=true --set governedGateway.specialistAudit.url=http://control-api:8080/api/specialist-audit --set governedGateway.specialistAudit.tokenSecret=control-api-hub-token > "$out" 2>&1; then fail 'hub secret reuse must fail'; fi
if render --set controlApi.gatewayAudit.unexpected=true > "$out" 2>&1; then fail 'unknown schema key must fail'; fi
# Existing generic URL remains sufficient and independent; no new token/path requirement.
render --set governedGateway.enabled=true --set governedGateway.auditSinkUrl=http://legacy.example/custom/audit > "$out"
assert_grep 'name: AUDIT_SINK_URL' "$out" 'legacy generic URL still rendered'
assert_grep 'http://legacy.example/custom/audit' "$out" 'legacy arbitrary endpoint preserved'
assert_not_grep 'SPECIALIST_AUDIT|AUDIT_SINK_TOKEN_FILE|specialist-audit-token' "$out" 'no specialist side effects for generic sink'
pass
