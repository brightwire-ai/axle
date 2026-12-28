#!/usr/bin/env bash
# mint-platform-secrets.sh --provider azure [--render <manifests.yaml>]... [--report <file.md>] [--dry-run]
#                          [--require-customer]
#   env AXLE_AZURE_PREFIX   Terraform name_prefix (vaults kv-<prefix>-platform, kv-<prefix>-admin)
#
# Mints the hub's random platform secrets in the platform vault, idempotently and without ever printing a value
# (plan unit A16; the fleet install workflow's secrets step). The inventory is the list below plus every platform--
# remote key an ExternalSecret in --render asks for (helm template of the fleet's hub, hub-agents and hub-boards
# charts), so a chart that starts reading a new platform secret shows up here instead of as an ExternalSecret that
# never syncs. Each name is one of:
#
#   random     generated here if absent: LiteLLM master key (sk-...) and salt, the LiteLLM webhook secret, the
#              Control API hub token and its Ed25519 tenant-JWT key pair, the governed gateway's Ed25519 signing key
#              pair (the public half goes to every MCP server, governedGateway.signing.publicKeyFromStore) and its
#              empty tenant token map, the hub agents' gateway, MCP and Pulse tokens, the hub boards' Planka
#              keys. A name that already exists is never touched (rotation is a separate act); a missing public
#              half of an existing private key is derived from it (an install minted before the pair existed).
#   terraform  written by Terraform (database and administrator passwords, Entra credentials): reported when absent,
#              which means the apply is incomplete; never generated here.
#   pending    written later by a running component (the hub agents' LiteLLM key, Control API token and Pulse client
#              secret): listed, not an error.
#   customer   supplied by the customer (SMTP relay, provider API keys, the GitHub App in the admin vault): reported
#              when absent; --require-customer makes that an error.
#   required   supplied by the customer and needed for the hub to start: the Control API's GitHub App
#              (platform--control-api--GITHUB_APP_*), when a rendered chart reads it. Absent = exit 5.
#
# Anything --render names that the inventory does not classify is an error (exit 4): add it to the table below.
# Exit 0 = every random secret exists and nothing Terraform owns is missing; 3 = Terraform-owned or (with
# --require-customer) customer secrets are missing; 4 = unclassified names; 5 = a required customer secret is missing. --report writes the table as Markdown
# (names and states only). Needs az (logged in; Key Vault Secrets Officer on the platform vault, read on the admin
# vault), openssl and python3. GCP platform secrets stay hand-made (docs/runbooks/argocd-bootstrap.md).
. "$(dirname "$0")/lib/common.sh"
require_slug platform  # logs under ${MIGRATE_HOME}/platform/logs
RENDERS=() REPORT="" DRY=0 REQUIRE_CUSTOMER=0 PROVIDER="${AXLE_CLOUD_PROVIDER:-}"
while [ $# -gt 0 ]; do case "$1" in
  --provider) PROVIDER="$2"; shift 2 ;;
  --render) RENDERS+=("$2"); shift 2 ;;
  --report) REPORT="$2"; shift 2 ;;
  --dry-run) DRY=1; shift ;;
  --require-customer) REQUIRE_CUSTOMER=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
[ "$PROVIDER" = azure ] || die "--provider azure is required (GCP platform secrets stay hand-made: docs/runbooks/argocd-bootstrap.md)"
need az openssl python3
[[ "${AXLE_AZURE_PREFIX:-}" =~ ^[a-z][a-z0-9]{2,5}$ ]] || die "AXLE_AZURE_PREFIX (Terraform name_prefix) is required"
for r in ${RENDERS[@]+"${RENDERS[@]}"}; do [ -f "$r" ] || die "--render $r: no such file"; done
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

# logical name <TAB> class <TAB> kind (random: generator; others: who writes it). Order matters only for the report.
cat > "$T/inventory.tsv" <<'EOF'
platform--llm-proxy--MASTER_KEY	random	litellm-key
platform--llm-proxy--SALT_KEY	random	hex32
platform--llm-proxy--WEBHOOK_SECRET	random	hex32
platform--control-api--HUB_TOKEN	random	hex32
platform--control-api--TENANT_JWT_SIGNING_KEY	random	ed25519-private:platform--control-api--TENANT_JWT_PUBLIC_KEY
platform--control-api--TENANT_JWT_PUBLIC_KEY	random	ed25519-public:platform--control-api--TENANT_JWT_SIGNING_KEY
platform--governed-gateway--SIGNING_KEY	random	ed25519-private:platform--governed-gateway--PUBLIC_KEY
platform--governed-gateway--PUBLIC_KEY	random	ed25519-public:platform--governed-gateway--SIGNING_KEY
platform--governed-gateway--TENANT_TOKENS	random	json-empty
platform--hub-agents--GATEWAY_AUTH_TOKEN	random	hex32
platform--hub-agents--MCP_TOKEN	random	hex32
platform--hub-agents--PULSE_AUTH_SECRET	random	hex32
platform--hub-boards--PLANKA_SECRET_KEY	random	hex32
platform--hub-boards--PLANKA_ADMIN_PASSWORD	random	password
platform--keycloak--DB_PASSWORD	terraform	modules/postgres
platform--keycloak--ADMIN_PASSWORD	terraform	modules/postgres
platform--llm-proxy--DB_PASSWORD	terraform	modules/postgres
platform--control-api--DB_PASSWORD	terraform	modules/postgres
platform--hub-boards--PLANKA_DB_PASSWORD	terraform	modules/postgres
platform--postgres--ADMIN_PASSWORD	terraform	modules/postgres
platform--keycloak--MICROSOFT_IDP_CLIENT_ID	terraform	modules/entra (hub-broker)
platform--keycloak--MICROSOFT_IDP_CLIENT_SECRET	terraform	modules/entra (hub-broker)
platform--hub-agents--LLM_PROXY_KEY	pending	LiteLLM virtual key (install step hub-keys.sh, once llm-proxy runs)
platform--hub-agents--CONTROL_API_TOKEN	pending	Control API token of tenant hub (install step hub-keys.sh)
platform--hub-agents--PULSE_OIDC_CLIENT_SECRET	pending	hub realm pulse client (install step hub-keys.sh copies it)
platform--control-api--LITELLM_ADMIN_KEY	pending	LiteLLM key of user axle-control-api, proxy_admin (install step hub-keys.sh, once llm-proxy runs)
platform--control-api--LITELLM_SPEND_KEY	pending	LiteLLM spend-log read key (install step hub-keys.sh, once llm-proxy runs)
admin--GITHUB_APP_ID	customer	GitHub App that reads the fleet repository (Argo CD)
admin--GITHUB_APP_INSTALL_ID	customer	GitHub App installation id
admin--GITHUB_APP_PRIVATE_KEY	customer	GitHub App private key (PEM)
EOF

# Names the rendered charts ask for: ExternalSecret remoteRef keys in the platform (or admin) namespace, mapped back to
# logical names. Keys of the shape platform--<group>--<slug>--<KEY> (per-tenant Entra credentials) are Terraform's.
python3 - "$T/inventory.tsv" "$T/plan.tsv" ${RENDERS[@]+"${RENDERS[@]}"} <<'PY'
import re, sys
inv_path, out_path, renders = sys.argv[1], sys.argv[2], sys.argv[3:]
with open(inv_path) as f:
    inv = [line.rstrip("\n").split("\t") for line in f if line.strip()]
known = {n: (c, k) for n, c, k in inv}
def logical(remote):
    remote = remote.strip().strip('"').strip("'")
    m = re.fullmatch(r"(platform|admin)--(.+)", remote)
    if not m:
        return None
    parts = remote.split("--")
    if parts[0] == "admin" and len(parts) == 2:
        return "admin--" + parts[1].replace("-", "_").upper() if parts[1].upper() == parts[1] else None
    if len(parts) == 3:
        return f"platform--{parts[1]}--{parts[2].replace('-', '_')}"
    if len(parts) == 4:  # platform--<group>--<slug>--<KEY>: a per-tenant credential next to the hub's
        return f"platform--{parts[1]}--{parts[2]}--{parts[3].replace('-', '_')}"
    return remote
seen = []
for path in renders:
    with open(path) as f:
        text = f.read()
    for m in re.finditer(r"remoteRef:\s*\n(?:\s+[a-zA-Z]+:.*\n)*?\s+key:\s*(\S+)", text):
        n = logical(m.group(1))
        if n and n not in seen:
            seen.append(n)
rows = [(n, c, k, "inventory") for n, c, k in inv]
for n in seen:
    if n in known:
        continue
    if re.fullmatch(r"platform--[a-z0-9-]+--[a-z0-9-]+--MICROSOFT_IDP_CLIENT_(ID|SECRET)", n) or n.startswith("platform--hub-msteams--"):
        rows.append((n, "terraform", "modules/entra", "render"))
    elif re.fullmatch(r"platform--[a-z0-9-]+--(DB_PASSWORD|ADMIN_PASSWORD)", n):
        rows.append((n, "terraform", "modules/postgres", "render"))
    elif n == "platform--llm-proxy--FOUNDRY_API_KEY":  # Foundry key fallback (plan unit A10): auth = key deployments
        rows.append((n, "terraform", "modules/foundry (a deployment with auth = key)", "render"))
    elif re.fullmatch(r"platform--hub-agents--CONTROL_API_TOKEN_[A-Z0-9_]+", n):  # one per hub seat
        rows.append((n, "pending", "Control API hub-agent token of a hub seat (install step hub-keys.sh)", "render"))
    elif re.fullmatch(r"platform--control-api--GITHUB_APP_(ID|INSTALL_ID|PRIVATE_KEY)", n):
        rows.append((n, "required", "the Control API's GitHub App on the fleet repository (contents and pull requests write)", "render"))
    elif re.fullmatch(r"platform--mail--SMTP_[A-Z_]+", n) or re.fullmatch(r"platform--[a-z0-9-]+--[A-Z0-9_]*_API_KEY", n):
        rows.append((n, "customer", "customer-supplied", "render"))
    else:
        rows.append((n, "unclassified", "a chart reads it; add it to mint-platform-secrets.sh", "render"))
with open(out_path, "w") as f:
    for r in rows:
        f.write("\t".join(r) + "\n")
PY

ADMIN_VAULT="kv-${AXLE_AZURE_PREFIX}-admin"
locate() { # locate <logical>: sets KV_VAULT KV_NAME (admin-- names live in the admin vault)
  if [[ "$1" == admin--* ]]; then KV_VAULT="$ADMIN_VAULT"; KV_NAME="admin--$(printf '%s' "${1#admin--}" | tr '_' '-')"; else kv_locate "$1"; fi
}
exists() { locate "$1"; az keyvault secret show --vault-name "$KV_VAULT" --name "$KV_NAME" --query id -o tsv > /dev/null 2>&1; }
generate() { # generate <kind> <file>: a new value into a 0600 file
  case "$1" in
    hex32) openssl rand -hex 32 | tr -d '\n' > "$2" ;;
    litellm-key) printf 'sk-%s' "$(openssl rand -hex 24)" > "$2" ;;
    password) openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 32 > "$2" ;;
    json-empty) printf '{}' > "$2" ;;
    ed25519-private*) openssl genpkey -algorithm ed25519 -out "$2" 2> /dev/null ;;
    *) die "unknown generator $1" ;;
  esac
}
store() { # store <logical> <file>
  if [ "$DRY" = 1 ]; then return 0; fi
  kv_set_file "$1" "$2" "axle-managed-by=axle-install,axle-kind=generate"
}

created=0 present=0 tf_missing=0 cust_missing=0 req_missing=0 unclassified=0
: > "$T/report.tsv"
while IFS=$'\t' read -r name class kind _source; do
  if exists "$name"; then
    state=present; present=$((present + 1))
  else
    case "$class" in
      random)
        case "$kind" in
          ed25519-public:*)
            # Derived from its private half; minted together with it below when both are absent.
            priv="${kind#ed25519-public:}"
            if exists "$priv"; then
              kv_read "$priv" > "$T/priv.pem"
              openssl pkey -in "$T/priv.pem" -pubout -out "$T/pub.pem" 2> /dev/null || die "$priv is not an Ed25519 private key"
              store "$name" "$T/pub.pem"; rm -f "$T/priv.pem" "$T/pub.pem"
              state=created; created=$((created + 1))
            elif [ "$DRY" = 1 ]; then
              state="created (with $priv)"; created=$((created + 1))
            else
              die "$priv should have been minted before $name"
            fi ;;
          ed25519-private:*)
            pub="${kind#ed25519-private:}"
            generate ed25519-private "$T/priv.pem"
            store "$name" "$T/priv.pem"
            # The public half always follows a new private key: an older public half left in place would make every
            # verifier refuse what the new key signs. Derived data, so this is not a rotation of $pub.
            exists "$pub" && log "replacing $pub: its private half $name was absent"
            openssl pkey -in "$T/priv.pem" -pubout -out "$T/pub.pem" 2> /dev/null
            store "$pub" "$T/pub.pem"
            rm -f "$T/priv.pem" "$T/pub.pem"
            state=created; created=$((created + 1)) ;;
          *)
            generate "$kind" "$T/value"; store "$name" "$T/value"; rm -f "$T/value"
            state=created; created=$((created + 1)) ;;
        esac ;;
      terraform) state="MISSING (Terraform $kind)"; tf_missing=$((tf_missing + 1)) ;;
      pending) state="pending ($kind)" ;;
      customer) state="MISSING (customer: $kind)"; cust_missing=$((cust_missing + 1)) ;;
      required) state="MISSING (customer, required: $kind)"; req_missing=$((req_missing + 1)) ;;
      *) state="UNCLASSIFIED ($kind)"; unclassified=$((unclassified + 1)) ;;
    esac
  fi
  [ "$DRY" = 1 ] && [[ "$state" == created* ]] && state="would create"
  printf '%s\t%s\t%s\n' "$name" "$class" "$state" >> "$T/report.tsv"
  # State first: a "<NAME>_PASSWORD: <word>" line would read as a value to the log redactor.
  log "$state = $name"
done < "$T/plan.tsv"

if [ -n "$REPORT" ]; then
  {
    echo "| Secret | Class | State |"
    echo "|---|---|---|"
    # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
    sed -E 's/^([^\t]*)\t([^\t]*)\t(.*)$/| `\1` | \2 | \3 |/' "$T/report.tsv"
  } > "$REPORT"
fi
verb=$([ "$DRY" = 1 ] && echo "would create" || echo created)
log "platform secrets: $created $verb, $present present, $tf_missing Terraform-owned missing, $req_missing required customer-supplied missing, $cust_missing other customer-supplied missing, $unclassified unclassified"
[ "$unclassified" = 0 ] || exit 4
[ "$tf_missing" = 0 ] || exit 3
[ "$REQUIRE_CUSTOMER" = 0 ] || [ "$cust_missing" = 0 ] || exit 3
[ "$req_missing" = 0 ] || exit 5
exit 0
