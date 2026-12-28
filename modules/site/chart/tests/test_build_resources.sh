#!/usr/bin/env bash
# Builder resources (U17): the dev and prod watch Deployments request builder.watchResources (a small CPU request,
# the same limit), so they stay schedulable on the small profile; one-off build Jobs keep builder.resources.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$tmp/out.yaml"
python3 - "$tmp/out.yaml" <<'PY' || fail "builder resources"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def req(d):
    spec = d["spec"]["template"]["spec"]
    return spec["containers"][0]["resources"]
watch = {d["metadata"]["name"]: req(d) for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"].startswith("site-build-")}
jobs = {d["metadata"]["name"]: req(d) for d in docs if d["kind"] == "Job" and "-build-" in d["metadata"]["name"]}
assert watch and jobs, (list(watch), list(jobs))
assert all(r["requests"]["cpu"] == "100m" and r["limits"]["cpu"] == "2" for r in watch.values()), watch
assert all(r["requests"]["cpu"] == "100m" and r["requests"]["memory"] == "256Mi" for r in jobs.values()), jobs
PY
pass
