#!/usr/bin/env bash
# Profiles change sizing, isolation, and session limits; exec stays off unless sandboxed.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render --set profile=lite > "$out"
assert_grep 'storage: 5Gi' "$out" "lite storage"
assert_not_grep 'runtimeClassName' "$out" "lite has no runtime class"
extract_base_config "$out" "$cfg"; assert_grep '"maxConcurrent": 2' "$cfg" "lite concurrency"

# Standard runs the gateway Guaranteed (request = limit, eviction findings 2026-09-21) and every
# profile pins the pod hostname so a replacement pod can reclaim the owner lease at once.
render --set profile=standard > "$out"
assert_eq "$(grep -c 'memory: 6Gi' "$out")" 2 "standard gateway memory request = limit"
assert_grep 'hostname: gateway' "$out" "stable gateway pod hostname"

render --set profile=regulated > "$out"
assert_grep 'storage: 20Gi' "$out" "regulated storage"
assert_grep 'runtimeClassName: gvisor' "$out" "regulated gVisor"
assert_grep 'axle.dev/pool: regulated' "$out" "regulated node pool"
assert_grep 'axle.dev/profile: "regulated"' "$out" "profile label"

# tenant.profile (ApplicationSet parameter) wins over the top-level profile.
render --set profile=lite --set tenant.profile=regulated > "$out"
assert_grep 'runtimeClassName: gvisor' "$out" "tenant.profile precedence"

# Unknown profile and unsandboxed exec fail the render.
! render --set profile=gold >/dev/null 2>&1 || fail "unknown profile accepted"
! render --set profiles.standard.exec.enabled=true >/dev/null 2>&1 || fail "unsandboxed exec accepted"
render --set profiles.standard.exec.enabled=true --set profiles.standard.exec.sandboxed=true \
  --set 'profiles.standard.exec.allowlist={ls,cat}' > "$out"
extract_base_config "$out" "$cfg"
assert_grep '"security": "allowlist"' "$cfg" "sandboxed exec allowlist"
assert_not_grep '"exec",' "$cfg" "tools.deny drops exec when exec enabled"
assert_grep '"openclaw"' "$cfg" "tools.deny keeps openclaw (gateway restart) when exec enabled"

# Pack skill groups: lite loads none; standard loads office (mounted at /axle/skills-office from
# groups/office/skills); pack.groups overrides the profile; bad ids fail.
render --set profile=lite > "$out"
assert_not_grep 'skills-office' "$out" "lite has no office group"
extract_base_config "$out" "$cfg"; assert_not_grep 'skills-office' "$cfg" "lite extraDirs without office"
render --set profile=standard > "$out"
assert_grep 'mountPath: /axle/skills-office' "$out" "standard mounts the office group"
assert_grep 'subPath: groups/office/skills' "$out" "office group subPath"
render --set profile=lite --set 'pack.groups={office}' > "$out"
assert_grep 'mountPath: /axle/skills-office' "$out" "pack.groups overrides the profile"
! render --set 'pack.groups={Office Docs}' >/dev/null 2>&1 || fail "bad group id accepted"

# Termination grace above the Autopilot maximum fails.
! render --set gateway.terminationGracePeriodSeconds=601 >/dev/null 2>&1 || fail "grace > 600 accepted"
# Tag-only image fails at render time, before admission would.
! render --set images.gateway=registry.example.com/axle/gateway:1.0 >/dev/null 2>&1 || fail "tag image accepted"
pass
