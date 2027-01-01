#!/usr/bin/env bash
# Shared helpers of the install and adopt-release steps (plan unit A16). Source, do not execute.
#
# Every step is idempotent: it reads the live state first and changes only what differs, and the few one-time
# actions record what they did in ConfigMap argocd/axle-install-state, so a re-run on a healthy hub changes nothing.
# No secret value is ever printed or passed in argv: values move through 0600 files under $RUN and stdin.
#
# Environment: FLEET (fleet checkout, default the repository root), RUN (work directory; when unset, GitHub Actions
# uses /tmp/axle-install and other seats use a private mktemp directory), KUBECONFIG (written by credentials.sh). Binaries: az, kubectl, helm, python3; the steps
# name what else they need. AXLE (the vendored axle tools, default $FLEET/tools/axle) and the binary names
# (AZ, KUBECTL, HELM, ARGOCD) can be overridden, which is how tests/ runs every step against stubs.
set -euo pipefail
umask 077

FLEET="${FLEET:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
AXLE="${AXLE:-$FLEET/tools/axle}"
AZ="${AZ:-az}" KUBECTL="${KUBECTL:-kubectl}" HELM="${HELM:-helm}"
STATE_CM=axle-install-state

# prepare_run  a private work directory: caller RUN if set; in GitHub Actions the legacy
# /tmp/axle-install path that later workflow steps still read; otherwise a mktemp directory.
prepare_run() {
  python3 - <<'PY'
import os, stat, sys, tempfile

def die(msg):
    sys.stderr.write(msg + "\n")
    sys.exit(1)

def check_dir(path):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        die(f"RUN {path} is missing")
    if stat.S_ISLNK(st.st_mode):
        die(f"RUN {path} must not be a symlink")
    if not stat.S_ISDIR(st.st_mode):
        die(f"RUN {path} is not a directory")
    if st.st_uid != os.getuid():
        die(f"RUN {path} is not owned by the current user")
    if st.st_mode & 0o022:
        die(f"RUN {path} must not be group- or world-writable")

def ensure_dir(path):
    if os.path.lexists(path):
        check_dir(path)
        return path
    os.mkdir(path, 0o700)
    os.chmod(path, 0o700)
    check_dir(path)
    return path

caller = os.environ.get("RUN", "").strip()
if caller:
    print(ensure_dir(caller))
    sys.exit(0)

# The adopt report step does not source this file and reads
# ${RUN:-/tmp/axle-install}/adopt-result.json. Keep that path on the ephemeral
# GitHub Actions runner, after the same ownership and mode checks.
if os.environ.get("GITHUB_ACTIONS", "").strip() == "true":
    print(ensure_dir("/tmp/axle-install"))
    sys.exit(0)

runner_temp = os.environ.get("RUNNER_TEMP", "").strip()
if runner_temp:
    check_dir(runner_temp)
    marker = os.path.join(runner_temp, ".axle-install-run")
    if os.path.lexists(marker):
        st = os.lstat(marker)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
            die("RUN marker is not a private file owned by the current user")
        with open(marker, encoding="utf-8") as fh:
            recorded = fh.read().strip()
        if not recorded:
            die("RUN marker is empty")
        print(ensure_dir(recorded))
        sys.exit(0)
    path = tempfile.mkdtemp(prefix="axle-install.", dir=runner_temp)
    os.chmod(path, 0o700)
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(path + "\n")
    print(path)
    sys.exit(0)

path = tempfile.mkdtemp(prefix="axle-install.")
os.chmod(path, 0o700)
print(path)
PY
}

RUN="$(prepare_run)" || exit 1
export RUN
export KUBECONFIG="${KUBECONFIG:-$RUN/kubeconfig}"

# write_private <file>  copy stdin to a 0600 file without following a symlink.
write_private() {
  python3 -c '
import os, stat, sys
path = sys.argv[1]
if os.path.lexists(path) and stat.S_ISLNK(os.lstat(path).st_mode):
    sys.stderr.write("refusing to write through a symlink\n")
    sys.exit(1)
flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW
fd = os.open(path, flags, 0o600)
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "wb") as out:
        fd = None
        while True:
            chunk = sys.stdin.buffer.read(65536)
            if not chunk:
                break
            out.write(chunk)
finally:
    if fd is not None:
        os.close(fd)
' "$1"
}

log() { printf '[install %s] %s\n' "$(basename "$0" .sh)" "$*" >&2; }
die() { log "ERROR: $*"; [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error::$(basename "$0" .sh): $*"; exit 1; }
need() { for b in "$@"; do command -v "$b" > /dev/null || die "missing tool: $b"; done; }
# shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
summary() { [ -n "${GITHUB_STEP_SUMMARY:-}" ] && cat >> "$GITHUB_STEP_SUMMARY" || cat > /dev/null; }

# meta <key>  a value from .axle-fleet.yaml generated.install (or generated.<key> for release, profile, tenants).
meta() {
  python3 - "$FLEET/.axle-fleet.yaml" "$1" "$AXLE/tools/fleet" <<'PY'
import sys
sys.path.insert(0, sys.argv[3])
from fleetlib import yamlio
g = (yamlio.load_file(sys.argv[1]) or {}).get("generated") or {}
key = sys.argv[2]
v = (g.get("install") or {}).get(key, g.get(key))
if v is None:
    sys.exit(f".axle-fleet.yaml has no generated.install.{key} (re-render the fleet with tools/fleet/new-fleet.py)")
print(" ".join(map(str, v)) if isinstance(v, list) else v)
PY
}

# value <file> <dotted.path>  a scalar from a fleet YAML file (e.g. hub/values.yaml controlApi.db.sslCa).
value() {
  python3 - "$FLEET/$1" "$2" "$AXLE/tools/fleet" <<'PY'
import sys
sys.path.insert(0, sys.argv[3])
from fleetlib import yamlio
d = yamlio.load_file(sys.argv[1])
for k in sys.argv[2].split("."):
    d = d.get(k) if isinstance(d, dict) else None
if d is None:
    sys.exit(f"{sys.argv[1]} has no {sys.argv[2]}")
sys.stdout.write(d if isinstance(d, str) else str(d))
PY
}

# kv_to_file <vault> <secret name> <file>  a Key Vault secret into a 0600 file (never echoed).
kv_to_file() {
  # The value byte for byte: `-o tsv` appends a newline, which ended up in Kubernetes Secrets (U17: Argo CD parsed
  # githubAppID "5484882\n" and could not read the fleet repository).
  "$AZ" keyvault secret show --vault-name "$1" --name "$2" --query value -o json 2> /dev/null |
    python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin))' 2> /dev/null |
    write_private "$3" || return 1
  [ -s "$3" ]
}

# Install state: one ConfigMap in argocd with what the one-time steps did (hashes of inputs, never values).
state_get() { "$KUBECTL" -n argocd get configmap "$STATE_CM" -o "jsonpath={.data.$1}" 2> /dev/null || true; }
state_set() {
  "$KUBECTL" -n argocd get configmap "$STATE_CM" > /dev/null 2>&1 || "$KUBECTL" -n argocd create configmap "$STATE_CM" > /dev/null
  "$KUBECTL" -n argocd patch configmap "$STATE_CM" --type merge -p "{\"data\":{\"$1\":\"$2\"}}" > /dev/null
}
sha() { if command -v sha256sum > /dev/null; then sha256sum | cut -c1-64; else shasum -a 256 | cut -c1-64; fi; }

# acr_docker_login <acr name> <identity>  az acr login (docker credentials for oras and cosign), retried: a registry
# firewall rule added for this runner (access.sh) reaches the registry's frontends one by one, so a login a few
# seconds after the rule can still be refused (EC, C1). ACR_LOGIN_TRIES (6) x ACR_LOGIN_SLEEP (10 s); the last error
# is shown (az prints no credential on failure).
acr_docker_login() {
  local i
  for i in $(seq "${ACR_LOGIN_TRIES:-6}"); do
    "$AZ" acr login --name "$1" > /dev/null 2> "$RUN/acr-login.err" && return 0
    [ "$i" -lt "${ACR_LOGIN_TRIES:-6}" ] && sleep "${ACR_LOGIN_SLEEP:-10}"
  done
  log "az acr login --name $1: $(grep -viE 'token|password' "$RUN/acr-login.err" | tail -3 | tr '\n' ' ')"
  die "az acr login --name $1 failed after ${ACR_LOGIN_TRIES:-6} tries ($2 needs AcrPush there, and access.sh open must have run)"
}

# Helm OCI access to the installation's ACR (the release was imported there), with an Entra access token.
acr_login() {
  local acr; acr=$(meta acrLoginServer)
  [ -f "$RUN/.helm-acr" ] && return 0
  "$AZ" acr login --name "${acr%%.*}" --expose-token --query accessToken -o tsv 2> /dev/null |
    write_private "$RUN/acr-token" ||
    die "az acr login --expose-token failed for $acr (the installer needs AcrPush there)"
  if ! "$HELM" registry login "$acr" --username 00000000-0000-0000-0000-000000000000 --password-stdin < "$RUN/acr-token" > /dev/null 2>&1; then
    rm -f "$RUN/acr-token"
    die "helm registry login $acr failed"
  fi
  rm -f "$RUN/acr-token"
  : > "$RUN/.helm-acr"
}

# chart <name> <version>  pull an axle chart from the ACR into $RUN/charts/<name> once; prints its directory.
chart() {
  local dir="$RUN/charts/$1-$2"
  if [ ! -f "$dir/$1/Chart.yaml" ]; then
    acr_login
    mkdir -p "$dir"
    "$HELM" pull "oci://$(meta acrLoginServer)/axle/charts/$1" --version "$2" --untar --untardir "$dir" > /dev/null ||
      die "helm pull $1 $2 from the ACR failed (is the release imported? import.sh)"
  fi
  echo "$dir/$1"
}

# pin <dotted.path in versions.yaml>
pin() { value versions.yaml "$1"; }

# Port-forward to a platform Service and LiteLLM key minting (hub-keys.sh, litellm-keys.sh). Callers set `trap stop EXIT`
# and `vault` (the platform vault name) first.
# shellcheck disable=SC2154  # callers assign vault before kv or put
kv() { "$AZ" keyvault secret show --vault-name "$vault" --name "$1" --query id -o tsv > /dev/null 2>&1; }
put() { "$AZ" keyvault secret set --vault-name "$vault" --name "$1" --file "$2" --encoding utf-8 --content-type text/plain \
  --tags "axle-name=$3" axle-managed-by=axle-install > /dev/null || die "writing $1 failed"; rm -f "$2"; }
PF=""
forward() { # forward <svc> <local port> <remote port>
  "$KUBECTL" -n platform port-forward "svc/$1" "$2:$3" > /dev/null 2>&1 & PF=$!
  for _ in $(seq 30); do curl -s -o /dev/null "http://127.0.0.1:$2/" && return 0; sleep 1; done
  die "port-forward to platform/$1 did not come up"
}
stop() { [ -z "$PF" ] || kill "$PF" 2> /dev/null || true; PF=""; }
llm_mint() { # llm_mint <path> <request json file> <out file>: POST to LiteLLM with the master key, the response's key
  kv_to_file "$vault" platform--llm-proxy--MASTER-KEY "$RUN/mk" || die "platform--llm-proxy--MASTER-KEY is missing (secrets.sh)"
  local port="${LLM_PORT:-14000}" code
  forward llm-proxy "$port" 4000
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/mk"; printf '"\n'; } | write_private "$RUN/mk.curl"; rm -f "$RUN/mk"
  code=$(curl -s -m 30 -K "$RUN/mk.curl" -H 'content-type: application/json' --data-binary @"$2" \
    -o "$RUN/mint.json" -w '%{http_code}' "http://127.0.0.1:$port$1" || true)
  stop; rm -f "$RUN/mk.curl" "$2"
  if [ "$code" != 200 ]; then  # the error text only; a 200 body (the key) never reaches the log
    local why; why=$(python3 -c 'import json,sys
try: e = json.load(open(sys.argv[1])); e = e.get("error", e); print(str(e.get("message", e) if isinstance(e, dict) else e)[:300])
except Exception: print("")' "$RUN/mint.json" 2> /dev/null)
    rm -f "$RUN/mint.json"; die "LiteLLM $1 answered HTTP $code${why:+: $why}"
  fi
  python3 -c 'import json,sys; sys.stdout.write(json.load(open(sys.argv[1]))["key"])' "$RUN/mint.json" | write_private "$3"; rm -f "$RUN/mint.json"
}

# A stored key is not proof the service still knows it: a destroy + re-apply recovers the soft-deleted vaults with
# every secret while LiteLLM and the Control API start with empty databases (U17 destroy proof). Each check asks the
# service itself with the stored value and succeeds only on 200; the value goes through a 0600 header file only.
llm_key_live() { # llm_key_live <vault secret name>: LiteLLM accepts the key (GET /key/info as that key)
  local port="${LLM_PORT:-14000}" code
  kv_to_file "$vault" "$1" "$RUN/lk" || return 1
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/lk"; printf '"\n'; } | write_private "$RUN/lk.curl"; rm -f "$RUN/lk"
  forward llm-proxy "$port" 4000
  code=$(curl -s -m 20 -K "$RUN/lk.curl" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/key/info" || true)
  stop; rm -f "$RUN/lk.curl"
  [ "$code" = 200 ]
}
capi_agent_live() { # capi_agent_live <vault secret name>: the Control API accepts the hub-agent token (GET /api/scopes needs no scope)
  local port="${CAPI_PORT:-18080}" code
  kv_to_file "$vault" "$1" "$RUN/ct" || return 1
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/ct"; printf '"\n'; } | write_private "$RUN/ct.curl"; rm -f "$RUN/ct"
  forward control-api "$port" 8080
  code=$(curl -s -m 20 -K "$RUN/ct.curl" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/scopes" || true)
  stop; rm -f "$RUN/ct.curl"
  [ "$code" = 200 ]
}
capi_token_live() { # capi_token_live <vault secret name> <slug>: the Control API accepts the tenant token
  local port="${CAPI_PORT:-18080}" code
  kv_to_file "$vault" "$1" "$RUN/ct" || return 1
  { printf 'header = "authorization: Bearer '; tr -d '\n' < "$RUN/ct"; printf '"\n'; } | write_private "$RUN/ct.curl"; rm -f "$RUN/ct"
  forward control-api "$port" 8080
  code=$(curl -s -m 20 -K "$RUN/ct.curl" -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/tenants/$2/audit?limit=1" || true)
  stop; rm -f "$RUN/ct.curl"
  [ "$code" = 200 ]
}
