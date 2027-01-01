#!/usr/bin/env python3
"""Check docs/maintainers/policy.md and .github/maintainer-policy.yml stay in sync.

  maintainer_policy_lint.py [--root <axle checkout>]

Prints one finding per problem and exits 1 when there is any. A maintainer bot
loads the YAML at startup. This check is what keeps the rationale page from
drifting away from that file.
"""

from __future__ import annotations

import argparse
import os
import re
import sys

try:
    import yaml
except ImportError:  # pragma: no cover - CI installs it
    sys.exit("maintainer_policy_lint.py needs PyYAML (pip install pyyaml)")

try:
    import jsonschema
except ImportError:  # pragma: no cover - CI installs it
    sys.exit("maintainer_policy_lint.py needs jsonschema (pip install jsonschema)")

POLICY_MD = "docs/maintainers/policy.md"
POLICY_YML = ".github/maintainer-policy.yml"
LEASE_PAGE = "docs/maintainers/multi-maintainer.md"
LABELS_YML = ".github/labels.yml"
PLAN_PAGE = "docs/maintainers/testbed-hub-verification-plan.md"
MAINTAINERS_README = "docs/maintainers/README.md"
DOCS_README = "docs/README.md"
COORDINATION_PROTOCOL = "docs/maintainers/coordination-protocol.md"
TESTBED_SKILL = "docs/skills/hub-admin/testbed-verification/SKILL.md"

ID_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
H3_RE = re.compile(r"^### `([a-z0-9]+(?:-[a-z0-9]+)*)`\s*$")
H2_RE = re.compile(r"^## (.+?)\s*$")

RIGHT = {
    "type": "object",
    "additionalProperties": False,
    "required": ["id", "summary"],
    "properties": {
        "id": {"type": "string", "pattern": ID_RE.pattern},
        "summary": {"type": "string", "minLength": 1},
    },
}

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["version", "decisionRights", "mergeClasses", "rules"],
    "properties": {
        "version": {"type": "integer", "minimum": 1},
        "decisionRights": {
            "type": "object",
            "additionalProperties": False,
            "required": ["maintainer", "ownerOnly"],
            "properties": {
                "maintainer": {
                    "type": "array",
                    "minItems": 1,
                    "items": RIGHT,
                },
                "ownerOnly": {
                    "type": "array",
                    "minItems": 1,
                    "items": RIGHT,
                },
            },
        },
        "mergeClasses": {
            "type": "object",
            "additionalProperties": False,
            "required": [
                "precedence",
                "unlisted",
                "beforeMainRuleset",
                "classes",
            ],
            "properties": {
                "precedence": {
                    "type": "array",
                    "minItems": 3,
                    "maxItems": 3,
                    "items": {"enum": ["red", "yellow", "green"]},
                },
                "unlisted": {"const": "yellow"},
                "beforeMainRuleset": {
                    "type": "object",
                    "additionalProperties": False,
                    "required": ["green", "yellow", "red"],
                    "properties": {
                        "green": {
                            "enum": ["owner", "maintainer", "axle-maintainer-app"]
                        },
                        "yellow": {
                            "enum": ["owner", "maintainer", "axle-maintainer-app"]
                        },
                        "red": {"enum": ["owner", "maintainer", "axle-maintainer-app"]},
                    },
                },
                "classes": {
                    "type": "array",
                    "minItems": 3,
                    "maxItems": 3,
                    "items": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["id", "mergeAfterRuleset", "gate", "includes"],
                        "properties": {
                            "id": {"enum": ["red", "yellow", "green"]},
                            "mergeAfterRuleset": {
                                "enum": [
                                    "owner",
                                    "maintainer",
                                    "axle-maintainer-app",
                                ]
                            },
                            "gate": {
                                "enum": [
                                    "required-checks-and-cross-review",
                                    "software-factory-four-locks",
                                    "required-checks-and-up-to-date",
                                    "owner",
                                ]
                            },
                            "ownerOnlyMerges": {
                                "type": "array",
                                "minItems": 1,
                                "items": {"type": "string", "minLength": 1},
                            },
                            "includes": {
                                "type": "array",
                                "minItems": 1,
                                "items": {"type": "string", "minLength": 1},
                            },
                        },
                    },
                },
            },
        },
        "rules": {
            "type": "array",
            "minItems": 1,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["id", "section", "summary"],
                "properties": {
                    "id": {"type": "string", "pattern": ID_RE.pattern},
                    "section": {
                        "enum": [
                            "coordination",
                            "security",
                            "escalation",
                            "policy-change",
                        ]
                    },
                    "summary": {"type": "string", "minLength": 1},
                },
            },
        },
    },
}

GREEN_MERGE = (
    "After a main ruleset exists, a maintainer may mark a green pull request "
    "ready and merge it through that ruleset once the required checks pass "
    "and the cross-review rule is met."
)
YELLOW_MERGE = (
    "After a main ruleset exists, a maintainer may mark a yellow pull request "
    "ready and merge it through that ruleset once all four Software Factory "
    "verification locks hold on the head SHA."
)
MERGE_INTRO = (
    "The highest colour wins",
    "An unlisted path defaults to yellow",
    "An ambiguous path is red",
    "may mark ready and merge green, yellow, and red pull requests",
)
AUTONOMOUS_MERGE = (
    "The Axle Maintenance Spoke main agent may mark ready and merge green, "
    "yellow, and red pull requests through the axle-maintainer GitHub App, "
    "never as a human account, once required CI checks, cross-model "
    "verification where applicable, and an up-to-date head hold, without "
    "waiting for a ruleset or owner approval."
)
RED_LIMITS = (
    "The bot does not approve a pull request, tag a release, change "
    "settings, secrets, or visibility, force-push, or bypass branch "
    "protection."
)
FORBIDDEN = ("merges every colour",)
RESEARCH_FUNNEL_RULE_ID = "research-funnel"
FLEET_ISOLATION_RULE_ID = "fleet-read-isolation"
FLEET_ISOLATION_SUMMARY_PHRASES = (
    "write-capable GitHub App stays installed on this repository only",
    "never customer fleets",
)
FLEET_ISOLATION_MD_PHRASES = (
    "must stay installed on this repository only",
    "must never be installed on a fleet repository",
    "never on customer fleet repositories",
)
TESTBED_VERIFY_ID = "testbed-verify"
TESTBED_VERIFY_SUMMARY_PHRASES = (
    "Only the testbed Hub Admin Agent holds write authority",
    "hub.deploymentTier testbed",
)
TESTBED_VERIFY_MD_PHRASES = (
    "Only the testbed Hub Admin Agent",
    "Validation Spec",
    "do not hold write Testbed MCP tokens",
    "verify:testbed",
    "verify:failed",
    "Only testbed hubs",
    "Scheduled polling",
)
TESTBED_LANES_RULE_ID = "testbed-lanes"
VERIFY_LABELS = ("verify:testbed", "verify:failed")
FORBIDDEN_TESTBED_WRITE = (
    "The Maintenance Spoke and internal trusted maintainers perform closed-loop "
    "testbed verification through scoped read/write Testbed MCP tokens"
)


def _read(root: str, rel: str) -> str:
    with open(os.path.join(root, rel), encoding="utf-8") as fh:
        return fh.read()


def _h3_sections(text: str) -> dict[str, str]:
    """Return h3 id -> enclosing h2 title."""
    sections: dict[str, str] = {}
    current_h2: str | None = None
    for line in text.splitlines():
        h2_match = H2_RE.match(line)
        if h2_match:
            current_h2 = h2_match.group(1)
            continue
        h3_match = H3_RE.match(line)
        if h3_match and current_h2 is not None:
            sections[h3_match.group(1)] = current_h2
    return sections


def parse_policy(text: str) -> tuple[dict[str, str], dict[str, str], list[str]]:
    """Return (h3 id -> body, h2 title -> intro before its first h3, findings)."""
    h3: dict[str, str] = {}
    h2: dict[str, str] = {}
    findings: list[str] = []
    current_h2: str | None = None
    current_h3: str | None = None
    h2_buf: list[str] = []
    h3_buf: list[str] = []
    h2_closed = False

    def close_h3() -> None:
        nonlocal current_h3, h3_buf
        if current_h3 is None:
            return
        if current_h3 in h3:
            findings.append(f"{POLICY_MD}: duplicate heading {current_h3}")
        h3[current_h3] = "\n".join(h3_buf).strip()
        current_h3 = None
        h3_buf = []

    def close_h2() -> None:
        nonlocal current_h2, h2_buf, h2_closed
        if current_h2 is None or h2_closed:
            return
        h2[current_h2] = "\n".join(h2_buf).strip()
        h2_buf = []
        h2_closed = True

    for line in text.splitlines():
        h3_match = H3_RE.match(line)
        h2_match = H2_RE.match(line)
        if h3_match:
            close_h2()
            close_h3()
            current_h3 = h3_match.group(1)
            continue
        if line.startswith("### "):
            findings.append(f"{POLICY_MD}: heading is not an id: {line}")
            continue
        if h2_match:
            close_h3()
            close_h2()
            current_h2 = h2_match.group(1)
            h2_closed = False
            h2_buf = []
            continue
        if current_h3 is not None:
            h3_buf.append(line)
        elif current_h2 is not None:
            h2_buf.append(line)
    close_h3()
    close_h2()
    return h3, h2, findings


def _ids(data: dict) -> list[tuple[str, str]]:
    """(id, summary) for decision rights and rules. Class ids are separate."""
    rows: list[tuple[str, str]] = []
    rights = data["decisionRights"]
    for group in ("maintainer", "ownerOnly"):
        for item in rights[group]:
            rows.append((item["id"], item["summary"]))
    for item in data["rules"]:
        rows.append((item["id"], item["summary"]))
    return rows


def lint_texts(
    policy_md: str,
    policy_yml: str,
    lease_page: str | None,
    labels_yml: str | None = None,
    plan_page: str | None = None,
    maintainers_readme: str | None = None,
    docs_readme: str | None = None,
    coordination_protocol: str | None = None,
    testbed_skill: str | None = None,
) -> list[str]:
    findings: list[str] = []
    try:
        data = yaml.safe_load(policy_yml)
    except yaml.YAMLError as exc:
        return [f"{POLICY_YML}: {exc}"]
    if not isinstance(data, dict):
        return [f"{POLICY_YML}: document must be a mapping"]

    validator = jsonschema.Draft202012Validator(SCHEMA)
    for error in sorted(validator.iter_errors(data), key=str):
        path = "/".join(str(part) for part in error.absolute_path) or "(root)"
        findings.append(f"{POLICY_YML}: {path}: {error.message}")
    if findings:
        return findings

    if data["mergeClasses"]["precedence"] != ["red", "yellow", "green"]:
        findings.append(
            f"{POLICY_YML}: precedence must be red, then yellow, then green"
        )

    class_ids = [item["id"] for item in data["mergeClasses"]["classes"]]
    if class_ids != ["green", "yellow", "red"]:
        findings.append(f"{POLICY_YML}: classes must be listed green, yellow, red")
    before = data["mergeClasses"]["beforeMainRuleset"]
    if before != {
        "green": "axle-maintainer-app",
        "yellow": "axle-maintainer-app",
        "red": "axle-maintainer-app",
    }:
        findings.append(
            f"{POLICY_YML}: beforeMainRuleset must delegate green, yellow, "
            "and red to axle-maintainer-app"
        )

    expected_merge = {
        "green": ("maintainer", "required-checks-and-cross-review"),
        "yellow": ("maintainer", "software-factory-four-locks"),
        "red": ("axle-maintainer-app", "required-checks-and-up-to-date"),
    }
    for item in data["mergeClasses"]["classes"]:
        want = expected_merge[item["id"]]
        if (item["mergeAfterRuleset"], item["gate"]) != want:
            findings.append(
                f"{POLICY_YML}: {item['id']} merge must be {want[0]} with gate {want[1]}"
            )
        held = item.get("ownerOnlyMerges")
        if item["id"] != "red" and held:
            findings.append(f"{POLICY_YML}: {item['id']} must not list ownerOnlyMerges")

    seen: set[str] = set()
    for item_id, _summary in _ids(data):
        if item_id in seen or item_id in class_ids:
            findings.append(f"{POLICY_YML}: duplicate id {item_id}")
        seen.add(item_id)

    h3, h2, parse_findings = parse_policy(policy_md)
    findings.extend(parse_findings)

    expected = seen | set(class_ids)
    missing = sorted(expected - set(h3))
    extra = sorted(set(h3) - expected)
    for item_id in missing:
        findings.append(f"{POLICY_MD}: missing heading {item_id}")
    for item_id in extra:
        findings.append(f"{POLICY_MD}: heading {item_id} is not in the YAML")

    for item_id, summary in _ids(data):
        body = h3.get(item_id, "")
        if summary not in body:
            findings.append(f"{POLICY_MD}: {item_id} does not contain its summary")
        if "Rationale." not in body:
            findings.append(f"{POLICY_MD}: {item_id} has no rationale")

    for item in data["mergeClasses"]["classes"]:
        body = h3.get(item["id"], "")
        if "Rationale." not in body:
            findings.append(f"{POLICY_MD}: {item['id']} has no rationale")
        for include in item["includes"]:
            if include not in body:
                findings.append(
                    f"{POLICY_MD}: {item['id']} does not contain {include!r}"
                )

    intro = h2.get("Merge classes", "")
    for phrase in MERGE_INTRO:
        if phrase not in intro:
            findings.append(f"{POLICY_MD}: merge classes intro lacks {phrase!r}")
    green = h3.get("green", "")
    if GREEN_MERGE not in green:
        findings.append(f"{POLICY_MD}: green lacks the ruleset merge sentence")
    yellow = h3.get("yellow", "")
    if YELLOW_MERGE not in yellow:
        findings.append(
            f"{POLICY_MD}: yellow lacks the four-lock Software Factory merge sentence"
        )
    red = h3.get("red", "")
    merge_auto = h3.get("merge-autonomous", "")
    if (
        AUTONOMOUS_MERGE not in red
        or AUTONOMOUS_MERGE not in merge_auto
        or AUTONOMOUS_MERGE not in intro
    ):
        findings.append(
            f"{POLICY_MD}: autonomous merge rule is missing or inconsistent"
        )
    if RED_LIMITS not in red or RED_LIMITS not in merge_auto or RED_LIMITS not in intro:
        findings.append(
            f"{POLICY_MD}: autonomous merge must keep the approval, tag, settings, "
            "force-push, and branch-protection limits"
        )
    for phrase in FORBIDDEN:
        if phrase in policy_md or phrase in policy_yml:
            findings.append(f"{POLICY_MD}: forbidden merge wording {phrase!r}")

    research_rule = next(
        (item for item in data["rules"] if item["id"] == RESEARCH_FUNNEL_RULE_ID),
        None,
    )
    if research_rule is None:
        findings.append(f"{POLICY_YML}: missing rule {RESEARCH_FUNNEL_RULE_ID}")
    elif research_rule["section"] != "coordination":
        findings.append(
            f"{POLICY_YML}: {RESEARCH_FUNNEL_RULE_ID} must be in section coordination"
        )

    version = data["version"]
    startup = h3.get("load-at-startup", "")
    if f"version {version}" not in startup:
        findings.append(f"{POLICY_MD}: load-at-startup does not name version {version}")

    claim = h3.get("claim-lease", "")
    claim_summary = ""
    for item in data["rules"]:
        if item["id"] == "claim-lease":
            claim_summary = item["summary"]
    if "4 hours" not in claim or "4 hours" not in claim_summary:
        findings.append(f"{POLICY_MD}: claim lease must state 4 hours")
    if lease_page is not None and "4 hours" not in lease_page:
        findings.append(f"{LEASE_PAGE}: lease must state 4 hours")

    accept = h3.get("accept-and-dispatch", "")
    if "without asking the owner" not in accept:
        findings.append(
            f"{POLICY_MD}: accept-and-dispatch must delegate without asking the owner"
        )

    fleet_rule = next(
        (item for item in data["rules"] if item["id"] == FLEET_ISOLATION_RULE_ID),
        None,
    )
    if fleet_rule is None:
        findings.append(
            f"{POLICY_YML}: missing security rule {FLEET_ISOLATION_RULE_ID}"
        )
    else:
        if fleet_rule["section"] != "security":
            findings.append(
                f"{POLICY_YML}: {FLEET_ISOLATION_RULE_ID} must be in section security"
            )
        for phrase in FLEET_ISOLATION_SUMMARY_PHRASES:
            if phrase not in fleet_rule["summary"]:
                findings.append(
                    f"{POLICY_YML}: {FLEET_ISOLATION_RULE_ID} summary lacks {phrase!r}"
                )

    h3_sections = _h3_sections(policy_md)
    if FLEET_ISOLATION_RULE_ID not in h3:
        if FLEET_ISOLATION_RULE_ID not in missing:
            findings.append(f"{POLICY_MD}: missing heading {FLEET_ISOLATION_RULE_ID}")
    else:
        if h3_sections.get(FLEET_ISOLATION_RULE_ID) != "Security":
            findings.append(
                f"{POLICY_MD}: {FLEET_ISOLATION_RULE_ID} must be under Security"
            )
        fleet_iso = h3[FLEET_ISOLATION_RULE_ID]
        for phrase in FLEET_ISOLATION_MD_PHRASES:
            if phrase not in fleet_iso:
                findings.append(
                    f"{POLICY_MD}: {FLEET_ISOLATION_RULE_ID} lacks {phrase!r}"
                )

    separate_apps = h3.get("separate-apps", "")
    if FLEET_ISOLATION_RULE_ID not in separate_apps:
        findings.append(
            f"{POLICY_MD}: separate-apps must reference {FLEET_ISOLATION_RULE_ID}"
        )

    testbed_right = next(
        (
            item
            for item in data["decisionRights"]["maintainer"]
            if item["id"] == TESTBED_VERIFY_ID
        ),
        None,
    )
    if testbed_right is None:
        findings.append(f"{POLICY_YML}: missing decision right {TESTBED_VERIFY_ID}")
    else:
        for phrase in TESTBED_VERIFY_SUMMARY_PHRASES:
            if phrase not in testbed_right["summary"]:
                findings.append(
                    f"{POLICY_YML}: {TESTBED_VERIFY_ID} summary lacks {phrase!r}"
                )

    testbed_body = h3.get(TESTBED_VERIFY_ID, "")
    for phrase in TESTBED_VERIFY_MD_PHRASES:
        if phrase not in testbed_body:
            findings.append(f"{POLICY_MD}: {TESTBED_VERIFY_ID} lacks {phrase!r}")
    if FORBIDDEN_TESTBED_WRITE in policy_md or FORBIDDEN_TESTBED_WRITE in policy_yml:
        findings.append(
            f"{POLICY_MD}: {TESTBED_VERIFY_ID} must not restore multi-maintainer "
            "write Testbed MCP"
        )
    if PLAN_PAGE.split("/")[-1] not in testbed_body:
        findings.append(f"{POLICY_MD}: {TESTBED_VERIFY_ID} must link {PLAN_PAGE}")

    lanes_rule = next(
        (item for item in data["rules"] if item["id"] == TESTBED_LANES_RULE_ID),
        None,
    )
    if lanes_rule is None:
        findings.append(f"{POLICY_YML}: missing rule {TESTBED_LANES_RULE_ID}")
    elif lanes_rule["section"] != "coordination":
        findings.append(
            f"{POLICY_YML}: {TESTBED_LANES_RULE_ID} must be in section coordination"
        )
    if TESTBED_LANES_RULE_ID not in h3:
        if TESTBED_LANES_RULE_ID not in missing:
            findings.append(f"{POLICY_MD}: missing heading {TESTBED_LANES_RULE_ID}")
    elif h3_sections.get(TESTBED_LANES_RULE_ID) != "Coordination":
        findings.append(
            f"{POLICY_MD}: {TESTBED_LANES_RULE_ID} must be under Coordination"
        )

    if labels_yml is not None:
        try:
            parsed_labels = yaml.safe_load(labels_yml)
        except yaml.YAMLError as exc:
            findings.append(f"{LABELS_YML}: {exc}")
        else:
            if not isinstance(parsed_labels, list):
                findings.append(f"{LABELS_YML}: document must be a list")
            else:
                label_names = {
                    item.get("name")
                    for item in parsed_labels
                    if isinstance(item, dict) and isinstance(item.get("name"), str)
                }
                for label in VERIFY_LABELS:
                    if label not in label_names:
                        findings.append(f"{LABELS_YML}: missing label {label}")

    if plan_page is not None:
        if "verify:testbed" not in plan_page or "Validation Spec" not in plan_page:
            findings.append(
                f"{PLAN_PAGE}: plan must document verify:testbed and Validation Spec"
            )
        if "Phase 1" not in plan_page or "Phase 5" not in plan_page:
            findings.append(f"{PLAN_PAGE}: plan must cover Phase 1 through Phase 5")
    elif plan_page is None and labels_yml is not None:
        findings.append(f"{PLAN_PAGE}: missing")

    plan_name = PLAN_PAGE.split("/")[-1]
    if maintainers_readme is not None and plan_name not in maintainers_readme:
        findings.append(f"{MAINTAINERS_README}: must link {plan_name}")
    if docs_readme is not None and plan_name not in docs_readme:
        findings.append(f"{DOCS_README}: must link {plan_name}")

    if testbed_skill is not None:
        if "retain `verify:testbed`" in testbed_skill.lower():
            findings.append(f"{TESTBED_SKILL}: must not say to retain `verify:testbed`")
        skill_lines = testbed_skill.splitlines()
        pass_line = next((line for line in skill_lines if "**`PASS`:**" in line), "")
        fail_line = next((line for line in skill_lines if "**`FAIL`:**" in line), "")
        blocked_line = next(
            (line for line in skill_lines if "**`BLOCKED`:**" in line), ""
        )
        if "removes `verify:testbed`" not in pass_line:
            findings.append(
                f"{TESTBED_SKILL}: PASS must say it removes `verify:testbed`"
            )
        if (
            "removes `verify:testbed`" not in fail_line
            or "adds `verify:failed`" not in fail_line
        ):
            findings.append(
                f"{TESTBED_SKILL}: FAIL must add `verify:failed` and remove `verify:testbed`"
            )
        if "`verify:testbed` stays" not in blocked_line:
            findings.append(
                f"{TESTBED_SKILL}: BLOCKED must state that `verify:testbed` stays"
            )

    if coordination_protocol is not None:
        coord_lines = coordination_protocol.splitlines()
        pass_row = next(
            (line for line in coord_lines if "| `hub-verify: PASS` |" in line), ""
        )
        fail_row = next(
            (line for line in coord_lines if "| `hub-verify: FAIL` |" in line), ""
        )
        blocked_row = next(
            (
                line
                for line in coord_lines
                if "| `hub-verify: BLOCKED` / `blocked` |" in line
            ),
            "",
        )
        if "Remove `verify:testbed`" not in pass_row:
            findings.append(
                f"{COORDINATION_PROTOCOL}: hub-verify: PASS row must remove `verify:testbed`"
            )
        if (
            "Remove `verify:testbed`" not in fail_row
            or "`verify:failed`" not in fail_row
        ):
            findings.append(
                f"{COORDINATION_PROTOCOL}: hub-verify: FAIL row must add `verify:failed` and remove `verify:testbed`"
            )
        if "Leave `verify:testbed` in place" not in blocked_row:
            findings.append(
                f"{COORDINATION_PROTOCOL}: hub-verify: BLOCKED row must leave `verify:testbed` in place"
            )
        if "Refs #" not in coordination_protocol:
            findings.append(
                f"{COORDINATION_PROTOCOL}: must document `Refs #<N>` for `verify:testbed` issues"
            )
    return findings


def lint(root: str) -> list[str]:
    yml_path = os.path.join(root, POLICY_YML)
    md_path = os.path.join(root, POLICY_MD)
    findings: list[str] = []
    if not os.path.isfile(yml_path):
        findings.append(f"{POLICY_YML}: missing")
    if not os.path.isfile(md_path):
        findings.append(f"{POLICY_MD}: missing")
    if findings:
        return findings
    lease_path = os.path.join(root, LEASE_PAGE)
    lease = _read(root, LEASE_PAGE) if os.path.isfile(lease_path) else None
    labels_path = os.path.join(root, LABELS_YML)
    labels = _read(root, LABELS_YML) if os.path.isfile(labels_path) else None
    plan_path = os.path.join(root, PLAN_PAGE)
    plan = _read(root, PLAN_PAGE) if os.path.isfile(plan_path) else None
    maintainers_readme_path = os.path.join(root, MAINTAINERS_README)
    maintainers_readme = (
        _read(root, MAINTAINERS_README)
        if os.path.isfile(maintainers_readme_path)
        else None
    )
    docs_readme_path = os.path.join(root, DOCS_README)
    docs_readme = _read(root, DOCS_README) if os.path.isfile(docs_readme_path) else None
    coord_path = os.path.join(root, COORDINATION_PROTOCOL)
    coordination_protocol = (
        _read(root, COORDINATION_PROTOCOL) if os.path.isfile(coord_path) else None
    )
    skill_path = os.path.join(root, TESTBED_SKILL)
    testbed_skill = _read(root, TESTBED_SKILL) if os.path.isfile(skill_path) else None
    if labels is None:
        findings.append(f"{LABELS_YML}: missing")
    if maintainers_readme is None:
        findings.append(f"{MAINTAINERS_README}: missing")
    if docs_readme is None:
        findings.append(f"{DOCS_README}: missing")
    if coordination_protocol is None:
        findings.append(f"{COORDINATION_PROTOCOL}: missing")
    if testbed_skill is None:
        findings.append(f"{TESTBED_SKILL}: missing")
    if findings:
        return findings
    return lint_texts(
        _read(root, POLICY_MD),
        _read(root, POLICY_YML),
        lease,
        labels,
        plan,
        maintainers_readme,
        docs_readme,
        coordination_protocol,
        testbed_skill,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".")
    args = parser.parse_args()
    findings = lint(args.root)
    if findings:
        print("\n".join(findings))
        return 1
    print(f"maintainer policy ok ({POLICY_MD}, {POLICY_YML})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
