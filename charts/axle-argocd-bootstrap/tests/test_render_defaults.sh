#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" >/dev/null || fail "helm lint failed"
out=$(mktemp)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
assert_eq "$(count_kind AppProject < "$out")" 1 "only the hub project with no tenants"
assert_eq "$(count_kind Application < "$out")" 2 "root + hub"
assert_eq "$(count_kind ApplicationSet < "$out")" 2 "spokes and spoke-modules ApplicationSets"
assert_eq "$(count_kind CronJob < "$out")" 1 "registry credential refresher"
assert_eq "$(count_kind Role < "$out")" 1 "refresher Role"
assert_eq "$(count_kind RoleBinding < "$out")" 1 "refresher RoleBinding"
assert_eq "$(count_kind ServiceAccount < "$out")" 1 "refresher ServiceAccount"
assert_grep 'path: bootstrap$' "$out" "root points at bootstrap/"
assert_not_grep 'recurse: true' "$out" "root does not recurse into bootstrap/values"
assert_grep 'application.resourceTrackingMethod: annotation' "${CHART_DIR}/argocd-values.yaml" "tracking method"
assert_eq "$(grep -c 'prune: true' "$out")" 4 "prune on root, hub, spokes, spoke-modules"
assert_eq "$(grep -c 'selfHeal: true' "$out")" 4 "selfHeal on root, hub, spokes, spoke-modules"
if python3 -c 'import yaml' 2>/dev/null; then
  python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
aps = [d for d in docs if d["kind"] == "ApplicationSet" and d["metadata"]["name"] == "spokes"][0]
tpl = aps["spec"]["template"]
assert tpl["spec"]["project"] == "spoke-{{ .path.basename }}", tpl["spec"]["project"]
assert tpl["spec"]["destination"]["namespace"] == "spoke-{{ .path.basename }}"
assert tpl["spec"]["sources"][0]["targetRevision"] == '{{ dig "chartVersion" "0.0.0-dev" . }}'
labels = tpl["spec"]["syncPolicy"]["managedNamespaceMetadata"]["labels"]
assert set(labels) == {"axle.dev/tenant", "axle.dev/profile", "axle.dev/managed-by", "axle.dev/edge"}, labels
assert labels["axle.dev/edge"] == "true"
cj = [d for d in docs if d["kind"] == "CronJob"][0]
pod = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]
assert pod["serviceAccountName"] == "argocd-registry-refresher"
assert all("@sha256:" in c["image"] for c in pod["containers"]), "refresher image must be digest-pinned"
assert pod["containers"][0]["securityContext"]["readOnlyRootFilesystem"] is True
role = [d for d in docs if d["kind"] == "Role"][0]
assert role["rules"] == [{"apiGroups": [""], "resources": ["secrets"], "resourceNames": ["repo-axle-charts"], "verbs": ["get", "patch"]}], role["rules"]
assert aps["spec"]["generators"][0]["git"]["files"][0]["path"] == "spokes/*/values.yaml"
print("applicationset structure ok")
PY
fi

# Hub Application: extra value files are fleet-root-relative; Autopilot resources ignored.
out2=$(mktemp)
"${HELM}" template b "${CHART_DIR}" --set 'hubApplication.extraValueFiles[0]=policies/tool-policies/default.yaml' > "$out2"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_grep '\$fleet/policies/tool-policies/default.yaml' "$out2" "extra value file path"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_grep '\$fleet/hub/values.yaml' "$out2" "hub values path"
assert_grep 'jqPathExpressions' "$out2" "hub ignoreDifferences"

pass
