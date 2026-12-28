#!/usr/bin/env bash
# Materialize a pack for building: resolve `extends`/`inherit` (and `composes`), copy the
# shipped trees, write a composed pack.yaml with fresh files[] hashes, and validate the result.
#
#   tools/compose-pack.sh <pack-dir> <out-dir>
#
# A pack without `extends` (spoke-base) is copied as is. A pack with `extends` takes
# the base's skills, groups, plugins, personas and overlay defaults (filtered by
# `inherit`, default all), then overlays its own; on a name clash the child wins.
# name/version/description/compatibility/channels/modelMatrix/policy come from the
# child; requiredMcpServers is the union. The composed manifest drops extends/inherit
# (verify-pack sees a flat pack) and records provenance in a comment header.
#
# `composeInherit: {<pack>: {personas: none, ...}}` filters one composed pack the way `inherit` filters the base.
# Crons (pack-declared gateway automations) follow the same rule, keyed by declarationKey (filtered by name through
# `inherit.crons`, default all): base, then composed packs, then the child's own. An inherited cron whose agent is not
# a persona of the composed pack is dropped and noted in the provenance header (department packs have no seats).
# sharedSkills: a child that omits the key inherits the base list (only ids that survived
# inherit). A child that sets sharedSkills keeps that list (the hub does).
# `composes: [<pack>, ...]` (tenant packs): after the base, the listed packs' OWN
# contributions (their skills, groups, plugins, personas, overlay defaults, required
# MCP servers, channels; not what they inherit, which the child already takes from the
# same base) are merged in order, later wins on a name clash, then the child's own on top.
# Every composed pack must extend the same base as the child (or be flat). A child
# persona whose id already exists after composition is MERGED over it key by key
# (templates per key), so a tenant pack can replace a department persona's identity
# files while keeping the department's tool policy. Department packs stay one level.
# The out-dir is what tools/Dockerfile.pack builds and tools/sign-pack.sh signs.
# Every persona SOUL.md is spliced with spoke-base/templates/human-reply.md at the
# `<!-- human-reply -->` line before the image is hashed.
set -euo pipefail
pack_dir="${1:?usage: compose-pack.sh <pack-dir> <out-dir>}"
out_dir="${2:?usage: compose-pack.sh <pack-dir> <out-dir>}"
root="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$pack_dir/pack.yaml" ] || { echo "missing $pack_dir/pack.yaml" >&2; exit 1; }

python3 "$root/tools/validate-pack.py" "$pack_dir"
rm -rf "$out_dir"; mkdir -p "$out_dir"

python3 - "$root" "$pack_dir" "$out_dir" <<'PY'
import os, shutil, sys, yaml

root, pack_dir, out = sys.argv[1], os.path.abspath(sys.argv[2]), os.path.abspath(sys.argv[3])
SHIPPED = ("skills", "groups", "plugins", "defaults", "templates")

def load(p):
    return yaml.safe_load(open(os.path.join(p, "pack.yaml"), encoding="utf-8"))

def find_pack(name):
    for c in (os.path.join(root, name), os.path.join(root, "departments", name), os.path.join(root, "tenants", name)):
        if os.path.isfile(os.path.join(c, "pack.yaml")):
            return c
    sys.exit(f"base pack {name} not found")

def copy_tree(src, dst):
    if not os.path.isdir(src):
        return
    for r, dirs, files in os.walk(src):
        rel = os.path.relpath(r, src)
        d = os.path.join(dst, rel) if rel != "." else dst
        os.makedirs(d, exist_ok=True)
        for f in files:
            shutil.copy2(os.path.join(r, f), os.path.join(d, f))

def copy_file(src_dir, rel):
    os.makedirs(os.path.dirname(os.path.join(out, rel)), exist_ok=True)
    shutil.copy2(os.path.join(src_dir, rel), os.path.join(out, rel))

def want(inherit, key, item_id):
    sel = (inherit or {}).get(key, "all")
    if sel == "all":
        return True
    if sel == "none":
        return False
    return item_id in sel

child = load(pack_dir)
for d in SHIPPED:
    os.makedirs(os.path.join(out, d), exist_ok=True)

provenance = [f"# Composed by tools/compose-pack.sh from {os.path.relpath(pack_dir, root)}"]
composed = dict(child)
composed.pop("files", None)

if child.get("extends"):
    base_dir = find_pack(child["extends"])
    base = load(base_dir)
    if base.get("extends"):
        sys.exit("only one level of extends is supported (base packs are flat)")
    inh = child.get("inherit") or {}
    provenance.append(f"# extends {base['name']} {base['version']} ({os.path.relpath(base_dir, root)})")

    # Accumulators (ordered dicts keyed by id; later contributions win).
    skills, groups, plugins, personas, od, crons = {}, {}, {}, {}, {}, {}
    mcp = set(base.get("requiredMcpServers", []))
    ch_sup = set(base.get("channels", {}).get("supported", []))
    ch_req = set(base.get("channels", {}).get("required", []))

    def skill_sub(s):
        return f"groups/{s['group']}/skills" if s.get("group") else "skills"

    def take(pack, pdir, filt):
        """Merge one pack's own contributions into the accumulators, copying its files."""
        for s in pack.get("skills", []):
            if not filt("skills", s["name"]) or (s.get("group") and not filt("groups", s["group"])):
                continue
            skills[s["name"]] = dict(s)
            copy_tree(os.path.join(pdir, skill_sub(s), s["name"]), os.path.join(out, skill_sub(s), s["name"]))
        for g in pack.get("groups", []):
            if filt("groups", g["id"]):
                groups[g["id"]] = dict(g)
        for p in pack.get("plugins", []):
            if filt("plugins", p["id"]):
                plugins[p["id"]] = dict(p)
                copy_tree(os.path.join(pdir, p["path"]), os.path.join(out, p["path"]))
        for p in pack.get("personas", []):
            if filt("personas", p["id"]):
                personas[p["id"]] = dict(p)
                for rel in p["templates"].values():
                    copy_file(pdir, rel)
        for rel in pack.get("overlayDefaults", []):
            if filt("overlayDefaults", os.path.basename(rel)):
                od[os.path.basename(rel)] = rel
                copy_file(pdir, rel)
        for c in pack.get("crons", []) or []:
            if filt("crons", c["name"]):
                crons[c["declarationKey"]] = dict(c)

    # 1. The base, filtered by the child's inherit.
    take(base, base_dir, lambda key, item: want(inh, key, item))

    # 2. Composed packs: their own contributions only (what they inherit from the base the
    #    child already took), in order, later wins.
    for name in child.get("composes", []) or []:
        cdir = find_pack(name)
        cpack = load(cdir)
        if cpack.get("extends") not in (None, child["extends"]):
            sys.exit(f"composes: {name} extends {cpack.get('extends')}, not {child['extends']}")
        if cpack.get("composes"):
            sys.exit(f"composes: {name} is itself a composition; only one level is supported")
        provenance.append(f"# composes {cpack['name']} {cpack['version']} ({os.path.relpath(cdir, root)})")
        cinh = (child.get("composeInherit") or {}).get(name)
        take(cpack, cdir, lambda key, item, cinh=cinh: want(cinh, key, item))
        mcp |= set(cpack.get("requiredMcpServers", []))
        ch_sup |= set(cpack.get("channels", {}).get("supported", []))
        ch_req |= set(cpack.get("channels", {}).get("required", []))

    # 3. The child's own entries: skills/groups/plugins/overlay defaults replace by id;
    #    personas merge key by key over an existing id (templates per key), else are added.
    for s in child.get("skills", []):
        skills[s["name"]] = dict(s)
    for g in child.get("groups", []):
        groups[g["id"]] = dict(g)
    for p in child.get("plugins", []):
        plugins[p["id"]] = dict(p)
    for p in child.get("personas", []):
        if p["id"] in personas:
            merged = dict(personas[p["id"]])
            for k, v in p.items():
                if k == "templates":
                    merged["templates"] = {**merged.get("templates", {}), **v}
                else:
                    merged[k] = v
            personas[p["id"]] = merged
        else:
            personas[p["id"]] = dict(p)
    for rel in child.get("overlayDefaults", []):
        od[os.path.basename(rel)] = rel
    for key in [k for k, c in crons.items() if c["agent"] not in personas]:
        provenance.append(f"# cron {key} not inherited: agent {crons.pop(key)['agent']} is not a persona of this pack")
    for c in child.get("crons", []) or []:
        crons[c["declarationKey"]] = dict(c)
    mcp |= set(child.get("requiredMcpServers", []))
    ch_sup |= set(child.get("channels", {}).get("supported", []))
    ch_req |= set(child.get("channels", {}).get("required", []))

    composed["skills"] = list(skills.values())
    # A child that does not set sharedSkills inherits the base list, limited to skills
    # this composition actually kept. A child that sets the key (the hub) keeps its own.
    if "sharedSkills" not in child:
        inherited_shared = [sid for sid in (base.get("sharedSkills") or []) if sid in skills]
        if inherited_shared:
            composed["sharedSkills"] = inherited_shared
    used = {s.get("group") for s in composed["skills"] if s.get("group")}
    composed["groups"] = [g for g in groups.values() if g["id"] in used]
    if not composed["groups"]:
        composed.pop("groups", None)
    composed["plugins"] = list(plugins.values())
    composed["personas"] = list(personas.values())
    composed["overlayDefaults"] = list(od.values())
    composed.pop("crons", None)
    if crons:
        composed["crons"] = list(crons.values())
    composed["requiredMcpServers"] = sorted(mcp)
    composed["channels"] = {"supported": sorted(ch_sup), "required": sorted(ch_req)}
    # Pack-level templates (ENVIRONMENT.md): the base's, then the child's keys on top; the files travel
    # with the manifest so a tenant pack ships the base notice without declaring it.
    templates = dict(base.get("templates") or {})
    for name in child.get("composes", []) or []:
        templates.update(load(find_pack(name)).get("templates") or {})
    templates.update(child.get("templates") or {})
    if templates:
        composed["templates"] = templates
        for key, rel in templates.items():
            if key != "placeholders":
                for src in [base_dir] + [find_pack(n) for n in (child.get("composes") or [])] + [pack_dir]:
                    if os.path.isfile(os.path.join(src, rel)):
                        copy_file(src, rel)
    composed.pop("extends", None)
    composed.pop("inherit", None)
    composed.pop("composes", None)
    composed.pop("composeInherit", None)
elif child.get("composes"):
    sys.exit("composes: only meaningful with extends")

# The child's own shipped trees go last so its files win on a path clash.
# A child directory skills/<inherited-name>/ with no SKILL.md is a fragment: those
# files merge into the inherited skill. A seat whose skills list names that skill,
# including a runtime specialist, reads them with the skill. validate-pack allows
# the fragment only when the skill is inherited.
for d in SHIPPED:
    copy_tree(os.path.join(pack_dir, d), os.path.join(out, d))

# Preserve the hand-written key order of the schema: emit with a stable key order.
order = ["apiVersion", "kind", "name", "version", "description", "compatibility", "channels", "requiredMcpServers",
         "modelMatrix", "plugins", "skills", "groups", "personas", "overlayDefaults", "templates", "policy"]
ordered = {k: composed[k] for k in order if k in composed}
for k in composed:
    if k not in ordered:
        ordered[k] = composed[k]

# Shared human-reply fragment. Source SOULs carry `<!-- human-reply -->`; the image SOUL contains
# the fragment, which OpenClaw injects on a human session (sub-agents do not receive SOUL).
# Always the platform file: a child pack cannot replace the honesty rules. Voice stays in SOUL.
import importlib.util
_spec = importlib.util.spec_from_file_location("validate_pack", os.path.join(root, "tools", "validate-pack.py"))
_vp = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_vp)
os.makedirs(os.path.join(out, "templates"), exist_ok=True)
shutil.copy2(_vp.HUMAN_REPLY_FILE, os.path.join(out, "templates", "human-reply.md"))
_seen = set()
for _persona in ordered.get("personas") or []:
    _rel = (_persona.get("templates") or {}).get("soul")
    if not _rel or _rel in _seen:
        continue
    _seen.add(_rel)
    _path = os.path.join(out, _rel)
    if not os.path.isfile(_path):
        sys.exit(f"human-reply: missing soul {_rel}")
    _text = open(_path, encoding="utf-8").read()
    try:
        _spliced = _vp.splice_human_reply(_text)
    except ValueError as exc:
        sys.exit(f"human-reply: {_rel}: {exc}")
    with open(_path, "w", encoding="utf-8") as _fh:
        _fh.write(_spliced)

class Dumper(yaml.SafeDumper):
    pass
def str_repr(dumper, data):
    if "\n" in data:
        return dumper.represent_scalar("tag:yaml.org,2002:str", data, style="|")
    return dumper.represent_scalar("tag:yaml.org,2002:str", data)
Dumper.add_representer(str, str_repr)
body = yaml.dump(ordered, Dumper=Dumper, sort_keys=False, allow_unicode=True, width=100)
with open(os.path.join(out, "pack.yaml"), "w", encoding="utf-8") as fh:
    fh.write("\n".join(provenance) + "\n")
    fh.write(body)
    if not body.endswith("\n"):
        fh.write("\n")
    fh.write("files: []\n")
print(f"composed {ordered['name']} {ordered['version']} -> {out}")
PY

"$root/tools/build-pack.sh" "$out_dir"
python3 "$root/tools/validate-pack.py" --composed "$out_dir"
