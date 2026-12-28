#!/usr/bin/env bash
# cloud.provider (plan unit A1) selects the ExternalSecret prefix allow-list: slug-prefixed Secret Manager names on
# gcp, in-vault names (tenant--, int--) on azure; an explicit allowedPrefixes list wins over both.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render > "$out"
assert_grep '"tenant--\{slug\}--"' "$out" "gcp default keeps the slug prefix"
render --set cloud.provider=azure > "$out"
assert_grep '\["tenant--","int--"\]' "$out" "azure default is the in-vault prefixes"
assert_not_grep '\{slug\}--' "$out" "no slug-prefixed names on azure"
render --set cloud.provider=azure --set 'admission.externalSecrets.allowedPrefixes[0]=custom--{slug}--' > "$out"
assert_grep '\["custom--\{slug\}--"\]' "$out" "explicit allowedPrefixes override the provider default"
if render --set cloud.provider=other >/dev/null 2>&1; then fail "unknown provider should fail"; fi
pass
