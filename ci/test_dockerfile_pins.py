#!/usr/bin/env python3
"""Verify Dockerfile base images and build.yaml image args are digest-pinned and aligned."""

from __future__ import annotations

import re
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIGEST_RE = re.compile(r"^[^@\s]+@sha256:[0-9a-f]{64}$")
ARG_RE = re.compile(
    r"^ARG\s+(?P<name>[A-Za-z_][A-Za-z0-9_]*)(?:=(?P<value>.*))?$",
    re.IGNORECASE,
)
FROM_RE = re.compile(
    r"^FROM\s+(?:--platform=\S+\s+)?(?P<value>\S+)(?:\s+AS\s+(?P<stage>\S+))?",
    re.IGNORECASE,
)
VAR_REF_RE = re.compile(r"^\$\{?(?P<name>[A-Za-z_][A-Za-z0-9_]*)\}?$")
YAML_KV_RE = re.compile(r"^(?P<key>[A-Za-z0-9_]+):\s*(?P<value>.*)$")


def strip_quotes_and_comment(raw: str) -> str:
    """Strip inline YAML/Dockerfile comments and optional matching quotes."""
    val = raw.strip()
    if not val:
        return ""
    if val[0] in ("'", '"'):
        quote = val[0]
        end = val.find(quote, 1)
        if end != -1:
            return val[1:end].strip()
    return val.split("#", 1)[0].strip()


def is_digest_pinned(image_ref: str) -> bool:
    return bool(DIGEST_RE.fullmatch(image_ref))


def iter_dockerfiles(root: Path = ROOT) -> list[Path]:
    files: list[Path] = []
    for base_name in ("services", "modules", "packs"):
        base = root / base_name
        if base.exists():
            files.extend(sorted(base.rglob("Dockerfile*")))
    return [p for p in files if p.is_file() and "node_modules" not in p.parts]


def iter_build_manifests(root: Path = ROOT) -> list[Path]:
    services = root / "services"
    if not services.exists():
        return []
    return [
        p
        for p in sorted(services.rglob("build.yaml"))
        if p.is_file() and "node_modules" not in p.parts
    ]


def iter_dockerfile_instructions(path: Path) -> list[tuple[int, str]]:
    """Return (start_lineno, logical_line) for Dockerfile instructions, joining `\\` continuations."""
    instructions: list[tuple[int, str]] = []
    buf: list[str] = []
    start_lineno = 0

    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        stripped = raw.strip()
        if not buf:
            if not stripped or stripped.startswith("#"):
                continue
            start_lineno = lineno
        elif stripped.startswith("#"):
            # Comments inside a line continuation are ignored by Dockerfile syntax.
            continue

        rstripped = raw.rstrip()
        if rstripped.endswith("\\"):
            buf.append(rstripped[:-1])
        else:
            buf.append(rstripped)
            instructions.append((start_lineno, " ".join(part.strip() for part in buf)))
            buf = []

    if buf:
        instructions.append((start_lineno, " ".join(part.strip() for part in buf)))

    return instructions


def parse_dockerfile(
    path: Path,
) -> tuple[dict[str, tuple[int, str]], set[str], list[str]]:
    """Parse ARG defaults, FROM-referenced ARGs, and unpinned base-image issues."""
    arg_defaults: dict[str, tuple[int, str]] = {}
    from_arg_names: set[str] = set()
    stages: set[str] = set()
    unpinned: list[str] = []

    for lineno, line in iter_dockerfile_instructions(path):
        if m := ARG_RE.match(line):
            name = m.group("name")
            raw_val = m.group("value")
            if raw_val is not None:
                val = strip_quotes_and_comment(raw_val)
                arg_defaults[name] = (lineno, val)
                if name.upper().endswith("IMAGE") and not is_digest_pinned(val):
                    unpinned.append(f"{path}:{lineno}: ARG {name}={val}")
            continue

        if m := FROM_RE.match(line):
            candidate = m.group("value")
            stage = m.group("stage")
            if stage:
                stages.add(stage.lower())

            if candidate.lower() == "scratch" or candidate.lower() in stages:
                continue

            if var_match := VAR_REF_RE.fullmatch(candidate):
                var_name = var_match.group("name")
                from_arg_names.add(var_name)
                if var_name not in arg_defaults:
                    unpinned.append(
                        f"{path}:{lineno}: FROM {candidate} references ARG {var_name} with no pinned default"
                    )
                else:
                    _, val = arg_defaults[var_name]
                    if not var_name.upper().endswith("IMAGE") and not is_digest_pinned(
                        val
                    ):
                        unpinned.append(
                            f"{path}:{lineno}: FROM {candidate} uses unpinned ARG {var_name}={val}"
                        )
            elif not is_digest_pinned(candidate):
                unpinned.append(f"{path}:{lineno}: FROM {candidate}")

    return arg_defaults, from_arg_names, unpinned


def parse_build_manifest(
    path: Path,
) -> tuple[str | None, str | None, dict[str, tuple[int, str]]]:
    """Extract context, dockerfile, and top-level buildArgs from a build.yaml."""
    context: str | None = None
    dockerfile: str | None = None
    build_args: dict[str, tuple[int, str]] = {}
    in_build_args = False

    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue

        if not raw[0].isspace():
            in_build_args = stripped == "buildArgs:"
            if m := YAML_KV_RE.match(stripped):
                key = m.group("key")
                val = strip_quotes_and_comment(m.group("value"))
                if key == "context":
                    context = val
                elif key == "dockerfile":
                    dockerfile = val
            continue

        if in_build_args:
            if m := YAML_KV_RE.match(stripped):
                key = m.group("key")
                val = strip_quotes_and_comment(m.group("value"))
                build_args[key] = (lineno, val)

    return context, dockerfile, build_args


def check_repo_pins(root: Path = ROOT) -> tuple[list[str], list[str]]:
    """Return (unpinned_errors, mismatch_errors) across Dockerfiles and build.yaml."""
    unpinned: list[str] = []
    mismatches: list[str] = []
    dockerfile_args: dict[Path, tuple[dict[str, tuple[int, str]], set[str]]] = {}

    for df in iter_dockerfiles(root):
        args, from_args, df_unpinned = parse_dockerfile(df)
        rel = df.relative_to(root).as_posix()
        dockerfile_args[df.resolve()] = (args, from_args)
        for item in df_unpinned:
            unpinned.append(item.replace(str(df), rel, 1))

    for manifest in iter_build_manifests(root):
        rel = manifest.relative_to(root).as_posix()
        context, dockerfile, build_args = parse_build_manifest(manifest)
        target_df: Path | None = None
        if dockerfile:
            target_df = (root / dockerfile).resolve()
        elif context:
            target_df = (root / context / "Dockerfile").resolve()

        df_args, df_from_args = dockerfile_args.get(target_df, ({}, set()))  # type: ignore[arg-type]

        for arg_name, (lineno, val) in build_args.items():
            is_image_arg = (
                arg_name.upper().endswith("IMAGE") or arg_name in df_from_args
            )
            if not is_image_arg:
                continue
            if not is_digest_pinned(val):
                unpinned.append(f"{rel}:{lineno}: buildArgs.{arg_name}={val}")
            if arg_name in df_args:
                df_lineno, df_val = df_args[arg_name]
                if val != df_val:
                    df_rel = (
                        target_df.relative_to(root.resolve()).as_posix()
                        if target_df is not None
                        else "<unknown>"
                    )
                    mismatches.append(
                        f"{rel}:{lineno} ({arg_name}={val}) != {df_rel}:{df_lineno} ({df_val})"
                    )

    return unpinned, mismatches


class DockerfilePinsTest(unittest.TestCase):
    def test_all_dockerfile_and_build_yaml_base_images_are_pinned_and_aligned(
        self,
    ) -> None:
        unpinned, mismatches = check_repo_pins(ROOT)
        self.assertEqual(unpinned, [], f"Unpinned base image references: {unpinned}")
        self.assertEqual(
            mismatches,
            [],
            f"build.yaml buildArgs do not match Dockerfile ARG defaults: {mismatches}",
        )

    def test_parser_catches_floating_and_mismatched_pins(self) -> None:
        valid_pin = (
            "node:24-bookworm-slim@sha256:"
            "f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f"
        )
        other_pin = (
            "node:24-bookworm-slim@sha256:"
            "0000000000000000000000000000000000000000000000000000000000000000"
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            svc = root / "services" / "demo"
            svc.mkdir(parents=True)
            (svc / "Dockerfile").write_text(
                "\n".join(
                    [
                        "ARG NODE_IMAGE=node:24-bookworm-slim",
                        "ARG BASE=debian:bookworm-slim",
                        "FROM ${NODE_IMAGE} AS build",
                        "FROM ${BASE} AS tools",
                        "FROM build AS runtime",
                        "RUN python3 -c '\\",
                        "from os import path; print(path)'",
                        "FROM alpine:3.22",
                        "FROM scratch",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            (svc / "build.yaml").write_text(
                "\n".join(
                    [
                        "version: 1",
                        "image: demo",
                        "context: services/demo",
                        "buildArgs:",
                        f'  NODE_IMAGE: "{valid_pin}"',
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            unpinned, mismatches = check_repo_pins(root)
            self.assertEqual(len(unpinned), 3, unpinned)
            self.assertEqual(len(mismatches), 1, mismatches)

            # Fix Dockerfile to pinned digest, introduce build.yaml mismatch
            (svc / "Dockerfile").write_text(
                f"ARG NODE_IMAGE={valid_pin}\nFROM ${{NODE_IMAGE}} AS runtime\n",
                encoding="utf-8",
            )
            (svc / "build.yaml").write_text(
                "\n".join(
                    [
                        "version: 1",
                        "image: demo",
                        "context: services/demo",
                        "buildArgs:",
                        f"  NODE_IMAGE: {other_pin}",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            unpinned, mismatches = check_repo_pins(root)
            self.assertEqual(unpinned, [])
            self.assertEqual(len(mismatches), 1, mismatches)


if __name__ == "__main__":
    unittest.main()
