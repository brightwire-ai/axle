#!/usr/bin/env bash
# Model probe gate (plan unit A10): every entry of llm/models.yaml answers through the platform LiteLLM proxy before
# any key is minted on it. One small request per entry with the master key (chat, embeddings at rag-api's 1,536
# dimensions, rerank); a missing Foundry deployment (404), zero quota (429) or a broken workload identity (401/403)
# stops the install with the cause named. The table goes to the job summary. LLM_PROXY_URL skips the port-forward
# (tests); LLM_PORT picks the local port (default 14001). Needs python3 (and curl for the port-forward check).
. "$(dirname "$0")/lib.sh"
need python3
vault=$(meta platformVault)
kv_to_file "$vault" platform--llm-proxy--MASTER-KEY "$RUN/probe-mk" || die "platform--llm-proxy--MASTER-KEY is missing (secrets.sh)"
PF=""
stop() { [ -z "$PF" ] || kill "$PF" 2> /dev/null || true; PF=""; rm -f "$RUN/probe-mk"; }
trap stop EXIT
base="${LLM_PROXY_URL:-}"
if [ -z "$base" ]; then
  need curl
  port="${LLM_PORT:-14001}"
  "$KUBECTL" -n platform port-forward svc/llm-proxy "$port:4000" > /dev/null 2>&1 & PF=$!
  for _ in $(seq 30); do curl -s -o /dev/null "http://127.0.0.1:$port/health/liveliness" && break; sleep 1; done
  base="http://127.0.0.1:$port"
fi
rc=0
python3 "$(dirname "$0")/llm_probe.py" --base "$base" --key-file "$RUN/probe-mk" --catalog "$FLEET/llm/models.yaml" \
  --yamlio "$AXLE/tools/fleet" --report "$RUN/models.md" > /dev/null || rc=$?
{ echo "### Model probe"; echo; cat "$RUN/models.md" 2> /dev/null || echo "no report"; echo; } | summary
[ "$rc" = 0 ] || { cat "$RUN/models.md" >&2 2> /dev/null || true; die "the model probe failed (table above and in the job summary)"; }
log "$(head -1 "$RUN/models.md")"
