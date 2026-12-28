#!/usr/bin/env python3
"""convert-overlay.py <slug> [--state <snapshot-dir>] [--out <dir>] [--dm-open]

Converts the legacy OpenClaw configuration of one tenant (openclaw.json + the four *.local.json5
overlays, from export-state.sh's latest snapshot) into:

  <out>/overlay/agents.local.json5      OpenClaw 2026.9.x `entries` roster (legacy `list` -> map),
                                        per-persona workspace under <state>/workspace/personas/<id>,
                                        tools.* removed (they move to the department pack manifest)
  <out>/overlay/accounts.local.json5    channel accounts with every bot token replaced by an
                                        ${ENV} placeholder fed from Secret Manager through the
                                        spoke chart's `secrets.extra` list
  <out>/overlay/bindings.local.json5    routing, plus a `default` account -> `main` route binding for every
                                        tenant (OpenClaw 2026.9.5 drops an inbound message to the channel's
                                        default account when the roster has several agents and no binding
                                        names an owner: AgentSelectionRequiredError)
  <out>/overlay/mcp.local.json5         governed-gateway entries only (through the sidecar's loopback
                                        JWT proxy); legacy shared servers are mapped by name, tool
                                        filters kept, unported servers left commented out
  <out>/department-pack/<slug>/pack.yaml + personas/<id>/{SOUL,AGENTS,IDENTITY}.md
                                        department pack skeleton: personas from agents.local.json5,
                                        tool allow/deny from the legacy entries, identity files copied
                                        from the legacy persona workspaces (credential-shaped strings
                                        redacted; hostnames flagged)
  <out>/values-fragment.yaml            fleet values derived from the base config (channels enabled,
                                        model catalog ids used, maxPersonas, base overrides such as
                                        the chat completions endpoint)
  <out>/secrets-map.tsv                 legacy secret name -> Axle secret name proposals (bot tokens,
                                        integration credentials); consumed by secrets-copy.sh
  <out>/report.md                       what moved where, what was dropped, what needs a decision

Nothing here names a tenant, a hostname, or a project: the slug is the parameter and everything
else comes from the snapshot and ${MIGRATE_HOME}/legacy.env. Secret values are never printed; the
converted overlay carries placeholders only.
"""

import argparse
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(HERE, "lib")
STATE = "/home/node/.openclaw"
# legacy shared MCP server name -> Axle governed-gateway server name (None = not ported yet)
SERVER_MAP = {
    "planka": "planka",
    "outlook": "outlook",
    "crm": "crm",
    "sharepoint": "sharepoint",
    "ms-teams": "ms-teams",
    "msteams": "ms-teams",
    "fireflies": "fireflies",
    "mercury": "mercury",
    "akaunting": "akaunting",
    "aws": "aws",
    "cloudflare": "cloudflare",
    "serpapi": "serpapi",
    "mempalace": None,
    "stripe": None,
}
# Servers live on Axle today (status 2026-09-21: planka, outlook; serpapi, cloudflare, crm, ms-teams, sharepoint, mercury, fireflies, aws ported the same night). Others render commented out with a dependency note.
PORTED = {
    "planka",
    "outlook",
    "serpapi",
    "cloudflare",
    "crm",
    "ms-teams",
    "sharepoint",
    "mercury",
    "fireflies",
    "aws",
    # Google Workspace parity plan GW02/GW03 (2026-09-26): registered on the hub for the tenants that opt in.
    "gdrive",
    "gmail",
}
# legacy integration secret key prefix -> Axle server name (int--<server>--<slug>--<KEY>)
INT_KEY_SERVER = [
    (re.compile(r"^MSFT_"), "outlook"),
    (re.compile(r"^MSTEAMS_"), "ms-teams"),
    (re.compile(r"^GHOST_"), "ghost"),
    (re.compile(r"^MERCURY_"), "mercury"),
    (re.compile(r"^GITHUB_"), "github"),
    (re.compile(r"^AKAUNTING_"), "akaunting"),
    (re.compile(r"^FIREFLIES_"), "fireflies"),
    (re.compile(r"^AWS_"), "aws"),
    (re.compile(r"^QBO_"), "quickbooks"),
    (re.compile(r"^HUB_DOCS_"), "docs"),
    (re.compile(r"^TWENTY_"), "crm"),
    (re.compile(r"^PLANKA_"), "planka"),
    (re.compile(r"^SERPAPI_"), "serpapi"),
    (re.compile(r"^CLOUDFLARE_|^CF_"), "cloudflare"),
]
HOST_RE = re.compile(r"\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.(?:ai|com|net|org|io|dev)\b")


def sh(cmd, inp=None):
    return subprocess.run(
        cmd, input=inp, capture_output=True, text=True, check=True
    ).stdout


def json5_load(path):
    env = dict(os.environ)
    env["NODE_PATH"] = (
        env.get("NODE_PATH", "") + ":/usr/lib/node_modules/openclaw/node_modules"
    )
    out = subprocess.run(
        ["node", os.path.join(LIB, "json5-tool.js"), "json", path],
        capture_output=True,
        text=True,
        env=env,
    )
    if out.returncode != 0:
        raise SystemExit(f"cannot parse {path}: {out.stderr.strip()}")
    return json.loads(out.stdout)


def json5_write(path, doc, comment):
    env = dict(os.environ)
    env["NODE_PATH"] = (
        env.get("NODE_PATH", "") + ":/usr/lib/node_modules/openclaw/node_modules"
    )
    doc = dict(doc) if isinstance(doc, dict) else doc
    payload = json.dumps(dict(doc, __comment=comment) if isinstance(doc, dict) else doc)
    subprocess.run(
        ["node", os.path.join(LIB, "json5-tool.js"), "write", path],
        input=payload,
        text=True,
        check=True,
        env=env,
    )
    if not isinstance(doc, dict):  # arrays: prepend the comment by hand
        with open(path) as f:
            body = f.read()
        with open(path, "w") as f:
            f.write(f"// {comment}\n{body}")


def redact_text(s):
    return subprocess.run(
        [sys.executable, os.path.join(LIB, "redact.py"), "--stream"],
        input=s,
        capture_output=True,
        text=True,
    ).stdout


def env_name(account):
    return "TENANT_" + re.sub(r"[^A-Z0-9]", "_", account.upper()) + "_BOT_TOKEN"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("slug")
    ap.add_argument(
        "--state", help="snapshot dir (default: ${MIGRATE_HOME}/<slug>/state/latest)"
    )
    ap.add_argument(
        "--out", help="output dir (default: ${MIGRATE_HOME}/<slug>/converted)"
    )
    ap.add_argument(
        "--secrets",
        help="legacy secret names file (default: inventory/latest/secret-names.txt)",
    )
    ap.add_argument(
        "--dm-open",
        action="store_true",
        help="rewrite dmPolicy 'pairing' -> 'open' on the converted channel accounts (the legacy pairing flow needs an approval nobody can give on Axle; the internal tenant runs open, a customer tenant decides at cutover, tenant-migration.md)",
    )
    a = ap.parse_args()
    slug = a.slug
    if not re.match(r"^[a-z][a-z0-9-]{1,30}[a-z0-9]$", slug):
        raise SystemExit("bad slug")
    home = os.environ.get("MIGRATE_HOME", os.path.expanduser("~/axle-migrate"))
    snap = a.state or os.path.join(home, slug, "state", "latest")
    tree = os.path.join(snap, "tree")
    out = a.out or os.path.join(home, slug, "converted")
    if not os.path.isdir(tree):
        raise SystemExit(
            f"no state snapshot at {snap}; run export-state.sh {slug} first"
        )
    os.umask(0o077)
    for d in ("overlay", f"department-pack/{slug}/personas"):
        os.makedirs(os.path.join(out, d), exist_ok=True)
    notes, decisions = [], []

    base = (
        json5_load(os.path.join(tree, "openclaw.json"))
        if os.path.exists(os.path.join(tree, "openclaw.json"))
        else {}
    )
    agents = (
        json5_load(os.path.join(tree, "agents.local.json5"))
        if os.path.exists(os.path.join(tree, "agents.local.json5"))
        else {}
    )
    accounts = (
        json5_load(os.path.join(tree, "accounts.local.json5"))
        if os.path.exists(os.path.join(tree, "accounts.local.json5"))
        else {}
    )
    bindings = (
        json5_load(os.path.join(tree, "bindings.local.json5"))
        if os.path.exists(os.path.join(tree, "bindings.local.json5"))
        else []
    )
    mcp = (
        json5_load(os.path.join(tree, "mcp.local.json5"))
        if os.path.exists(os.path.join(tree, "mcp.local.json5"))
        else {}
    )

    # ---- agents: list -> entries -------------------------------------------------------------
    entries_in = agents.get("list")
    if entries_in is None and isinstance(agents.get("entries"), dict):
        entries_in = [dict(v, id=k) for k, v in agents["entries"].items()]
    entries_in = entries_in or [{"id": "main", "name": "Assistant"}]
    defaults = agents.get("defaults") or {}
    alias_map = {}
    for mid, spec in (defaults.get("models") or {}).items():
        if isinstance(spec, dict) and spec.get("alias"):
            alias_map[spec["alias"]] = mid
    entries, personas, models_used = {}, [], set()
    for e in entries_in:
        aid = e.get("id")
        if not aid or not re.match(r"^[a-z][a-z0-9-]{0,30}$", aid):
            notes.append(f"agent id `{aid}` is not a valid Axle entry id; skipped")
            continue
        n = {}
        if e.get("name"):
            n["name"] = e["name"]
        if isinstance(e.get("identity"), dict):
            n["identity"] = e["identity"]
        m = e.get("model")
        if isinstance(m, dict):
            m = m.get("primary")
        if m:
            m = alias_map.get(m, m)
            n["model"] = m
            models_used.add(m)
        if isinstance(e.get("groupChat"), dict):
            n["groupChat"] = e["groupChat"]
        if aid == "main":
            # OpenClaw 2026.9.x with agents.ownership=explicit resolves an entry without `workspace` to
            # <agents.defaults.workspace>/<id>; the migrated main workspace IS the defaults directory (without this,
            # the main agent boots on an empty workspace/main/ with BOOTSTRAP.md).
            n["workspace"] = f"{STATE}/workspace"
        elif os.path.isdir(os.path.join(tree, "agents", aid, "workspace")):
            n["workspace"] = (
                f"{STATE}/workspace/personas/{aid}"  # import-state.sh places the legacy persona workspace there
            )
        elif aid != "main":
            notes.append(
                f"`{aid}`: no legacy workspace directory; the persona uses the default workspace"
            )
        for k in ("agentDir", "tools", "skills", "subagents", "heartbeat", "sandbox"):
            if k in e:
                notes.append(
                    f"`{aid}`: legacy key `{k}` is base/pack-owned on Axle; "
                    + (
                        "moved to the department pack personas[].tools"
                        if k == "tools"
                        else "dropped"
                    )
                )
        entries[aid] = n
        personas.append(
            {
                "id": aid,
                "name": e.get("name") or aid,
                "display": (e.get("identity") or {}).get("name"),
                "tools": e.get("tools") or {},
                "model": m,
                "legacy_workspace": e.get("workspace"),
            }
        )
    if "main" not in entries:
        entries = {
            "main": {"name": personas[0]["name"] if personas else "Assistant"},
            **entries,
        }
        notes.append(
            "no `main` entry in the legacy roster; added one (Axle seeds `main` and requires it)"
        )
    json5_write(
        os.path.join(out, "overlay", "agents.local.json5"),
        {"entries": entries},
        f"Tenant-owned roster converted from the legacy agents.local.json5 (list -> entries) for spoke {slug}. Base owns agents.defaults; per-persona tools live in the department pack.",
    )

    # ---- accounts: tokens -> ${ENV} placeholders ---------------------------------------------
    ch = base.get("channels") or {}
    mm_enabled = bool((ch.get("mattermost") or {}).get("enabled"))
    teams_enabled = bool((ch.get("msteams") or {}).get("enabled")) or bool(
        ((base.get("plugins") or {}).get("entries") or {})
        .get("msteams", {})
        .get("enabled")
    )
    acc_out, secrets_extra, secrets_map = {}, [], []
    for acc, spec in accounts.items() if isinstance(accounts, dict) else []:
        if not isinstance(spec, dict):
            continue
        s2 = {
            k: v
            for k, v in spec.items()
            if k not in ("botToken", "token", "accessToken", "password")
        }
        if s2.get("dmPolicy") == "pairing":
            if a.dm_open:
                s2["dmPolicy"] = "open"
                notes.append(f"account `{acc}`: dmPolicy pairing -> open (--dm-open)")
            else:
                decisions.append(
                    f"account `{acc}` keeps dmPolicy 'pairing': a DM is answered only after a pairing approval, which no operator path grants on Axle; decide at cutover whether to open it (convert with --dm-open, or edit accounts.local.json5 and issue the restart directive)"
                )
        if any(k in spec for k in ("botToken", "token", "accessToken")):
            ev = env_name(acc)
            s2["botToken"] = "${" + ev + "}"
            secrets_extra.append(ev)
            secrets_map.append(
                (
                    f"<legacy: token of account {acc} (see report)>",
                    f"tenant--{slug}--{ev}",
                    "mattermost bot token; value copied from the legacy overlay by secrets-copy.sh --from-overlay",
                )
            )
        if "requireMention" not in s2:
            # Mention-by-default (2026-09-23): ambient listening only by an explicit requireMention: false.
            s2["requireMention"] = True
            notes.append(
                f"account `{acc}`: requireMention true (legacy omitted the key; mention-by-default)"
            )
        acc_out[acc] = s2
    accounts_doc = {}
    if mm_enabled or acc_out:
        accounts_doc["mattermost"] = {
            "baseUrl": f"http://mattermost.spoke-{slug}.svc.cluster.local:8065",
            "accounts": acc_out,
        }
        notes.append(
            f"mattermost baseUrl points at the tenant Mattermost module service in spoke-{slug}; the module must exist before the channel is enabled (legacy target: {(ch.get('mattermost') or {}).get('baseUrl')})"
        )
    if teams_enabled:
        # Legacy keeps one Teams app in the base (channels.msteams.{appId,appPassword,tenantId,...}); on Axle the
        # base owns `enabled` (+ webhook) and the overlay owns the credentials as placeholders. @openclaw/msteams
        # 2026.9.5 is single-account: its channel schema has appId/appPassword/tenantId and the policies at
        # channels.msteams.* and no `accounts` key (additionalProperties: false), so the keys stay flat; an
        # `accounts.default` wrapper makes the gateway exit 78 "config is invalid".
        tm = ch.get("msteams") or {}
        acct = {
            k: v
            for k, v in tm.items()
            if k
            in (
                "dmPolicy",
                "groupPolicy",
                "allowFrom",
                "groupAllowFrom",
                "requireMention",
                "replyStyle",
            )
        }
        acct.update(
            {
                "appId": "${TENANT_MSTEAMS_APP_ID}",
                "appPassword": "${TENANT_MSTEAMS_APP_PASSWORD}",
                "tenantId": "${TENANT_MSTEAMS_TENANT_ID}",
            }
        )
        accounts_doc["msteams"] = acct
        if tm.get("webhook"):
            decisions.append(
                "msteams webhook settings present in the legacy base ({}); the Axle edge needs the equivalent /api/messages route".format(
                    ", ".join(sorted((tm.get("webhook") or {}).keys()))
                )
            )
        for k in ("MSTEAMS_APP_ID", "MSTEAMS_APP_PASSWORD", "MSTEAMS_TENANT_ID"):
            secrets_extra.append("TENANT_" + k)
            secrets_map.append(
                (
                    f"tenant--{slug}--{k}",
                    f"tenant--{slug}--TENANT_{k}",
                    "msteams channel credential",
                )
            )
        decisions.append(
            "msteams channel: the Axle base has `channels.msteams.enabled` but no Teams webhook route yet (legacy used a per-tenant nginx proxy at /api/messages); needs the Teams ingress path on the edge before cutover"
        )
    json5_write(
        os.path.join(out, "overlay", "accounts.local.json5"),
        accounts_doc,
        "Channel accounts converted from the legacy accounts.local.json5. Bot tokens are ${ENV} placeholders resolved from gateway-tokens (fleet values secrets.extra). Base owns enable flags and policy.",
    )

    # ---- bindings ---------------------------------------------------------------------------
    b_out = []
    for b in bindings if isinstance(bindings, list) else []:
        b2 = {k: v for k, v in b.items() if k != "comment"}
        if b.get("agentId") not in entries:
            notes.append(f"binding for unknown agent `{b.get('agentId')}` dropped")
            continue
        b_out.append(b2)
    # The channel's default account (base channels.mattermost.botToken, accountId `default`) has no legacy binding: the
    # legacy roster was `list` with one default=true agent, which resolved it implicitly. With agents.ownership=explicit
    # and more than one agent OpenClaw 2026.9.5 refuses to pick an owner and drops the message
    # ("AgentSelectionRequiredError: ... account default routing has no explicit owner"), so every tenant gets an
    # explicit default -> main route for each Mattermost roster.
    if mm_enabled or acc_out:

        def _is_default_route(b):
            m = b.get("match") or {}
            return (
                b.get("type", "route") == "route"
                and m.get("channel") == "mattermost"
                and m.get("accountId", "default") == "default"
            )

        if not any(_is_default_route(b) for b in b_out):
            b_out.append(
                {
                    "type": "route",
                    "agentId": "main",
                    "match": {"channel": "mattermost", "accountId": "default"},
                }
            )
            notes.append(
                "binding added: mattermost account `default` -> `main` (no legacy binding named the owner of the default account)"
            )
    if teams_enabled:
        decisions.append(
            "msteams is single-account: confirm with `openclaw config validate` whether a `{channel: msteams, accountId: default}` -> main binding is needed for a multi-agent roster (not emitted; only the Mattermost default is known to need it)"
        )
    json5_write(
        os.path.join(out, "overlay", "bindings.local.json5"),
        b_out,
        "Account -> persona routing converted from the legacy bindings.local.json5 (comments stripped); the default account routes to main.",
    )

    # ---- mcp: governed gateway via the sidecar loopback proxy -------------------------------
    servers_in = (mcp.get("servers") if isinstance(mcp, dict) else None) or {}
    for k, v in ((base.get("mcp") or {}).get("servers") or {}).items():
        if k != "$include" and k not in servers_in and isinstance(v, dict):
            servers_in[k] = v
    mcp_out, unported = {}, []
    for name, spec in servers_in.items():
        if not isinstance(spec, dict):
            continue
        target = SERVER_MAP.get(name, name)
        if target is None or spec.get("command"):
            unported.append(
                (
                    name,
                    "stdio/local server; "
                    + (
                        "MemPalace parity requirement (see report)"
                        if name == "mempalace"
                        else "not a governed-gateway package"
                    ),
                )
            )
            continue
        entry = {
            "url": f"http://127.0.0.1:8090/mcp/{target}",
            "transport": "streamable-http",
        }
        if isinstance(spec.get("toolFilter"), dict):
            entry["toolFilter"] = spec["toolFilter"]
        if target in PORTED:
            mcp_out[target] = entry
        else:
            unported.append(
                (
                    name,
                    f"governed-gateway package `{target}` not ported yet; entry prepared in report",
                )
            )
            mcp_out[f"__pending_{target}"] = entry
    pending = {
        k[len("__pending_") :]: v
        for k, v in mcp_out.items()
        if k.startswith("__pending_")
    }
    live = {k: v for k, v in mcp_out.items() if not k.startswith("__pending_")}
    json5_write(
        os.path.join(out, "overlay", "mcp.local.json5"),
        live,
        "Tenant MCP client entries: governed-gateway servers through the sidecar loopback JWT proxy (127.0.0.1:8090). No tokens in this file.",
    )
    with open(os.path.join(out, "overlay", "mcp.pending.json"), "w") as f:
        json.dump(pending, f, indent=1)

    # ---- department pack skeleton ------------------------------------------------------------
    pack_dir = os.path.join(out, "department-pack", slug)
    pack_personas, hosts_found = [], {}
    for p in personas:
        pid = p["id"]
        src = (
            os.path.join(tree, "workspace")
            if pid == "main"
            else os.path.join(tree, "agents", pid, "workspace")
        )
        dst = os.path.join(pack_dir, "personas", pid)
        os.makedirs(dst, exist_ok=True)
        templates = {}
        for fn in (
            "SOUL.md",
            "AGENTS.md",
            "IDENTITY.md",
            "USER.md",
            "HEARTBEAT.md",
            "TOOLS.md",
            "BRAND.md",
        ):
            sp = os.path.join(src, fn)
            if os.path.exists(sp):
                with open(sp, errors="surrogateescape") as f:
                    body = f.read()
                red = redact_text(body)
                hosts = sorted(set(HOST_RE.findall(red)))
                if hosts:
                    hosts_found[f"{pid}/{fn}"] = hosts
                with open(os.path.join(dst, fn), "w", errors="surrogateescape") as f:
                    f.write(red)
                templates[fn.split(".")[0].lower()] = f"personas/{pid}/{fn}"
        tools = p["tools"] or {}
        pack_personas.append(
            {
                "id": pid,
                "name": p["display"] or p["name"],
                "description": f"Migrated from the legacy roster ({p['name']})",
                "templates": templates,
                "model": {"primary": p["model"] or "litellm/default"},
                "tools": {
                    "allow": tools.get("alsoAllow", []),
                    "deny": sorted(set(tools.get("deny", [])) | {"exec", "process"}),
                },
            }
        )
    pack_yaml = [
        "# Department pack skeleton generated by axle/tools/migrate/convert-overlay.py (ADR-004, PRD 14).",
        "# Review: persona texts were copied from the legacy workspaces with credential-shaped strings",
        "# redacted; hostnames listed in report.md must be removed before the pack is signed.",
        "apiVersion: axle.dev/v1",
        "kind: AgentPack",
        f"name: department-{slug}",
        "version: 0.0.0-dev",
        f"description: Personas of tenant {slug}, composed on spoke-base.",
        "composes: [spoke-base]",
        "compatibility:",
        '  openclaw: ">=2026.9.5 <2026.11.0"',
        '  axleSpokeChart: ">=0.0.0-dev"',
        "  profiles: [standard, regulated]",
        "channels:",
        f"  supported: [{', '.join(c for c, on in (('mattermost', mm_enabled), ('msteams', teams_enabled)) if on) or 'mattermost'}]",
        f"requiredMcpServers: [{', '.join(sorted(live))}]",
        "modelMatrix:",
        "  default: litellm/default",
        "  lanes:",
    ]
    for m in sorted(models_used):
        pack_yaml.append(f"    {re.sub(r'[^a-z0-9]+', '-', m.lower()).strip('-')}: {m}")
    pack_yaml += [
        "skills: []   # tenant-authored skills that graduate into the pack (see report.md class 3)",
        "personas:",
    ]
    for pp in pack_personas:
        pack_yaml.append(f"  - id: {pp['id']}")
        pack_yaml.append(f"    name: {json.dumps(pp['name'])}")
        pack_yaml.append(f"    description: {json.dumps(pp['description'])}")
        pack_yaml.append("    templates:")
        for k, v in pp["templates"].items():
            pack_yaml.append(f"      {k}: {v}")
        pack_yaml.append(f"    model: {{ primary: {pp['model']['primary']} }}")
        pack_yaml.append(
            f"    tools: {{ allow: {json.dumps(pp['tools']['allow'])}, deny: {json.dumps(pp['tools']['deny'])} }}"
        )
    with open(os.path.join(pack_dir, "pack.yaml"), "w") as f:
        f.write("\n".join(pack_yaml) + "\n")

    # ---- fleet values fragment -----------------------------------------------------------------
    tools_base = base.get("tools") or {}
    ms = (
        defaults.get("memorySearch")
        or ((base.get("agents") or {}).get("defaults") or {}).get("memorySearch")
        or {}
    )
    frag = {
        "gateway": {
            "channels": {
                "mattermost": {
                    "enabled": mm_enabled,
                    "replyToMode": (ch.get("mattermost") or {}).get(
                        "replyToMode", "all"
                    ),
                },
                "msteams": {"enabled": teams_enabled},
            },
            "models": {
                "primary": "litellm/default",
                "fallbacks": [],
                "catalogIdsUsedByPersonas": sorted(models_used),
            },
            "baseConfigOverrides": {
                "gateway": {
                    "http": {"endpoints": {"chatCompletions": {"enabled": True}}}
                },
                # PROPOSED (not merged by provision-spoke.sh): memorySearch through LiteLLM's OpenAI-compatible
                # embeddings route with a Vertex model; key names to be verified with `openclaw config validate`.
                "agents": {
                    "defaults": {
                        "memorySearch": {
                            "provider": "openai",
                            "model": "text-embedding-005",
                            "remote": {
                                "baseUrl": "http://llm-proxy.platform.svc.cluster.local:4000/v1",
                                "apiKey": "${LLM_PROXY_KEY}",
                            },
                            "legacy": {
                                "provider": ms.get("provider"),
                                "model": ms.get("model"),
                            },
                        }
                    }
                },
            },
        },
        "budgets": {"maxPersonas": max(len(entries), 1)},
        "secrets": {"extra": sorted(set(secrets_extra))},
        "legacy": {
            "execMode": (tools_base.get("exec") or {}).get("mode"),
            "agentToAgent": (tools_base.get("agentToAgent") or {}).get("enabled"),
            "acp": (base.get("acp") or {}).get("enabled"),
            "browser": (base.get("browser") or {}).get("enabled"),
        },
    }
    with open(os.path.join(out, "values-fragment.yaml"), "w") as f:
        f.write(
            "# Fleet values derived from the legacy base config; provision-spoke.sh merges the gateway/budgets/secrets keys.\n"
        )
        f.write(
            "# `legacy` is informational (exec mode etc. are not carried: spokes never run unsandboxed exec, ADR-002).\n"
        )
        import yaml

        yaml.safe_dump(frag, f, sort_keys=False)

    # ---- secrets map ---------------------------------------------------------------------------
    names_file = a.secrets or os.path.join(
        home, slug, "inventory", "latest", "secret-names.txt"
    )
    legacy_names = []
    if os.path.exists(names_file):
        with open(names_file) as handle:
            legacy_names = [line.strip() for line in handle if line.strip()]
    for n in legacy_names:
        m = re.match(rf"^tenant--{re.escape(slug)}--int--(.+)$", n)
        if m:
            key = m.group(1)
            server = next((s for rx, s in INT_KEY_SERVER if rx.search(key)), "unmapped")
            secrets_map.append(
                (
                    n,
                    f"int--{server}--{slug}--{key}",
                    f"integration credential for governed-gateway server `{server}`"
                    + ("" if server != "unmapped" else " (decide the server)"),
                )
            )
    carry = {  # module secrets whose value must survive a database restore
        "TWENTY_APP_SECRET": "Twenty encrypts stored tokens with APP_SECRET; a restored database needs the same value",
        "AKAUNTING_APP_KEY": "Laravel APP_KEY encrypts settings; needed to read a restored books database",
        "PLANKA_SECRET_KEY": "Planka JWT signing key; keeps existing sessions/API tokens valid after restore",
        "DOCUMENSO_ENCRYPTION_KEY": "Documenso field encryption; needed if e-sign data is restored (no Axle module yet)",
        "DOCUMENSO_ENCRYPTION_SECONDARY_KEY": "Documenso secondary encryption key",
        "DOCUMENSO_SIGNING_P12": "Documenso signing certificate",
        "DOCUMENSO_SIGNING_PASSPHRASE": "Documenso signing passphrase",
        "MM_ADMIN_TOKEN": "Mattermost admin token used by the data-level parity checks (valid after the DB restore)",
        "TWENTY_API_KEY": "Twenty API key (restored with the database) for mcp-crm / parity checks",
        "PLANKA_API_KEY": "Planka user API key (restored with the database) for mcp-planka / parity checks",
        "OPENCLAW_MM_BOT_TOKEN": "default Mattermost bot token (account `default`)",
    }
    axle_name_for = {
        "TWENTY_API_KEY": f"int--crm--{slug}--API_KEY",
        "PLANKA_API_KEY": f"int--planka--{slug}--API_KEY",
        "MM_ADMIN_TOKEN": f"int--mattermost--{slug}--ADMIN_TOKEN",
        "OPENCLAW_MM_BOT_TOKEN": f"tenant--{slug}--{env_name('default')}",
    }
    for n in legacy_names:
        m = re.match(rf"^(?:tenant|platform)--{re.escape(slug)}--([A-Z0-9_]+)$", n)
        if m and m.group(1) in carry:
            secrets_map.append(
                (
                    n,
                    axle_name_for.get(m.group(1), f"tenant--{slug}--{m.group(1)}"),
                    carry[m.group(1)],
                )
            )
    with open(os.path.join(out, "secrets-map.tsv"), "w") as f:
        f.write(
            "# legacy_secret_name\taxle_secret_name\twhy  (consumed by secrets-copy.sh; edit before running; names only)\n"
        )
        seen = set()
        for row in secrets_map:
            if row[1] in seen:
                continue
            seen.add(row[1])
            f.write("\t".join(row) + "\n")

    # ---- report ---------------------------------------------------------------------------------
    r = [
        f"# Conversion report: `{slug}`",
        "",
        f"Source snapshot: `{os.path.realpath(snap)}`",
        "",
        "## Personas",
        "",
        "| id | name | model | legacy tools deny / alsoAllow | Axle workspace |",
        "|---|---|---|---|---|",
    ]
    for p in personas:
        t = p["tools"] or {}
        ws = (
            "workspace/ (default, explicit)"
            if p["id"] == "main"
            else (
                f"workspace/personas/{p['id']}/"
                if "workspace" in entries.get(p["id"], {})
                else "workspace/ (default)"
            )
        )
        r.append(
            f"| `{p['id']}` | {p['display'] or p['name']} | `{p['model'] or 'default'}` | {', '.join(t.get('deny', [])) or '-'} / {', '.join(t.get('alsoAllow', [])) or '-'} | `{ws}` |"
        )
    r += [
        "",
        "## Channel accounts",
        "",
        "| account | env placeholder | Axle secret |",
        "|---|---|---|",
    ]
    for acc in acc_out:
        r.append(
            f"| `{acc}` | `${{{env_name(acc)}}}` | `tenant--{slug}--{env_name(acc)}` |"
        )
    r += [
        "",
        f"Channels: mattermost={mm_enabled}, msteams={teams_enabled}.",
        "",
        "## MCP servers",
        "",
        "| legacy | Axle | state |",
        "|---|---|---|",
    ]
    for name in servers_in:
        tgt = SERVER_MAP.get(name, name)
        state = (
            "live" if tgt in live else ("pending port" if tgt in pending else "dropped")
        )
        r.append(f"| `{name}` | `{tgt or '-'}` | {state} |")
    for n, why in unported:
        r.append(f"- `{n}`: {why}")
    r += [
        "",
        "## Base-owned settings not carried into the overlay (fleet values instead)",
        "",
        f"- memorySearch: legacy provider `{ms.get('provider')}` model `{ms.get('model')}` -> Axle uses LiteLLM (Vertex embeddings); re-index after import (values-fragment.yaml).",
        f"- tools.exec.mode was `{(tools_base.get('exec') or {}).get('mode')}`; Axle spokes deny exec/process (ADR-002).",
        f"- agentToAgent={((tools_base.get('agentToAgent') or {}).get('enabled'))}, acp={(base.get('acp') or {}).get('enabled')}, browser={(base.get('browser') or {}).get('enabled')}: base-owned, off by default on Axle; enable per profile if the tenant needs them.",
        "- chat completions endpoint enabled in baseConfigOverrides so test-spoke.sh can run the recall test.",
        "",
        "## Notes",
        "",
    ]
    r += [f"- {n}" for n in notes] or ["- none"]
    r += ["", "## Decisions needed", ""]
    r += [f"- {d}" for d in decisions] or ["- none"]
    if hosts_found:
        r += [
            "",
            "## Hostnames found in persona texts (remove before signing the pack)",
            "",
        ]
        for k, v in hosts_found.items():
            r.append(f"- `{k}`: {', '.join(f'`{h}`' for h in v)}")
    r += [
        "",
        "## Secrets map",
        "",
        f"`{os.path.join(out, 'secrets-map.tsv')}` ({len(seen)} rows). Review, then `secrets-copy.sh {slug} --execute`.",
        "",
    ]
    with open(os.path.join(out, "report.md"), "w") as f:
        f.write(redact_text("\n".join(r)))
    print(
        json.dumps(
            {
                "out": out,
                "personas": len(entries),
                "accounts": len(acc_out),
                "mcp_live": sorted(live),
                "mcp_pending": sorted(pending),
                "secrets_extra": sorted(set(secrets_extra)),
                "secrets_map_rows": len(seen),
            }
        )
    )


if __name__ == "__main__":
    main()
