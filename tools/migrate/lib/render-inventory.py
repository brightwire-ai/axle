#!/usr/bin/env python3
"""Build inventory.json from the raw facts inventory.sh collected, and render it as markdown.

  render-inventory.py <inv-dir> <slug> <gw-image> <gw-version> <gw-pod> <axle-dir>   -> inventory.json on stdout
  render-inventory.py --markdown <inventory.json>                                    -> markdown on stdout

Only redacted overlay copies are read; the markdown never contains a secret value (inventory.sh
pipes it through redact() as well).
"""

import json
import os
import re
import sys
from urllib.parse import urlparse


def load(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def read_lines(path):
    try:
        with open(path) as f:
            return [line.rstrip("\n") for line in f if line.strip()]
    except Exception:
        return []


def skill_triage(axle_dir):
    """skill name -> (decision, target) from docs/plan/skill-triage-*.md tables."""
    out = {}
    if not axle_dir:
        return out
    plan = os.path.join(axle_dir, "docs", "plan")
    if not os.path.isdir(plan):
        return out
    for name in sorted(os.listdir(plan)):
        if not name.startswith("skill-triage"):
            continue
        for line in read_lines(os.path.join(plan, name)):
            m = re.match(
                r"^\|\s*`([^`]+)`\s*\|(.*)\|\s*(KEEP|REWRITE|DROP)\s*\|\s*([^|]*)\|",
                line,
            )
            if m:
                out[m.group(1)] = (m.group(3), m.group(4).strip())
    return out


def first_pass(skill, triage):
    name = skill["name"]
    if skill.get("seeded"):
        return (
            "drop (hub copy)",
            "seeded copy of a hub/seed skill; the pack supplies it",
        )
    if name in triage:
        d, t = triage[name]
        return {"KEEP": "keep", "REWRITE": "rewrite", "DROP": "drop"}[
            d
        ], f"triage: {d} -> {t or '-'}"
    if not skill.get("has_skill_md"):
        return "drop", "no SKILL.md"
    return "review", "tenant-authored, not in the triage table"


def build(inv, slug, gw_image, gw_version, gw_pod, axle_dir):
    fs = load(os.path.join(inv, "fs.json"), {})
    agents = (
        load(os.path.join(inv, "overlay", "agents.local.json5.redacted.json"), {}) or {}
    )
    accounts = (
        load(os.path.join(inv, "overlay", "accounts.local.json5.redacted.json"), {})
        or {}
    )
    bindings = (
        load(os.path.join(inv, "overlay", "bindings.local.json5.redacted.json"), [])
        or []
    )
    mcp = load(os.path.join(inv, "overlay", "mcp.local.json5.redacted.json"), {}) or {}
    base = load(os.path.join(inv, "overlay", "openclaw.json.redacted.json"), {}) or {}
    deployments = load(os.path.join(inv, "k8s", "deployments.json"), {"items": []})
    pvcs = load(os.path.join(inv, "k8s", "pvcs.json"), {"items": []})
    cronjobs = load(os.path.join(inv, "k8s", "cronjobs.json"), {"items": []})
    ess = load(os.path.join(inv, "k8s", "externalsecrets.json"), {"items": []})

    # personas: union of agents overlay entries and filesystem agent dirs
    roster = []
    entries = agents.get("list") if isinstance(agents.get("list"), list) else None
    if entries is None and isinstance(agents.get("entries"), dict):
        entries = [dict(v, id=k) for k, v in agents["entries"].items()]
    entries = entries or []
    acc_map = accounts if isinstance(accounts, dict) else {}
    binding_by_agent = {}
    for b in bindings if isinstance(bindings, list) else []:
        m = b.get("match", {}) or {}
        peer = m.get("peer") or {}
        target = m.get("accountId") or (
            f"{peer.get('kind', 'peer')}:{str(peer.get('id', ''))[:12]}..."
            if peer
            else "?"
        )
        binding_by_agent.setdefault(b.get("agentId"), []).append(
            f"{m.get('channel', '?')}:{target}"
        )
    fs_personas = fs.get("personas", {})
    for e in entries:
        aid = e.get("id")
        p = fs_personas.get(aid if aid != "main" else "main", {})
        ident = e.get("identity") or {}
        roster.append(
            {
                "id": aid,
                "name": e.get("name"),
                "display": ident.get("name"),
                "emoji": ident.get("emoji"),
                "model": e.get("model")
                or (e.get("model", {}) if isinstance(e.get("model"), dict) else None)
                or "default",
                "bindings": binding_by_agent.get(aid, []),
                "tools_deny": (e.get("tools") or {}).get("deny", []),
                "tools_allow": (e.get("tools") or {}).get("alsoAllow", []),
                "mention_patterns": (e.get("groupChat") or {}).get(
                    "mentionPatterns", []
                ),
                "workspace": e.get("workspace")
                or ("workspace (default)" if aid == "main" else None),
                "memory_md_lines": p.get("memory_md_lines", 0),
                "memory_files": p.get("memory_files", 0),
                "memory_bytes": p.get("memory_bytes", 0),
                "workspace_bytes": p.get("workspace_bytes", 0),
                "sessions_bytes": p.get("sessions_bytes", 0),
                "models_json": p.get("models_json", False),
            }
        )
    listed = {r["id"] for r in roster}
    orphans = [
        k
        for k, v in fs_personas.items()
        if k not in listed and k != "main" and v.get("has_workspace")
    ]
    mm_accounts = []
    for k, v in acc_map.items():
        if not isinstance(v, dict):
            continue
        mm_accounts.append(
            {
                "account": k,
                "name": v.get("name"),
                "enabled": v.get("enabled", True),
                "dmPolicy": v.get("dmPolicy"),
                "has_token": "botToken" in v,
                "allow_from": len(v.get("allowFrom", []) or []),
            }
        )

    channels = {}
    for ch in ("mattermost", "msteams", "slack", "discord", "telegram"):
        c = (base.get("channels") or {}).get(ch)
        if isinstance(c, dict):
            channels[ch] = {
                "enabled": bool(c.get("enabled")),
                "baseUrl": c.get("baseUrl")
                or (f"tenant {c.get('tenantId')}" if c.get("tenantId") else None),
                "accounts_inline": len(
                    [k for k in (c.get("accounts") or {}) if k != "$include"]
                ),
                "single_account": bool(c.get("appId") or c.get("botToken")),
            }
    plugins = sorted(
        k
        for k, v in ((base.get("plugins") or {}).get("entries") or {}).items()
        if not (isinstance(v, dict) and v.get("enabled") is False)
    )
    plugin_paths = [
        os.path.basename(p.rstrip("/"))
        for p in ((base.get("plugins") or {}).get("load") or {}).get("paths", [])
    ]
    defaults = (
        agents.get("defaults") or (base.get("agents") or {}).get("defaults") or {}
    )
    mem_search = defaults.get("memorySearch") or {}
    model_defaults = (
        defaults.get("model")
        or ((base.get("agents") or {}).get("defaults") or {}).get("model")
        or {}
    )

    servers = []
    for name, s in (
        (mcp.get("servers") if isinstance(mcp, dict) else None) or {}
    ).items():
        if not isinstance(s, dict):
            continue
        host = urlparse(s.get("url", "")).hostname if s.get("url") else None
        servers.append(
            {
                "name": name,
                "transport": s.get("transport")
                or ("stdio" if s.get("command") else "?"),
                "target": host
                or (
                    os.path.basename(s.get("command", "")) if s.get("command") else "?"
                ),
                "tools": len(((s.get("toolFilter") or {}).get("include")) or []),
                "has_auth_header": bool((s.get("headers") or {}).get("Authorization")),
            }
        )
    base_servers = [
        k for k in ((base.get("mcp") or {}).get("servers") or {}) if k != "$include"
    ]

    triage = skill_triage(axle_dir)
    skills = []
    for s in fs.get("skills", []):
        d, why = first_pass(s, triage)
        skills.append(dict(s, decision=d, rationale=why))

    running, zero = [], []
    for d in deployments.get("items", []):
        n = d["metadata"]["name"]
        r = d["spec"].get("replicas", 0) or 0
        imgs = [c["image"] for c in d["spec"]["template"]["spec"]["containers"]]
        (running if r > 0 else zero).append(
            {
                "name": n,
                "replicas": r,
                "ready": (d.get("status") or {}).get("readyReplicas", 0) or 0,
                "images": imgs,
            }
        )
    pvc_list = [
        {
            "name": p["metadata"]["name"],
            "size": p["spec"]["resources"]["requests"].get("storage"),
            "phase": (p.get("status") or {}).get("phase"),
        }
        for p in pvcs.get("items", [])
    ]
    cron_list = [
        {
            "name": c["metadata"]["name"],
            "schedule": c["spec"].get("schedule"),
            "suspend": c["spec"].get("suspend", False),
        }
        for c in cronjobs.get("items", [])
    ]
    es_names = [e["metadata"]["name"] for e in ess.get("items", [])]

    dbs = []
    for line in read_lines(os.path.join(inv, "databases.txt")):
        parts = line.split()
        if len(parts) >= 3:
            dbs.append({"instance": parts[0], "engine": parts[1], "name": parts[2]})
    buckets = []
    for line in read_lines(os.path.join(inv, "buckets.tsv")):
        p = line.split("\t")
        buckets.append(
            {
                "bucket": p[0],
                "bytes": int(p[1] or 0),
                "objects": int(p[2] or 0),
                "dashboards": int(p[3]) if len(p) > 3 and p[3] else None,
            }
        )
    secrets = read_lines(os.path.join(inv, "secret-names.txt"))
    kc = {}
    for line in read_lines(os.path.join(inv, "keycloak.txt")):
        k, _, v = line.partition(" ")
        kc.setdefault(k, []).append(v.strip())
    hosts = []
    for line in read_lines(os.path.join(inv, "hostnames.tsv")):
        p = line.split("\t")
        hosts.append(
            {
                "host": p[0],
                "path": p[1] if len(p) > 1 else "/",
                "backend": p[2] if len(p) > 2 else "",
            }
        )
    data_counts = load(os.path.join(inv, "data-counts.json"), {}) or {}

    class2 = (
        sum(r["memory_bytes"] for r in roster)
        + fs.get("mempalace", {}).get("palace_bytes", 0)
        + fs.get("gmail_ingest", {}).get("bytes", 0)
    )
    class2 += sum(
        v.get("memory_bytes", 0) for k, v in fs_personas.items() if k in orphans
    )
    return {
        "slug": slug,
        "generatedAt": os.path.basename(inv),
        "legacy_namespace": None,
        "gateway": {
            "pod": gw_pod,
            "image": gw_image,
            "openclaw_version": gw_version,
            "exec_mode": ((base.get("tools") or {}).get("exec") or {}).get("mode"),
            "plugins": plugins,
            "plugin_paths": plugin_paths,
            "model_primary": model_defaults.get("primary"),
            "model_fallbacks": model_defaults.get("fallbacks", []),
            "memory_search": mem_search,
            "chat_completions": bool(
                (((base.get("gateway") or {}).get("http") or {}).get("endpoints") or {})
                .get("chatCompletions", {})
                .get("enabled")
            ),
            "agent_to_agent": ((base.get("tools") or {}).get("agentToAgent") or {}).get(
                "enabled"
            ),
            "acp": (base.get("acp") or {}).get("enabled"),
            "browser": (base.get("browser") or {}).get("enabled"),
            "proxy": (base.get("proxy") or {}).get("proxyUrl"),
            "secret_refs": read_lines(
                os.path.join(inv, "k8s", "gateway-secret-refs.txt")
            ),
        },
        "personas": roster,
        "orphan_persona_dirs": orphans,
        "accounts": mm_accounts,
        "channels": channels,
        "mcp": {"overlay_servers": servers, "base_servers": base_servers},
        "skills": skills,
        "seeded_manifest_count": fs.get("seeded_manifest_count"),
        "memory": {
            "main_memory_md_lines": fs_personas.get("main", {}).get(
                "memory_md_lines", 0
            ),
            "mempalace": fs.get("mempalace"),
            "gmail_ingest": fs.get("gmail_ingest"),
            "indexes": fs.get("memory_indexes"),
            "class4_bytes": fs.get("class4"),
            "class5_bytes": fs.get("class5"),
            "total_state_bytes": fs.get("total_bytes"),
            "total_class2_mb": round(class2 / 1e6, 2),
            "cron_jobs": fs.get("cron_jobs"),
            "cron_jobs_enabled": fs.get("cron_jobs_enabled"),
        },
        "modules": {
            "running": running,
            "scaled_to_zero": zero,
            "pvcs": pvc_list,
            "cronjobs": cron_list,
            "externalsecrets": es_names,
        },
        "databases": dbs,
        "buckets": buckets,
        "secrets": {
            "names": secrets,
            "tenant_count": len([s for s in secrets if s.startswith("tenant--")]),
            "int_count": len([s for s in secrets if "--int--" in s]),
            "platform_count": len([s for s in secrets if s.startswith("platform--")]),
        },
        "keycloak": kc,
        "hostnames": hosts,
        "data_counts": data_counts,
    }


def mb(n):
    return f"{(n or 0) / 1e6:.1f} MB"


def img_ref(i):
    if "@sha256:" in i:
        return i
    name, _, tag = i.rpartition(":")
    return f"{name} (tag {tag})" if name and "/" not in tag else i


def md(d):
    o = []
    s = d["slug"]
    o.append(f"# Legacy inventory: `{s}`\n")
    o.append(
        f"Generated {d['generatedAt']} by `axle/tools/migrate/inventory.sh {s}` (read-only). Secret values never appear here; names only.\n"
    )
    g = d["gateway"]
    o.append("## Gateway\n")
    o.append("| Field | Value |\n|---|---|")
    o.append(f"| Image | `{img_ref(g['image'])}` |")
    o.append(f"| OpenClaw version | {g['openclaw_version']} |")
    o.append(f"| `tools.exec.mode` | {g['exec_mode']} |")
    o.append(
        f"| Primary model / fallbacks | `{g['model_primary']}` / {', '.join(f'`{m}`' for m in g['model_fallbacks'])} |"
    )
    ms = g["memory_search"] or {}
    o.append(
        f"| memorySearch | provider `{ms.get('provider', '-')}`, model `{ms.get('model', '-')}` |"
    )
    o.append(
        f"| Plugins enabled | {', '.join(f'`{p}`' for p in g['plugins']) or '-'} |"
    )
    o.append(
        f"| Custom plugin paths | {', '.join(f'`{p}`' for p in g['plugin_paths']) or '-'} |"
    )
    o.append(
        f"| chatCompletions endpoint / agentToAgent / ACP / browser | {g['chat_completions']} / {g['agent_to_agent']} / {g['acp']} / {g['browser']} |"
    )
    o.append(
        f"| Secret refs on the pod (names) | {', '.join(f'`{x}`' for x in g['secret_refs']) or '-'} |\n"
    )
    o.append("## Personas (agents.local.json5)\n")
    o.append(
        "| id | name | display | model | bindings (channel:account) | tools deny / alsoAllow | MEMORY.md lines | memory files / bytes | workspace bytes | sessions bytes |\n|---|---|---|---|---|---|---:|---|---:|---:|"
    )
    for p in d["personas"]:
        o.append(
            f"| `{p['id']}` | {p['name']} | {p['display'] or ''} {p['emoji'] or ''} | `{p['model']}` | {', '.join(p['bindings']) or '-'} | {', '.join(p['tools_deny']) or '-'} / {', '.join(p['tools_allow']) or '-'} | {p['memory_md_lines']} | {p['memory_files']} / {p['memory_bytes']} | {p['workspace_bytes']} | {p['sessions_bytes']} |"
        )
    if d["orphan_persona_dirs"]:
        o.append(
            f"\nPersona directories on disk without a roster entry (parked personas; migrate as data only): {', '.join(f'`{x}`' for x in d['orphan_persona_dirs'])}"
        )
    o.append("\n### Channel accounts (accounts.local.json5)\n")
    o.append(
        "| account | name | enabled | dmPolicy | bot token present | allowFrom entries |\n|---|---|---|---|---|---:|"
    )
    for a in d["accounts"]:
        o.append(
            f"| `{a['account']}` | {a['name'] or ''} | {a['enabled']} | {a['dmPolicy']} | {a['has_token']} | {a['allow_from']} |"
        )
    o.append("\n### Channels (base openclaw.json)\n")
    o.append("| channel | enabled | target |\n|---|---|---|")
    for k, c in d["channels"].items():
        o.append(
            f"| {k} | {c['enabled']} | `{c['baseUrl'] or '-'}`{' (single account in the base config)' if c.get('single_account') else ''} |"
        )
    o.append("\n## MCP servers (mcp.local.json5; names only)\n")
    o.append(
        "| name | transport | target | tools in filter | auth header |\n|---|---|---|---:|---|"
    )
    for sv in d["mcp"]["overlay_servers"]:
        o.append(
            f"| `{sv['name']}` | {sv['transport']} | `{sv['target']}` | {sv['tools']} | {'yes' if sv['has_auth_header'] else 'no'} |"
        )
    if d["mcp"]["base_servers"]:
        o.append(
            f"\nServers declared in the base config: {', '.join(f'`{x}`' for x in d['mcp']['base_servers'])}"
        )
    o.append("\n## Tenant skills (workspace/skills) with first-pass decision\n")
    o.append(
        f"Seeded manifest lists {d['seeded_manifest_count']} skills; seeded copies are dropped (the pack supplies them).\n"
    )
    o.append(
        "| skill | seeded copy | bytes | decision | rationale |\n|---|---|---:|---|---|"
    )
    for sk in d["skills"]:
        o.append(
            f"| `{sk['name']}` | {sk['seeded']} | {sk['bytes']} | **{sk['decision']}** | {sk['rationale']} |"
        )
    m = d["memory"]
    o.append("\n## Memory footprint\n")
    o.append("| Item | Value |\n|---|---|")
    o.append(f"| Main `workspace/MEMORY.md` | {m['main_memory_md_lines']} lines |")
    o.append(
        f"| Class 2 total (memory files + palace + gmail-ingest) | {m['total_class2_mb']} MB |"
    )
    mp = m["mempalace"] or {}
    o.append(
        f"| MemPalace | present={mp.get('present')} palace={mb(mp.get('palace_bytes'))} venv={mp.get('venv')} files={', '.join(mp.get('files', []))} |"
    )
    gi = m["gmail_ingest"] or {}
    o.append(
        f"| gmail-ingest state | present={gi.get('present')} {mb(gi.get('bytes'))} files={len(gi.get('files', []))} |"
    )
    o.append(
        f"| memorySearch indexes (class 4, regenerated) | {', '.join(f'`{k}` {mb(v)}' for k, v in (m['indexes'] or {}).items()) or '-'} |"
    )
    o.append(
        f"| Class 4 caches (not migrated) | {', '.join(f'`{k}` {mb(v)}' for k, v in (m['class4_bytes'] or {}).items()) or '-'} |"
    )
    o.append(
        f"| Class 5 residue (archived redacted) | {', '.join(f'`{k}` {mb(v)}' for k, v in (m['class5_bytes'] or {}).items()) or '-'} |"
    )
    o.append(
        f"| Cron jobs in state sqlite | {m['cron_jobs']} (enabled: {m['cron_jobs_enabled']}) |"
    )
    o.append(f"| Total state dir | {mb(m['total_state_bytes'])} |")
    mod = d["modules"]
    o.append("\n## Modules\n")
    o.append("### Running (replicas > 0)\n")
    o.append("| deployment | replicas | ready | images |\n|---|---:|---:|---|")
    for r in mod["running"]:
        # image tags rendered as "name (tag x)" so secret scanners do not read name:tag as a credential
        o.append(
            f"| `{r['name']}` | {r['replicas']} | {r['ready']} | {', '.join(f'`{img_ref(i)}`' for i in r['images'])} |"
        )
    o.append(
        f"\nScaled to zero ({len(mod['scaled_to_zero'])}): {', '.join('`{}`'.format(z['name']) for z in mod['scaled_to_zero']) or '-'}\n"
    )
    o.append("### PVCs\n")
    o.append("| pvc | size | phase |\n|---|---|---|")
    for p in mod["pvcs"]:
        o.append(f"| `{p['name']}` | {p['size']} | {p['phase']} |")
    o.append("\n### CronJobs\n")
    o.append("| cronjob | schedule | suspended |\n|---|---|---|")
    for c in mod["cronjobs"]:
        o.append(f"| `{c['name']}` | `{c['schedule']}` | {c['suspend']} |")
    o.append(
        f"\nExternalSecrets ({len(mod['externalsecrets'])}): {', '.join(f'`{e}`' for e in mod['externalsecrets']) or '-'}\n"
    )
    o.append(
        "## Databases (Cloud SQL, names only; sizes need a query and are not read)\n"
    )
    o.append("| instance | engine | database |\n|---|---|---|")
    for db in d["databases"]:
        o.append(f"| `{db['instance']}` | {db['engine']} | `{db['name']}` |")
    o.append("\n## Buckets\n")
    o.append("| bucket | bytes | objects | dashboards (json) |\n|---|---:|---:|---:|")
    for b in d["buckets"]:
        o.append(
            f"| `{b['bucket']}` | {b['bytes']} | {b['objects']} | {'' if b['dashboards'] is None else b['dashboards']} |"
        )
    kc = d["keycloak"]
    o.append("\n## Keycloak realm\n")
    if kc:
        o.append("| Field | Value |\n|---|---|")
        for k, v in kc.items():
            o.append(f"| {k} | {'; '.join(v)} |")
    else:
        o.append("Not read (`--no-keycloak`) or unavailable.")
    sec = d["secrets"]
    o.append("\n## Secret Manager (names only)\n")
    o.append(
        f"tenant-- prefix: {sec['tenant_count']} (of which `--int--`: {sec['int_count']}); platform--<slug>-- prefix: {sec['platform_count']}.\n"
    )
    o.append("<details><summary>names</summary>\n")
    o.append(", ".join(f"`{n}`" for n in sec["names"]))
    o.append("\n</details>\n")
    o.append("## Public hostnames served\n")
    o.append("| host | path | backend |\n|---|---|---|")
    for h in d["hostnames"]:
        o.append(f"| `{h['host']}` | `{h['path']}` | `{h['backend']}` |")
    if d["data_counts"]:
        o.append("\n## Data-level counts (legacy APIs)\n")
        o.append("```json\n" + json.dumps(d["data_counts"], indent=1) + "\n```")
    return "\n".join(o) + "\n"


def main(argv):
    if argv and argv[0] == "--markdown":
        sys.stdout.write(md(load(argv[1])))
        return 0
    inv, slug, gw_image, gw_version, gw_pod = argv[:5]
    axle_dir = argv[5] if len(argv) > 5 else ""
    print(
        json.dumps(build(inv, slug, gw_image, gw_version, gw_pod, axle_dir), indent=1)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
