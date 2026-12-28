#!/usr/bin/env bash
# Lint one skill directory (SKILL.md frontmatter + content rules) or every skill in a pack.
#
#   tools/lint-skill.sh <skill-dir>            one skill (a directory holding SKILL.md)
#   tools/lint-skill.sh --pack <pack-dir>      every skills/*/ and groups/*/skills/*/ in the pack
#
# Frontmatter contract (format v1): `name` and `description` at the top level (what
# OpenClaw reads), and `owner`, `version`, `verification` either at the top level or
# under `metadata:` (the agentskills convention for extra keys, which OpenClaw
# ignores). Content rules: no tenant slugs, tenant hostnames, legacy project ids,
# internal IPs, secret-mount paths, or infrastructure CLIs (`kubectl`, `gcloud`,
# `argocd`, `helm`, `terraform`, `mmctl`, `systemctl`) in prose or scripts (a line
# may carry `lint-skill: allow` when the word is a prohibition, e.g. "never run
# kubectl"); no reference to the retired loop doctrine (`loop-boards.json`,
# `register-loop-board`, `[[loop:` markers, `planka-pm-protocol.md`; the successor is the
# board-conventions skill, plan C04); a markdown size cap so a skill does not eat the context
# window and a total cap against vendored code; no node_modules or bytecode.
# TENANT_RE holds placeholders only; real customer names are never checked in. When the
# SCRUB_DENYLIST environment variable (the CI secret of that name; newline-separated extended
# regular expressions, blank lines and # comments ignored, as tools/oss/scan.sh reads it) is set,
# every file name and line is also checked against it, and a hit is reported by path and line
# number only, never the matched text. Unset or empty (pull request CI never gets the secret),
# a note says the real-name check did not run. A set value with no expression or an invalid one
# exits 2.
# Exit 1 on any finding; findings are printed as <path>: <rule>: <detail>.
set -euo pipefail

SIZE_CAP_BYTES=${SIZE_CAP_BYTES:-524288}
MD_CAP_BYTES=${MD_CAP_BYTES:-65536}
# Identifiers that must never ship (same family as .github/workflows/ci.yml layering job).
TENANT_RE='client-(tenant-a-energy|brightwire|tenant-b|tenant-c|tenant-d|fleet-canary|tenant-e|tenant-f)|[a-z0-9-]+\.brightwire\.ai|gcp-admin[a-z0-9.-]*|/var/secrets/|/var/run/secrets/|(tenant-c|tenant-a-energy|tenant-f|tenant-d|tenant-e)\.(com|net|org|sharepoint\.com)|\b10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\b|\b172\.(1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}\b|\b192\.168\.[0-9]{1,3}\.[0-9]{1,3}\b'
INFRA_RE='\b(kubectl|gcloud|argocd|helm|terraform|mmctl|systemctl)\b'
# Legacy loop doctrine that the spoke project workflow replaced (PRD v0.2 9.1, plan C04): the watchdog registry,
# its marker grammar and the seed protocol document. board-conventions is the successor; nothing may point back.
LEGACY_RE='loop-boards\.json|register-loop-board|\[\[loop:|planka-pm-protocol\.md'
# Credential-shaped strings (gitleaks covers the well-known providers; this is the cheap in-tree check).
CRED_RE='(sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|ghp_[A-Za-z0-9]{30,}|ghs_[A-Za-z0-9]{30,}|xoxb-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)'

finding() { echo "$1: $2: $3" >&2; }

PRIVATE_RE_FILE=""
if [ -n "${SCRUB_DENYLIST:-}" ]; then
  PRIVATE_RE_FILE=$(mktemp)
  trap 'rm -f "$PRIVATE_RE_FILE"' EXIT
  printf '%s\n' "$SCRUB_DENYLIST" | tr -d '\r' | awk '/^[[:space:]]*#/ { next } /^[[:space:]]*$/ { next } { print }' >"$PRIVATE_RE_FILE"
  if [ ! -s "$PRIVATE_RE_FILE" ]; then
    echo "lint-skill: SCRUB_DENYLIST has no expression" >&2
    exit 2
  fi
  rc=0
  grep -qE -f "$PRIVATE_RE_FILE" /dev/null 2>/dev/null || rc=$?
  if [ "$rc" -eq 2 ]; then
    echo "lint-skill: SCRUB_DENYLIST has an expression grep rejected" >&2
    exit 2
  fi
else
  echo "lint-skill: note: SCRUB_DENYLIST is not set; the real-name check did not run (placeholder TENANT_RE only)"
fi

private_check() { # file -> findings by path and line number only
  [ -n "$PRIVATE_RE_FILE" ] || return 0
  if printf '%s\n' "$1" | grep -qE -f "$PRIVATE_RE_FILE"; then
    finding "$1" private-identifier "file path matches SCRUB_DENYLIST"
  fi
  { grep -nE -f "$PRIVATE_RE_FILE" "$1" || true; } | cut -d: -f1 | head -5 | while IFS= read -r n; do
    finding "$1" private-identifier "line $n matches SCRUB_DENYLIST"
  done
}

fm_get() { # file key -> value (top-level or metadata.<key>), stripped of quotes
  awk -v key="$2" '
    NR==1 && $0!="---" {exit}
    NR>1 && $0=="---" {exit}
    NR>1 {
      if ($0 ~ "^" key ":") { v=$0; sub("^" key ":[ ]*", "", v); print v; exit }
      if ($0 ~ "^metadata:") { inmeta=1; next }
      if (inmeta && $0 ~ "^  " key ":") { v=$0; sub("^  " key ":[ ]*", "", v); print v; exit }
      if (inmeta && $0 !~ "^  ") inmeta=0
    }' "$1" | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

lint_files() {
  local dir="$1" f
  while IFS= read -r -d '' f; do
    private_check "$f"
    { grep -nE "$TENANT_RE" "$f" || true; } | head -5 | while IFS= read -r line; do finding "$f" tenant-or-infra-identifier "$line"; done
    { grep -nE "$INFRA_RE" "$f" | grep -vE 'lint-skill: *allow' || true; } | head -5 | while IFS= read -r line; do finding "$f" infra-cli "$line"; done
    { grep -nE "$LEGACY_RE" "$f" || true; } | head -5 | while IFS= read -r line; do finding "$f" legacy-loop-reference "$line"; done
    { grep -nE "$CRED_RE" "$f" | grep -vE 'EXAMPLE|REDACTED|\.\.\.' || true; } | head -3 | while IFS= read -r line; do finding "$f" credential-shaped "$(echo "$line" | cut -c1-60)..."; done
  done < <(find "$dir" -type f \( -name '*.md' -o -name '*.sh' -o -name '*.py' -o -name '*.js' -o -name '*.mjs' -o -name '*.ts' -o -name '*.json' -o -name '*.yaml' -o -name '*.yml' -o -name '*.txt' \) -print0)
}

lint_skill() {
  local dir="$1" md="$1/SKILL.md" name
  # A directory with no SKILL.md is a fragment overlaid onto an inherited skill
  # (validate-pack allows it only when the parent skill is inherited). Scan the
  # files; do not require frontmatter.
  if [ ! -f "$md" ]; then
    lint_files "$dir"
    return
  fi
  head -1 "$md" | grep -qx -- '---' || finding "$md" frontmatter "does not start with ---"
  name=$(fm_get "$md" name)
  [ -n "$name" ] || finding "$md" frontmatter "name missing"
  [ "$name" = "$(basename "$dir")" ] || finding "$md" frontmatter "name '$name' differs from directory $(basename "$dir")"
  desc=$(fm_get "$md" description)
  # shellcheck disable=SC2015  # finding only writes a message
  # Block scalars (>-) show up as ">-"; accept them by checking the next indented line exists.
  if [ -z "$desc" ] || [ "$desc" = ">-" ] || [ "$desc" = ">" ] || [ "$desc" = "|" ]; then
    grep -qE '^description:' "$md" && awk '/^description:/{f=1;next} f&&/^  /{ok=1;exit} f{exit} END{exit !ok}' "$md" || finding "$md" frontmatter "description missing or empty"
  fi
  for k in owner version verification; do
    v=$(fm_get "$md" "$k"); [ -n "$v" ] || finding "$md" frontmatter "$k missing (top level or metadata.$k)"
  done
  v=$(fm_get "$md" owner); [ -z "$v" ] || [[ "$v" =~ ^[a-z][a-z0-9-]*$ ]] || finding "$md" frontmatter "owner '$v' must be an id (a-z0-9-)"
  v=$(fm_get "$md" version); [ -z "$v" ] || [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || finding "$md" frontmatter "version '$v' is not semver"

  local total mdtotal
  total=$(find "$dir" -type f -exec cat {} + | wc -c)
  [ "$total" -le "$SIZE_CAP_BYTES" ] || finding "$dir" size-cap "$total bytes > $SIZE_CAP_BYTES (vendored code does not belong in a skill)"
  mdtotal=$(find "$dir" -type f -name '*.md' -exec cat {} + | wc -c)
  [ "$mdtotal" -le "$MD_CAP_BYTES" ] || finding "$dir" size-cap "$mdtotal bytes of markdown > $MD_CAP_BYTES (what the model may load; split references/ or trim)"
  if junk=$(find "$dir" -type f \( -name '*.pyc' -o -path '*/__pycache__/*' -o -path '*/node_modules/*' -o -name '.DS_Store' \) | head -3) && [ -n "$junk" ]; then
    finding "$dir" artefacts "$(echo "$junk" | tr '\n' ' ')"
  fi
  lint_files "$dir"
}

# The while loops above run in subshells; collect findings through a temp file instead.
tmp=$(mktemp); trap 'rm -f "$tmp" ${PRIVATE_RE_FILE:+"$PRIVATE_RE_FILE"}' EXIT
exec 3>&2 2>"$tmp"
if [ "${1:-}" = "--pack" ]; then
  pack="${2:?usage: lint-skill.sh --pack <pack-dir>}"
  n=0
  for d in "$pack"/skills/*/ "$pack"/groups/*/skills/*/; do
    [ -d "$d" ] || continue
    lint_skill "${d%/}"; n=$((n+1))
  done
  exec 2>&3
  if [ -s "$tmp" ]; then cat "$tmp" >&2; echo "lint-skill: $(wc -l <"$tmp") finding(s) across $n skill(s) in $pack" >&2; exit 1; fi
  echo "lint-skill: $n skill(s) in $pack ok"
else
  dir="${1:?usage: lint-skill.sh <skill-dir> | --pack <pack-dir>}"
  lint_skill "${dir%/}"
  exec 2>&3
  if [ -s "$tmp" ]; then cat "$tmp" >&2; exit 1; fi
  echo "lint-skill: $dir ok"
fi
