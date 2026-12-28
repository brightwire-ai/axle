#!/bin/sh
# Reset a realm user's second factor (docs/runbooks/hub-admin-mfa.md, "Lost every factor"). Runs INSIDE the
# Keycloak pod, fed on stdin, so the bootstrap admin credential never leaves the pod:
#
#   kubectl -n platform exec -i keycloak-0 -- sh -s -- <realm> <username> [list|reset] < tools/keycloak/mfa-reset.sh
#
# list (default) prints the user's credentials (id, type, label; never secrets). reset deletes the second
# factors (otp, webauthn, webauthn-passwordless, recovery-authn-codes), keeps every other credential, and ends
# every session of the user; their next sign-in enrolls again. The admin password reaches kcadm through
# KC_CLI_PASSWORD, not a command-line argument, and kcadm's token file lives in a private temporary directory
# that is removed on exit or interrupt. The Keycloak image has sh, sed and grep but no awk or jq.
set -eu
REALM=${1:?realm}; TARGET=${2:?username}; MODE=${3:-list}
umask 077
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT INT TERM HUP
k() { /opt/keycloak/bin/kcadm.sh "$@" --config "$d/c"; }
KC_CLI_PASSWORD="$KC_BOOTSTRAP_ADMIN_PASSWORD" /opt/keycloak/bin/kcadm.sh config credentials --config "$d/c" \
  --server http://localhost:8080 --realm master --user "$KC_BOOTSTRAP_ADMIN_USERNAME" >/dev/null
id=$(k get users -r "$REALM" -q username="$TARGET" -q exact=true --fields id | sed -n 's/.*"id" : "\(.*\)".*/\1/p')
[ -n "$id" ] || { echo "no user $TARGET in $REALM" >&2; exit 1; }
k get "users/$id/credentials" -r "$REALM" --fields id,type,userLabel > "$d/creds"
cat "$d/creds"; echo
[ "$MODE" = reset ] || exit 0
k get "users/$id/credentials" -r "$REALM" --fields id,type --format csv --noquotes > "$d/ids"
n=0
while IFS=, read -r c t; do
  case "$t" in
    otp|webauthn|webauthn-passwordless|recovery-authn-codes)
      k delete "users/$id/credentials/$c" -r "$REALM"; echo "deleted $t credential $c"; n=$((n+1)) ;;
  esac
done < "$d/ids"
echo "deleted $n second-factor credential(s)"
k create "users/$id/logout" -r "$REALM"; echo "signed out every session of $TARGET"
