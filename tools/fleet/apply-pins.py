#!/usr/bin/env python3
r"""apply-pins.py <fleet> --pins <file> --release <version>

Move a generated fleet to another release's pins without the Terraform outputs (plan unit A16; the adopt-release
workflow): every generated block that carries a pin is rewritten with the pins file tools/release/import-release.sh
wrote, and so is a bootstrap/*.yaml `sources` block the fleet pinned without registering it. A commented-out
sources block is left alone, and a file with no sources block is left alone. Nothing else changes.

  versions.yaml                         axle.registry, axle.charts, modules, images, packs, release (upstream kept)
  bootstrap/*.yaml `sources`            targetRevision of each axle chart (module-<name>: modules.<name>),
                                        including a sources block generated.blocks does not list
  bootstrap/values/axle-argocd-bootstrap.yaml
                                        charts.registry, charts.spoke/hub.version, moduleApplicationSet.versions
  spokes/*/values.yaml, hub/agents-values.yaml
                                        chartVersion, pack.version and pack.image of a pinned pack
  every generated block                 <registry>/axle/<path>@sha256:... references: the release's digest for <path>
  .axle-fleet.yaml                      generated.release and generated.inputs.pins

An image the fleet references that the new release no longer carries is an error (the pins PR would point at nothing
the registry verified). Adopted blocks (markers removed) are left alone and listed. python3 stdlib only.
"""

from __future__ import annotations

import argparse
import copy
import glob
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetlib import blocks, yamlio  # noqa: E402
from fleetlib.inputs import InputError, canonical_sha256, load_pins  # noqa: E402
from fleetlib.render import apply_mcp_reads, fill_hub_admin_policy  # noqa: E402
from fleetlib.safeio import PathError, write_text, write_text_nofollow  # noqa: E402

REF = re.compile(
    r"^(?P<repo>[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+)@(?P<digest>sha256:[0-9a-f]{64})$"
)
SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
REFERENCE_GLOBS = (
    "hub/*.yaml",
    "spokes/*/*.yaml",
    "bootstrap/values/*.yaml",
    "llm/*.yaml",
)


def split_yaml_comment(line: str) -> tuple[str, str]:
    """Split a YAML line into (code, trailing_comment) outside single/double quotes."""
    quote = None
    i = 0
    while i < len(line):
        ch = line[i]
        if quote:
            if ch == quote:
                if quote == "'" and i + 1 < len(line) and line[i + 1] == "'":
                    i += 2
                    continue
                quote = None
            elif ch == "\\" and quote == '"':
                i += 2
                continue
        elif ch in "'\"" and (i == 0 or line[i - 1] in " \t[{,:-"):
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1] in " \t"):
            return line[:i], line[i:]
        i += 1
    return line, ""


def has_comments(text: str) -> bool:
    return any(split_yaml_comment(ln)[1] for ln in text.splitlines())


def retarget_text(
    text: str,
    pins: Pins,
    where: str,
    errors: list,
    skip_repos: set[str] | None = None,
    swaps: list | None = None,
    rel: str = "",
) -> str:
    """Replace <pins.base>/<path>@sha256:... digest references outside YAML comments."""
    pattern = re.compile(
        r"(?P<repo>"
        + re.escape(pins.base)
        + r"/[a-z0-9._/-]+)@(?P<digest>sha256:[0-9a-f]{64})"
    )
    skip = skip_repos or set()

    def sub_line(line: str) -> str:
        code, comment = split_yaml_comment(line)

        def repl(m: re.Match[str]) -> str:
            repo, old_digest = m["repo"], m["digest"]
            if repo in skip:
                return m.group(0)
            new_digest = pins.digests.get(repo)
            if new_digest is None:
                errors.append(f"{where}: {repo} is not in the new release")
                return m.group(0)
            if new_digest != old_digest and swaps is not None:
                swaps.append(
                    {"file": rel, "repo": repo, "old": old_digest, "new": new_digest}
                )
            return f"{repo}@{new_digest}"

        return pattern.sub(repl, code) + comment

    lines = text.split("\n")
    return "\n".join(sub_line(ln) for ln in lines)


def _update_spoke_or_agent_text(
    body: str,
    pins: Pins,
    where: str,
    errors: list,
    new_chart_ver: str,
    new_pack_ver: str | None,
    skip_repos: set[str],
    new_release: str | None = None,
) -> str:
    updated = retarget_text(body, pins, where, errors, skip_repos=skip_repos)
    out_lines = []
    in_pack = False
    pack_indent = -1
    for ln in updated.split("\n"):
        code, comment = split_yaml_comment(ln)
        stripped = code.lstrip()
        indent = len(code) - len(stripped)
        if stripped and indent <= pack_indent:
            in_pack = False
        m_cv = re.match(r"^(\s*chartVersion:\s*)\S+(.*)$", code)
        if m_cv:
            out_lines.append(
                f"{m_cv.group(1)}{yamlio.quote(str(new_chart_ver))}{m_cv.group(2)}{comment}"
            )
            continue
        if new_release is not None:
            m_sar = re.match(r"^(\s*signedAdoptionRelease:\s*)\S+(.*)$", code)
            if m_sar:
                out_lines.append(
                    f"{m_sar.group(1)}{yamlio.quote(str(new_release))}{m_sar.group(2)}{comment}"
                )
                continue
        if new_pack_ver is not None:
            if re.match(r"^\s*pack:\s*$", code):
                in_pack = True
                pack_indent = indent
            elif re.match(r"^\s*pack:\s*\{", code):
                code = re.sub(
                    r"(\bversion:\s*)([^,}\s]+|'[^']*'|\"[^\"]*\")",
                    lambda m: f"{m.group(1)}{yamlio.quote(str(new_pack_ver))}",
                    code,
                    count=1,
                )
                out_lines.append(code + comment)
                continue
            elif in_pack:
                m_pv = re.match(r"^(\s*version:\s*)\S+(.*)$", code)
                if m_pv:
                    out_lines.append(
                        f"{m_pv.group(1)}{yamlio.quote(str(new_pack_ver))}{m_pv.group(2)}{comment}"
                    )
                    continue
        out_lines.append(ln)
    return "\n".join(out_lines)


def semver(value):
    match = SEMVER.match(str(value).strip())
    return tuple(int(part) for part in match.groups()) if match else None


def refuse_pack_downgrade(where, old, new, errors, allow):
    """True when new is a lower MAJOR.MINOR.PATCH than old and rollback was not asked for (#1256)."""
    before, after = semver(old), semver(new)
    if before and after and after < before and not allow:
        errors.append(
            f"{where}: pack {old} would move to {new}. Refusing a downgrade. "
            "Pass --allow-downgrade to roll back on purpose."
        )
        return True
    return False


class Pins:
    def __init__(
        self, pins: dict, acr: str = "", *, images_registry: str | None = None
    ):
        self.p = pins
        self.base = (images_registry or f"{acr}/axle").rstrip("/")
        self.registry = pins["axle"]["registry"]
        self.digests = {}
        for ref in list((pins.get("images") or {}).values()) + [
            v["image"] for v in (pins.get("packs") or {}).values()
        ]:
            m = REF.match(ref)
            self.digests[m["repo"]] = m["digest"]

    def chart(self, name: str):
        if name.startswith("module-"):
            return (self.p.get("modules") or {}).get(name[len("module-") :])
        return (self.p["axle"].get("charts") or {}).get(name)


def walk(value, fn):
    if isinstance(value, dict):
        return {k: walk(v, fn) for k, v in value.items()}
    if isinstance(value, list):
        return [walk(v, fn) for v in value]
    return fn(value)


def retarget(where: str, pins: Pins, errors: list):
    def fn(v):
        if isinstance(v, str):
            m = REF.match(v.strip())
            if m and m["repo"].startswith(pins.base + "/"):
                new = pins.digests.get(m["repo"])
                if new is None:
                    errors.append(f"{where}: {m['repo']} is not in the new release")
                    return v
                return f"{m['repo']}@{new}"
        return v

    return fn


def record_kept_pack(
    kept_packs: list,
    kept_repos: set[str],
    name: str,
    old_ver,
    new_ver,
    old_image: str | None,
):
    if not any(item["name"] == name for item in kept_packs):
        kept_packs.append({"name": name, "kept": str(old_ver), "release": str(new_ver)})
    if old_image:
        m = REF.match(str(old_image).strip())
        if m:
            kept_repos.add(m["repo"])


def outside_top_level_keys(text: str, rel: str) -> set[str]:
    """Return top-level mapping keys present outside generated blocks."""
    lines = text.split("\n")
    for _, begin, end, _ in reversed(blocks.parse(text, rel)):
        del lines[begin : end + 1]
    outside = "\n".join(lines)
    try:
        doc = yamlio.loads(outside)
    except yamlio.YamlError:
        keys: set[str] = set()
        for ln in lines:
            code, _ = split_yaml_comment(ln)
            match = re.match(r"^['\"]?([A-Za-z0-9_.-]+)['\"]?:(?:\s|$)", code)
            if match:
                keys.add(match.group(1))
        return keys
    return set(doc.keys()) if isinstance(doc, dict) else set()


def transform(
    rel: str,
    bid: str,
    body: str,
    pins: Pins,
    release: str,
    errors: list,
    allow_downgrade=False,
    charts_only=False,
    keep_newer_packs=False,
    kept_packs: list | None = None,
    kept_repos: set[str] | None = None,
    *,
    outside_keys: set[str] | None = None,
):
    p = pins.p
    kept_packs = kept_packs if kept_packs is not None else []
    kept_repos = kept_repos if kept_repos is not None else set()

    if rel == "versions.yaml":
        data = yamlio.loads(body)
        if charts_only:
            data = data or {}
            axle = data.setdefault("axle", {})
            axle["registry"] = pins.registry
            axle["charts"] = {k: str(v) for k, v in p["axle"]["charts"].items()}
            return yamlio.dumps(data)
        old_packs = (data or {}).get("packs") or {}
        out_packs = {}
        for name, spec in (p.get("packs") or {}).items():
            old_entry = old_packs.get(name) or {}
            old = old_entry.get("version")
            before, after = semver(old), semver(spec["version"])
            if (
                old is not None
                and before
                and after
                and after < before
                and not allow_downgrade
            ):
                if keep_newer_packs:
                    record_kept_pack(
                        kept_packs,
                        kept_repos,
                        name,
                        old,
                        spec["version"],
                        old_entry.get("image"),
                    )
                    out_packs[name] = {
                        "version": str(old),
                        "image": old_entry["image"],
                    }
                    continue
                refuse_pack_downgrade(
                    f"versions.yaml packs.{name}",
                    old,
                    spec["version"],
                    errors,
                    allow_downgrade,
                )
            out_packs[name] = {
                "version": str(spec["version"]),
                "image": spec["image"],
            }
        upstream = (data or {}).get("upstream") or {}
        out = {
            "release": release,
            "axle": {
                "registry": pins.registry,
                "charts": {k: str(v) for k, v in p["axle"]["charts"].items()},
            },
            "modules": {k: str(v) for k, v in (p.get("modules") or {}).items()},
            "images": dict(p.get("images") or {}),
            "packs": out_packs,
            "upstream": upstream,
        }
        return yamlio.dumps(out)

    if rel.startswith("bootstrap/") and rel.count("/") == 1 and bid == "sources":
        data = yamlio.loads(body)
        if not charts_only:
            data = walk(data, retarget(f"{rel}#{bid}", pins, errors))
        for src in data.get("sources") or []:
            if src.get("repoURL") in (pins.registry,) or str(
                src.get("repoURL", "")
            ).endswith(("/axle/charts", "/axle-charts")):
                src["repoURL"] = pins.registry
                v = pins.chart(src.get("chart", ""))
                if v is None:
                    errors.append(
                        f"{rel}: chart {src.get('chart')} is not in the new release"
                    )
                else:
                    src["targetRevision"] = str(v)
        return "" if data is None else yamlio.dumps(data)

    if rel == "bootstrap/values/axle-argocd-bootstrap.yaml" and bid == "install":
        data = yamlio.loads(body)
        if not charts_only:
            data = walk(data, retarget(f"{rel}#{bid}", pins, errors))
        data["charts"]["registry"] = pins.registry
        data["charts"]["spoke"]["version"] = str(p["axle"]["charts"]["axle-spoke"])
        data["charts"]["hub"]["version"] = str(p["axle"]["charts"]["axle-hub"])
        data.setdefault("moduleApplicationSet", {})["versions"] = {
            k: str(v) for k, v in sorted((p.get("modules") or {}).items())
        }
        return yamlio.dumps(data)

    if (
        rel.startswith("spokes/")
        and rel.endswith("/values.yaml")
        or rel == "hub/agents-values.yaml"
    ) and bid == "install":
        data = yamlio.loads(body)
        pack = data.get("pack") if isinstance(data, dict) else None
        pack_name = (pack or {}).get("name")
        new = (p.get("packs") or {}).get(pack_name)
        new_pack_ver = None
        if pack and new and not charts_only:
            old_ver = pack.get("version")
            before, after = semver(old_ver), semver(new["version"])
            if before and after and after < before and not allow_downgrade:
                if keep_newer_packs:
                    record_kept_pack(
                        kept_packs,
                        kept_repos,
                        pack_name,
                        old_ver,
                        new["version"],
                        pack.get("image"),
                    )
                else:
                    refuse_pack_downgrade(
                        f"{rel} pack.{pack_name}",
                        old_ver,
                        new["version"],
                        errors,
                        allow_downgrade,
                    )
            else:
                new_pack_ver = str(new["version"])
        new_chart_ver = str(p["axle"]["charts"]["axle-spoke"])
        if has_comments(body):
            return (
                _update_spoke_or_agent_text(
                    body,
                    pins,
                    f"{rel}#{bid}",
                    errors,
                    new_chart_ver,
                    new_pack_ver,
                    kept_repos,
                    new_release=None if charts_only else release,
                )
                + "\n"
            )
        if not charts_only:
            data = walk(
                data,
                lambda v: (
                    v
                    if isinstance(v, str)
                    and any(v.strip().startswith(r + "@") for r in kept_repos)
                    else retarget(f"{rel}#{bid}", pins, errors)(v)
                ),
            )
        if "chartVersion" in data:
            data["chartVersion"] = new_chart_ver
        if not charts_only and "signedAdoptionRelease" in data:
            data["signedAdoptionRelease"] = release
        if new_pack_ver is not None and isinstance(data.get("pack"), dict):
            data["pack"]["version"], data["pack"]["image"] = new_pack_ver, new["image"]
        return yamlio.dumps(data)

    if rel == ".axle-fleet.yaml" and bid == "generated":
        if charts_only:
            return body + "\n"
        data = yamlio.loads(body)
        g = data["generated"]
        g["release"] = release
        g.setdefault("inputs", {})["pins"] = canonical_sha256(p)
        return yamlio.dumps(data)

    if rel == "hub/values.yaml" and bid == "install":
        data = yamlio.loads(body)
        if isinstance(data, dict):
            has_outside_runners = bool(outside_keys and "runners" in outside_keys)
            before = copy.deepcopy(data) if has_outside_runners else None
            applied = apply_mcp_reads(data)
            if has_outside_runners:
                # Never insert or mutate a top-level runners block inside install
                # when the operator already owns runners: outside the markers.
                if "runners" in before:
                    data["runners"] = before["runners"]
                else:
                    data.pop("runners", None)
                applied = data != before
            if applied:
                if not charts_only:
                    data = walk(data, retarget(f"{rel}#{bid}", pins, errors))
                return yamlio.dumps(data)

    if charts_only or not body.strip():
        return "" if not body.strip() else body + "\n"
    return (
        retarget_text(body, pins, f"{rel}#{bid}", errors, skip_repos=kept_repos) + "\n"
    )


def update_adopted_references(
    fleet: str,
    out: dict[str, str],
    changed: list[str],
    pins: Pins,
    errors: list[str],
    kept_repos: set[str],
    swaps: list[dict[str, str]],
) -> None:
    """Swap <registry>/axle/<path>@sha256:... digests in lines outside generated blocks."""
    files: list[str] = []
    for pattern in REFERENCE_GLOBS:
        files.extend(glob.glob(os.path.join(fleet, pattern)))
    for path in sorted(set(files)):
        rel = os.path.relpath(path, fleet)
        if path in out:
            text = out[path]
        else:
            with open(path, encoding="utf-8") as f:
                text = f.read()
        ranges = [(begin, end) for _, begin, end, _ in blocks.parse(text, rel)]
        lines = text.split("\n")
        new_lines = []
        file_changed = False
        for idx, line in enumerate(lines):
            if any(begin <= idx <= end for begin, end in ranges):
                new_lines.append(line)
                continue
            updated = retarget_text(
                line,
                pins,
                rel,
                errors,
                skip_repos=kept_repos,
                swaps=swaps,
                rel=rel,
            )
            if updated != line:
                file_changed = True
            new_lines.append(updated)
        if file_changed:
            out[path] = "\n".join(new_lines)
            if rel not in changed:
                changed.append(rel)


def active_sources_block(text: str, rel: str) -> bool:
    """True when rel has an uncommented sources block with a source entry.

    A commented-out opt-in is inactive, and so is a file with no sources block.
    """
    found = blocks.parse(text, rel)
    if not any(bid == "sources" for bid, _, _, _ in found):
        return False
    body = blocks.body_of(text, "sources") or ""
    if not any(
        line.strip() and not line.lstrip().startswith("#") for line in body.splitlines()
    ):
        return False
    data = yamlio.loads(body)
    sources = data.get("sources") if isinstance(data, dict) else None
    return isinstance(sources, list) and any(isinstance(src, dict) for src in sources)


def include_unregistered_sources(fleet: str, by_file: dict[str, list[str]]) -> None:
    """Queue bootstrap/*.yaml sources blocks that exist on disk but are not registered."""
    for path in sorted(glob.glob(os.path.join(fleet, "bootstrap", "*.yaml"))):
        rel = f"bootstrap/{os.path.basename(path)}"
        if "sources" in (by_file.get(rel) or []):
            continue
        with open(path, encoding="utf-8") as f:
            text = f.read()
        try:
            active = active_sources_block(text, rel)
        except blocks.BlockError:
            # A broken marker is not a block to rewrite. Leave the file alone.
            continue
        if active:
            by_file.setdefault(rel, []).append("sources")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("fleet")
    ap.add_argument("--pins", required=True)
    ap.add_argument("--release", required=True)
    ap.add_argument(
        "--allow-downgrade",
        action="store_true",
        help="apply a lower pack MAJOR.MINOR.PATCH (an explicit rollback)",
    )
    ap.add_argument(
        "--charts-only",
        action="store_true",
        help="move chart revisions only; leave pack pins, image digests and the release claim",
    )
    ap.add_argument(
        "--keep-newer-packs",
        action="store_true",
        help="keep a fleet's pack pin when the release's pack version is lower (scheduled adoption)",
    )
    ap.add_argument(
        "--notes-file",
        help="write JSON notes (adopted_swaps, kept_packs) for the adopt-release PR body",
    )
    ap.add_argument(
        "--images-registry",
        help="override target images/packs registry base (for split Artifact Registry fleets such as GCP axle-images)",
    )
    ap.add_argument(
        "--charts-registry",
        help="override target charts registry (for split Artifact Registry fleets such as GCP axle-charts)",
    )
    a = ap.parse_args(argv)
    meta_path = os.path.join(a.fleet, ".axle-fleet.yaml")
    meta = (yamlio.load_file(meta_path) or {}).get("generated") or {}
    install = meta.get("install") or {}
    acr = install.get("acrLoginServer") or ""
    images_registry = a.images_registry or install.get("imagesRegistry") or None
    charts_registry = a.charts_registry or install.get("chartsRegistry") or None
    if not acr and not images_registry:
        print(
            "apply-pins: .axle-fleet.yaml has no generated.install.acrLoginServer or generated.install.imagesRegistry (re-render with new-fleet.py)",
            file=sys.stderr,
        )
        return 2
    try:
        pins = Pins(
            load_pins(
                a.pins,
                acr,
                images_registry=images_registry,
                charts_registry=charts_registry,
            ),
            acr,
            images_registry=images_registry,
        )
    except InputError as e:
        print(f"apply-pins: {e}", file=sys.stderr)
        return 2
    by_file: dict[str, list[str]] = {}
    for b in meta.get("blocks") or []:
        rel, bid = b.split("#", 1)
        by_file.setdefault(rel, []).append(bid)
    by_file.setdefault(".axle-fleet.yaml", []).append("generated")
    include_unregistered_sources(a.fleet, by_file)
    # Process versions.yaml first so kept_packs / kept_repos are known before spoke/agent files.
    ordered = sorted(by_file.items(), key=lambda kv: (kv[0] != "versions.yaml", kv[0]))
    errors, changed, adopted = [], [], []
    kept_packs: list[dict[str, str]] = []
    kept_repos: set[str] = set()
    adopted_swaps: list[dict[str, str]] = []
    out = {}
    for rel, ids in ordered:
        path = os.path.join(a.fleet, rel)
        if not os.path.isfile(path):
            continue
        with open(path, encoding="utf-8") as f:
            text = f.read()
        present = {bid for bid, _, _, _ in blocks.parse(text, rel)}
        outside_keys = (
            outside_top_level_keys(text, rel) if rel == "hub/values.yaml" else None
        )
        new_blocks = {}
        for bid in ids:
            if bid not in present:
                adopted.append(f"{rel}#{bid}")
                continue
            body = blocks.body_of(text, bid) or ""
            new_blocks[bid] = transform(
                rel,
                bid,
                body,
                pins,
                a.release,
                errors,
                a.allow_downgrade,
                a.charts_only,
                a.keep_newer_packs and not a.allow_downgrade,
                kept_packs,
                kept_repos,
                outside_keys=outside_keys,
            )
        new, _ = blocks.fill(text, new_blocks, rel)
        if new != text:
            out[path] = new
            changed.append(rel)
    if not a.charts_only:
        update_adopted_references(
            a.fleet, out, changed, pins, errors, kept_repos, adopted_swaps
        )
    # policies/hub-admin.yaml is not a generated block. Replace only the template placeholders
    # (mattermost on a Teams hub, admin@example.com) so a re-render does not own the rest of the file.
    hub_path = os.path.join(a.fleet, "hub/values.yaml")
    boards_path = os.path.join(a.fleet, "bootstrap/values/hub-boards.yaml")
    policy_path = os.path.join(a.fleet, "policies/hub-admin.yaml")
    chat, email = "", ""
    hub_text = out.get(hub_path)
    if hub_text is None and os.path.isfile(hub_path):
        with open(hub_path, encoding="utf-8") as f:
            hub_text = f.read()
    if hub_text:
        try:
            hub_doc = yamlio.loads(hub_text) or {}
            chat = str(
                ((hub_doc.get("controlApi") or {}).get("chat") or {}).get("provider")
                or ""
            )
        except yamlio.YamlError:
            chat = ""
    if os.path.isfile(boards_path):
        try:
            boards = yamlio.load_file(boards_path) or {}
            humans = (boards.get("humanAdmins") or {}).get("humans") or []
            if humans and isinstance(humans[0], dict) and humans[0].get("email"):
                email = str(humans[0]["email"])
        except yamlio.YamlError:
            email = ""
    if os.path.isfile(policy_path) and (chat == "teams" or email):
        with open(policy_path, encoding="utf-8") as f:
            current = f.read()
        filled = fill_hub_admin_policy(current, chat=chat, admin_email=email)
        if filled != current:
            out[policy_path] = filled
            changed.append("policies/hub-admin.yaml")
    if errors:
        for e in errors:
            print(f"apply-pins: {e}", file=sys.stderr)
        return 1
    try:
        for path, text in out.items():
            write_text(a.fleet, path, text)
        if a.notes_file:
            write_text_nofollow(
                a.notes_file,
                json.dumps({"adopted_swaps": adopted_swaps, "kept_packs": kept_packs}),
            )
    except PathError as e:
        print(f"apply-pins: {e}", file=sys.stderr)
        return 2
    for b in adopted:
        print(f"note: {b} was adopted; its pins are yours to move")
    for s in adopted_swaps:
        print(f"adopted-swap: {s['file']}: {s['repo']} {s['old']} -> {s['new']}")
    for k in kept_packs:
        print(f"kept-pack: {k['name']} {k['kept']} (release has {k['release']})")
    print(
        f"apply-pins: release {a.release}: {len(changed)} file(s) changed"
        + (f" ({', '.join(changed)})" if changed else "")
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
