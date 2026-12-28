#!/usr/bin/env bash
# PostSync verification suite for the rag-api module (M5, M10). Exit 0 = commissioned.
#   1. health: GET /health -> 200 with db=ok and schema=ok
#   2. auth:   POST /search without a token -> 401; with a wrong token -> 403 (fail closed)
#   3. probe:  ingest a probe document, search for it with the tenant token, expect it as the
#              top hit (embeddings through llm-proxy end to end), then delete it
#   4. v2 (rag-api >= 0.4.0): the probe is the top hit in lexical and hybrid modes with a
#              collection filter and carries a citation; GET /status answers with schema >= 3
#   5. maintenance (MAINTENANCE_PURGE_UNEMBEDDED=true): purge documents without embedded chunks
#              once and log the count (R-D7)
# The contract exercised here is exactly what the rag-search skill sends:
#   POST $RAG_URL/search  Authorization: Bearer $RAG_TOKEN  {"query":..., "top_k": N}
# VERIFY_FORCE_FAIL=true fails after running every check (upgrade/rollback drill).
set -uo pipefail
: "${RAG_URL:?}" "${RAG_TOKEN:?}"
CHECK_PROBE="${CHECK_PROBE:-true}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }
auth=(-H "Authorization: Bearer $RAG_TOKEN" -H 'Content-Type: application/json')

for _ in $(seq 1 36); do
  code=$(curl -sS -o /tmp/health.json -w '%{http_code}' "$RAG_URL/health" || true)
  [ "$code" = 200 ] && jq -e '.status == "ok"' /tmp/health.json >/dev/null 2>&1 && break
  sleep 5
done
if [ "$code" = 200 ] && jq -e '.db == "ok" and .schema == "ok"' /tmp/health.json >/dev/null 2>&1; then
  ok "health: GET /health -> 200 (model $(jq -r .embedding_model /tmp/health.json), $(jq -r .embedding_dimensions /tmp/health.json) dims, auth $(jq -r .auth /tmp/health.json))"
else
  bad "health: GET /health -> $code $(head -c 300 /tmp/health.json 2>/dev/null)"
fi
jq -e '.auth == "bearer"' /tmp/health.json >/dev/null 2>&1 || bad "auth: /health reports auth=$(jq -r .auth /tmp/health.json 2>/dev/null); the API must require a bearer token"

code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"query":"x","top_k":1}' "$RAG_URL/search" || true)
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 401 ] && ok "auth: POST /search without token -> 401" || bad "auth: POST /search without token -> $code (expected 401)"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer not-the-token' -H 'Content-Type: application/json' -d '{"query":"x","top_k":1}' "$RAG_URL/search" || true)
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 403 ] && ok "auth: POST /search with a wrong token -> 403" || bad "auth: POST /search with a wrong token -> $code (expected 403)"

if [ "$CHECK_PROBE" = true ]; then
  probe_id="axle-verify-$(date -u +%s)"
  phrase="axle module verification probe ${probe_id}: the canary tenant keeps its long-term document memory in rag-api"
  body=$(jq -n --arg id "$probe_id" --arg p "$phrase" '{document_id:$id, document_name:"axle-verify-probe", source:("axle://verify/"+$id), metadata:{collection:"axle-verify"}, chunks:[$p, ($p+" second chunk about pgvector cosine search")]}')
  code=$(curl -sS -o /tmp/ingest.json -w '%{http_code}' -X POST "${auth[@]}" -d "$body" "$RAG_URL/ingest" || true)
  if [ "$code" = 200 ]; then
    ok "probe: POST /ingest -> 200 ($(jq -r .chunks_indexed /tmp/ingest.json) chunks embedded through llm-proxy)"
    code=$(curl -sS -o /tmp/search.json -w '%{http_code}' -X POST "${auth[@]}" -d "$(jq -n --arg q "$phrase" '{query:$q, top_k:3}')" "$RAG_URL/search" || true)
    if [ "$code" = 200 ] && jq -e --arg id "$probe_id" '(type == "array") and (.[0].document_id == $id)' /tmp/search.json >/dev/null 2>&1; then
      ok "probe: POST /search -> top hit is the probe (score $(jq -r '.[0].score' /tmp/search.json), $(jq length /tmp/search.json) results)"
    else
      bad "probe: POST /search -> $code, top hit $(jq -c '.[0] | {document_id, score}' /tmp/search.json 2>/dev/null | head -c 200)"
    fi
    if [ "$(jq -r '.schema_version // 0' /tmp/health.json)" -ge 3 ] 2>/dev/null; then
      for mode in lexical hybrid; do
        code=$(curl -sS -o /tmp/search2.json -w '%{http_code}' -X POST "${auth[@]}" -d "$(jq -n --arg q "$probe_id" --arg m "$mode" '{query:$q, top_k:3, mode:$m, filters:{collection:"axle-verify"}}')" "$RAG_URL/search" || true)
        if [ "$code" = 200 ] && jq -e --arg id "$probe_id" '(.[0].document_id == $id) and (.[0].citation.source | startswith("axle://verify/")) and (.[0].retrieval.mode != null)' /tmp/search2.json >/dev/null 2>&1; then
          ok "v2: POST /search mode=$mode -> probe is the top hit with a citation (lexical=$(jq -r '.[0].retrieval.lexical' /tmp/search2.json))"
        else
          bad "v2: POST /search mode=$mode -> $code, top hit $(jq -c '.[0] | {document_id, retrieval}' /tmp/search2.json 2>/dev/null | head -c 200)"
        fi
      done
    fi
    code=$(curl -sS -o /dev/null -w '%{http_code}' -X DELETE "${auth[@]}" "$RAG_URL/documents/$probe_id" || true)
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    [ "$code" = 200 ] && ok "probe: DELETE /documents/$probe_id -> 200" || bad "probe: DELETE -> $code"
  else
    bad "probe: POST /ingest -> $code $(head -c 300 /tmp/ingest.json 2>/dev/null)"
  fi
  n=$(curl -sS "${auth[@]}" "$RAG_URL/documents" | jq 'length' 2>/dev/null || echo '?')
  ok "corpus: $n document(s) indexed for this tenant"
  if [ "$(jq -r '.schema_version // 0' /tmp/health.json)" -ge 3 ] 2>/dev/null; then
    code=$(curl -sS -o /tmp/status.json -w '%{http_code}' "${auth[@]}" "$RAG_URL/status" || true)
    if [ "$code" = 200 ] && jq -e '.schema_version >= 3 and (.totals | type == "object")' /tmp/status.json >/dev/null 2>&1; then
      ok "status: GET /status -> $(jq -c '{docs: .totals.documents, unembedded: .totals.unembedded_documents, chunks: .totals.embedded_chunks, eval_questions: .eval.questions, mode: .search.default_mode, rerank: .search.rerank_provider}' /tmp/status.json)"
    else
      bad "status: GET /status -> $code $(head -c 200 /tmp/status.json 2>/dev/null)"
    fi
  fi
  if [ "${MAINTENANCE_PURGE_UNEMBEDDED:-false}" = true ]; then
    code=$(curl -sS -o /tmp/purge.json -w '%{http_code}' -X POST "${auth[@]}" -d '{}' "$RAG_URL/maintenance/purge-unembedded" || true)
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    [ "$code" = 200 ] && ok "maintenance: purged $(jq -r .deleted /tmp/purge.json) document(s) without embedded chunks" || bad "maintenance: purge -> $code"
  fi
else
  ok "probe: skipped (CHECK_PROBE=$CHECK_PROBE)"
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
