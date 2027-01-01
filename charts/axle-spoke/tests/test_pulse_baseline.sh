#!/usr/bin/env bash
# Spoke Pulse baseline defaults (#2298): feature flags, identity, auto projects
# dataset producer, auto websiteReview, derived serviceUrls with overrides,
# trimmed-vs-verbose equivalence, and hub Pulse modules map normalization.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
REPO_ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

pulse_cfg_json() {
  python3 - "$1" <<'PY'
import json, sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("kind") == "ConfigMap" and d.get("metadata", {}).get("name") == "pulse-config":
        print(json.dumps(d.get("data", {}), sort_keys=True))
        sys.exit(0)
raise SystemExit("pulse-config not found")
PY
}

# 1. Baseline spoke defaults with no Pulse flags specified.
render --set tenant.slug=alpha --set pulse.enabled=true --set pulse.hostname=alpha-pulse.example.test > "$tmp/base.yaml"
python3 - "$tmp/base.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")["data"]
assert cfg["FEATURE_DASHBOARDS"] == "true", cfg
assert cfg["FEATURE_DASHBOARDS_V2"] == "true", cfg
assert cfg["FEATURE_INTEGRATIONS"] == "true", cfg
assert cfg["FEATURE_PUBLIC_DASHBOARDS"] == "false", cfg
assert cfg["FEATURE_PAGEFORGE"] == "false", cfg
assert cfg["FEATURE_SPOKE_DECOMMISSION_PREVIEW"] == "false", cfg
assert "FEATURE_WEBSITE_REVIEW" not in cfg, cfg
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "pulse")
envs = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert envs.get("PULSE_IDENTITY_MODE") == "metadata", envs
PY

# 2. Auto projects dataset producer when Pulse + Planka + datasetsBucket are set.
render --set tenant.slug=alpha --set pulse.enabled=true --set pulse.hostname=alpha-pulse.example.test \
  --set pulse.config.datasetsBucket=example-alpha-datasets --set modules.planka.enabled=true > "$tmp/proj.yaml"
# The dataset producer is not part of the public snapshot, so no producer CronJob renders.
! grep -q 'name: dataset-producer-projects' "$tmp/proj.yaml" || fail "public snapshot must not render the dataset producer CronJob"

# Opt-out suppresses auto producer.
render --set tenant.slug=alpha --set pulse.enabled=true --set pulse.hostname=alpha-pulse.example.test \
  --set pulse.config.datasetsBucket=example-alpha-datasets --set modules.planka.enabled=true \
  --set datasets.defaultProjectsProducer=false > "$tmp/no-proj.yaml"
! grep -q 'name: dataset-producer-projects' "$tmp/no-proj.yaml" || fail "defaultProjectsProducer=false must suppress auto CronJob"

# Explicit projects producer does not duplicate.
cat > "$tmp/explicit-proj.yaml" <<'YAML'
tenant: { slug: alpha }
pulse:
  enabled: true
  hostname: alpha-pulse.example.test
  config:
    datasetsBucket: example-alpha-datasets
modules:
  planka: { enabled: true }
datasets:
  producers:
    - name: projects
      schedule: "15 * * * *"
      kind: projects
YAML
render -f "$tmp/explicit-proj.yaml" > "$tmp/explicit-proj-out.yaml"
cnt=$(python3 - "$tmp/explicit-proj-out.yaml" <<'PY'
import sys, yaml
print(sum(1 for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "CronJob" and d["metadata"]["name"] == "dataset-producer-projects"))
PY
)
assert_eq "$cnt" 0 "public snapshot ships no dataset producer CronJob"

# 3. Derived serviceUrls, Teams fallback, auto websiteReview, and trimmed-vs-verbose equivalence.
cat > "$tmp/trimmed.yaml" <<'YAML'
tenant: { slug: alpha, hostname: alpha.example.test }
pulse:
  enabled: true
  hostname: alpha-pulse.example.test
  config:
    realm: client-alpha
    dashboardsBucket: example-alpha-dashboards
    datasetsBucket: example-alpha-datasets
    docsBucket: example-alpha-docs
gateway:
  channels:
    msteams: { enabled: true }
modules:
  - { name: planka, enabled: true }
  - { name: twenty, enabled: true }
  - { name: akaunting, enabled: true }
  - { name: open-webui, enabled: true }
  - { name: documenso, enabled: true }
  - { name: docs, enabled: true }
  - { name: site, enabled: true }
YAML
cat > "$tmp/verbose.yaml" <<'YAML'
tenant: { slug: alpha, hostname: alpha.example.test }
pulse:
  enabled: true
  hostname: alpha-pulse.example.test
  identity: { enabled: true, mode: metadata }
  config:
    realm: client-alpha
    dashboardsBucket: example-alpha-dashboards
    datasetsBucket: example-alpha-datasets
    docsBucket: example-alpha-docs
    featureFlags:
      dashboards: true
      dashboardsV2: true
      integrations: true
      publicDashboards: false
      pageforge: false
      websiteReview: true
    serviceUrls:
      boards: https://alpha-boards.example.test
      books: https://alpha-books.example.test
      chat: https://alpha-chat.example.test
      crm: https://alpha-crm.example.test
      docs: https://alpha-docs.example.test
      sign: https://alpha-sign.example.test
      site: https://www.alpha.example.test
      teams: https://teams.microsoft.com
gateway:
  channels:
    msteams: { enabled: true }
modules:
  - { name: planka, enabled: true }
  - { name: twenty, enabled: true }
  - { name: akaunting, enabled: true }
  - { name: open-webui, enabled: true }
  - { name: documenso, enabled: true }
  - { name: docs, enabled: true }
  - { name: site, enabled: true }
YAML
render -f "$tmp/trimmed.yaml" > "$tmp/trimmed-out.yaml"
render -f "$tmp/verbose.yaml" > "$tmp/verbose-out.yaml"
pulse_cfg_json "$tmp/trimmed-out.yaml" > "$tmp/trimmed.json"
pulse_cfg_json "$tmp/verbose-out.yaml" > "$tmp/verbose.json"
diff -u "$tmp/trimmed.json" "$tmp/verbose.json" || fail "trimmed values must match verbose pulse-config"

# Explicit websiteReview: false overrides auto-enable even with site enabled.
render -f "$tmp/trimmed.yaml" --set 'pulse.config.featureFlags.websiteReview=false' > "$tmp/wr-off.yaml"
assert_grep 'FEATURE_WEBSITE_REVIEW: "false"' "$tmp/wr-off.yaml" "explicit websiteReview=false respected"

# serviceUrls.site alone auto-enables websiteReview; explicit URL overrides derived URL.
render --set tenant.slug=alpha --set pulse.enabled=true --set pulse.hostname=alpha-pulse.example.test \
  --set modules.planka.enabled=true \
  --set pulse.config.serviceUrls.boards=https://custom-boards.example.test \
  --set pulse.config.serviceUrls.site=https://www.custom.example.test > "$tmp/override.yaml"
assert_grep 'BOARDS_URL: "https://custom-boards.example.test"' "$tmp/override.yaml" "explicit serviceUrls override derived"
assert_grep 'FEATURE_WEBSITE_REVIEW: "true"' "$tmp/override.yaml" "serviceUrls.site auto-enables websiteReview"
pulse_cfg_json "$tmp/override.yaml" > "$tmp/override.json"
python3 - "$tmp/override.json" "$REPO_ROOT/tools/migrate/lib" <<'PY'
import json, pathlib, sys
sys.path.insert(0, sys.argv[2])
import pulse_config_check as check
data = json.loads(pathlib.Path(sys.argv[1]).read_text())
# External serviceUrls.site passes when site module is absent from modules.yaml.
assert check.check_spoke({"modules": [{"name": "planka", "enabled": True}]}, data) == [], data
# Explicitly disabled site module still fails conformance.
errs = check.check_spoke(
    {"modules": [{"name": "planka", "enabled": True}, {"name": "site", "enabled": False}]},
    data,
)
assert "SITE_URL is set but module site is not enabled" in errs, errs
PY

# 4. Mattermost channel fallback is gated on mattermost module (never contradicts pulse_config_check.py).
cat > "$tmp/mm-no-mod.yaml" <<'YAML'
tenant: { slug: alpha, hostname: alpha.example.test }
pulse:
  enabled: true
  hostname: alpha-pulse.example.test
gateway:
  channels:
    mattermost:
      enabled: true
      baseUrl: https://mm-ext.example.test
modules:
  - { name: planka, enabled: true }
YAML
render -f "$tmp/mm-no-mod.yaml" > "$tmp/mm-no-mod-out.yaml"
pulse_cfg_json "$tmp/mm-no-mod-out.yaml" > "$tmp/mm-no-mod.json"
python3 - "$tmp/mm-no-mod.json" "$REPO_ROOT/tools/migrate/lib" <<'PY'
import json, pathlib, sys
sys.path.insert(0, sys.argv[2])
import pulse_config_check as check
data = json.loads(pathlib.Path(sys.argv[1]).read_text())
assert "THREADS_URL" not in data, data
mods = {"modules": [{"name": "planka", "enabled": True}]}
assert check.check_spoke(mods, data) == [], check.check_spoke(mods, data)
PY

# 5. Default pulse.identity.enabled=true least-privilege isolation:
#    - default chart (pulse.enabled=false) has zero pulse workloads and zero metadata egress rules.
#    - pulse.enabled=true mounts no SA token and opens 169.254.169.254/32 ONLY for axle.dev/component=pulse.
render --set tenant.slug=alpha > "$tmp/pulse-off.yaml"
! grep -q '169.254.169.254/32' "$tmp/pulse-off.yaml" || fail "pulse.enabled=false must render no metadata egress"
! grep -q 'name: pulse$' "$tmp/pulse-off.yaml" || fail "pulse.enabled=false must render no pulse objects"
python3 - "$tmp/base.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sa = next(d for d in docs if d["kind"] == "ServiceAccount" and d["metadata"]["name"] == "pulse")
assert sa.get("automountServiceAccountToken") is False, sa
meta_pols = [d for d in docs if d["kind"] == "NetworkPolicy" and "169.254.169.254/32" in yaml.safe_dump(d)]
assert len(meta_pols) == 1, meta_pols
assert meta_pols[0]["metadata"]["name"] == "pulse", meta_pols[0]["metadata"]
assert meta_pols[0]["spec"]["podSelector"]["matchLabels"].get("axle.dev/component") == "pulse", meta_pols[0]["spec"]
PY

# 6. Hub Pulse modules: map form renders sorted without deprecation; list form normalizes WITH deprecation.
cat > "$tmp/hub-map.yaml" <<'YAML'
tenant: { slug: hub }
hub: { enabled: true }
pulse:
  enabled: true
  profile: hub
  config:
    realm: hub
    modules:
      spend: true
      fleet: { enabled: true }
      queue: false
      hub-admin: true
YAML
render -f "$tmp/hub-map.yaml" > "$tmp/hub-map-out.yaml"
python3 - "$tmp/hub-map-out.yaml" <<'PY'
import sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert cm["data"]["PULSE_MODULES"] == "fleet,hub-admin,spend", cm["data"]
assert "axle.dev/deprecation" not in (cm["metadata"].get("annotations") or {}), cm["metadata"]
PY

cat > "$tmp/hub-list.yaml" <<'YAML'
tenant: { slug: hub }
hub: { enabled: true }
pulse:
  enabled: true
  profile: hub
  config:
    realm: hub
    modules: [fleet, spend, hub-admin]
YAML
render -f "$tmp/hub-list.yaml" \
  --set pulse.identity.mode=projected-token \
  --set tenant.gsaEmail=hub-pulse@example.iam.gserviceaccount.com \
  --set sidecar.identity.workloadPool=example.svc.id.goog \
  --set secrets.cluster.name=c --set secrets.cluster.location=l --set secrets.cluster.projectId=example-project > "$tmp/hub-list-out.yaml"
python3 - "$tmp/hub-list-out.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert cm["data"]["PULSE_MODULES"] == "fleet,spend,hub-admin", cm["data"]
assert "deprecated" in (cm["metadata"].get("annotations") or {}).get("axle.dev/deprecation", ""), cm["metadata"]
cred = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-gcp-credential")
assert "axle.dev/deprecation" not in (cred["metadata"].get("annotations") or {}), cred["metadata"]
PY

pass
