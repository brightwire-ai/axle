#!/usr/bin/env bash
# spoke-modules ApplicationSet: one Application per enabled module per spoke (PRD 14.2 M2).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render --set 'moduleApplicationSet.versions.planka=1.2.3' --set 'moduleApplicationSet.versions.twenty=0.9.0' \
  --show-only templates/applicationset-spoke-modules.yaml > "$out"
python3 - "$out" <<'PY'
import sys, yaml
aps = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d][0]
assert aps["metadata"]["name"] == "spoke-modules"
assert aps["spec"]["goTemplate"] is True
gens = aps["spec"]["generators"][0]["matrix"]["generators"]
assert gens[0]["git"]["files"][0]["path"] == "spokes/*/modules.yaml"
assert gens[1]["list"]["elementsYaml"] == '{{ dig "modules" (list) . | toJson }}', gens[1]
tpl = aps["spec"]["template"]
assert tpl["metadata"]["name"] == "spoke-{{ .path.basename }}-{{ .name }}"
assert tpl["spec"]["project"] == "spoke-{{ .path.basename }}"
assert tpl["spec"]["destination"]["namespace"] == "spoke-{{ .path.basename }}"
src = tpl["spec"]["sources"][0]
assert src["chart"] == "module-{{ .name }}"
assert src["targetRevision"] == '{{ dig "version" (dig .name "" (fromJson `{"planka":"1.2.3","twenty":"0.9.0"}`)) . }}', src["targetRevision"]
assert src["helm"]["valueFiles"] == ["$fleet/spokes/{{ .path.basename }}/values.yaml"]
assert src["helm"]["values"] == '{{ dig "values" (dict) . | toYaml }}'
params = {p["name"]: p["value"] for p in src["helm"]["parameters"]}
assert params == {"tenant.slug": "{{ .path.basename }}", "module.enabled": "{{ dig \"enabled\" true . }}",
                  "module.state": "{{ dig \"state\" \"\" . }}", "module.retainDataUntil": "{{ dig \"retainDataUntil\" \"\" . }}"}, params
assert "CreateNamespace=true" not in tpl["spec"]["syncPolicy"]["syncOptions"], "the spoke Application owns the namespace"
assert aps["spec"]["syncPolicy"]["preserveResourcesOnDeletion"] is True
assert tpl["spec"]["syncPolicy"]["retry"]["limit"] == 2
print("spoke-modules applicationset ok")
PY
render --set moduleApplicationSet.enabled=false > "$out"
assert_eq "$(count_kind ApplicationSet < "$out")" 1 "toggle off leaves the spokes ApplicationSet only"
pass
