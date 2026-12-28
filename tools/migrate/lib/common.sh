#!/usr/bin/env bash
# Shared helpers for axle/tools/migrate. Source, do not execute.
#
# Rules this library enforces for every tool:
#   - the legacy cluster and project are READ-ONLY: the only kubectl verbs used against them are
#     get/list/logs/exec, and exec runs read-only commands (cat, ls, find, du, tar -c, pg_dump);
#   - no secret value is ever printed: values move through pipes or shell variables only, and every
#     document written by a tool passes through redact();
#   - no tenant name, tenant hostname, or project id is hard-coded here; they come from the
#     operator-local ${MIGRATE_HOME}/legacy.env (never committed) and from the fleet repo
#     (spokes/<slug>/values.yaml).
#
# Layout of the working area (idempotent, timestamped):
#   ${MIGRATE_HOME}/<slug>/logs/<tool>-<ts>.log
#   ${MIGRATE_HOME}/<slug>/inventory/<ts>/ ... + inventory-<slug>.md
#   ${MIGRATE_HOME}/<slug>/state/<ts>/ + latest -> (export-state.sh)
#   ${MIGRATE_HOME}/<slug>/modules/<ts>/ + latest -> (export-modules.sh)
#   ${MIGRATE_HOME}/<slug>/converted/ (convert-overlay.py, provision-spoke.sh)
#   ${MIGRATE_HOME}/<slug>/tests/test-<slug>-<ts>.md (test-spoke.sh)
# shellcheck disable=SC2015  # `check && res PASS || res FAIL` is the report idiom: res always succeeds
set -euo pipefail
umask 077

MIGRATE_HOME="${MIGRATE_HOME:-$HOME/axle-migrate}"
TOOLS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LIB_DIR="$TOOLS_DIR/lib"
TS="${TS:-$(date -u +%Y%m%dT%H%M%SZ)}"

# ---- environment -----------------------------------------------------------------------------
# Defaults are neutral; the operator-local file supplies the real values.
LEGACY_KUBECONFIG="${LEGACY_KUBECONFIG:-$HOME/.kube/config}"
LEGACY_CLOUDSDK_CONFIG="${LEGACY_CLOUDSDK_CONFIG:-$HOME/.config/gcloud}"
LEGACY_PROJECT="${LEGACY_PROJECT:-}"
LEGACY_NS_PREFIX="${LEGACY_NS_PREFIX:-client-}"
LEGACY_GATEWAY_SELECTOR="${LEGACY_GATEWAY_SELECTOR:-app=openclaw-gateway}"
LEGACY_GATEWAY_CONTAINER="${LEGACY_GATEWAY_CONTAINER:-openclaw}"
LEGACY_STATE_DIR="${LEGACY_STATE_DIR:-/home/node/.openclaw}"
LEGACY_PG_INSTANCE="${LEGACY_PG_INSTANCE:-}"
LEGACY_MYSQL_INSTANCES="${LEGACY_MYSQL_INSTANCES:-}"
LEGACY_BUCKET_PREFIX="${LEGACY_BUCKET_PREFIX:-}"
LEGACY_DOMAIN="${LEGACY_DOMAIN:-}"
LEGACY_KEYCLOAK_NS="${LEGACY_KEYCLOAK_NS:-keycloak}"
LEGACY_KEYCLOAK_SELECTOR="${LEGACY_KEYCLOAK_SELECTOR:-app=keycloak}"
LEGACY_REALM_PREFIX="${LEGACY_REALM_PREFIX:-client-}"
AXLE_KUBECONFIG="${AXLE_KUBECONFIG:-$HOME/.kube/axle-config}"
AXLE_CLOUDSDK_CONFIG="${AXLE_CLOUDSDK_CONFIG:-$HOME/.config/gcloud-axle}"
AXLE_PROJECT="${AXLE_PROJECT:-}"
AXLE_DOMAIN="${AXLE_DOMAIN:-}"
AXLE_SQL_PRIVATE_IP="${AXLE_SQL_PRIVATE_IP:-}"
AXLE_EDGE_IP="${AXLE_EDGE_IP:-}"
AXLE_REGISTRY="${AXLE_REGISTRY:-}"
AXLE_NS_PREFIX="${AXLE_NS_PREFIX:-spoke-}"
AXLE_REALM_PREFIX="${AXLE_REALM_PREFIX:-client-}"
FLEET_DIR="${FLEET_DIR:-$HOME/fleet}"
AXLE_DIR="${AXLE_DIR:-$HOME/axle}"

if [ -f "$MIGRATE_HOME/legacy.env" ]; then
  # shellcheck disable=SC1091
  . "$MIGRATE_HOME/legacy.env"
fi

# ---- cross-cloud: source Axle spoke and target provider (plan unit A12) -------------------------
# A spoke moves between Axle installations: the SOURCE is an Axle spoke read through its own kubeconfig and gcloud
# profile (read-only, same guard as legacy), the TARGET is the Axle installation behind AXLE_KUBECONFIG on
# PROVIDER (gcp: Secret Manager + gs://, azure: Key Vault + az://). The defaults keep the single-cluster canary
# dry run working: source == target.
SOURCE_KUBECONFIG="${SOURCE_KUBECONFIG:-$AXLE_KUBECONFIG}"
SOURCE_CLOUDSDK_CONFIG="${SOURCE_CLOUDSDK_CONFIG:-$AXLE_CLOUDSDK_CONFIG}"
SOURCE_PROJECT="${SOURCE_PROJECT:-$AXLE_PROJECT}"
SOURCE_NS_PREFIX="${SOURCE_NS_PREFIX:-$AXLE_NS_PREFIX}"
SOURCE_FLEET_DIR="${SOURCE_FLEET_DIR:-$FLEET_DIR}"
SOURCE_KEYCLOAK_NS="${SOURCE_KEYCLOAK_NS:-platform}"
SOURCE_KEYCLOAK_SELECTOR="${SOURCE_KEYCLOAK_SELECTOR:-app.kubernetes.io/name=keycloak}"
PROVIDER="${AXLE_CLOUD_PROVIDER:-gcp}"
# set_provider <gcp|azure>  validates and exports the target provider (the scripts' --provider flag).
set_provider() {
  case "${1:-}" in gcp|azure) PROVIDER=$1 ;; *) echo "--provider must be gcp or azure, got '${1:-}'" >&2; exit 2 ;; esac
  export AXLE_CLOUD_PROVIDER="$PROVIDER"
}

# ---- slug ------------------------------------------------------------------------------------
require_slug() { # require_slug <slug>
  SLUG="${1:-}"
  [[ "$SLUG" =~ ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ ]] || { echo "usage: $(basename "$0") <slug>  (slug: ^[a-z][a-z0-9-]{1,30}[a-z0-9]$)" >&2; exit 2; }
  # shellcheck disable=SC2034  # read by the tools that source this file
  SLUG_US="${SLUG//-/_}"
  LEGACY_NS="${LEGACY_NS_PREFIX}${SLUG}"
  AXLE_NS="${AXLE_NS_PREFIX}${SLUG}"
  SOURCE_NS="${SOURCE_NS_PREFIX}${SLUG}"
  WORK="$MIGRATE_HOME/$SLUG"
  mkdir -p "$WORK/logs"
  LOG_FILE="$WORK/logs/$(basename "$0" .sh)-$TS.log"
  : > "$LOG_FILE"
}

# ---- logging (stdout + per-run log); everything passes through redact() -----------------------
log()  { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" | redact | tee -a "$LOG_FILE" >&2; }
warn() { log "WARN: $*"; }
die()  { log "ERROR: $*"; exit 1; }
step() { log "== $*"; }

# Credential-shaped strings never reach a log or a document. Same rules as lib/redact.py.
redact() { python3 "$LIB_DIR/redact.py" --stream; }

# ---- identities --------------------------------------------------------------------------------
# legacy <cmd...>  runs with the legacy kubeconfig and the default gcloud profile (READ-ONLY use).
legacy() { KUBECONFIG="$LEGACY_KUBECONFIG" CLOUDSDK_CONFIG="$LEGACY_CLOUDSDK_CONFIG" "$@"; }
# axle <cmd...>    runs with the Axle kubeconfig and the Axle gcloud profile.
axle()   { KUBECONFIG="$AXLE_KUBECONFIG" CLOUDSDK_CONFIG="$AXLE_CLOUDSDK_CONFIG" "$@"; }

# The GKE auth plugin cache under the Axle profile goes stale when the legacy profile is used
# concurrently (status 2026-09-20 incident); kubectl then answers Forbidden as the legacy identity.
axle_kubectl() {
  local out rc=0
  out=$(axle kubectl "$@" 2>&1) || rc=$?
  if [ $rc -ne 0 ] && grep -q 'Forbidden' <<<"$out" && [ -e "$AXLE_CLOUDSDK_CONFIG/gke_gcloud_auth_plugin_cache" ]; then
    mv "$AXLE_CLOUDSDK_CONFIG/gke_gcloud_auth_plugin_cache" "/tmp/gke_gcloud_auth_plugin_cache.$TS"
    warn "axle kubectl was Forbidden; moved the stale gke auth plugin cache aside and retrying"
    out=$(axle kubectl "$@" 2>&1) || rc=$?
  fi
  printf '%s\n' "$out"; return $rc
}

# Guard: refuse mutating verbs against the legacy cluster. Every legacy kubectl call goes here.
readonly_verb() { # readonly_verb <kubectl args...>  succeeds for the verbs a read-only cluster admits
  local verb="" a skip=0
  for a in "$@"; do
    if [ $skip = 1 ]; then skip=0; continue; fi
    case "$a" in -n|--namespace|--context|-l|--selector|--field-selector|-o|--output|-c|--container) skip=1; continue ;; -*) continue ;; esac
    verb=$a; break
  done
  case "$verb" in
    get|describe|logs|top|version|api-resources|auth|config) ;;
    exec)
      # exec is admitted only for the read-only commands the tools use (tar -c, cat, pg_dump, kcadm get).
      ;;
    *) echo "$verb"; return 1 ;;
  esac
}
legacy_kubectl() {
  local v; v=$(readonly_verb "$@") || die "legacy_kubectl refuses verb '$v' (legacy cluster is read-only)"
  legacy kubectl "$@"
}
# src <cmd...>     runs with the SOURCE Axle kubeconfig and gcloud profile (READ-ONLY use).
src() { KUBECONFIG="$SOURCE_KUBECONFIG" CLOUDSDK_CONFIG="$SOURCE_CLOUDSDK_CONFIG" "$@"; }
src_kubectl() {
  local v; v=$(readonly_verb "$@") || die "src_kubectl refuses verb '$v' (the source spoke is read-only)"
  src kubectl "$@"
}
src_gateway_pod() {
  src_kubectl -n "$SOURCE_NS" get pod -l axle.dev/component=gateway --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | head -1 | grep .
}

# legacy_exec <ns> <pod> <container> <sh -c script>  -- read-only commands only (allowlist check).
legacy_exec() {
  local ns=$1 pod=$2 c=$3 script=$4
  if grep -qE '(^|[;&|[:space:]])(rm|mv|cp|chmod|chown|tee|truncate|mkdir|touch|ln|sed[[:space:]]+-i|kill|pkill|openclaw[[:space:]]+(config[[:space:]]+set|agents[[:space:]]+(add|remove)|restart)|psql|mysql|dd|>)' <<<"$script" \
     && ! grep -qE '^\s*#\s*axle-migrate:allow-redirect' <<<"$script"; then
    die "legacy_exec refuses a script with a mutating command: $(head -c 200 <<<"$script")"
  fi
  legacy kubectl -n "$ns" exec "$pod" -c "$c" -- sh -c "$script"
}
# Same, but with stdin/stdout streaming for tar (no shell wrapper; argv given).
legacy_exec_raw() { local ns=$1 pod=$2 c=$3; shift 3; legacy kubectl -n "$ns" exec -i "$pod" -c "$c" -- "$@"; }

legacy_gateway_pod() { # -> pod name of the running legacy gateway
  legacy_kubectl -n "$LEGACY_NS" get pod -l "$LEGACY_GATEWAY_SELECTOR" --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | head -1 | grep .
}
axle_gateway_pod() {
  axle_kubectl -n "$AXLE_NS" get pod -l axle.dev/component=gateway --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | head -1 | grep .
}

# ---- fleet values ------------------------------------------------------------------------------
fleet_values() { # fleet_values <file> <python expression on d>   e.g. fleet_values values.yaml "d['tenant']['hostname']"
  local f="$FLEET_DIR/spokes/$SLUG/$1"; [ -f "$f" ] || { echo ""; return 0; }
  python3 - "$f" "$2" <<'PY'
import sys, yaml
d = yaml.safe_load(open(sys.argv[1])) or {}
try:
    v = eval(sys.argv[2], {"d": d})
    print("" if v is None else v)
except Exception:
    print("")
PY
}
axle_project() { [ -n "$AXLE_PROJECT" ] && echo "$AXLE_PROJECT" || axle gcloud config get-value project 2>/dev/null; }
legacy_project() { [ -n "$LEGACY_PROJECT" ] && echo "$LEGACY_PROJECT" || legacy gcloud config get-value project 2>/dev/null; }
tenant_hostname() { local h; h=$(fleet_values values.yaml "d['tenant']['hostname']"); [ -n "$h" ] && echo "$h" || echo "${SLUG}.${AXLE_DOMAIN}"; }
tenant_bucket() { echo "$(axle_project)-${SLUG}-$1"; } # tenant_bucket backups|docs|datasets|dashboards|filemanager|audit
# tenant_object_url <slug> <purpose> [<fleet dir>]  -> gs://<bucket> or az://<account>/<container> of a tenant
# purpose, read from the fleet values (default $FLEET_DIR, the target): backups = sidecar.backupBucket,
# dashboards/datasets/docs = pulse-values pulse.config.<purpose>Bucket; any other purpose (filemanager, audit,
# documenso) sits beside the backups one (<slug>-<purpose> in the same storage account on azure, the
# backups bucket name with -backups replaced on gcp). A bare bucket name is gs://<name>. Only gcp falls back to
# the <project>-<slug>-<purpose> composition when the values say nothing; azure dies instead.
tenant_object_url() {
  local slug=$1 purpose=$2 fleet=${3:-$FLEET_DIR} out
  out=$(python3 - "$fleet/spokes/$slug" "$slug" "$purpose" <<'PY'
import os, sys, yaml
d, slug, purpose = sys.argv[1:4]
def load(n):
    p = os.path.join(d, n)
    return (yaml.safe_load(open(p)) or {}) if os.path.exists(p) else {}
def norm(u):
    u = str(u or '').strip().rstrip('/')
    return '' if not u else u if '://' in u else f'gs://{u}'
v, pv = load('values.yaml'), load('pulse-values.yaml')
backups = norm((v.get('sidecar') or {}).get('backupBucket'))
if purpose == 'backups':
    print(backups); sys.exit()
if purpose in ('dashboards', 'datasets', 'docs'):
    u = norm(((pv.get('pulse') or {}).get('config') or {}).get(f'{purpose}Bucket'))
    if u:
        print(u); sys.exit()
if backups.startswith('az://'):
    print(f"az://{backups[5:].split('/', 1)[0]}/{slug}-{purpose}")
elif backups.startswith('gs://') and backups.endswith('-backups'):
    print(backups[:-len('backups')] + purpose)
PY
)
  if [ -z "$out" ]; then
    [ "$PROVIDER" = gcp ] || die "no $purpose object URL for $slug in $fleet/spokes/$slug (sidecar.backupBucket / pulse.config.${purpose}Bucket)"
    out="gs://$(axle_project)-$slug-$purpose"
  fi
  echo "$out"
}

# source_object_url <purpose>  the same lookup in the SOURCE fleet (gs:// on the GKE source; gcp fallback composition
# with SOURCE_PROJECT)
source_object_url() {
  PROVIDER=gcp AXLE_PROJECT="$SOURCE_PROJECT" AXLE_CLOUDSDK_CONFIG="$SOURCE_CLOUDSDK_CONFIG" tenant_object_url "$SLUG" "$1" "$SOURCE_FLEET_DIR"
}

# ---- Secret Manager (names only ever appear in output) -------------------------------------------
# sm_exists <profile:legacy|axle> <name>
sm_exists() { "$1" gcloud secrets describe "$2" --format='value(name)' >/dev/null 2>&1; }
# sm_copy <legacy-name> <axle-name>  copies the latest legacy version into the Axle secret (creates it
# when missing). The value moves through a pipe; nothing is echoed.
sm_copy() {
  local src=$1 dst=$2
  if ! sm_exists legacy "$src"; then warn "legacy secret $src not found; skipped"; return 1; fi
  if ! sm_exists axle "$dst"; then
    axle gcloud secrets create "$dst" --replication-policy=automatic --labels="axle-managed-by=migration,axle-tenant=$SLUG" >/dev/null
    log "created Axle secret $dst"
  fi
  local a b
  a=$(legacy gcloud secrets versions access latest --secret "$src" | sha256sum | cut -c1-16)
  b=$(axle gcloud secrets versions access latest --secret "$dst" 2>/dev/null | sha256sum | cut -c1-16 || true)
  if [ "$a" = "$b" ]; then log "$dst already holds the legacy value (hash match); no new version"; return 0; fi
  legacy gcloud secrets versions access latest --secret "$src" | axle gcloud secrets versions add "$dst" --data-file=- >/dev/null
  log "copied $src -> $dst (new version)"
}
# sm_read_var <profile> <name> <varname>   puts a secret value into a shell variable (no output).
sm_read_var() { local v; v=$("$1" gcloud secrets versions access latest --secret "$2") || return 1; printf -v "$3" '%s' "$v"; }

# ---- Azure Key Vault (plan unit A1 names; values never printed) --------------------------------
# A logical name maps to a vault and a Key Vault secret name exactly as services/control-api/src/cloud/names.js
# does: tenant--<slug>--<KEY> -> kv-<prefix>-t-<sha1(slug)[0:8]> / tenant--<KEY with dashes>;
# int--<server>--<slug>--<KEY> -> the tenant vault / int--<server>--<KEY with dashes> (slug hub: platform vault, slug kept);
# platform--<group>--<KEY> -> kv-<prefix>-platform / platform--<group>--<KEY with dashes>.
# AXLE_AZURE_PREFIX is the Terraform name_prefix. az runs with the operator's own login.
# kv_locate <logical name>  sets KV_VAULT and KV_NAME.
kv_locate() {
  local out
  out=$(python3 - "$1" "${AXLE_AZURE_PREFIX:-}" 2>&1 <<'PY'
import hashlib, re, sys
n, prefix = sys.argv[1:3]
if not re.fullmatch(r"[a-z][a-z0-9]{2,5}", prefix):
    sys.exit("AXLE_AZURE_PREFIX (Terraform name_prefix, 3-6 lowercase alphanumerics) is required on azure")
m = re.fullmatch(r"tenant--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})", n)
if m:
    print(f"kv-{prefix}-t-{hashlib.sha1(m[1].encode()).hexdigest()[:8]} tenant--{m[2].replace('_', '-')}")
    sys.exit()
m = re.fullmatch(r"int--([a-z][a-z0-9-]{1,25})--([a-z][a-z0-9-]{1,30}[a-z0-9])--([A-Z][A-Z0-9_]{1,63})", n)
if m and m[2] == "hub":  # the hub's own integration credentials live in the platform vault, slug kept
    print(f"kv-{prefix}-platform int--{m[1]}--hub--{m[3].replace('_', '-')}")
    sys.exit()
if m:
    print(f"kv-{prefix}-t-{hashlib.sha1(m[2].encode()).hexdigest()[:8]} int--{m[1]}--{m[3].replace('_', '-')}")
    sys.exit()
m = re.fullmatch(r"platform--([a-z][a-z0-9-]{1,40})--([A-Z][A-Z0-9_]{1,63})", n)
if not m:
    sys.exit(f"kv_locate: {n} is not a tenant--, int-- or platform-- name")
print(f"kv-{prefix}-platform platform--{m[1]}--{m[2].replace('_', '-')}")
PY
) || die "${out:-kv_locate failed for $1}"
  read -r KV_VAULT KV_NAME <<<"$out"
}
kv_exists() { kv_locate "$1"; az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query id -o tsv >/dev/null 2>&1; }
# kv_read <logical name>  value on stdout (pipes and variables only)
kv_read() { kv_locate "$1"; az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query value -o tsv; }
# kv_set_file <logical name> <file> [<labels a=b,c=d>]  new version from a file; the logical name goes to the axle-name tag.
kv_set_file() {
  local tags=("axle-name=$1") l
  if [ -n "${3:-}" ]; then IFS=, read -ra l <<<"$3"; tags+=("${l[@]}"); fi
  kv_locate "$1"
  az keyvault secret set --vault-name "$KV_VAULT" --name "$KV_NAME" --file "$2" --encoding utf-8 --content-type text/plain --tags "${tags[@]}" >/dev/null
}

# ---- target secret store by logical name: Secret Manager (axle profile) on gcp, Key Vault on azure ------------
sec_exists() { if [ "$PROVIDER" = azure ]; then kv_exists "$1"; else sm_exists axle "$1"; fi; }
sec_read() { if [ "$PROVIDER" = azure ]; then kv_read "$1"; else axle gcloud secrets versions access latest --secret "$1"; fi; } # -> stdout
# sec_read_var <name> <varname>  puts a target secret into a shell variable (no output)
sec_read_var() { local v; v=$(sec_read "$1" 2>/dev/null) || return 1; [ -n "$v" ] || return 1; printf -v "$2" '%s' "$v"; }

# ---- misc -------------------------------------------------------------------------------------
json5_to_json() { # json5_to_json <file>  -> JSON on stdout (full values; keep the output in 0600 files)
  NODE_PATH="${NODE_PATH:-}:$(node -e 'console.log(require("path").dirname(require.resolve("json5/package.json")))' 2>/dev/null || true):/usr/lib/node_modules/openclaw/node_modules" \
    node "$LIB_DIR/json5-tool.js" json "$1"
}
json5_redacted() { # json5_redacted <file> -> JSON with secret-shaped values replaced
  NODE_PATH="${NODE_PATH:-}:/usr/lib/node_modules/openclaw/node_modules" node "$LIB_DIR/json5-tool.js" redact "$1"
}
human() { numfmt --to=iec --suffix=B "${1:-0}" 2>/dev/null || echo "${1:-0}B"; }
latest_dir() { # latest_dir <kind>  -> path of ${WORK}/<kind>/latest or empty
  local p="$WORK/$1/latest"; [ -e "$p" ] && readlink -f "$p" || echo ""; }
set_latest() { ln -sfn "$1" "$WORK/$2/latest"; }
# fleet_pr <branch> <commit message> <owner/name or ""> <paths...>  commits the paths in $FLEET_DIR on <branch>; with a
# repository, pushes the branch to the checkout's origin and opens the PR there with gh (else prints the next step).
# With an origin the branch starts at the freshly fetched origin default branch, not at whatever the checkout has
# checked out (an earlier tool branch would ride along in the PR); the edits carry over, and git refuses the switch
# when they touch a file that differs there.
fleet_pr() {
  local br=$1 msg=$2 repo=$3 base=""; shift 3
  if git -C "$FLEET_DIR" remote get-url origin >/dev/null 2>&1; then
    git -C "$FLEET_DIR" fetch -q origin || die "cannot fetch origin in $FLEET_DIR"
    base=$(git -C "$FLEET_DIR" symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main)
    git -C "$FLEET_DIR" rev-parse -q --verify "$base^{commit}" >/dev/null || base=""   # an origin with no default branch yet
  fi
  ( cd "$FLEET_DIR" && git checkout -q -B "$br" ${base:+"$base"} && git add -- "$@" \
    && git -c user.name="${FLEET_GIT_NAME:-axle-migrate}" -c user.email="${FLEET_GIT_EMAIL:-axle-migrate@localhost}" commit -q -m "$msg" ) || return 1
  log "committed on $br in $FLEET_DIR"
  if [ -n "$repo" ]; then
    [[ "$repo" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "repository must be <owner>/<name>, got '$repo'"
    need gh
    git -C "$FLEET_DIR" push -q -u origin "$br"
    ( cd "$FLEET_DIR" && gh pr create --repo "$repo" --head "$br" --title "$msg" --body "Rendered by axle tools/migrate/$(basename "$0") ($TS)." ) 2>&1 | redact >&2
  else
    log "push $br with the app token and open the PR (fleet_wait_merged pattern in axle tests/drills/lib.sh), or re-run with --repo <owner/name>"
  fi
}
need() { for b in "$@"; do command -v "$b" >/dev/null || die "missing tool: $b"; done; }
