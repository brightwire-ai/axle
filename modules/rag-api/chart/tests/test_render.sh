#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-rag-api.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "rag-api Deployment"
assert_eq "$(count_kind CronJob < "$out")" 2 "rag-indexer and rag-eval CronJobs"
assert_eq "$(count_kind Job < "$out")" 3 "backup, migrate, verify hooks"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "db, secrets"
assert_eq "$(count_kind SecretStore < "$out")" 0 "no hub hand-off store (no SSO)"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "never on the edge"
assert_eq "$(count_kind Service < "$out")" 1 "service"
assert_eq "$(count_kind ServiceAccount < "$out")" 1 "module KSA"
assert_eq "$(count_kind NetworkPolicy < "$out")" 6 "ingress, egress, indexer, eval, connectors and hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 0 "no PVC"
assert_not_grep 'argocd.argoproj.io/hook: PreSync' "$out" "no PreSync hooks"
python3 - "$out" <<'PY0' || fail "backup hook must be a Sync hook in wave -3 before restore/migrate"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
assert jobs["backup"]["argocd.argoproj.io/hook"] == "Sync" and jobs["backup"]["argocd.argoproj.io/sync-wave"] == "-3", jobs["backup"]
assert jobs["migrate"]["argocd.argoproj.io/sync-wave"] == "-1" and jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
PY0
assert_grep 'key: tenant--alpha--RAG_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--RAG_API_TOKEN' "$out" "api token remoteRef"
assert_grep 'key: tenant--alpha--LLM_PROXY_KEY' "$out" "llm proxy key remoteRef"
assert_grep 'value: "alpha_rag"' "$out" "database name <slug>_rag"
assert_grep 'value: "rag_alpha"' "$out" "role rag_<slug>"
assert_grep 'value: "http://llm-proxy.platform.svc.cluster.local:4000/v1"' "$out" "embedding base url from platform.llmProxy.url"
assert_grep 'value: "?alpha/modules/rag-api"?' "$out" "backup prefix"
assert_grep 'value: "?example-alpha-backups"?' "$out" "backup bucket from sidecar.backupBucket"
assert_grep 'value: "example-alpha-docs"' "$out" "indexer bucket"
assert_grep 'value: "http://rag-api.spoke-alpha.svc.cluster.local:8100"' "$out" "in-namespace api url"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
# Admission contracts: digest images, limits, no SA token, non-root, read-only everywhere.
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pods = []
for d in docs:
    if d["kind"] in ("Deployment", "Job"):
        pods.append((d["kind"] + "/" + d["metadata"]["name"], d["spec"]["template"]["spec"]))
    if d["kind"] == "CronJob":
        pods.append(("CronJob/" + d["metadata"]["name"], d["spec"]["jobTemplate"]["spec"]["template"]["spec"]))
assert len(pods) == 6, [p[0] for p in pods]
for name, p in pods:
    assert p.get("automountServiceAccountToken") is False, name
    assert p["serviceAccountName"] == "module-rag-api", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment"][0]
dep_res = dep["spec"]["template"]["spec"]["containers"][0]["resources"]
assert dep_res["requests"]["cpu"] == "50m" and dep_res["requests"]["memory"] == "256Mi", dep_res
assert dep_res["limits"]["cpu"] == "500m", dep_res
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["PGSSLMODE"]["value"] == "require"
assert env["RAG_API_TOKEN"]["valueFrom"]["secretKeyRef"] == {"name": "module-rag-api-secrets", "key": "RAG_API_TOKEN"}
assert env["EMBEDDING_API_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "module-rag-api-secrets", "key": "LLM_PROXY_KEY"}
assert env["EMBEDDING_MODEL"]["value"] == "text-embedding-005" and env["EMBEDDING_DIMENSIONS"]["value"] == "768"
assert dep["spec"]["template"]["metadata"]["labels"]["axle.dev/cloudsql-client"] == "true"
assert env["RAG_SEARCH_MODE_DEFAULT"]["value"] == "hybrid" and env["RAG_RERANK_PROVIDER"]["value"] == "none"
assert env["RAG_ITEM_ACL"]["value"] == "off" and env["RAG_ITEM_ACL_TTL_S"]["value"] == "60"
assert env["RAG_ITEM_ACL_SOURCE"]["value"] == "unavailable"
assert "RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" not in env and "RAG_ITEM_ACL_GRAPH_PROXY" not in env
assert env["RAG_RRF_WEIGHT_LEXICAL"]["value"] == "0.5" and env["RAG_OPT_IN_COLLECTIONS"]["value"] == "conversations"
assert env["EMBEDDING_TASK_TYPES"]["value"] == "0" and env["RAG_EVAL_SEED_MODEL"]["value"] == "gemini-2.5-flash-lite"
cjs = {d["metadata"]["name"]: d for d in docs if d["kind"] == "CronJob"}
ev = cjs["rag-eval"]
evc = ev["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]
assert evc["command"] == ["node", "src/eval.js"] and ev["spec"]["concurrencyPolicy"] == "Forbid"
assert {e["name"] for e in evc["env"]} >= {"RAG_API_URL", "RAG_API_TOKEN", "RAG_EVAL_SEED_WHEN_EMPTY", "RAG_EVAL_SEED_N"}
evnp = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-eval-egress"][0]
assert len(evnp["spec"]["egress"]) == 1 and evnp["spec"]["egress"][0]["ports"] == [{"port": 8100, "protocol": "TCP"}], "eval reaches rag-api only"
cj = cjs["rag-indexer"]
assert cj["spec"]["suspend"] is False and cj["spec"]["concurrencyPolicy"] == "Forbid"
cenv = {e["name"]: e.get("value") for e in cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert cenv["RAG_SOURCES"] == "gcs" and cenv["GCS_PREFIX"] == "documents/"
assert cenv["RAG_CHUNKER"] == "v2" and cenv["RAG_CHUNK_TOKENS"] == "450" and "GCS_EXCLUDE" not in cenv and "GCS_URL_BASE" not in cenv
ing = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-ingress"][0]
froms = ing["spec"]["ingress"][0]["from"]
assert {"app.kubernetes.io/name": "axle-spoke", "axle.dev/component": "gateway"} in [f["podSelector"]["matchLabels"] for f in froms], froms
assert any(f["podSelector"]["matchLabels"].get("axle.dev/component") == "rag-eval" for f in froms), "eval pods admitted"
assert all("namespaceSelector" not in f for f in froms), "rag-api ingress must stay inside the namespace"
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-egress"][0]
assert eg["spec"]["egress"][0]["to"][0]["namespaceSelector"]["matchLabels"] == {"kubernetes.io/metadata.name": "platform"}
assert eg["spec"]["egress"][0]["to"][0]["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "llm-proxy"}
assert len(eg["spec"]["egress"]) == 1, "graph egress stays closed until the source is selected"
print("admission contracts ok")
PY
# Graph item source is opt-in: the indexer does not receive the credential, and the proxy path opens only then.
render --set itemAcl.source=graph --set itemAcl.graph.proxy=tenant \
  --set itemAcl.graph.tenantId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa \
  --set itemAcl.graph.clientId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb > "$out"
python3 - "$out" <<'PY' || fail "graph item source wiring"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["RAG_ITEM_ACL"]["value"] == "off", "mode stays off when only the source is selected"
assert env["RAG_ITEM_ACL_SOURCE"]["value"] == "graph"
assert env["RAG_ITEM_ACL_GRAPH_TENANT_ID"]["value"] == "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
assert env["RAG_ITEM_ACL_GRAPH_PROXY"]["value"] == "http://egress-proxy.spoke-alpha.svc.cluster.local:3128"
assert env["RAG_ITEM_ACL_GRAPH_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]["key"] == "RAG_ITEM_ACL_GRAPH_CLIENT_SECRET"
assert "synthetic" not in str(env)
ix = [d for d in docs if d["kind"] == "CronJob" and d["metadata"]["name"] == "rag-indexer"][0]
ixenv = {e["name"] for e in ix["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" not in ixenv
migrate = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"].get("axle.dev/hook") == "migrate"]
assert migrate, "migrate hook"
menv = {e["name"] for e in migrate[0]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" not in menv
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-egress"][0]
assert len(eg["spec"]["egress"]) == 2
admit = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-graph-proxy"]
assert len(admit) == 1
secrets = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-rag-api-secrets"][0]
assert any(row["remoteRef"]["key"] == "tenant--alpha--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" for row in secrets["spec"]["data"])
print("graph item source wiring ok")
PY
# Disabled: replicas 0, indexer suspended, no hooks, secrets kept.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
assert_eq "$(grep -c 'suspend: true' "$out")" 2 "indexer and eval suspended while disabled"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "secrets kept"
# Uninstall guard.
! render --set module.state=uninstall >/dev/null 2>&1 || fail "uninstall without retainDataUntil must fail"
render --set module.state=uninstall --set module.retainDataUntil=2027-01-31 > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no workload after uninstall"
assert_eq "$(count_kind CronJob < "$out")" 0 "no indexer or eval after uninstall"
assert_grep 'retainDataUntil: "2027-01-31"' "$out" "retention marker"
# Existing-KSA stopgap and its guard.
render --set serviceAccount.create=false --set serviceAccount.name=pulse > "$out"
assert_eq "$(count_kind ServiceAccount < "$out")" 0 "no KSA rendered with create=false"
assert_grep 'serviceAccountName: pulse' "$out" "existing KSA used"
! render --set serviceAccount.create=false >/dev/null 2>&1 || fail "create=false without a name must fail"
# Eval, rerank, task types, maintenance and indexer knobs.
render --set eval.enabled=false > "$out"; assert_eq "$(count_kind CronJob < "$out")" 1 "eval disabled"
render --set rerank.provider=litellm --set embedding.taskTypes=true --set maintenance.purgeUnembedded=true --set-string 'indexer.exclude=a.md\,b/*' --set indexer.urlBase=https://docs.example/ > "$out"
grep -A1 'name: RAG_RERANK_PROVIDER' "$out" | grep -q 'value: "litellm"' || fail "rerank provider not propagated"
grep -A1 'name: EMBEDDING_TASK_TYPES' "$out" | grep -q 'value: "1"' || fail "task types not propagated"
grep -A1 'name: MAINTENANCE_PURGE_UNEMBEDDED' "$out" | grep -q 'value: "true"' || fail "purge not propagated to verify"
grep -A1 'name: GCS_EXCLUDE' "$out" | grep -q 'value: "a.md,b/\*"' || fail "exclude not propagated"
grep -A1 'name: GCS_URL_BASE' "$out" | grep -q 'value: "https://docs.example/"' || fail "urlBase not propagated"
# Azure catalog values from tools/fleet (plan unit A10): text-embedding-3-large at 1,536 dimensions on the API and the
# migrate hook (vector(1536); the indexer posts to the API and embeds nothing itself), rerank on the catalog's `rerank`
# alias, the eval seed on `leaf`.
render --set embedding.model=text-embedding-3-large --set embedding.dimensions=1536 --set embedding.sendDimensions=true \
  --set rerank.provider=litellm --set rerank.model=rerank --set eval.seedModel=leaf > "$out"
python3 - "$out" <<'PYAZ' || fail "Azure embedding/rerank values"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def env_of(spec):
    return {e["name"]: e.get("value") for e in spec["containers"][0].get("env", [])}
api = env_of([d for d in docs if d["kind"] == "Deployment"][0]["spec"]["template"]["spec"])
mig = env_of([d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"].get("axle.dev/hook") == "migrate"][0]["spec"]["template"]["spec"])
assert api["EMBEDDING_MODEL"] == "text-embedding-3-large" and api["EMBEDDING_DIMENSIONS"] == "1536", api
assert api["EMBEDDING_SEND_DIMENSIONS"] == "1" and mig["EMBEDDING_DIMENSIONS"] == "1536", (api, mig)
assert api["RAG_RERANK_PROVIDER"] == "litellm" and api["RAG_RERANK_MODEL"] == "rerank" and api["RAG_EVAL_SEED_MODEL"] == "leaf", api
PYAZ
# Governed connectors: off by default; when on, one CronJob each, the connectors secret, JWT-mint path only.
assert_not_grep 'rag-connector-' "$out" "no connector CronJob by default"
render --set connectors.fireflies.enabled=true --set connectors.sharepoint.enabled=true --set connectors.sharepoint.sites=https://x.sharepoint.com/sites/a > "$out"
assert_eq "$(count_kind CronJob < "$out")" 4 "indexer, eval, fireflies, sharepoint"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, connectors"
assert_grep 'key: tenant--alpha--CONTROL_API_TOKEN' "$out" "control api token remoteRef"
python3 - "$out" <<'PYC' || fail "connector CronJob contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cjs = {d["metadata"]["name"]: d for d in docs if d["kind"] == "CronJob"}
for name in ("rag-connector-fireflies", "rag-connector-sharepoint"):
    pod = cjs[name]["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    c = pod["containers"][0]
    env = {e["name"]: e for e in c["env"]}
    assert env["RAG_SOURCES"]["value"] == name.split("-")[-1]
    assert env["AXLE_GOVERNED_GATEWAY_URL"]["value"].startswith("http://governed-gateway.platform")
    assert env["AXLE_CONTROL_API_URL"]["value"] == "http://control-api.platform.svc.cluster.local:8080"
    assert env["CONTROL_API_TOKEN"]["valueFrom"]["secretKeyRef"] == {"name": "module-rag-api-connectors", "key": "CONTROL_API_TOKEN"}
    assert pod["automountServiceAccountToken"] is False and "@sha256:" in c["image"]
    assert cjs[name]["spec"]["jobTemplate"]["spec"]["template"]["metadata"]["labels"]["axle.dev/component"] == "rag-connector"
    assert cjs[name]["spec"]["jobTemplate"]["spec"]["backoffLimit"] == 1, "preempted connector pods get one retry"
    assert c["resources"]["requests"]["cpu"] == "50m" and c["resources"]["requests"]["memory"] == "256Mi", c["resources"]
    assert c["resources"]["limits"]["cpu"] == "1", c["resources"]
sp = {e["name"]: e.get("value") for e in cjs["rag-connector-sharepoint"]["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert sp["SHAREPOINT_SITES"] == "https://x.sharepoint.com/sites/a"
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-rag-api-connectors-egress"][0]
ports = sorted(r["ports"][0]["port"] for r in np["spec"]["egress"])
assert ports == [8080, 8080, 8100], ports
peers = [r["to"][0].get("podSelector", {}).get("matchLabels", {}) for r in np["spec"]["egress"]]
assert {"app.kubernetes.io/name": "governed-gateway"} in peers and {"app.kubernetes.io/name": "control-api"} in peers
assert all("ipBlock" not in r["to"][0] for r in np["spec"]["egress"]), "connectors never reach the internet directly"
print("connector contracts ok")
PYC
! render --set connectors.sharepoint.enabled=true --set connectors.backoffLimit=-1 >/dev/null 2>&1 || fail "negative connector backoff must fail"
render --set module.enabled=false --set connectors.fireflies.enabled=true > "$out"
assert_eq "$(grep -c 'suspend: true' "$out")" 3 "indexer, eval and connector suspended while disabled"
# Parse sidecar: a native sidecar on localhost, digest required, PARSE_URL on the main container.
! render --set indexer.parse.enabled=true --set parseImage=registry.example.com/parse:latest >/dev/null 2>&1 || fail "parse image must be digest-pinned"
! render --set indexer.parse.enabled=true --set indexer.parse.maxBytes=0 --set parseImage=registry.example.com/axle/parse@sha256:"$(printf 'a%.0s' $(seq 64))" >/dev/null 2>&1 || fail "parse byte cap must be positive"
# Fleet's generated JSON values deserialize numeric overrides as float64; the env
# must still be an integer string because the Python parser calls int() on it.
render --set indexer.parse.enabled=true --set-json indexer.parse.maxBytes=4194304 --set parseImage=registry.example.com/axle/parse@sha256:"$(printf 'a%.0s' $(seq 64))" --set connectors.fireflies.enabled=true > "$out"
python3 - "$out" <<'PYP' || fail "parse sidecar contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
for cj in [d for d in docs if d["kind"] == "CronJob" and d["metadata"]["name"] in ("rag-indexer", "rag-connector-fireflies")]:
    pod = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    side = pod["initContainers"][0]
    assert side["name"] == "parse" and side["restartPolicy"] == "Always", side
    assert side["securityContext"]["readOnlyRootFilesystem"] is True and "@sha256:" in side["image"]
    side_env = {e["name"]: e["value"] for e in side["env"]}
    assert side_env["PARSE_HOST"] == "127.0.0.1"
    assert side_env["PARSE_MAX_BYTES"] == "4194304"
    probe = side["startupProbe"]
    assert "httpGet" not in probe and "127.0.0.1:8200/healthz" in " ".join(probe["exec"]["command"]), "exec probe on the pod loopback"
    main = {e["name"]: e.get("value") for e in pod["containers"][0]["env"]}
    assert main["PARSE_URL"] == "http://127.0.0.1:8200", main.get("PARSE_URL")
    assert main["PARSE_MAX_BYTES"] == "4194304"
    assert "parse-tmp" in [v["name"] for v in pod["volumes"]]
ev = [d for d in docs if d["kind"] == "CronJob" and d["metadata"]["name"] == "rag-eval"][0]
assert "initContainers" not in ev["spec"]["jobTemplate"]["spec"]["template"]["spec"], "eval needs no parser"
print("parse sidecar ok")
PYP
render > "$out"; assert_not_grep 'PARSE_URL' "$out" "no parse env by default"
# Drill switch and restore hook.
render --set verify.forceFail=true > "$out"; grep -A1 'name: VERIFY_FORCE_FAIL' "$out" | grep -q 'value: "true"' || fail "forceFail not propagated"
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/rag-api/x.sql.gz > "$out"
assert_eq "$(count_kind Job < "$out")" 4 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before migration"
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
! render --set indexer.bucket= >/dev/null 2>&1 || fail "indexer.bucket must be required while enabled"
pass

# restore.fromObject stamps the Deployment so Argo sees a diff and runs the restore hook (hooks are not diffed).
out2=$(mktemp); render --set restore.fromObject=gs://example-backups/x/modules/rag-api/legacy-1.sql.gz > "$out2"
assert_eq "$(count_kind Job < "$out2")" "$(( $(count_kind Job < "$out") + 1 ))" "restore hook rendered with restore.fromObject"
grep -q 'axle.dev/restore-from: "gs://example-backups/x/modules/rag-api/legacy-1.sql.gz"' "$out2" || fail "Deployment lacks the axle.dev/restore-from annotation"
grep -q 'axle.dev/restore-from' "$out" && fail "restore-from annotation rendered without restore.fromObject"
rm -f "$out2"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale (only requests/limits belong in container resources)"
pass

# Long batch pods are not evicted by a node scale-down (2026-09-28).
out=$(render --set indexer.enabled=true --set connectors.sharepoint.enabled=true 2>/dev/null || true)
[ -n "$out" ] && { n=$(echo "$out" | grep -c 'cluster-autoscaler.kubernetes.io/safe-to-evict: "false"'); [ "$n" -ge 2 ] || fail "indexer and connector pods must be safe-to-evict false (found $n)"; echo "safe-to-evict ok ($n)"; }

# Connector guards (2026-09-28): the per-document chunk cap always renders; the path exclude only when set.
out=$(render --set connectors.sharepoint.enabled=true 2>/dev/null || true)
[ -n "$out" ] && { echo "$out" | grep -A1 'name: RAG_MAX_DOC_CHUNKS' | grep -q '"2000"' || fail "RAG_MAX_DOC_CHUNKS not rendered"; echo "$out" | grep -q RAG_EXCLUDE_PATH_REGEX && fail "RAG_EXCLUDE_PATH_REGEX rendered while unset"; echo "connector guards ok"; }
out=$(render --set connectors.sharepoint.enabled=true --set-string 'connectors.excludePathRegex=^Company/Documents/_Archive/' 2>/dev/null || true)
[ -n "$out" ] && { echo "$out" | grep -A1 'name: RAG_EXCLUDE_PATH_REGEX' | grep -q '"^Company/Documents/_Archive/"' || fail "RAG_EXCLUDE_PATH_REGEX not rendered"; echo "exclude path ok"; }
