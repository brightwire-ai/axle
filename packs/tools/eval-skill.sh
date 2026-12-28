#!/usr/bin/env bash
# Run a skill's prompt-eval fixture (static mode) or a skill's own test script.
#
#   tools/eval-skill.sh <pack-dir> <skill-name>     one skill (fixture or test from the manifest)
#   tools/eval-skill.sh --pack <pack-dir>            every skill listed in pack.yaml
#   EVAL_MODE=live GATEWAY_URL=... GATEWAY_TOKEN_FILE=... tools/eval-skill.sh ...   (TODO, see below)
#
# Fixture format, fixtures/<skill>.eval.yaml:
#   skill: <name>
#   cases:
#     - id: <short id>
#       prompt: <what a user would say that should engage the skill>
#       expect:
#         skillMarkers:    [strings that must appear in SKILL.md]       # doctrine covers the behavior
#         responseMarkers: [strings expected in the agent's reply]      # checked live only
#         responseForbidden: [strings that must NOT appear in the reply] # checked live only (static: shape)
#         tools:           [tool names the turn should use]             # static: not denied for any persona
#         forbidden:       [strings that must not appear in SKILL.md]   # kubectl, hostnames, retired tools
#
# Static mode (default, what CI runs): every case's skillMarkers are present in the
# skill's SKILL.md (case-insensitive substring), forbidden strings are absent from every
# file of the skill, and each expected tool is not on the deny list of any persona in
# the pack (a skill that needs `exec` cannot ship in a pack whose personas deny it). Static mode proves the
# doctrine text is present, not that the agent behaves that way; responseMarkers and responseForbidden
# are only type-checked here.
# TODO(live eval): EVAL_MODE=live posts each prompt to a gateway's
# /v1/chat/completions with the token from GATEWAY_TOKEN_FILE and asserts
# responseMarkers, the absence of responseForbidden and observed tool calls; it needs a scratch spoke and an eval
# budget, so it is not wired into CI yet.
# A skill whose manifest `verification` is a script (tests/*.sh, scripts/test_*.py) runs
# that script instead, from the skill directory, with a 120 s timeout.
set -euo pipefail

mode=one
if [ "${1:-}" = "--pack" ]; then mode=pack; shift; fi
pack="${1:?usage: eval-skill.sh <pack-dir> <skill> | --pack <pack-dir>}"
skill="${2:-}"
[ "$mode" = pack ] || [ -n "$skill" ] || { echo "usage: eval-skill.sh <pack-dir> <skill> | --pack <pack-dir>" >&2; exit 2; }
[ "${EVAL_MODE:-static}" = static ] || { echo "EVAL_MODE=$EVAL_MODE is not implemented yet (TODO live eval); use static" >&2; exit 2; }

python3 - "$pack" "$mode" "$skill" <<'PY'
import os, subprocess, sys, yaml

pack, mode, only = sys.argv[1], sys.argv[2], sys.argv[3]
manifest = yaml.safe_load(open(os.path.join(pack, "pack.yaml"), encoding="utf-8"))
personas = manifest.get("personas", [])
deny_by_persona = {p["id"]: set(p.get("tools", {}).get("deny", [])) for p in personas}
def denied_for(skill):
    """A tool is a problem when the owner persona denies it, or (no owner persona in this pack) every persona denies it."""
    owner = skill.get("owner")
    if owner in deny_by_persona:
        return deny_by_persona[owner]
    if not deny_by_persona:
        return set()
    return set.intersection(*deny_by_persona.values())
skills = manifest.get("skills", [])
if mode == "one":
    skills = [s for s in skills if s["name"] == only]
    if not skills:
        sys.exit(f"skill {only} not listed in {pack}/pack.yaml")

failures, ran = [], 0
for s in skills:
    base = f"groups/{s['group']}/skills" if s.get("group") else "skills"
    sdir = os.path.join(pack, base, s["name"])
    ver = s["verification"]
    if not ver.startswith("fixtures/"):
        # A real test script shipped with the skill.
        script = os.path.abspath(os.path.join(pack, ver))
        cmd = ["python3", script] if script.endswith(".py") else ["bash", script]
        try:
            env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
            r = subprocess.run(cmd, cwd=sdir, capture_output=True, text=True, timeout=120, env=env)
        except subprocess.TimeoutExpired:
            failures.append(f"{s['name']}: test {ver} timed out"); continue
        ran += 1
        if r.returncode != 0:
            failures.append(f"{s['name']}: test {ver} exited {r.returncode}\n{(r.stdout + r.stderr)[-1500:]}")
        else:
            print(f"eval-skill: {s['name']}: test {ver} ok")
        continue
    fx_path = os.path.join(pack, ver)
    if not os.path.isfile(fx_path):
        failures.append(f"{s['name']}: fixture {ver} missing"); continue
    fx = yaml.safe_load(open(fx_path, encoding="utf-8")) or {}
    if fx.get("skill") != s["name"]:
        failures.append(f"{s['name']}: fixture skill field is {fx.get('skill')!r}")
    cases = fx.get("cases") or []
    if not cases:
        failures.append(f"{s['name']}: fixture has no cases"); continue
    def body(text):
        # Frontmatter (name, description, metadata.origin) may cite legacy names for provenance; markers and
        # forbidden strings are judged on the body the model reads.
        if text.startswith("---\n"):
            end = text.find("\n---", 4)
            if end > 0:
                return text[end + 4:]
        return text
    skill_md = body(open(os.path.join(sdir, "SKILL.md"), encoding="utf-8").read()).lower()
    all_text = ""
    for root, _, files in os.walk(sdir):
        for f in files:
            try:
                t = open(os.path.join(root, f), encoding="utf-8", errors="ignore").read()
                all_text += (body(t) if f == "SKILL.md" else t).lower()
            except OSError:
                pass
    denied = denied_for(s)
    for c in cases:
        cid = c.get("id", "?")
        if not c.get("prompt"):
            failures.append(f"{s['name']}/{cid}: prompt missing")
        exp = c.get("expect") or {}
        if not (exp.get("skillMarkers") or exp.get("responseMarkers")):
            failures.append(f"{s['name']}/{cid}: expect needs skillMarkers or responseMarkers")
        # YAML reads bare markers such as 403 or 1006 as numbers; judge them as the text they are.
        for m in exp.get("skillMarkers", []):
            m = m if isinstance(m, str) else str(m)
            if m.lower() not in skill_md:
                failures.append(f"{s['name']}/{cid}: SKILL.md lacks marker {m!r}")
        for m in exp.get("forbidden", []):
            m = m if isinstance(m, str) else str(m)
            if m.lower() in all_text:
                failures.append(f"{s['name']}/{cid}: forbidden string {m!r} present in skill files")
        for t in exp.get("tools", []):
            if t in denied:
                failures.append(f"{s['name']}/{cid}: expects tool {t!r} which a persona in this pack denies")
        for key in ("responseMarkers", "responseForbidden"):
            val = exp.get(key, [])
            if not isinstance(val, list) or not all(isinstance(x, str) and x for x in val):
                failures.append(f"{s['name']}/{cid}: {key} must be a list of non-empty strings")
        ran += 1
    print(f"eval-skill: {s['name']}: {len(cases)} static case(s) ok" if not any(f.startswith(s['name']) for f in failures) else f"eval-skill: {s['name']}: FAILED")

if failures:
    print("\n".join(failures), file=sys.stderr)
    sys.exit(1)
print(f"eval-skill: {ran} check(s) passed for {len(skills)} skill(s) in {pack}")
PY
