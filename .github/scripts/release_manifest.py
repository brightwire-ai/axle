#!/usr/bin/env python3
"""Release manifest (schemas/release-manifest.v1.json) for the distribution registry (plan unit A6, PRD D4).

The publish jobs of build-images.yml and publish-charts.yml write one fragment per image or chart they copied
to the distribution registry (and the distribute job of build-images.yml one per Artifact Registry image or pack ref it
was given, .github/scripts/distribute.sh), then merge the fragments onto the previous manifest (<dist>/releases:main) and
push the result as <dist>/releases:<version>. Entries are keyed by name, so the manifest is cumulative: an
image not rebuilt in this run keeps its last digest and the commit it was built from.

  release_manifest.py is-blocked --kind chart|image --name <n> --registry <dist>
  release_manifest.py image --name <n> --digest sha256:<hex> --registry <dist> --refs <refs.json> [--tag <t>] [--service <key>] [--commit <sha>]
  release_manifest.py chart --name <n> --version <v> --digest sha256:<hex> --registry <dist> --refs <refs.json>
  release_manifest.py pack  --name <n> --version <v> --digest sha256:<hex> --registry <dist> --refs <refs.json> --commit <sha>
  release_manifest.py merge --version <v> --registry <dist> [--base <release.json>] <fragment.json>...
  release_manifest.py require-images --fragments <dir> --services <json|list> [--base <release.json>] [--merged <release.json>] [--require-fresh <service>]
  release_manifest.py validate <release.json>

Fragments and merges read the GitHub Actions environment (GITHUB_SHA, GITHUB_REPOSITORY, run ids). An image's commit is
GITHUB_SHA unless --commit names the commit it was built from (a distributed image: its revision label); a pack's
commit is always given (the agent-packs revision). Output is
JSON on stdout; every manifest written is validated against the schema first. A pack entry carries its kind: tenant (with
the tenant slug, and with customer when the name is tenants/<customer>/<slug>) for a tenant pack, shared otherwise;
tools/release/import-release.sh copies a tenant pack only into an installation that declares that tenant. A two-segment
tenants/<slug> name stays the legacy layout. A merge sets the kind on entries carried from an older manifest without it,
and fills customer on a customer-qualified name. <refs.json> is the output of
sigstore_refs.sh for the distributed digest: cosign v3 attaches signatures and attestations as OCI referrers
(sigstore bundles), so the manifest names those referrer manifests, <repository>@sha256:<hex>.
"""

import argparse
import datetime
import json
import os
import re
import sys
from pathlib import Path

SCHEMA = Path(__file__).resolve().parents[2] / "schemas" / "release-manifest.v1.json"
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
VERSION = re.compile(
    r"0\.0\.0-dev\.[0-9]{14}|v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?"
)
REPO = re.compile(r"[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9]([a-z0-9._-]*[a-z0-9])?)+")
COMMIT = re.compile(r"[0-9a-f]{40}")
PACK_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?")
SLUG = re.compile(r"[a-z0-9]([a-z0-9-]*[a-z0-9])?")
SERVICE_KEY = re.compile(r"^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*){0,2}$")
SLSA = "https://slsa.dev/provenance/v1"
SPDX = "https://spdx.dev/Document"
ROOT = Path(__file__).resolve().parents[2]


def registry_host(value):
    # Registry hostnames are case-insensitive and may end in a dot.
    return value.split("/", 1)[0].split(":", 1)[0].lower().rstrip(".")


def public_ghcr(value):
    return registry_host(value) == "ghcr.io"


def blocked_public_artifact(kind, name):
    """Akaunting's image, its MCP image and its chart stay off the public ghcr.io registry."""
    if kind == "image" and (
        name in ("akaunting", "mcp-akaunting") or str(name).endswith("/akaunting")
    ):
        return True
    return kind == "chart" and name == "module-akaunting"


def refuse_public_akaunting(kind, name, reg):
    if public_ghcr(reg) and blocked_public_artifact(kind, name):
        raise SystemExit(f"refusing to publish {kind} {name} to public ghcr.io")


def omit_public_akaunting(reg, doc):
    """Drop Akaunting entries carried forward on a public ghcr.io manifest."""
    if not public_ghcr(reg):
        return doc
    doc["images"] = [
        entry
        for entry in doc["images"]
        if not blocked_public_artifact("image", entry.get("name", ""))
    ]
    doc["charts"] = [
        entry
        for entry in doc["charts"]
        if not blocked_public_artifact("chart", entry.get("name", ""))
    ]
    return doc


def env(name):
    v = os.environ.get(name, "")
    if not v:
        raise SystemExit(f"{name} is not set")
    return v


def registry(value):
    r = value.strip().rstrip("/")
    if not REPO.fullmatch(r):
        raise SystemExit(
            f"registry must be <host>/<path> without scheme, tag or digest, got {value!r}"
        )
    return r


def digest(value):
    if not DIGEST.fullmatch(value):
        raise SystemExit(f"bad digest {value!r}")
    return value


def commit(value):
    if not COMMIT.fullmatch(value or ""):
        raise SystemExit(f"commit must be 40 lowercase hex, got {value!r}")
    return value


def pack_kind(name):
    """{kind, tenant[, customer]} of a pack: one customer's persona pack or shared (hub, spoke-base).

    tenants/<slug> is the legacy layout (slug unique across fleets). tenants/<customer>/<slug> keys the
    pack by customer as well, so a spoke slug only has to be unique within that customer. Anything under
    tenants/ is a tenant's, so a pack is never shared by accident of its name.
    """
    if not name.startswith("tenants/"):
        return {"kind": "shared"}
    parts = name.split("/")
    if len(parts) == 2:
        slug = parts[1]
        if not SLUG.fullmatch(slug):
            raise SystemExit(f"pack {name!r}: {slug!r} is not a tenant slug")
        return {"kind": "tenant", "tenant": slug}
    if len(parts) == 3:
        customer, slug = parts[1], parts[2]
        if not SLUG.fullmatch(customer):
            raise SystemExit(f"pack {name!r}: {customer!r} is not a customer id")
        if not SLUG.fullmatch(slug):
            raise SystemExit(f"pack {name!r}: {slug!r} is not a tenant slug")
        return {"kind": "tenant", "tenant": slug, "customer": customer}
    raise SystemExit(
        f"pack {name!r}: tenant pack name must be tenants/<slug> or tenants/<customer>/<slug>"
    )


def classified_pack(entry):
    """Fill kind (and customer) from the pack name. A customer-qualified name is reclassified even when
    an older manifest already set kind, so the customer field is present after a merge. A legacy
    tenants/<slug> pack keeps an explicit customer when one was set, which binds that pack to the customer."""
    classified = pack_kind(entry["name"])
    if "kind" not in entry or classified.get("customer"):
        merged = {**entry, **classified}
        if "customer" not in classified:
            bound = entry.get("customer")
            if bound and SLUG.fullmatch(str(bound)):
                merged["customer"] = bound
            else:
                merged.pop("customer", None)
        return merged
    return entry


def check_pack_ownership(packs):
    """Reject a mixed legacy and customer-qualified layout for the same slug, and flag three-segment
    names whose owner differs from the older first-segment classification."""
    legacy = {}
    qualified = {}
    for entry in packs:
        name = str(entry.get("name") or "")
        parts = name.split("/")
        if len(parts) == 2 and parts[0] == "tenants":
            legacy[parts[1]] = name
        elif len(parts) == 3 and parts[0] == "tenants":
            qualified.setdefault(parts[2], []).append(name)
            print(
                f"release_manifest: {name} is customer-qualified; an older classifier "
                f"treated {parts[1]!r} as the tenant, so the owner changes",
                file=sys.stderr,
            )
    overlap = sorted(set(legacy) & set(qualified))
    if overlap:
        details = ", ".join(
            f"{legacy[slug]} with {', '.join(qualified[slug])}" for slug in overlap
        )
        raise SystemExit(
            "release manifest packs: legacy tenant pack shares a slug with a "
            f"customer-qualified pack ({details})"
        )


def referrers(path, repo, required):
    """sigstore_refs.sh output; every ref must be a digest in the entry's own repository."""
    refs = json.loads(Path(path).read_text())
    for k, v in refs.items():
        if not re.fullmatch(re.escape(repo) + r"@" + DIGEST.pattern, str(v)):
            raise SystemExit(f"{k} ref {v!r} is not {repo}@sha256:<hex>")
    missing = [k for k in required if k not in refs]
    if missing:
        raise SystemExit(f"{repo}: no {', '.join(missing)} bundle attached")
    return refs


def fragment(kind, a):
    refuse_public_akaunting(kind, a.name, a.registry)
    d = digest(a.digest)
    base = registry(a.registry)
    if kind == "image":
        repo = f"{base}/{a.name}"
        refs = referrers(a.refs, repo, ("signature", "provenance"))
        f = {
            "name": a.name,
            "repository": repo,
            "digest": d,
            "commit": commit(a.commit) if a.commit else env("GITHUB_SHA"),
            "signature": refs["signature"],
            "provenance": {"predicateType": SLSA, "ref": refs["provenance"]},
        }
        if a.service:
            f["service"] = a.service
        if a.tag:
            f["tag"] = a.tag
        if "sbom" in refs:
            f["sbom"] = {"predicateType": SPDX, "ref": refs["sbom"]}
        return {"kind": "images", "entry": f}
    sub = "charts" if kind == "chart" else "packs"
    repo = f"{base}/{sub}/{a.name}"
    refs = referrers(a.refs, repo, ("signature",))
    entry = {
        "name": a.name,
        "version": a.version,
        "repository": repo,
        "digest": d,
        "commit": commit(a.commit) if kind == "pack" else env("GITHUB_SHA"),
        "signature": refs["signature"],
    }
    if kind == "pack":
        if not PACK_VERSION.fullmatch(a.version):
            raise SystemExit(f"pack version must be semver, got {a.version!r}")
        entry.update(pack_kind(a.name))
    # Distributed charts and packs carry SLSA provenance and SPDX SBOM attestations when attached.
    if "provenance" in refs:
        entry["provenance"] = {"predicateType": SLSA, "ref": refs["provenance"]}
    if "sbom" in refs:
        entry["sbom"] = {"predicateType": SPDX, "ref": refs["sbom"]}
    return {"kind": sub, "entry": entry}


def validate(doc, require_jsonschema=False):
    errors = []
    try:
        import jsonschema

        v = jsonschema.Draft202012Validator(json.loads(SCHEMA.read_text()))
        errors = [
            f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}"
            for e in v.iter_errors(doc)
        ]
    except ImportError:
        if require_jsonschema:
            raise SystemExit(
                "release_manifest: jsonschema is required to validate a public manifest"
            ) from None
        print(
            "release_manifest: jsonschema not installed; structural checks only",
            file=sys.stderr,
        )
        for k in (
            "schemaVersion",
            "version",
            "commit",
            "createdAt",
            "source",
            "registry",
            "images",
            "charts",
            "packs",
        ):
            if k not in doc:
                errors.append(f"<root>: missing {k}")
    for kind in ("images", "charts", "packs"):
        names = [e.get("name") for e in doc.get(kind, [])]
        dup = sorted({n for n in names if names.count(n) > 1})
        if dup:
            errors.append(f"{kind}: duplicate names {dup}")
        for e in doc.get(kind, []):
            if not str(e.get("repository", "")).startswith(
                doc.get("registry", "") + "/"
            ):
                errors.append(
                    f"{kind}/{e.get('name')}: repository is not under the manifest registry"
                )
    ft = doc.get("fleetTemplate")
    if isinstance(ft, dict) and not str(ft.get("repository", "")).startswith(
        doc.get("registry", "") + "/"
    ):
        errors.append("fleetTemplate: repository is not under the manifest registry")
    if errors:
        raise SystemExit("release manifest invalid:\n  " + "\n  ".join(errors))
    return doc


def fleet_template_fragment(a):
    """The fleet template digest a later signed merge records. No signature referrer is required:
    adopt trusts this digest because it sits inside the cosign-verified release manifest."""
    if not VERSION.fullmatch(a.version):
        raise SystemExit(f"bad fleet template version {a.version!r}")
    base = registry(a.registry)
    repo = f"{base}/charts/axle-fleet-template"
    entry = {
        "name": "axle-fleet-template",
        "repository": repo,
        "digest": digest(a.digest),
        "commit": commit(a.commit) if a.commit else env("GITHUB_SHA"),
        "version": a.version,
    }
    if a.refs:
        refs = referrers(a.refs, repo, ())
        if "signature" in refs:
            entry["signature"] = refs["signature"]
    return {"kind": "fleetTemplate", "entry": entry}


def merge(a):
    base_reg = registry(a.registry)
    if not VERSION.fullmatch(a.version):
        raise SystemExit(
            f"bad release version {a.version!r} (0.0.0-dev.<UTC ts> or a semver tag)"
        )
    doc = {"images": [], "charts": [], "packs": []}
    fleet_template = None
    if a.base and Path(a.base).exists() and Path(a.base).stat().st_size:
        prev = json.loads(Path(a.base).read_text())
        if prev.get("registry") != base_reg:
            raise SystemExit(
                f"base manifest registry {prev.get('registry')!r} is not {base_reg!r}"
            )
        doc = {k: list(prev.get(k, [])) for k in ("images", "charts", "packs")}
        if isinstance(prev.get("fleetTemplate"), dict):
            fleet_template = prev["fleetTemplate"]
    for path in a.fragments:
        frag = json.loads(Path(path).read_text())
        kind, entry = frag["kind"], frag["entry"]
        if kind == "fleetTemplate":
            fleet_template = entry
            continue
        if kind not in doc:
            raise SystemExit(f"{path}: unknown fragment kind {kind!r}")
        doc[kind] = [e for e in doc[kind] if e["name"] != entry["name"]] + [entry]
    doc["packs"] = [classified_pack(e) for e in doc["packs"]]
    check_pack_ownership(doc["packs"])
    server, repo, run_id = (
        env("GITHUB_SERVER_URL"),
        env("GITHUB_REPOSITORY"),
        env("GITHUB_RUN_ID"),
    )
    out = {
        "schemaVersion": 1,
        "version": a.version,
        "commit": env("GITHUB_SHA"),
        "createdAt": datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": {
            "repository": repo,
            "ref": env("GITHUB_REF"),
            "workflow": env("GITHUB_WORKFLOW_REF"),
            "runId": run_id,
            "runAttempt": os.environ.get("GITHUB_RUN_ATTEMPT", "1"),
            "runUrl": f"{server}/{repo}/actions/runs/{run_id}",
        },
        "registry": base_reg,
        **{k: sorted(v, key=lambda e: e["name"]) for k, v in doc.items()},
    }
    if fleet_template:
        out["fleetTemplate"] = fleet_template
    return validate(omit_public_akaunting(base_reg, out))


def parse_expected_services(raw):
    text = (raw or "").strip()
    if not text:
        return []
    if text.startswith("{"):
        try:
            doc = json.loads(text)
        except json.JSONDecodeError as exc:
            raise SystemExit(f"expected services JSON is invalid: {exc}") from exc
        services = doc.get("service") if isinstance(doc, dict) else None
        if not isinstance(services, list) or not all(
            isinstance(item, str) for item in services
        ):
            raise SystemExit('expected services JSON must be {"service": [<key>, ...]}')
        return services
    return [part for part in re.split(r"[\s,]+", text) if part]


def image_name_for_service(root, key):
    if not SERVICE_KEY.fullmatch(key):
        raise SystemExit(f"invalid service key {key!r}")
    path = Path(root) / "services" / key / "build.yaml"
    if not path.is_file():
        raise SystemExit(f"no build.yaml for service {key}")
    try:
        import yaml
    except ImportError as exc:
        raise SystemExit("require-images needs pyyaml to read build.yaml") from exc
    doc = yaml.safe_load(path.read_text()) or {}
    image = str(doc.get("image") or "")
    if not image:
        raise SystemExit(f"{path}: image is missing")
    return image


def image_names_from_fragments(directory):
    names = set()
    path = Path(directory)
    if not path.is_dir():
        raise SystemExit(f"fragments directory not found: {directory}")
    for frag_path in sorted(path.glob("*.json")):
        frag = json.loads(frag_path.read_text())
        if frag.get("kind") == "images":
            name = (frag.get("entry") or {}).get("name")
            if name:
                names.add(name)
    return names


def image_names_from_manifest(path):
    if not path:
        return set()
    manifest = Path(path)
    if not manifest.exists() or manifest.stat().st_size == 0:
        return set()
    doc = json.loads(manifest.read_text())
    return {entry.get("name") for entry in doc.get("images", []) if entry.get("name")}


def require_images(a):
    """Refuse a signed manifest that would drop an expected image.

    Untouched services (not in --services) keep their previous digest through the
    cumulative merge. An expected service that failed to publish may keep a prior
    digest, except when --require-fresh names that workflow_dispatch service. A
    new expected image with no fragment and no prior digest fails the job.
    """
    services = parse_expected_services(a.services)
    if not services:
        print("no expected services")
        return
    root = a.root or str(ROOT)
    expected = [(svc, image_name_for_service(root, svc)) for svc in services]
    published = image_names_from_fragments(a.fragments)
    prior = image_names_from_manifest(a.base)
    fresh = (a.require_fresh or "").strip()
    if fresh == "all":
        fresh = ""
    if fresh and fresh not in services:
        raise SystemExit(
            f"workflow_dispatch service {fresh} is not in the expected release set"
        )
    errors = []
    fallbacks = []
    for svc, image in expected:
        if image in published:
            continue
        if fresh and svc == fresh:
            errors.append(
                f"workflow_dispatch service {svc} ({image}) did not publish; "
                "refusing to fall back to a prior digest"
            )
            continue
        if image in prior:
            fallbacks.append(f"{svc} ({image})")
            continue
        errors.append(
            f"expected image {image} (service {svc}) failed to publish and has no prior digest"
        )
    if a.merged:
        merged = image_names_from_manifest(a.merged)
        for svc, image in expected:
            if image not in merged:
                errors.append(
                    f"signed manifest would omit expected image {image} (service {svc})"
                )
    if fallbacks:
        print("keeping prior digest for: " + ", ".join(fallbacks))
    if errors:
        raise SystemExit("release manifest incomplete:\n  " + "\n  ".join(errors))
    print("expected images present: " + ", ".join(image for _, image in expected))


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    ib = sub.add_parser("is-blocked")
    ib.add_argument("--kind", required=True, choices=("chart", "image"))
    ib.add_argument("--name", required=True)
    ib.add_argument("--registry", required=True)
    ft = sub.add_parser("fleet-template")
    ft.add_argument("--digest", required=True)
    ft.add_argument("--registry", required=True)
    ft.add_argument("--version", required=True)
    ft.add_argument("--commit", default="")
    ft.add_argument("--refs", default="")
    for kind in ("image", "chart", "pack"):
        p = sub.add_parser(kind)
        p.add_argument("--name", required=True)
        p.add_argument("--digest", required=True)
        p.add_argument("--registry", required=True)
        p.add_argument("--refs", required=True)
        if kind == "image":
            p.add_argument("--tag", default="")
            p.add_argument("--service", default="")
            p.add_argument("--commit", default="")
        else:
            p.add_argument("--version", required=True)
        if kind == "pack":
            p.add_argument("--commit", required=True)
    m = sub.add_parser("merge")
    m.add_argument("--version", required=True)
    m.add_argument("--registry", required=True)
    m.add_argument("--base", default="")
    m.add_argument("fragments", nargs="*")
    v = sub.add_parser("validate")
    v.add_argument("--require-jsonschema", action="store_true")
    v.add_argument("file")
    req = sub.add_parser("require-images")
    req.add_argument("--fragments", required=True)
    req.add_argument("--services", required=True)
    req.add_argument("--base", default="")
    req.add_argument("--merged", default="")
    req.add_argument("--require-fresh", default="")
    req.add_argument("--root", default="")
    a = ap.parse_args(argv)
    if a.cmd == "is-blocked":
        print(
            "true"
            if public_ghcr(a.registry) and blocked_public_artifact(a.kind, a.name)
            else "false"
        )
        return
    if a.cmd == "require-images":
        require_images(a)
        return
    if a.cmd == "fleet-template":
        out = fleet_template_fragment(a)
    elif a.cmd in ("image", "chart", "pack"):
        out = fragment(a.cmd, a)
    elif a.cmd == "merge":
        out = merge(a)
    else:
        out = validate(
            json.loads(Path(a.file).read_text()),
            require_jsonschema=a.require_jsonschema,
        )
    print(json.dumps(out, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
