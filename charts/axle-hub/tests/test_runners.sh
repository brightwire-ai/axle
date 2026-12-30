#!/usr/bin/env bash
# Phase 6: coding runners (PRD 9.3/9.4), the reviewer persona and the hub agent
# gateway -> chat ingress. Off by default (test_render.sh proves the default
# object set is unchanged); on, the runners namespace gets a default-deny with
# explicit egress only, the Control API gets a bounded Role there, and the Job
# template it clones is a hardened batch/v1 Job pinned by digest.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
RUNNER_IMG=registry.example.com/axle/runner@sha256:3333333333333333333333333333333333333333333333333333333333333333
base=(--set controlApi.enabled=true --set controlApi.image="$CA_IMG" --set controlApi.db.host=10.0.0.5)

# Off by default: no runner objects, no reviewer, no agent ingress.
render "${base[@]}" > "$out"
assert_not_grep 'axle.dev/component: runner' "$out" "runner objects when runners.enabled=false"
assert_not_grep 'REVIEWER_' "$out" "reviewer env when reviewer.enabled=false"
assert_not_grep 'REVIEW_CORE_REQUIRES_HUMAN' "$out" "core merge gate when reviewer is off"
assert_not_grep 'REVIEW_REQUIRE_VERIFIED' "$out" "independent verification when reviewer is off"
assert_not_grep 'REVIEW_ALL_PR_SOURCES' "$out" "universal independent reviewer when reviewer is off"
assert_not_grep 'REVIEWS_SELF_DISMISS_SUPERSEDED' "$out" "self-dismiss superseded reviews when reviewer is off"
assert_not_grep 'RUNNER_' "$out" "runner env when runners.enabled=false"
assert_eq "$(count_kind Role < "$out")" 2 "realm bootstrap and bounded Argo refresh Roles by default"

render "${base[@]}" \
  --set 'controlApi.tenants[0].slug=alpha' \
  --set 'controlApi.tenants[1].slug=hub' --set 'controlApi.tenants[1].namespace=hub' \
  --set controlApi.reviewer.enabled=true \
  --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set 'runners.allowedRepos={example-org/example-fleet,example-org/other}' \
  --set 'runners.repoPolicies.example-org/other.paths={docs/plan/**,docs/prd/**}' \
  --set 'runners.repoPolicies.example-org/other.ops={write}' \
  --set 'runners.repoPolicies.example-org/other.principals={hub-agent}' \
  --set 'runners.repoPolicies.example-org/other.draft=true' \
  --set 'runners.repoPolicies.example-org/other.requireSources=true' \
  --set 'runners.repoPolicies.example-org/other.readyPaths={docs/plan/**,docs/prd/**}' \
  --set 'runners.network.dnsResolverIps[0]=169.254.20.10' \
  --set chat.enabled=true --set chat.database.host=10.0.0.6 \
  --set chat.network.agentIngress.enabled=true \
  > "$out"

# Object set.
assert_eq "$(count_kind Role < "$out")" 3 "realm bootstrap, Argo refresh and control-api runners Roles"
assert_eq "$(count_kind RoleBinding < "$out")" 3 "realm bootstrap, Argo refresh and control-api runners RoleBindings"
assert_eq "$(count_kind ServiceAccount < "$out")" 5 "realm bootstrap, llm-proxy, control-api, chat default, runner"
assert_eq "$(count_kind NetworkPolicy < "$out")" 9 "keycloak ingress + chat (default-deny, dns, database, agents) + runners (default-deny, dns, platform, internet)"
assert_grep 'name: axle-ingress-mattermost-agents' "$out" "agent ingress policy"
assert_grep 'name: axle-egress-runner-platform' "$out" "runner -> platform policy"
assert_grep 'name: axle-egress-runner-internet' "$out" "runner -> internet policy"
assert_grep 'name: control-api-runner-job' "$out" "Job template ConfigMap"
assert_grep 'name: control-api-reviewer-llm' "$out" "reviewer ExternalSecret"
assert_grep 'key: "platform--control-api--REVIEWER_LLM_KEY"' "$out" "reviewer key remoteRef"
assert_grep 'iam.gke.io/gcp-service-account: "runner@example-project.iam.gserviceaccount.com"' "$out" "runner WI annotation"

# Deployment wiring.
assert_grep 'value: /config/runners/job.json' "$out" "RUNNER_JOB_TEMPLATE_PATH"
assert_grep 'RUNNER_JOB_TEMPLATE_PATH' "$out" "runner env"
assert_grep 'value: "example-org/example-fleet,example-org/other"' "$out" "RUNNER_ALLOWED_REPOS joined"
grep -A1 'name: RUNNER_AUTHOR_NAME' "$out" | grep -q 'value: "axle-runner\[bot\]"' || fail "RUNNER_AUTHOR_NAME defaults to axle-runner[bot]"
grep -A1 'name: RUNNER_AUTHOR_EMAIL' "$out" | grep -q 'value: "axle-runner@noreply.invalid"' || fail "RUNNER_AUTHOR_EMAIL defaults to a non-mailbox address"
override=$(mktemp)
render "${base[@]}" \
  --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set-string 'runners.author.name=example-runner[bot]' \
  --set-string 'runners.author.email=1000+example-runner[bot]@users.noreply.github.com' \
  > "$override"
grep -A1 'name: RUNNER_AUTHOR_NAME' "$override" | grep -q 'value: "example-runner\[bot\]"' || fail "runners.author.name renders"
grep -A1 'name: RUNNER_AUTHOR_EMAIL' "$override" | grep -q 'value: "1000+example-runner\[bot\]@users.noreply.github.com"' || fail "runners.author.email renders the App noreply form"
rm -f "$override"
assert_grep 'value: "http://control-api.platform.svc.cluster.local:8080"' "$out" "CONTROL_API_INTERNAL_URL"
assert_grep 'value: "http://llm-proxy.platform.svc.cluster.local:4000"' "$out" "LLM_PROXY_URL default"
assert_grep 'value: "docs/\*\*,spokes/\*/values.yaml,spokes/\*/modules.yaml,versions.yaml"' "$out" "REVIEW_ROUTINE_PATHS joined"
assert_grep 'checksum/runner-job:' "$out" "Job template checksum rolls the API"
assert_grep 'RUNNER_REPO_POLICIES' "$out" "repo policies env"
assert_grep '\\"principals\\":\[\\"hub-agent\\"\]' "$out" "policy principals rendered as JSON"
assert_grep '\\"draft\\":true' "$out" "policy draft flag rendered"
assert_grep '\\"readyPaths\\":\[\\"docs/plan/\*\*\\",\\"docs/prd/\*\*\\"\]' "$out" "policy readyPaths rendered"
assert_grep 'name: RUNNER_HUB_POLICY_DEFAULTS' "$out" "hub policy shape rendered with runners"
python3 - "$out" <<'PY' || fail "hubPolicyDefaults shape"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if "name" in e}
shape = json.loads(env["RUNNER_HUB_POLICY_DEFAULTS"])
assert shape["paths"] == ["**", ".github/workflows/**"], shape["paths"]
assert shape["ops"] == ["write", "replace", "append-line"], shape["ops"]
assert shape["principals"] == ["human", "hub-agent", "hub"], shape["principals"]
assert shape["draft"] is True and shape["requireSources"] is True
assert "readyPaths" not in shape
blob = json.dumps(shape).replace(".github/workflows/**", "")
assert "/" not in blob and "brightwire" not in blob, blob
print("hubPolicyDefaults ok")
PY
assert_grep 'namespace: "hub"' "$out" "roster carries the hub tenant namespace"
assert_grep 'value: "hub"' "$out" "HUB_TENANT_SLUG"
# Plan C63: card reports on by default with the coding-agent persona; off renders false.
grep -A1 'RUNNER_CARD_REPORTS' "$out" | grep -q 'value: "true"' || fail "RUNNER_CARD_REPORTS defaults to true"
grep -A1 'RUNNER_FORCE_DRAFT' "$out" | grep -q 'value: "false"' || fail "RUNNER_FORCE_DRAFT defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.forceDraft=true | grep -A1 'RUNNER_FORCE_DRAFT' | grep -q 'value: "true"' || fail "runners.forceDraft=true renders true"
grep -A1 'REVIEW_CORE_REQUIRES_HUMAN' "$out" | grep -q 'value: "false"' || fail "REVIEW_CORE_REQUIRES_HUMAN defaults to false"
render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.coreRequiresHuman=true | grep -A1 'REVIEW_CORE_REQUIRES_HUMAN' | grep -q 'value: "true"' || fail "controlApi.reviewer.coreRequiresHuman=true renders true"
grep -A1 'REVIEW_REQUIRE_VERIFIED' "$out" | grep -q 'value: "false"' || fail "REVIEW_REQUIRE_VERIFIED defaults to false"
render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.requireIndependentVerification=true | grep -A1 'REVIEW_REQUIRE_VERIFIED' | grep -q 'value: "true"' || fail "controlApi.reviewer.requireIndependentVerification=true renders true"
grep -A1 'REVIEW_ALL_PR_SOURCES' "$out" | grep -q 'value: "false"' || fail "REVIEW_ALL_PR_SOURCES defaults to false"
render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.reviewAllSources=true | grep -A1 'REVIEW_ALL_PR_SOURCES' | grep -q 'value: "true"' || fail "controlApi.reviewer.reviewAllSources=true renders true"
grep -A1 'REVIEWS_SELF_DISMISS_SUPERSEDED' "$out" | grep -q 'value: "true"' || fail "REVIEWS_SELF_DISMISS_SUPERSEDED defaults to true"
render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.selfDismissSuperseded=false | grep -A1 'REVIEWS_SELF_DISMISS_SUPERSEDED' | grep -q 'value: "false"' || fail "controlApi.reviewer.selfDismissSuperseded=false renders false"
grep -A1 'RUNNER_POLICY_FAIL_CLOSED' "$out" | grep -q 'value: "false"' || fail "RUNNER_POLICY_FAIL_CLOSED defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.policyFailClosed=true | grep -A1 'RUNNER_POLICY_FAIL_CLOSED' | grep -q 'value: "true"' || fail "runners.policyFailClosed=true renders true"
grep -A1 'RUNNER_CHILD_SCOPE' "$out" | grep -q 'value: "false"' || fail "RUNNER_CHILD_SCOPE defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.childScope=true | grep -A1 'RUNNER_CHILD_SCOPE' | grep -q 'value: "true"' || fail "runners.childScope=true renders true"
grep -A1 'RUNNER_BRIEF_IS_DATA' "$out" | grep -q 'value: "false"' || fail "RUNNER_BRIEF_IS_DATA defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.briefIsData=true | grep -A1 'RUNNER_BRIEF_IS_DATA' | grep -q 'value: "true"' || fail "runners.briefIsData=true renders true"
grep -A1 'RUNNER_VALIDATE_PR_METADATA' "$out" | grep -q 'value: "false"' || fail "RUNNER_VALIDATE_PR_METADATA defaults to false"
meta_on=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.validatePrMetadata=true > "$meta_on"
python3 - "$out" "$meta_on" <<'PY' || fail "validatePrMetadata chart checks"
import sys, yaml, json
for path, expected in ((sys.argv[1], False), (sys.argv[2], True)):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
    cenv = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if "name" in e}
    assert cenv["RUNNER_VALIDATE_PR_METADATA"] == ("true" if expected else "false"), cenv.get("RUNNER_VALIDATE_PR_METADATA")
    cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")
    job = json.loads(cm["data"]["job.json"])
    jenv = {e["name"]: e.get("value") for e in job["spec"]["template"]["spec"]["containers"][0]["env"] if "name" in e}
    if expected:
        assert jenv.get("RUNNER_VALIDATE_PR_METADATA") == "true", jenv
    else:
        assert "RUNNER_VALIDATE_PR_METADATA" not in jenv, jenv
print("validatePrMetadata chart checks ok")
PY
rm -f "$meta_on"
grep -A1 'RUNNER_EGRESS_ALLOWLIST' "$out" | grep -q 'value: "false"' || fail "RUNNER_EGRESS_ALLOWLIST defaults to false"
grep -A1 'RUNNER_SPEND_CEILING' "$out" | grep -q 'value: "false"' || fail "RUNNER_SPEND_CEILING defaults to false"
grep -A1 'RUNNER_PACKAGE_MIRROR_ONLY' "$out" | grep -q 'value: "false"' || fail "RUNNER_PACKAGE_MIRROR_ONLY defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.packageMirrorOnly=true | grep -A1 'RUNNER_PACKAGE_MIRROR_ONLY' | grep -q 'value: "true"' || fail "runners.packageMirrorOnly=true renders true"
grep -A1 'RUNNER_AUDIT_RECORD' "$out" | grep -q 'value: "false"' || fail "RUNNER_AUDIT_RECORD defaults to false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.auditRecord=true | grep -A1 'RUNNER_AUDIT_RECORD' | grep -q 'value: "true"' || fail "runners.auditRecord=true renders true"
grep -A1 'RUNNER_CODER_VERSION' "$out" | grep -q 'value: "2.1.278"' || fail "RUNNER_CODER_VERSION defaults to 2.1.278"
grep -A1 'RUNNER_MAX_BUDGET_USD' "$out" | grep -q 'value: "500"' || fail "RUNNER_MAX_BUDGET_USD defaults to 500"
assert_not_grep 'RUNNER_MAX_ACTIVE_CODING' "$out" "RUNNER_MAX_ACTIVE_CODING is absent when unset"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.maxActiveCoding=2 | grep -A1 'RUNNER_MAX_ACTIVE_CODING' | grep -q 'value: "2"' || fail "runners.maxActiveCoding=2 renders 2"
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.maxActiveCoding=0 >/dev/null 2>&1; then fail "runners.maxActiveCoding=0 must fail to render"; fi
assert_not_grep 'runner-egress-proxy' "$out" "egress proxy stays off while the allowlist flag is false"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.egressAllowlist=true | grep -A1 'RUNNER_EGRESS_ALLOWLIST' | grep -q 'value: "true"' || fail "runners.egressAllowlist=true renders true"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.spendCeiling=true | grep -A1 'RUNNER_SPEND_CEILING' | grep -q 'value: "true"' || fail "runners.spendCeiling=true renders true"
grep -A1 'RUNNER_REPORT_PERSONA' "$out" | grep -q 'value: "coding-agent"' || fail "RUNNER_REPORT_PERSONA defaults to coding-agent"
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set runners.cardReports.enabled=false | grep -A1 'RUNNER_CARD_REPORTS' | grep -q 'value: "false"' || fail "cardReports.enabled=false renders false"
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com --set 'runners.cardReports.persona=Bad Persona' >/dev/null 2>&1; then fail "a malformed report persona must fail schema validation"; fi
# Plan C62: llm task kind off by default -> no admin-key env, no ExternalSecret.
assert_not_grep 'RUNNER_LLM_ENABLED' "$out" "llm env when runners.llm.enabled=false"
assert_not_grep 'control-api-litellm-admin' "$out" "llm admin ExternalSecret when disabled"
llm_out=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.llm.enabled=true --set 'runners.llm.coderCommand=claude -p --max-turns 40 {brief-file}' > "$llm_out"
assert_grep 'name: RUNNER_LLM_ENABLED' "$llm_out" "RUNNER_LLM_ENABLED rendered"
assert_grep 'key: "platform--control-api--LITELLM_ADMIN_KEY"' "$llm_out" "admin key ExternalSecret remoteRef"
assert_grep 'name: LLM_PROXY_URL' "$llm_out" "LLM_PROXY_URL present without the reviewer"
python3 - "$llm_out" <<'PY' || fail "llm job template / deployment secret checks"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")
job = json.loads(cm["data"]["job.json"])
raw = json.dumps(job)
assert "secretKeyRef" not in raw and "valueFrom" not in raw and "LITELLM" not in raw and "ADMIN" not in raw, "the Job spec must carry no secret reference (the run key arrives in the claim response only)"
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env["RUNNER_CODER_COMMAND"] == "claude -p --max-turns 40 {brief-file}", env
assert "RUNNER_MAX_TURNS" not in env, env
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
cenv = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "control-api")["env"]
admin = next(e for e in cenv if e["name"] == "LITELLM_ADMIN_KEY")
assert admin["valueFrom"]["secretKeyRef"] == {"name": "control-api-litellm-admin", "key": "LITELLM_ADMIN_KEY", "optional": True}, admin
assert next(e for e in cenv if e["name"] == "RUNNER_LLM_MODEL")["value"] == "coder"
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-litellm-admin"]
assert len(es) == 1, "one admin-key ExternalSecret"
print("llm task kind chart checks ok")
PY
turns_out=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.llm.enabled=true --set runners.llm.maxTurns=1800 > "$turns_out"
python3 - "$turns_out" <<'PY' || fail "RUNNER_MAX_TURNS"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")
job = json.loads(cm["data"]["job.json"])
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env.get("RUNNER_MAX_TURNS") == "1800", env
assert "blockerLoop" not in json.dumps(job)
print("maxTurns chart check ok")
PY


python3 - "$out" <<'PY'
import sys, yaml, json, re
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = lambda kind, name: next(d for d in docs if d["kind"] == kind and d["metadata"]["name"] == name)

# Role: bounded to Jobs and Pod reads in the runners namespace; never secrets/deployments/configmaps.
role = by("Role", "axle-control-api-runners")
assert role["metadata"]["namespace"] == "runners"
for rule in role["rules"]:
    for res in rule["resources"]:
        assert res not in ("secrets", "deployments", "configmaps", "externalsecrets", "pods/exec", "pods/attach", "*"), f"Role grants {res}"
verbs = {(r, v) for rule in role["rules"] for r in rule["resources"] for v in rule["verbs"]}
assert ("jobs", "create") in verbs and ("jobs", "delete") in verbs
assert not any(v in ("update", "patch", "deletecollection", "*") for _, v in verbs), verbs
rb = by("RoleBinding", "axle-control-api-runners")
assert rb["metadata"]["namespace"] == "runners"
assert rb["roleRef"] == {"apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": "axle-control-api-runners"}
assert rb["subjects"] == [{"kind": "ServiceAccount", "name": "control-api", "namespace": "platform"}], rb["subjects"]

# Runner SA: no token.
sa = by("ServiceAccount", "runner")
assert sa["metadata"]["namespace"] == "runners" and sa["automountServiceAccountToken"] is False

# Job template parses as JSON and is hardened.
cm = by("ConfigMap", "control-api-runner-job")
assert cm["metadata"]["namespace"] == "platform"
job = json.loads(cm["data"]["job.json"])
assert job["apiVersion"] == "batch/v1" and job["kind"] == "Job"
assert job["metadata"]["namespace"] == "runners" and job["metadata"]["name"] == "runner-PLACEHOLDER"
assert job["metadata"]["labels"]["axle.dev/component"] == "runner"
assert job["spec"]["backoffLimit"] == 0 and job["spec"]["activeDeadlineSeconds"] == 3600 and job["spec"]["ttlSecondsAfterFinished"] == 3600
pt = job["spec"]["template"]
assert pt["metadata"]["labels"] == job["metadata"]["labels"]
assert pt["metadata"]["annotations"]["axle.dev/needs-k8s-api"] == "false"
assert pt["metadata"]["annotations"]["cluster-autoscaler.kubernetes.io/safe-to-evict"] == "false"
ps = pt["spec"]
assert ps["automountServiceAccountToken"] is False and ps["restartPolicy"] == "Never" and ps["enableServiceLinks"] is False
assert ps["serviceAccountName"] == "runner"
assert ps["securityContext"]["runAsNonRoot"] is True and ps["securityContext"]["seccompProfile"] == {"type": "RuntimeDefault"}
[c] = ps["containers"]
assert re.search(r"@sha256:[a-f0-9]{64}$", c["image"]), c["image"]
sc = c["securityContext"]
assert sc["readOnlyRootFilesystem"] is True and sc["allowPrivilegeEscalation"] is False and sc["privileged"] is False
assert sc["capabilities"] == {"drop": ["ALL"]} and sc["runAsNonRoot"] is True
assert c["resources"]["limits"]["cpu"] == "1" and c["resources"]["limits"]["memory"] == "1Gi"
assert {v["name"] for v in ps["volumes"]} == {"work", "tmp"}
assert all("emptyDir" in v and "sizeLimit" in v["emptyDir"] for v in ps["volumes"])
assert not any("secret" in v or "projected" in v for v in ps["volumes"]), "rendered job has a secret volume"
assert "secretKeyRef" not in json.dumps(job) and '"secret"' not in json.dumps(ps["volumes"])
assert {m["mountPath"] for m in c["volumeMounts"]} == {"/work", "/tmp"}
env_names = {e["name"] for e in c.get("env", [])}
assert "NODE_USE_ENV_PROXY" not in env_names, "NODE_USE_ENV_PROXY is only set when egressAllowlist is on"

# Network: default deny, DNS incl. the resolver /32, platform egress pod-selected in both
# namespaces, internet on 443 with the private-range except list; no ingress to runner pods.
nps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["namespace"] == "runners"}
assert set(nps) == {"axle-default-deny", "axle-egress-dns", "axle-egress-runner-platform", "axle-egress-runner-internet"}, set(nps)
assert nps["axle-default-deny"]["spec"] == {"podSelector": {}, "policyTypes": ["Ingress", "Egress"]}
assert not any("Ingress" in d["spec"]["policyTypes"] for n, d in nps.items() if n != "axle-default-deny")
dns_to = nps["axle-egress-dns"]["spec"]["egress"][0]["to"]
assert {"ipBlock": {"cidr": "169.254.20.10/32"}} in dns_to
plat = nps["axle-egress-runner-platform"]["spec"]
assert plat["podSelector"] == {"matchLabels": {"axle.dev/component": "runner"}}
assert len(plat["egress"]) == 2
for rule in plat["egress"]:
    [to] = rule["to"]
    assert to["namespaceSelector"] == {"matchLabels": {"kubernetes.io/metadata.name": "platform"}}
    assert to["podSelector"]["matchLabels"]["app.kubernetes.io/name"] in ("control-api", "llm-proxy")
ports = {r["ports"][0]["port"] for r in plat["egress"]}
assert ports == {8080, 4000}, ports
inet = nps["axle-egress-runner-internet"]["spec"]
assert inet["podSelector"] == {"matchLabels": {"axle.dev/component": "runner"}}
[rule] = inet["egress"]
assert rule["ports"] == [{"port": 443, "protocol": "TCP"}]
[blk] = rule["to"]
assert blk["ipBlock"]["cidr"] == "0.0.0.0/0"
assert blk["ipBlock"]["except"] == ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"]

# Agent gateway -> chat ingress: same-namespace pod selector only.
ag = by("NetworkPolicy", "axle-ingress-mattermost-agents")
assert ag["metadata"]["namespace"] == "hub" and ag["spec"]["policyTypes"] == ["Ingress"]
[rule] = ag["spec"]["ingress"]
assert rule["from"] == [{"podSelector": {"matchLabels": {"axle.dev/component": "gateway"}}}]
assert rule["ports"] == [{"port": 8065, "protocol": "TCP"}]

# Deployment: env + read-only mount; the API does not get a token for the runners namespace beyond RBAC.
dep = by("Deployment", "control-api")
[c] = dep["spec"]["template"]["spec"]["containers"]
env = {e["name"]: e for e in c["env"]}
assert env["RUNNER_JOB_TEMPLATE_PATH"]["value"] == "/config/runners/job.json"
assert env["RUNNER_NAMESPACE"]["value"] == "runners" and env["RUNNER_TIMEOUT_SECONDS"]["value"] == "3600"
assert env["REVIEWER_LLM_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "control-api-reviewer-llm", "key": "REVIEWER_LLM_KEY"}
assert env["REVIEWER_MODEL"]["value"] == "reviewer" and env["REVIEWER_PERSONA"]["value"] == "governance" and env["REVIEWER_AUTO"]["value"] == "true"
m = next(m for m in c["volumeMounts"] if m["name"] == "runner-job")
assert m == {"name": "runner-job", "mountPath": "/config/runners", "readOnly": True}
v = next(v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "runner-job")
assert v["configMap"]["name"] == "control-api-runner-job"

# Roster: namespace only on the tenant that sets it.
roster = yaml.safe_load(by("ConfigMap", "control-api-roster")["data"]["roster.yaml"])["tenants"]
assert "namespace" not in roster[0] and roster[1]["namespace"] == "hub"
print("runner rbac, job template, network and deployment checks ok")
PY

# Reviewer identity: off by default (no second App secret/env); on, the ExternalSecret and the three env vars render.
! grep -q 'control-api-reviewer-github' "$out" || fail "reviewer GitHub App rendered while disabled"
! grep -q 'REVIEWER_GITHUB_APP_ID' "$out" || fail "reviewer GitHub App env rendered while disabled"
render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.githubApp.enabled=true > "$out"
assert_grep 'name: control-api-reviewer-github' "$out" "reviewer GitHub App ExternalSecret"
assert_grep 'key: "platform--control-api--REVIEWER_GITHUB_APP_PRIVATE_KEY"' "$out" "reviewer GitHub App key remoteRef"
assert_grep 'name: REVIEWER_GITHUB_APP_INSTALL_ID' "$out" "reviewer GitHub App env"
! render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.githubApp.bogus=1 >/dev/null 2>&1 || fail "schema accepted an unknown reviewer.githubApp key"

# Digest pin enforced (template fail and schema).
! render "${base[@]}" --set runners.enabled=true --set runners.image=registry.example.com/axle/runner:latest >/dev/null 2>&1 || fail "tag-only runners.image must fail to render"
# Schema: unknown keys and shapes rejected.
! render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.bogus=1 >/dev/null 2>&1 || fail "schema accepted an unknown runners key"
! render "${base[@]}" --set 'controlApi.tenants[0].slug=hub' --set 'controlApi.tenants[0].namespace=Not_Valid' >/dev/null 2>&1 || fail "schema accepted a bad tenant namespace"
! render "${base[@]}" --set controlApi.reviewer.enabled=true --set controlApi.reviewer.remoteKey=lower >/dev/null 2>&1 || fail "schema accepted a lower-case remoteKey"
! render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set 'runners.allowedRepos[0]=not-a-repo' >/dev/null 2>&1 || fail "schema accepted a repo without owner/"

# Network switches narrow, never widen: no internet CIDRs renders no internet policy; no platform
# targets renders no platform policy; default deny and DNS stay.
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set 'runners.network.internetCidrs=null' --set runners.network.controlApi=false --set runners.network.llmProxy=false > "$out"
assert_not_grep 'axle-egress-runner-internet' "$out" "internet policy without CIDRs"
assert_not_grep 'axle-egress-runner-platform' "$out" "platform policy without targets"
assert_grep 'name: axle-default-deny' "$out" "runners default deny stays"

# F4 on: no internet CIDR on runner pods, names go through the proxy, an unlisted
# host is not on the Squid allowlist, and the job still has no secret volume.
f4=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.egressAllowlist=true > "$f4"
assert_not_grep 'name: axle-egress-runner-internet' "$f4" "internet CIDR policy is not rendered for runners when the allowlist is on"
assert_grep 'name: axle-egress-runner-proxy' "$f4" "runner pods may reach the egress proxy"
assert_grep 'http_access deny all' "$f4" "proxy denies anything not on the allowlist"
python3 - "$f4" <<'PY' || fail "F4 egress allowlist render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
nps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["namespace"] == "runners"}
assert "axle-egress-runner-internet" not in nps
assert "axle-default-deny" in nps and "axle-egress-dns" in nps and "axle-egress-runner-platform" in nps
assert "axle-egress-runner-proxy" in nps and "axle-egress-proxy-egress" in nps
for name, pol in nps.items():
    selector = pol["spec"].get("podSelector", {}).get("matchLabels", {})
    if selector.get("axle.dev/component") != "runner":
        continue
    for rule in pol["spec"].get("egress", []):
        for dest in rule.get("to", []):
            cidr = dest.get("ipBlock", {}).get("cidr")
            assert cidr != "0.0.0.0/0", f"{name} renders internetCidrs for a runner pod"
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "runner-egress-proxy")
conf = cm["data"]["squid.conf"]
acl = [line.split()[-1] for line in conf.splitlines() if line.startswith("acl allowlist dstdomain")]
assert ".github.com" in acl and "registry.npmjs.org" in acl and "pypi.org" in acl, acl
assert "evil.example" not in acl, "an unlisted host must not be allowed"
assert conf.rstrip().endswith("http_access deny all")
assert "http_access deny denied_dst" in conf
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
volumes = job["spec"]["template"]["spec"]["volumes"]
assert all("emptyDir" in v for v in volumes)
assert not any("secret" in v or "projected" in v for v in volumes), "rendered job has a secret volume"
assert "secretKeyRef" not in json.dumps(job)
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env["RUNNER_EGRESS_ALLOWLIST"] == "true"
assert env["HTTP_PROXY"].startswith("http://egress-proxy.runners.svc.cluster.local:")
assert env["NODE_USE_ENV_PROXY"] == "1"
assert ".github.com" in env["RUNNER_EGRESS_ALLOW_HOSTS"]
assert "registry.npmjs.org" in env["RUNNER_EGRESS_ALLOW_HOSTS"]
assert "evil.example" not in env["RUNNER_EGRESS_ALLOW_HOSTS"]
assert "NPM_CONFIG_REGISTRY" not in env, "egress alone does not point package registries"
assert "RUNNER_PACKAGE_MIRROR_ONLY" not in env
proxy = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "runner-egress-proxy")
image = proxy["spec"]["template"]["spec"]["containers"][0]["image"]
assert "@sha256:" in image and image.endswith(image.split("@sha256:")[1]) and len(image.split("@sha256:")[1]) == 64
job_image = job["spec"]["template"]["spec"]["containers"][0]["image"]
assert "@sha256:" in job_image
print("F4 egress allowlist render ok")
PY
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.egressAllowlist=true --set runners.network.sourceHost= >/dev/null 2>&1; then
  fail "egress allowlist with an empty source host must fail"
fi
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.egressAllowlist=true --set runners.network.llmProxy=false >/dev/null 2>&1; then
  fail "egress allowlist without the model proxy must fail"
fi
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.egressAllowlist=true --set 'runners.network.packageMirrors=null' >/dev/null 2>&1; then
  fail "egress allowlist without package mirrors must fail"
fi

# F5: package clients stay on today's registries until both flags are on.
# With both on, npm, yarn, and pip point at the configured mirrors.
f5_off=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.packageMirrorOnly=true > "$f5_off"
python3 - "$f5_off" <<'PY' || fail "packageMirrorOnly without egress must not point registries"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert "NPM_CONFIG_REGISTRY" not in env
assert "PIP_INDEX_URL" not in env
assert "RUNNER_PACKAGE_MIRROR_ONLY" not in env
print("F5 flag without egress leaves the job env unchanged")
PY
f5=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.egressAllowlist=true --set runners.packageMirrorOnly=true > "$f5"
python3 - "$f5" <<'PY' || fail "F5 package mirror render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env["RUNNER_PACKAGE_MIRROR_ONLY"] == "true"
assert env["NPM_CONFIG_REGISTRY"] == "https://registry.npmjs.org/"
assert env["YARN_REGISTRY"] == "https://registry.yarnpkg.org"
assert env["YARN_NPM_REGISTRY_SERVER"] == "https://registry.yarnpkg.org"
assert env["PIP_INDEX_URL"] == "https://pypi.org/simple"
assert env["UV_DEFAULT_INDEX"] == "https://pypi.org/simple"
assert env["PIP_TRUSTED_HOST"] == "pypi.org files.pythonhosted.org"
assert "registry.npmjs.org" in env["RUNNER_PACKAGE_MIRRORS"]
assert "files.pythonhosted.org" in env["RUNNER_PACKAGE_MIRRORS"]
print("F5 package mirror render ok")
PY
f5_custom=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.egressAllowlist=true --set runners.packageMirrorOnly=true \
  --set 'runners.network.packageMirrors={npm.example.com,pypi.example.com}' > "$f5_custom"
python3 - "$f5_custom" <<'PY' || fail "F5 custom mirror hosts"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env["NPM_CONFIG_REGISTRY"] == "https://npm.example.com/"
assert env["PIP_INDEX_URL"] == "https://pypi.example.com/simple"
assert "registry.npmjs.org" not in env["RUNNER_PACKAGE_MIRRORS"]
print("F5 custom mirror hosts ok")
PY
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.egressAllowlist=true --set runners.packageMirrorOnly=true \
  --set 'runners.network.packageMirrors={files.pythonhosted.org}' >/dev/null 2>&1; then
  fail "package mirror only without an npm mirror must fail"
fi
# Control API must see the same coder harness the runner uses. llm on, with
# neither coderEngine nor coderCommand, defaults to claude so RUNNER_LLM_MODEL=coding
# does not fall back to the API-billed coder alias.
harness_out=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.llm.enabled=true > "$harness_out"
python3 - "$harness_out" <<'PY' || fail "default coder harness on the Control API"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "control-api" for e in c.get("env", [])}
assert env.get("RUNNER_CODER_ENGINE") == "claude", env.get("RUNNER_CODER_ENGINE")
assert "RUNNER_CODER_COMMAND" not in env, env.get("RUNNER_CODER_COMMAND")
print("default coder harness ok")
PY
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.llm.enabled=true --set 'runners.llm.coderCommand=claude -p {brief-file}' --set runners.llm.coderEngine=openclaw > "$harness_out"
python3 - "$harness_out" <<'PY' || fail "explicit coder harness on the Control API"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "control-api" for e in c.get("env", [])}
assert env.get("RUNNER_CODER_COMMAND") == "claude -p {brief-file}", env.get("RUNNER_CODER_COMMAND")
assert env.get("RUNNER_CODER_ENGINE") == "openclaw", env.get("RUNNER_CODER_ENGINE")
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
jenv = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert jenv.get("RUNNER_CODER_COMMAND") == "claude -p {brief-file}", jenv
assert jenv.get("RUNNER_CODER_ENGINE") == "openclaw", jenv
print("explicit coder harness ok")
PY
rm -f "$harness_out"
# Issue #2606: opt-in python-chromium profile renders job-python-chromium.json only when enabled,
# requires a digest-pinned image, and preserves hardened pod/container securityContext plus /dev/shm.
PY_IMG=registry.example.com/axle/runner-python@sha256:4444444444444444444444444444444444444444444444444444444444444444
py_off=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG > "$py_off"
assert_not_grep 'job-python-chromium.json' "$py_off" "pythonChromium off -> no job-python-chromium.json"
if render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.profiles.pythonChromium.enabled=true --set runners.profiles.pythonChromium.image=registry.example.com/axle/runner-python:latest >/dev/null 2>&1; then
  fail "pythonChromium profile without digest pin must fail"
fi
py_on=$(mktemp)
render "${base[@]}" --set runners.enabled=true --set runners.image=$RUNNER_IMG \
  --set runners.profiles.pythonChromium.enabled=true --set runners.profiles.pythonChromium.image=$PY_IMG > "$py_on"
python3 - "$py_on" "$PY_IMG" <<'PY' || fail "pythonChromium profile template"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")
assert "job.json" in cm["data"] and "job-python-chromium.json" in cm["data"]
job = json.loads(cm["data"]["job-python-chromium.json"])
c = job["spec"]["template"]["spec"]["containers"][0]
assert c["image"] == sys.argv[2]
assert c["securityContext"]["readOnlyRootFilesystem"] is True
assert c["securityContext"]["runAsNonRoot"] is True
assert c["securityContext"]["allowPrivilegeEscalation"] is False
assert job["spec"]["template"]["spec"]["automountServiceAccountToken"] is False
assert any(m["name"] == "dshm" and m["mountPath"] == "/dev/shm" for m in c["volumeMounts"])
assert any(v["name"] == "dshm" and v["emptyDir"]["medium"] == "Memory" for v in job["spec"]["template"]["spec"]["volumes"])
env = {e["name"]: e.get("value") for e in c["env"]}
assert env["CHROMIUM_BIN"] == "/usr/bin/chromium"
assert env["PYTHONDONTWRITEBYTECODE"] == "1"
print("pythonChromium profile template ok")
PY
pass
