#!/usr/bin/env python3
r"""block-drift.py <fleet> --pins <file> --release <version> [--apply]

Compare a fleet's generated blocks with the blocks the adopted release's generator would write.
Print a report (block names and a redacted diff). With --apply, rewrite a drifted block only when
every secret or input that block newly assumes is present. A missing secret is named and the block
is left unchanged. python3 stdlib only; Key Vault checks use `az` and never print a secret value.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fleetlib import blocks, drift, yamlio  # noqa: E402
from fleetlib.safeio import PathError, write_text, write_text_nofollow  # noqa: E402

REF = re.compile(
    r"^(?P<repo>[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+)@(?P<digest>sha256:[0-9a-f]{64})$"
)
SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def _semver(value: object) -> tuple[int, int, int] | None:
    match = SEMVER.match(str(value).strip())
    return tuple(int(part) for part in match.groups()) if match else None


def _compatible_pack_image(fleet_img: str, pin_img: str) -> bool:
    fleet_match = REF.match(fleet_img)
    if not fleet_match:
        return False
    if pin_img.startswith("@ACR@/"):
        pin_path = pin_img[len("@ACR@/") :].split("@", 1)[0]
        return bool(pin_path) and fleet_match["repo"].endswith("/" + pin_path)
    pin_match = REF.match(pin_img)
    return bool(pin_match) and fleet_match["repo"] == pin_match["repo"]


def keep_newer_fleet_packs(
    fleet: str, pins_path: str, work_dir: str
) -> tuple[str, list[dict[str, str]]]:
    """Return (effective pins path, kept packs) keeping higher fleet semver packs.

    When apply-pins.py --keep-newer-packs leaves a pack above the release pin in
    versions.yaml, rendering desired blocks from raw release.pins.yaml would
    silently downgrade versions.yaml, hub/agents-values.yaml, and spoke values.
    """
    versions_path = os.path.join(fleet, "versions.yaml")
    if not os.path.isfile(versions_path):
        return pins_path, []
    try:
        fleet_doc = yamlio.load_file(versions_path) or {}
    except (OSError, yamlio.YamlError) as exc:
        raise drift.DriftError(drift.redact(f"versions.yaml: {exc}")) from exc
    fleet_packs = fleet_doc.get("packs") if isinstance(fleet_doc, dict) else None
    if not isinstance(fleet_packs, dict) or not fleet_packs:
        return pins_path, []
    try:
        pins_doc = yamlio.load_file(pins_path) or {}
    except (OSError, yamlio.YamlError) as exc:
        raise drift.DriftError(drift.redact(f"{pins_path}: {exc}")) from exc
    pin_packs = pins_doc.get("packs") if isinstance(pins_doc, dict) else None
    if not isinstance(pin_packs, dict) or not pin_packs:
        return pins_path, []
    kept: list[dict[str, str]] = []
    for name, pin_entry in pin_packs.items():
        fleet_entry = fleet_packs.get(name)
        if not isinstance(pin_entry, dict) or not isinstance(fleet_entry, dict):
            continue
        fleet_ver_raw = fleet_entry.get("version")
        pin_ver_raw = pin_entry.get("version")
        fleet_ver = _semver(fleet_ver_raw)
        pin_ver = _semver(pin_ver_raw)
        if not fleet_ver or not pin_ver or fleet_ver <= pin_ver:
            continue
        fleet_img = str(fleet_entry.get("image") or "").strip()
        pin_img = str(pin_entry.get("image") or "").strip()
        if not _compatible_pack_image(fleet_img, pin_img):
            continue
        pin_packs[name] = {"version": str(fleet_ver_raw), "image": fleet_img}
        kept.append(
            {"name": str(name), "kept": str(fleet_ver_raw), "release": str(pin_ver_raw)}
        )
    if not kept:
        return pins_path, []
    effective_path = os.path.join(work_dir, "pins.yaml")
    with open(effective_path, "w", encoding="utf-8") as handle:
        handle.write(yamlio.dumps(pins_doc))
    return effective_path, kept


def generator_root(explicit: str | None) -> str | None:
    if explicit:
        root = os.path.abspath(explicit)
    else:
        root = os.path.abspath(
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
        )
    template = os.path.join(root, "fleet-template", ".axle-fleet.yaml")
    script = os.path.join(root, "tools", "fleet", "new-fleet.py")
    if os.path.isfile(template) and os.path.isfile(script):
        return root
    return None


def seed_preserved_values(fleet: str, dest: str) -> None:
    """Copy fleet values the desired render must see as already present.

    Drift renders into an empty directory. Seeding these files lets that render
    keep bindings and write switches the way a re-render of the fleet does.
    A file with no install block is left unseeded (an adopted block stays adopted).
    Spoke values that still have an install block are seeded so a re-render can
    keep access keys already in that block. A markerless spoke file is not
    copied: the generator would append a second install block and duplicate
    keys. The generator itself does not emit open Teams defaults unless the
    caller passes --new-spokes, so an older drift tool that seeds no spoke
    files still cannot widen an existing spoke. A malformed block marker raises
    DriftError fail-closed so drift never ignores or overwrites operator settings.
    """
    rels = ["hub/values.yaml", "bootstrap/values/hub-boards.yaml"]
    spokes = os.path.join(fleet, "spokes")
    if os.path.isdir(spokes):
        for slug in sorted(os.listdir(spokes)):
            rel = f"spokes/{slug}/values.yaml"
            if os.path.isfile(os.path.join(fleet, rel)):
                rels.append(rel)
    for rel in rels:
        src = os.path.join(fleet, rel)
        if not os.path.isfile(src):
            continue
        with open(src, encoding="utf-8") as handle:
            text = handle.read()
        try:
            found = blocks.parse(text, rel)
        except blocks.BlockError as exc:
            raise drift.DriftError(drift.redact(str(exc))) from exc
        if not any(bid == "install" for bid, *_rest in found):
            continue
        target = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        write_text_nofollow(target, text)


def render_desired(
    root: str,
    dest: str,
    inputs: str,
    answers: str,
    pins: str,
    release: str,
    fleet: str | None = None,
) -> None:
    if fleet:
        seed_preserved_values(fleet, dest)
    script = os.path.join(root, "tools", "fleet", "new-fleet.py")
    template = os.path.join(root, "fleet-template")
    proc = subprocess.run(
        [
            sys.executable,
            script,
            dest,
            "--inputs",
            inputs,
            "--answers",
            answers,
            "--pins",
            pins,
            "--release",
            release,
            "--template",
            template,
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        detail = drift.redact(
            (proc.stderr or proc.stdout or "generator failed").strip()
        )
        raise drift.DriftError(detail)


def vault_has(vault: str, names: set[str]) -> tuple[set[str], bool]:
    """(logical names that exist, whether every check ran). Never reads the secret value."""
    if not names:
        return set(), True
    if not vault:
        return set(), False
    present: set[str] = set()
    for logical in sorted(names):
        try:
            proc = subprocess.run(
                [
                    "az",
                    "keyvault",
                    "secret",
                    "show",
                    "--vault-name",
                    vault,
                    "--name",
                    drift.kv_secret_name(logical),
                    "--query",
                    "id",
                    "-o",
                    "tsv",
                ],
                capture_output=True,
                text=True,
            )
        except FileNotFoundError:
            return set(), False
        if proc.returncode == 0:
            present.add(logical)
            continue
        err = proc.stderr or ""
        missing = proc.returncode == 3 or any(
            token in err
            for token in ("SecretNotFound", "ResourceNotFound", "not found")
        )
        if not missing:
            return set(), False
    return present, True


def write_fleet_report(fleet: str, text: str, keep: bool) -> None:
    path = os.path.join(fleet, ".axle-replay", "block-drift.md")
    if not keep:
        if os.path.isfile(path):
            os.remove(path)
        return
    write_text(fleet, path, text if text.endswith("\n") else text + "\n")


def emit(path: str | None, text: str) -> None:
    if path:
        write_text_nofollow(path, text if text.endswith("\n") else text + "\n")
    sys.stdout.write(text if text.endswith("\n") else text + "\n")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("fleet")
    ap.add_argument("--pins", required=True)
    ap.add_argument("--release", required=True)
    ap.add_argument("--inputs")
    ap.add_argument("--answers")
    ap.add_argument("--generator", default=os.environ.get("ADOPT_GENERATOR"))
    ap.add_argument("--report")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument(
        "--present",
        default="",
        help="comma-separated logical secret names known to exist (tests)",
    )
    ap.add_argument(
        "--no-vault",
        action="store_true",
        help="do not call az; --present is the whole inventory",
    )
    args = ap.parse_args(argv)
    fleet = os.path.abspath(args.fleet)
    replay_inputs, replay_answers = drift.replay_paths(fleet)
    inputs = args.inputs or replay_inputs
    answers = args.answers or replay_answers
    if (
        not inputs
        or not answers
        or not os.path.isfile(inputs)
        or not os.path.isfile(answers)
    ):
        emit(args.report, drift.missing_inputs_report())
        return 0
    root = generator_root(args.generator)
    if root is None:
        emit(args.report, drift.missing_generator_report())
        return 0

    work = tempfile.mkdtemp(prefix="axle-block-drift-")
    try:
        with open(answers, encoding="utf-8") as handle:
            patched = drift.rewrite_release(handle.read(), args.release)
        answers_path = os.path.join(work, "answers.yaml")
        with open(answers_path, "w", encoding="utf-8") as handle:
            handle.write(patched)
        effective_pins, kept_packs = keep_newer_fleet_packs(fleet, args.pins, work)
        dest = os.path.join(work, "desired")
        render_desired(
            root, dest, inputs, answers_path, effective_pins, args.release, fleet
        )
        wanted = drift.secret_delta(fleet, dest)
        declared = {n for n in args.present.split(",") if n}
        if args.no_vault:
            present, verified = declared, True
        else:
            found, verified = vault_has(drift.platform_vault(fleet), wanted)
            present, verified = found | declared, verified
        items = drift.classify(fleet, dest, present, verified)
        if args.apply:
            drift.apply_items(fleet, items)
        text = drift.render_report(
            args.release, items, drift.platform_vault(fleet), present
        )
    except (drift.DriftError, PathError) as exc:
        emit(
            args.report,
            "### Generated-block drift\n\n"
            f"The generator did not run ({exc}). No generated block was applied.\n",
        )
        return 2
    finally:
        shutil.rmtree(work, ignore_errors=True)

    try:
        emit(args.report, text)
        write_fleet_report(fleet, text, keep=bool(items))
    except PathError as exc:
        print(f"block-drift: {exc}", file=sys.stderr)
        return 2
    applied = sum(1 for item in items if item.action == "apply")
    held = sum(1 for item in items if item.action == "hold")
    for item in kept_packs:
        print(
            f"kept-pack: {item['name']} {item['kept']} (release has {item['release']})",
            file=sys.stderr,
        )
    print(
        f"block-drift: release {args.release}: {applied} applied, {held} held, "
        f"{len(items) - applied - held} left in place",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
