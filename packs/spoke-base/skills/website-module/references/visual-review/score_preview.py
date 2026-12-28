#!/usr/bin/env python3
"""File checks and visual-rubric scorecard for a spoke site tree.

The script does not take screenshots. Rasters come from site-render.
See references/visual-review.md.

  python3 score_preview.py <site-dir>
  python3 score_preview.py <site-dir> --scores review.json --require-visual
  python3 score_preview.py --self-test
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tempfile
from pathlib import Path

VISUAL = (
    "distinctive",
    "rhythm",
    "actions",
    "mobile",
    "imagery",
    "contrast",
    "motion",
    "chrome",
)

TEXT_SUFFIXES = {".mdx", ".md", ".astro", ".css", ".yaml", ".yml", ".html"}
HEADLINE = re.compile(
    r"welcome to|unlock your|unlock the|elevate your|your partner in|in today's",
    re.I,
)
HEX_COLOR = re.compile(r"(?<![\w-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b")
HERO_BOOL = re.compile(r"(?m)^hero:\s*(?:true|false)\s*$")
ICON_NAME = re.compile(r"(?i)\bicon\s*[:=]\s*['\"]?(bolt|chart|lock|hub)\b")
IMG_TAG = re.compile(r"<img\b[^>]*>", re.I)
ALT_ATTR = re.compile(r"\balt\s*=", re.I)
GENERIC_CLASS = re.compile(
    r"""class\s*=\s*['"][^'"]*\b(hero|cards|feature-grid|icon-card)\b""",
    re.I,
)
KIT_IMPORT = ("components/sections/", "@kit/components/sections/")
SKIP_DIRS = {".git", "node_modules", "dist", ".astro"}


def iter_files(root: Path):
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if path.suffix.lower() in TEXT_SUFFIXES:
            yield path


def read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeError:
        return path.read_text(encoding="utf-8", errors="replace")


def automated(root: Path) -> list[str]:
    files = list(iter_files(root))
    if not files:
        return ["no text files under the site directory"]
    failures: list[str] = []
    astro_pages = [
        p
        for p in files
        if p.suffix == ".astro" and _under(p, root, "pages", "components")
    ]
    home_hits = []
    for path in files:
        text = read(path)
        rel = path.relative_to(root).as_posix()
        if re.search(r"(?m)^placeholder:", text):
            failures.append(f"{rel}: placeholder line would ship")
        if re.search(r"lorem ipsum", text, re.I):
            failures.append(f"{rel}: lorem ipsum")
        if "example.com" in text.lower():
            failures.append(f"{rel}: example.com")
        if HERO_BOOL.search(text):
            failures.append(
                f"{rel}: hero must be an object or omitted, never a boolean"
            )
        if path.suffix.lower() in {
            ".css",
            ".astro",
            ".mdx",
            ".html",
        } and HEX_COLOR.search(text):
            failures.append(f"{rel}: hex color; use var(--ax-*) or var(--brand-*)")
        if HEADLINE.search(text):
            failures.append(f"{rel}: generic headline")
        if ICON_NAME.search(text):
            failures.append(f"{rel}: generic icon name")
        for tag in IMG_TAG.findall(text):
            if not ALT_ATTR.search(tag):
                failures.append(f"{rel}: img missing alt")
                break
        uses_kit = any(token in text for token in KIT_IMPORT)
        if GENERIC_CLASS.search(text) and not uses_kit:
            failures.append(
                f"{rel}: hand-written hero or card grid; assemble the section kit"
            )
        if path.as_posix().endswith("/pages/home.mdx") or path.name in {
            "home.mdx",
            "index.astro",
        }:
            if "pages" in path.parts and uses_kit:
                home_hits.append(rel)
    if astro_pages and not home_hits:
        failures.append(
            "homepage does not import the section kit (@kit/components/sections/ or components/sections/)"
        )
    return failures


def _under(path: Path, root: Path, *names: str) -> bool:
    rel = path.relative_to(root).parts
    return any(part in names for part in rel)


def visual_rows(scores: dict | None, require: bool) -> tuple[list[str], list[str]]:
    scores = scores or {}
    lines: list[str] = []
    failures: list[str] = []
    for key in VISUAL:
        raw = scores.get(key)
        if raw is None:
            lines.append(f"OPEN {key}")
            if require:
                failures.append(f"visual {key} is open")
            continue
        value = str(raw).strip().lower()
        if value not in {"pass", "fail"}:
            failures.append(f"visual {key} must be pass or fail")
            lines.append(f"FAIL {key}")
            continue
        if value == "fail":
            failures.append(f"visual {key} failed")
            lines.append(f"FAIL {key}")
        else:
            lines.append(f"PASS {key}")
    return lines, failures


def report(root: Path, scores: dict | None, require: bool) -> int:
    file_failures = automated(root)
    visual_lines, visual_failures = visual_rows(scores, require)
    print(f"site: {root}")
    if file_failures:
        print("automated: FAIL")
        for item in file_failures:
            print(f"- FAIL {item}")
    else:
        floor = (
            "content-only floor"
            if not any(
                p.suffix == ".astro" and _under(p, root, "pages", "components")
                for p in iter_files(root)
            )
            else "section kit"
        )
        print(f"automated: PASS ({floor})")
    print("visual:")
    for line in visual_lines:
        print(f"- {line}")
    if file_failures or visual_failures:
        return 1
    return 0


def self_test() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        bad = root / "bad"
        (bad / "pages").mkdir(parents=True)
        (bad / "pages" / "home.mdx").write_text(
            "---\nhero: false\n---\nWelcome to our firm\n", encoding="utf-8"
        )
        (bad / "pages" / "index.astro").write_text(
            '<section class="hero"><img src="/a.jpg"></section>\n', encoding="utf-8"
        )
        (bad / "media").mkdir()
        (bad / "components").mkdir()
        (bad / "components" / "x.css").write_text(
            "a { color: #112233; }\n", encoding="utf-8"
        )
        if report(bad, None, False) == 0:
            print("self-test: bad tree was accepted", file=sys.stderr)
            return 1
        good = root / "good"
        (good / "pages").mkdir(parents=True)
        (good / "pages" / "home.mdx").write_text(
            "import PageHero from '@kit/components/sections/PageHero.astro';\n"
            '<PageHero title="A specific outcome" />\n',
            encoding="utf-8",
        )
        (good / "pages" / "index.astro").write_text(
            "import PageHero from '../components/sections/PageHero.astro';\n",
            encoding="utf-8",
        )
        if report(good, None, False) != 0:
            print("self-test: good tree failed file checks", file=sys.stderr)
            return 1
        if report(good, None, True) == 0:
            print(
                "self-test: open visual rows passed --require-visual", file=sys.stderr
            )
            return 1
        scores = {key: "pass" for key in VISUAL}
        if report(good, scores, True) != 0:
            print("self-test: passing scores were rejected", file=sys.stderr)
            return 1
        scores["motion"] = "fail"
        if report(good, scores, False) == 0:
            print("self-test: a failed visual row was accepted", file=sys.stderr)
            return 1
    print("self-test: ok")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Score a spoke site tree against the website-module rubric."
    )
    parser.add_argument("site", nargs="?", help="Path to the site directory")
    parser.add_argument("--scores", help="JSON object of visual row id to pass or fail")
    parser.add_argument("--require-visual", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    if not args.site:
        parser.error("site directory is required")
    root = Path(args.site)
    if not root.is_dir():
        print(f"not a directory: {root}", file=sys.stderr)
        return 2
    scores = None
    if args.scores:
        scores = json.loads(Path(args.scores).read_text(encoding="utf-8"))
        if not isinstance(scores, dict):
            print("scores must be a JSON object", file=sys.stderr)
            return 2
    return report(root, scores, args.require_visual)


if __name__ == "__main__":
    sys.exit(main())
