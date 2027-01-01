#!/usr/bin/env bash
# Every file a hook script sources from its own directory is mounted next to it (plan unit A1c: A2 made identities.sh,
# projects.sh and human-admins.sh source identity-token.sh, but the Jobs projected only the main script, so the hooks
# could not start in the cluster). Checked on a render with every script hook on, on both clouds.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
PRIV='[{"name":"Coaching","private":true,"owner":"coach-one","humans":["owner@example.com"]}]'
all=(--set identities.enabled=true --set 'identities.personas={main,coach-one}' --set projects.enabled=true
  --set-json "projects.items=$PRIV" --set humanAdmins.enabled=true --set 'humanAdmins.humans[0].email=owner@example.com'
  --set humanAdmins.apiKeys=true)
render "${all[@]}" --set secrets.projectId=example-project > "$tmp/gcp.yaml"
render "${all[@]}" --set cloud.provider=azure --set tenant.azure.clientId=c --set secrets.azure.tenantId=t \
  --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net --set-string 'database.sslCa=-----BEGIN CERTIFICATE-----' > "$tmp/azure.yaml"
for f in "$tmp/gcp.yaml" "$tmp/azure.yaml"; do
python3 - "$f" "${CHART_DIR}" <<'PY' || fail "hook mounts ($(basename "$f"))"
import os, re, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cms = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}
checked = 0
for d in docs:
    if d["kind"] != "Job":
        continue
    spec = d["spec"]["template"]["spec"]
    vols = {v["name"]: v for v in spec.get("volumes", [])}
    for c in spec["containers"]:
        for arg in c.get("command", []):
            m = re.fullmatch(r"/scripts/([a-z-]+\.sh)", arg)
            if not m:
                continue
            script = m.group(1)
            mount = next(vm for vm in c["volumeMounts"] if vm["mountPath"] == "/scripts")
            cm = vols[mount["name"]]["configMap"]
            items = {i["path"]: i["key"] for i in cm.get("items", [])} or {k: k for k in cms[cm["name"]]["data"]}
            assert script in items, (d["metadata"]["name"], script, items)
            if script == "restore-once.sh":
                assert "restore.sh" in items, (d["metadata"]["name"], "restore.sh missing beside restore-once.sh", items)
            path = next(p for p in (os.path.join(sys.argv[2], d, script) for d in ("scripts", "files")) if os.path.exists(p))
            src = open(path).read()
            for dep in re.findall(r'^\. "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)/([a-z-]+\.sh)"', src, re.M):
                assert dep in items, f"{d['metadata']['name']}: {script} sources {dep}, which is not mounted ({sorted(items)})"
                assert items[dep] in cms[cm["name"]]["data"], (d["metadata"]["name"], dep)
            checked += 1
assert checked >= 3, checked
print(f"{os.path.basename(sys.argv[1])}: {checked} script hook(s), every sourced file mounted")
PY
done
pass
