#!/usr/bin/env python3
"""Helpers for .github/workflows/terraform.yml.

gate              decide whether this job may request a Google token
fetch             read the tfvars and backend secrets, strip impersonation, write mode 0600
accept-plan-run   accept a previous workflow run as an apply source

Secret payloads and access tokens are never printed.
"""

import base64
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SA_RE = re.compile(
    r"^[A-Za-z0-9-]{3,30}@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$"
)
IMP_RE = re.compile(r"^impersonate_service_account\s*=")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
WORKFLOW_PATH = ".github/workflows/terraform.yml"


def untrusted_pull_request(event, fork, head_repo, repository):
    """True when a pull request must not receive cloud credentials."""
    if event != "pull_request":
        return False
    if fork == "true":
        return True
    if head_repo and repository and head_repo != repository:
        return True
    return False


def plan_decision(
    event, ref, fork, head_repo, repository, plan_sa, wif, tfvars_secret, backend_secret
):
    """Return (run|skip|fail, reason). Reasons name variables, never values."""
    if untrusted_pull_request(event, fork, head_repo, repository):
        return "skip", "fork pull request"
    if event == "workflow_dispatch" and ref != "refs/heads/main":
        return (
            "skip",
            "workflow_dispatch plan with credentials runs on refs/heads/main only",
        )
    if event not in ("pull_request", "workflow_dispatch"):
        return "skip", "unsupported event"
    required = {
        "AXLE_TERRAFORM_PLAN_SA": plan_sa,
        "AXLE_WIF_PROVIDER": wif,
        "AXLE_TERRAFORM_TFVARS_SECRET": tfvars_secret,
        "AXLE_TERRAFORM_BACKEND_SECRET": backend_secret,
    }
    missing = [name for name, value in required.items() if not value]
    if missing:
        reason = "repository variables for Terraform CI are not set: " + ", ".join(
            missing
        )
        if event == "workflow_dispatch":
            return "fail", reason
        return "skip", reason
    return "run", "ok"


def strip_impersonation(text):
    """Drop single-line impersonate_service_account assignments. Keep comments."""
    kept = []
    for line in text.splitlines(keepends=True):
        body = line.lstrip()
        if body.startswith("#") or body.startswith("//"):
            kept.append(line)
            continue
        if IMP_RE.match(body):
            continue
        kept.append(line)
    return "".join(kept)


def has_assignment(text):
    for line in text.splitlines():
        body = line.strip()
        if body and not body.startswith("#") and not body.startswith("//"):
            return True
    return False


def project_from_sa(email):
    match = SA_RE.fullmatch(email or "")
    if not match:
        raise SystemExit("service account email is not a Google Cloud service account")
    return match.group(1)


def accept_plan_run(run, repository):
    """Return the head sha of a plan run this workflow may apply. Fixed errors only."""
    if not isinstance(run, dict):
        raise SystemExit("plan run payload is not an object")
    if run.get("path") != WORKFLOW_PATH:
        raise SystemExit("plan run is not .github/workflows/terraform.yml")
    if run.get("event") != "workflow_dispatch":
        raise SystemExit("plan run was not workflow_dispatch")
    if run.get("conclusion") != "success":
        raise SystemExit("plan run did not succeed")
    if run.get("head_branch") != "main":
        raise SystemExit("plan run is not on main")
    head_repo = (run.get("head_repository") or {}).get("full_name") or ""
    if head_repo != repository:
        raise SystemExit("plan run is not from this repository")
    sha = run.get("head_sha") or ""
    if not SHA_RE.fullmatch(sha):
        raise SystemExit("plan run head sha is not a commit")
    return sha


def _write_private(path, text):
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, text.encode("utf-8"))
    finally:
        os.close(fd)


def _fetch_secret(project, secret_id, token):
    url = (
        "https://secretmanager.googleapis.com/v1/projects/"
        f"{urllib.parse.quote(project, safe='')}/secrets/"
        f"{urllib.parse.quote(secret_id, safe='')}/versions/latest:access"
    )
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = json.load(resp)
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"secret manager read failed: HTTP {exc.code}") from None
    except urllib.error.URLError:
        raise SystemExit("secret manager read failed") from None
    raw = (body.get("payload") or {}).get("data")
    if not raw or not isinstance(raw, str):
        raise SystemExit("secret manager response had no payload")
    try:
        decoded = base64.b64decode(raw, validate=True)
        text = decoded.decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        raise SystemExit("secret payload is not utf-8") from None
    return strip_impersonation(text)


def _github_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT")
    if not path:
        print(f"{name}={value}")
        return
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(f"{name}={value}\n")


def cmd_gate():
    action, reason = plan_decision(
        os.environ.get("EVENT_NAME", ""),
        os.environ.get("REF", ""),
        os.environ.get("FORK", ""),
        os.environ.get("HEAD_REPO", ""),
        os.environ.get("REPOSITORY", ""),
        os.environ.get("PLAN_SA", ""),
        os.environ.get("WIF_PROVIDER", ""),
        os.environ.get("TFVARS_SECRET", ""),
        os.environ.get("BACKEND_SECRET", ""),
    )
    _github_output("credentialed", "true" if action == "run" else "false")
    _github_output("reason", reason)
    if action == "fail":
        print(f"::error::{reason}", file=sys.stderr)
        return 1
    return 0


def cmd_fetch(argv):
    import argparse

    parser = argparse.ArgumentParser(
        description="Fetch tfvars and backend into the workspace."
    )
    parser.add_argument("--service-account", required=True)
    parser.add_argument("--tfvars-secret", required=True)
    parser.add_argument("--backend-secret", required=True)
    parser.add_argument("--tfvars-out", required=True)
    parser.add_argument("--backend-out", required=True)
    args = parser.parse_args(argv)
    token = os.environ.get("TOKEN") or ""
    if not token:
        raise SystemExit("access token is missing")
    project = project_from_sa(args.service_account)
    tfvars = _fetch_secret(project, args.tfvars_secret, token)
    backend = _fetch_secret(project, args.backend_secret, token)
    if not has_assignment(tfvars) or not has_assignment(backend):
        raise SystemExit("tfvars or backend secret is empty")
    _write_private(args.tfvars_out, tfvars if tfvars.endswith("\n") else tfvars + "\n")
    _write_private(
        args.backend_out, backend if backend.endswith("\n") else backend + "\n"
    )
    return 0


def cmd_accept(argv):
    if len(argv) != 1:
        raise SystemExit("usage: accept-plan-run RUN.json")
    repository = os.environ.get("REPOSITORY") or ""
    if not repository:
        raise SystemExit("REPOSITORY is required")
    try:
        run = json.loads(Path(argv[0]).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise SystemExit("could not read the workflow run payload") from None
    print(accept_plan_run(run, repository))
    return 0


def main(argv):
    if not argv:
        raise SystemExit("usage: terraform_ci_prep.py gate|fetch|accept-plan-run")
    cmd, rest = argv[0], argv[1:]
    if cmd == "gate":
        return cmd_gate()
    if cmd == "fetch":
        return cmd_fetch(rest)
    if cmd == "accept-plan-run":
        return cmd_accept(rest)
    raise SystemExit("unknown command")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
