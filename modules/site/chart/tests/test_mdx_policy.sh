#!/usr/bin/env bash
# MDX content-safety policy: default audit, off/require render matching env, schema rejects others.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render > "$out"
python3 - "$out" <<'PY' || fail "default builder.mdxPolicy must render SITE_MDX_POLICY=audit"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
found = 0
for d in docs:
    specs = []
    if d["kind"] in ("Deployment", "Job"):
        specs.append(d["spec"]["template"]["spec"])
    if d["kind"] == "CronJob":
        specs.append(d["spec"]["jobTemplate"]["spec"]["template"]["spec"])
    for spec in specs:
        for c in spec.get("containers", []):
            env = {e["name"]: e.get("value") for e in c.get("env", [])}
            if "SITE_TARGET" in env:
                assert env.get("SITE_MDX_POLICY") == "audit", env
                found += 1
assert found, "no site-builder container env found"
print("default audit ok")
PY
render --set builder.mdxPolicy=off > "$out"
if ! grep -q 'name: SITE_MDX_POLICY' "$out" || ! grep -A1 'name: SITE_MDX_POLICY' "$out" | grep -q 'value: "off"'; then
  fail "builder.mdxPolicy=off must render SITE_MDX_POLICY=off"
fi
render --set builder.mdxPolicy=require > "$out"
if ! grep -q 'name: SITE_MDX_POLICY' "$out" || ! grep -A1 'name: SITE_MDX_POLICY' "$out" | grep -q 'value: "require"'; then
  fail "builder.mdxPolicy=require must render SITE_MDX_POLICY=require"
fi
! render --set builder.mdxPolicy=block >/dev/null 2>&1 || fail "schema must reject builder.mdxPolicy=block"
pass
