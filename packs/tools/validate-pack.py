#!/usr/bin/env python3
"""Validate a pack directory against schemas/pack.schema.json and cross-check the
manifest against the files on disk.

    tools/validate-pack.py <pack-dir> [--composed] [--strict-persona-tools]

Checks (all fatal):
  - pack.yaml parses and validates against the JSON schema
  - every skills[] entry has skills/<name>/SKILL.md (or groups/<group>/skills/<name>/SKILL.md
    when `group` is set) whose frontmatter `name` matches, and its verification fixture or
    test script exists
  - optional sharedSkills[] and personas[].skills ids must name skills listed in skills[] (or
    an inherited skill id after compose); personas[].delegation.spawnTargets ids should be
    persona ids of this pack when the pack lists personas
  - every groups[] id is referenced by at least one skill and every skill group exists
  - every plugins[] path holds openclaw.plugin.json with the same id
  - every personas[] template exists; placeholders used in templates are declared
  - overlayDefaults[] exist
  - templates.* exist, their placeholders are declared (templates.placeholders or the built-ins
    TENANT_NAME/TENANT_SLUG/TENANT_HOSTNAME), and templates.environment stays under the bootstrap budget
  - `extends` names a sibling pack directory (spoke-base, hub, departments/<x>, tenants/<x>)
  - `composes` (tenant packs) names existing packs that extend the same base
  - no directory under skills/ or groups/*/skills/ is unlisted (a shipped skill nobody owns).
    A directory with no SKILL.md is allowed when it is an inherited skill (extends or composes):
    compose-pack copies the child tree last, so those files merge into the inherited skill.
    That is how a tenant overlays skills/website-module/references/design-brief.md. A SKILL.md
    in that directory is a skill and must be listed.
  - crons[] (pack-declared gateway automations, plan C06): unique names and declarationKeys, a
    5-field cron or an every interval (never both, never a 6-field expression), session isolated,
    lightContext true, bounded timeoutSeconds, agent is a persona of the pack (or inherited),
    costEstimateUsdMonthly, approvedBy when that estimate is over 25, expires when necessity is
    temporary or ops-temporary, cadenceOverride when every is 30 minutes or faster, and no
    watchdog or polling job name
  - when main's AGENTS.md has a `spawnable:` line, that id list equals delegation.spawnTargets
    and, when defaults/agents.local.json5 lists main's allowAgents, that list too
  - a persona whose AGENTS.md has a `## Never say to people` section (comma-separated terms up to the
    first full stop): none of those terms (whole words, any case) in its SOUL, IDENTITY, MEMORY or
    shipped USER.md, nor in the frontmatter description of any skill in its personas[].skills (this
    pack or its base), since OpenClaw puts those descriptions into the persona's system prompt
  - bootstrap budgets (gateway templates PRD F6, card GT02): each persona's template files (SOUL,
    AGENTS, IDENTITY, MEMORY, TOOLS, USER; placeholders counted at their maximum) sum to at most 8000
    characters for `main` and 16000 for any other persona, and no file is over OpenClaw's per-file
    bootstrapMaxChars (20000). OpenClaw's bootstrapTotalMaxChars caps one agent's injected set, so the
    per-persona limits sit under it by construction. A pack not yet rebuilt from the template carries
    `bootstrapBudget.exempt: <reason>`; its sizes are printed, not enforced. The human-reply fragment
    is counted inside SOUL at the size compose-pack splices in
  - human replies: every persona SOUL.md contains exactly one `<!-- human-reply -->` line (the
    shared fragment spoke-base/templates/human-reply.md). compose-pack splices that file into the
    image, which is what OpenClaw injects. A composed pack's SOUL must contain the fragment itself.
    The fragment must not use a term any persona lists under "Never say to people"
  - runtime pin: `compatibility.openclaw` contains OPENCLAW_VERSION from
    services/gateway-image/build.yaml (the version the gateway image installs). The range is the
    form the manifests use: space-separated comparators, all of which must hold, each
    `>=`, `>`, `<=`, `<` or `=` (or no operator, meaning `=`) and a plain `X.Y.Z`. Any other form
    (`||`, `^`, `~`, wildcards, a pre-release tag) fails, because it cannot be checked here. The
    schema already requires the field, so a manifest without it fails before this check. When
    build.yaml is not next to packs/ (the pack tree checked out on its own) there is no pin to
    compare with and the check is skipped with a note on stderr; a build.yaml that is present
    but carries no usable OPENCLAW_VERSION fails
With --self-test the bootstrap budgets, the cron rules and the per-persona MCP rule (a persona may not allow another
persona's `<server>-<id>/*` entry, plan C13) are exercised against in-memory manifests (invalid: 6-field cron,
missing declarationKey, session main, both cron and every, duplicate key; valid: one hub-style job).
The runtime pin rule is exercised with a range below the pin, ranges containing it, and ranges above it.
With --composed the pack is a compose-pack.sh output: `extends`/`inherit` are already
resolved and fixtures are not expected next to it, so fixture existence is skipped.
Persona seed entries in defaults/agents.local.json5 are checked for a tools block and
tools.fs.workspaceOnly: true. Those findings print as warnings and leave the exit
status unchanged. --strict-persona-tools, or AXLE_VALIDATE_PACK_STRICT_PERSONA_TOOLS
set to 1, true, or yes, treats the same findings as errors.
"""

import json
import os
import re
import sys

import yaml

try:
    import jsonschema
except ImportError:  # pragma: no cover
    sys.exit("python3-jsonschema is required (pip install jsonschema pyyaml)")

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCHEMA = os.path.join(ROOT, "schemas", "pack.schema.json")
PLACEHOLDER_RE = re.compile(r"\{([A-Z][A-Z0-9_]*)\}")
# Bootstrap budgets (gateway templates PRD F6, cohort PRD F6): characters per persona, per file,
# runtime Specialist Directory reserve in main's AGENTS.md (1500 chars matching sidecar
# SPECIALIST_DIRECTORY_MAX; formerly TOOLS.md, retired in OpenClaw 2026.10.35),
# and the rendered length a placeholder is counted at (tenant names, hostnames and emails fit in 64).
BOOTSTRAP_MAIN_MAX = 8000
BOOTSTRAP_MAIN_TOOLS_RESERVE = 1500
BOOTSTRAP_PERSONA_MAX = 16000
BOOTSTRAP_FILE_MAX = 20000
PLACEHOLDER_MAX = 64
# One shared human-reply fragment. Source SOULs carry the marker; compose-pack splices the file
# into the image so OpenClaw injects it with SOUL (a human session). Sub-agents do not receive SOUL.
# The gateway image's build file: buildArgs.OPENCLAW_VERSION is the OpenClaw version every spoke runs.
GATEWAY_BUILD = os.path.join(
    os.path.dirname(ROOT), "services", "gateway-image", "build.yaml"
)
PLAIN_VERSION_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
COMPARATOR_RE = re.compile(r"^(>=|<=|>|<|=)?([0-9]+\.[0-9]+\.[0-9]+)$")
HUMAN_REPLY_MARKER = "<!-- human-reply -->"
HUMAN_REPLY_FILE = os.path.join(ROOT, "spoke-base", "templates", "human-reply.md")
HUMAN_REPLY_PHRASES = (
    "only when you reply to a human",
    "coding agent",
    "No fluff",
    "flattery",
    "over-praise",
    "blunt truth",
    "feelings",
    "emotional state",
    "push back",
)


def human_reply_body():
    """The shared fragment, trailing newline included, or '' when the file is missing."""
    if not os.path.isfile(HUMAN_REPLY_FILE):
        return ""
    return open(HUMAN_REPLY_FILE, encoding="utf-8").read().strip() + "\n"


def splice_human_reply(text, body=None):
    """Replace the single marker line with the fragment. Raises ValueError when the marker count is not 1."""
    body = human_reply_body() if body is None else body
    lines = text.splitlines(keepends=True)
    idx = [i for i, line in enumerate(lines) if line.strip() == HUMAN_REPLY_MARKER]
    if len(idx) != 1:
        raise ValueError(f"expected one {HUMAN_REPLY_MARKER!r} line, found {len(idx)}")
    lines[idx[0]] = body if body.endswith("\n") else body + "\n"
    return "".join(lines)


def soul_for_budget(text, body):
    """SOUL as composed: the marker counts as the fragment it splices in."""
    if not body or HUMAN_REPLY_MARKER not in text or body.strip() in text:
        return text
    try:
        return splice_human_reply(text, body)
    except ValueError:
        return text


def human_reply_soul_errors(pid, rel, text, composed, body):
    """One persona's SOUL either includes the marker (source) or the spliced fragment (composed)."""
    if not text and text != "":
        return []
    if composed:
        if not body or body.strip() not in text:
            return [f"persona {pid}: {rel} is missing the shared human-reply fragment"]
        if any(line.strip() == HUMAN_REPLY_MARKER for line in text.splitlines()):
            return [f"persona {pid}: {rel} still has an unspliced {HUMAN_REPLY_MARKER}"]
        return []
    n = sum(1 for line in text.splitlines() if line.strip() == HUMAN_REPLY_MARKER)
    errs = []
    if n != 1:
        errs.append(
            f"persona {pid}: {rel} must contain exactly one {HUMAN_REPLY_MARKER} line "
            f"(spoke-base/templates/human-reply.md); found {n}"
        )
    if body and body.strip() in text:
        errs.append(
            f"persona {pid}: {rel} copies the human-reply text; keep the {HUMAN_REPLY_MARKER} line only"
        )
    return errs


def human_reply_errors(pack_dir, manifest, composed=False):
    """Every gateway persona's human-facing SOUL includes the shared fragment, and the fragment is intact."""
    errors = []
    body = human_reply_body()
    if not body:
        return ["spoke-base/templates/human-reply.md is missing"]
    missing = [p for p in HUMAN_REPLY_PHRASES if p not in body]
    if missing:
        errors.append(
            f"templates/human-reply.md is missing required phrases: {missing}"
        )
    for persona in manifest.get("personas") or []:
        if not isinstance(persona, dict):
            continue
        rel = (persona.get("templates") or {}).get("soul")
        if not rel:
            continue
        path = os.path.join(pack_dir, rel)
        if not os.path.isfile(path):
            continue
        text = open(path, encoding="utf-8").read()
        errors.extend(
            human_reply_soul_errors(persona.get("id", "?"), rel, text, composed, body)
        )
        if not composed:
            agents_rel = (persona.get("templates") or {}).get("agents")
            if agents_rel and os.path.isfile(os.path.join(pack_dir, agents_rel)):
                terms = never_say_terms(
                    open(os.path.join(pack_dir, agents_rel), encoding="utf-8").read()
                )
                errors.extend(
                    never_say_findings(
                        terms,
                        {f"persona {persona.get('id')}: human-reply fragment": body},
                    )
                )
    return errors


def plain_version(text):
    """`X.Y.Z` as a tuple of ints, or None for anything else (a pre-release tag included)."""
    m = PLAIN_VERSION_RE.match(text) if isinstance(text, str) else None
    return tuple(int(g) for g in m.groups()) if m else None


def range_contains(range_text, version):
    """Whether a simple comparator range holds `version` (a tuple from plain_version).

    Returns (True, None), (False, <the comparator that fails>), or (None, <why the range
    cannot be read>). Comparators are separated by spaces and all must hold.
    """
    parts = range_text.split() if isinstance(range_text, str) else []
    if not parts:
        return None, "the range is empty"
    failed = None
    for part in parts:
        m = COMPARATOR_RE.match(part)
        bound = plain_version(m.group(2)) if m else None
        if bound is None:
            return (
                None,
                f"{part!r} is not a comparator this check reads (>=, >, <=, <, = and X.Y.Z)",
            )
        op = m.group(1) or "="
        holds = {
            ">=": version >= bound,
            ">": version > bound,
            "<=": version <= bound,
            "<": version < bound,
            "=": version == bound,
        }[op]
        if not holds and failed is None:
            failed = part
    return (False, failed) if failed else (True, None)


def pinned_openclaw_version(path=GATEWAY_BUILD):
    """(version text, error). (None, None) when the gateway image build file is not there."""
    if not os.path.isfile(path):
        return None, None
    try:
        with open(path, encoding="utf-8") as fh:
            doc = yaml.safe_load(fh)
    except (OSError, yaml.YAMLError) as e:
        return None, f"runtime pin: cannot read {path}: {e}"
    args = doc.get("buildArgs") if isinstance(doc, dict) else None
    pin = args.get("OPENCLAW_VERSION") if isinstance(args, dict) else None
    if plain_version(pin) is None:
        return (
            None,
            f"runtime pin: {path} has no buildArgs.OPENCLAW_VERSION of the form X.Y.Z (found {pin!r})",
        )
    return pin, None


def openclaw_pin_errors(manifest, pin):
    """compatibility.openclaw must contain the pinned OpenClaw version."""
    declared = (manifest.get("compatibility") or {}).get("openclaw")
    if declared is None:
        return [
            "compatibility.openclaw: missing, so the pack names no runtime it supports"
        ]
    pin_tuple = plain_version(pin)
    if pin_tuple is None:
        return [f"runtime pin: {pin!r} is not a plain X.Y.Z version"]
    ok, why = range_contains(declared, pin_tuple)
    if ok:
        return []
    if ok is None:
        return [f"compatibility.openclaw {declared!r}: {why}"]
    return [
        f"compatibility.openclaw {declared!r} does not contain the pinned OpenClaw {pin}"
        f" (services/gateway-image/build.yaml OPENCLAW_VERSION): {why} fails"
    ]


def frontmatter(path):
    txt = open(path, encoding="utf-8").read()
    if not txt.startswith("---\n"):
        return None
    end = txt.find("\n---", 4)
    if end < 0:
        return None
    try:
        return yaml.safe_load(txt[4:end]) or {}
    except yaml.YAMLError:
        return None


def find_pack_dir(name):
    for cand in (
        os.path.join(ROOT, name),
        os.path.join(ROOT, "departments", name),
        os.path.join(ROOT, "tenants", name),
    ):
        if os.path.isfile(os.path.join(cand, "pack.yaml")):
            return cand
    return None


def _inherit_wants(inherit, key, item_id):
    sel = (inherit or {}).get(key, "all")
    if sel == "all":
        return True
    if sel == "none":
        return False
    return item_id in sel


def skill_rel_dir(skill):
    name = skill.get("name") if isinstance(skill, dict) else None
    if not name:
        return None
    if skill.get("group"):
        return f"groups/{skill['group']}/skills/{name}"
    return f"skills/{name}"


def inherited_skill_dirs(manifest):
    """Skill directories this pack inherits from extends and composes, after inherit filters.

    A child may ship extra files in one of these directories with no SKILL.md. compose-pack
    copies the child tree last, so the files merge into the inherited skill and a seat that
    loads that skill name reads them. The child's own skills[] are not included.
    """
    out = set()
    if not manifest.get("extends"):
        return out

    def add_from(pack_manifest, inherit):
        for skill in pack_manifest.get("skills") or []:
            if not isinstance(skill, dict) or not skill.get("name"):
                continue
            if not _inherit_wants(inherit, "skills", skill["name"]):
                continue
            if skill.get("group") and not _inherit_wants(
                inherit, "groups", skill["group"]
            ):
                continue
            rel = skill_rel_dir(skill)
            if rel:
                out.add(rel)

    base_dir = find_pack_dir(manifest["extends"])
    if base_dir:
        base_manifest = (
            yaml.safe_load(open(os.path.join(base_dir, "pack.yaml"), encoding="utf-8"))
            or {}
        )
        add_from(base_manifest, manifest.get("inherit") or {})
    for name in manifest.get("composes") or []:
        composed_dir = find_pack_dir(name)
        if composed_dir is None:
            continue
        composed_manifest = (
            yaml.safe_load(
                open(os.path.join(composed_dir, "pack.yaml"), encoding="utf-8")
            )
            or {}
        )
        add_from(
            composed_manifest, (manifest.get("composeInherit") or {}).get(name) or {}
        )
    return out


def unlisted_skill_dir_error(rel, has_skill_md, inherited):
    """None when an inherited skill directory ships extra files and no SKILL.md."""
    if not has_skill_md and rel in inherited:
        return None
    return f"{rel} is shipped but not listed in skills[] (no owner, no verification)"


CRON_FIELD_RE = re.compile(
    r"^(\*|[0-9]+)(-[0-9]+)?(/[0-9]+)?(,(\*|[0-9]+)(-[0-9]+)?(/[0-9]+)?)*$"
)
EVERY_RE = re.compile(r"^([1-9][0-9]*)(m|h|d)$")
SPAWNABLE_RE = re.compile(r"^spawnable:\s*([^#\n]+)", re.M)
WATCHDOG_NAME_RE = re.compile(r"watchdog|polling|poll-", re.I)


def every_minutes(spec):
    match = EVERY_RE.match(str(spec))
    if not match:
        return None
    count, unit = int(match.group(1)), match.group(2)
    if unit == "m":
        return count
    if unit == "h":
        return count * 60
    return count * 1440


def spawnable_ids(text):
    """Persona ids from a `spawnable:` line, or None when main has not opted into the check."""
    found = SPAWNABLE_RE.findall(text or "")
    if not found:
        return None
    ids = []
    for chunk in found:
        ids.extend(
            part.strip().strip("`")
            for part in re.split(r"[\s,]+", chunk)
            if part.strip()
        )
    return ids


def allow_agents(text):
    """First allowAgents list in an agents.local.json5 file (main's, in the packs we ship)."""
    match = re.search(r"allowAgents:\s*\[([^\]]*)\]", text or "")
    if not match:
        return None
    return re.findall(r"['\"]([a-z0-9-]+)['\"]", match.group(1))


def json5_to_json(text):
    """Convert the JSON5 subset used by pack overlay seeds into JSON text."""
    out = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if c == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if c == "/" and nxt == "*":
            i += 2
            while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                i += 1
            i += 2
            continue
        if c in "\"'":
            quote = c
            chunk = ['"']
            i += 1
            while i < n and text[i] != quote:
                if text[i] == "\\":
                    esc = text[i + 1] if i + 1 < n else ""
                    if esc == quote:
                        chunk.append("'" if quote == "'" else '\\"')
                    elif esc == "\n":
                        pass
                    else:
                        chunk.append("\\" + esc)
                    i += 2
                    continue
                if text[i] == '"' and quote == "'":
                    chunk.append('\\"')
                else:
                    chunk.append(text[i])
                i += 1
            i += 1
            chunk.append('"')
            out.append("".join(chunk))
            continue
        if c.isalpha() or c in "_$":
            j = i
            while j < n and (text[j].isalnum() or text[j] in "_$"):
                j += 1
            word = text[i:j]
            k = j
            while k < n and text[k].isspace():
                k += 1
            if k < n and text[k] == ":" and word not in ("true", "false", "null"):
                out.append(f'"{word}"')
                i = j
                continue
            if word in ("Infinity", "NaN"):
                raise ValueError(f"json5: {word} is not supported")
            out.append(word)
            i = j
            continue
        if c == ",":
            k = i + 1
            while True:
                while k < n and text[k].isspace():
                    k += 1
                if k + 1 < n and text[k] == "/" and text[k + 1] == "/":
                    while k < n and text[k] != "\n":
                        k += 1
                    continue
                if k + 1 < n and text[k] == "/" and text[k + 1] == "*":
                    k += 2
                    while k + 1 < n and not (text[k] == "*" and text[k + 1] == "/"):
                        k += 1
                    k += 2
                    continue
                break
            if k < n and text[k] in "}]":
                i += 1
                continue
        if c == "+" and nxt.isdigit():
            i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def parse_json5(text):
    converted = json5_to_json(text or "")
    if not converted.strip():
        return {}
    return json.loads(converted)


def persona_seed_tool_findings(text):
    """Report seed entries with no tools block or without fs.workspaceOnly: true."""
    findings = []
    try:
        doc = parse_json5(text)
    except (ValueError, json.JSONDecodeError) as err:
        return [f"defaults/agents.local.json5: cannot read persona seed ({err})"]
    entries = doc.get("entries") if isinstance(doc, dict) else None
    if not isinstance(entries, dict):
        return findings
    for pid, entry in entries.items():
        if not isinstance(entry, dict):
            findings.append(
                f"defaults/agents.local.json5: persona seed entry {pid} has no tool policy block"
            )
            continue
        tools = entry.get("tools")
        if not isinstance(tools, dict):
            findings.append(
                f"defaults/agents.local.json5: persona seed entry {pid} has no tool policy block"
            )
            continue
        fs_policy = tools.get("fs")
        workspace_only = (
            fs_policy.get("workspaceOnly") if isinstance(fs_policy, dict) else None
        )
        if workspace_only is not True:
            findings.append(
                f"defaults/agents.local.json5: persona seed entry {pid} is missing fs.workspaceOnly"
            )
    return findings


def persona_seed_strict_enabled(argv=None, env=None):
    argv = sys.argv if argv is None else argv
    env = os.environ if env is None else env
    if "--strict-persona-tools" in argv:
        return True
    value = str(env.get("AXLE_VALIDATE_PACK_STRICT_PERSONA_TOOLS", "")).strip().lower()
    return value in ("1", "true", "yes")


def persona_seed_tool_findings_for_pack(pack_dir):
    path = os.path.join(pack_dir, "defaults", "agents.local.json5")
    if not os.path.isfile(path):
        return []
    try:
        with open(path, encoding="utf-8") as handle:
            text = handle.read()
    except OSError as err:
        return [f"defaults/agents.local.json5: cannot read persona seed ({err})"]
    return persona_seed_tool_findings(text)


def cron_errors(manifest):
    """Cross-checks on crons[] beyond the JSON schema (the schema already pins the shapes)."""
    errors = []
    names, keys = set(), set()
    personas = {p["id"] for p in manifest.get("personas", [])}
    inherits_personas = (
        bool(manifest.get("extends"))
        and (manifest.get("inherit") or {}).get("personas", "all") != "none"
    )
    for i, c in enumerate(manifest.get("crons", []) or []):
        where = f"crons[{i}] ({c.get('name', '?')})"
        if c.get("name") in names:
            errors.append(f"{where}: duplicate name")
        names.add(c.get("name"))
        if c.get("declarationKey") in keys:
            errors.append(
                f"{where}: duplicate declarationKey {c.get('declarationKey')}"
            )
        keys.add(c.get("declarationKey"))
        if ("cron" in c) == ("every" in c):
            errors.append(f"{where}: exactly one of cron or every")
        if "cron" in c:
            fields = str(c["cron"]).split()
            if len(fields) != 5:
                errors.append(
                    f"{where}: cron must have 5 fields (minute hour dom month dow), got {len(fields)}"
                )
            else:
                for f in fields:
                    if not CRON_FIELD_RE.match(f):
                        errors.append(f"{where}: bad cron field {f!r}")
        if c.get("session") != "isolated":
            errors.append(f"{where}: session must be isolated")
        if c.get("lightContext") is not True:
            errors.append(f"{where}: lightContext must be true")
        if (
            not isinstance(c.get("timeoutSeconds"), int)
            or not 60 <= c["timeoutSeconds"] <= 3600
        ):
            errors.append(
                f"{where}: timeoutSeconds must be an integer between 60 and 3600"
            )
        agent = c.get("agent")
        if agent and personas and agent not in personas and not inherits_personas:
            errors.append(
                f"{where}: agent {agent} is not a persona of this pack ({', '.join(sorted(personas))})"
            )
        if WATCHDOG_NAME_RE.search(str(c.get("name") or "")):
            errors.append(f"{where}: watchdog or polling jobs must not be agent turns")
        estimate = c.get("costEstimateUsdMonthly")
        if isinstance(estimate, bool) or not isinstance(estimate, (int, float)):
            errors.append(
                f"{where}: costEstimateUsdMonthly is required (USD per month)"
            )
        elif estimate > 25 and not (
            isinstance(c.get("approvedBy"), str) and c["approvedBy"].strip()
        ):
            errors.append(
                f"{where}: costEstimateUsdMonthly {estimate} is over 25 and needs approvedBy"
            )
        necessity = c.get("necessity") or "ops"
        if necessity in ("temporary", "ops-temporary") and not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}", str(c.get("expires") or "")
        ):
            errors.append(f"{where}: necessity {necessity} needs expires YYYY-MM-DD")
        if "every" in c:
            minutes = every_minutes(c.get("every"))
            override = c.get("cadenceOverride")
            if (
                minutes is not None
                and minutes <= 30
                and not (isinstance(override, str) and len(override.strip()) >= 10)
            ):
                errors.append(
                    f"{where}: agentTurn every {c.get('every')} is 30 minutes or faster and needs cadenceOverride"
                )
    return errors


def delegation_table_errors(pack_dir, manifest):
    """When main's AGENTS.md opts in with `spawnable:`, that list is the roster's spawn set."""
    errors = []
    for persona in manifest.get("personas") or []:
        if not isinstance(persona, dict) or persona.get("id") != "main":
            continue
        agents_rel = (persona.get("templates") or {}).get("agents")
        if not agents_rel:
            continue
        path = os.path.join(pack_dir, agents_rel)
        if not os.path.isfile(path):
            continue
        declared = spawnable_ids(open(path, encoding="utf-8").read())
        if declared is None:
            continue
        spawn = list((persona.get("delegation") or {}).get("spawnTargets") or [])
        if sorted(declared) != sorted(spawn):
            errors.append(
                f"persona main: spawnable line {declared} does not match delegation.spawnTargets {spawn}"
            )
        overlay = os.path.join(pack_dir, "defaults", "agents.local.json5")
        if os.path.isfile(overlay):
            allowed = allow_agents(open(overlay, encoding="utf-8").read())
            if allowed is not None and sorted(allowed) != sorted(spawn):
                errors.append(
                    f"persona main: subagents.allowAgents {allowed} does not match delegation.spawnTargets {spawn}"
                )
    return errors


def reviewer_lane_errors(manifest):
    """Reviewer seat (reviewer seat PRD R10): a persona with role `reviewer` must run on the pack's review
    model lane (`model.primary` == `modelMatrix.lanes.review`) and that lane must differ from the pack
    default, so the reviewer never shares a model with the authors it reviews. Packs that inherit their
    personas from a base are checked after composition (the composed manifest carries them)."""
    errors = []
    mm = manifest.get("modelMatrix") or {}
    lanes = mm.get("lanes") or {}
    review_lane = lanes.get("review")
    default = mm.get("default")
    for p in manifest.get("personas", []) or []:
        if not isinstance(p, dict) or p.get("role") != "reviewer":
            continue
        primary = (p.get("model") or {}).get("primary")
        if not review_lane:
            errors.append(
                f"persona {p['id']}: role reviewer needs modelMatrix.lanes.review"
            )
            continue
        if primary != review_lane:
            errors.append(
                f"persona {p['id']}: role reviewer must run on the review lane (model.primary {primary!r} != lanes.review {review_lane!r})"
            )
        if review_lane == default:
            errors.append(
                f"persona {p['id']}: modelMatrix.lanes.review {review_lane!r} equals the default lane; the reviewer must use a different model family"
            )
    return errors


MCP_ENTRY_RE = re.compile(r"^([a-z][a-z0-9-]*)/(\*|[a-z][a-z0-9_]*)$")


def persona_tool_errors(manifest):
    """Per-persona MCP identity (plan C13): a persona's tools.allow may name its OWN per-persona MCP
    client entry (`<server>-<its id>/*`) but never another persona's (`<server>-<other id>/*`); the
    chart renders one entry per roster persona and the gateway signs the persona, so a cross-persona
    allow-list would let one persona write under another's name."""
    errors = []
    personas = [
        p
        for p in manifest.get("personas", []) or []
        if isinstance(p, dict) and p.get("id")
    ]
    ids = sorted({p["id"] for p in personas}, key=len, reverse=True)
    for p in personas:
        allow = (
            ((p.get("tools") or {}).get("allow") or [])
            if isinstance(p.get("tools"), dict)
            else []
        )
        for entry in allow:
            m = MCP_ENTRY_RE.match(str(entry))
            if not m:
                continue
            prefix = m.group(1)
            for other in ids:
                if (
                    other != p["id"]
                    and prefix.endswith("-" + other)
                    and len(prefix) > len(other) + 1
                ):
                    errors.append(
                        f"persona {p['id']}: tools.allow entry {entry!r} names persona {other}'s MCP identity (cross-persona entries are refused)"
                    )
                    break
    return errors


CHANNEL_COMMS_SKILLS = {"mattermost": "mattermost-comms"}


def channel_comms_errors(manifest):
    """One comms standard per channel (Casey 2026-10-07): on a pack that supports Mattermost, every persona that holds
    the `message` tool and declares its own skill list carries mattermost-comms, so no chat seat posts without the
    newRoot / replyTo doctrine. A persona with no skill list loads every skill and passes. Checked on the pack's own
    channels before compose (the composed union would add the base's channels to a Teams-only tenant)."""
    errors = []
    supported = set((manifest.get("channels") or {}).get("supported") or [])
    for p in manifest.get("personas") or []:
        if not isinstance(p, dict):
            continue
        allow = (
            ((p.get("tools") or {}).get("allow") or [])
            if isinstance(p.get("tools"), dict)
            else []
        )
        skills = p.get("skills") or []
        if "message" not in allow or not skills:
            continue
        for channel, skill in CHANNEL_COMMS_SKILLS.items():
            if channel in supported and skill not in skills:
                errors.append(
                    f"persona {p.get('id', '?')}: holds `message` on a {channel} pack but its skills omit {skill}"
                )
    return errors


NEVER_SAY_HEADING = "## Never say to people"


def never_say_terms(agents_text):
    """Terms listed under `## Never say to people`: the comma-separated list up to the first full stop,
    backticks stripped. Empty when the section is absent."""
    i = agents_text.find(NEVER_SAY_HEADING)
    if i < 0:
        return []
    body = " ".join(
        agents_text[i + len(NEVER_SAY_HEADING) :].split("\n## ", 1)[0].split()
    )
    listed = re.split(r"\.(?:\s|$)", body, maxsplit=1)[0]
    return [
        t.replace("`", "").strip()
        for t in listed.split(",")
        if t.replace("`", "").strip()
    ]


def never_say_findings(terms, texts):
    """texts: {label: text}. One finding per (label, term) where the term appears as a whole word."""
    out = []
    for label, text in texts.items():
        for term in terms:
            if re.search(
                r"(?<![A-Za-z0-9_-])" + re.escape(term) + r"(?![A-Za-z0-9_-])",
                text,
                re.IGNORECASE,
            ):
                out.append(
                    f"{label}: uses {term!r}, which its AGENTS.md lists under '{NEVER_SAY_HEADING}'"
                )
    return out


def skill_description(pack_dir, manifest, sid):
    """Frontmatter description of skill `sid` from this pack or its extends chain (None if not found)."""
    seen, d, m = set(), pack_dir, manifest
    while d and d not in seen:
        seen.add(d)
        for s in m.get("skills") or []:
            if isinstance(s, dict) and s.get("name") == sid:
                base = f"groups/{s['group']}/skills" if s.get("group") else "skills"
                fm = (
                    frontmatter(os.path.join(d, base, sid, "SKILL.md"))
                    if os.path.isfile(os.path.join(d, base, sid, "SKILL.md"))
                    else None
                )
                return str((fm or {}).get("description") or "")
        d = find_pack_dir(m["extends"]) if m.get("extends") else None
        m = (
            yaml.safe_load(open(os.path.join(d, "pack.yaml"), encoding="utf-8"))
            if d
            else {}
        )
    return None


def never_say_errors(pack_dir, manifest):
    errors = []
    for p in manifest.get("personas") or []:
        if not isinstance(p, dict) or not isinstance(p.get("templates"), dict):
            continue
        agents_rel = p["templates"].get("agents")
        if not agents_rel or not os.path.isfile(os.path.join(pack_dir, agents_rel)):
            continue
        terms = never_say_terms(
            open(os.path.join(pack_dir, agents_rel), encoding="utf-8").read()
        )
        if not terms:
            continue
        texts = {}
        rels = [p["templates"].get(k) for k in ("soul", "identity", "memory")] + [
            os.path.join(os.path.dirname(agents_rel), "USER.md")
        ]
        for rel in rels:
            if rel and os.path.isfile(os.path.join(pack_dir, rel)):
                texts[f"persona {p['id']}: {rel}"] = open(
                    os.path.join(pack_dir, rel), encoding="utf-8"
                ).read()
        for sid in p.get("skills") or []:
            desc = skill_description(pack_dir, manifest, sid)
            if desc:
                texts[f"persona {p['id']}: skill {sid} description"] = desc
        errors.extend(never_say_findings(terms, texts))
    return errors


def bootstrap_sizes(texts):
    """Rendered size of one persona's bootstrap files ({key: text}), placeholders at PLACEHOLDER_MAX."""
    return {
        k: len(PLACEHOLDER_RE.sub("x" * PLACEHOLDER_MAX, t)) for k, t in texts.items()
    }


def main_reserves_tools_md(manifest, persona):
    """True when main runs runtime-specialists so sidecar injects a <=1500-char Specialist Directory into AGENTS.md (formerly TOOLS.md)."""
    if persona.get("id") != "main":
        return False
    shared = manifest.get("sharedSkills") or []
    skills = persona.get("skills")
    if "runtime-specialists" in shared:
        return True
    return isinstance(skills, list) and "runtime-specialists" in skills


def bootstrap_budget_errors(pid, sizes, *, tools_reserve=0):
    limit = BOOTSTRAP_MAIN_MAX if pid == "main" else BOOTSTRAP_PERSONA_MAX
    errs = [
        f"persona {pid}: {k} renders to {n} chars, over OpenClaw bootstrapMaxChars {BOOTSTRAP_FILE_MAX}"
        for k, n in sizes.items()
        if n > BOOTSTRAP_FILE_MAX
    ]
    effective = dict(sizes)
    if pid == "main" and tools_reserve > 0:
        effective["tools(reserve)"] = max(effective.pop("tools", 0), tools_reserve)
    total = sum(effective.values())
    if total > limit:
        detail = ", ".join(f"{k} {n}" for k, n in effective.items())
        errs.append(
            f"persona {pid}: bootstrap is {total} chars, budget {limit} ({detail})"
        )
    return errs


def pack_bootstrap_errors(pack_dir, manifest):
    """Budgets for every persona of the pack; a pack with bootstrapBudget.exempt only reports.

    A source SOUL's human-reply marker is measured as the fragment compose-pack splices in.
    When main loads runtime-specialists, 1500 chars are reserved inside main's 8000-char budget
    for the sidecar-managed Specialist Directory section in AGENTS.md (formerly TOOLS.md, retired in
    OpenClaw 2026.10.35; unless bootstrapBudget.toolsReserveExempt is set, in which case
    the pack still enforces the 8000-char ceiling and prints the reserve delta).
    """
    errs = []
    body = human_reply_body()
    budget_cfg = manifest.get("bootstrapBudget") or {}
    exempt = budget_cfg.get("exempt")
    tools_reserve_exempt = budget_cfg.get("toolsReserveExempt")
    for persona in manifest.get("personas", []) or []:
        texts = {}
        for key, rel in (persona.get("templates") or {}).items():
            path = os.path.join(pack_dir, rel)
            if os.path.isfile(path):
                text = open(path, encoding="utf-8").read()
                texts[key] = soul_for_budget(text, body) if key == "soul" else text
        sizes = bootstrap_sizes(texts)
        reserves_tools = main_reserves_tools_md(manifest, persona)
        if reserves_tools and tools_reserve_exempt:
            reserve_errs = bootstrap_budget_errors(
                persona["id"], sizes, tools_reserve=BOOTSTRAP_MAIN_TOOLS_RESERVE
            )
            for e in reserve_errs:
                print(
                    f"bootstrap budget (toolsReserveExempt: {tools_reserve_exempt}): {e}"
                )
            errs.extend(bootstrap_budget_errors(persona["id"], sizes, tools_reserve=0))
        else:
            reserve = BOOTSTRAP_MAIN_TOOLS_RESERVE if reserves_tools else 0
            errs.extend(
                bootstrap_budget_errors(persona["id"], sizes, tools_reserve=reserve)
            )
    if exempt and errs:
        for e in errs:
            print(f"bootstrap budget (exempt: {exempt}): {e}")
        return []
    return errs


def self_test():
    schema = json.load(open(SCHEMA, encoding="utf-8"))
    crons_schema = {
        "$schema": schema["$schema"],
        "$defs": schema["$defs"],
        "type": "array",
        "items": {"$ref": "#/$defs/cron"},
    }
    validator = jsonschema.Draft202012Validator(crons_schema)
    base = {"personas": [{"id": "main"}]}
    good = {
        "name": "hub-wiki-upkeep",
        "declarationKey": "axle.hub.wiki-upkeep",
        "agent": "main",
        "cron": "0 13 * * *",
        "tz": "UTC",
        "session": "isolated",
        "lightContext": True,
        "timeoutSeconds": 900,
        "costEstimateUsdMonthly": 0.72,
        "message": "Run the wiki-upkeep skill for the last 24 hours.",
    }

    def errors_for(cron):
        crons = [cron] if isinstance(cron, dict) else cron
        errs = [
            f"schema: {'/'.join(str(p) for p in e.path) or '<root>'}: {e.message}"
            for e in validator.iter_errors(crons)
        ]
        return errs + cron_errors(dict(base, crons=crons))

    cases = {
        "valid": (good, False),
        "six-field cron": (dict(good, cron="0 0 13 * * *"), True),
        "missing declarationKey": (
            {k: v for k, v in good.items() if k != "declarationKey"},
            True,
        ),
        "session main": (dict(good, session="main"), True),
        "lightContext false": (dict(good, lightContext=False), True),
        "cron and every": (dict(good, every="1h"), True),
        "every only": (
            {k: v for k, v in dict(good, every="2h").items() if k != "cron"},
            False,
        ),
        "missing cost": (
            {k: v for k, v in good.items() if k != "costEstimateUsdMonthly"},
            True,
        ),
        "hot every": (
            {k: v for k, v in dict(good, every="30m").items() if k != "cron"},
            True,
        ),
        "hot every overridden": (
            {
                k: v
                for k, v in dict(
                    good, every="30m", cadenceOverride="named incident window only"
                ).items()
                if k != "cron"
            },
            False,
        ),
        "watchdog name": (dict(good, name="website-watchdog"), True),
        "over 25": (dict(good, costEstimateUsdMonthly=26), True),
        "over 25 approved": (
            dict(good, costEstimateUsdMonthly=26, approvedBy="spoke admin in chat"),
            False,
        ),
        "temporary no expiry": (dict(good, necessity="temporary"), True),
        "temporary with expiry": (
            dict(good, necessity="temporary", expires="2026-11-01"),
            False,
        ),
        "timeout unbounded": (dict(good, timeoutSeconds=0), True),
        "unknown agent": (dict(good, agent="nobody"), True),
        "duplicate key": ([good, dict(good, name="second")], True),
        "declarationKey without pack segment": (
            dict(good, declarationKey="axle.wiki"),
            True,
        ),
        "tools allow-list": (dict(good, tools=["control_api_request", "rag/*"]), False),
    }
    failed = 0
    for label, (cron, should_fail) in cases.items():
        errs = errors_for(cron)
        ok = bool(errs) == should_fail
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
            + (f" - {errs[0]}" if errs and should_fail else "")
        )
        if not ok:
            failed += 1
            for e in errs:
                print("      ", e)
    # Per-persona MCP identity (plan C13).
    roster = [{"id": "main"}, {"id": "sophia-marketing"}, {"id": "quinton-quality"}]

    def with_allow(pid, allow):
        return {
            "personas": [
                dict(p, tools={"allow": allow if p["id"] == pid else [], "deny": []})
                for p in roster
            ]
        }

    persona_cases = {
        "own persona entry": (
            with_allow(
                "sophia-marketing", ["sessions_send", "planka-sophia-marketing/*"]
            ),
            False,
        ),
        "server without persona": (
            with_allow("sophia-marketing", ["planka/*", "control-api/*"]),
            False,
        ),
        "cross-persona entry": (
            with_allow("sophia-marketing", ["planka-quinton-quality/*"]),
            True,
        ),
        "cross-persona single tool": (
            with_allow("main", ["planka-sophia-marketing/planka_create_comment"]),
            True,
        ),
        "unrelated dash prefix": (
            with_allow("main", ["k8s-read/*", "control-api/*"]),
            False,
        ),
    }
    for label, (m, should_fail) in persona_cases.items():
        errs = persona_tool_errors(m)
        ok = bool(errs) == should_fail
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
            + (f" - {errs[0]}" if errs and should_fail else "")
        )
        if not ok:
            failed += 1

    # Reviewer seat model lane (reviewer seat PRD R10).
    def with_reviewer(primary, review_lane, default="litellm/default"):
        return {
            "modelMatrix": {"default": default, "lanes": {"review": review_lane}},
            "personas": [
                {"id": "main", "role": "admin", "model": {"primary": default}},
                {"id": "reviewer", "role": "reviewer", "model": {"primary": primary}},
            ],
        }

    lane_cases = {
        "reviewer on the review lane": (
            with_reviewer("litellm/gemini-2.5-pro", "litellm/gemini-2.5-pro"),
            False,
        ),
        "reviewer off the review lane": (
            with_reviewer("litellm/default", "litellm/gemini-2.5-pro"),
            True,
        ),
        "review lane equals default": (
            with_reviewer("litellm/default", "litellm/default"),
            True,
        ),
        "no reviewer persona": (
            {
                "modelMatrix": {
                    "default": "litellm/default",
                    "lanes": {"review": "litellm/default"},
                },
                "personas": [
                    {
                        "id": "main",
                        "role": "admin",
                        "model": {"primary": "litellm/default"},
                    }
                ],
            },
            False,
        ),
    }
    for label, (m, should_fail) in lane_cases.items():
        errs = reviewer_lane_errors(m)
        ok = bool(errs) == should_fail
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
            + (f" - {errs[0]}" if errs and should_fail else "")
        )
        if not ok:
            failed += 1
    # Never-say terms (a fronted persona's voice files and prompt-visible skill descriptions).
    agents_md = '# AGENTS.md\n\n## Never say to people\nControl API, fleet, `engineering`, sub-agent. Say "our technical team".\n'
    terms = never_say_terms(agents_md)
    say_cases = {
        "never-say terms parsed": (
            terms == ["Control API", "fleet", "engineering", "sub-agent"],
            True,
        ),
        "voice file clean (fleet-footed is not fleet)": (
            bool(
                never_say_findings(
                    terms, {"SOUL.md": "Plain English; a fleet-footed clerk."}
                )
            ),
            False,
        ),
        "voice file uses a term": (
            bool(never_say_findings(terms, {"SOUL.md": "Ask the Control API."})),
            True,
        ),
        "skill description uses a term": (
            bool(never_say_findings(terms, {"skill x": "Hand work to a Sub-Agent."})),
            True,
        ),
    }
    for label, (hit, expected) in say_cases.items():
        ok = hit == expected
        print(f"{'ok  ' if ok else 'FAIL'} {label}")
        if not ok:
            failed += 1
    # Bootstrap budgets (PRD F6, GT02, Cohort PRD F6 TOOLS.md 1500-char reserve).
    ph = "{TENANT_NAME} "
    budget_cases = {
        "main under 8K": (
            bootstrap_budget_errors(
                "main", bootstrap_sizes({"soul": "s" * 3000, "agents": "a" * 4000})
            ),
            False,
        ),
        "main over 8K": (
            bootstrap_budget_errors(
                "main", bootstrap_sizes({"soul": "s" * 4000, "memory": "m" * 4001})
            ),
            True,
        ),
        "main with TOOLS.md reserve at 6500": (
            bootstrap_budget_errors(
                "main",
                bootstrap_sizes({"soul": "s" * 2500, "agents": "a" * 4000}),
                tools_reserve=BOOTSTRAP_MAIN_TOOLS_RESERVE,
            ),
            False,
        ),
        "main with TOOLS.md reserve over 6500": (
            bootstrap_budget_errors(
                "main",
                bootstrap_sizes({"soul": "s" * 2501, "agents": "a" * 4000}),
                tools_reserve=BOOTSTRAP_MAIN_TOOLS_RESERVE,
            ),
            True,
        ),
        "main with TOOLS.md reserve and larger tools file": (
            bootstrap_budget_errors(
                "main",
                bootstrap_sizes(
                    {"soul": "s" * 2200, "agents": "a" * 4000, "tools": "t" * 1800}
                ),
                tools_reserve=BOOTSTRAP_MAIN_TOOLS_RESERVE,
            ),
            False,
        ),
        "main with TOOLS.md reserve floors small tools file": (
            bootstrap_budget_errors(
                "main",
                bootstrap_sizes(
                    {"soul": "s" * 2501, "agents": "a" * 4000, "tools": "t" * 500}
                ),
                tools_reserve=BOOTSTRAP_MAIN_TOOLS_RESERVE,
            ),
            True,
        ),
        "specialist 12K is fine": (
            bootstrap_budget_errors(
                "engineering", bootstrap_sizes({"agents": "a" * 12000})
            ),
            False,
        ),
        "specialist over 16K": (
            bootstrap_budget_errors(
                "engineering",
                bootstrap_sizes({"agents": "a" * 9000, "memory": "m" * 7001}),
            ),
            True,
        ),
        "placeholders count at their maximum": (
            bootstrap_budget_errors("main", bootstrap_sizes({"soul": ph * 130})),
            True,
        ),
        "one file over bootstrapMaxChars": (
            bootstrap_budget_errors(
                "reviewer", bootstrap_sizes({"memory": "m" * 20001})
            ),
            True,
        ),
    }
    for label, (errs, should_fail) in budget_cases.items():
        ok = bool(errs) == should_fail
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
            + (f" - {errs[0]}" if errs and should_fail else "")
        )
        if not ok:
            failed += 1
    mm = {"channels": {"supported": ["mattermost"]}}
    seat = {"id": "main", "tools": {"allow": ["read", "message"]}}
    comms_cases = {
        "mattermost seat with the skill": (
            channel_comms_errors(
                dict(mm, personas=[dict(seat, skills=["mattermost-comms"])])
            ),
            False,
        ),
        "mattermost seat without the skill": (
            channel_comms_errors(dict(mm, personas=[dict(seat, skills=["recall"])])),
            True,
        ),
        "seat with no skill list loads all": (
            channel_comms_errors(dict(mm, personas=[seat])),
            False,
        ),
        "backplane seat without message": (
            channel_comms_errors(
                dict(
                    mm,
                    personas=[
                        {
                            "id": "reviewer",
                            "tools": {"allow": ["read"]},
                            "skills": ["recall"],
                        }
                    ],
                )
            ),
            False,
        ),
        "teams-only pack": (
            channel_comms_errors(
                {
                    "channels": {"supported": ["msteams"]},
                    "personas": [dict(seat, skills=["msteams-comms"])],
                }
            ),
            False,
        ),
    }
    for label, (errs, should_fail) in comms_cases.items():
        ok = bool(errs) == should_fail
        print(
            f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
        )
        if not ok:
            failed += 1
    delegation_cases = {
        "spawnable parsed": (
            spawnable_ids("## Delegation\nspawnable: engineering, reviewer\n")
            == ["engineering", "reviewer"],
            True,
        ),
        "spawnable absent": (spawnable_ids("# no table\n") is None, True),
        "allowAgents parsed": (
            allow_agents("allowAgents: ['engineering', 'reviewer', 'sss']")
            == ["engineering", "reviewer", "sss"],
            True,
        ),
    }
    for label, (hit, expected) in delegation_cases.items():
        ok = hit == expected
        print(f"{'ok  ' if ok else 'FAIL'} {label}")
        if not ok:
            failed += 1
    cases = {
        **cases,
        **persona_cases,
        **lane_cases,
        **say_cases,
        **budget_cases,
        **comms_cases,
        **delegation_cases,
    }
    overlay_cases = {
        "inherited fragment": (
            unlisted_skill_dir_error(
                "skills/website-module", False, {"skills/website-module"}
            )
            is not None,
            False,
        ),
        "unknown fragment": (
            unlisted_skill_dir_error("skills/not-a-skill", False, set()) is not None,
            True,
        ),
        "unlisted SKILL.md": (
            unlisted_skill_dir_error(
                "skills/website-module", True, {"skills/website-module"}
            )
            is not None,
            True,
        ),
    }
    overlay_manifest = yaml.safe_load(
        open(os.path.join(ROOT, "departments/sales/pack.yaml"), encoding="utf-8")
    )
    overlay_dirs = inherited_skill_dirs(overlay_manifest)
    overlay_cases["a department pack inherits website-module"] = (
        "skills/website-module" in overlay_dirs
        and "skills/reminders" not in overlay_dirs,
        True,
    )
    for label, (hit, expected) in overlay_cases.items():
        ok = hit == expected
        print(f"{'ok  ' if ok else 'FAIL'} {label}")
        if not ok:
            failed += 1
    body = human_reply_body()
    reply_cases = {
        "fragment has the rules": (all(p in body for p in HUMAN_REPLY_PHRASES), True),
        "source marker accepted": (
            human_reply_soul_errors(
                "main", "SOUL.md", "Hello\n" + HUMAN_REPLY_MARKER + "\n", False, body
            ),
            False,
        ),
        "source missing marker": (
            human_reply_soul_errors("main", "SOUL.md", "Hello\n", False, body),
            True,
        ),
        "source pasted fragment": (
            human_reply_soul_errors(
                "main", "SOUL.md", body + HUMAN_REPLY_MARKER + "\n", False, body
            ),
            True,
        ),
        "composed fragment accepted": (
            human_reply_soul_errors("main", "SOUL.md", "Hello\n" + body, True, body),
            False,
        ),
        "composed missing fragment": (
            human_reply_soul_errors(
                "main", "SOUL.md", "Hello\n" + HUMAN_REPLY_MARKER + "\n", True, body
            ),
            True,
        ),
        "splice replaces the marker": (
            HUMAN_REPLY_MARKER
            not in splice_human_reply("top\n" + HUMAN_REPLY_MARKER + "\n", body)
            and body.strip()
            in splice_human_reply("top\n" + HUMAN_REPLY_MARKER + "\n", body),
            True,
        ),
    }
    # The fragment is injected into every SOUL, including a persona that forbids platform words.
    tenant_terms = [
        "sub-agent",
        "runner",
        "tenant",
        "Axle",
        "pack",
        "persona",
        "spoke",
        "hub",
    ]
    reply_cases["fragment avoids never-say words"] = (
        bool(never_say_findings(tenant_terms, {"fragment": body})),
        False,
    )

    # Runtime pin (compatibility.openclaw against the gateway image's OPENCLAW_VERSION).
    def pin_errs(declared, pin="2026.10.35"):
        compat = {} if declared is None else {"openclaw": declared}
        return openclaw_pin_errors({"compatibility": compat}, pin)

    missing_build = os.path.join(ROOT, "no-such-dir", "build.yaml")
    reply_cases.update(
        {
            "pin: range below the pin": (pin_errs(">=2026.9.5 <2026.10.0"), True),
            "pin: range containing the pin": (pin_errs(">=2026.9.5 <2026.11.0"), False),
            "pin: wide range containing the pin": (
                pin_errs(">=2026.9.5 <2027.0.0"),
                False,
            ),
            "pin: range above the pin": (pin_errs(">=2026.11.0 <2026.12.0"), True),
            "pin: lower bound is the pin": (pin_errs(">=2026.10.35"), False),
            "pin: exclusive upper bound is the pin": (
                pin_errs(">=2026.9.5 <2026.10.35"),
                True,
            ),
            "pin: components compare as numbers": (
                pin_errs(">=2026.9.5 <2026.10.4"),
                True,
            ),
            "pin: exact version": (pin_errs("2026.10.35"), False),
            "pin: strict lower bound below the pin": (pin_errs(">2026.10.34"), False),
            "pin: strict lower bound is the pin": (pin_errs(">2026.10.35"), True),
            "pin: inclusive upper bound is the pin": (pin_errs("<=2026.10.35"), False),
            "pin: inclusive upper bound below the pin": (
                pin_errs("<=2026.10.34"),
                True,
            ),
            "pin: invalid pin is reported": (
                bool(
                    openclaw_pin_errors(
                        {"compatibility": {"openclaw": ">=2026.9.5"}}, "latest"
                    )
                ),
                True,
            ),
            "pin: another exact version": (pin_errs("=2026.9.5"), True),
            "pin: unreadable range": (pin_errs("^2026.10.0"), True),
            "pin: alternatives are not read": (
                pin_errs(">=2026.9.5 <2026.10.0 || >=2026.10.35"),
                True,
            ),
            "pin: empty range": (pin_errs(" "), True),
            "pin: field absent": (pin_errs(None), True),
            "pin: the gateway build file names a version": (
                plain_version(pinned_openclaw_version()[0] or "") is not None
                or not os.path.isfile(GATEWAY_BUILD),
                True,
            ),
            "pin: no gateway build file, no pin and no error": (
                pinned_openclaw_version(missing_build) == (None, None),
                True,
            ),
        }
    )
    for label, (errs, should_fail) in reply_cases.items():
        if isinstance(errs, bool):
            ok = errs == should_fail
            print(f"{'ok  ' if ok else 'FAIL'} {label}")
        else:
            ok = bool(errs) == should_fail
            print(
                f"{'ok  ' if ok else 'FAIL'} {label}: {'rejected' if errs else 'accepted'}"
                + (f" - {errs[0]}" if errs and should_fail else "")
            )
        if not ok:
            failed += 1
    cases = {**cases, **reply_cases}
    if failed:
        sys.exit(f"self-test: {failed} case(s) wrong")
    print(f"self-test: {len(cases) + len(overlay_cases)} cases ok")


def main():
    if "--self-test" in sys.argv:
        return self_test()
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    composed = "--composed" in sys.argv
    if len(args) != 1:
        sys.exit(__doc__)
    pack_dir = os.path.abspath(args[0])
    manifest_path = os.path.join(pack_dir, "pack.yaml")
    errors = []

    manifest = yaml.safe_load(open(manifest_path, encoding="utf-8"))
    schema = json.load(open(SCHEMA, encoding="utf-8"))
    validator = jsonschema.Draft202012Validator(schema)
    for e in sorted(validator.iter_errors(manifest), key=lambda e: list(e.path)):
        loc = "/".join(str(p) for p in e.path) or "<root>"
        errors.append(f"schema: {loc}: {e.message}")

    if errors:
        print("\n".join(errors), file=sys.stderr)
        sys.exit(1)

    def exists(rel):
        return os.path.exists(os.path.join(pack_dir, rel))

    groups = {g["id"]: g for g in manifest.get("groups", [])}
    used_groups = set()
    listed_skill_dirs = set()
    for s in manifest.get("skills", []):
        base = f"groups/{s['group']}/skills" if s.get("group") else "skills"
        if s.get("group"):
            used_groups.add(s["group"])
            if s["group"] not in groups:
                errors.append(
                    f"skill {s['name']}: group {s['group']} is not declared in groups[]"
                )
        skill_md = f"{base}/{s['name']}/SKILL.md"
        listed_skill_dirs.add(f"{base}/{s['name']}")
        if not exists(skill_md):
            errors.append(f"skill {s['name']}: missing {skill_md}")
            continue
        fm = frontmatter(os.path.join(pack_dir, skill_md))
        if fm is None:
            errors.append(f"skill {s['name']}: {skill_md} has no YAML frontmatter")
        elif str(fm.get("name", "")).strip('"') != s["name"]:
            errors.append(
                f"skill {s['name']}: frontmatter name {fm.get('name')!r} differs from manifest"
            )
        ver = s["verification"]
        if ver.startswith("fixtures/"):
            if not composed and not exists(ver):
                errors.append(f"skill {s['name']}: verification fixture {ver} missing")
        elif not exists(ver):
            errors.append(f"skill {s['name']}: verification script {ver} missing")

    for gid in groups:
        if gid not in used_groups:
            errors.append(f"group {gid}: declared but no skill uses it")

    # Unlisted skill directories: shipped but ownerless, unless the directory is an
    # inherited-skill fragment (no SKILL.md) that compose-pack merges into the parent skill.
    inherited_dirs = set() if composed else inherited_skill_dirs(manifest)
    for base in (
        ["skills"]
        + [f"groups/{g}/skills" for g in os.listdir(os.path.join(pack_dir, "groups"))]
        if os.path.isdir(os.path.join(pack_dir, "groups"))
        else ["skills"]
    ):
        full = os.path.join(pack_dir, base)
        if not os.path.isdir(full):
            continue
        for d in sorted(os.listdir(full)):
            rel = f"{base}/{d}"
            if not os.path.isdir(os.path.join(full, d)) or rel in listed_skill_dirs:
                continue
            has_skill_md = os.path.isfile(os.path.join(full, d, "SKILL.md"))
            message = unlisted_skill_dir_error(rel, has_skill_md, inherited_dirs)
            if message:
                errors.append(message)

    for p in manifest.get("plugins", []):
        pj = os.path.join(pack_dir, p["path"], "openclaw.plugin.json")
        if not os.path.isfile(pj):
            errors.append(f"plugin {p['id']}: missing {p['path']}/openclaw.plugin.json")
        else:
            pid = json.load(open(pj, encoding="utf-8")).get("id")
            if pid != p["id"]:
                errors.append(f"plugin {p['id']}: openclaw.plugin.json id is {pid!r}")

    for persona in manifest.get("personas", []):
        declared = set(persona.get("placeholders", []))
        for key, rel in persona["templates"].items():
            if not exists(rel):
                errors.append(
                    f"persona {persona['id']}: template {key} missing ({rel})"
                )
                continue
            used = set(
                PLACEHOLDER_RE.findall(
                    open(os.path.join(pack_dir, rel), encoding="utf-8").read()
                )
            )
            undeclared = used - declared
            if undeclared:
                errors.append(
                    f"persona {persona['id']}: {rel} uses undeclared placeholders {sorted(undeclared)}"
                )

    for rel in manifest.get("overlayDefaults", []):
        if not exists(rel):
            errors.append(f"overlayDefaults: missing {rel}")

    # Pack-level templates (templates.environment = ENVIRONMENT.md): rendered by compose-config into
    # every persona workspace at every boot; placeholders declared, rendered size under the bootstrap budget.
    tpl = manifest.get("templates") or {}
    declared = set(tpl.get("placeholders", [])) | {
        "TENANT_NAME",
        "TENANT_SLUG",
        "TENANT_HOSTNAME",
    }
    for key, rel in tpl.items():
        if key == "placeholders":
            continue
        if not exists(rel):
            errors.append(f"templates.{key}: missing {rel}")
            continue
        txt = open(os.path.join(pack_dir, rel), encoding="utf-8").read()
        undeclared = set(PLACEHOLDER_RE.findall(txt)) - declared
        if undeclared:
            errors.append(
                f"templates.{key}: {rel} uses undeclared placeholders {sorted(undeclared)}"
            )
        if key == "environment" and len(txt) > 1800:
            errors.append(
                f"templates.environment: {rel} is {len(txt)} chars; keep the template under 1800 (rendered under 2000)"
            )

    if manifest.get("extends") and not composed:
        if manifest["extends"] == manifest["name"]:
            errors.append("extends: a pack cannot extend itself")
        elif find_pack_dir(manifest["extends"]) is None:
            errors.append(
                f"extends: base pack {manifest['extends']} not found in this repository"
            )
    if manifest.get("inherit") and not manifest.get("extends"):
        errors.append("inherit: only meaningful with extends")
    if manifest.get("composes") and not composed:
        if not manifest.get("extends"):
            errors.append("composes: only meaningful with extends")
        for name in manifest["composes"]:
            d = find_pack_dir(name)
            if d is None:
                errors.append(f"composes: pack {name} not found in this repository")
                continue
            m = (
                yaml.safe_load(open(os.path.join(d, "pack.yaml"), encoding="utf-8"))
                or {}
            )
            if m.get("extends") not in (None, manifest.get("extends")):
                errors.append(
                    f"composes: {name} extends {m.get('extends')}, not {manifest.get('extends')}"
                )
            if m.get("composes"):
                errors.append(
                    f"composes: {name} is itself a composition (one level only)"
                )
    for name in manifest.get("composeInherit") or {}:
        if name not in (manifest.get("composes") or []):
            errors.append(f"composeInherit: {name} is not in composes")

    pin, pin_error = pinned_openclaw_version()
    if pin_error:
        errors.append(pin_error)
    elif pin is None:
        print(
            f"validate-pack: {GATEWAY_BUILD} not found; the compatibility.openclaw pin check is skipped",
            file=sys.stderr,
        )
    else:
        errors.extend(openclaw_pin_errors(manifest, pin))
    errors.extend(cron_errors(manifest))
    errors.extend(persona_tool_errors(manifest))
    errors.extend(reviewer_lane_errors(manifest))
    if not composed:
        errors.extend(channel_comms_errors(manifest))
    errors.extend(never_say_errors(pack_dir, manifest))
    errors.extend(human_reply_errors(pack_dir, manifest, composed))
    errors.extend(pack_bootstrap_errors(pack_dir, manifest))
    if not composed:
        errors.extend(delegation_table_errors(pack_dir, manifest))

    seed_findings = persona_seed_tool_findings_for_pack(pack_dir)
    if seed_findings:
        if persona_seed_strict_enabled():
            errors.extend(seed_findings)
        else:
            for finding in seed_findings:
                print(f"validate-pack: warning: {finding}", file=sys.stderr)

    # Gateway templates GT01: sharedSkills / personas[].skills / spawnTargets cross-checks.
    skill_ids = {
        s.get("name")
        for s in (manifest.get("skills") or [])
        if isinstance(s, dict) and s.get("name")
    }
    # Inherited skills count too (the base pack's skills[] filtered by inherit.skills), so a pack with its own
    # skills can still allow a base skill per persona before compose.
    base_dir = (
        find_pack_dir(manifest["extends"])
        if manifest.get("extends") and not composed
        else None
    )
    if base_dir:
        base_m = (
            yaml.safe_load(open(os.path.join(base_dir, "pack.yaml"), encoding="utf-8"))
            or {}
        )
        base_ids = {
            s.get("name")
            for s in (base_m.get("skills") or [])
            if isinstance(s, dict) and s.get("name")
        }
        want = (manifest.get("inherit") or {}).get("skills", "all")
        skill_ids |= (
            base_ids
            if want == "all"
            else (set() if want == "none" else base_ids & set(want))
        )
        # Composed packs' own skills count the same way, filtered by composeInherit.<pack>.skills.
        for name in manifest.get("composes") or []:
            cdir = find_pack_dir(name)
            if cdir is None:
                continue
            cm = (
                yaml.safe_load(open(os.path.join(cdir, "pack.yaml"), encoding="utf-8"))
                or {}
            )
            c_ids = {
                s.get("name")
                for s in (cm.get("skills") or [])
                if isinstance(s, dict) and s.get("name")
            }
            cwant = ((manifest.get("composeInherit") or {}).get(name) or {}).get(
                "skills", "all"
            )
            skill_ids |= (
                c_ids
                if cwant == "all"
                else (set() if cwant == "none" else c_ids & set(cwant))
            )
    for sid in manifest.get("sharedSkills") or []:
        if skill_ids and sid not in skill_ids and not composed:
            errors.append(f"sharedSkills: {sid!r} is not listed in skills[]")
    persona_ids = {
        p.get("id") for p in (manifest.get("personas") or []) if isinstance(p, dict)
    }
    inherits_personas = (
        bool(manifest.get("extends"))
        and (manifest.get("inherit") or {}).get("personas", "all") != "none"
    )
    for p in manifest.get("personas") or []:
        if not isinstance(p, dict):
            continue
        pid = p.get("id", "?")
        for sid in p.get("skills") or []:
            if skill_ids and sid not in skill_ids and not composed:
                errors.append(
                    f"persona {pid}: skills entry {sid!r} is not listed in skills[]"
                )
        # spawnTargets may name personas resolved only after compose; check only flat packs.
        spawn = (
            (p.get("delegation") or {}).get("spawnTargets")
            if isinstance(p.get("delegation"), dict)
            else None
        )
        if (
            not spawn
            or not persona_ids
            or composed
            or inherits_personas
            or manifest.get("extends")
        ):
            continue
        for tid in spawn:
            if tid not in persona_ids:
                errors.append(
                    f"persona {pid}: delegation.spawnTargets {tid!r} is not a persona of this pack"
                )

    if errors:
        print("\n".join(errors), file=sys.stderr)
        sys.exit(1)
    n_skills = len(manifest.get("skills", []))
    n_personas = len(manifest.get("personas", []))
    n_crons = len(manifest.get("crons", []) or [])
    print(
        f"{manifest['name']} {manifest['version']}: manifest valid ({n_skills} skills, {n_personas} personas, {n_crons} crons, {len(manifest.get('files', []))} files)"
    )


if __name__ == "__main__":
    main()
