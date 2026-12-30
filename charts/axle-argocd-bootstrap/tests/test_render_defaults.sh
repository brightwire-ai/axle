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
spoke_src = tpl["spec"]["sources"][0]
assert spoke_src["helm"]["ignoreMissingValueFiles"] is True, spoke_src["helm"]
assert spoke_src["helm"]["valueFiles"] == [
    "$fleet/spokes/{{ .path.basename }}/hub-registration.yaml",
    "$fleet/spokes/{{ .path.basename }}/values.yaml",
    "$fleet/spokes/{{ .path.basename }}/modules.yaml",
    "$fleet/spokes/{{ .path.basename }}/pulse-values.yaml",
    "$fleet/spokes/{{ .path.basename }}/egress-allowlist.yaml",
], spoke_src["helm"]["valueFiles"]
print("applicationset structure ok")
PY

  # End-to-end deployment-path proof: follow ApplicationSet/spokes valueFiles + parameters
  # into charts/axle-spoke and invoke the rendered compose-config initContainer entrypoint
  # as a whole with controlled inputs, proving that declaring agents in
  # spokes/<slug>/hub-registration.yaml provisions them without copying into pack.roster,
  # while a registration without agents leaves the rendered manifests byte-for-byte identical.
  e2e_dir=$(mktemp -d)
  trap 'rm -rf "$out" "${out2:-}" "$e2e_dir"' EXIT
  python3 - "$out" "${CHART_DIR}/../axle-spoke" "${HELM}" "$e2e_dir" "${CHART_DIR}/../.." <<'PY'
import json, os, shutil, subprocess, sys, yaml
from pathlib import Path

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
spoke_chart = sys.argv[2]
helm = sys.argv[3]
work = Path(sys.argv[4])
repo_dir = Path(sys.argv[5]).resolve()

aps = [d for d in docs if d["kind"] == "ApplicationSet" and d["metadata"]["name"] == "spokes"][0]
spoke_src = aps["spec"]["template"]["spec"]["sources"][0]
value_files_tpl = spoke_src["helm"]["valueFiles"]

slug = "example"
spoke_dir = work / "spokes" / slug
spoke_dir.mkdir(parents=True)

values_yaml = {
    "slug": slug,
    "profile": "standard",
    "tenant": {
        "hostname": "example.spokes.example.com",
        "displayName": "Example Spoke",
        "gsaEmail": "spoke-example@example-project.iam.gserviceaccount.com",
    },
    "pack": {
        "name": "spoke-base",
        "version": "1.2.3",
        "image": "registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000",
    },
    "budgets": {"monthlyUsd": 250},
    "egress": {"allowlistRef": "default"},
}
(spoke_dir / "values.yaml").write_text(yaml.safe_dump(values_yaml, sort_keys=False))

def render_like_argo():
    cmd = [helm, "template", "axle-spoke", spoke_chart]
    for vf in value_files_tpl:
        assert vf.startswith("$fleet/"), vf
        rel = vf[len("$fleet/"):].replace("{{ .path.basename }}", slug)
        candidate = work / rel
        if candidate.is_file():
            cmd.extend(["-f", str(candidate)])
    cmd.extend(["--set", f"tenant.slug={slug}", "--set", "tenant.profile=standard"])
    res = subprocess.run(cmd, capture_output=True, text=True)
    assert res.returncode == 0, (res.returncode, res.stderr)
    return res.stdout

oc_root = work / "oc"
(oc_root / "node_modules" / "json5").mkdir(parents=True)
(oc_root / "package.json").write_text('{"name":"openclaw"}\n')
(oc_root / "node_modules" / "json5" / "package.json").write_text('{"name":"json5","main":"index.mjs"}\n')
(oc_root / "node_modules" / "json5" / "index.mjs").write_text(
    f"import {{ parseJson5 }} from '{repo_dir / 'services/sidecar/src/json5.js'}'; export default {{ parse: parseJson5 }};\n"
)

def run_compose_config(rendered_yaml, run_name):
    rendered_docs = [d for d in yaml.safe_load_all(rendered_yaml) if d]
    base_cm = next(d for d in rendered_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
    dep = next(d for d in rendered_docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
    init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")

    run_dir = work / run_name
    state_dir = run_dir / "state"
    overlay_dir = state_dir / "overlay"
    base_dir = run_dir / "base"
    pack_dir = run_dir / "pack"
    home_cache = run_dir / "home-cache"
    chroma_dir = run_dir / "chroma"
    for d in (state_dir, overlay_dir, base_dir, pack_dir / "defaults", pack_dir / "templates", home_cache, chroma_dir):
        d.mkdir(parents=True, exist_ok=True)

    (base_dir / "openclaw.json").write_text(
        base_cm["data"]["openclaw.json"].replace("/home/node/.openclaw/overlay", str(overlay_dir))
    )
    if "agent-to-agent.floor.json" in base_cm["data"]:
        (base_dir / "agent-to-agent.floor.json").write_text(base_cm["data"]["agent-to-agent.floor.json"])
    (pack_dir / "templates" / "ENVIRONMENT.md").write_text("# ENV\n{TENANT_NAME} ({TENANT_SLUG})\n")

    env = os.environ.copy()
    env.update({
        "AXLE_BASE_DIR": str(base_dir),
        "AXLE_PACK_DIR": str(pack_dir),
        "AXLE_STATE_DIR": str(state_dir),
        "AXLE_OVERLAY_DIR": str(overlay_dir),
        "AXLE_HOME_CACHE": str(home_cache),
        "AXLE_CHROMA_CACHE": str(chroma_dir),
        "OPENCLAW_ROOT": str(oc_root),
    })
    res = subprocess.run(init["command"] + init["args"], env=env, capture_output=True, text=True)
    assert res.returncode == 0, f"compose-config exited {res.returncode}\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    return state_dir, overlay_dir

baseline = render_like_argo()

# 1. hub-registration.yaml without agents preserves byte-identical spoke manifests.
reg_no_agents = {
    "slug": slug,
    "displayName": "Registration Display Name",
    "profile": "regulated",
    "pack": {"name": "spoke-base", "version": "0.1.0"},
    "gateway": {"policySet": "default", "servers": ["planka"], "personas": ["main"], "rateLimitPerMinute": 120},
    "realm": {
        "displayName": "Registration Realm",
        "clients": [{"clientId": "pulse", "redirectUris": ["https://example-pulse.example.com/*"], "webOrigins": ["https://example-pulse.example.com"]}],
    },
    "contentRepos": [{"repo": "example-org/example-content", "paths": ["wiki/**"], "ops": ["write"]}],
}
(spoke_dir / "hub-registration.yaml").write_text(yaml.safe_dump(reg_no_agents, sort_keys=False))
with_reg_no_agents = render_like_argo()
assert with_reg_no_agents == baseline, "hub-registration.yaml without agents changed spoke render"

# 2. hub-registration.yaml with agents provisions them automatically without pack.roster in values.yaml.
reg_with_agents = dict(reg_no_agents, agents=[
    {"id": "main", "role": "Primary Assistant", "tools": ["read", "write"], "model": "litellm/default", "skills": ["docs"]},
    {"id": "reviewer", "role": "Code Reviewer", "tools": {"allow": ["read"], "deny": ["exec"]}, "model": {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]}},
])
(spoke_dir / "hub-registration.yaml").write_text(yaml.safe_dump(reg_with_agents, sort_keys=False))
with_agents = render_like_argo()
assert with_agents != baseline, "hub-registration.yaml with agents must activate roster provisioning"
# values.yaml still wins on pack.version and tenant.displayName.
docs_agents = [d for d in yaml.safe_load_all(with_agents) if d]
dep = next(d for d in docs_agents if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert dep["metadata"]["annotations"]["axle.dev/pack-version"] == "1.2.3", dep["metadata"]["annotations"]
oc_cm = next(d for d in docs_agents if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
assert '"Example Spoke"' in oc_cm["data"]["axle-tenant.json"], oc_cm["data"]["axle-tenant.json"]
gw_env = next(d for d in docs_agents if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
assert gw_env["data"]["AXLE_PACK_VERSION"] == "1.2.3", gw_env["data"]

# Execute the rendered compose-config entrypoint as a whole (no fragment slicing).
if shutil.which("node"):
    state_none, overlay_none = run_compose_config(with_reg_no_agents, "boot-no-agents")
    live_none = json.loads((overlay_none / "agents.local.json5").read_text())
    assert live_none == {"entries": {}}, live_none
    assert not (state_none / "workspace" / "main").exists()

    state_reg, overlay_reg = run_compose_config(with_agents, "boot-with-agents")
    live_reg = json.loads((overlay_reg / "agents.local.json5").read_text())
    entries = live_reg["entries"]
    assert set(entries) == {"main", "reviewer"}, entries
    assert entries["main"]["name"] == "Primary Assistant", entries["main"]
    assert entries["main"]["description"] == "Primary Assistant", entries["main"]
    assert entries["main"]["model"] == "litellm/default", entries["main"]
    assert entries["main"]["skills"] == ["docs"], entries["main"]
    assert {"read", "write"}.issubset(set(entries["main"]["tools"]["allow"])), entries["main"]["tools"]
    assert entries["reviewer"]["name"] == "Code Reviewer", entries["reviewer"]
    assert entries["reviewer"]["tools"]["deny"] == ["exec"], entries["reviewer"]["tools"]
    assert "read" in entries["reviewer"]["tools"]["allow"], entries["reviewer"]["tools"]
    assert entries["reviewer"]["model"] == {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]}, entries["reviewer"]
    for aid in ("main", "reviewer"):
        assert (state_reg / "workspace" / aid / "memory").is_dir(), f"workspace/{aid}/memory missing"
        env_md = (state_reg / "workspace" / aid / "ENVIRONMENT.md").read_text()
        assert "Example Spoke (example)" in env_md, env_md
        assert "Registration Display Name" not in env_md, env_md
print("applicationset -> axle-spoke deployment path ok")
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
