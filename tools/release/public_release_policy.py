#!/usr/bin/env python3
"""Public release manifest policy (#1654).

The public manifest is the OCI repository ``<dist>/public-releases``. It may
name only paths listed in ``public-allowlist.txt`` (platform images, platform
charts, and the generic packs ``packs/hub`` and ``packs/spoke-base``).

Refused, and never written into that manifest:

* ``packs/tenants/*`` (tenant packs belong on a private per-deployment manifest)
* the distribution exclusion list from ``distribute.sh`` (#1654, #1970)
* images with no public decision (held back; not on the allowlist)
* any other path that is not on the allowlist

  public_release_policy.py check-allowlist
  public_release_policy.py check-manifest <release.json>
  public_release_policy.py check-deployment-manifest --tenants <slugs> <release.json>
  public_release_policy.py classify-fragment <fragment.json>
  public_release_policy.py project <release.json> <out.json>
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST_FILE = Path(__file__).resolve().parent / "public-allowlist.txt"
SCHEMA_FILE = ROOT / "schemas" / "release-manifest.v1.json"
SERVICES = ROOT / "services"

# Exact repository paths distribute.sh refuses before a copy. ``*/akaunting``
# is one extra path segment (``mcp/akaunting``), not a suffix of every name.
EXCLUDED_EXACT = frozenset(
    {
        "akaunting",
        "mcp-akaunting",
        "twenty",
        "documenso",
        "open-webui",
        "planka",
        "mattermost",
    }
)

# Images already in the private cumulative manifest whose public status was
# never decided. They stay off the public manifest until that decision changes
# this set and the allowlist together.
HELD_BACK = frozenset(
    {
        "mcp-aws",
        "mcp-cloudflare",
        "mcp-crm",
        "mcp-fireflies",
        "mcp-mail",
        "mcp-mercury",
        "mcp-serpapi",
        "mail-inbound",
        "module-tools",
    }
)

REQUIRED_PACKS = frozenset({"packs/hub", "packs/spoke-base"})
SLUG = re.compile(r"[a-z0-9]([a-z0-9-]*[a-z0-9])?")
PATH_RE = re.compile(
    r"[a-z0-9]([a-z0-9._-]*[a-z0-9])?(/[a-z0-9]([a-z0-9._-]*[a-z0-9])?){0,4}"
)

REASON_TENANT = "tenant pack"
REASON_EXCLUDED = "excluded from public distribution"
REASON_HELD_BACK = "no public decision"
REASON_ALLOWLIST = "not on the public allowlist"


def load_allowlist(path: Path | None = None) -> frozenset[str]:
    """Return the explicit public paths. Blank lines and ``#`` comments are ignored."""
    text = (path or ALLOWLIST_FILE).read_text(encoding="utf-8")
    paths: list[str] = []
    for lineno, raw in enumerate(text.splitlines(), start=1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if not PATH_RE.fullmatch(line):
            raise SystemExit(f"{ALLOWLIST_FILE}:{lineno}: bad public path {line!r}")
        paths.append(line)
    dupes = sorted({item for item in paths if paths.count(item) > 1})
    if dupes:
        raise SystemExit(f"public allowlist has duplicate paths: {', '.join(dupes)}")
    return frozenset(paths)


def platform_image_names() -> set[str]:
    """``image:`` values from ``services/**/build.yaml`` (the images this repo builds)."""
    names: set[str] = set()
    for manifest in sorted(SERVICES.rglob("build.yaml")):
        found = ""
        for raw in manifest.read_text(encoding="utf-8").splitlines():
            match = re.match(r"^image:\s*(\S+)\s*$", raw)
            if match:
                found = match.group(1)
                break
        if not found:
            raise SystemExit(f"{manifest}: no image: key")
        names.add(found)
    if not names:
        raise SystemExit(f"no services/**/build.yaml image names under {SERVICES}")
    return names


def is_tenant_pack(path: str) -> bool:
    return path == "packs/tenants" or path.startswith("packs/tenants/")


def tenant_slug(path: str) -> str:
    parts = path.split("/")
    if len(parts) < 3 or parts[0] != "packs" or parts[1] != "tenants":
        return ""
    # packs/tenants/<slug> (legacy) or packs/tenants/<customer>/<slug>.
    if len(parts) == 3:
        return parts[2]
    if len(parts) == 4:
        return parts[3]
    return ""


def is_excluded(path: str) -> bool:
    """True when ``path`` is on the #1970 distribution exclusion list.

    Chart packages for those images (``charts/<name>`` and ``charts/module-<name>``)
    are excluded with them. ``mcp/planka`` and ``mcp-planka`` are not: those are
    platform MCP servers.
    """
    if path in EXCLUDED_EXACT:
        return True
    if path.count("/") == 1 and path.endswith("/akaunting"):
        return True
    if path.startswith("charts/"):
        name = path[len("charts/") :]
        base = name[len("module-") :] if name.startswith("module-") else name
        if base in EXCLUDED_EXACT or base == "mcp-akaunting":
            return True
    return False


def refusal(path: str, allow: frozenset[str] | None = None) -> str | None:
    """Return why ``path`` must not be in the public manifest, or None."""
    if is_tenant_pack(path):
        return REASON_TENANT
    if is_excluded(path):
        return REASON_EXCLUDED
    if path in HELD_BACK:
        return REASON_HELD_BACK
    allowed = allow if allow is not None else load_allowlist()
    if path not in allowed:
        return REASON_ALLOWLIST
    return None


def entry_path(kind: str, entry: dict) -> str:
    name = str(entry.get("name", ""))
    if kind == "images":
        return name
    if kind == "charts":
        return f"charts/{name}"
    if kind == "packs":
        return f"packs/{name}"
    raise SystemExit(f"unknown manifest kind {kind!r}")


def manifest_refusals(doc: dict, allow: frozenset[str] | None = None) -> list[str]:
    """Paths in a release manifest that the public manifest must not name."""
    found: list[str] = []
    for kind in ("images", "charts", "packs"):
        for entry in doc.get(kind, []):
            path = entry_path(kind, entry)
            reason = refusal(path, allow)
            if reason:
                found.append(f"{path}: {reason}")
    _kept, ft_reason = public_fleet_template(doc)
    if ft_reason:
        found.append(ft_reason)
    return found


def deployment_refusals(
    doc: dict, tenants: set[str], allow: frozenset[str] | None = None
) -> list[str]:
    """Paths a private per-deployment manifest must not name.

    Allowlisted platform artifacts are kept. A tenant pack is kept only when
    its slug is one of ``tenants``. Excluded paths, held-back images, and
    anything else are refused.
    """
    found: list[str] = []
    for kind in ("images", "charts", "packs"):
        for entry in doc.get(kind, []):
            path = entry_path(kind, entry)
            if is_tenant_pack(path):
                slug = tenant_slug(path)
                if not SLUG.fullmatch(slug or ""):
                    found.append(f"{path}: {REASON_TENANT}")
                elif slug not in tenants:
                    found.append(
                        f"{path}: tenant pack of {slug}, not a tenant of this deployment"
                    )
                continue
            reason = refusal(path, allow)
            if reason:
                found.append(f"{path}: {reason}")
    return found


# Public logs name a category, never a path. The private manifest keeps the entries.
OMISSION_CATEGORIES = (
    "tenant packs",
    "excluded",
    "no public decision",
    "not on the public allowlist",
)
FLEET_TEMPLATE_NAME = "axle-fleet-template"
FLEET_TEMPLATE_SUFFIX = f"/charts/{FLEET_TEMPLATE_NAME}"


def omission_category(reason: str) -> str:
    if reason == REASON_TENANT or reason.startswith("tenant pack"):
        return "tenant packs"
    if reason == REASON_EXCLUDED:
        return "excluded"
    if reason == REASON_HELD_BACK:
        return "no public decision"
    return "not on the public allowlist"


def omission_counts(refusals: list[str]) -> dict[str, int]:
    counts = {name: 0 for name in OMISSION_CATEGORIES}
    for line in refusals:
        reason = line.split(": ", 1)[-1]
        counts[omission_category(reason)] += 1
    return counts


def format_omission_counts(counts: dict[str, int]) -> str:
    parts = [f"{name}: {counts[name]}" for name in OMISSION_CATEGORIES]
    return "omitted from public manifest: " + ", ".join(parts)


TOP_LEVEL_KEYS = (
    "schemaVersion",
    "version",
    "commit",
    "createdAt",
    "source",
    "registry",
    "images",
    "charts",
    "packs",
    "fleetTemplate",
)
SOURCE_KEYS = ("repository", "ref", "workflow", "runId", "runAttempt", "runUrl")
IMAGE_KEYS = (
    "name",
    "service",
    "repository",
    "digest",
    "tag",
    "commit",
    "signature",
    "provenance",
    "sbom",
)
CHART_KEYS = (
    "name",
    "version",
    "repository",
    "digest",
    "commit",
    "signature",
    "provenance",
    "sbom",
)
PACK_KEYS = CHART_KEYS + ("kind", "tenant")
FLEET_TEMPLATE_KEYS = ("name", "repository", "digest", "commit", "version", "signature")
ATTESTATION_KEYS = ("predicateType", "ref")
ENTRY_KEYS = {"images": IMAGE_KEYS, "charts": CHART_KEYS, "packs": PACK_KEYS}


def _under_registry(repository: object, registry: str) -> bool:
    return str(repository).startswith(registry.rstrip("/") + "/")


def _scrub(entry: dict, keys: tuple[str, ...]) -> tuple[dict, int]:
    """Copy only known keys. Nested attestations are scrubbed the same way."""
    kept: dict = {}
    dropped = 0
    for key, value in entry.items():
        if key not in keys:
            dropped += 1
            continue
        if key in ("provenance", "sbom") and isinstance(value, dict):
            nested, extra = _scrub(value, ATTESTATION_KEYS)
            kept[key] = nested
            dropped += extra
        else:
            kept[key] = value
    return kept, dropped


def public_fleet_template(doc: dict) -> tuple[dict | None, str | None]:
    """Keep ``fleetTemplate`` on the public manifest only for the public charts path.

    The object is not a chart allowlist entry. A repository other than
    ``<registry>/charts/axle-fleet-template`` is omitted. The refusal text does
    not repeat that repository.
    """
    raw = doc.get("fleetTemplate")
    if not isinstance(raw, dict):
        return None, None
    registry = str(doc.get("registry", "")).rstrip("/")
    expected = f"{registry}{FLEET_TEMPLATE_SUFFIX}"
    if raw.get("name") == FLEET_TEMPLATE_NAME and raw.get("repository") == expected:
        return raw, None
    return None, "fleetTemplate: not on the public charts path"


def project(doc: dict, allow: frozenset[str] | None = None) -> tuple[dict, list[str]]:
    """Return a public manifest built only from schema keys, and the refusals.

    Unknown top-level keys and unknown entry fields are dropped. An entry whose
    repository is not under the manifest registry is dropped. Refusal lines for
    those drops do not repeat the dropped value. ``fleetTemplate`` is copied,
    limited to its schema keys, when its repository is exactly
    ``<registry>/charts/axle-fleet-template``.
    """
    allowed = allow if allow is not None else load_allowlist()
    registry = str(doc.get("registry", "")).rstrip("/")
    out: dict = {}
    refused: list[str] = []
    for key, value in doc.items():
        if key not in TOP_LEVEL_KEYS:
            refused.append(f"field: {REASON_ALLOWLIST}")
            continue
        if key == "source" and isinstance(value, dict):
            source, dropped = _scrub(value, SOURCE_KEYS)
            out["source"] = source
            refused.extend(f"field: {REASON_ALLOWLIST}" for _ in range(dropped))
        elif key not in ("images", "charts", "packs", "fleetTemplate"):
            out[key] = value
    for kind in ("images", "charts", "packs"):
        kept = []
        for entry in doc.get(kind, []):
            if not isinstance(entry, dict):
                refused.append(f"field: {REASON_ALLOWLIST}")
                continue
            path = entry_path(kind, entry)
            reason = refusal(path, allowed)
            if reason or not _under_registry(entry.get("repository"), registry):
                if reason:
                    refused.append(f"{path}: {reason}")
                else:
                    refused.append(f"field: {REASON_ALLOWLIST}")
                continue
            scrubbed, dropped = _scrub(entry, ENTRY_KEYS[kind])
            refused.extend(f"field: {REASON_ALLOWLIST}" for _ in range(dropped))
            kept.append(scrubbed)
        out[kind] = kept
    kept_ft, ft_reason = public_fleet_template(doc)
    if ft_reason or (
        isinstance(doc.get("fleetTemplate"), dict)
        and not _under_registry(doc["fleetTemplate"].get("repository"), registry)
    ):
        if isinstance(doc.get("fleetTemplate"), dict):
            refused.append(ft_reason or f"field: {REASON_ALLOWLIST}")
    elif kept_ft is not None:
        scrubbed, dropped = _scrub(kept_ft, FLEET_TEMPLATE_KEYS)
        refused.extend(f"field: {REASON_ALLOWLIST}" for _ in range(dropped))
        out["fleetTemplate"] = scrubbed
    return out, refused


def classify_fragment(
    frag: dict, allow: frozenset[str] | None = None, registry: str = ""
) -> tuple[str, str, str]:
    """Return ``(class, path, detail)`` for a release fragment.

    ``class`` is ``public``, ``tenant``, or ``refused``. ``detail`` is the
    tenant slug or the refusal reason.
    """
    kind = frag.get("kind")
    entry = frag.get("entry")
    if kind == "fleetTemplate":
        if not isinstance(entry, dict):
            raise SystemExit("fragment must be {kind: fleetTemplate, entry: {...}}")
        expected = f"{registry.rstrip('/')}{FLEET_TEMPLATE_SUFFIX}"
        if (
            registry
            and entry.get("name") == FLEET_TEMPLATE_NAME
            and entry.get("repository") == expected
        ):
            return ("public", FLEET_TEMPLATE_SUFFIX.lstrip("/"), "")
        return ("refused", "fleetTemplate", "not on the public charts path")
    if not isinstance(entry, dict) or kind not in ("images", "charts", "packs"):
        raise SystemExit(
            "fragment must be {kind: images|charts|packs|fleetTemplate, entry: {...}}"
        )
    path = entry_path(str(kind), entry)
    if is_tenant_pack(path):
        return ("tenant", path, tenant_slug(path))
    reason = refusal(path, allow)
    if reason is None:
        return ("public", path, "")
    return ("refused", path, reason)


def allowlist_problems(allow: frozenset[str] | None = None) -> list[str]:
    """Problems in the allowlist file itself. Empty means the file is safe to publish from."""
    paths = allow if allow is not None else load_allowlist()
    problems: list[str] = []
    for path in sorted(paths):
        if is_tenant_pack(path):
            problems.append(f"{path}: {REASON_TENANT}")
        elif is_excluded(path):
            problems.append(f"{path}: {REASON_EXCLUDED}")
        elif path in HELD_BACK:
            problems.append(f"{path}: {REASON_HELD_BACK}")
    missing_packs = sorted(REQUIRED_PACKS - paths)
    if missing_packs:
        problems.append(
            "allowlist is missing generic packs: " + ", ".join(missing_packs)
        )
    if SERVICES.is_dir():
        # A held-back image may still have a build.yaml so the private manifest
        # can name it. It stays off this allowlist until that decision changes.
        missing_images = sorted(platform_image_names() - HELD_BACK - paths)
        if missing_images:
            problems.append(
                "allowlist is missing platform images: " + ", ".join(missing_images)
            )
    return problems


def _load_json(path: str) -> dict:
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SystemExit(f"{path}: {exc}") from exc
    if not isinstance(doc, dict):
        raise SystemExit(f"{path}: expected a JSON object")
    return doc


def _tenants(value: str) -> set[str]:
    slugs = {part for part in re.split(r"[\s,]+", value.strip()) if part}
    bad = sorted(slug for slug in slugs if not SLUG.fullmatch(slug))
    if bad:
        raise SystemExit(f"not a tenant slug: {', '.join(bad)}")
    return slugs


def validate_manifest(path: Path) -> None:
    """Validate a public manifest against the vendored release schema.

    jsonschema is required. A missing library or a missing schema file refuses
    the publish or import instead of falling back to structural checks.
    """
    if not SCHEMA_FILE.is_file():
        raise SystemExit(f"public release schema not found: {SCHEMA_FILE}")
    try:
        import jsonschema
    except ImportError:
        raise SystemExit(
            "public_release_policy: jsonschema is required to validate a public manifest"
        ) from None
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
        schema = json.loads(SCHEMA_FILE.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SystemExit(f"{path}: {exc}") from exc
    validator = jsonschema.Draft202012Validator(schema)
    errors = [
        f"{'/'.join(map(str, err.absolute_path)) or '<root>'}: {err.message}"
        for err in validator.iter_errors(document)
    ]
    if errors:
        raise SystemExit("public manifest invalid:\n  " + "\n  ".join(errors))


def _emit(problems: list[str]) -> int:
    for line in problems:
        print(f"refused for public manifest: {line}", file=sys.stderr)
    return 1 if problems else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("check-allowlist")

    check = sub.add_parser("check-manifest")
    check.add_argument("file")

    dep = sub.add_parser("check-deployment-manifest")
    dep.add_argument("--tenants", default="")
    dep.add_argument("file")

    classify = sub.add_parser("classify-fragment")
    classify.add_argument("--registry", default="")
    classify.add_argument("file")

    project_cmd = sub.add_parser("project")
    project_cmd.add_argument("src")
    project_cmd.add_argument("dest")
    project_cmd.add_argument(
        "--omitted",
        default="",
        help="private file that receives one 'path: reason' line per omitted entry",
    )

    summary = sub.add_parser("public-summary")
    summary.add_argument("file")

    validate_cmd = sub.add_parser("validate-manifest")
    validate_cmd.add_argument("file")

    args = parser.parse_args(argv)
    if args.cmd == "check-allowlist":
        return _emit(allowlist_problems())
    if args.cmd == "check-manifest":
        return _emit(manifest_refusals(_load_json(args.file)))
    if args.cmd == "check-deployment-manifest":
        problems = deployment_refusals(_load_json(args.file), _tenants(args.tenants))
        for line in problems:
            print(f"refused for deployment manifest: {line}", file=sys.stderr)
        return 1 if problems else 0
    if args.cmd == "classify-fragment":
        kind, path, detail = classify_fragment(
            _load_json(args.file), registry=args.registry
        )
        print(f"{kind}\t{path}\t{detail}")
        return 0
    if args.cmd == "public-summary":
        doc = _load_json(args.file)
        _print_public_summary(doc)
        return 0
    if args.cmd == "validate-manifest":
        validate_manifest(Path(args.file))
        return 0
    projected, refused = project(_load_json(args.src))
    Path(args.dest).write_text(json.dumps(projected, indent=2) + "\n", encoding="utf-8")
    omitted = getattr(args, "omitted", "")
    if omitted:
        Path(omitted).write_text(
            "".join(f"{line}\n" for line in refused), encoding="utf-8"
        )
    # Counts only. Paths stay in the private manifest and in --omitted.
    print(format_omission_counts(omission_counts(refused)))
    return 0


def _print_public_summary(doc: dict) -> None:
    """Workflow log for a manifest that may still hold private entries."""
    refused: list[str] = []
    lines: list[str] = []
    allow = load_allowlist()
    for kind in ("images", "charts", "packs"):
        label = kind[:-1]
        for entry in doc.get(kind, []):
            path = entry_path(kind, entry)
            reason = refusal(path, allow)
            if reason:
                refused.append(f"{path}: {reason}")
                continue
            version = entry.get("version") or entry.get("tag") or ""
            lines.append(
                f"  {label:5} {entry['name']:28} {version:28} {entry['digest']}"
            )
    kept_ft, ft_reason = public_fleet_template(doc)
    if ft_reason:
        refused.append(ft_reason)
    elif kept_ft is not None:
        lines.append(
            f"  fleet {kept_ft['name']:28} {kept_ft.get('version') or '':28} {kept_ft['digest']}"
        )
    print(format_omission_counts(omission_counts(refused)))
    for line in lines:
        print(line)


if __name__ == "__main__":
    raise SystemExit(main())
