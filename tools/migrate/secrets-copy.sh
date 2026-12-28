#!/usr/bin/env bash
# secrets-copy.sh <slug> [--execute] [--map <tsv>] [--from-overlay] [--provider gcp|azure] [--exclude <ERE>]...
#
# Copies legacy Secret Manager versions into the Axle project under the mapped Axle names
# (`tenant--<slug>--*`, `int--<server>--<slug>--*`). Operator-run. The mapping is the TSV written by
# convert-overlay.py (${MIGRATE_HOME}/<slug>/converted/secrets-map.tsv): legacy name, Axle name, why.
# Rows whose legacy column starts with "<legacy:" are bot tokens that only exist inside the legacy
# overlay file; --from-overlay extracts them from the exported accounts.local.json5 (the value moves
# node -> pipe -> gcloud, never through the terminal).
#
# Never prints a value: values move through pipes; the log shows names and 16-hex-char digests of
# the sha256 only. Idempotent: an Axle secret that already holds the same value gets no new version.
# Without --execute the tool prints the plan.
#
# --provider azure (default $AXLE_CLOUD_PROVIDER; plan unit A12): a cross-cloud move of an Axle spoke. The SOURCE
# is the Axle Secret Manager (SOURCE_CLOUDSDK_CONFIG, SOURCE_PROJECT) and the target the tenant's Key Vault under
# the plan unit A1 names (AXLE_AZURE_PREFIX; lib/common.sh kv_*). Only the carried-over integration credentials are
# copied, under the same logical name: int--<server>--<slug>--<KEY>, tenant--<slug>--TENANT_MSTEAMS_* and
# tenant--<slug>--TWENTY_MICROSOFT_*. Everything else is re-minted (mint-tenant-secrets.sh --provider azure).
# The value moves gcloud -> 0600 temp file -> az keyvault secret set --file, and the file is removed at once; a
# vault secret that already holds the same value (sha256) gets no new version.
# --exclude <ERE> (repeatable, azure): leave out the names matching it, for credentials the target owns itself
# (a Terraform-created Teams bot: '--TENANT_MSTEAMS_') or of modules the target does not run ('^int--mattermost--').
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
EXECUTE=0; MAP=""; FROM_OVERLAY=0; EXCLUDE=()
while [ $# -gt 0 ]; do case "$1" in
  --execute) EXECUTE=1; shift ;;
  --map) MAP="$2"; shift 2 ;;
  --from-overlay) FROM_OVERLAY=1; shift ;;
  --exclude) EXCLUDE+=("$2"); shift 2 ;;
  --provider) set_provider "$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
if [ "$PROVIDER" = azure ]; then
  need gcloud az sha256sum python3
  [ -n "$SOURCE_PROJECT" ] || SOURCE_PROJECT=$(src gcloud config get-value project 2>/dev/null || true)
  [ -n "$SOURCE_PROJECT" ] || die "source project unknown (SOURCE_PROJECT or the source gcloud profile)"
  kv_locate "tenant--$SLUG--TENANT_MSTEAMS_APP_ID"   # fails early without AXLE_AZURE_PREFIX
  step "secrets copy for '$SLUG': Secret Manager $SOURCE_PROJECT -> Key Vault $KV_VAULT ($([ $EXECUTE = 1 ] && echo EXECUTE || echo PLAN ONLY))"
  names=$(src gcloud secrets list --project "$SOURCE_PROJECT" --format='value(name)' --filter="name~--$SLUG--" 2>/dev/null \
    | sed 's#.*/##' | grep -E "^(int--[a-z][a-z0-9-]{1,25}--$SLUG--[A-Z][A-Z0-9_]{1,63}|tenant--$SLUG--(TENANT_MSTEAMS|TWENTY_MICROSOFT)_[A-Z0-9_]+)$" | sort -u || true)
  for x in ${EXCLUDE[@]+"${EXCLUDE[@]}"}; do
    while read -r n; do [ -n "$n" ] && log "EXCLUDED $n (--exclude '$x')"; done < <(grep -E -- "$x" <<<"$names" || true)
    names=$(grep -v -E -- "$x" <<<"$names" || true)
  done
  [ -n "$names" ] || { warn "no carried-over integration secrets for $SLUG in $SOURCE_PROJECT"; exit 0; }
  T=$(mktemp -d); chmod 700 "$T"; trap 'rm -rf "$T"' EXIT
  ok=0; same=0; failed=0
  while read -r n; do
    kv_locate "$n"
    if [ $EXECUTE != 1 ]; then log "PLAN  $n -> $KV_VAULT/$KV_NAME"; ok=$((ok+1)); continue; fi
    # gcloud's own ERROR lines never carry the value; the value goes to the 0600 file only
    if ! src gcloud secrets versions access latest --project "$SOURCE_PROJECT" --secret "$n" > "$T/v" 2>/dev/null; then
      warn "cannot read $n in $SOURCE_PROJECT (no enabled version?)"; failed=$((failed+1)); rm -f "$T/v"; continue; fi
    a=$(sha256sum < "$T/v" | cut -c1-16)
    b=$(kv_read "$n" 2>/dev/null | python3 -c 'import sys; s=sys.stdin.read(); sys.stdout.write(s[:-1] if s.endswith("\n") else s)' | sha256sum | cut -c1-16 || true)
    if kv_exists "$n" && [ "$a" = "$b" ]; then log "OK    $KV_VAULT/$KV_NAME already holds $n (digest $a)"; same=$((same+1)); rm -f "$T/v"; continue; fi
    kv_set_file "$n" "$T/v" "axle-managed-by=migration,axle-tenant=$SLUG"; rm -f "$T/v"
    log "COPIED $n -> $KV_VAULT/$KV_NAME (digest $a)"; ok=$((ok+1))
  done <<<"$names"
  log "done: copied $ok, unchanged $same, failed $failed (Key Vault $KV_VAULT)"
  [ "$failed" = 0 ]; exit
fi
need gcloud node sha256sum
MAP="${MAP:-$WORK/converted/secrets-map.tsv}"
[ -f "$MAP" ] || die "no secrets map at $MAP (run convert-overlay.py first)"
step "secrets copy for '$SLUG' from $MAP ($([ $EXECUTE = 1 ] && echo EXECUTE || echo PLAN ONLY))"
[ -n "$(axle_project)" ] || die "Axle project unknown (AXLE_PROJECT or the axle gcloud profile)"

ok=0; skipped=0
while IFS=$'\t' read -r src dst why; do
  [ -z "$src" ] && continue; case "$src" in \#*) continue ;; esac
  if [[ "$src" == "<legacy:"* ]]; then
    acc=$(sed -E 's/^<legacy: token of account ([^ ]+).*/\1/' <<<"$src")
    ov="$(latest_dir state)/tree/accounts.local.json5"
    if [ "$FROM_OVERLAY" != 1 ]; then log "PLAN  $dst <- overlay account '$acc' (needs --from-overlay)"; skipped=$((skipped+1)); continue; fi
    [ -f "$ov" ] || { warn "no exported overlay at $ov"; continue; }
    if [ $EXECUTE = 1 ]; then
      if ! sm_exists axle "$dst"; then axle gcloud secrets create "$dst" --replication-policy=automatic --labels="axle-managed-by=migration,axle-tenant=$SLUG" >/dev/null; log "created $dst"; fi
      have=$(axle gcloud secrets versions access latest --secret "$dst" 2>/dev/null | sha256sum | cut -c1-16 || true)
      want=$(json5_to_json "$ov" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s)[process.argv[1]];process.stdout.write(String((a&&(a.botToken||a.token||a.accessToken))||""))})' "$acc" | sha256sum | cut -c1-16)
      if [ "$have" = "$want" ]; then log "OK    $dst already holds the overlay token for '$acc'"; else
        json5_to_json "$ov" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s)[process.argv[1]];process.stdout.write(String((a&&(a.botToken||a.token||a.accessToken))||""))})' "$acc" \
          | axle gcloud secrets versions add "$dst" --data-file=- >/dev/null && log "COPIED $dst <- overlay account '$acc' (digest $want)"; fi
      ok=$((ok+1))
    else log "PLAN  $dst <- overlay account '$acc' ($why)"; fi
    continue
  fi
  if [ $EXECUTE = 1 ]; then
    if sm_copy "$src" "$dst"; then ok=$((ok+1)); else skipped=$((skipped+1)); fi
  else
    if sm_exists legacy "$src"; then log "PLAN  $src -> $dst ($why)"; else log "PLAN  $src -> $dst : legacy secret missing, will skip"; fi
  fi
done < "$MAP"
log "done: copied/verified $ok, skipped $skipped"
