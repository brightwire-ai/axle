#!/usr/bin/env bash
# Identity provider (plan unit A2): on cloud.provider=azure the no-sa-token-automount policy admits the
# workload-identity webhook's projected volume `azure-identity-token` (audience api://AzureADTokenExchange) on
# pods labelled azure.workload.identity/use, in any container; every other projected token stays sidecar-only.
# On gcp the policy is unchanged (no azure variables at all).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render > "$out"
block=$(awk '/^  name: axle-no-sa-token-automount$/,/^---/' "$out")
! grep -q 'azure' <<<"$block" || fail "azure variables rendered on gcp"
grep -q "v.projected.sources.exists(s, has(s.serviceAccountToken))" <<<"$block" || fail "gcp tokenVolumes filter"

render --set cloud.provider=azure > "$out"
block=$(awk '/^  name: axle-no-sa-token-automount$/,/^---/' "$out")
grep -q "'azure.workload.identity/use' in variables.podLabels" <<<"$block" || fail "pod label check"
grep -q "v.name == 'azure-identity-token'" <<<"$block" || fail "webhook volume name"
grep -q "s.serviceAccountToken.audience == 'api://AzureADTokenExchange'" <<<"$block" || fail "federation audience"
grep -q "variables.azureWorkloadIdentity &&" <<<"$block" || fail "exclusion gated on the label"
grep -q 'c.name != "sidecar"' <<<"$block" || fail "sidecar-only mount still enforced for other token volumes"
grep -q 'variables.automountOff' <<<"$block" || fail "automount check kept"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pol = next(d for d in docs if d["kind"] == "ValidatingAdmissionPolicy" and d["metadata"]["name"] == "axle-no-sa-token-automount")
names = [v["name"] for v in pol["spec"]["variables"]]
assert names.index("podLabels") < names.index("azureWorkloadIdentity") < names.index("tokenVolumes") < names.index("tokenMountersOutsideSidecar"), names
assert len(pol["spec"]["validations"]) == 4
print("azure admission policy ok")
PY
pass
