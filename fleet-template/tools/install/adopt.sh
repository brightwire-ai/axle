#!/usr/bin/env bash
# adopt.sh <version>  The adopt-release workflow: import <version> into the ACR (shared packs and this fleet's own
# tenant packs only), rewrite every generated pin with the imported pins (tools/fleet/apply-pins.py), compare
# generated blocks with the adopted release's generator (tools/fleet/block-drift.py), check the pins
# (ci/pins_consistent.py --strict --pins), commit on release/<version> and open (or update) the pins PR.
# The PR lists drifted blocks and a diff. A block is rewritten only when the secrets and inputs it assumes
# exist; a missing one is named and that block is left unchanged. Secret-like values in the diff are redacted.
# Nothing to adopt (the fleet already runs <version> and no block drifts) is a no-op. When AXLE_TESTBED=true,
# wait for CI checks on the PR head and merge the PR once they pass (leaving it open and failing on any failed check).
# Needs az (logged in, AcrPush), oras, cosign, jq, git and gh with GH_TOKEN.
# ADOPT_GENERATOR, when set, is an unpacked axle checkout of <version> (fleet-template/ and tools/fleet/),
# supplied by the operator. A registry pull is used only when release.manifest.json (written by
# import-release.sh after cosign verify) names fleetTemplate.digest and the pulled bytes match it, or
# when the artifact's own cosign signature verifies with keys/brightwire-release.pub. Otherwise the
# generator is not available and no generated block is rewritten.
# FLEET_INPUTS and FLEET_ANSWERS override .axle-replay/inputs.json and .axle-replay/answers.yaml.
. "$(dirname "$0")/lib.sh"
IMPORT_RELEASE="${IMPORT_RELEASE:-$AXLE/tools/release/import-release.sh}"
version="${1:?usage: adopt.sh <version>}"
expected_digest="${ADOPT_EXPECTED_DIGEST:-}"
if [ -n "$expected_digest" ]; then
  [[ "$expected_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "ADOPT_EXPECTED_DIGEST must be sha256:<64-hex>"
  case "$version" in
    main|latest|edge|HEAD) die "mutable release alias '$version' is refused when ADOPT_EXPECTED_DIGEST is set" ;;
  esac
fi
cloud="${AXLE_CLOUD:-$(meta cloud 2> /dev/null || true)}"
cloud="${cloud:-azure}"
case "$cloud" in
  azure|gcp) ;;
  *) die "AXLE_CLOUD / generated.cloud must be azure or gcp (got $cloud)" ;;
esac
previous_release=$(value versions.yaml release 2> /dev/null || meta release 2> /dev/null || echo unknown)
mkdir -p "$RUN"
# Only this fleet's tenants: another customer's tenant pack in the release is skipped, never copied here.
tenants=$(meta tenants 2> /dev/null || true)
customer=""
if customer=$(meta customer 2> /dev/null); then
  :
else
  customer=""
fi
images_registry=""
charts_registry=""
if [ "$cloud" = azure ]; then
  acr=$(meta acrLoginServer)
  target_label="$acr"
  acr_docker_login "${acr%%.*}" "release-importer"
  args=("$version" "$acr" --pins "$RUN/release.pins.yaml" --tenants "$tenants")
else
  images_registry="${AXLE_IMAGES_REGISTRY:-$(meta imagesRegistry 2> /dev/null || true)}"
  charts_registry="${AXLE_CHARTS_REGISTRY:-$(meta chartsRegistry 2> /dev/null || true)}"
  [ -n "$images_registry" ] || die "GCP adopt requires generated.install.imagesRegistry or AXLE_IMAGES_REGISTRY"
  [ -n "$charts_registry" ] || die "GCP adopt requires generated.install.chartsRegistry or AXLE_CHARTS_REGISTRY"
  target_label="$images_registry"
  args=("$version" "$images_registry" --pins "$RUN/release.pins.yaml" --tenants "$tenants" --no-axle-suffix --charts-registry "$charts_registry")
fi
[ -z "$customer" ] || args+=(--customer "$customer")
legacy_packs=""
if legacy_packs=$(meta legacyTenantPacks 2> /dev/null); then
  :
else
  legacy_packs=""
fi
[ -z "$legacy_packs" ] || args+=(--legacy-packs "$legacy_packs")
[ "${ADOPT_PINS_ONLY:-}" = 1 ] && args+=(--pins-only)
[ -z "${AXLE_DIST_REGISTRY:-}" ] || args+=(--from "$AXLE_DIST_REGISTRY")
bash "$IMPORT_RELEASE" "${args[@]}" >&2 || die "import-release.sh $version $target_label failed"
observed_digest=""
if [ -f "$RUN/release.manifest.digest" ]; then
  observed_digest=$(tr -d '[:space:]' < "$RUN/release.manifest.digest")
else
  observed_digest=$(sed -nE 's/^# Manifest [^ ]+@(sha256:[0-9a-f]{64}) .*$/\1/p' "$RUN/release.pins.yaml" | head -n1 || true)
fi
if [ -n "$expected_digest" ]; then
  [ -n "$observed_digest" ] || die "cannot verify imported manifest digest against ADOPT_EXPECTED_DIGEST"
  [ "${observed_digest,,}" = "${expected_digest,,}" ] ||
    die "imported manifest digest '$observed_digest' does not match expected digest '$expected_digest'"
fi
resolved_version="$version"
if [ "$version" = main ]; then
  manifest_ver=$(sed -nE 's/^# Manifest [^ ]+ \(([^,]+), commit [0-9a-f]+\)\.?$/\1/p' "$RUN/release.pins.yaml" | head -n1 || true)
  [ -n "$manifest_ver" ] && resolved_version="$manifest_ver"
fi
pins_args=("$FLEET" --pins "$RUN/release.pins.yaml" --release "$resolved_version" --notes-file "$RUN/apply-pins-notes.json")
if [ "$cloud" = gcp ]; then
  pins_args+=(--images-registry "$images_registry" --charts-registry "$charts_registry")
fi
consistent_args=(--root "$FLEET" --strict --pins "$RUN/release.pins.yaml")
# ADOPT_ALLOW_DOWNGRADE=1 is an explicit pack rollback; scheduled runs never pass --allow-downgrade.
# ADOPT_KEEP_NEWER_PACKS=1 keeps higher fleet pack pins on non-scheduled runs (e.g. testbed workflow_dispatch) unless ADOPT_ALLOW_DOWNGRADE=1.
# ADOPT_CHARTS_ONLY=1 moves chart revisions and leaves pack and image pins, so a chart hotfix cannot claim a full adoption (#1256).
if [ "${GITHUB_EVENT_NAME:-}" = schedule ] || { [ "${ADOPT_KEEP_NEWER_PACKS:-}" = 1 ] && [ "${ADOPT_ALLOW_DOWNGRADE:-}" != 1 ]; }; then
  pins_args+=(--keep-newer-packs)
  consistent_args+=(--allow-newer-packs)
elif [ "${ADOPT_ALLOW_DOWNGRADE:-}" = 1 ]; then
  pins_args+=(--allow-downgrade)
fi
[ "${ADOPT_CHARTS_ONLY:-}" = 1 ] && pins_args+=(--charts-only)
python3 "$AXLE/tools/fleet/apply-pins.py" "${pins_args[@]}" >&2 ||
  die "apply-pins.py failed"
# Generator of <version>. Never run a registry copy of the fleet template unless the cosign-verified
# release manifest names its digest and the pulled bytes match, or the blob's own signature verifies
# with the release public key. A missing manifest entry or a digest mismatch leaves the generator unset.
if [ -z "${ADOPT_GENERATOR:-}" ]; then
  manifest="$RUN/release.manifest.json"
  key="$AXLE/keys/brightwire-release.pub"
  expected=""
  repository=""
  signature_ok=0
  observed=""
  if [ -f "$manifest" ]; then
    read -r repository expected <<EOF
$(python3 - "$manifest" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
ft = doc.get("fleetTemplate") if isinstance(doc, dict) else None
if isinstance(ft, dict) and ft.get("repository") and ft.get("digest"):
    print(ft["repository"], ft["digest"])
else:
    print("", "")
PY
)
EOF
  fi
  if [ -n "$expected" ] && [ -n "$repository" ] && command -v oras >/dev/null; then
    ft_dir="$RUN/fleet-template-src"
    rm -rf "$ft_dir"
    mkdir -p "$ft_dir"
    oras_pull=(oras pull "${repository}@${expected}" -o "$ft_dir")
    command -v timeout >/dev/null && oras_pull=(timeout 120 "${oras_pull[@]}")
    if "${oras_pull[@]}" >/dev/null 2>&1; then
      observed=$(oras manifest fetch --descriptor "${repository}@${expected}" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("digest",""))')
    else
      log "axle-fleet-template digest $expected was not pulled; generator not available"
    fi
  elif [ -n "${AXLE_DIST_REGISTRY:-}" ] && command -v cosign >/dev/null && [ -f "$key" ]; then
    ref="${AXLE_DIST_REGISTRY%/}/charts/axle-fleet-template:${resolved_version}"
    # shellcheck disable=SC2086 # COSIGN_VERIFY_FLAGS is split on purpose, same as import-release.sh
    if cosign verify ${COSIGN_VERIFY_FLAGS:-} --key "$key" "$ref" >/dev/null 2>&1 \
      && command -v oras >/dev/null; then
      signature_ok=1
      observed=$(oras manifest fetch --descriptor "$ref" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("digest",""))')
      repository="${AXLE_DIST_REGISTRY%/}/charts/axle-fleet-template"
      expected="$observed"
      ft_dir="$RUN/fleet-template-src"
      rm -rf "$ft_dir"
      mkdir -p "$ft_dir"
      oras pull "${repository}@${observed}" -o "$ft_dir" >/dev/null 2>&1 || observed=""
    else
      log "axle-fleet-template:$resolved_version is not in the verified release manifest and its signature does not verify; generator not available"
    fi
  else
    log "axle-fleet-template:$resolved_version is not in the verified release manifest; generator not available"
  fi
  gate=$(python3 - "$AXLE/tools/fleet" "$manifest" "$observed" "$signature_ok" <<'PY'
import json, sys
sys.path.insert(0, sys.argv[1])
from fleetlib.drift import template_gate
path, observed, signature_ok = sys.argv[2], sys.argv[3], sys.argv[4] == "1"
manifest = None
if path and __import__("os").path.isfile(path):
    manifest = json.load(open(path))
print(template_gate(manifest, observed or None, signature_ok))
PY
)
  if [ "$gate" = "use" ] && [ -n "${ft_dir:-}" ]; then
    tgz=$(find "$ft_dir" -name 'axle-fleet-template-*.tgz' -print -quit)
    unpacked="$RUN/fleet-template-unpacked"
    if [ -n "${tgz:-}" ] && python3 - "$tgz" "$unpacked" <<'PY'
import os, shutil, sys, tarfile
src, dest = sys.argv[1], sys.argv[2]
shutil.rmtree(dest, ignore_errors=True)
os.makedirs(dest)
with tarfile.open(src, "r:gz") as tar:
    tar.extractall(dest, filter="data")
ok = os.path.isfile(os.path.join(dest, "fleet-template", ".axle-fleet.yaml")) and os.path.isfile(
    os.path.join(dest, "tools", "fleet", "new-fleet.py")
)
raise SystemExit(0 if ok else 1)
PY
    then
      ADOPT_GENERATOR="$unpacked"
      log "using axle-fleet-template@$expected"
    else
      log "verified fleet template could not be unpacked; generator not available"
    fi
  elif [ -n "$expected" ] && [ "$gate" != "use" ]; then
    log "fleet template digest mismatch; generator not available"
  fi
fi
drift_report="$RUN/block-drift.md"
drift_args=(
  python3 "$AXLE/tools/fleet/block-drift.py" "$FLEET"
  --pins "$RUN/release.pins.yaml" --release "$resolved_version"
  --report "$drift_report" --apply
)
[ -n "${ADOPT_GENERATOR:-}" ] && drift_args+=(--generator "$ADOPT_GENERATOR")
[ -n "${FLEET_INPUTS:-}" ] && drift_args+=(--inputs "$FLEET_INPUTS")
[ -n "${FLEET_ANSWERS:-}" ] && drift_args+=(--answers "$FLEET_ANSWERS")
"${drift_args[@]}" || die "block-drift.py failed"
python3 "$FLEET/ci/pins_consistent.py" "${consistent_args[@]}" >&2 ||
  die "the pins PR would not pass ci/pins_consistent.py"
cd "$FLEET"
if [ -d .axle-replay ]; then
  git add -A -- .axle-replay
fi
if git diff --quiet && git diff --cached --quiet; then
  log "the fleet already runs release $resolved_version; nothing to adopt"
  {
    echo "### Adopt release $resolved_version"
    echo
    echo "- Previous release: \`$previous_release\`"
    echo "- New release: \`$resolved_version\`"
    echo "- Pull request: none (fleet already runs \`$resolved_version\`)"
  } | summary
  exit 0
fi
branch="release/$resolved_version"
supersede_open_pr=0
if [ "${ADOPT_SUPERSEDE_OPEN_RELEASE_PR:-0}" = 1 ] && [ -z "${ADOPT_ENVELOPE_ID:-}" ]; then
  supersede_open_pr=1
fi
open_prs_json=$(gh pr list --state open --json number,url,headRefName,title,isDraft --limit 50 2> /dev/null || echo '[]')
competing_prs=$(python3 - "$open_prs_json" "$branch" <<'PY'
import json, sys
raw, target_branch = sys.argv[1], sys.argv[2]
try:
    prs = json.loads(raw or "[]")
except Exception:
    prs = []
if not isinstance(prs, list):
    prs = []
for p in prs:
    if not isinstance(p, dict):
        continue
    head = str(p.get("headRefName") or "")
    num = p.get("number")
    url = str(p.get("url") or "")
    if head.startswith("release/") and head != target_branch and num:
        print(f"{num}\t{head}\t{url}")
PY
)
if [ -n "$competing_prs" ] && [ "$supersede_open_pr" != 1 ]; then
  first_line=$(printf '%s\n' "$competing_prs" | head -n1)
  c_num=$(printf '%s' "$first_line" | cut -f1)
  c_branch=$(printf '%s' "$first_line" | cut -f2)
  c_url=$(printf '%s' "$first_line" | cut -f3)
  die "competing open release PR #$c_num ($c_branch) already exists ($c_url); resolve it or set supersede_open_pr=true"
fi
committer_name="${GIT_COMMITTER_NAME:-axle adopt-release}"
git config user.name "$committer_name"
git config user.email "${GIT_COMMITTER_EMAIL:-axle-adopt-release@users.noreply.github.com}"
if [ "${ADOPT_NO_FORCE_EDITED_BRANCH:-}" = 1 ]; then
  if git fetch -q origin "refs/heads/$branch:refs/remotes/origin/$branch" 2>/dev/null; then
    edited_by=$(git log --format='%an' "main..refs/remotes/origin/$branch" | grep -Fxv "$committer_name" | head -n1 || true)
    if [ -n "$edited_by" ]; then
      die "refusing to force-update operator-edited branch $branch (edited by $edited_by)"
    fi
  fi
fi
git checkout -q -B "$branch"
git commit -qam "chore(release): adopt Axle release $resolved_version (pins)"
git push -q --force-with-lease origin "HEAD:refs/heads/$branch" || die "pushing $branch failed"
head_sha=$(git rev-parse HEAD)
body=$(python3 - "$resolved_version" "$target_label" "$RUN/apply-pins-notes.json" "$drift_report" <<'PY'
import json, os, sys
ver, acr, notes_path, drift_path = sys.argv[1:5]
lines = [
    f"Pins of Axle release `{ver}` as imported into `{acr}` by tools/release/import-release.sh (signatures verified",
    "there), applied by tools/fleet/apply-pins.py; ci/pins_consistent.py --strict passes against the imported pins.",
    "Merging rolls the release out in roster order through Argo CD; reverting rolls it back.",
]
if os.path.isfile(drift_path):
    drift_text = open(drift_path, encoding="utf-8").read().rstrip("\n")
    if drift_text:
        lines += ["", drift_text]
if os.environ.get("ADOPT_CHARTS_ONLY") == "1":
    lines += ["", "Charts only: pack pins and image digests are unchanged. This is not a full release adoption."]
if os.environ.get("ADOPT_ALLOW_DOWNGRADE") == "1" and os.environ.get("GITHUB_EVENT_NAME") != "schedule":
    lines += ["", "Pack downgrades were explicitly allowed (--allow-downgrade)."]
if os.path.isfile(notes_path):
    notes = json.load(open(notes_path, encoding="utf-8"))
    kept = notes.get("kept_packs") or []
    swaps = notes.get("adopted_swaps") or []
    if kept:
        lines += ["", "Kept pack pin(s) (release pin is lower):"]
        for k in kept:
            lines.append(f"- `{k['name']}`: kept `{k['kept']}` (release has `{k['release']}`)")
    if swaps:
        lines += ["", "Digest swap(s) in adopted block(s):"]
        for s in swaps:
            lines.append(f"- `{s['file']}`: `{s['repo']}` `{s['old']}` -> `{s['new']}`")
print("\n".join(lines))
PY
)
pr_url=""
pr_number=""
if gh pr view "$branch" --json number > /dev/null 2>&1; then
  gh pr edit "$branch" --body "$body" > /dev/null 2>&1 || true
  pr_url=$(gh pr view "$branch" --json url --jq .url 2> /dev/null || true)
  pr_number=$(gh pr view "$branch" --json number --jq .number 2> /dev/null || true)
  log "pins PR for $resolved_version updated"
else
  pr_create_args=(gh pr create)
  [ "${ADOPT_DRAFT_PR:-}" = 1 ] && pr_create_args+=(--draft)
  pr_create_args+=(--base main --head "$branch" --title "Adopt Axle release $resolved_version" --body "$body")
  pr_out=$("${pr_create_args[@]}") || die "opening the pins PR failed"
  pr_url=$(printf '%s\n' "$pr_out" | grep -E '^https?://' | tail -n1 || true)
  [ -n "$pr_url" ] || pr_url=$(gh pr view "$branch" --json url --jq .url 2> /dev/null || true)
  pr_number=$(gh pr view "$branch" --json number --jq .number 2> /dev/null || true)
  log "pins PR for $resolved_version opened"
fi
if [ -n "$competing_prs" ] && [ "$supersede_open_pr" = 1 ]; then
  superseded_ref="${pr_url:-$branch}"
  [ -n "$pr_number" ] && superseded_ref="#$pr_number (${pr_url:-$branch})"
  while IFS=$'\t' read -r old_num old_branch _old_url; do
    [ -n "$old_num" ] || continue
    if gh pr close "$old_num" --comment "Superseded by newer cumulative release PR $superseded_ref ($resolved_version)." > /dev/null 2>&1; then
      log "closed superseded open release PR #$old_num ($old_branch)"
    else
      log "warning: could not close superseded release PR #$old_num ($old_branch)"
    fi
  done <<< "$competing_prs"
fi
python3 - "$RUN/adopt-result.json" "$resolved_version" "${observed_digest:-$expected_digest}" "$branch" "$pr_url" "$pr_number" "${ADOPT_DRAFT_PR:-0}" <<'PY'
import json, sys
out_path, ver, digest, branch, pr_url, pr_num, draft = sys.argv[1:8]
num = int(pr_num) if pr_num.isdigit() else None
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(
        {
            "version": ver,
            "digest": digest,
            "branch": branch,
            "prUrl": pr_url or None,
            "prNumber": num,
            "draft": draft == "1",
        },
        fh,
        indent=2,
    )
PY
# GitHub starts no workflow for a PR opened with GITHUB_TOKEN, so the PR would wait for its checks forever (U17); workflow_dispatch is the exception. Not fatal unless testbed auto-merge needs the checks.
ci_dispatched=0
if gh workflow run ci.yml --ref "$branch" > /dev/null 2>&1; then
  ci_dispatched=1
  log "CI dispatched on $branch"
else
  log "could not dispatch ci.yml on $branch: close and reopen the pins PR to start its checks"
fi
pr_status="open"
[ "${ADOPT_DRAFT_PR:-}" = 1 ] && pr_status="draft"
if [ "${AXLE_TESTBED:-}" = true ] && [ "${ADOPT_DRAFT_PR:-}" != 1 ]; then
  repo="${GITHUB_REPOSITORY:-}"
  [ -n "$repo" ] || repo=$(gh repo view --json nameWithOwner --jq .nameWithOwner 2> /dev/null || true)
  [ -n "$repo" ] || die "cannot determine repository name for testbed check wait"
  if ! python3 - "$repo" "$head_sha" "$ci_dispatched" <<'PY'
import json, os, subprocess, sys, time

repo, sha, dispatched = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
timeout = int(os.environ.get("ADOPT_CHECKS_TIMEOUT", "1800"))
poll = int(os.environ.get("ADOPT_CHECKS_POLL", "15"))
start = time.monotonic()
appear_deadline = start + min(120, timeout)
deadline = start + timeout
ok_conclusions = {"success", "neutral", "skipped"}

def gh_json(path):
    r = subprocess.run(["gh", "api", path], capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"gh api {path} failed: {r.stderr.strip()}")
    return json.loads(r.stdout or "{}")

while True:
    runs = (gh_json(f"repos/{repo}/actions/workflows/ci.yml/runs?head_sha={sha}").get("workflow_runs") or [])
    checks = (gh_json(f"repos/{repo}/commits/{sha}/check-runs").get("check_runs") or [])
    now = time.monotonic()
    if not runs and not checks:
        if not dispatched or now >= appear_deadline or now >= deadline:
            print("adopt: no CI check runs appeared for the pins PR", file=sys.stderr)
            sys.exit(1)
        time.sleep(poll)
        continue
    latest_run = max(runs, key=lambda x: x.get("id", 0)) if runs else None
    runs_done = latest_run is None or latest_run.get("status") == "completed"
    checks_done = all(c.get("status") == "completed" for c in checks)
    if runs_done and checks_done:
        bad = [
            f"{c.get('name')}={c.get('conclusion')}"
            for c in checks
            if c.get("conclusion") not in ok_conclusions
        ]
        if latest_run is not None and latest_run.get("conclusion") != "success":
            bad.append(f"ci.yml={latest_run.get('conclusion')}")
        if not checks and (latest_run is None or latest_run.get("conclusion") != "success"):
            bad.append("no check runs reported")
        if bad:
            print(f"adopt: checks failed ({', '.join(bad)}); leaving PR open", file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    if now >= deadline:
        print("adopt: timed out waiting for CI checks; leaving PR open", file=sys.stderr)
        sys.exit(1)
    time.sleep(poll)
PY
  then
    {
      echo "### Adopt release $resolved_version"
      echo
      echo "- Previous release: \`$previous_release\`"
      echo "- New release: \`$resolved_version\`"
      echo "- Pull request: ${pr_url:-$branch} (checks failed; left open)"
    } | summary
    die "checks failed for ${pr_url:-$branch}; pull request left open"
  fi
  gh pr merge "${pr_url:-$branch}" --squash --delete-branch > /dev/null || die "merging ${pr_url:-$branch} failed"
  pr_status="merged"
  log "pins PR ${pr_url:-$branch} merged"
fi
{
  echo "### Adopt release $resolved_version"
  echo
  echo "- Previous release: \`$previous_release\`"
  echo "- New release: \`$resolved_version\`"
  echo "- Pull request: ${pr_url:-$branch} ($pr_status)"
  echo
  git show --stat --format='%h %s' HEAD
} | summary
