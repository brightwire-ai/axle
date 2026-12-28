"""axle-conformance command line: argument parsing, profiles, the time-boxed check loop and the report."""

import argparse
import os
import secrets
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime

from . import report
from .checks import REGISTRY, Recorder, unmet
from .context import CheckError, Context, Skip
from .fleet import SLUG_RE, Fleet, FleetError
from .net import Net
from .probes import REPO
from .runner import SubprocessRunner

ORDER = [
    "argo-health",
    "admission",
    "secrets-isolation",
    "identity-tokens",
    "objects-roundtrip",
    "edge-certificates",
    "keycloak-brokering",
    "axle-mcp",
    "gateway-signing",
    "litellm-probe-gate",
    "operator-principal",
    "hub-conversation",
    "backup-restore",
    "spend-report",
    "release-pins",
    "secrets-synced",
    "tenant-acceptance",
    "axle-mcp-reads",
]
PROFILES = {
    "install": list(ORDER),
    "release": [
        "argo-health",
        "admission",
        "edge-certificates",
        "axle-mcp",
        "gateway-signing",
        "litellm-probe-gate",
        "operator-principal",
        "hub-conversation",
        "release-pins",
        "secrets-synced",
    ],
    "weekly": [c for c in ORDER if c != "hub-conversation"],
}
SCHEMA = os.path.join(REPO, "schemas", "conformance-report.v1.json")
# hub-conversation needs a person (POST /api/conversations takes a human principal only, ADR-010): the install workflow
# runs everything else and a hub admin runs this one afterwards.
PERSON_CHECK_NOTE = (
    "hub-conversation is the check a person runs: POST /api/conversations accepts only a hub-admin person (ADR-010), "
    "so the install workflow does not hold that token and this check SKIPs there. After the workflow, a hub admin "
    "runs the spoke-acceptance skill, or this tool with --check hub-conversation and AXLE_OPERATOR_TOKEN set."
)
OPERATOR_PROBE_NOTE = (
    "operator-principal checks hub/values.yaml on every run. Its live probe (GET /api/tenants with "
    "AXLE_OPERATOR_TOKEN) SKIPs in the install workflow, which must not hold a person's token. "
    "401 invalid token means control-api has no OIDC issuer or rejected the audience (mcp-axle and "
    "control-api). 403 human principal is in no hub-admin group means the account is missing from "
    "that group (on Entra, axle-hub-admins). Re-run with the token after sign-in."
)


def parse_args(argv):
    p = argparse.ArgumentParser(
        prog="axle-conformance",
        description="Prove an Axle installation end to end and write one report (PRD F16).",
    )
    p.add_argument("--provider", choices=("gcp", "azure"), required=True)
    p.add_argument(
        "--fleet",
        required=True,
        help="fleet checkout: hostnames, tenants, chat provider, edge flavour and pins come from here",
    )
    p.add_argument(
        "--report", required=True, help="directory for report.md and report.json"
    )
    p.add_argument("--profile", choices=sorted(PROFILES), default="install")
    p.add_argument(
        "--tenant",
        action="append",
        default=[],
        help="tenant slug for the tenant-scoped checks (repeatable; default: the roster canary)",
    )
    p.add_argument(
        "--hub-url",
        default="",
        help="Control API base URL (default: port-forward to svc/control-api)",
    )
    p.add_argument(
        "--hub-token-from",
        choices=("kv", "sm", "env"),
        default="",
        help="Key Vault platform--control-api--HUB-TOKEN (az), Secret Manager (gcloud) or AXLE_HUB_TOKEN; default env when set, else the provider store",
    )
    p.add_argument(
        "--drills",
        action="store_true",
        help="also run the mutating drills: VAP self-heal, full restore into a scratch database",
    )
    p.add_argument(
        "--login",
        action="store_true",
        help="keycloak-brokering signs in the declared test user (AXLE_CONFORMANCE_LOGIN_*)",
    )
    p.add_argument(
        "--timeout",
        type=int,
        default=300,
        help="time box per check in seconds (default 300)",
    )
    p.add_argument(
        "--check",
        action="append",
        default=[],
        choices=ORDER,
        help="run only these checks of the profile (repeatable)",
    )
    p.add_argument(
        "--azure-prefix",
        default="",
        help="Terraform name_prefix for Key Vault names (default AXLE_AZURE_PREFIX or the platform store)",
    )
    p.add_argument(
        "--gcp-project",
        default="",
        help="Secret Manager project (default AXLE_PROJECT or gcloud config)",
    )
    p.add_argument("--platform-namespace", default="platform")
    p.add_argument("--argocd-namespace", default="argocd")
    a = p.parse_args(argv)
    for t in a.tenant:
        if not SLUG_RE.match(t):
            p.error(f"--tenant {t!r} is not a tenant slug")
    if a.timeout < 30:
        p.error("--timeout must be at least 30 seconds")
    return a


def _git_commit(path):
    try:
        r = subprocess.run(
            ["git", "-C", path, "rev-parse", "--short=12", "HEAD"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        return r.stdout.strip() if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def run_check(ctx, chk, timeout, grace=15):
    res = report.CheckResult(chk.name, chk.title, chk.requires)
    rec = Recorder(ctx, res)
    t0 = time.monotonic()
    reason = unmet(ctx, chk.requires)
    if reason:
        res.status, res.summary = "SKIP", reason
        return res
    box = {}

    def body():
        ctx.start_check(timeout)
        try:
            chk.fn(ctx, rec)
        except Skip as e:
            box["skip"] = str(e)
        except CheckError as e:
            rec.bad(str(e))
        except Exception as e:  # noqa: BLE001 - a broken check is a FAIL with evidence, never a crash of the run
            rec.bad(f"check raised {type(e).__name__}: {e}")

    th = threading.Thread(target=body, name=f"check-{chk.name}", daemon=True)
    th.start()
    th.join(timeout + grace)
    res.seconds = time.monotonic() - t0
    if th.is_alive():
        rec.bad(f"timed out after {timeout} s")
    if "skip" in box and not rec.failed:
        res.status, res.summary = "SKIP", ctx.redact(box["skip"])
        res.evidence.append(f"skip: {res.summary}")
        return res
    if rec.skipped and not rec.failed:
        more = f" (+{len(rec.skipped) - 1} more)" if len(rec.skipped) > 1 else ""
        res.status, res.summary = "SKIP", rec.skipped[0] + more
        return res
    res.status = "FAIL" if rec.failed else "PASS"
    res.summary = ctx.redact(rec.summary or ("failed" if rec.failed else "ok"))
    return res


def main(
    argv=None, runner=None, net=None, env=None, out=sys.stdout, clock=time.monotonic
):
    a = parse_args(sys.argv[1:] if argv is None else argv)
    env = dict(os.environ if env is None else env)
    try:
        fleet = Fleet(a.fleet)
    except FleetError as e:
        print(f"axle-conformance: {e}", file=sys.stderr)
        return 2
    if fleet.provider and fleet.provider != a.provider:
        print(
            f"axle-conformance: --provider {a.provider} but the fleet declares cloud.provider {fleet.provider}",
            file=sys.stderr,
        )
        return 2
    if fleet.chat_provider not in (
        "mattermost",
        "teams",
        "none",
    ) or fleet.edge_flavor not in ("gke", "agc", "ngf"):
        print(
            f"axle-conformance: unknown controlApi.chat.provider {fleet.chat_provider!r} or edge.flavor {fleet.edge_flavor!r} in the fleet",
            file=sys.stderr,
        )
        return 2
    unknown = [t for t in a.tenant if t not in fleet.spokes]
    if unknown:
        print(
            f"axle-conformance: --tenant {', '.join(unknown)} not in {fleet.root}/spokes",
            file=sys.stderr,
        )
        return 2
    os.makedirs(a.report, exist_ok=True)
    started = datetime.now(UTC)
    run_id = started.strftime("%Y%m%dT%H%M%SZ") + "-" + secrets.token_hex(3)
    log_path = os.path.join(a.report, "run.log")
    log_fh = open(log_path, "w", encoding="utf-8")  # noqa: SIM115 - closed in finally
    lock = threading.Lock()

    def log(line):
        with lock:
            log_fh.write(
                f"[{datetime.now(UTC).strftime('%H:%M:%SZ')}] {ctx.redact(line) if ctx else line}\n"
            )
            log_fh.flush()

    ctx = None
    runner = runner or SubprocessRunner(log=log, env=env)
    tenants = a.tenant or ([fleet.canary] if fleet.canary else [])
    ctx = Context(
        provider=a.provider,
        fleet=fleet,
        runner=runner,
        net=net or Net(),
        run_id=run_id,
        report_dir=a.report,
        tenants=tenants,
        profile=a.profile,
        drills=a.drills,
        login=a.login,
        timeout=a.timeout,
        hub_url=a.hub_url,
        hub_token_from=a.hub_token_from,
        azure_prefix=a.azure_prefix,
        gcp_project=a.gcp_project,
        platform_ns=a.platform_namespace,
        argocd_ns=a.argocd_namespace,
        env=env,
        log=log,
        clock=clock,
    )
    names = [c for c in PROFILES[a.profile] if not a.check or c in a.check]
    results = []
    print(
        f"axle-conformance {run_id}: profile {a.profile}, provider {a.provider}, {len(names)} checks, tenants {', '.join(tenants) or 'none'}",
        file=out,
    )
    try:
        for name in names:
            res = run_check(ctx, REGISTRY[name], a.timeout)
            results.append(res)
            print(f"  {res.status:4}  {name:20} {res.summary[:110]}", file=out)
            log(f"{res.status} {name}: {res.summary}")
    finally:
        ctx.close()
    notes = []
    if "operator-principal" in names:
        notes.append(OPERATOR_PROBE_NOTE)
    if "hub-conversation" in names:
        notes.append(PERSON_CHECK_NOTE)
    doc = report.build(
        {
            "tool": {"name": "axle-conformance", "commit": _git_commit(REPO)},
            "runId": run_id,
            "startedAt": started.isoformat().replace("+00:00", "Z"),
            "finishedAt": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "provider": a.provider,
            "profile": a.profile,
            "drills": a.drills,
            "login": a.login,
            "tenants": tenants,
            "notes": notes,
            "fleet": {
                "commit": _git_commit(fleet.root),
                "chatProvider": fleet.chat_provider,
                "edgeFlavor": fleet.edge_flavor,
                "domain": fleet.domain,
            },
        },
        results,
    )
    report.write(a.report, doc, SCHEMA)
    log_fh.close()
    s = doc["summary"]
    print(
        f"{'PASS' if s['ok'] else 'FAIL'}: PASS {s['pass']}, FAIL {s['fail']}, SKIP {s['skip']} -> {os.path.join(a.report, 'report.md')}",
        file=out,
    )
    return 0 if s["ok"] else 1
