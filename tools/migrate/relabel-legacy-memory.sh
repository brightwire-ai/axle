#!/usr/bin/env bash
# relabel-legacy-memory.sh <slug> [--dry-run] [--date YYYY-MM-DD] [--reindex]
#
# Relabels the memory a tenant carried from the legacy spoke (docs/runbooks/agent-memory.md 9.2, tenant rule
# 9.4) so that recall still works but nothing legacy reads as a current fact. Run once per tenant after
# import-state.sh (cutover day for customer tenants: docs/runbooks/tenant-migration.md); idempotent.
#
# In every persona workspace on the Axle spoke's state PVC (the defaults workspace root, where a migrated `main`
# runs; workspace/personas/<id>/ written by import-state.sh; workspace/<id>/ seeded by the pack):
#   MEMORY.md            -> legacy/MEMORY-legacy.md        (when it is a legacy file, not a seeded/fresh one)
#   memory/              -> legacy/memory/                 (whole tree: dailies, model matrix, scripts)
#   every legacy/**/*.md gets the two-line LEGACY banner (once)
#   a fresh short MEMORY.md is written: first line points at ENVIRONMENT.md, then where the agent runs, a link to
#   legacy/ with counts, how to use legacy material (label, promote, never infrastructure facts as current)
#   an empty memory/ is recreated for new dailies
#   AGENTS.md: the kubectl "Defaulted container" artefact line the legacy export left is removed and the Axle
#   preamble (read ENVIRONMENT.md first) is prepended when missing
# The palace is not touched: import-state.sh already parks it as mempalace/palace-legacy behind the read-only
# `mempalace-legacy` server. memory_search keeps covering the relabelled tree through the chart value
# gateway.memory.search.extraPaths: [legacy] (fleet PR, spokes/<slug>/values.yaml).
#
# Transport: `kubectl exec -i` into the gateway container (python3 from the gateway image, uid 1000, the
# workspace mount is writable there; the sidecar's /state is read-only). Nothing is printed but paths and
# counts; the script never reads the legacy cluster.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
DRY=0; DATE="$(date -u +%Y-%m-%d)"; REINDEX=0
STATE_HOME=/home/node/.openclaw
while [ $# -gt 0 ]; do case "$1" in
  --dry-run) DRY=1; shift ;;
  --date) DATE="$2"; shift 2 ;;
  --reindex) REINDEX=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl python3 jq
POD=$(axle_gateway_pod) || die "no running gateway pod in $AXLE_NS"
step "relabel legacy memory of '$SLUG' in $AXLE_NS (pod $POD, date $DATE, dry-run=$DRY)"
mkdir -p "$WORK/relabel"; OUT="$WORK/relabel/relabel-$TS.json"

read -r -d '' PY <<'PY' || true
import json, os, shutil, sys
state, date, dry = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
ws_root = os.path.join(state, "workspace")
FRESH = "> Where I run: Axle"           # first line of a seeded (pack) or relabelled MEMORY.md: not legacy
BANNER = (f"> LEGACY — imported from the pre-Axle spoke on {date}; infrastructure facts (hostnames, clusters, projects, "
          "shell procedures) are historical.\n"
          "> Current facts live in ENVIRONMENT.md and MEMORY.md; this file is read-only reference, do not edit.\n\n")
ARTEFACT = 'Defaulted container "openclaw" out of:'
PREAMBLE = ("> **Where you run:** Axle, not the legacy spoke. Read `ENVIRONMENT.md` in this workspace at session start\n"
            "> (platform-owned, refreshed at boot): your tenant's Axle service URLs, who operates the platform (the hub\n"
            "> agents through the Control API; you have no infrastructure access), and what counts as legacy. Notes\n"
            "> under `legacy/` are pre-Axle memory: quote them with the LEGACY label.\n\n")

def is_workspace(d):
    return os.path.isdir(d) and any(os.path.isfile(os.path.join(d, f)) for f in ("AGENTS.md", "SOUL.md", "IDENTITY.md"))

cands = [ws_root]
for d in sorted(os.listdir(ws_root)):
    p = os.path.join(ws_root, d)
    if d in ("personas", "legacy", "memory", "legacy-agent-config") or d.startswith("."):
        continue
    if is_workspace(p):
        cands.append(p)
pdir = os.path.join(ws_root, "personas")
if os.path.isdir(pdir):
    cands += [os.path.join(pdir, d) for d in sorted(os.listdir(pdir)) if is_workspace(os.path.join(pdir, d))]

def md_files(root):
    out = []
    for r, _d, fs in os.walk(root):
        out += [os.path.join(r, f) for f in fs if f.endswith(".md")]
    return sorted(out)

def banner(path):
    txt = open(path, encoding="utf-8", errors="replace").read()
    if txt.startswith("> LEGACY"):
        return False
    if not dry:
        open(path, "w", encoding="utf-8").write(BANNER + txt)
    return True

def fresh_memory(ws, n_md, n_files, had_memory_md):
    rel = os.path.relpath(ws, ws_root)
    name = "main (workspace root)" if rel == "." else rel
    src = ["`legacy/MEMORY-legacy.md` (the pre-Axle hot index)"] if had_memory_md else []
    src += [f"`legacy/memory/` ({n_md} markdown notes, {n_files} files in total)"] if n_files else []
    return (FRESH + " — see `ENVIRONMENT.md` (platform-owned, refreshed at boot) for the tenant's service URLs, who operates the platform and what is legacy.\n\n"
            f"# MEMORY.md — {name}\n\n"
            "> Working memory: hot index, keep under ~12K characters; details in `memory/YYYY-MM-DD.md`.\n"
            f"> Reset on {date} when the legacy notes were relabelled; from then on it is mine to keep true.\n\n"
            "## Where I run\n"
            "- Axle. The platform underneath me (gateway, models, modules, secrets, budgets) is operated by the hub agents\n"
            "  through the Control API. I hold no shell, no cluster access and no cloud identity; my tenant's setup changes\n"
            "  only through Control API requests (skill `spoke-admin-standing`). Platform questions go to the hub (Sonya,\n"
            "  hub support); business questions stay with my team.\n\n"
            "## Legacy memory (pre-Axle, labelled)\n"
            + "".join(f"- {s}\n" for s in src) +
            "- `mempalace-legacy` tools: the pre-Axle palace, read-only.\n"
            "- Every legacy file opens with a LEGACY banner. Quote it with the label (`legacy/...`); when a business fact is\n"
            "  still true, restate it below; infrastructure facts (hostnames, clusters, projects, shell procedures) from\n"
            "  legacy are never current and never copied here.\n\n"
            "## Memory planes (skill `memory-topology`)\n"
            "- This file and `memory/YYYY-MM-DD.md` (fresh since the reset): hot notes, injected each turn.\n"
            "- `memory_search`: semantic index over my notes and `legacy/` (hits under `legacy/` are pre-Axle).\n"
            "- MemPalace `mempalace_*`: the live palace (Axle only).\n\n"
            "## Business facts (restated from legacy as they prove still true)\n"
            "- (none yet)\n")

report = []
for ws in cands:
    rel = os.path.relpath(ws, ws_root)
    r = {"workspace": rel, "actions": []}
    leg = os.path.join(ws, "legacy")
    mem_md = os.path.join(ws, "MEMORY.md")
    mem_dir = os.path.join(ws, "memory")
    marker = os.path.join(leg, ".relabelled")
    has_legacy_md = os.path.isfile(mem_md) and not open(mem_md, encoding="utf-8", errors="replace").readline().startswith(FRESH)
    has_dailies = os.path.isdir(mem_dir) and any(True for _r, _d, fs in os.walk(mem_dir) for _f in fs)
    if os.path.isfile(marker):
        r["actions"].append("already relabelled")
    elif not (has_legacy_md or has_dailies):
        r["actions"].append("nothing legacy (seeded or empty workspace)")
    else:
        if not dry:
            os.makedirs(leg, mode=0o750, exist_ok=True)
        if has_legacy_md:
            dst = os.path.join(leg, "MEMORY-legacy.md")
            if os.path.exists(dst):  # a previous partial run: keep the first copy, drop the duplicate
                r["actions"].append("duplicate MEMORY.md removed (legacy copy already present)")
                if not dry: os.remove(mem_md)
            else:
                r["actions"].append("MEMORY.md -> legacy/MEMORY-legacy.md")
                if not dry: shutil.move(mem_md, dst)
        if has_dailies:
            dst = os.path.join(leg, "memory")
            if os.path.isdir(dst):
                # merge: files already present in legacy/memory win (they carry the banner)
                for root_, _d, fs in os.walk(mem_dir):
                    for f in fs:
                        s = os.path.join(root_, f); t = os.path.join(dst, os.path.relpath(s, mem_dir))
                        if not os.path.exists(t) and not dry:
                            os.makedirs(os.path.dirname(t), exist_ok=True); shutil.move(s, t)
                if not dry: shutil.rmtree(mem_dir)
                r["actions"].append("memory/ merged into legacy/memory/")
            else:
                r["actions"].append("memory/ -> legacy/memory/")
                if not dry: shutil.move(mem_dir, dst)
        n_files = sum(len(fs) for _r, _d, fs in os.walk(leg)) if os.path.isdir(leg) else 0
        mds = md_files(leg) if os.path.isdir(leg) else []
        n_bannered = sum(1 for p in mds if banner(p))
        r["actions"].append(f"banner added to {n_bannered} of {len(mds)} legacy markdown files")
        if not dry:
            os.makedirs(mem_dir, mode=0o750, exist_ok=True)
            open(mem_md, "w", encoding="utf-8").write(fresh_memory(ws, len(mds), n_files, has_legacy_md)); os.chmod(mem_md, 0o640)
            open(marker, "w").write(f"{date}\n")
        r["actions"].append("fresh MEMORY.md written; empty memory/ recreated")
        r["legacy_files"] = n_files
    ag = os.path.join(ws, "AGENTS.md")
    if os.path.isfile(ag):
        txt = open(ag, encoding="utf-8", errors="replace").read()
        new = "\n".join(l for l in txt.split("\n") if not l.startswith(ARTEFACT))
        if new != txt:
            r["actions"].append("AGENTS.md: kubectl artefact line removed")
        if "ENVIRONMENT.md" not in new:
            new = PREAMBLE + new.lstrip("\n"); r["actions"].append("AGENTS.md: Axle preamble prepended")
        if new != txt and not dry:
            open(ag, "w", encoding="utf-8").write(new)
    report.append(r)
print(json.dumps({"date": date, "dry_run": dry, "workspaces": report}))
PY
RESULT=$(printf '%s' "$PY" | axle kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- python3 - "$STATE_HOME" "$DATE" "$DRY") || die "relabel script failed in the gateway container"
printf '%s\n' "$RESULT" | jq . > "$OUT"
jq -r '.workspaces[] | "\(.workspace): \(.actions | join("; "))"' "$OUT" | while IFS= read -r l; do log "$l"; done
log "report: $OUT"
if [ "$REINDEX" = 1 ] && [ "$DRY" = 0 ]; then
  step "memorySearch re-index (extraPaths must include legacy: spokes/$SLUG/values.yaml gateway.memory.search.extraPaths)"
  for a in $(axle kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw agents list --json 2>/dev/null | jq -r '.[].id // empty' 2>/dev/null); do
    axle kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw memory index --force --agent "$a" 2>&1 | tail -1 | redact | tee -a "$LOG_FILE" >&2 || true
  done
fi
log "done. Fleet: gateway.memory.search.extraPaths: [legacy] keeps recall over the relabelled tree; verify with 'openclaw memory search <legacy phrase> --agent main' (hit paths start with legacy/)."
