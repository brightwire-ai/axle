#!/usr/bin/env python3
"""Report drift between an installed axle-assistant poller and a release copy.

The installed poller on a hub admin VM (`/opt/axle-assistant`) is put there by
the VM kit, not by release adoption, so it can stay on an old version while the
hub moves on. This checker compares an installed copy with the copy shipped in
the adopted release and prints one machine-readable line:

    POLLER_DRIFT={"status": "current" | "drift" | "not_installed" | "unknown", ...}

It must work against a poller too old to know about this check, so it lives
outside the installed tree's trust: the installed files are read as bytes and
text. Nothing from the installed tree is imported or executed.

Exit codes: 0 current, 1 drift or not installed, 2 could not check. A check that
could not run is never reported as current. That covers the running process too:
when `--service-active` is given and the files match, but it cannot be told
whether the service restarted since the install, the result is `unknown`.

    poller_drift.py [--release DIR] [--installed DIR]
    poller_drift.py --installed-manifest FILE [--installed-poller FILE]

`--release` defaults to the directory holding this script. The manifest form
takes `sha256sum` output collected elsewhere (host/check-poller.sh reads it
from the VM) plus the installed `axle_assistant.py` for the capability flags.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re

RESULT_PREFIX = "POLLER_DRIFT="
POLLER_FILE = "axle_assistant.py"
DEFAULT_INSTALLED = "/opt/axle-assistant"
EXIT_CURRENT, EXIT_DRIFT, EXIT_UNKNOWN = 0, 1, 2
_SHORT = 12
_MAX_NAMES = 20
_MANIFEST_LINE = re.compile(r"^([0-9a-f]{64})[ \t]+\*?(.+)$")

# Text markers for the turn-budget behaviour added with longer turns. They show
# that the code path exists in the file, not that it works: a poller lacking one
# ignores the row's turn budget or dies on a harness timeout.
CAPABILITIES = {
    "honours_max_turn_seconds": "maxTurnSeconds",
    "passes_max_turn_seconds_env": "AXLE_MAX_TURN_SECONDS",
    "passes_turn_deadline_env": "AXLE_TURN_DEADLINE_AT",
    "handles_subprocess_timeout": "subprocess_timeout",
}


class CannotCheck(Exception):
    """The comparison could not be made; carries a short reason code."""


def _skipped(rel: str) -> bool:
    """Files the kit never ships (host/update-vm.sh tar excludes) or the runtime creates."""
    parts = rel.split("/")
    return "tests" in parts[:1] or "__pycache__" in parts or rel.endswith(".pyc")


def _norm(rel: str) -> str:
    rel = rel.strip().replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    return rel


def tree_manifest(root: pathlib.Path) -> dict[str, str]:
    """Map relative path -> sha256 for every shipped file under root (bytes only)."""
    out: dict[str, str] = {}
    try:
        for path in sorted(root.rglob("*")):
            if not path.is_file():
                continue
            rel = _norm(path.relative_to(root).as_posix())
            if _skipped(rel):
                continue
            out[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError as err:
        raise CannotCheck("unreadable_tree") from err
    return out


def parse_manifest(text: str) -> dict[str, str]:
    """Parse `sha256sum` output. Any line that is not a digest line fails the check."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        match = _MANIFEST_LINE.match(line.strip())
        if not match:
            raise CannotCheck("malformed_manifest")
        rel = _norm(match.group(2))
        if not _skipped(rel):
            out[rel] = match.group(1)
    return out


def aggregate(manifest: dict[str, str]) -> str:
    joined = "".join(f"{sha}  {rel}\n" for rel, sha in sorted(manifest.items()))
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()[:_SHORT]


def capabilities(poller_text: str) -> dict[str, bool]:
    return {name: marker in poller_text for name, marker in CAPABILITIES.items()}


def _read_text(path: pathlib.Path, reason: str) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as err:
        raise CannotCheck(reason) from err


def compare(
    release: dict[str, str],
    release_poller: str,
    installed: dict[str, str],
    installed_poller: str | None,
    *,
    restart_pending: bool | None = None,
    restart_unknown: str | None = None,
) -> dict:
    """Pure comparison. `installed_poller` is None when its text was not supplied.

    `restart_unknown` is a reason code for a service whose restart state was
    asked for and could not be read. Drift that the files already prove is still
    reported; a result that would otherwise be `current` raises CannotCheck.
    """
    if POLLER_FILE not in release:
        raise CannotCheck("release_poller_missing")
    release_caps = capabilities(release_poller)
    if not all(release_caps.values()):
        # The release itself lacks a marker: this checker is out of date, so its
        # capability verdict would be meaningless.
        raise CannotCheck("release_lacks_capability_markers")

    out: dict = {
        "status": "current",
        "release_sha256": aggregate(release),
        "installed_sha256": None,
        "restart_pending": restart_pending,
    }
    if POLLER_FILE not in installed:
        out["status"] = "not_installed"
        return out

    changed = sorted(
        r for r in release if r in installed and installed[r] != release[r]
    )
    missing = sorted(r for r in release if r not in installed)
    extra = sorted(r for r in installed if r not in release)
    out["installed_sha256"] = aggregate(installed)
    for key, names in (("changed", changed), ("missing", missing), ("extra", extra)):
        out[key] = names[:_MAX_NAMES]
        out[f"{key}_count"] = len(names)

    if installed_poller is None:
        if installed[POLLER_FILE] != release[POLLER_FILE]:
            raise CannotCheck("installed_poller_text_missing")
        installed_poller = release_poller
    caps = capabilities(installed_poller)
    out["capabilities"] = caps
    out["missing_capabilities"] = sorted(n for n, ok in caps.items() if not ok)

    if changed or missing or extra or out["missing_capabilities"] or restart_pending:
        out["status"] = "drift"
    elif restart_unknown:
        raise CannotCheck(restart_unknown)
    return out


def _restart_state(args: argparse.Namespace) -> tuple[bool | None, str | None]:
    """(restart_pending, reason the restart state is unknown).

    Pending is True when the service started before the installed poller file was
    written. Without `--service-active` the caller compares files only and both
    are None. A service that is active, or whose state could not be read, with
    no usable timestamps is unknown: it may still run the previous code.
    """
    if args.service_active is None:
        return None, None
    if args.service_active == "no":
        return False, None
    if args.service_active == "unknown":
        return None, "service_state_unreadable"
    if args.running_since is None or args.installed_mtime is None:
        return None, "service_timestamp_unavailable"
    if args.installed_mtime == args.running_since:
        return None, "service_timestamp_same_second"
    return args.installed_mtime > args.running_since, None


def run(argv: list[str] | None = None) -> tuple[int, dict]:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--release", type=pathlib.Path, default=None)
    parser.add_argument("--installed", type=pathlib.Path, default=None)
    parser.add_argument("--installed-manifest", type=pathlib.Path, default=None)
    parser.add_argument("--installed-poller", type=pathlib.Path, default=None)
    parser.add_argument(
        "--service-active", choices=("yes", "no", "unknown"), default=None
    )
    parser.add_argument("--running-since", type=int, default=None)
    parser.add_argument("--installed-mtime", type=int, default=None)
    args = parser.parse_args(argv)

    try:
        release_dir = (args.release or pathlib.Path(__file__).parent).resolve()
        if not (release_dir / POLLER_FILE).is_file():
            raise CannotCheck("release_poller_missing")
        release = tree_manifest(release_dir)
        release_poller = _read_text(release_dir / POLLER_FILE, "release_unreadable")

        if args.installed_manifest is not None:
            if args.installed is not None:
                raise CannotCheck("installed_and_manifest_both_given")
            manifest_text = _read_text(args.installed_manifest, "manifest_unreadable")
            installed = parse_manifest(manifest_text)
            installed_poller = None
            if args.installed_poller is not None and POLLER_FILE in installed:
                try:
                    raw = args.installed_poller.read_bytes()
                    installed_poller = raw.decode("utf-8")
                except (OSError, UnicodeDecodeError) as err:
                    raise CannotCheck("installed_poller_unreadable") from err
                if hashlib.sha256(raw).hexdigest() != installed[POLLER_FILE]:
                    raise CannotCheck("installed_poller_does_not_match_manifest")
        else:
            installed_dir = (
                args.installed or pathlib.Path(DEFAULT_INSTALLED)
            ).resolve()
            if installed_dir == release_dir:
                raise CannotCheck("installed_is_the_release_copy")
            if installed_dir.exists() and not installed_dir.is_dir():
                raise CannotCheck("installed_not_a_directory")
            installed = tree_manifest(installed_dir) if installed_dir.is_dir() else {}
            installed_poller = None
            if POLLER_FILE in installed:
                installed_poller = _read_text(
                    installed_dir / POLLER_FILE, "installed_poller_unreadable"
                )

        restart_pending, restart_unknown = _restart_state(args)
        result = compare(
            release,
            release_poller,
            installed,
            installed_poller,
            restart_pending=restart_pending,
            restart_unknown=restart_unknown,
        )
    except CannotCheck as err:
        return EXIT_UNKNOWN, {"status": "unknown", "reason": str(err)}
    return (EXIT_CURRENT if result["status"] == "current" else EXIT_DRIFT), result


def main(argv: list[str] | None = None) -> int:
    code, result = run(argv)
    print(f"{RESULT_PREFIX}{json.dumps(result, sort_keys=True)}", flush=True)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
