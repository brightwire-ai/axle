#!/usr/bin/env bash
# Interim PR sweep (docs/plan/merge-classes-plan.md, card MC11): classify every open PR on the hub
# repositories with the fleet's policies/merge-classes.yaml and merge what the rules allow, through the
# strict ~/bin/axle-merge protocol (update-branch when BEHIND, wait for CLEAN, squash, delete branch).
#
#   bash tools/pr-sweep.sh                      # dry run: class, depth hint, state, reviews, action
#   bash tools/pr-sweep.sh --merge              # merge Class A with an axle-reviewer[bot] APPROVED review,
#                                               # Class B with a human APPROVED review; never core, drafts, DIRTY
#   bash tools/pr-sweep.sh --backlog "axle#238 axle-docs#7 ..."  # one-time list whose approval of record is a
#                                               # merged plan PR (section 6.2); merged when green and not draft
#   bash tools/pr-sweep.sh --nudge              # comment on drafts idle > 7 days (once per draft)
#
# Rules (plan section 3): a PR's class is the highest class of any file it touches; the most specific glob
# wins inside a repo (canary beats spokes/**, docs/adr beats docs/**); unlisted paths are `b`. Humans are
# every reviewer whose login does not end in `[bot]`. The sweep never merges its own repository's PR list
# blindly: every merge is printed with its reason, and the caller posts the log to a status note.
# Requires: gh, python3 + PyYAML, ~/bin/axle-merge, ~/bin/gh-app-token; FLEET_DIR (default ../your-org-fleet)
# for the policy file, or MERGE_CLASSES=<path>. Nothing secret is printed.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
FLEET_DIR=${FLEET_DIR:-$here/../your-org-fleet}
POLICY=${MERGE_CLASSES:-$FLEET_DIR/policies/merge-classes.yaml}
REPOS=${SWEEP_REPOS:-"axle your-org-fleet"}
MODE=dry; BACKLOG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --merge) MODE=merge;; --nudge) MODE=nudge;;
    --backlog) MODE=backlog; BACKLOG=$2; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac; shift
done
test -f "$POLICY" || { echo "policy file not found: $POLICY" >&2; exit 2; }
export GH_TOKEN=${GH_TOKEN:-$(~/bin/gh-app-token)}
now=$(date -u +%s)

classify() { # classify <owner/repo> <newline-separated files> -> "class<TAB>reason"
  FILES=$(cat) python3 - "$POLICY" "$1" <<'PY'
import sys, os, yaml, re
policy, repo = sys.argv[1], sys.argv[2]
files = [l.strip() for l in os.environ.get("FILES", "").splitlines() if l.strip()]
d = yaml.safe_load(open(policy))
r = d["repos"].get(repo, {})
unl = d.get("defaults", {}).get("unlisted", "b")
rank = {"core": 3, "b": 2, "a": 1}
def rx(g):
    # gitignore-style: ** crosses directories, * stays inside one segment
    out = ""
    i = 0
    while i < len(g):
        if g.startswith("**/", i): out += "(?:.*/)?"; i += 3
        elif g.startswith("**", i): out += ".*"; i += 2
        elif g[i] == "*": out += "[^/]*"; i += 1
        elif g[i] == "?": out += "[^/]"; i += 1
        else: out += re.escape(g[i]); i += 1
    return re.compile("^" + out + "$")
def spec(g): return len(g.split("*")[0])
def cls(f):
    best = None
    for c in ("core", "b", "a"):
        for g in r.get(c, []) or []:
            if rx(g).match(f):
                k = (spec(g), rank[c])
                if best is None or k > best[0]: best = (k, c, g)
    return (best[1], best[2]) if best else (unl, "unlisted")
if not files: print("b\tno files"); sys.exit()
worst, why = None, ""
for f in files:
    c, g = cls(f)
    if worst is None or rank[c] > rank[worst]: worst, why = c, f"{f} <- {g}"
print(f"{worst}\t{why}")
PY
}

for r in $REPOS; do
  full=brightwire-ai/$r
  gh api "repos/$full/pulls?state=open&per_page=100" \
    --jq '.[] | [.number, .draft, .user.login, .updated_at, .head.ref, .base.ref, (.title|.[0:60])] | @tsv' |
  while IFS=$'\t' read -r n draft _author updated _head base title; do
    files=$(gh api "repos/$full/pulls/$n/files?per_page=100" --jq '.[].filename')
    cls_line=$(printf '%s\n' "$files" | classify "$full"); cls=${cls_line%%$'\t'*}; why=${cls_line#*$'\t'}
    lines=$(gh pr view "$n" --repo "$full" --json additions,deletions --jq '.additions+.deletions')
    st=$(gh pr view "$n" --repo "$full" --json mergeStateStatus --jq .mergeStateStatus)
    # Checks are judged here, not left to branch protection: a PR whose base is a feature branch has no
    # required checks, so GitHub reports CLEAN with a failing gitleaks (2026-09-22).
    failing=$(gh pr view "$n" --repo "$full" --json statusCheckRollup --jq '[.statusCheckRollup[]? | select((.conclusion // .state)=="FAILURE") | (.name // .context) | select(startswith("Analyze (")|not)] | join(",")')
    revs=$(gh api "repos/$full/pulls/$n/reviews" --jq '[.[] | select(.state=="APPROVED") | .user.login] | unique | join(",")')
    bot_ok=false; human_ok=false
    case ",$revs," in *",axle-reviewer[bot],"*) bot_ok=true;; esac
    for u in ${revs//,/ }; do case "$u" in *"[bot]") ;; *) human_ok=true;; esac; done
    depth=2; [ "$cls" = a ] && [ "$lines" -lt 400 ] && depth=1
    action="hold"
    if [ "$draft" = true ]; then action="draft"
    elif [ "$base" != main ]; then action="stacked on $base: human merge"
    elif [ -n "$failing" ]; then action="wait: failing checks ($failing)"
    elif [ "$st" = DIRTY ]; then action="conflicts: rebase"
    elif [ "$cls" = core ]; then action="core: human merge"
    elif [ "$cls" = a ] && $bot_ok; then action="merge (A, reviewer approved)"
    elif [ "$cls" != core ] && $human_ok; then action="merge ($cls, human approved)"
    elif [ "$MODE" = backlog ] && [ "$cls" = a ] && [[ " $BACKLOG " == *" $r#$n "* ]]; then action="merge (A, backlog list)"
    elif [ "$cls" = a ]; then action="wait: reviewer verdict"
    else action="wait: human decision (class $cls)"
    fi
    printf '%-18s #%-4s %-4s d%s %-9s %5s lines  %s | %s | %s\n' "$r" "$n" "$cls" "$depth" "$st" "$lines" "$action" "$title" "$why"
    case "$MODE:$action" in
      merge:merge*|backlog:merge*)
        ~/bin/axle-merge "$r" "$n" 20 || echo "  merge did not complete for $r#$n (see above)";;
      nudge:draft)
        idle=$(( (now - $(date -u -d "$updated" +%s)) / 86400 ))
        if [ "$idle" -gt 7 ] && ! gh api "repos/$full/issues/$n/comments" --jq '.[].body' | grep -q '^## SWEEP draft-idle'; then
          gh pr comment "$n" --repo "$full" --body "## SWEEP draft-idle
This draft has been idle for $idle days (merge-classes plan, section 6.2). Mark it ready or close it; the next sweep after 48 hours closes it unless it carries the \`hold\` label."
          echo "  nudged draft #$n ($idle days idle)"
        fi;;
    esac
  done
done
