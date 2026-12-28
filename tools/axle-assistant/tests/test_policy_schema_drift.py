"""Prevent agent instruction templates from drifting from hub-admin-policy.v1.json (issue #2092)."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
POLICY_SCHEMA_PATH = REPO_ROOT / "schemas" / "hub-admin-policy.v1.json"
TEMPLATE_DIRS = (
    REPO_ROOT / "tools" / "axle-assistant" / "templates",
)

# Keys deprecated for service-client hubs that do not yet carry `"deprecated": true`
# in schemas/hub-admin-policy.v1.json. Any property marked `"deprecated": true` in the
# schema itself is automatically treated as deprecated as well.
KNOWN_DEPRECATED_KEYS: frozenset[str] = frozenset({"identity.assistant_principal"})

# Avoid flagging obvious filenames or hostnames when a match lacks an explicit `policy.` prefix.
IGNORED_NON_POLICY_SUFFIXES: frozenset[str] = frozenset(
    {
        "com",
        "db",
        "env",
        "example",
        "io",
        "json",
        "lock",
        "log",
        "md",
        "mdc",
        "net",
        "org",
        "py",
        "service",
        "sh",
        "sock",
        "template",
        "tmpl",
        "toml",
        "txt",
        "yaml",
        "yml",
    }
)

_URL_RE = re.compile(r"https?://\S+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_DEPRECATED_NOTE_RE = re.compile(r"\bdeprecated\b", re.IGNORECASE)
_NOT_DEPRECATED_RE = re.compile(r"\bnot\s+deprecated\b", re.IGNORECASE)
_LEGACY_ONLY_RE = re.compile(
    r"\bonly\b.*\blegacy\b|\blegacy\b.*\bonly\b", re.IGNORECASE
)


def _load_schema(path: Path = POLICY_SCHEMA_PATH) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _deref(node: Any, root: dict[str, Any], seen: set[str] | None = None) -> Any:
    if not isinstance(node, dict):
        return node
    seen = set() if seen is None else seen
    while "$ref" in node:
        ref = node["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/") or ref in seen:
            break
        seen.add(ref)
        target: Any = root
        for part in ref[2:].split("/"):
            if isinstance(target, dict) and part in target:
                target = target[part]
            else:
                return node
        if not isinstance(target, dict):
            return target
        merged = dict(target)
        for k, v in node.items():
            if k != "$ref":
                merged[k] = v
        node = merged
    return node


def classify_policy_key(
    schema: dict[str, Any],
    key_path: str,
    extra_deprecated: frozenset[str] = KNOWN_DEPRECATED_KEYS,
) -> str:
    """Return 'valid', 'deprecated', or 'undefined' for a dotted policy key path."""
    parts = [p for p in key_path.split(".") if p]
    if not parts:
        return "undefined"

    def walk(
        node: Any,
        idx: int,
        prefix: str,
        saw_deprecated: bool,
    ) -> str:
        node = _deref(node, schema)
        if not isinstance(node, dict):
            return "undefined"
        if node.get("deprecated") is True:
            saw_deprecated = True

        # Check combinators (oneOf / anyOf / allOf) if present.
        for comb in ("oneOf", "anyOf", "allOf"):
            branches = node.get(comb)
            if isinstance(branches, list):
                results = [
                    walk(branch, idx, prefix, saw_deprecated)
                    for branch in branches
                    if isinstance(branch, dict)
                ]
                if "valid" in results:
                    return "valid"
                if "deprecated" in results:
                    return "deprecated"

        if idx == len(parts):
            return "deprecated" if saw_deprecated else "valid"

        seg = parts[idx]
        next_prefix = f"{prefix}.{seg}" if prefix else seg
        next_dep = saw_deprecated or (next_prefix in extra_deprecated)

        props = node.get("properties")
        if isinstance(props, dict) and seg in props:
            return walk(props[seg], idx + 1, next_prefix, next_dep)

        addl = node.get("additionalProperties")
        if isinstance(addl, dict):
            return walk(addl, idx + 1, next_prefix, next_dep)

        return "undefined"

    return walk(schema, 0, "", False)


def _containing_sentence(line: str, start: int, end: int) -> str:
    cursor = 0
    for part in _SENTENCE_SPLIT_RE.split(line):
        pos = line.find(part, cursor)
        if pos <= start and end <= pos + len(part):
            return part
        cursor = pos + len(part)
    return line


def is_explicit_deprecated_context(sentence: str) -> bool:
    if _NOT_DEPRECATED_RE.search(sentence):
        return False
    return bool(
        _DEPRECATED_NOTE_RE.search(sentence) or _LEGACY_ONLY_RE.search(sentence)
    )


def extract_policy_key_refs(
    text: str,
    top_keys: frozenset[str],
) -> list[tuple[int, str, str, str]]:
    """Return list of (line_number, raw_match, normalized_key, containing_sentence)."""
    if not top_keys:
        return []
    top_alt = "|".join(re.escape(k) for k in sorted(top_keys, key=len, reverse=True))
    pattern = re.compile(
        rf"(?<![A-Za-z0-9_./@-])"
        rf"(?:policy\.([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)"
        rf"|({top_alt})(\.[a-z][a-z0-9_]*)+)"
        rf"(?![A-Za-z0-9_/-])"
    )
    refs: list[tuple[int, str, str, str]] = []
    for line_no, line in enumerate(text.splitlines(), 1):
        url_spans = [m.span() for m in _URL_RE.finditer(line)]
        for match in pattern.finditer(line):
            start, end = match.span()
            if any(u_start <= start and end <= u_end for u_start, u_end in url_spans):
                continue
            raw = match.group(0)
            if raw.startswith("policy."):
                key_path = match.group(1)
            else:
                key_path = raw
                segments = key_path.split(".")
                if len(segments) == 2 and segments[1] in IGNORED_NON_POLICY_SUFFIXES:
                    continue
            sentence = _containing_sentence(line, start, end)
            refs.append((line_no, raw, key_path, sentence))
    return refs


def find_policy_drift(
    text: str,
    schema: dict[str, Any],
    source: str,
    extra_deprecated: frozenset[str] = KNOWN_DEPRECATED_KEYS,
) -> list[str]:
    top_keys = frozenset(schema.get("properties", {}).keys())
    problems: list[str] = []
    for line_no, raw, key_path, sentence in extract_policy_key_refs(text, top_keys):
        status = classify_policy_key(
            schema, key_path, extra_deprecated=extra_deprecated
        )
        if status == "undefined":
            problems.append(
                f"{source}:{line_no}: undefined policy key `{raw}` "
                f"(not defined in hub-admin-policy.v1.json)"
            )
        elif status == "deprecated" and not is_explicit_deprecated_context(sentence):
            problems.append(
                f"{source}:{line_no}: deprecated policy key `{raw}` referenced "
                f"without explicit deprecation or legacy-only qualification"
            )
    return problems


class PolicySchemaDriftTests(unittest.TestCase):
    def setUp(self) -> None:
        self.schema = _load_schema()

    def test_known_deprecated_keys_exist_in_schema(self) -> None:
        for key in sorted(KNOWN_DEPRECATED_KEYS):
            status = classify_policy_key(self.schema, key, extra_deprecated=frozenset())
            self.assertEqual(
                status,
                "valid",
                f"KNOWN_DEPRECATED_KEYS entry {key!r} is no longer defined in {POLICY_SCHEMA_PATH}",
            )

    def test_all_templates_match_policy_schema(self) -> None:
        problems: list[str] = []
        scanned = 0
        for template_dir in TEMPLATE_DIRS:
            self.assertTrue(template_dir.is_dir(), f"missing {template_dir}")
            for path in sorted(template_dir.rglob("*")):
                if not path.is_file():
                    continue
                scanned += 1
                rel = path.relative_to(REPO_ROOT).as_posix()
                text = path.read_text(encoding="utf-8", errors="replace")
                problems.extend(find_policy_drift(text, self.schema, rel))
        self.assertGreater(scanned, 0, "expected to scan template files")
        self.assertEqual(
            problems,
            [],
            "Policy schema drift detected in templates:\n" + "\n".join(problems),
        )

    def test_undefined_keys_are_rejected(self) -> None:
        fixture = "\n".join(
            [
                "Verify `identity.nonexistent` before proceeding.",
                "Default `policy.unknown_section.flag` to false.",
                "Check `merge.does_not_exist` and `routines.overrides.daily.bogus`.",
                "Inspect `issues.create.extra_child`.",
            ]
        )
        problems = find_policy_drift(fixture, self.schema, "fixture.md")
        self.assertEqual(len(problems), 5, f"unexpected problems: {problems}")
        for expected in (
            "identity.nonexistent",
            "policy.unknown_section.flag",
            "merge.does_not_exist",
            "routines.overrides.daily.bogus",
            "issues.create.extra_child",
        ):
            self.assertTrue(
                any(expected in p and "undefined" in p for p in problems),
                f"expected undefined failure for {expected!r} in {problems}",
            )

    def test_deprecated_key_requires_explicit_qualification(self) -> None:
        unqualified = (
            "Compare operator_identity against `identity.assistant_principal`.\n"
        )
        problems = find_policy_drift(unqualified, self.schema, "fixture.md")
        self.assertEqual(len(problems), 1)
        self.assertIn("deprecated", problems[0])
        self.assertIn("identity.assistant_principal", problems[0])

        negated = "Always require `identity.assistant_principal` (not deprecated).\n"
        problems_neg = find_policy_drift(negated, self.schema, "fixture.md")
        self.assertEqual(len(problems_neg), 1)

        qualified_dep = (
            "`operator_policy` may omit `identity.assistant_principal` "
            "(deprecated for service-client hubs).\n"
        )
        self.assertEqual(
            find_policy_drift(qualified_dep, self.schema, "fixture.md"), []
        )

        qualified_legacy = (
            "Compare `operator_identity` against `identity.assistant_principal` "
            "only on a legacy hub.\n"
        )
        self.assertEqual(
            find_policy_drift(qualified_legacy, self.schema, "fixture.md"), []
        )

    def test_schema_native_deprecated_flag_is_enforced(self) -> None:
        synthetic_schema = {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "identity": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "old_field": {"type": "string", "deprecated": True},
                        "new_field": {"type": "string"},
                    },
                }
            },
        }
        problems = find_policy_drift(
            "Read `identity.old_field` and `identity.new_field`.\n",
            synthetic_schema,
            "synthetic.md",
            extra_deprecated=frozenset(),
        )
        self.assertEqual(len(problems), 1)
        self.assertIn("identity.old_field", problems[0])
        self.assertIn("deprecated", problems[0])

    def test_valid_nested_and_dynamic_keys_pass(self) -> None:
        fixture = "\n".join(
            [
                "Respect `policy.issues.create` (defaults to auto).",
                "Check `routines.overrides.daily.schedule`.",
                "Cap with `routines.caps.nightly.usd_per_run`.",
                "Scope with `actions.targets.deploy.namespaces`.",
                "Honor `conventions.strict_review`.",
                "Non-policy files: `schema.json`, `axle-assistant.service`, `hub.yaml`.",
                "URL: https://hub.example.com/status",
            ]
        )
        self.assertEqual(find_policy_drift(fixture, self.schema, "fixture.md"), [])


if __name__ == "__main__":
    unittest.main()
