#!/usr/bin/env python3
"""Hub Admin Assistant Kit CLI (`axle-kit`, PRD hub-admin-assistant-kit 7.6, 9.11, 12.1-12.2).

Subcommands:
  doctor              Verify rendered file digests, signed library manifest, zero local routine
                      schedules/logic (A22), clean runtime env (A15/A19), and ruleset evidence.
  run --attended      Run a signed local library action strictly under the interactive operator
                      user, writing a 0600 local receipt that reconciles when the hub is up.
  reconcile-receipts  Reconcile offline local receipts from ~/.axle-kit/receipts/ back to the hub.
  operator-tick       Run under the operator user to claim and execute `operator-local` routine
                      rows only (e.g. weekly memory upload), with zero local schedule.
"""

from __future__ import annotations

import argparse
import datetime as dt
import getpass
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import http_safe as _http_safe  # noqa: E402

FORBIDDEN_RUNTIME_ENV_VARS = (
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "HUB_TOKEN",
    "AZURE_CLIENT_SECRET",
    "ARM_CLIENT_SECRET",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUDSDK_AUTH_ACCESS_TOKEN",
    "KUBECONFIG",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
)

LOCAL_ROUTINE_PATTERNS = (
    re.compile(r"<key>\s*StartCalendarInterval\s*</key>", re.IGNORECASE),
    re.compile(r"^\s*OnCalendar\s*=", re.IGNORECASE | re.MULTILINE),
    re.compile(r"\baxle\.routine\.v1\b"),
    re.compile(r"^\s*crontab\b", re.IGNORECASE | re.MULTILINE),
)

SAFE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
SAFE_PARAM_KEY_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_-]{0,40}$")


class AxleKitError(Exception):
    """Fail-closed operational or policy error raised by axle-kit."""


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.UTC).isoformat().replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return f"sha256:{h.hexdigest()}"


def _resolve_within(base_dir: Path, rel_path: str) -> Path:
    if not rel_path or rel_path.startswith("/") or ".." in Path(rel_path).parts:
        raise AxleKitError(f"path escapes base directory: {rel_path!r}")
    base = base_dir.resolve()
    target = (base / rel_path).resolve()
    try:
        target.relative_to(base)
    except ValueError as exc:
        raise AxleKitError(f"path escapes base directory: {rel_path!r}") from exc
    return target


def _load_manifest(manifest_path: Path) -> dict[str, str]:
    if not manifest_path.is_file():
        raise AxleKitError(f"signed library manifest not found: {manifest_path}")
    data = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = data.get("files") if isinstance(data, dict) else None
    if not isinstance(files, dict) or not files:
        raise AxleKitError("signed library manifest has no files map")
    return {str(k): str(v) for k, v in files.items()}


def _verify_library_file(
    library_dir: Path, manifest: dict[str, str], rel_path: str
) -> tuple[Path, str]:
    expected = manifest.get(rel_path)
    if not expected:
        raise AxleKitError(f"file is not listed in signed library manifest: {rel_path}")
    target = _resolve_within(library_dir, rel_path)
    if not target.is_file():
        raise AxleKitError(f"library file missing: {rel_path}")
    actual = sha256_file(target)
    if actual != expected:
        raise AxleKitError(
            f"library digest mismatch for {rel_path}: expected {expected}, got {actual}"
        )
    return target, actual


def _assert_operator_role(role: str, operator_user: str) -> None:
    if role != "operator":
        raise AxleKitError(f"refused: requires operator role (got {role!r})")
    if not operator_user or operator_user.startswith("_axle-"):
        raise AxleKitError(
            f"refused: runtime user {operator_user!r} cannot run operator actions"
        )


def _validate_params(schema: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(params, dict):
        raise AxleKitError("params must be a JSON object")
    allowed = schema if isinstance(schema, dict) else {}
    unknown = [k for k in params if k not in allowed]
    if unknown:
        raise AxleKitError(f"unexpected action param(s): {', '.join(sorted(unknown))}")
    validated: dict[str, Any] = {}
    for key, spec in allowed.items():
        if not SAFE_PARAM_KEY_RE.match(key):
            raise AxleKitError(f"invalid param schema key: {key!r}")
        required = bool(spec.get("required")) if isinstance(spec, dict) else False
        if key not in params or params[key] is None or params[key] == "":
            if required:
                raise AxleKitError(f"missing required param: {key}")
            continue
        val = params[key]
        expected_type = (
            spec.get("type", "string") if isinstance(spec, dict) else "string"
        )
        if expected_type == "string" and not isinstance(val, str):
            raise AxleKitError(f"param {key} must be a string")
        if expected_type == "integer" and (
            isinstance(val, bool) or not isinstance(val, int)
        ):
            raise AxleKitError(f"param {key} must be an integer")
        if expected_type == "boolean" and not isinstance(val, bool):
            raise AxleKitError(f"param {key} must be a boolean")
        validated[key] = val
    return validated


def run_doctor(
    *,
    role: str = "runtime",
    rendered_dir: Path | None = None,
    digests_path: Path | None = None,
    library_dir: Path | None = None,
    manifest_path: Path | None = None,
    ruleset_path: Path | None = None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run AX10 doctor checks (PRD 12.1, A15, A19, A22)."""
    checks: list[dict[str, Any]] = []
    cur_env = dict(os.environ if env is None else env)

    # 1. Runtime environment isolation check (A15, A19)
    if role == "runtime":
        leaked = sorted(k for k in FORBIDDEN_RUNTIME_ENV_VARS if cur_env.get(k))
        checks.append(
            {
                "name": "runtime_env_clean",
                "ok": len(leaked) == 0,
                "detail": "clean"
                if not leaked
                else f"forbidden env vars present: {', '.join(leaked)}",
            }
        )
    else:
        checks.append(
            {
                "name": "operator_role",
                "ok": role == "operator",
                "detail": f"role={role}",
            }
        )

    # 2. Rendered file expected SHA-256 digests
    if rendered_dir is not None and digests_path is not None:
        if not digests_path.is_file():
            checks.append(
                {
                    "name": "rendered_digests",
                    "ok": False,
                    "detail": f"missing {digests_path}",
                }
            )
        else:
            try:
                expected_map = json.loads(digests_path.read_text(encoding="utf-8"))
                if not isinstance(expected_map, dict):
                    raise ValueError("digests file must be a JSON object")
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                checks.append(
                    {
                        "name": "rendered_digests",
                        "ok": False,
                        "detail": f"invalid digests file: {exc}",
                    }
                )
            else:
                mismatches: list[str] = []
                for rel, expected_sha in expected_map.items():
                    try:
                        fp = _resolve_within(rendered_dir, str(rel))
                        if not fp.is_file():
                            mismatches.append(f"{rel}:missing")
                        elif sha256_file(fp) != str(expected_sha):
                            mismatches.append(f"{rel}:mismatch")
                    except AxleKitError as exc:
                        mismatches.append(f"{rel}:{exc}")
                checks.append(
                    {
                        "name": "rendered_digests",
                        "ok": len(mismatches) == 0,
                        "detail": (
                            f"{len(expected_map)} file(s) verified"
                            if not mismatches
                            else f"digest failures: {', '.join(mismatches)}"
                        ),
                    }
                )

    # 3. Zero local routine schedules or routine logic in rendered directory (A22)
    if rendered_dir is not None and rendered_dir.is_dir():
        offenders: list[str] = []
        for fp in sorted(rendered_dir.rglob("*")):
            if not fp.is_file():
                continue
            try:
                text = fp.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            if any(pat.search(text) for pat in LOCAL_ROUTINE_PATTERNS):
                offenders.append(str(fp.relative_to(rendered_dir)))
        checks.append(
            {
                "name": "no_local_routine_logic",
                "ok": len(offenders) == 0,
                "detail": (
                    "no local schedules or routine definitions found"
                    if not offenders
                    else f"local routine/schedule markers found in: {', '.join(offenders)}"
                ),
            }
        )

    # 4. Signed library manifest integrity
    if library_dir is not None and manifest_path is not None:
        try:
            manifest = _load_manifest(manifest_path)
            for rel in manifest:
                _verify_library_file(library_dir, manifest, rel)
            checks.append(
                {
                    "name": "library_manifest",
                    "ok": True,
                    "detail": f"{len(manifest)} library file(s) verified",
                }
            )
        except (AxleKitError, OSError, json.JSONDecodeError) as exc:
            checks.append({"name": "library_manifest", "ok": False, "detail": str(exc)})

    # 5. Optional GitHub ruleset evidence verification (PRD 9.7, 12.1)
    if ruleset_path is not None:
        if not ruleset_path.is_file():
            checks.append(
                {
                    "name": "ruleset_evidence",
                    "ok": False,
                    "detail": f"missing {ruleset_path}",
                }
            )
        else:
            try:
                rs = json.loads(ruleset_path.read_text(encoding="utf-8"))
                if not isinstance(rs, dict):
                    raise ValueError("ruleset evidence must be a JSON object")
                rs_ok = (
                    bool(rs.get("protectedPathsCovered"))
                    and bool(rs.get("requireCodeOwnerReviews"))
                    and bool(rs.get("blockForcePush"))
                    and rs.get("allowBypass") is False
                )
                detail = (
                    "ruleset verified"
                    if rs_ok
                    else "ruleset evidence fails floor checks"
                )
            except (OSError, json.JSONDecodeError, ValueError) as exc:
                rs_ok = False
                detail = f"invalid ruleset evidence: {exc}"
            checks.append(
                {
                    "name": "ruleset_evidence",
                    "ok": rs_ok,
                    "detail": detail,
                }
            )

    return {"ok": all(c["ok"] for c in checks), "role": role, "checks": checks}


def _write_receipt_0600(receipts_dir: Path, receipt: dict[str, Any]) -> Path:
    receipt_id = str(receipt.get("receiptId") or "")
    if not SAFE_ID_RE.match(receipt_id):
        raise AxleKitError(f"invalid receiptId: {receipt_id!r}")
    receipts_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(receipts_dir, 0o700)
    path = _resolve_within(receipts_dir, f"{receipt_id}.json")
    tmp_path = _resolve_within(receipts_dir, f".{receipt_id}.tmp")
    payload = json.dumps(receipt, indent=2, sort_keys=True) + "\n"
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, payload.encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, path)
    os.chmod(path, 0o600)
    return path


def run_attended(
    *,
    action_id: str,
    params: dict[str, Any],
    library_dir: Path,
    manifest_path: Path,
    receipts_dir: Path,
    role: str = "operator",
    operator_user: str | None = None,
    plan_id: str | None = None,
    dry_run: bool = False,
    reconcile_fn: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Execute a signed local attended action under the operator user and write a 0600 receipt."""
    user = operator_user if operator_user is not None else getpass.getuser()
    _assert_operator_role(role, user)
    if not SAFE_ID_RE.match(action_id):
        raise AxleKitError(f"invalid action_id: {action_id!r}")

    manifest = _load_manifest(manifest_path)
    spec_rel = f"actions/{action_id}/action.json"
    spec_path, spec_sha = _verify_library_file(library_dir, manifest, spec_rel)
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    if spec.get("id") != action_id:
        raise AxleKitError(f"action spec id mismatch for {action_id}")
    script_rel = str(spec.get("script") or "").strip()
    script_path, script_sha = _verify_library_file(library_dir, manifest, script_rel)
    validated_params = _validate_params(spec.get("params") or {}, params)

    started_at = _utc_now_iso()
    if dry_run:
        exit_code = 0
        stdout_tail = ""
    else:
        run_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": os.environ.get("HOME", ""),
            "USER": user,
            "AXLE_ACTION_ID": action_id,
            "AXLE_PLAN_ID": str(plan_id or ""),
        }
        for k, v in validated_params.items():
            run_env[f"AXLE_PARAM_{k.upper().replace('-', '_')}"] = str(v)
        proc = subprocess.run(
            [str(script_path)],
            env=run_env,
            capture_output=True,
            text=True,
            check=False,
        )
        exit_code = proc.returncode
        stdout_tail = (proc.stdout or "")[-1000:]
    finished_at = _utc_now_iso()

    receipt_id = str(uuid.uuid4())
    envelope_sha = (
        "sha256:"
        + hashlib.sha256(
            json.dumps(
                {
                    "actionId": action_id,
                    "params": validated_params,
                    "scriptSha256": script_sha,
                },
                sort_keys=True,
            ).encode("utf-8")
        ).hexdigest()
    )
    receipt: dict[str, Any] = {
        "schema": "axle.attended.receipt.v1",
        "receiptId": receipt_id,
        "actionId": action_id,
        "planId": plan_id,
        "operatorUser": user,
        "specSha256": spec_sha,
        "scriptSha256": script_sha,
        "envelopeSha256": envelope_sha,
        "params": validated_params,
        "dryRun": dry_run,
        "exitCode": exit_code,
        "stdoutTail": stdout_tail,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "reconciled": False,
        "reconciledAt": None,
    }
    _write_receipt_0600(receipts_dir, receipt)

    if reconcile_fn is not None:
        try:
            reconcile_fn(receipt)
            receipt["reconciled"] = True
            receipt["reconciledAt"] = _utc_now_iso()
            _write_receipt_0600(receipts_dir, receipt)
        except Exception:
            # Hub-down recovery path (PRD 7.6): keep local receipt intact with reconciled=False.
            pass
    return receipt


def reconcile_receipts(
    *,
    receipts_dir: Path,
    reconcile_fn: Callable[[dict[str, Any]], Any],
) -> dict[str, int]:
    """Reconcile all pending local receipts in receipts_dir back to the hub."""
    reconciled = 0
    failed = 0
    skipped = 0
    if not receipts_dir.is_dir():
        return {"reconciled": 0, "failed": 0, "skipped": 0}
    for fp in sorted(receipts_dir.glob("*.json")):
        rec = json.loads(fp.read_text(encoding="utf-8"))
        if rec.get("reconciled") is True:
            skipped += 1
            continue
        try:
            reconcile_fn(rec)
            rec["reconciled"] = True
            rec["reconciledAt"] = _utc_now_iso()
            _write_receipt_0600(receipts_dir, rec)
            reconciled += 1
        except Exception:
            failed += 1
    return {"reconciled": reconciled, "failed": failed, "skipped": skipped}


def run_operator_tick(
    *,
    role: str = "operator",
    operator_user: str | None = None,
    library_dir: Path,
    manifest_path: Path,
    fetch_rows_fn: Callable[[], list[dict[str, Any]]],
    ack_fn: Callable[[str, str], Any],
) -> dict[str, list[str]]:
    """Claim and run only `operator-local` routine rows under the operator user (PRD 9.11)."""
    user = operator_user if operator_user is not None else getpass.getuser()
    _assert_operator_role(role, user)
    manifest = _load_manifest(manifest_path)

    processed: list[str] = []
    skipped: list[str] = []
    failed: list[str] = []

    for row in fetch_rows_fn() or []:
        row_id = str(row.get("id") or row.get("postId") or "")
        caps = row.get("caps") if isinstance(row.get("caps"), dict) else {}
        if row.get("kind") != "routine" or caps.get("execution") != "operator-local":
            if row_id:
                skipped.append(row_id)
            continue
        script_rel = str(caps.get("script") or "").strip()
        try:
            script_path, _ = _verify_library_file(library_dir, manifest, script_rel)
            ack_fn(row_id, "ack")
            proc = subprocess.run(
                [str(script_path)], capture_output=True, text=True, check=False
            )
            if proc.returncode == 0:
                ack_fn(row_id, "handled")
                processed.append(row_id)
            else:
                failed.append(row_id)
        except Exception:
            failed.append(row_id)
    return {"processed": processed, "skipped": skipped, "failed": failed}


def _validate_hub_url(hub_url: str) -> str:
    parsed = urllib.parse.urlparse(hub_url.strip())
    if parsed.scheme == "https" and parsed.netloc:
        return hub_url.strip().rstrip("/")
    if parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "localhost", "::1"}:
        return hub_url.strip().rstrip("/")
    raise AxleKitError(
        f"refused hub URL {hub_url!r}: must be https:// (or loopback http://)"
    )


def _http_reconcile(hub_url: str, token: str) -> Callable[[dict[str, Any]], None]:
    endpoint = _validate_hub_url(hub_url) + "/api/hub/plans/reconcile-receipt"

    def _send(receipt: dict[str, Any]) -> None:
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(receipt).encode("utf-8"),
            method="POST",
            headers={
                "content-type": "application/json",
                "authorization": f"Bearer {token}",
            },
        )
        with _http_safe.build_opener().open(req, timeout=10) as resp:
            _http_safe.read_capped(resp)
            if resp.status < 200 or resp.status >= 300:
                raise RuntimeError(f"hub reconcile returned HTTP {resp.status}")

    return _send


def _http_queue_client(
    hub_url: str, token: str
) -> tuple[Callable[[], list[dict[str, Any]]], Callable[[str, str], None]]:
    base = _validate_hub_url(hub_url)
    headers = {"authorization": f"Bearer {token}", "content-type": "application/json"}

    def _fetch() -> list[dict[str, Any]]:
        req = urllib.request.Request(
            f"{base}/api/hub/assistant-queue?status=pending",
            method="GET",
            headers=headers,
        )
        with _http_safe.build_opener().open(req, timeout=10) as resp:
            data = json.loads(_http_safe.read_capped(resp).decode("utf-8"))
            rows = data.get("rows") if isinstance(data, dict) else data
            return rows if isinstance(rows, list) else []

    def _ack(row_id: str, action: str) -> None:
        if not SAFE_ID_RE.match(row_id):
            raise AxleKitError(f"invalid queue row id: {row_id!r}")
        req = urllib.request.Request(
            f"{base}/api/hub/assistant-queue/{row_id}/{action}",
            data=b"{}",
            method="POST",
            headers=headers,
        )
        with _http_safe.build_opener().open(req, timeout=10) as resp:
            _http_safe.read_capped(resp)
            if resp.status < 200 or resp.status >= 300:
                raise RuntimeError(f"queue {action} returned HTTP {resp.status}")

    return _fetch, _ack


HARNESS_INSTALL_DEFAULTS: dict[str, dict[str, Any]] = {
    "claude-code": {
        "harness": [
            "claude",
            "-p",
            "--append-system-prompt-file",
            "prompt.md",
        ],
        "budgetFlag": "--max-budget-usd",
        "turnsFlag": None,
        "allowedToolsFlag": "--allowedTools",
    },
    "codex": {
        "harness": ["codex", "exec"],
        "budgetFlag": None,
        "turnsFlag": "--max-turns",
        "allowedToolsFlag": None,
    },
    "cursor": {
        "harness": ["cursor-agent", "-p"],
        "budgetFlag": None,
        "turnsFlag": "--max-turns",
        "allowedToolsFlag": None,
    },
}


def run_install(
    *,
    slug: str,
    hub_mcp_url: str,
    harness: str = "claude-code",
    out_dir: Path,
    token_command: list[str] | None = None,
    poller_script: str = "/opt/axle-kit/current/axle_assistant.py",
) -> dict[str, Any]:
    """Render clean runtime-user LaunchDaemon, poller config, and SHA-256 digests (PRD 9.11, 12.1, A22)."""
    clean_slug = slug.strip().lower()
    if not re.match(r"^[a-z0-9][a-z0-9-]{0,31}$", clean_slug):
        raise AxleKitError(f"invalid deployment slug: {slug!r}")
    if harness not in HARNESS_INSTALL_DEFAULTS:
        raise AxleKitError(
            f"unsupported harness {harness!r}; choose from {', '.join(sorted(HARNESS_INSTALL_DEFAULTS))}"
        )
    mcp_base = _validate_hub_url(hub_mcp_url)
    runtime_user = f"_axle-{clean_slug}"
    out_dir.mkdir(parents=True, exist_ok=True)

    spec = HARNESS_INSTALL_DEFAULTS[harness]
    config_obj = {
        "mcpBase": mcp_base,
        "responder": f"{harness}-{clean_slug}",
        "tokenCommand": token_command
        or ["/opt/axle-kit/current/print-token.sh", clean_slug],
        "harness": list(spec["harness"]),
        "budgetFlag": spec["budgetFlag"],
        "turnsFlag": spec["turnsFlag"],
        "allowedToolsFlag": spec["allowedToolsFlag"],
        "restrictedSession": "required",
        "cleanEnv": True,
        "planFinished": True,
    }
    config_path = out_dir / "config.json"
    config_path.write_text(
        json.dumps(config_obj, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )

    label = f"com.brightwire.axle-assistant.{clean_slug}"
    plist_name = f"{label}.plist"
    plist_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
        '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
        '<plist version="1.0">\n'
        "<dict>\n"
        f"  <key>Label</key><string>{label}</string>\n"
        f"  <key>UserName</key><string>{runtime_user}</string>\n"
        "  <key>ProgramArguments</key>\n"
        "  <array>\n"
        "    <string>/usr/bin/env</string>\n"
        "    <string>python3</string>\n"
        f"    <string>{poller_script}</string>\n"
        "    <string>--config</string>\n"
        f"    <string>{config_path}</string>\n"
        "  </array>\n"
        "  <key>RunAtLoad</key><true/>\n"
        "  <key>KeepAlive</key><true/>\n"
        "</dict>\n"
        "</plist>\n"
    )
    plist_path = out_dir / plist_name
    plist_path.write_text(plist_xml, encoding="utf-8")

    digests = {
        "config.json": sha256_file(config_path),
        plist_name: sha256_file(plist_path),
    }
    digests_path = out_dir / "digests.json"
    digests_path.write_text(
        json.dumps(digests, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return {
        "slug": clean_slug,
        "runtimeUser": runtime_user,
        "harness": harness,
        "files": sorted(digests.keys()),
        "digestsPath": str(digests_path),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="axle-kit", description="Hub Admin Assistant Kit CLI"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_inst = sub.add_parser(
        "install",
        help="Render clean runtime-user LaunchDaemon, poller config, and SHA-256 digests",
    )
    p_inst.add_argument("--slug", required=True, help="Deployment slug")
    p_inst.add_argument("--hub-mcp-url", required=True, help="Hub MCP base URL")
    p_inst.add_argument(
        "--harness",
        choices=tuple(sorted(HARNESS_INSTALL_DEFAULTS)),
        default="claude-code",
    )
    p_inst.add_argument("--out-dir", type=Path, required=True)

    p_doc = sub.add_parser(
        "doctor", help="Verify kit digests, env isolation, and rulesets"
    )
    p_doc.add_argument("--role", choices=("runtime", "operator"), default="runtime")
    p_doc.add_argument("--rendered-dir", type=Path)
    p_doc.add_argument("--digests", type=Path)
    p_doc.add_argument("--library-dir", type=Path)
    p_doc.add_argument("--manifest", type=Path)
    p_doc.add_argument("--ruleset-evidence", type=Path)

    p_run = sub.add_parser("run", help="Run a signed local library action (--attended)")
    p_run.add_argument(
        "--attended", required=True, help="Action id in signed local library"
    )
    p_run.add_argument(
        "--params", default="{}", help="JSON object of action parameters"
    )
    p_run.add_argument("--plan-id", default=None)
    p_run.add_argument("--role", choices=("runtime", "operator"), default="operator")
    p_run.add_argument("--library-dir", type=Path, required=True)
    p_run.add_argument("--manifest", type=Path, required=True)
    p_run.add_argument(
        "--receipts-dir", type=Path, default=Path.home() / ".axle-kit" / "receipts"
    )
    p_run.add_argument("--dry-run", action="store_true")
    p_run.add_argument("--hub-url", default="")

    p_rec = sub.add_parser(
        "reconcile-receipts", help="Reconcile pending local receipts to hub"
    )
    p_rec.add_argument(
        "--receipts-dir", type=Path, default=Path.home() / ".axle-kit" / "receipts"
    )
    p_rec.add_argument("--hub-url", required=True)

    p_tick = sub.add_parser(
        "operator-tick",
        help="Claim and run operator-local routine rows under the operator user",
    )
    p_tick.add_argument("--role", choices=("runtime", "operator"), default="operator")
    p_tick.add_argument("--library-dir", type=Path, required=True)
    p_tick.add_argument("--manifest", type=Path, required=True)
    p_tick.add_argument("--hub-url", required=True)

    args = parser.parse_args(argv)
    try:
        if args.cmd == "install":
            out = run_install(
                slug=args.slug,
                hub_mcp_url=args.hub_mcp_url,
                harness=args.harness,
                out_dir=args.out_dir,
            )
            print(json.dumps(out, indent=2))
            return 0
        if args.cmd == "doctor":
            report = run_doctor(
                role=args.role,
                rendered_dir=args.rendered_dir,
                digests_path=args.digests,
                library_dir=args.library_dir,
                manifest_path=args.manifest,
                ruleset_path=args.ruleset_evidence,
            )
            print(json.dumps(report, indent=2))
            return 0 if report["ok"] else 1
        if args.cmd == "run":
            reconcile = None
            if args.hub_url and os.environ.get("AXLE_OPERATOR_TOKEN"):
                reconcile = _http_reconcile(
                    args.hub_url, os.environ["AXLE_OPERATOR_TOKEN"]
                )
            receipt = run_attended(
                action_id=args.attended,
                params=json.loads(args.params),
                library_dir=args.library_dir,
                manifest_path=args.manifest,
                receipts_dir=args.receipts_dir,
                role=args.role,
                plan_id=args.plan_id,
                dry_run=args.dry_run,
                reconcile_fn=reconcile,
            )
            print(json.dumps(receipt, indent=2))
            return 0 if receipt["exitCode"] == 0 else 1
        if args.cmd == "reconcile-receipts":
            token = os.environ.get("AXLE_OPERATOR_TOKEN", "")
            if not token:
                raise AxleKitError(
                    "AXLE_OPERATOR_TOKEN is required to reconcile receipts"
                )
            out = reconcile_receipts(
                receipts_dir=args.receipts_dir,
                reconcile_fn=_http_reconcile(args.hub_url, token),
            )
            print(json.dumps(out, indent=2))
            return 0 if out["failed"] == 0 else 1
        if args.cmd == "operator-tick":
            token = os.environ.get("AXLE_OPERATOR_TOKEN", "")
            if not token:
                raise AxleKitError(
                    "AXLE_OPERATOR_TOKEN is required to run operator-tick"
                )
            fetch_fn, ack_fn = _http_queue_client(args.hub_url, token)
            out = run_operator_tick(
                role=args.role,
                library_dir=args.library_dir,
                manifest_path=args.manifest,
                fetch_rows_fn=fetch_fn,
                ack_fn=ack_fn,
            )
            print(json.dumps(out, indent=2))
            return 0 if not out["failed"] else 1
    except AxleKitError as exc:
        print(f"axle-kit error: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
