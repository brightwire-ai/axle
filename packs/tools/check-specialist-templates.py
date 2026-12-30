#!/usr/bin/env python3
"""Check the runtime-specialist role templates (spoke-base/skills/runtime-specialists/templates/<role>/).

A template is what main sends in one POST /api/tenants/<slug>/specialists (runtime-specialists 1.2.0,
axle PRD website-module-and-website-specialist v0.3, S1 and C1-C5). This checks, per role:

  - template.json parses and has role, version, defaults {id, name}, fill, body, verify, notIncluded
  - defaults.id is a valid specialist id (not main or engineering); defaults.name <= 80 chars
  - body.description contains "send" and "do not" and is <= 500 chars; body.delegate <= 400 chars
  - body.modelTier is plan, review or coding
  - body.skills holds the C1 baseline, at most 20 names with documentSkills, every name a skill this
    repo ships (spoke-base or a department pack, so the API does not silently drop a typo)
  - body.canSpawn holds engineering and reviewer, never main or the role's own id; an optional
    top-level canSpawnRule must be exactly "roster" (the written pair is the default only where
    this spoke's roster holds those seats; a typo must fail, not pass silently)
  - body carries no id, name, requestedBy, instructions, dataAccess, extraTools or crons (main fills or
    the person asks for those)
  - AGENTS.md, SOUL.md and MEMORY.md exist; the instructions main sends (AGENTS.md, a blank line,
    SOUL.md) plus the SOUL, IDENTITY and MEMORY the Control API renders, plus the MEMORY.md seed the
    seat writes on its verify turn, fit the non-main bootstrap budget (16000; control-api
    specialists.js PACK_SEAT_BOOTSTRAP) with a margin for longer ids and names.

  python3 tools/check-specialist-templates.py [--self-test]
"""

import json
import os
import re
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TEMPLATES = os.path.join(
    ROOT, "spoke-base", "skills", "runtime-specialists", "templates"
)
BASELINE = [
    "rag-search",
    "recall",
    "memory-topology",
    "board-conventions",
    "workflow-board",
    "work-topology",
]
SPAWN_DEFAULT = ["engineering", "reviewer"]
LANES = {"plan", "review", "coding"}
ID_RE = re.compile(r"^[a-z][a-z0-9-]{0,30}$")
TOOL_RE = re.compile(r"^[a-z][a-z0-9_]{0,80}$")
TEMPLATE_DATA_ACCESS = (
    "workspace",
    "sharepoint",
    "gdrive",
    "books",
    "bank",
    "crm",
    "gmail",
    "gcal",
    "outlook",
    "pageforge",
)
TEMPLATE_EXCLUSIVE_DOMAINS = ("books", "bank", "crm", "gmail", "outlook", "pageforge")
LANE_CONTRACT_BOUNDS = {
    "owns": 120,
    "doesNotOwn": 120,
    "handoffRule": 160,
    "toolPosture": 120,
}
OUTLOOK_REQUIRED_DENIES = (
    "outlook_send_mail",
    "outlook_cancel_event",
    "outlook_save_attachment_to_sharepoint",
    "outlook_create_event",
    "outlook_update_event",
)
BUDGET = 16000
MARGIN = 1000  # room for a longer id, name, identity and a future platform SOUL layer
NOT_IN_BODY = [
    "id",
    "name",
    "requestedBy",
    "instructions",
    "dataAccess",
    "extraTools",
    "crons",
]
# The Control API's fallback SOUL layers (specialists.js platformSoulLayers); a pack's own layers may be longer,
# which MARGIN covers.
SOUL_LAYERS = [
    "You are a specialist on this spoke. People talk to main. You do not post in chat channels.",
    "Do the work you were delegated. Leave the result where main can read it. Do not invent tools or data access.",
    "Results that belong on a board go on the card.",
]


def shipped_skills():
    names = set()
    for base, dirs, _ in os.walk(ROOT):
        rel = os.path.relpath(base, ROOT)
        if rel.startswith((".git", ".build", "node_modules")):
            continue
        if os.path.basename(base) == "skills":
            names.update(d for d in dirs)
    return names


def check_role(path, skills_known):
    role = os.path.basename(path)
    errs = []
    tj = os.path.join(path, "template.json")
    try:
        t = json.load(open(tj, encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return [f"{role}: template.json: {exc}"]
    for key in ("role", "version", "defaults", "fill", "body", "verify", "notIncluded"):
        if key not in t:
            errs.append(f"{role}: template.json missing {key}")
    if errs:
        return errs
    if t["role"] != role:
        errs.append(f"{role}: role field is {t['role']!r}")
    d = t["defaults"]
    if not ID_RE.match(str(d.get("id", ""))) or d.get("id") in ("main", "engineering"):
        errs.append(f"{role}: defaults.id {d.get('id')!r} is not a valid specialist id")
    if not d.get("name") or len(d["name"]) > 80:
        errs.append(f"{role}: defaults.name missing or over 80 characters")
    dda = t.get("defaultDataAccess")
    if (
        not isinstance(dda, list)
        or not dda
        or len(dda) != len(set(dda))
        or any(not isinstance(x, str) or x not in TEMPLATE_DATA_ACCESS for x in dda)
        or "workspace" not in dda
    ):
        errs.append(
            f"{role}: defaultDataAccess must be a unique non-empty list including 'workspace' from {list(TEMPLATE_DATA_ACCESS)}"
        )
        dda_set = set()
    else:
        dda_set = set(dda)
    ex = t.get("exclusiveDomains")
    if ex is not None:
        if (
            not isinstance(ex, list)
            or len(ex) != len(set(ex))
            or any(
                not isinstance(x, str) or x not in TEMPLATE_EXCLUSIVE_DOMAINS
                for x in ex
            )
        ):
            errs.append(
                f"{role}: exclusiveDomains must be a unique list from {list(TEMPLATE_EXCLUSIVE_DOMAINS)}"
            )
        elif dda_set:
            missing_dda = [x for x in ex if x not in dda_set]
            if missing_dda:
                errs.append(
                    f"{role}: exclusiveDomains {missing_dda} must appear in defaultDataAccess"
                )
    lc = t.get("laneContract")
    if not isinstance(lc, dict):
        errs.append(f"{role}: laneContract is required and must be an object")
    else:
        extra = sorted(set(lc.keys()) - set(LANE_CONTRACT_BOUNDS.keys()))
        if extra:
            errs.append(f"{role}: laneContract has unknown field(s): {extra}")
        for field, max_len in LANE_CONTRACT_BOUNDS.items():
            val = lc.get(field)
            if (
                not isinstance(val, str)
                or not val.strip()
                or len(val.strip()) > max_len
            ):
                errs.append(
                    f"{role}: laneContract.{field} must be 1-{max_len} characters"
                )
    denied = t.get("deniedTools")
    if denied is not None:
        if (
            not isinstance(denied, list)
            or len(denied) != len(set(denied))
            or any(not isinstance(x, str) or not TOOL_RE.match(x) for x in denied)
        ):
            errs.append(f"{role}: deniedTools must be a unique list of tool names")
    if role == "outlook":
        denied_set = set(denied) if isinstance(denied, list) else set()
        missing_denies = [x for x in OUTLOOK_REQUIRED_DENIES if x not in denied_set]
        if missing_denies:
            errs.append(
                f"{role}: deniedTools must include ADR-020 Outlook deny list; missing {missing_denies}"
            )
        if "sharepoint" in dda_set or "gdrive" in dda_set:
            errs.append(
                f"{role}: mail specialist must not bundle sharepoint or gdrive in defaultDataAccess"
            )
    if role == "gmail":
        if "gdrive" in dda_set or "sharepoint" in dda_set:
            errs.append(
                f"{role}: gmail specialist must not bundle gdrive or sharepoint in defaultDataAccess"
            )
        if not {"gmail", "gcal"}.issubset(dda_set):
            errs.append(
                f"{role}: gmail specialist defaultDataAccess must include gmail and gcal"
            )
    if role == "pageforge":
        if "sharepoint" in dda_set or "gdrive" in dda_set:
            errs.append(
                f"{role}: pageforge specialist must not bundle sharepoint or gdrive in defaultDataAccess"
            )
        if "pageforge" not in dda_set:
            errs.append(
                f"{role}: pageforge specialist defaultDataAccess must include pageforge"
            )
    b = t["body"]
    for key in NOT_IN_BODY:
        if key in b:
            errs.append(
                f"{role}: body must not carry {key} (main fills it, or the person asks for it)"
            )
    desc = str(b.get("description", ""))
    if "send" not in desc.lower() or "do not" not in desc.lower() or len(desc) > 500:
        errs.append(
            f"{role}: body.description must contain 'send' and 'do not' within 500 characters"
        )
    if not b.get("delegate") or len(b["delegate"]) > 400:
        errs.append(f"{role}: body.delegate missing or over 400 characters")
    if b.get("modelTier") not in LANES:
        errs.append(
            f"{role}: body.modelTier {b.get('modelTier')!r} not in {sorted(LANES)}"
        )
    skills = b.get("skills") or []
    missing = [s for s in BASELINE if s not in skills]
    if missing:
        errs.append(f"{role}: body.skills lacks the baseline {missing}")
    doc_skills = {s for v in (t.get("documentSkills") or {}).values() for s in v}
    if len(set(skills) | doc_skills) > 20:
        errs.append(f"{role}: more than 20 skills with documentSkills")
    unknown = sorted((set(skills) | doc_skills) - skills_known)
    if unknown:
        errs.append(f"{role}: skills no pack in this repo ships: {unknown}")
    spawn = b.get("canSpawn") or []
    rule = t.get("canSpawnRule")
    if rule is not None and rule != "roster":
        errs.append(f"{role}: canSpawnRule {rule!r} must be 'roster' or absent")
    if any(s not in spawn for s in SPAWN_DEFAULT):
        errs.append(f"{role}: body.canSpawn must hold {SPAWN_DEFAULT}")
    if "main" in spawn or d.get("id") in spawn:
        errs.append(f"{role}: body.canSpawn names main or the seat itself")
    texts = {}
    for name in ("AGENTS.md", "SOUL.md", "MEMORY.md"):
        try:
            texts[name] = open(os.path.join(path, name), encoding="utf-8").read()
        except OSError:
            errs.append(f"{role}: {name} missing")
    if errs:
        return errs
    instructions = texts["AGENTS.md"].strip() + "\n\n" + texts["SOUL.md"].strip()
    name = d["name"]
    soul = f"# SOUL\n\n{chr(10).join(x + chr(10) for x in SOUL_LAYERS)}\nSpecialty: {name}. {b['delegate']}\n"
    identity = f"# IDENTITY\n\n- Name: {name}\n"
    memory_default = (
        f"# MEMORY\n\nNo notes yet. Record durable facts about {name}'s work here.\n"
    )
    total = (
        len(instructions)
        + 1
        + len(soul)
        + len(identity)
        + max(len(memory_default), len(texts["MEMORY.md"]))
    )
    if total + MARGIN > BUDGET:
        errs.append(
            f"{role}: bootstrap {total} characters + margin {MARGIN} is over the non-main budget {BUDGET}"
        )
    else:
        print(
            f"check-specialist-templates: {role} {t['version']}: ok (bootstrap {total} of {BUDGET}, {len(skills)} skills)"
        )
    return errs


def run(templates_dir):
    known = shipped_skills()
    roles = sorted(e.path for e in os.scandir(templates_dir) if e.is_dir())
    if not roles:
        return ["no role templates found"]
    errs = []
    for r in roles:
        errs += check_role(r, known)
    return errs


def self_test():
    src = os.path.join(TEMPLATES, "website")
    with tempfile.TemporaryDirectory() as tmp:
        bad = os.path.join(tmp, "website")
        os.makedirs(bad)
        for name in ("AGENTS.md", "SOUL.md", "MEMORY.md"):
            open(os.path.join(bad, name), "w").write(
                open(os.path.join(src, name)).read()
            )
        t = json.load(open(os.path.join(src, "template.json")))
        t["body"]["skills"] = ["website-module"]
        t["body"]["canSpawn"] = ["main"]
        t["body"]["description"] = "Website work."
        t["body"]["extraTools"] = ["planka/*"]
        t["canSpawnRule"] = "rostr"
        t["defaultDataAccess"] = ["workspace"]
        t["exclusiveDomains"] = ["gmail"]
        t["laneContract"] = {"owns": "x" * 121, "extra": "nope"}
        json.dump(t, open(os.path.join(bad, "template.json"), "w"))
        bad_outlook = os.path.join(tmp, "outlook")
        os.makedirs(bad_outlook)
        for name in ("AGENTS.md", "SOUL.md", "MEMORY.md"):
            open(os.path.join(bad_outlook, name), "w").write(
                open(os.path.join(src, name)).read()
            )
        ot = json.load(open(os.path.join(src, "template.json")))
        ot["role"] = "outlook"
        ot["defaults"] = {"id": "outlook", "name": "Mail"}
        ot["defaultDataAccess"] = ["workspace", "outlook", "sharepoint"]
        ot["exclusiveDomains"] = ["outlook"]
        ot["deniedTools"] = ["outlook_send_mail"]
        ot["laneContract"] = {
            "owns": "Outlook mail",
            "doesNotOwn": "Send",
            "handoffRule": "Delegate mail in one turn",
            "toolPosture": "Read and draft",
        }
        json.dump(ot, open(os.path.join(bad_outlook, "template.json"), "w"))
        bad_pf = os.path.join(tmp, "pageforge")
        os.makedirs(bad_pf)
        for name in ("AGENTS.md", "SOUL.md", "MEMORY.md"):
            with (
                open(os.path.join(src, name), encoding="utf-8") as fh_in,
                open(os.path.join(bad_pf, name), "w", encoding="utf-8") as fh_out,
            ):
                fh_out.write(fh_in.read())
        with open(os.path.join(src, "template.json"), encoding="utf-8") as fh_in:
            pt = json.load(fh_in)
        pt["role"] = "pageforge"
        pt["defaults"] = {"id": "pageforge", "name": "PageForge"}
        pt["defaultDataAccess"] = ["workspace", "pageforge", "sharepoint", "gdrive"]
        pt["exclusiveDomains"] = ["pageforge"]
        pt["laneContract"] = {
            "owns": "draw.io diagrams",
            "doesNotOwn": "Publish",
            "handoffRule": "Delegate diagram briefs in one turn",
            "toolPosture": "Typed pageforge tools",
        }
        with open(
            os.path.join(bad_pf, "template.json"), "w", encoding="utf-8"
        ) as fh_out:
            json.dump(pt, fh_out)
        errs = run(tmp)
    want = [
        "lacks the baseline",
        "canSpawn must hold",
        "'send' and 'do not'",
        "must not carry extraTools",
        "canSpawnRule",
        "must appear in defaultDataAccess",
        "laneContract has unknown field",
        "laneContract.owns must be 1-120",
        "laneContract.doesNotOwn must be 1-120",
        "ADR-020 Outlook deny list",
        "must not bundle sharepoint or gdrive",
        "pageforge specialist must not bundle sharepoint or gdrive",
    ]
    miss = [w for w in want if not any(w in e for e in errs)]
    if miss:
        sys.exit(f"self-test: the checker accepted a bad template ({miss})")
    print("check-specialist-templates: self-test ok")


if __name__ == "__main__":
    if "--self-test" in sys.argv:
        self_test()
    errors = run(TEMPLATES)
    if errors:
        print("\n".join(errors), file=sys.stderr)
        sys.exit(1)
