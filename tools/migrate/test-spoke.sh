#!/usr/bin/env bash
# test-spoke.sh <slug> [--fleet-doc] [--skip-recall] [--data-counts] [--parity] [--provider gcp|azure]
#                      [--fleet-dir <target fleet checkout>] [--report <file>]
#
# The migration verification suite for one Axle spoke. Every check prints PASS / FAIL / SKIP (with a
# reason) and the run is written to ${MIGRATE_HOME}/<slug>/tests/test-<slug>-<ts>.md (and, with
# --fleet-doc, copied to $FLEET_DIR/docs/migration/test-<slug>-<ts>.md; with --report, also to that file: the
# axle-conformance tenant-acceptance check reads its table there). Exit 1 when any check FAILs.
#
# Checks (plan 9, PRD 25): Argo Synced/Healthy; gateway health; sidecar telemetry; persona roster ==
# expected; overlay files present; every enabled Mattermost account has a route binding; agent-to-agent
# core seats; channel DM/group policy; memory parity (sha256 manifest from import-state.sh); memorySearch
# index rebuilt; recall test (3 facts from the legacy MEMORY.md through chat completions; token never
# printed); skill list == pack + tenant skills; policy engine denies exec; MCP tool call through the
# governed gateway (200), with the tenant token and through the sidecar's tenant-JWT proxy (the gateway's own
# path); modules: SSO redirect + verify hook Complete + data-level counts; Pulse health + dashboards count; LiteLLM budget key works; sidecar backup object; audit stream events;
# secrets synced.
#
# Tokens and keys are read from the target secret store (Secret Manager on gcp, Key Vault under the A1 names on
# azure: --provider, default $AXLE_CLOUD_PROVIDER) into shell variables for the duration of a check and unset
# afterwards. Dashboards and the sidecar backup are listed through lib/objects.sh (gs:// or az:// from the
# target fleet values). Uses port-forwards on the operator seat; no Kubernetes writes.
#
# --parity (cross-cloud move, plan unit A12): lib/data-counts.sh on the SOURCE spoke (source fleet hostnames,
# source Secret Manager) and on the target, both written to tests/parity-<ts>.json with the per-module
# difference; the check fails on any difference.
# shellcheck disable=SC2015  # `check && res PASS || res FAIL` is the report idiom: res always succeeds
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
. "$(dirname "$0")/lib/objects.sh"
require_slug "${1:-}"; shift || true
FLEET_DOC=0; SKIP_RECALL=0; DATA_COUNTS=0; PARITY=0; REPORT_OUT=""
while [ $# -gt 0 ]; do case "$1" in
  --fleet-doc) FLEET_DOC=1; shift ;;
  --skip-recall) SKIP_RECALL=1; shift ;;
  --data-counts) DATA_COUNTS=1; shift ;;
  --parity) PARITY=1; shift ;;
  --provider) set_provider "$2"; shift 2 ;;
  --fleet-dir) FLEET_DIR="$2"; shift 2 ;;
  --report) REPORT_OUT="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl jq curl node python3
if [ "$PROVIDER" = azure ]; then need az; STORE="Key Vault"; PROJECT="azure (${AXLE_AZURE_PREFIX:-?})"; else need gcloud; STORE="Secret Manager"; PROJECT=$(axle_project); fi
mkdir -p "$WORK/tests"; REPORT="$WORK/tests/test-$SLUG-$TS.md"
 HOST=$(tenant_hostname)
INVJ="$(latest_dir inventory)/inventory.json"; [ -f "$INVJ" ] || INVJ=""
declare -a ROWS; FAILS=0; PASSES=0; SKIPS=0
res() { # res <PASS|FAIL|SKIP> <check> <detail>
  local st=$1 name=$2 det=$3; det=$(printf '%s' "$det" | redact | tr '\n' ' ' | cut -c1-400)
  ROWS+=("| $name | **$st** | $det |"); case $st in PASS) PASSES=$((PASSES+1));; FAIL) FAILS=$((FAILS+1));; SKIP) SKIPS=$((SKIPS+1));; esac
  log "$st  $name: $det"
}
# Local port-forward ports are per run (a free 5-port block above 20000), never fixed: two suites on the same
# operator seat (two tenants migrating at once) with fixed ports made the second one talk to the first one's
# spoke (e.g., two concurrent runs can collide on sidecar telemetry). pf also fails
# instead of "succeeding" when something else already answers on the port or our own kubectl has exited.
port_free() { ! (echo > "/dev/tcp/127.0.0.1/$1") >/dev/null 2>&1; }
PF_BASE=""; for _try in $(seq 1 50); do b=$((20000 + (RANDOM % 4000) * 10)); ok=1; for o in 0 1 2 3 4; do port_free $((b+o)) || { ok=0; break; }; done; [ $ok = 1 ] && { PF_BASE=$b; break; }; done
[ -n "$PF_BASE" ] || die "no free local port block for the port-forwards"
P_GW=$((PF_BASE+0)); P_SIDECAR=$((PF_BASE+1)); P_MCP=$((PF_BASE+2)); P_LLM=$((PF_BASE+3)); P_CTL=$((PF_BASE+4))
PF_PIDS=(); pf() { # pf <ns> <svc> <local:remote> ; returns when our own port-forward answers
  local lp=${3%%:*} pid
  port_free "$lp" || { log "port $lp already in use on this seat (another test-spoke run?)"; return 1; }
  axle kubectl -n "$1" port-forward "svc/$2" "$3" >/dev/null 2>&1 & pid=$!; PF_PIDS+=("$pid")
  for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || return 1; port_free "$lp" || return 0; sleep 0.5; done; return 1; }
cleanup() { for p in "${PF_PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
step "test suite for spoke '$SLUG' ($AXLE_NS, $HOST) -> $REPORT"

# 1. Argo ------------------------------------------------------------------------------------------------
apps=$(axle_kubectl -n argocd get application -o json | jq -r --arg s "$AXLE_NS" '.items[] | select(.metadata.name==$s or (.metadata.name|startswith($s+"-"))) | "\(.metadata.name)=\(.status.sync.status)/\(.status.health.status)"' | tr '\n' ' ')
if grep -q "$AXLE_NS=Synced/Healthy" <<<"$apps"; then res PASS "argo (spoke app)" "$apps"; else res FAIL "argo (spoke app)" "$apps"; fi

# 2. gateway pod + sidecar ------------------------------------------------------------------------------------
POD=$(axle_gateway_pod || true)
if [ -n "$POD" ]; then
  ready=$(axle_kubectl -n "$AXLE_NS" get pod "$POD" -o jsonpath='{range .status.containerStatuses[*]}{.name}={.ready}/{.restartCount} {end}')
  grep -q 'gateway=true' <<<"$ready" && res PASS "gateway pod" "$POD $ready" || res FAIL "gateway pod" "$POD $ready"
else res FAIL "gateway pod" "no running gateway pod"; fi
HAS_SIDECAR=0; grep -q 'sidecar=' <<<"${ready:-}" && HAS_SIDECAR=1
if pf "$AXLE_NS" gateway $P_GW:3737; then
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 http://127.0.0.1:$P_GW/healthz || true)
  [ "$code" = 200 ] && res PASS "gateway /healthz" "HTTP $code over port-forward" || res FAIL "gateway /healthz" "HTTP $code"
else res FAIL "gateway /healthz" "port-forward failed"; fi
st_status=""
if [ $HAS_SIDECAR = 1 ] && pf "$AXLE_NS" gateway $P_SIDECAR:9090; then
  st_status=$(curl -s -m 10 http://127.0.0.1:$P_SIDECAR/status || true)
  st="$st_status"
  [ -n "$st" ] || st=$(curl -s -m 10 http://127.0.0.1:$P_SIDECAR/healthz || true)
  st_slug=$(jq -r '.slug // empty' <<<"$st" 2>/dev/null || true)
  if [ -n "$st_slug" ] && [ "$st_slug" != "$SLUG" ]; then res FAIL "sidecar telemetry" "answered for slug '$st_slug' (port-forward hit another spoke)"; st=""; st_status=""; fi
  [ -n "$st" ] && res PASS "sidecar telemetry" "$(jq -c '{gateway: (.gateway.health // .gateway // .ok), drift: .hashes.drift, backup: .backup.lastResult // .backup.enabled, pack: .pack.version, openclaw: .observedOpenclawVersion // .openclawVersion, chartOpenclaw: .chartOpenclawVersion}' <<<"$st" 2>/dev/null || echo "$st" | head -c 200)" || res FAIL "sidecar telemetry" "no response on :9090"
else res SKIP "sidecar telemetry" "sidecar not enabled for this spoke"; fi

# 2b. Observed OpenClaw runtime version acceptance (#2583): compare the gateway container's own
# installed package metadata against sidecar /status observedOpenclawVersion and reject unsupported
# or unknown runtimes even when the chart default looks supported.
if [ -n "${POD:-}" ]; then
  gw_pkg_ver=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cands = [];
    try {
      const bin = fs.realpathSync("/usr/local/bin/openclaw");
      cands.push(path.join(path.dirname(bin), "package.json"));
      cands.push(path.join(path.dirname(bin), "..", "package.json"));
    } catch {}
    cands.push("/opt/openclaw/lib/node_modules/openclaw/package.json");
    for (const p of cands) {
      try {
        const d = JSON.parse(fs.readFileSync(p, "utf8"));
        if (d && d.name === "openclaw" && typeof d.version === "string" && d.version.trim()) {
          process.stdout.write(d.version.trim());
          process.exit(0);
        }
      } catch {}
    }
  ' 2>/dev/null || true)
  oc_st_tmp=$(mktemp)
  printf '%s' "${st_status:-{}}" > "$oc_st_tmp"
  oc_args=(--sidecar-status "$oc_st_tmp" --gateway-version "${gw_pkg_ver:-}")
  [ "$HAS_SIDECAR" = 1 ] && oc_args+=(--require-sidecar-observed)
  if oc_out=$(python3 "$LIB_DIR/openclaw_version_check.py" "${oc_args[@]}" 2>&1); then
    res PASS "openclaw runtime version" "$oc_out"
  else
    res FAIL "openclaw runtime version" "$oc_out"
  fi
  rm -f "$oc_st_tmp"
else
  res FAIL "openclaw runtime version" "no running gateway pod to observe OpenClaw runtime version"
fi

# 3. overlay files + roster --------------------------------------------------------------------------------
sec_read_var "tenant--$SLUG--GATEWAY_AUTH_TOKEN" GWT || GWT=""
if [ $HAS_SIDECAR = 1 ]; then
  ov=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cd /state/overlay && ls agents.local.json5 accounts.local.json5 bindings.local.json5 mcp.local.json5 2>&1' | tr '\n' ' ')
  grep -q 'No such' <<<"$ov" && res FAIL "overlay files" "$ov" || res PASS "overlay files" "$ov"
  ENTRIES_EXPECTED=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/agents.local.json5' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const J=require("json5");console.log(Object.keys(J.parse(s).entries||{}).length)}catch(e){console.log(-1)}})' 2>/dev/null || echo -1)
  [ "$ENTRIES_EXPECTED" = -1 ] && ENTRIES_EXPECTED=$(NODE_PATH=/usr/lib/node_modules/openclaw/node_modules node -e 'const J=require("json5");let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(Object.keys(J.parse(s).entries||{}).length))' <<<"$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/agents.local.json5')" 2>/dev/null || echo -1)
else res SKIP "overlay files" "no sidecar container to list /state"; ENTRIES_EXPECTED=-1; fi
# 3b. every enabled Mattermost account has a route binding. OpenClaw 2026.9.5 with agents.ownership=explicit and more
# than one agent does not pick an owner for an unbound account: the inbound message is dropped with
# "AgentSelectionRequiredError: ... account default routing has no explicit owner" (otherwise DMs to
# the default account, the main persona's bot, went unanswered). The `default` account is the base channel's own
# botToken; the overlay accounts are the personas' bots. convert-overlay.py emits the default -> main route.
mm_on=$(axle_kubectl -n "$AXLE_NS" get cm openclaw-base -o jsonpath='{.data.openclaw\.json}' | jq -r '.channels.mattermost.enabled // false' 2>/dev/null || echo false)
if [ $HAS_SIDECAR = 1 ] && [ "$mm_on" = true ]; then
  ovd=$(mktemp -d); chmod 700 "$ovd"
  axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/accounts.local.json5 2>/dev/null' > "$ovd/accounts.local.json5" || true
  axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/bindings.local.json5 2>/dev/null' > "$ovd/bindings.local.json5" || true
  json5_to_json "$ovd/accounts.local.json5" > "$ovd/accounts.json" 2>/dev/null || echo '{}' > "$ovd/accounts.json"
  json5_to_json "$ovd/bindings.local.json5" > "$ovd/bindings.json" 2>/dev/null || echo '[]' > "$ovd/bindings.json"
  unbound=$(python3 - "$ovd/accounts.json" "$ovd/bindings.json" <<'PY'
import json, sys
acc = json.load(open(sys.argv[1])) or {}; b = json.load(open(sys.argv[2])) or []
accounts = ((acc.get('mattermost') or {}).get('accounts') or {}) if isinstance(acc, dict) else {}
ids = {'default'} | {k for k, v in accounts.items() if isinstance(v, dict) and v.get('enabled', True) is not False}
bound = set()
for x in (b if isinstance(b, list) else []):
    m = (x.get('match') or {}) if isinstance(x, dict) else {}
    if isinstance(x, dict) and x.get('type', 'route') == 'route' and m.get('channel') == 'mattermost' and x.get('agentId'):
        bound.add(m.get('accountId', 'default'))
print(f"{len(ids)}\t{' '.join(sorted(ids - bound))}")
PY
)
  rm -rf "$ovd"; n_acc=${unbound%%	*}; missing=${unbound#*	}
  if [ -z "$missing" ]; then res PASS "mattermost route bindings" "$n_acc enabled accounts (incl. default), every one bound to an agent"
  else res FAIL "mattermost route bindings" "unbound accounts: $missing (add {type: route, agentId: <id>, match: {channel: mattermost, accountId: <account>}} to bindings.local.json5 and issue the restart directive)"; fi
elif [ $HAS_SIDECAR = 1 ]; then res SKIP "mattermost route bindings" "channels.mattermost not enabled in the base"
else res SKIP "mattermost route bindings" "no sidecar"; fi
# 3c. agent-to-agent core seats. The live allow list is overlay/agent-to-agent.local.json5
# ({enabled, allow}), rewritten at boot from the fleet floor. An empty allow list admits every
# agent of this gateway. Core seats must be listed when the list is non-empty.
if [ $HAS_SIDECAR = 1 ]; then
  a2ad=$(mktemp -d); chmod 700 "$a2ad"
  axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/agent-to-agent.local.json5 2>/dev/null' > "$a2ad/agent-to-agent.local.json5" || true
  if ! json5_to_json "$a2ad/agent-to-agent.local.json5" > "$a2ad/a2a.json" 2>/dev/null; then
    res FAIL "agent-to-agent core seats" "could not read or parse overlay/agent-to-agent.local.json5"
  elif a2a_out=$(python3 "$LIB_DIR/spoke_defaults_check.py" a2a --floor "$a2ad/a2a.json" --core main,engineering,reviewer 2>&1); then
    res PASS "agent-to-agent core seats" "$a2a_out"
  else
    res FAIL "agent-to-agent core seats" "$a2a_out"
  fi
  rm -rf "$a2ad"
else res SKIP "agent-to-agent core seats" "no sidecar"; fi
# 3d. channel DM/group policy. Base ConfigMap owns enable flags (and Teams policy when the fleet
# sets it); overlay accounts own Mattermost account policy. The helper applies the verified
# OpenClaw $include sibling merge and reports each enabled channel/account.
if [ $HAS_SIDECAR = 1 ]; then
  base_json=$(axle_kubectl -n "$AXLE_NS" get cm openclaw-base -o jsonpath='{.data.openclaw\.json}' 2>/dev/null || true)
  if [ -z "$base_json" ]; then
    res FAIL "channel DM/group policy" "could not read ConfigMap openclaw-base"
  else
    mm_on=$(jq -r '.channels.mattermost.enabled // false' <<<"$base_json" 2>/dev/null || echo false)
    ms_on=$(jq -r '.channels.msteams.enabled // false' <<<"$base_json" 2>/dev/null || echo false)
    if [ "$mm_on" = true ] || [ "$ms_on" = true ]; then
      pold=$(mktemp -d); chmod 700 "$pold"
      printf '%s' "$base_json" > "$pold/openclaw.json"
      axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /state/overlay/accounts.local.json5 2>/dev/null' > "$pold/accounts.local.json5" || true
      if ! json5_to_json "$pold/accounts.local.json5" > "$pold/accounts.json" 2>/dev/null; then
        res FAIL "channel DM/group policy" "could not read or parse overlay/accounts.local.json5"
      elif pol_out=$(python3 "$LIB_DIR/spoke_defaults_check.py" policy --base "$pold/openclaw.json" --accounts "$pold/accounts.json" 2>&1); then
        res PASS "channel DM/group policy" "$pol_out"
      else
        res FAIL "channel DM/group policy" "$pol_out"
      fi
      rm -rf "$pold"
    else
      res SKIP "channel DM/group policy" "no enabled mattermost or msteams channel in the base"
    fi
  fi
else res SKIP "channel DM/group policy" "no sidecar"; fi
if [ -n "$GWT" ]; then
  roster=$(GATEWAY_TOKEN="$GWT" node "$LIB_DIR/gateway-rpc.mjs" ws://127.0.0.1:$P_GW agents.list '{}' 2>/dev/null || true)
  n=$(jq -r '.agents|length' <<<"$roster" 2>/dev/null || echo -1)
  legacy_n=$([ -n "$INVJ" ] && jq -r '.personas|length' "$INVJ" || echo -1)
  det="gateway roster=$n ($(jq -r '[.agents[].id]|join(",")' <<<"$roster" 2>/dev/null)); overlay entries=$ENTRIES_EXPECTED; legacy personas=$legacy_n"
  if [ "$n" -gt 0 ] && { [ "$ENTRIES_EXPECTED" = -1 ] || [ "$n" = "$ENTRIES_EXPECTED" ]; }; then
    if [ "$legacy_n" != -1 ] && [ "$n" -lt "$legacy_n" ]; then res FAIL "persona roster" "$det (fewer than legacy)"; else res PASS "persona roster" "$det"; fi
  else res FAIL "persona roster" "$det"; fi
else res SKIP "persona roster" "no gateway token in $STORE for $SLUG"; fi

# 4. memory parity (import manifest) ---------------------------------------------------------------------------
MAN="$WORK/import/manifest.sha256"
if [ -f "$MAN" ] && [ $HAS_SIDECAR = 1 ]; then
  # Verified where the files live (sha256sum -c inside the pod, the runbook's check); a tar round trip to the
  # operator seat lost files with unusual names and reported false "missing" entries.
  total=$(wc -l < "$MAN")
  pres=$(axle kubectl -n "$AXLE_NS" exec -i "$POD" -c sidecar -- sh -c 'cd /state && sha256sum -c - 2>/dev/null | grep -vE ": OK$" | head -20' < "$MAN" || true)
  miss=$(grep -c 'No such file\|FAILED open or read' <<<"$pres" || true); bad=$(grep -c ': FAILED$' <<<"$pres" || true)
  [ -z "$pres" ] && { miss=0; bad=0; }
  detail_bad=$(head -3 <<<"$pres" | cut -c1-120 | tr '\n' ';')
  [ "$miss" = 0 ] && [ "$bad" = 0 ] && res PASS "memory/state parity" "$total files match the import manifest (missing 0, mismatched 0; sha256sum -c in the pod)" || res FAIL "memory/state parity" "$total files, missing $miss, mismatched $bad: $detail_bad"
else res SKIP "memory/state parity" "no import manifest for $SLUG (import-state.sh not run) or no sidecar"; fi

# 5. memorySearch index --------------------------------------------------------------------------------------------
if [ $HAS_SIDECAR = 1 ]; then
  # Current OpenClaw stores memory in each agent's session database. The old
  # runtime/memory/*.sqlite probe misses those stores; ask the memory manager first.
  memory_status=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw memory status --agent main --json 2>/dev/null | python3 "$LIB_DIR/cli-json.py" || true)
  memory_chunks=$(jq -r '.[0].status.chunks // 0' <<<"$memory_status" 2>/dev/null || echo 0)
  memory_vector=$(jq -r '.[0].status.vector.index.state // empty' <<<"$memory_status" 2>/dev/null || true)
  idx=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'ls -la /state/runtime/memory/*.sqlite /state/memory/*.sqlite 2>/dev/null | wc -l')
  logl=$(axle_kubectl -n "$AXLE_NS" logs "$POD" -c gateway --tail=2000 2>/dev/null | grep -ciE 'memory.*(index|embed)' || true)
  if [ "${memory_chunks:-0}" -gt 0 ] && [ "$memory_vector" = complete ]; then res PASS "memorySearch index" "main memory manager: $memory_chunks chunks, vector index complete";
  elif [ "${idx:-0}" -gt 0 ] || [ "${logl:-0}" -gt 0 ]; then res PASS "memorySearch index" "sqlite indexes=$idx, index/embedding log lines=$logl"; else res SKIP "memorySearch index" "no index yet (needs an embedding model through LiteLLM and a first memory query); indexes=$idx"; fi
else res SKIP "memorySearch index" "no sidecar"; fi

# 6. recall test ----------------------------------------------------------------------------------------------------
if [ $SKIP_RECALL = 1 ]; then res SKIP "recall test" "--skip-recall"; elif [ -z "$GWT" ]; then res SKIP "recall test" "no gateway token";
else
  MEM_TMP=""
  MEM="$(latest_dir state)/tree/workspace/MEMORY.md"; [ -f "$MEM" ] || MEM=""
  if [ -z "$MEM" ]; then
    # no legacy snapshot: use whatever MEMORY.md the spoke has (canary dry run)
    MEM=$(mktemp); MEM_TMP=$MEM; [ $HAS_SIDECAR = 1 ] && axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'if [ -f /state/workspace/main/MEMORY.md ]; then cat /state/workspace/main/MEMORY.md; else cat /state/workspace/MEMORY.md 2>/dev/null; fi' > "$MEM" || true
  fi
  facts=$(python3 - "$MEM" <<'PY'
import re, sys
lines = [l.strip(' -*\t') for l in open(sys.argv[1], errors='ignore') if len(l.strip()) > 60 and not l.strip().startswith('#')]
out = []
for l in lines:
    words = [w for w in re.findall(r"[A-Za-z][A-Za-z0-9_-]{5,}", l) if w.lower() not in ('should', 'always', 'never', 'because', 'through', 'without', 'between')]
    if len(words) >= 3:
        out.append((l[:160], max(words[len(words)//2:], key=len)))
    if len(out) == 3: break
for l, w in out: print(f"{w}\t{' '.join(l.split())}")  # one line per fact: tabs/newlines inside the note would split the reader
PY
)
  [ -z "$MEM_TMP" ] || rm -f "$MEM_TMP"
  if [ -z "$facts" ]; then res SKIP "recall test" "MEMORY.md has no usable facts (empty or short)"; else
    probe=$(curl -s -o /dev/null -w '%{http_code}' -m 20 -X POST http://127.0.0.1:$P_GW/v1/chat/completions -H "authorization: Bearer $GWT" -H 'content-type: application/json' -d '{"model":"openclaw/main","messages":[{"role":"user","content":"ping"}]}' || true)
    recall_mode=http; [ "$probe" = 404 ] && recall_mode=memory-search
      hit=0; tot=0; det=""
      while IFS=$'\t' read -r w l; do tot=$((tot+1)); q="From your MEMORY.md, complete or confirm this note and mention the key term verbatim: \"${l:0:90}\""
        if [ "$recall_mode" = memory-search ]; then
          ans=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw memory search "${l:0:90}" --agent main --json 2>/dev/null | python3 "$LIB_DIR/cli-json.py" | jq -r '.results[]? | .snippet // .text // .content // empty' 2>/dev/null || true)
        else
          ans=$(curl -s -m 120 -X POST http://127.0.0.1:$P_GW/v1/chat/completions -H "authorization: Bearer $GWT" -H 'content-type: application/json' -d "$(jq -cn --arg q "$q" '{model:"openclaw/main",messages:[{role:"user",content:$q}]}')" | jq -r '.choices[0].message.content // ""' 2>/dev/null || true)
        fi
        if grep -qi -- "$w" <<<"$ans"; then hit=$((hit+1)); det="$det [$w: recalled]"; else det="$det [$w: missed]"; fi
      done <<<"$facts"
      [ $hit -ge 2 ] && res PASS "recall test" "$hit/$tot facts recalled ($recall_mode)$det" || res FAIL "recall test" "$hit/$tot facts recalled ($recall_mode)$det"
  fi
fi
unset GWT

# 7. skills ---------------------------------------------------------------------------------------------------------
if [ $HAS_SIDECAR = 1 ]; then
  pack_skills=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'ls /axle/pack/skills 2>/dev/null' | sort | tr '\n' ' ')
  # Format v1 manifests list skills as objects (name, owner, ...); grouped skills live under groups/<id>/skills and
  # are not in /axle/pack/skills. Pre-v1 manifests listed plain names.
  manifest_skills=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'cat /axle/pack/pack.yaml 2>/dev/null' | python3 -c 'import sys,yaml
m=yaml.safe_load(sys.stdin) or {}
print(" ".join(sorted((s["name"] if isinstance(s,dict) else str(s)) for s in (m.get("skills") or []) if not (isinstance(s,dict) and s.get("group")))))' 2>/dev/null || true)
  tenant_skills=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c sidecar -- sh -c 'ls /state/tenant-skills 2>/dev/null' | sort | tr '\n' ' ')
  expected_tenant=$( [ -f "$(latest_dir state)/tenant-skills.txt" ] && sort "$(latest_dir state)/tenant-skills.txt" | tr '\n' ' ' || echo "$tenant_skills")
  # shellcheck disable=SC2086,SC2116  # echo $x squeezes the whitespace of both lists before comparing
  if [ "$(echo $pack_skills)" = "$(echo $manifest_skills)" ] && [ "$(echo $tenant_skills)" = "$(echo $expected_tenant)" ]; then res PASS "skill list" "pack: $pack_skills| tenant: ${tenant_skills:-none}"; else res FAIL "skill list" "pack dir [$pack_skills] vs manifest [$manifest_skills]; tenant [$tenant_skills] vs expected [$expected_tenant]"; fi
else res SKIP "skill list" "no sidecar"; fi

# 8. policy: exec denied ----------------------------------------------------------------------------------------------
deny=$(axle_kubectl -n "$AXLE_NS" get cm openclaw-base -o jsonpath='{.data.openclaw\.json}' | jq -c '.tools.deny // .tools.exec // null' 2>/dev/null || true)
pe=$(axle_kubectl -n "$AXLE_NS" get cm openclaw-base -o jsonpath='{.data.openclaw\.json}' | jq -r '.plugins.entries["policy-engine"].enabled // false' 2>/dev/null || true)
if grep -q '"exec"' <<<"$deny" && [ "$pe" = true ]; then res PASS "policy: exec denied" "tools.deny=$deny policy-engine=$pe (base ConfigMap, read-only in the pod)"; else res FAIL "policy: exec denied" "tools=$deny policy-engine=$pe"; fi

# 9. MCP tool call through the governed gateway ------------------------------------------------------------------------
GW_MCP_UP=0
if sec_read_var "tenant--$SLUG--MCP_TOKEN" MCPT && pf platform governed-gateway $P_MCP:8080; then
  GW_MCP_UP=1
  code=$(curl -s -o /tmp/mcp.$$ -w '%{http_code}' -m 30 -X POST http://127.0.0.1:$P_MCP/mcp/planka -H "authorization: Bearer $MCPT" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' || true)
  # grep exits 1 on no match; with pipefail that ended the whole suite silently on a 403 (policy_denied) body.
  tools=$( { grep -o '"name":"[a-z_]*"' /tmp/mcp.$$ 2>/dev/null || true; } | wc -l); reason=$( { jq -r '.error.data.type // .error.message // empty' /tmp/mcp.$$ 2>/dev/null || true; } | head -c 120); rm -f /tmp/mcp.$$
  if [ "$code" = 200 ]; then
    # tools/list never reaches Planka: mcp-planka lists its tools for a tenant it holds no key for. planka_status says
    # whether it does (configured), still without an upstream call. Previously this check passed on tools/list
    # while mcp-planka had started with tenantsConfigured 0 (no Planka key for any tenant).
    scode=$(curl -s -o /tmp/mcps.$$ -w '%{http_code}' -m 30 -X POST http://127.0.0.1:$P_MCP/mcp/planka -H "authorization: Bearer $MCPT" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"planka_status","arguments":{}}}' || true)
    # The status JSON is the tool's text content, so its quotes arrive escaped (\"configured\":true) or plain.
    if grep -q -E '\\?"configured\\?": ?true' /tmp/mcps.$$ 2>/dev/null; then pcfg=yes
    elif grep -q -E '\\?"configured\\?": ?false' /tmp/mcps.$$ 2>/dev/null; then pcfg=no; else pcfg=""; fi
    rm -f /tmp/mcps.$$
    if [ "$pcfg" = no ]; then
      res FAIL "MCP via governed gateway" "tools/list HTTP $code ($tools tool names) but planka_status configured=false: mcp-planka holds no Planka key for $SLUG (int--planka--$SLUG--*_API_KEY; its mcp.start line shows tenantsConfigured)"
    else
      res PASS "MCP via governed gateway" "tools/list HTTP $code, $tools tool names; planka_status ${pcfg:+configured}${pcfg:-unread (HTTP $scode)}"
    fi
  else
    res FAIL "MCP via governed gateway" "HTTP $code ${reason:+($reason; tenant not in hub governedGateway.tenants / mcp.servers.*.tenants?)}"
  fi
  unset MCPT
else res SKIP "MCP via governed gateway" "no MCP token for $SLUG or port-forward failed"; fi

# 9b. The gateway's own path: every tenant mcp.local.json5 entry is the sidecar's loopback proxy, which presents the
# tenant JWT the sidecar mints from the Control API. Check 9 proves the hashed token only; earlier it passed
# while the hub could not sign a tenant JWT and every governed MCP server of the gateway failed to start.
if [ $HAS_SIDECAR = 1 ] && [ -n "${st:-}" ] && jq -e '.mcpJwt' <<<"$st" > /dev/null 2>&1; then
  jerr=$(jq -r '.mcpJwt.lastError.error // empty' <<<"$st" 2>/dev/null || true)
  jport=$(jq -r '.mcpProxy.port // empty' <<<"$st" 2>/dev/null || true)
  if [ "$(jq -r '.mcpJwt.enabled' <<<"$st")" != true ]; then
    res SKIP "MCP via sidecar JWT proxy" "sidecar.mcpJwt is off: the gateway's governed MCP entries must carry tenant--$SLUG--MCP_TOKEN"
  elif [ -n "$jerr" ] || [ "$(jq -r '.mcpJwt.expiresAt // empty' <<<"$st")" = "" ]; then
    res FAIL "MCP via sidecar JWT proxy" "no tenant JWT: ${jerr:-not fetched yet} (hub controlApi.tenantJwt and governedGateway.tenantJwt, platform--control-api--TENANT_JWT_*)"
  elif [ -z "$jport" ]; then
    res PASS "MCP via sidecar JWT proxy" "tenant JWT until $(jq -r '.mcpJwt.expiresAt' <<<"$st") (no loopback proxy on this sidecar)"
  else
    jout=$(axle_kubectl -n "$AXLE_NS" exec -i "$POD" -c sidecar -- node --input-type=module - "$jport" 2> /dev/null <<'JS' || true
const r = await fetch(`http://127.0.0.1:${process.argv[2]}/mcp/planka`, { method: 'POST', signal: AbortSignal.timeout(30000),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).catch((e) => ({ status: null, text: async () => String(e.cause?.code || e.message) }));
const text = await r.text();
let reason = null;
try { const e = JSON.parse(text).error; if (e) reason = String(e.data?.reason || e.data?.type || e.message).slice(0, 120); } catch { if (r.status === null) reason = text.slice(0, 120); }
console.log(JSON.stringify({ status: r.status, tools: (text.match(/"name":"[a-z_]+"/g) || []).length, reason }));
JS
)
    jout=$(grep '^{' <<<"$jout" | tail -1 || true); [ -n "$jout" ] || jout='{}'
    jcode=$(jq -r '.status // "none"' <<<"$jout" 2>/dev/null || echo none)
    jreason=$(jq -r '.reason // empty' <<<"$jout" 2>/dev/null || true)
    [ "$jcode" = 200 ] && res PASS "MCP via sidecar JWT proxy" "tools/list HTTP 200 through 127.0.0.1:$jport, $(jq -r '.tools' <<<"$jout") tool names" ||
      res FAIL "MCP via sidecar JWT proxy" "tools/list HTTP $jcode through 127.0.0.1:$jport${jreason:+ ($jreason)}"
  fi
else res SKIP "MCP via sidecar JWT proxy" "no sidecar /status (sidecar telemetry above)"; fi

# 9c. Planka per-persona keys, bounded reload probe, and expected-board role verification (#2416/#2417) ---
# Emit a single curl -K config header line on stdout (printf is a shell builtin, so secret values never hit argv).
curl_hdr_cfg() {
  local name=$1 val=$2
  val=${val//\\/\\\\}
  val=${val//\"/\\\"}
  printf 'header = "%s: %s"\n' "$name" "$val"
}
planka_meta=$(python3 - "$FLEET_DIR/spokes/$SLUG/modules.yaml" "$(cd "$(dirname "$0")/../fleet" 2>/dev/null && pwd)" <<'PY' 2>/dev/null || true
import json, os, sys
p, ft = sys.argv[1:3]
if not os.path.exists(p):
    sys.exit(0)
try:
    import yaml
    mods = (yaml.safe_load(open(p)) or {}).get("modules") or []
except Exception:
    sys.exit(0)
for m in mods:
    if isinstance(m, dict) and m.get("name") == "planka" and m.get("enabled", True) is not False:
        v = m.get("values") or {}
        if (v.get("module") or {}).get("enabled", True) is False:
            break
        ident = v.get("identities") or {}
        personas = []
        if ident.get("enabled"):
            personas = list(dict.fromkeys([str(x) for x in (ident.get("personas") or []) if x] + ["coding-agent"]))
        proj_cfg = v.get("projects") or {}
        ebr = proj_cfg.get("expectedBoardRoles") or []
        managers = []
        for item in proj_cfg.get("items") or []:
            if isinstance(item, dict):
                for mgr in item.get("managers") or []:
                    ms = str(mgr)
                    if ms and ms != "coding-agent" and ms not in managers:
                        managers.append(ms)
        print(json.dumps({
            "personas": personas,
            "managers": managers,
            "host": (v.get("module") or {}).get("hostname", ""),
            "emailDomain": ident.get("emailDomain", ""),
            "expectedBoardRoles": ebr,
        }))
        break
PY
)
if [ -n "$planka_meta" ]; then
  mapfile -t p_personas < <(jq -r '.personas[]?' <<<"$planka_meta")
  mapfile -t p_managers < <(jq -r '.managers[]?' <<<"$planka_meta")
  p_host=$(jq -r '.host // empty' <<<"$planka_meta")
  p_domain=$(jq -r '.emailDomain // empty' <<<"$planka_meta")
  [ -n "$p_domain" ] || p_domain="${p_host:-boards.$SLUG.$AXLE_DOMAIN}"
  if [ "${#p_personas[@]}" -gt 0 ]; then
    missing_pk=()
    ro_fail_pk=()
    for persona in "${p_personas[@]}"; do
      psec="int--planka--$SLUG--$(printf '%s' "${persona//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY"
      if ! sec_read_var "$psec" PKEY; then
        missing_pk+=("$persona ($psec missing or disabled)")
        continue
      fi
      if [ -n "$p_host" ]; then
        rcode=$(curl_hdr_cfg 'X-Api-Key' "$PKEY" | curl -s -o /dev/null -w '%{http_code}' -m 15 "https://$p_host/api/projects" -K - || true)
        [ "$rcode" = 200 ] || ro_fail_pk+=("$persona (GET /api/projects HTTP $rcode)")
      fi
      unset PKEY
    done
    probe_ok=0
    probe_detail=""
    if [ "${#missing_pk[@]}" = 0 ] && [ "${#ro_fail_pk[@]}" = 0 ] && sec_read_var "tenant--$SLUG--MCP_TOKEN" MCPT && { [ "$GW_MCP_UP" = 1 ] || pf platform governed-gateway $P_MCP:8080; }; then
      GW_MCP_UP=1
      for _try in $(seq "${PLANKA_PROBE_TRIES:-6}"); do
        sc=$(curl_hdr_cfg 'authorization' "Bearer $MCPT" | curl -s -o /tmp/mcpsp.$$ -w '%{http_code}' -m 20 -X POST "http://127.0.0.1:$P_MCP/mcp/planka" -K - -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"planka_status","arguments":{}}}' || true)
        parsed=$(python3 - /tmp/mcpsp.$$ "${p_personas[@]}" <<'PY' 2>/dev/null || true
import json, re, sys
def norm(name):
    return re.sub(r"[^A-Z0-9]+", "_", str(name).upper()).strip("_")
raw = open(sys.argv[1]).read()
want = sys.argv[2:]
doc = json.loads(raw) if raw.strip().startswith("{") else {}
if "result" in doc:
    txt = "".join(c.get("text", "") for c in (doc["result"].get("content") or []) if isinstance(c, dict))
    st = json.loads(txt) if txt.strip().startswith("{") else {}
else:
    st = doc
got = st.get("personasConfigured") or []
got_norm = {norm(p) for p in got}
miss = [p for p in want if norm(p) not in got_norm]
print(json.dumps({"ok": bool(st.get("configured")) and not miss, "miss": miss, "got": got}))
PY
)
        rm -f /tmp/mcpsp.$$
        [ -n "$parsed" ] || parsed='{}'
        if [ "$(jq -r '.ok // false' <<<"$parsed")" = true ]; then
          probe_ok=1
          probe_detail="all ${#p_personas[@]} persona keys projected & live (${p_personas[*]})"
          break
        fi
        probe_detail="HTTP $sc missing=$(jq -c '.miss // []' <<<"$parsed") got=$(jq -c '.got // []' <<<"$parsed")"
        [ "$_try" -lt "${PLANKA_PROBE_TRIES:-6}" ] && sleep "${PLANKA_PROBE_SLEEP:-2}"
      done
      unset MCPT
    elif [ "${#missing_pk[@]}" -gt 0 ]; then
      probe_detail="missing/disabled secret(s): ${missing_pk[*]}"
    elif [ "${#ro_fail_pk[@]}" -gt 0 ]; then
      probe_detail="read-only board probe failed: ${ro_fail_pk[*]}"
    else
      probe_detail="governed-gateway port-forward/token unavailable"
    fi
    [ "$probe_ok" = 1 ] && res PASS "planka persona keys" "$probe_detail" || res FAIL "planka persona keys" "$probe_detail"
  fi
  ebr_n=$(jq -r '.expectedBoardRoles | length' <<<"$planka_meta")
  if [ "${ebr_n:-0}" -gt 0 ]; then
    # Prefer legacy tenant admin key if present; on fresh persona-only installs use a configured manager/main/persona key.
    ebr_key_candidates=("int--planka--$SLUG--API_KEY")
    for mgr in "${p_managers[@]:-}"; do
      [ -n "$mgr" ] || continue
      ebr_key_candidates+=("int--planka--$SLUG--$(printf '%s' "${mgr//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY")
    done
    ebr_key_candidates+=("int--planka--$SLUG--MAIN_API_KEY")
    for persona in "${p_personas[@]:-}"; do
      [ -n "$persona" ] && [ "$persona" != "coding-agent" ] || continue
      ebr_key_candidates+=("int--planka--$SLUG--$(printf '%s' "${persona//-/_}" | tr '[:lower:]' '[:upper:]')_API_KEY")
    done
    ebr_key_candidates+=("int--planka--$SLUG--CODING_AGENT_API_KEY")
    PADMIN=""; ebr_key_src=""
    if [ -n "$p_host" ]; then
      declare -A _seen_ebr_keys=()
      for cand in "${ebr_key_candidates[@]}"; do
        [ -n "${_seen_ebr_keys[$cand]:-}" ] && continue
        _seen_ebr_keys[$cand]=1
        if sec_read_var "$cand" PADMIN; then
          ebr_key_src="$cand"
          break
        fi
      done
      unset _seen_ebr_keys
    fi
    if [ -n "$p_host" ] && [ -n "$PADMIN" ]; then
      ebr_tmp=$(mktemp -d); chmod 700 "$ebr_tmp"
      u_code=$(curl_hdr_cfg 'X-Api-Key' "$PADMIN" | curl -s -m 20 -o "$ebr_tmp/users.json" -w '%{http_code}' "https://$p_host/api/users" -K - || true)
      pr_code=$(curl_hdr_cfg 'X-Api-Key' "$PADMIN" | curl -s -m 20 -o "$ebr_tmp/projects.json" -w '%{http_code}' "https://$p_host/api/projects" -K - || true)
      ebr_res=$(PLANKA_VERIFY_API_KEY="$PADMIN" python3 - "$planka_meta" "$p_domain" "$p_host" "$ebr_tmp/users.json" "$ebr_tmp/projects.json" "$u_code" "$pr_code" <<'PY'
import json, os, subprocess, sys
meta = json.loads(sys.argv[1])
domain, host, u_path, pr_path, u_code, pr_code = sys.argv[2:8]
padmin = os.environ.get("PLANKA_VERIFY_API_KEY", "")
padmin_esc = padmin.replace("\\", "\\\\").replace('"', '\\"')
if u_code != "200" or pr_code != "200":
    print(json.dumps({"ok": 0, "prereqs": [f"Planka read-only API query failed (users HTTP {u_code}, projects HTTP {pr_code})"]}))
    sys.exit(0)
try:
    users = (json.loads(open(u_path).read() or "{}").get("items") or [])
    pr = json.loads(open(pr_path).read() or "{}")
except Exception as exc:
    print(json.dumps({"ok": 0, "prereqs": [f"Planka API returned invalid JSON: {exc}"]}))
    sys.exit(0)
projects = pr.get("items") or []
boards = ((pr.get("included") or {}).get("boards") or [])
prereqs = []
ok = 0
board_cache = {}
for item in meta.get("expectedBoardRoles") or []:
    proj_name = item.get("project", "")
    persona = item.get("persona", "")
    want_role = item.get("role", "")
    board_filter = item.get("board", "")
    if persona == "coding-agent":
        uid = next((u.get("id") for u in users if u.get("username") == "coding_agent"), "")
    else:
        uname = persona.replace("-", "_")
        email = f"{uname}@{domain}".lower()
        uid = next((u.get("id") for u in users if u.get("username") == uname or (u.get("email") or "").lower() == email), "")
    if not uid:
        prereqs.append(f"PREREQUISITE {proj_name}/{persona}: missing Planka user (expected {want_role})")
        continue
    pid = next((p.get("id") for p in projects if p.get("name") == proj_name and p.get("ownerProjectManagerId") is None), "")
    if not pid:
        prereqs.append(f"PREREQUISITE {proj_name}/{persona}: shared project not found (expected {want_role})")
        continue
    pboards = [b for b in boards if b.get("projectId") == pid and (not board_filter or b.get("name") == board_filter)]
    if not pboards:
        prereqs.append(f"PREREQUISITE {proj_name}/{persona}: no board found (expected {want_role})")
        continue
    for b in pboards:
        bid = b.get("id", "")
        if bid not in board_cache:
            # Invoke curl (same stubbed/real CLI on PATH) read-only passing X-Api-Key via stdin (-K -) so no key reaches argv.
            res = subprocess.run(
                ["curl", "-s", "-m", "20", f"https://{host}/api/boards/{bid}", "-K", "-"],
                input=f'header = "X-Api-Key: {padmin_esc}"\n',
                capture_output=True, text=True
            )
            board_cache[bid] = json.loads(res.stdout or "{}") if res.returncode == 0 and res.stdout.strip().startswith("{") else {}
        mems = ((board_cache[bid].get("included") or {}).get("boardMemberships") or [])
        got = next((m.get("role") for m in mems if m.get("userId") == uid), "")
        if not got:
            prereqs.append(f"PREREQUISITE {proj_name}/{b.get('name', bid)}/{persona}: missing board membership (expected {want_role}; never auto-granted)")
        elif got != want_role:
            prereqs.append(f"PREREQUISITE {proj_name}/{b.get('name', bid)}/{persona}: role '{got}' != expected '{want_role}' (never broadened)")
        else:
            ok += 1
print(json.dumps({"ok": ok, "prereqs": prereqs}))
PY
)
      rm -rf "$ebr_tmp"
      unset PADMIN
      [ -n "$ebr_res" ] || ebr_res='{}'
      if jq -e '(.prereqs | type == "array" and length == 0) and (.ok | type == "number")' <<<"$ebr_res" >/dev/null 2>&1; then
        res PASS "planka expected board roles" "$(jq -r '.ok' <<<"$ebr_res") board assignment(s) verified read-only without broadening (key: $ebr_key_src)"
      else
        res FAIL "planka expected board roles" "$(jq -r 'if (.prereqs | type == "array" and length > 0) then (.prereqs | join("; ")) else "expected board role check produced invalid output" end' <<<"$ebr_res" 2>/dev/null || echo 'expected board role check produced invalid output')"
      fi
    else
      res FAIL "planka expected board roles" "missing Planka host or readable Planka API key (checked int--planka--$SLUG--API_KEY and configured persona keys)"
    fi
  fi
fi

# 9d. HTTP MemPalace readiness (secret enabled, gateway-tokens synced, mempalace-hub ready, two-session write) ----
mp_meta=$(python3 - "$FLEET_DIR/spokes/$SLUG/values.yaml" <<'PY' 2>/dev/null || true
import json, os, sys
p = sys.argv[1]
if not os.path.exists(p):
    sys.exit(0)
try:
    import yaml
    d = yaml.safe_load(open(p)) or {}
except Exception:
    sys.exit(0)
mp = ((d.get("gateway") or {}).get("memory") or {}).get("mempalace") or {}
if mp.get("enabled", True) is not False and str(mp.get("transport") or "stdio") == "http":
    print(json.dumps({"port": int(mp.get("httpPort") or 8097), "key": str(mp.get("tokenKey") or "MEMPALACE_HUB_TOKEN")}))
PY
)
if [ -n "$mp_meta" ]; then
  mp_port=$(jq -r '.port' <<<"$mp_meta")
  mp_key=$(jq -r '.key' <<<"$mp_meta")
  mp_errs=()
  if ! sec_read_var "tenant--$SLUG--$mp_key" MPT; then
    mp_errs+=("missing or disabled secret tenant--$SLUG--$mp_key")
  fi
  unset MPT
  if ! axle_kubectl -n "$AXLE_NS" get secret gateway-tokens -o "jsonpath={.data.$mp_key}" 2>/dev/null | grep -q .; then
    mp_errs+=("spoke/$AXLE_NS gateway-tokens missing $mp_key (ExternalSecret not synced)")
  fi
  if [ -z "${POD:-}" ] || ! grep -q 'mempalace-hub=true' <<<"${ready:-}"; then
    mp_errs+=("mempalace-hub container not ready in $AXLE_NS gateway pod")
  fi
  if [ "${#mp_errs[@]}" = 0 ]; then
    mp_out=$(axle_kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- node --input-type=module - "$mp_port" "$mp_key" 2>/dev/null <<'JS' || true
const [port, key] = process.argv.slice(-2);
const tok = process.env[key] || '';
if (!tok) { console.log(JSON.stringify({ ok: false, error: `env ${key} missing in gateway pod` })); process.exit(0); }
const url = `http://127.0.0.1:${port}/mcp`;
const hdrs = { authorization: `Bearer ${tok}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
async function probeSession(i) {
  const r1 = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(15000), headers: hdrs,
    body: JSON.stringify({ jsonrpc: '2.0', id: i * 10 + 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: `verify-${i}`, version: '1' } } }) });
  if (!r1.ok) throw new Error(`session ${i} initialize HTTP ${r1.status}`);
  const sid = r1.headers.get('mcp-session-id');
  const h2 = sid ? { ...hdrs, 'mcp-session-id': sid } : hdrs;
  const r2 = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(15000), headers: h2,
    body: JSON.stringify({ jsonrpc: '2.0', id: i * 10 + 2, method: 'tools/call', params: { name: 'mempalace_status', arguments: {} } }) });
  const txt = await r2.text();
  if (!r2.ok || txt.includes('-32001')) throw new Error(`session ${i} probe HTTP ${r2.status}: ${txt.slice(0, 120)}`);
}
try {
  await Promise.all([probeSession(1), probeSession(2)]);
  console.log(JSON.stringify({ ok: true, sessions: 2 }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 160) }));
}
JS
)
    mp_out=$(grep '^{' <<<"$mp_out" | tail -1 || true)
    [ -n "$mp_out" ] || mp_out='{}'
    if [ "$(jq -r '.ok // false' <<<"$mp_out")" = true ]; then
      res PASS "mempalace http hub" "secret enabled, gateway-tokens synced ($mp_key), mempalace-hub ready, 2-session probe ok"
    else
      res FAIL "mempalace http hub" "$(jq -r '.error // "HTTP writer probe failed"' <<<"$mp_out")"
    fi
  else
    res FAIL "mempalace http hub" "$(IFS='; '; echo "${mp_errs[*]}")"
  fi
fi

# 10. modules ---------------------------------------------------------------------------------------------------------------
if [ -f "$FLEET_DIR/spokes/$SLUG/modules.yaml" ]; then
  while read -r name host; do
    [ -n "$name" ] || continue
    # Only the fields verify-hook.py reads: a whole Application status grows with every sync (rag-api reached
    # 163 KB) and must never travel as a command-line argument (Linux caps one at 128 KiB: jq refused it).
    app_json=$(axle_kubectl -n argocd get application "$AXLE_NS-$name" -o json 2>/dev/null | jq -c '{spec: {destination: .spec.destination},
      status: {sync: {status: .status.sync.status}, health: {status: .status.health.status},
               operationState: (.status.operationState // {} | {phase, finishedAt,
                 syncResult: {resources: [(.syncResult.resources // [])[] | select(.kind == "Job") | {kind, name, namespace, hookType, hookPhase}]}})}}' || true)
    [ -n "$app_json" ] || app_json='{}'
    app=$(jq -r '(.status.sync.status // "absent") + "/" + (.status.health.status // "absent")' <<<"$app_json" 2>/dev/null || echo absent)
    # A finished hook expires by TTL. Only a confirmed NotFound (empty JSON with
    # --ignore-not-found) may fall back to Argo's latest successful PostSync record.
    job_json=$(axle_kubectl -n "$AXLE_NS" get job "module-$name-verify" --ignore-not-found -o json 2>/dev/null) || job_json='{"lookup_error":true}'
    verify=$(printf '{"app": %s, "job": %s}' "$app_json" "${job_json:-null}" |
      python3 "$LIB_DIR/verify-hook.py" "module-$name-verify" || echo unavailable)
    if [ -n "$host" ]; then
      code=$(curl -s -o /dev/null -w '%{http_code}' -m 20 "https://$host/" || true); loc=$(curl -s -o /dev/null -w '%{redirect_url}' -m 20 "https://$host/" || true)
      sso="HTTP $code"; grep -q "realms/client-$SLUG" <<<"$loc" && sso="$sso -> realm client-$SLUG"; [ "$code" = 200 ] && sso="$sso (public page; OIDC at login)"
    else
      # in-namespace module without a hostname (rag-api): the verify hook is the reachability check
      code=200; sso="no hostname (in-namespace service; verify hook is the probe)"
    fi
    if [ "$app" = "Synced/Healthy" ] && grep -qw Complete <<<"$verify" && { [ "$code" = 200 ] || [ "$code" = 302 ]; }; then res PASS "module $name" "$app, verify $verify, $sso"; else res FAIL "module $name" "$app, verify $verify, $sso"; fi
  done < <(python3 -c "import yaml; [print(m['name'], m.get('values',{}).get('module',{}).get('hostname','')) for m in (yaml.safe_load(open('$FLEET_DIR/spokes/$SLUG/modules.yaml')) or {}).get('modules',[]) if m.get('enabled', True)]")
  if [ $DATA_COUNTS = 1 ]; then
    hosts=$(mktemp); python3 -c "import yaml; [print(f\"{m.get('values',{}).get('module',{}).get('hostname','')}\t/\t{m['name']}:\") for m in (yaml.safe_load(open('$FLEET_DIR/spokes/$SLUG/modules.yaml')) or {}).get('modules',[])]" > "$hosts"
    now=$(MIGRATE_HOME="$MIGRATE_HOME" FLEET_DIR="$FLEET_DIR" bash "$LIB_DIR/data-counts.sh" axle "$SLUG" "$hosts" 2>/dev/null || echo '{}'); rm -f "$hosts"
    legacy=$([ -n "$INVJ" ] && jq -c '.data_counts // {}' "$INVJ" || echo '{}')
    if [ "$legacy" = '{}' ]; then res SKIP "module data counts" "no legacy baseline (inventory.sh --data-counts not run); Axle now: $now"; elif [ "$(jq -S . <<<"$now")" = "$(jq -S . <<<"$legacy")" ]; then res PASS "module data counts" "$now == legacy"; else res FAIL "module data counts" "axle $now vs legacy $legacy"; fi
  else res SKIP "module data counts" "--data-counts not given (reads module API keys)"; fi
else res SKIP "modules" "no modules.yaml for $SLUG"; fi
# 10b. source/target parity (cross-cloud move) ----------------------------------------------------------------------
if [ $PARITY = 1 ]; then
  hostsfile() { python3 - "$1/spokes/$SLUG/modules.yaml" <<'PY'
import os, sys, yaml
f = sys.argv[1]
for m in ((yaml.safe_load(open(f)) or {}).get('modules') or []) if os.path.exists(f) else []:
    print(f"{((m.get('values') or {}).get('module') or {}).get('hostname', '')}\t/\t{m['name']}:")
PY
  }
  hs=$(mktemp); ht=$(mktemp); hostsfile "$SOURCE_FLEET_DIR" > "$hs"; hostsfile "$FLEET_DIR" > "$ht"
  src_counts=$(bash "$LIB_DIR/data-counts.sh" source "$SLUG" "$hs" 2>/dev/null || echo '{}')
  tgt_counts=$(bash "$LIB_DIR/data-counts.sh" axle "$SLUG" "$ht" 2>/dev/null || echo '{}'); rm -f "$hs" "$ht"
  PAR="$WORK/tests/parity-$TS.json"
  pdet=$(python3 - "$PAR" "$src_counts" "$tgt_counts" "$SOURCE_NS" "$AXLE_NS" "$PROVIDER" <<'PY'
import json, sys
out, s, t, sns, tns, provider = sys.argv[1:7]
s, t = json.loads(s or '{}'), json.loads(t or '{}')
diff = {}
for mod in sorted(set(s) | set(t)):
    a, b = s.get(mod), t.get(mod)
    if a == b:
        continue
    if isinstance(a, dict) and isinstance(b, dict):
        diff[mod] = {k: {'source': a.get(k), 'target': b.get(k)} for k in sorted(set(a) | set(b)) if a.get(k) != b.get(k)}
    else:
        diff[mod] = {'source': a, 'target': b}
rep = {'source': {'namespace': sns, 'counts': s}, 'target': {'namespace': tns, 'provider': provider, 'counts': t},
       'equal': not diff and bool(s), 'diff': diff}
json.dump(rep, open(out, 'w'), indent=1)
print(('equal' if rep['equal'] else 'DIFF') + ' ' + json.dumps(diff if diff else t)[:300])
PY
)
  if [ "$src_counts" = '{}' ]; then res SKIP "source/target parity" "no source counts (source fleet hostnames or source Secret Manager keys missing); $PAR"
  elif [[ "$pdet" == equal* ]]; then res PASS "source/target parity" "${pdet#equal } ($PAR)"; else res FAIL "source/target parity" "${pdet#DIFF } ($PAR)"; fi
fi

# 11. Pulse --------------------------------------------------------------------------------------------------------------------
PH=$(fleet_values pulse-values.yaml "d['pulse']['hostname']")
if [ -n "$PH" ]; then
  h=$(curl -s -o /dev/null -w '%{http_code}' -m 20 "https://$PH/api/healthz" || true); r=$(curl -s -m 20 "https://$PH/api/readyz" || true)
  dash=$(obj_ls "$(tenant_object_url "$SLUG" dashboards)/dashboards" 2>/dev/null | grep -c '\.json$' || true)
  legacy_dash=$([ -n "$INVJ" ] && jq -r '[.buckets[] | select(.bucket|test("dashboards")) | .dashboards // 0] | add // 0' "$INVJ" || echo 0)
  if [ "$h" = 200 ] && grep -q '"ready":true' <<<"$r"; then
    if [ "$dash" -ge "${legacy_dash:-0}" ]; then res PASS "pulse" "healthz $h, readyz $(jq -c '{ready,identity}' <<<"$r" 2>/dev/null), dashboards $dash (legacy $legacy_dash)"; else res FAIL "pulse" "healthy but dashboards $dash < legacy $legacy_dash"; fi
  else res FAIL "pulse" "healthz $h readyz $(head -c 120 <<<"$r")"; fi
else res SKIP "pulse" "pulse.hostname not set in the spoke values"; fi

# pulse-config: module ids and console link-outs (#1214/#1216). Read-only. The chart sorts PULSE_MODULES.
pulse_cm=$(mktemp)
if axle_kubectl -n "spoke-$SLUG" get cm pulse-config -o json > "$pulse_cm" 2>"$pulse_cm.err"; then
  if python3 "$LIB_DIR/pulse_config_check.py" spoke --modules "$FLEET_DIR/spokes/$SLUG/modules.yaml" --cm "$pulse_cm" >"$pulse_cm.out" 2>"$pulse_cm.err"; then
    res PASS "pulse config" "$(head -1 "$pulse_cm.out")"
  else res FAIL "pulse config" "$(tail -1 "$pulse_cm.err")"; fi
else res FAIL "pulse config" "no ConfigMap spoke-$SLUG/pulse-config: $(tail -1 "$pulse_cm.err")"; fi
if [ -f "$FLEET_DIR/hub/pulse-values.yaml" ]; then
  if axle_kubectl -n hub get cm pulse-config -o json > "$pulse_cm" 2>"$pulse_cm.err"; then
    if python3 "$LIB_DIR/pulse_config_check.py" hub --values "$FLEET_DIR/hub/pulse-values.yaml" --cm "$pulse_cm" >"$pulse_cm.out" 2>"$pulse_cm.err"; then
      res PASS "hub pulse config" "$(head -1 "$pulse_cm.out")"
    else res FAIL "hub pulse config" "$(tail -1 "$pulse_cm.err")"; fi
  else res SKIP "hub pulse config" "no ConfigMap hub/pulse-config"; fi
fi
rm -f "$pulse_cm" "$pulse_cm.out" "$pulse_cm.err"

# 12. budget key -----------------------------------------------------------------------------------------------------------------
if sec_read_var "tenant--$SLUG--LLM_PROXY_KEY" LLMK && pf platform llm-proxy $P_LLM:4000; then
  code=$(curl -s -o /tmp/llm.$$ -w '%{http_code}' -m 60 -X POST http://127.0.0.1:$P_LLM/v1/chat/completions -H "authorization: Bearer $LLMK" -H 'content-type: application/json' -d '{"model":"default","messages":[{"role":"user","content":"Reply with the word pong."}],"max_tokens":5}' || true)
  [ "$code" = 200 ] && res PASS "LiteLLM tenant key" "chat completion HTTP $code (budgeted virtual key)" || res FAIL "LiteLLM tenant key" "HTTP $code $(jq -c '.error.type // .error' /tmp/llm.$$ 2>/dev/null)"
  rm -f /tmp/llm.$$; unset LLMK
else res SKIP "LiteLLM tenant key" "no LLM_PROXY_KEY for $SLUG or port-forward failed"; fi

# 13. sidecar backup object -------------------------------------------------------------------------------------------------------
BKU="$(tenant_object_url "$SLUG" backups)/$SLUG"
# On azure the storage account admits only the nodes subnet, its private endpoint and the operator addresses, and the
# installer identity holds no data role on tenant containers ("cannot list ...: az login" from the install
# runner). List through the tenant's own sidecar instead: its identity and objects module, the same JSON shape.
sidecar_list_json() { # sidecar_list_json <az:// prefix> -> [{"name","md5","size"}] relative to the prefix
  local errf; errf=$(mktemp)
  if sidecar_list_raw "$1" 2>"$errf"; then rm -f "$errf"; return 0; fi
  echo "objects: cannot list $1 from the sidecar of $POD: $(grep -v '^[[:space:]]*$' "$errf" | tail -1)" >&2; rm -f "$errf"; return 1
}
sidecar_list_raw() {
  axle_kubectl -n "$AXLE_NS" exec -i "$POD" -c sidecar -- node --input-type=module - "$1" <<'JS'
const prefix = process.argv[process.argv.length - 1].replace(/\/?$/, '/');
const env = process.env;
const provider = (env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase();
const azure = { tenantId: env.AZURE_TENANT_ID || '', clientId: env.AZURE_CLIENT_ID || '', federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
  authorityHost: env.AZURE_AUTHORITY_HOST || 'https://login.microsoftonline.com' };
try {
  const idm = await import('/app/src/identity.js');
  const om = await import('/app/src/objects/objects.js');
  const identity = idm.createIdentity({ cloud: { provider, azure }, gcpCredentialsPath: env.GOOGLE_APPLICATION_CREDENTIALS || '' });
  const objects = om.createObjects({ token: (s) => identity.token(s), ...(env.AZURE_BLOB_ENDPOINT ? { blobEndpoint: env.AZURE_BLOB_ENDPOINT } : {}) });
  const items = await objects.list(prefix);
  const rel = (o) => (o.url && o.url.startsWith(prefix) ? o.url.slice(prefix.length) : String(o.key || '').split('/').pop());
  console.log(JSON.stringify(items.map((o) => ({ name: rel(o), md5: o.md5 || '', size: o.size || 0 }))));
} catch (e) {
  console.error(`objects: cannot list ${prefix} from the sidecar: ${String((e && e.message) || e).slice(0, 200)}`);
  process.exit(1);
}
JS
}
bk_list_json() { # this machine's az/gcloud first (a workstation in operator_ip_ranges); on azure, the sidecar if that fails
  local e; e=$(mktemp)
  if obj_list_json "$1" 2>"$e"; then rm -f "$e"; return 0; fi
  if [[ "$1" == az://* ]] && [ -n "${POD:-}" ]; then rm -f "$e"; sidecar_list_json "$1"; return; fi
  cat "$e" >&2; rm -f "$e"; return 1
}
# Fail closed: a listing the store refuses (permission, transport) is reported as such, never as "no archive".
bk_err=$(mktemp)
if ! bk_list=$(bk_list_json "$BKU" 2>"$bk_err"); then res FAIL "sidecar backup" "cannot list $BKU/: $(tail -1 "$bk_err")"; rm -f "$bk_err"
elif rm -f "$bk_err" && bk=$(python3 -c 'import json,sys; print(sum(1 for o in json.load(sys.stdin) if o["name"].startswith("state-") and o["name"].endswith("tar.gz")))' <<<"$bk_list") && [ "${bk:-0}" -gt 0 ]; then
  res PASS "sidecar backup" "$bk state archives in $BKU/"
else
  # The sidecar backs up on sidecar.backupSchedule (fleet values, default every 6 h): a spoke younger than one
  # interval has nothing to show yet. Age of the gateway pod vs the schedule's hour step.
  age=$(( $(date +%s) - $(date -d "$(axle_kubectl -n "$AXLE_NS" get pod "$POD" -o jsonpath='{.metadata.creationTimestamp}' 2>/dev/null || date -u +%Y-%m-%dT%H:%M:%SZ)" +%s) ))
  step_h=$(fleet_values values.yaml "d['sidecar']['backupSchedule']" | grep -oE '\*/[0-9]+' | head -1 | tr -d '*/'); step_h=${step_h:-6}
  if [ "$age" -lt $((step_h*3600)) ]; then res SKIP "sidecar backup" "no archive yet; gateway pod is $((age/60)) min old, first scheduled backup (every ${step_h} h) not due"
  else res FAIL "sidecar backup" "no state-*.tar.gz in $BKU/ (gateway pod $((age/3600)) h old, backups every ${step_h} h)"; fi
fi

# 14. audit stream -----------------------------------------------------------------------------------------------------------------
if sec_read_var platform--control-api--HUB_TOKEN HUB && pf platform control-api $P_CTL:8080; then
  a=$(curl -s -m 20 "http://127.0.0.1:$P_CTL/api/tenants/$SLUG/audit?limit=5" -H "authorization: Bearer $HUB" || true); unset HUB
  n=$(jq -r 'if type=="array" then length else (.items // .events // [] | length) end' <<<"$a" 2>/dev/null || echo 0)
  [ "${n:-0}" -gt 0 ] && res PASS "audit stream" "$n recent events, last: $(jq -r '(if type=="array" then .[0] else (.items // .events)[0] end) | (.type // .event // .eventType // .action // .kind // "event")' <<<"$a" 2>/dev/null)" || res FAIL "audit stream" "no events ($(head -c 100 <<<"$a"))"
else res SKIP "audit stream" "no hub token or port-forward failed"; fi

# 15. secrets synced ------------------------------------------------------------------------------------------------------------------
es=$(axle_kubectl -n "$AXLE_NS" get externalsecret -o jsonpath='{range .items[*]}{.metadata.name}={.status.conditions[0].reason} {end}' 2>/dev/null || true)
grep -q 'SecretSynced' <<<"$es" && ! grep -qE 'SecretSyncedError|Error' <<<"$es" && res PASS "secrets synced" "$es" || res FAIL "secrets synced" "$es"

# ---- report ---------------------------------------------------------------------------------------------------------------------------
{
  echo "# Spoke test: \`$SLUG\` ($TS)"; echo
  echo "Run by \`axle/tools/migrate/test-spoke.sh $SLUG\` against \`$AXLE_NS\` (\`$HOST\`) in \`$PROJECT\`. PASS $PASSES, FAIL $FAILS, SKIP $SKIPS. Tokens were read from $STORE into shell variables only."; echo
  echo "| check | result | detail |"; echo "|---|---|---|"; printf '%s\n' "${ROWS[@]}"; echo
  echo "Log: \`$LOG_FILE\`."
} | redact > "$REPORT"
log "report: $REPORT (PASS $PASSES, FAIL $FAILS, SKIP $SKIPS)"
if [ $FLEET_DOC = 1 ]; then mkdir -p "$FLEET_DIR/docs/migration"; cp "$REPORT" "$FLEET_DIR/docs/migration/"; log "copied to $FLEET_DIR/docs/migration/$(basename "$REPORT")"; fi
if [ -n "$REPORT_OUT" ]; then mkdir -p "$(dirname "$REPORT_OUT")"; cp "$REPORT" "$REPORT_OUT"; log "copied to $REPORT_OUT"; fi
[ $FAILS = 0 ]
