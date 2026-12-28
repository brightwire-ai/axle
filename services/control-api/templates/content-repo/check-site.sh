#!/usr/bin/env bash
# axle-site-check
# Axle site content check (docs/runbooks/site-module.md).
# Source of truth: services/control-api/templates/content-repo/check-site.sh.
# These bytes are embedded in the content repo's publish.yml site step. The
# content structure check refuses .sh outside kiosk/, so this file is not copied
# into the content repo.
#
# Rules match your-org-content. One extra refusal: a top-level
# site/components/<KitName>.astro replaces a platform component and the builder
# fails the build. Tenant components go under site/components/<name>/.
set -euo pipefail

root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "::error::site check must run inside the content repository"; exit 1; }
cd "$root"
[ -d site ] || { echo "no site/"; exit 0; }
test -f site/site.yaml || { echo "::error::site/site.yaml is required when site/ exists"; exit 1; }

bad=0
for f in $(git ls-files 'site/pages/*.md*' 'site/blog/*.md*' 'site/newsletter/*.md*'); do
  head -1 "$f" | grep -q '^---$' || { echo "::error file=$f::missing frontmatter"; bad=1; }
done

if git ls-files site | grep -E '(^|/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$|\.(ts|tsx|js|jsx|mjs|cjs)$'; then
  echo "::error::site/ cannot contain package manifests or .ts/.js/.tsx/.jsx code; the kit is platform-owned"
  bad=1
fi

has_astro=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  has_astro=1
  case "$f" in
    site/pages/*|site/components/*) ;;
    *)
      echo "::error file=$f::.astro files belong under site/pages or site/components"
      bad=1
      continue
      ;;
  esac
  case "$f" in
    site/components/Button.astro|site/components/Section.astro|site/components/PostList.astro|site/components/Prose.astro|site/components/Hero.astro|site/components/FeatureGrid.astro)
      echo "::error file=$f::would replace the platform component src/components/${f#site/components/}; put tenant components under site/components/<name>/"
      bad=1
      ;;
  esac
  if [ "$f" != "site/pages/blog/index.astro" ] && printf '%s\n' "$f" | grep -Eq '^site/pages/((blog|newsletter|email)(/|\.)|rss\.xml)|\['; then
    echo "::error file=$f::reserved route; blog, newsletter, email, rss and [param] stay kit-owned (site/pages/blog/index.astro may be replaced)"
    bad=1
  fi
done < <(git ls-files site | grep -E '\.astro$' || true)

while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    site/components/*|site/media/*) ;;
    *)
      echo "::error file=$f::.css files belong under site/components or site/media"
      bad=1
      ;;
  esac
done < <(git ls-files site | grep -E '\.css$' || true)

if [ "$has_astro" = 1 ]; then
  owners=""
  for f in .github/CODEOWNERS CODEOWNERS; do
    [ -f "$f" ] && owners="$f" && break
  done
  if [ -z "$owners" ] \
    || ! grep -Eq '^/site/pages/[^ ]*astro' "$owners" \
    || ! grep -Eq '^/site/components/' "$owners"; then
    echo "::error::.astro overrides need CODEOWNERS lines ^/site/pages/[^ ]*astro and ^/site/components/"
    bad=1
  fi
fi

while IFS= read -r f; do
  [ -n "$f" ] || continue
  [ -f "$f" ] || continue
  bytes=$(wc -c < "$f" | tr -d '[:space:]')
  if [ "$bytes" -gt 5242880 ]; then
    echo "::error file=$f::media file is over 5 MB"
    bad=1
  fi
done < <(git ls-files site/media || true)

[ "$bad" = 0 ] && echo "site ok"
exit "$bad"
