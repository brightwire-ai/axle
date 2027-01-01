#!/usr/bin/env python3
r"""new-fleet.py <path> --inputs fleet-inputs.json --answers install.yaml --release <version> [--pins <file>]
                [--template <dir>] [--check] [--new-spokes] [--new-spoke <slug>]

Render (or re-render) an Azure fleet repository from the versioned fleet template (plan unit A16, PRD F18):

  <path>        the fleet checkout to write; created when missing. An existing checkout keeps everything outside
                the generated blocks (fleetlib/blocks.py), so day-two output changes are a diff, not a rewrite.
  --inputs      `terraform output -json` of terraform/azure/envs/_template (unknown or missing outputs are refused)
  --answers     the install answers (schemas/fleet-install-answers.v1.json; YAML or JSON)
  --release     the Axle release the fleet runs (vX.Y.Z, 0.0.0-dev.<ts> or main); must equal the answers' release
  --pins        the pins file of tools/release/import-release.sh <release> <acr>; default: the release-pins.yaml a
                released template carries (registry @ACR@ = this installation's acr_login_server)
  --template    the fleet template directory (default: fleet-template/ next to tools/, or an unpacked
                axle-fleet-template:<version> artifact)
  --check       write nothing; exit 1 when a run would change any file (CI and the no-op proof)
  --new-spokes  mark this render as creating a new fleet, so every Teams spoke
                whose values file is missing receives the open DM and group
                defaults. Without this flag the generator never infers that a
                spoke is new.
  --new-spoke   mark one spoke slug as newly added to an existing fleet. Repeat
                for each new slug. Only those slugs can receive the open
                defaults, and only when their values file is missing. Existing
                spokes stay restricted. Do not combine with --new-spokes.

Template-owned paths (.axle-fleet.yaml `owned`) are rewritten on every run; every other file is seeded once and
afterwards only its generated blocks change. python3 stdlib only.
"""

from __future__ import annotations

import argparse
import difflib
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetlib import blocks, render, vendor, yamlio  # noqa: E402
from fleetlib.drift import scrub_json_text, scrub_yaml_text  # noqa: E402
from fleetlib.inputs import InputError, load_answers, load_outputs, load_pins  # noqa: E402
from fleetlib.safeio import PathError, write_text  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SKIP_DIRS = {"_spoke", "__pycache__", ".git"}
SKIP_FILES = {"release-pins.yaml"}


def glob_re(glob: str) -> re.Pattern[str]:
    out, i = [], 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif glob.startswith("**", i):
            out.append(".*")
            i += 2
        elif glob[i] == "*":
            out.append("[^/]*")
            i += 1
        else:
            out.append(re.escape(glob[i]))
            i += 1
    return re.compile("^" + "".join(out) + "$")


def find_template(arg: str | None) -> str:
    for cand in (
        [arg]
        if arg
        else [
            os.path.join(HERE, "..", "..", "fleet-template"),
            os.path.join(HERE, "..", "fleet-template"),
        ]
    ):
        if cand and os.path.isfile(os.path.join(cand, ".axle-fleet.yaml")):
            return os.path.abspath(cand)
    sys.exit(
        f"new-fleet: no fleet template at {arg or 'fleet-template/'} (a directory with .axle-fleet.yaml)"
    )


def find_schema(template: str) -> str:
    for cand in (
        os.path.join(template, "..", "schemas"),
        os.path.join(HERE, "..", "..", "schemas"),
    ):
        p = os.path.join(cand, "fleet-install-answers.v1.json")
        if os.path.isfile(p):
            return os.path.abspath(p)
    sys.exit(
        "new-fleet: schemas/fleet-install-answers.v1.json not found next to the template"
    )


def template_files(template: str) -> list[str]:
    out = []
    for root, dirs, files in os.walk(template):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for f in sorted(files):
            rel = os.path.relpath(os.path.join(root, f), template)
            if rel in SKIP_FILES or f.endswith(".pyc"):
                continue
            out.append(rel)
    return out


def fleet_owned(path: str) -> dict:
    """Top-level values of a fleet file outside its generated blocks (what the fleet owns), {} when absent or unreadable."""
    text = read(path)
    if not text:
        return {}
    try:
        lines = text.split("\n")
        for _, begin, end, _ in reversed(blocks.parse(text, path)):
            del lines[begin : end + 1]
        return yamlio.loads("\n".join(lines)) or {}
    except (blocks.BlockError, yamlio.YamlError):
        return {}


def fleet_block(path: str, bid: str) -> dict:
    """The mapping inside one generated block, {} when the file or the block is absent.

    A malformed block marker or a block body that does not parse as a mapping raises
    InputError. Rendering past it would replace operator-owned fields the generator
    could not read.
    """
    text = read(path)
    if not text:
        return {}
    try:
        body = blocks.body_of(text, bid, path)
    except blocks.BlockError as exc:
        raise InputError(str(exc)) from exc
    if body is None or not body.strip():
        return {}
    try:
        data = yamlio.loads(body)
    except yamlio.YamlError as exc:
        raise InputError(f"{path}: block {bid} could not be read ({exc})") from exc
    if not isinstance(data, dict):
        raise InputError(f"{path}: block {bid} is not a mapping")
    return data


def read(path: str) -> str | None:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError:
        return None


def dump_blocks(data: dict[str, object]) -> dict[str, str]:
    # None renders an empty block (a nested list block with nothing to add, e.g. egress-allowlist.yaml teams)
    return {bid: "" if v is None else yamlio.dumps(v) for bid, v in data.items()}


def plan(c: render.Ctx, template: str) -> dict[str, dict[str, object]]:
    """relative path -> {block id: data} for every generated block except .axle-fleet.yaml's."""
    p = dict(render.bootstrap_applications(c))
    p.update(
        {
            "bootstrap/external-site-tls-credential.yaml": {
                "credential": render.external_site_tls_credential(c)
            },
            "bootstrap/values/axle-argocd-bootstrap.yaml": {
                "install": render.argocd_bootstrap_values(c)
            },
            "bootstrap/values/argocd-overrides.yaml": {
                "install": render.argocd_overrides(c)
            },
            "bootstrap/values/axle-platform.yaml": {
                "install": render.platform_values(c)
            },
            "bootstrap/values/external-secrets.yaml": {
                "install": render.external_secrets_values(c)
            },
            "bootstrap/values/keycloak.yaml": {"install": render.keycloak_values(c)},
            "bootstrap/values/llm-proxy.yaml": {"install": render.llm_proxy_values(c)},
            "bootstrap/values/hub-boards.yaml": {
                "install": render.hub_boards_values(c)
            },
            "hub/values.yaml": {"install": render.hub_values(c)},
            "hub/agents-values.yaml": {"install": render.hub_agents_values(c)},
            "hub/pulse-values.yaml": {"install": render.hub_pulse_values(c)},
            "hub/graph-permissions.yaml": {"install": render.hub_graph_permissions(c)},
            "llm/models.yaml": {"install": render.models_values(c)},
            "policies/model-allowlist.yaml": {"install": render.model_allowlist(c)},
            "policies/merge-classes.yaml": {"classes": render.merge_classes(c)},
            "policies/delegation.yaml": {"pulls": render.delegation_pulls(c)},
            "versions.yaml": {"pins": render.versions(c)},
            "roster.yaml": {"roster": render.roster(c)},
        }
    )
    for t in c.tenants:
        d = f"spokes/{t['slug']}"
        p[f"{d}/values.yaml"] = {"install": render.spoke_values(c, t)}
        p[f"{d}/modules.yaml"] = {"modules": render.spoke_modules(c, t)}
        p[f"{d}/pulse-values.yaml"] = {"install": render.spoke_pulse_values(c, t)}
        p[f"{d}/graph-permissions.yaml"] = {
            "install": render.spoke_graph_permissions(c, t)
        }
        p[f"{d}/egress-allowlist.yaml"] = {"teams": render.spoke_egress_teams(c, t)}
    return p


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("path")
    ap.add_argument("--inputs", required=True)
    ap.add_argument("--answers", required=True)
    ap.add_argument("--release", required=True)
    ap.add_argument("--pins")
    ap.add_argument("--template")
    ap.add_argument("--check", action="store_true")
    ap.add_argument(
        "--new-spokes",
        action="store_true",
        help="mark this render as creating a new fleet (spoke-creation path)",
    )
    ap.add_argument(
        "--new-spoke",
        action="append",
        default=[],
        dest="new_spoke",
        metavar="SLUG",
        help="mark one spoke as newly added to an existing fleet",
    )
    a = ap.parse_args(argv)

    template = find_template(a.template)
    tmeta = yamlio.load_file(os.path.join(template, ".axle-fleet.yaml"))
    owned = [glob_re(g) for g in tmeta.get("owned") or []]
    try:
        outputs = load_outputs(a.inputs)
        answers = load_answers(a.answers, find_schema(template))
        if answers["release"] != a.release:
            raise InputError(
                f"--release {a.release} differs from the answers' release {answers['release']}"
            )
        pins_path = a.pins or os.path.join(template, "release-pins.yaml")
        if not os.path.isfile(pins_path):
            raise InputError(
                "no pins: pass --pins <file> from tools/release/import-release.sh "
                f"{a.release} {outputs['acr_login_server']} (this template carries no release-pins.yaml)"
            )
        pins = load_pins(pins_path, outputs["acr_login_server"])
        c = render.Ctx(
            outputs,
            answers,
            pins,
            a.release,
            str((tmeta.get("template") or {}).get("version")),
        )
        fleet_root = os.path.abspath(a.path)
        hub_values = os.path.join(fleet_root, "hub/values.yaml")
        boards_values = os.path.join(fleet_root, "bootstrap/values/hub-boards.yaml")
        c.hub_owned = fleet_owned(hub_values)
        c.hub_block = fleet_block(hub_values, "install")
        c.boards_owned = fleet_owned(boards_values)
        c.boards_block = fleet_block(boards_values, "install")
        c.spoke_blocks = {}
        c.spoke_files = set()
        named_new = list(a.new_spoke or [])
        if a.new_spokes and named_new:
            raise InputError(
                "pass either --new-spokes for a new fleet or --new-spoke <slug> "
                "when adding a spoke, not both"
            )
        known = {t["slug"] for t in c.tenants}
        unknown = [slug for slug in named_new if slug not in known]
        if unknown:
            raise InputError(
                "--new-spoke names a slug that is not in the answers' tenants: "
                + ", ".join(unknown)
            )
        c.new_spokes = bool(a.new_spokes) or bool(named_new)
        c.new_spoke_slugs = None if a.new_spokes else set(named_new)
        for t in c.tenants:
            spoke_values = os.path.join(fleet_root, f"spokes/{t['slug']}/values.yaml")
            if os.path.isfile(spoke_values):
                c.spoke_files.add(t["slug"])
            c.spoke_blocks[t["slug"]] = fleet_block(spoke_values, "install")
        generated = plan(c, template)
    except InputError as e:
        print(f"new-fleet: {e}", file=sys.stderr)
        return 2

    dest = os.path.abspath(a.path)
    meta_now = read(os.path.join(dest, ".axle-fleet.yaml"))
    previously = set()
    if meta_now:
        prior = (yamlio.loads(meta_now) or {}).get("generated") or {}
        previously = set(prior.get("blocks") or [])
    subs = render.placeholders(c)

    files: dict[str, tuple[str, dict[str, str]]] = {}  # rel -> (skeleton, blocks)
    for rel in template_files(template):
        files[rel] = (
            blocks.substitute(read(os.path.join(template, rel)), subs),
            dump_blocks(generated.get(rel, {})),
        )
    for t in c.tenants:
        tsubs = {**subs, "TENANT_SLUG": t["slug"]}
        for f in sorted(os.listdir(os.path.join(template, "_spoke"))):
            if f.endswith(".yaml"):
                rel = f"spokes/{t['slug']}/{f}"
                files[rel] = (
                    blocks.substitute(read(os.path.join(template, "_spoke", f)), tsubs),
                    dump_blocks(generated.get(rel, {})),
                )
    try:
        for rel, src in vendor.files(os.path.dirname(template)).items():
            files[f"{vendor.PREFIX}/{rel}"] = (read(src), {})
    except FileNotFoundError as e:
        print(f"new-fleet: {e}", file=sys.stderr)
        return 2
    missing = sorted(set(generated) - set(files))
    if missing:
        print(
            f"new-fleet: the template has no file for {', '.join(missing)}",
            file=sys.stderr,
        )
        return 2

    results: dict[str, str] = {}
    notes: list[str] = []
    rendered_blocks: list[str] = []
    try:
        for rel, (skeleton, blk) in sorted(files.items()):
            if rel == ".axle-fleet.yaml":
                continue
            current = read(os.path.join(dest, rel))
            if rel.startswith(vendor.PREFIX + "/"):
                text = skeleton  # vendored verbatim: no placeholders, no blocks
            elif any(r.match(rel) for r in owned):
                text, _ = blocks.fill(skeleton, blk, rel)
            else:
                prev = {
                    b.split("#", 1)[1] for b in previously if b.startswith(rel + "#")
                }
                text, n = blocks.merge(current, skeleton, blk, rel, prev)
                notes.extend(n)
            filled = {bid for bid, _, _, _ in blocks.parse(text, rel)} & set(blk)
            rendered_blocks.extend(f"{rel}#{bid}" for bid in sorted(filled))
            results[rel] = text
        skeleton, _ = files[".axle-fleet.yaml"]
        # Keep the history of adopted blocks: dropping their ids would make the
        # following run treat them as new and append duplicate YAML keys.
        meta = render.fleet_meta(
            c,
            render.input_hashes(outputs, answers, pins),
            sorted(previously | set(rendered_blocks)),
        )
        text, n = blocks.merge(
            meta_now,
            skeleton,
            dump_blocks({"generated": meta}),
            ".axle-fleet.yaml",
            {"generated"},
        )
        notes.extend(n)
        results[".axle-fleet.yaml"] = text
    except blocks.BlockError as e:
        print(f"new-fleet: {e}", file=sys.stderr)
        return 2

    # Hub admin policy placeholders the answers can fill. An edited line (not the template value) is left
    # alone. Deprecated identity.assistant_principal is never derived or added; service-client hubs omit it
    # (axle-responder-<harness>, HK-D7 v0.3 / HK-D8), and a legacy fleet's existing line is left alone.
    policy = results.get("policies/hub-admin.yaml")
    if policy is not None:
        email = c.admin_emails[0] if c.admin_emails else ""
        results["policies/hub-admin.yaml"] = render.fill_hub_admin_policy(
            policy, chat=c.chat, admin_email=email
        )

    # Plan unit A1c: every tenant an MCP server serves needs that server's grant on the tenant vault (Terraform).
    try:
        hub = yamlio.loads(results["hub/values.yaml"]) or {}
    except yamlio.YamlError as e:
        hub = None
        notes.append(
            f"hub/values.yaml is not readable here ({e}); check its mcp.servers tenants against the Terraform "
            "output mcp_server_tenants by hand"
        )
    if hub is not None:
        errors, n = render.mcp_tenant_grants(
            hub, outputs.get("mcp_server_tenants") or {}, c.slugs
        )
        notes.extend(n)
        notes.extend(render.mcp_module_notes(c))
        spoke_modules_by_slug = {}
        spoke_values_by_slug = {}
        for slug in c.slugs:
            m_text = results.get(f"spokes/{slug}/modules.yaml")
            v_text = results.get(f"spokes/{slug}/values.yaml")
            if m_text is not None:
                try:
                    spoke_modules_by_slug[slug] = (yamlio.loads(m_text) or {}).get(
                        "modules"
                    ) or []
                except yamlio.YamlError:
                    spoke_modules_by_slug[slug] = []
            if v_text is not None:
                try:
                    spoke_values_by_slug[slug] = yamlio.loads(v_text) or {}
                except yamlio.YamlError:
                    spoke_values_by_slug[slug] = {}
        errors.extend(
            render.validate_planka_client_coverage(
                hub, spoke_modules_by_slug, spoke_values_by_slug
            )
        )
        if errors:
            for e in errors:
                print(f"new-fleet: {e}", file=sys.stderr)
            return 2

    if os.path.isdir(os.path.join(dest, "spokes")):
        for slug in sorted(os.listdir(os.path.join(dest, "spokes"))):
            if (
                os.path.isdir(os.path.join(dest, "spokes", slug))
                and slug not in c.slugs
            ):
                notes.append(
                    f"spokes/{slug}/ is not in the answers' tenants; left as it is (decommissioning a tenant is a "
                    "runbook step)"
                )

    # Record the render inputs so a later adopt can ask this release's generator what it would
    # write. Secret values and secret-like answers are dropped; names and non-secret inputs stay.
    inputs_text = read(a.inputs)
    answers_text = read(a.answers)
    if inputs_text is None or answers_text is None:
        print("new-fleet: re-render inputs could not be read back", file=sys.stderr)
        return 2
    results[".axle-replay/inputs.json"] = scrub_json_text(inputs_text)
    ext = os.path.splitext(a.answers)[1].lower()
    if ext not in {".yaml", ".yml", ".json"}:
        ext = ".yaml"
    scrubbed_answers = (
        scrub_json_text(answers_text)
        if ext == ".json"
        else scrub_yaml_text(answers_text)
    )
    results[f".axle-replay/answers{ext}"] = scrubbed_answers

    changed = []
    for rel, text in sorted(results.items()):
        if read(os.path.join(dest, rel)) != text:
            changed.append(rel)
    for n in notes:
        print(f"note: {n}")
    if a.check:
        for rel in changed:
            before = read(os.path.join(dest, rel)) or ""
            sys.stdout.writelines(
                difflib.unified_diff(
                    before.splitlines(True),
                    results[rel].splitlines(True),
                    f"a/{rel}",
                    f"b/{rel}",
                    n=1,
                )
            )
        print(
            f"new-fleet --check: {len(changed)} file(s) would change"
            if changed
            else "new-fleet --check: no change"
        )
        return 1 if changed else 0
    for rel in changed:
        path = os.path.join(dest, rel)
        try:
            write_text(dest, path, results[rel])
        except PathError as e:
            print(f"new-fleet: {e}", file=sys.stderr)
            return 2
        if rel.endswith((".sh", ".py", ".mjs")) and (
            rel.startswith("tools/") or rel.startswith("ci/")
        ):
            os.chmod(path, 0o755)
    print(
        f"new-fleet: {dest}: {len(changed)} file(s) written, {len(results) - len(changed)} unchanged; release {a.release}, "
        f"{len(c.slugs)} tenant(s), edge {c.edge}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
