"""tenant-acceptance: tools/migrate/test-spoke.sh for each selected tenant, its sections folded into one check.

test-spoke.sh already proves one spoke end to end (Argo app, gateway, sidecar, overlay, roster, skills, policy,
governed MCP, modules, Pulse, LiteLLM key, sidecar backup, audit stream, secrets synced); the suite calls it rather
than restating those checks. The recall test (chat completions against MEMORY.md) is migration-only and skipped.
"""

import os
import re

from ..context import Skip
from ..probes import REPO
from . import check

TEST_SPOKE = os.path.join(REPO, "tools", "migrate", "test-spoke.sh")
ROW = re.compile(
    r"^\| (?P<name>[^|]+?) \| \*\*(?P<status>PASS|FAIL|SKIP)\*\* \| (?P<detail>.*) \|$"
)


@check(
    "tenant-acceptance",
    "tools/migrate/test-spoke.sh sections for each selected tenant (--tenant, else the roster canary): Argo, gateway, sidecar, "
    "overlay, roster, skills, policy, governed MCP, modules, Pulse, LiteLLM key, backup, audit stream, secrets",
    requires=("bash", "kubectl", "secret-store", "tenant"),
)
def tenant_acceptance(ctx, rec):
    missing = [b for b in ("jq", "curl", "node", "python3") if not ctx.have(b)]
    if missing:
        raise Skip(f"test-spoke.sh needs {', '.join(missing)}")
    if not ctx.runner.run(["python3", "-c", "import yaml"], timeout=30).ok:
        raise Skip('test-spoke.sh needs PyYAML (python3 -c "import yaml" failed)')
    home = os.path.join(ctx.report_dir, "test-spoke")
    env = {
        "MIGRATE_HOME": home,
        "AXLE_CLOUD_PROVIDER": ctx.provider,
        "FLEET_DIR": ctx.fleet.root,
        "AXLE_NS_PREFIX": ctx.fleet.ns_prefix,
    }
    if ctx.env.get("KUBECONFIG"):
        env["AXLE_KUBECONFIG"] = ctx.env["KUBECONFIG"].split(os.pathsep)[0]
    elif not ctx.env.get("AXLE_KUBECONFIG"):
        env["AXLE_KUBECONFIG"] = os.path.expanduser("~/.kube/config")
    if ctx.provider == "azure":
        env["AXLE_AZURE_PREFIX"] = ctx.azure_prefix()
    elif ctx.gcp_project():
        env["AXLE_PROJECT"] = ctx.gcp_project()
    for slug in ctx.tenants:
        out = os.path.join(ctx.report_dir, f"test-spoke-{slug}.md")
        r = ctx.runner.run(
            [
                "bash",
                TEST_SPOKE,
                slug,
                "--provider",
                ctx.provider,
                "--fleet-dir",
                ctx.fleet.root,
                "--skip-recall",
                "--report",
                out,
            ],
            timeout=ctx.budget(ctx.remaining()),
            env=env,
        )
        rows = []
        if os.path.isfile(out):
            with open(out, encoding="utf-8") as fh:
                rows = [
                    m.groupdict() for m in (ROW.match(ln.strip()) for ln in fh) if m
                ]
        if not rows:
            rec.bad(
                f"{slug}: test-spoke.sh wrote no report (rc {r.rc}): {r.brief(240)}"
            )
            continue
        counts = {
            s: sum(1 for x in rows if x["status"] == s)
            for s in ("PASS", "FAIL", "SKIP")
        }
        for x in rows:
            if x["status"] == "FAIL":
                rec.bad(f"{slug} {x['name']}: {x['detail'][:300]}")
        line = f"{slug}: test-spoke.sh PASS {counts['PASS']}, FAIL {counts['FAIL']}, SKIP {counts['SKIP']} ({os.path.basename(out)})"
        (rec.note if counts["FAIL"] else rec.ok)(line)
        if r.rc not in (0, 1):
            rec.bad(f"{slug}: test-spoke.sh exited {r.rc}: {r.brief(200)}")
    rec.summary = rec.summary or f"test-spoke.sh clean for {', '.join(ctx.tenants)}"
