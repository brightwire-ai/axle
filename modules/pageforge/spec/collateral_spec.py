"""collateral-spec.v1: validation and the structure-only lock hash.

PageForge 2.0 PRD (docs/prd/pageforge-2-prd.md) sections 4.2 and 3 step 6:
a brochure is typed blocks (YAML/JSON shape, Markdown text fields). The
schema rejects unknown blocks, raw HTML, JSX/expressions, imports, and
arbitrary colors. The lock hash covers declared structure only —
template_version, region ids and kinds, declared boxes or constraints,
and diagram topology, canonically serialized. It never hashes measured
sizes, flow-resolved positions, copy, or timestamps.

Stdlib only (json, hashlib, re) so the tests run in any CI image.
"""

from __future__ import annotations

import hashlib
import json
import re

SPEC_VERSION = "collateral-spec.v1"

REGION_KINDS = frozenset(
    [
        "entry",
        "support",
        "proof",
        "diagram",
        "ask",
        "stat",
        "quote",
        "figure",
        "cta",
        "table",
    ]
)

# Markdown text fields may not smuggle executable or styling constructs.
_FORBIDDEN_TEXT = [
    (re.compile(r"<\s*/?\s*[a-zA-Z][^>]*>"), "raw HTML tag"),
    (re.compile(r"\{[^}]*\}"), "JSX/template expression"),
    (re.compile(r"^\s*import\s+", re.MULTILINE), "import statement"),
    (re.compile(r"^\s*export\s+", re.MULTILINE), "export statement"),
    (re.compile(r"#[0-9a-fA-F]{3,8}\b"), "hex color"),
    (re.compile(r"\bstyle\s*="), "style attribute"),
]

_TOP_KEYS = frozenset(
    [
        "spec",
        "asset",
        "template",
        "template_version",
        "pages",
        "claims_source",
        "external",
        "regions",
        "diagram",
    ]
)
_REGION_KEYS = frozenset(["id", "kind", "box", "text", "placeholder", "source"])
_BOX_KEYS = frozenset(["x", "y", "w", "h", "page"])
_DIAGRAM_KEYS = frozenset(["nodes", "edges"])
_EDGE_KEYS = frozenset(["from", "to", "label"])

_ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,63}$")


class SpecError(ValueError):
    """A spec failed validation. str(err) names every finding."""

    def __init__(self, findings):
        self.findings = list(findings)
        super().__init__("; ".join(self.findings))


def _check_text(findings, path, value):
    for rx, label in _FORBIDDEN_TEXT:
        if rx.search(value):
            findings.append(f"{path}: {label} is not allowed")


def validate(spec):
    """Validate a parsed collateral spec dict. Raises SpecError on any finding."""
    findings = []
    if not isinstance(spec, dict):
        raise SpecError(["spec must be a mapping"])
    unknown = set(spec) - _TOP_KEYS
    if unknown:
        findings.append(f"unknown top-level keys: {sorted(unknown)}")
    if spec.get("spec") != SPEC_VERSION:
        findings.append(f"spec must be '{SPEC_VERSION}'")
    if spec.get("asset") != "brochure":
        findings.append("asset must be 'brochure' (v1 has one family)")
    if not isinstance(spec.get("template"), str) or not spec.get("template"):
        findings.append("template is required (string id)")
    if not isinstance(spec.get("template_version"), str) or not spec.get(
        "template_version"
    ):
        findings.append("template_version is required (string)")
    if spec.get("pages") != 2:
        findings.append("pages must be 2 for brochure/spread")

    regions = spec.get("regions")
    if not isinstance(regions, list) or not regions:
        findings.append("regions must be a non-empty list")
        regions = []
    seen_ids = set()
    for i, region in enumerate(regions):
        path = f"regions[{i}]"
        if not isinstance(region, dict):
            findings.append(f"{path}: must be a mapping")
            continue
        unknown = set(region) - _REGION_KEYS
        if unknown:
            findings.append(f"{path}: unknown keys: {sorted(unknown)}")
        rid = region.get("id")
        if not isinstance(rid, str) or not _ID_RE.match(rid):
            findings.append(f"{path}: id must match {_ID_RE.pattern}")
        elif rid in seen_ids:
            findings.append(f"{path}: duplicate region id '{rid}'")
        else:
            seen_ids.add(rid)
        if region.get("kind") not in REGION_KINDS:
            findings.append(f"{path}: kind must be one of {sorted(REGION_KINDS)}")
        box = region.get("box")
        if not isinstance(box, dict) or set(box) != _BOX_KEYS:
            findings.append(f"{path}: box must declare exactly {sorted(_BOX_KEYS)}")
        else:
            for key in ("x", "y", "w", "h"):
                if not isinstance(box[key], (int, float)) or isinstance(box[key], bool):
                    findings.append(f"{path}.box.{key}: must be a number (mm)")
            if box.get("page") not in (1, 2):
                findings.append(f"{path}.box.page: must be 1 or 2")
        text = region.get("text", "")
        if not isinstance(text, str):
            findings.append(f"{path}.text: must be a Markdown string")
        else:
            _check_text(findings, f"{path}.text", text)
        if not isinstance(region.get("placeholder", False), bool):
            findings.append(f"{path}.placeholder: must be a boolean")
        # Wireframe law (PRD section 3 step 2): placeholder specs carry no claims.
        if (
            region.get("kind") in ("stat", "quote")
            and region.get("placeholder") is not True
        ):
            if not region.get("source"):
                findings.append(
                    f"{path}: a non-placeholder {region.get('kind')} needs a source"
                )

    diagram = spec.get("diagram")
    if diagram is not None:
        if not isinstance(diagram, dict) or set(diagram) - _DIAGRAM_KEYS:
            findings.append("diagram: must declare only nodes and edges")
        else:
            nodes = diagram.get("nodes")
            if not isinstance(nodes, list) or not all(
                isinstance(n, str) and _ID_RE.match(n) for n in nodes
            ):
                findings.append("diagram.nodes: must be a list of ids")
                nodes = []
            for j, edge in enumerate(diagram.get("edges") or []):
                path = f"diagram.edges[{j}]"
                if (
                    not isinstance(edge, dict)
                    or set(edge) - _EDGE_KEYS
                    or not {"from", "to"} <= set(edge)
                ):
                    findings.append(
                        f"{path}: must declare from and to (optional label)"
                    )
                    continue
                for end in ("from", "to"):
                    if edge[end] not in nodes:
                        findings.append(
                            f"{path}.{end}: '{edge[end]}' is not a declared node"
                        )
                label = edge.get("label", "")
                if not isinstance(label, str):
                    findings.append(f"{path}.label: must be a string")
                else:
                    _check_text(findings, f"{path}.label", label)

    if findings:
        raise SpecError(findings)
    return spec


def structure_hash(spec):
    """The structure-only lock hash (PRD section 3 step 6).

    Covers template id + version, region ids/kinds/declared boxes, and
    diagram topology. Copy, placeholder flags, claims sources, labels'
    text and anything measured are excluded on purpose: pouring copy in
    must keep the hash; changing topology or a declared box must change it.
    """
    structure = {
        "spec": spec["spec"],
        "template": spec["template"],
        "template_version": spec["template_version"],
        "pages": spec["pages"],
        "regions": sorted(
            (
                {
                    "id": r["id"],
                    "kind": r["kind"],
                    "box": {k: r["box"][k] for k in sorted(_BOX_KEYS)},
                }
                for r in spec["regions"]
            ),
            key=lambda r: r["id"],
        ),
        "topology": {
            "nodes": sorted((spec.get("diagram") or {}).get("nodes", [])),
            "edges": sorted(
                (
                    {"from": e["from"], "to": e["to"]}
                    for e in (spec.get("diagram") or {}).get("edges", [])
                ),
                key=lambda e: (e["from"], e["to"]),
            ),
        },
    }
    canon = json.dumps(structure, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()
