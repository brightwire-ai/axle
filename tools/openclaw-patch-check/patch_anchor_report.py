#!/usr/bin/env python3
"""Repeat the gateway-image patch anchor check for one OpenClaw build.

The gateway image applies build-time patch scripts to the pinned OpenClaw
package (services/gateway-image/patches). This tool answers "do the patch
anchors still match build <version>?" without building an image and without
changing the pin, the patch scripts, or the image build.

  fetch   npm pack openclaw, @openclaw/mattermost and @openclaw/msteams at one
          version, verify each tarball against the registry's dist.integrity
          and dist.shasum, and lay the files out the way the check-patches step
          of services/gateway-image/cloudbuild.yaml does.
  report  run every patch script in check mode against that layout and print
          one Markdown table: pass, or the first missing anchor. With --census
          each script is run again with a recording copy of the _lib helpers
          that does not stop at the first miss, so the table also says how
          many anchors each script has and how many still match.

Standard library only. The report does not trust check mode to be read-only.
Every script, the census driver and apply.sh --check run on a temporary copy of
the package, never on the package itself. After each run the copy's content
manifest (tree_manifest.py: path, type, mode, size, sha256, symlink target) is
compared with the manifest taken before it, so a write is found whatever the
file's timestamps say. A write is reported as UNEXPECTED in the table and on
stdout, the changed paths go to stderr, the copy is replaced, and the report
exits 3 (also with --no-fail). The package itself is compared the same way,
before the first run and after the last.

  python3 tools/openclaw-patch-check/patch_anchor_report.py fetch --version 2026.10.35 --workdir <dir>
  python3 tools/openclaw-patch-check/patch_anchor_report.py report --package <dir>/package --census
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from tree_manifest import manifest_changes, tree_manifest  # noqa: E402

REPO = os.path.dirname(os.path.dirname(HERE))
DEFAULT_PATCHES = os.path.join(REPO, "services", "gateway-image", "patches")
# The four scripts the Dockerfile applies after the channel-plugin copy, in the
# order the check-patches step of cloudbuild.yaml checks them. They are not in
# enabled.txt because apply.sh runs before the plugin trees exist.
PLUGIN_ONLY = (
    "msteams-private-channel",
    "mattermost-team-channels",
    "msteams-channel-reference",
    "msteams-line-breaks",
)
CHANNEL_PLUGINS = ("mattermost", "msteams")
CENSUS_DRIVER = os.path.join(HERE, "census_driver.py")
# Exit code of report when a check wrote to the package copy or to the package.
EXIT_WROTE = 3


def enabled_names(patches_dir: str) -> list[str]:
    """Names apply.sh would run: non-comment lines, whitespace stripped, sorted, unique."""
    names = set()
    with open(os.path.join(patches_dir, "enabled.txt"), encoding="utf-8") as fh:
        for line in fh:
            if re.match(r"^\s*(#|$)", line):
                continue
            names.add(re.sub(r"[ \t\r\n]", "", line))
    return sorted(names)


def _tarball_name(pkg: str, version: str) -> str:
    return pkg.lstrip("@").replace("/", "-") + f"-{version}.tgz"


def _digests(path: str) -> dict[str, str]:
    sha1, sha256, sha512 = hashlib.sha1(), hashlib.sha256(), hashlib.sha512()  # noqa: S324 (registry shasum is sha1)
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            sha1.update(chunk)
            sha256.update(chunk)
            sha512.update(chunk)
    return {
        "shasum": sha1.hexdigest(),
        "sha256": sha256.hexdigest(),
        "integrity": "sha512-" + base64.b64encode(sha512.digest()).decode(),
    }


def _extract(tgz: str, dest: str) -> None:
    """Extract an npm tarball, dropping its leading path component (package/)."""
    os.makedirs(dest, exist_ok=True)
    with tarfile.open(tgz, "r:gz") as tar:
        members = []
        for m in tar.getmembers():
            parts = m.name.split("/", 1)
            if len(parts) < 2 or not parts[1]:
                continue
            m.name = parts[1]
            members.append(m)
        tar.extractall(dest, members=members, filter="data")


def cmd_fetch(args: argparse.Namespace) -> int:
    work = os.path.abspath(args.workdir)
    tgz_dir = os.path.join(work, "tgz")
    pkg_root = os.path.join(work, "package")
    if os.path.exists(pkg_root):
        print(
            f"refusing to reuse {pkg_root}: remove it or pick an empty --workdir",
            file=sys.stderr,
        )
        return 2
    os.makedirs(tgz_dir, exist_ok=True)
    rows = []
    for pkg in ("openclaw",) + tuple(f"@openclaw/{p}" for p in CHANNEL_PLUGINS):
        spec = f"{pkg}@{args.version}"
        subprocess.run(
            ["npm", "pack", "--ignore-scripts", "--pack-destination", tgz_dir, spec],
            check=True,
            stdout=subprocess.DEVNULL,
            cwd=tgz_dir,
        )
        view = subprocess.run(
            ["npm", "view", spec, "dist", "--json"],
            check=True,
            capture_output=True,
            text=True,
            cwd=tgz_dir,
        )
        dist = json.loads(view.stdout)
        tgz = os.path.join(tgz_dir, _tarball_name(pkg, args.version))
        got = _digests(tgz)
        ok = got["integrity"] == dist.get("integrity") and got["shasum"] == dist.get(
            "shasum"
        )
        rows.append((spec, got, ok))
        if not ok:
            print(
                f"CHECKSUM MISMATCH for {spec}: local {got} registry {dist}",
                file=sys.stderr,
            )
            return 1
    _extract(os.path.join(tgz_dir, _tarball_name("openclaw", args.version)), pkg_root)
    for p in CHANNEL_PLUGINS:
        _extract(
            os.path.join(tgz_dir, _tarball_name(f"@openclaw/{p}", args.version)),
            os.path.join(pkg_root, "dist", "extensions", p),
        )
    print(
        "| Package | sha256 | sha512 (`dist.integrity`) | sha1 (`dist.shasum`) | Registry match |"
    )
    print("|---|---|---|---|---|")
    for spec, got, ok in rows:
        print(
            f"| `{spec}` | `{got['sha256']}` | `{got['integrity']}` | `{got['shasum']}` | {'yes' if ok else 'NO'} |"
        )
    print(f"\npackage laid out at {pkg_root}")
    return 0


def _first_error(output: str) -> str:
    for line in output.splitlines():
        if line.startswith("ERROR:"):
            return line[len("ERROR:") :].strip()
    lines = [ln for ln in output.splitlines() if ln.strip()]
    return lines[-1].strip() if lines else "non-zero exit with no message"


def _md(text: str, limit: int = 220) -> str:
    text = text.replace("|", "\\|").replace("`", "'")
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _scrub_paths(
    text: str, dist: str, root: str, patches_dir: str | None = None
) -> str:
    text = (
        text.replace(f" under {dist}", "")
        .replace(dist + os.sep, "")
        .replace(dist, "dist")
        .replace(root + os.sep, "")
        .replace(root, "package")
    )
    if patches_dir:
        for p in dict.fromkeys((patches_dir, os.path.realpath(patches_dir))):
            text = text.replace(p + os.sep, "").replace(p, "patches")
    return text


def run_check(patches_dir: str, name: str, dist: str, root: str) -> tuple[bool, str]:
    script = os.path.join(patches_dir, name, "patch.py")
    if not os.path.isfile(script):
        return False, f"{name}/patch.py does not exist"
    proc = subprocess.run(
        [sys.executable, script, "--dist", dist, "--root", root, "--mode", "check"],
        capture_output=True,
        text=True,
    )
    if proc.returncode == 0:
        return True, "pass"
    # Keep the table free of the local path the package was extracted to.
    detail = _scrub_paths(_first_error(proc.stderr), dist, root, patches_dir)
    return False, detail


def run_census(patches_dir: str, name: str, dist: str, root: str) -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "census.json")
        proc = subprocess.run(
            [sys.executable, CENSUS_DRIVER, patches_dir, name, dist, root, out],
            capture_output=True,
            text=True,
        )
        if not os.path.isfile(out):
            return {
                "error": f"census driver failed: {(proc.stderr or '').strip()[-200:]}"
            }
        with open(out, encoding="utf-8") as fh:
            return json.load(fh)


def census_cells(c: dict) -> tuple[str, str, str]:
    """(file anchors located/total, text anchors matched/total, note)."""
    if "error" in c:
        return "n/a", "n/a", c["error"]
    files = [e for e in c["events"] if e["kind"] == "file"]
    texts = [e for e in c["events"] if e["kind"] == "text"]
    other = [e for e in c["events"] if e["kind"] == "die"]
    notes = []
    if other:
        notes.append(f"{len(other)} other failed check(s)")
    if c.get("aborted"):
        notes.append("run ended early: " + c["aborted"])
    scans = [e for e in c["events"] if e["kind"] == "scan"]
    if scans:
        notes.append(f"{len(scans)} path(s) could not be read for the write check")
    if c.get("modified"):
        notes.append(f"UNEXPECTED: {c['modified']} path(s) changed in check mode")
    return (
        f"{sum(e['ok'] for e in files)}/{len(files)}",
        f"{sum(e['ok'] for e in texts)}/{len(texts)}",
        "; ".join(notes),
    )


class PackageCopy:
    """A temporary copy of the package for the checks to run on.

    changes() lists what the last run added, removed or changed in the copy, by
    content manifest, and replaces a changed copy with a fresh one so that a
    write by one script cannot alter the result of the next.
    """

    def __init__(self, original: str) -> None:
        self.original = original
        self._tmp = tempfile.TemporaryDirectory(prefix="axle-patch-check-")
        self.root = os.path.join(self._tmp.name, "package")
        self.dist = os.path.join(self.root, "dist")

    def __enter__(self) -> PackageCopy:
        try:
            self._copy()
        except BaseException:
            self._tmp.cleanup()
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        self._tmp.cleanup()

    def _copy(self) -> None:
        shutil.copytree(self.original, self.root, symlinks=True)
        self.baseline = tree_manifest(self.root)

    def changes(self) -> list[str]:
        found = manifest_changes(self.baseline, tree_manifest(self.root))
        if found:
            shutil.rmtree(self.root)
            self._copy()
        return found


def _report_writes(writes: list[tuple[str, list[str]]], limit: int = 20) -> None:
    """One UNEXPECTED line per offender on stdout; the changed paths on stderr."""
    print()
    for what, paths in writes:
        print(f"UNEXPECTED: {what} changed {len(paths)} path(s)")
        for path in paths[:limit]:
            print(f"  {what}: {path}", file=sys.stderr)
        if len(paths) > limit:
            print(f"  {what}: and {len(paths) - limit} more", file=sys.stderr)


def cmd_report(args: argparse.Namespace) -> int:
    original = os.path.abspath(args.package)
    if not os.path.isdir(os.path.join(original, "dist")):
        print(f"no dist under {original}", file=sys.stderr)
        return 2
    original_before = tree_manifest(original)
    with PackageCopy(original) as copy:
        rc, writes = _report(args, copy)
    changed = manifest_changes(original_before, tree_manifest(original))
    if changed:
        writes.append(("the package itself (not the copy)", changed))
    if writes:
        _report_writes(writes)
        return EXIT_WROTE
    return rc


def _report(
    args: argparse.Namespace, copy: PackageCopy
) -> tuple[int, list[tuple[str, list[str]]]]:
    root, dist = copy.root, copy.dist
    writes: list[tuple[str, list[str]]] = []
    patches_dir = os.path.abspath(args.patches_dir)
    listed = enabled_names(patches_dir)
    plugin_only = [n for n in args.plugin_only.split(",") if n]
    rows = [(n, "enabled.txt") for n in listed] + [
        (n, "plugin-only") for n in plugin_only
    ]
    header = "| # | Script | Set | Check mode |"
    rule = "|---|---|---|---|"
    if args.census:
        header += " File anchors located | Text anchors matched | Census note |"
        rule += "---|---|---|"
    print(header)
    print(rule)
    passed = {"enabled.txt": 0, "plugin-only": 0}
    for i, (name, group) in enumerate(rows, 1):
        ok, detail = run_check(patches_dir, name, dist, root)
        passed[group] += ok
        cell = "pass" if ok else "FAIL: " + _md(detail)
        wrote = copy.changes()
        if wrote:
            writes.append((f"`{name}` in check mode", wrote))
            cell += f"; UNEXPECTED: {len(wrote)} path(s) changed in check mode"
        line = f"| {i} | `{name}` | {group} | {cell} |"
        if args.census:
            census = run_census(patches_dir, name, dist, root)
            wrote = copy.changes()
            if wrote:
                writes.append((f"`{name}` in the census run", wrote))
                if "error" in census:
                    census["error"] += f"; UNEXPECTED: {len(wrote)} path(s) changed"
                else:
                    census["modified"] = max(census.get("modified") or 0, len(wrote))
            line += " {} | {} | {} |".format(*(_md(x) for x in census_cells(census)))
        print(line)
    print()
    print(f"enabled.txt scripts: {passed['enabled.txt']} of {len(listed)} pass")
    print(f"plugin-only scripts: {passed['plugin-only']} of {len(plugin_only)} pass")
    apply_sh_ok = True
    if args.apply_sh:
        proc = subprocess.run(
            ["bash", os.path.join(patches_dir, "apply.sh"), "--check"],
            capture_output=True,
            text=True,
            env={**os.environ, "OPENCLAW_DIST": dist, "OPENCLAW_ROOT": root},
        )
        apply_sh_ok = proc.returncode == 0
        combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
        failed = len(
            re.findall(
                r"^\[patches\] .*: (?:FAILED|enabled but .* does not exist)",
                combined,
                flags=re.M,
            )
        )
        summary = f"apply.sh --check: exit {proc.returncode}, {failed} of {len(listed)} FAILED"
        if proc.returncode != 0 and failed == 0:
            detail = _scrub_paths(_first_error(combined), dist, root, patches_dir)
            summary += f" ({_md(detail)})"
        print(summary)
        wrote = copy.changes()
        if wrote:
            writes.append(("apply.sh --check", wrote))
    all_ok = (
        passed["enabled.txt"] == len(listed)
        and passed["plugin-only"] == len(plugin_only)
        and apply_sh_ok
    )
    return (0 if all_ok or args.no_fail else 1), writes


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser(
        "fetch", help="npm pack one build, verify checksums, lay it out for the check"
    )
    f.add_argument("--version", required=True)
    f.add_argument(
        "--workdir",
        required=True,
        help="new or empty directory; gets tgz/ and package/",
    )
    f.set_defaults(func=cmd_fetch)
    r = sub.add_parser(
        "report", help="run every patch script in check mode and print a Markdown table"
    )
    r.add_argument(
        "--package",
        required=True,
        help="package root laid out by fetch (contains dist/)",
    )
    r.add_argument("--patches-dir", default=DEFAULT_PATCHES)
    r.add_argument(
        "--plugin-only",
        default=",".join(PLUGIN_ONLY),
        help="comma-separated scripts not in enabled.txt",
    )
    r.add_argument(
        "--census",
        action="store_true",
        help="also count anchors without stopping at the first miss",
    )
    r.add_argument(
        "--apply-sh",
        action="store_true",
        help="also run apply.sh --check, print its exit code, and fail when it exits non-zero",
    )
    r.add_argument(
        "--no-fail",
        action="store_true",
        help="exit 0 even when a script or apply.sh --check fails (a write still exits 3)",
    )
    r.set_defaults(func=cmd_report)
    args = ap.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
