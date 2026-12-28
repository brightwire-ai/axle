#!/usr/bin/env bash
# Auth-link hook: bind restored Mattermost accounts to their tenant-realm OpenID identities.
#
# Legacy databases restored into a spoke carry users with authservice='' (e-mail/password) or the
# legacy realm's identity (authservice='gitlab', the Keycloak-through-GitLab-provider setup). Axle
# Mattermost is OpenID-only (MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL=false), and the first OpenID
# login for an e-mail that already has an account with another sign-in method fails ("There is
# already an account associated with that email address using a sign in method other than openid").
# Mattermost looks an OpenID login up by (authservice='openid', authdata=<OIDC sub>), so the link is
# exactly that pair; the password is cleared (SSO accounts carry none) and failed attempts reset.
#
# Input: AUTHLINK_FILE, a JSON object {"<email>": "<keycloak user id / OIDC sub>", ...} rendered
# from the chart's authLink.users; AUTHLINK_FROM_SERVICES, comma-separated authservice values the
# link may replace ('' = e-mail/password). 'openid' is always accepted so re-runs are no-ops.
#
# Every value reaches SQL as a psql variable (:'email', :'sub', :'from'), never by interpolation.
# Idempotent: an account already carrying (openid, <sub>) with no password is left untouched and
# reported as "already linked". Safety: users.authdata is UNIQUE (users_authdata_key, checked on
# the live schema below); a sub held by a different account is a hard error, as is a malformed
# e-mail or sub. An e-mail without an account, or an account whose authservice is not in
# AUTHLINK_FROM_SERVICES (ldap, saml, ...), is skipped with a warning. mfaactive/mfasecret are left
# as they are: Mattermost enforces MFA only for e-mail and LDAP accounts (api.context.mfa_required),
# OpenID logins never consult them. No secrets are involved: subs are UUIDs, e-mails are addresses.
set -euo pipefail
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${AUTHLINK_FILE:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
FROM="${AUTHLINK_FROM_SERVICES-}"
log() { printf '[module-authlink] %s\n' "$*"; }
[ -s "$AUTHLINK_FILE" ] || { log "nothing to do: $AUTHLINK_FILE is empty"; exit 0; }
jq -e 'type == "object"' "$AUTHLINK_FILE" >/dev/null || { log "ERROR: $AUTHLINK_FILE is not a JSON object"; exit 1; }
n=$(jq 'length' "$AUTHLINK_FILE")
[ "$n" -gt 0 ] || { log "nothing to do: no mappings"; exit 0; }

# SQL goes in on stdin: psql interpolates :'var' only in scripts, never in -c commands.
sql() { local q=$1; shift; psql -X -v ON_ERROR_STOP=1 -qtA "$@" <<<"$q"; }

# Live schema: the users table and its UNIQUE(authdata) constraint must exist (restore ran first).
cols=$(sql "select string_agg(column_name, ',' order by column_name) from information_schema.columns where table_schema='public' and table_name='users' and column_name in ('authdata','authservice','email','password','failedattempts','emailverified','updateat')")
[ "$cols" = "authdata,authservice,email,emailverified,failedattempts,password,updateat" ] || { log "ERROR: users table lacks the expected columns (got: ${cols:-none}); restore not applied?"; exit 1; }
uniq=$(sql "select count(*) from pg_constraint c join pg_class t on t.oid=c.conrelid join pg_namespace n on n.oid=t.relnamespace where n.nspname='public' and t.relname='users' and c.contype='u' and c.conkey = (select array_agg(attnum) from pg_attribute where attrelid=t.oid and attname='authdata')")
log "schema ok: users(authservice, authdata, email); UNIQUE(authdata) constraints: $uniq; sources accepted: [${FROM}] + openid; mappings: $n"

linked=0; already=0; skipped=0; errors=0
while IFS=$'\t' read -r email sub; do
  # Shape checks (values still go through psql variables; this only keeps garbage out of the table).
  if ! [[ "$email" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || [ "${#email}" -gt 128 ]; then
    log "ERROR: malformed e-mail in mapping (skipped): $(printf '%q' "$email")"; errors=$((errors+1)); continue
  fi
  if ! [[ "$sub" =~ ^[A-Za-z0-9._:@-]{8,128}$ ]]; then
    log "ERROR: malformed sub for $email (expected an opaque id such as a UUID, 8-128 chars of [A-Za-z0-9._:@-])"; errors=$((errors+1)); continue
  fi
  # Another account already owns this sub: UNIQUE(authdata) would reject the update, and linking
  # two accounts to one identity is never intended.
  other=$(sql "select count(*) from users where authdata = :'sub' and lower(email) <> lower(:'email')" -v sub="$sub" -v email="$email")
  if [ "$other" != 0 ]; then log "ERROR: $email: sub is already the authdata of another account ($other); not linked"; errors=$((errors+1)); continue; fi
  state=$(sql "select coalesce(authservice,'') || '|' || case when coalesce(authdata,'') = '' then '-' else 'set' end || '|' || case when coalesce(password,'') = '' then 'nopw' else 'pw' end || '|' || case when deleteat > 0 then 'deactivated' else 'active' end from users where lower(email) = lower(:'email')" -v email="$email")
  if [ -z "$state" ]; then log "WARN: $email: no account with that e-mail (skipped)"; skipped=$((skipped+1)); continue; fi
  svc=${state%%|*}
  # The UPDATE: only e-mail/password or listed legacy services (or openid itself) are relinked, and
  # only when something differs; the row count is the truth of what changed.
  updated=$(sql "update users set authservice = 'openid', authdata = :'sub', password = '', failedattempts = 0, emailverified = true, updateat = (extract(epoch from now()) * 1000)::bigint where lower(email) = lower(:'email') and (coalesce(authservice,'') = any(string_to_array(:'from', ',')) or authservice = 'openid') and (coalesce(authservice,'') <> 'openid' or authdata is distinct from :'sub' or coalesce(password,'') <> '') returning 1" -v email="$email" -v sub="$sub" -v from="$FROM" | grep -c '^1$' || true)
  case "$updated" in
    1) log "$email: linked (was authservice='$svc', $state) -> openid, rows updated: 1"; linked=$((linked+1)) ;;
    0) if [ "$svc" = openid ]; then log "$email: already linked to that sub (rows updated: 0)"; already=$((already+1))
       else log "WARN: $email: authservice='$svc' is not in AUTHLINK_FROM_SERVICES (skipped, rows updated: 0)"; skipped=$((skipped+1)); fi ;;
    *) log "ERROR: $email: unexpected row count $updated"; errors=$((errors+1)) ;;
  esac
done < <(jq -r 'to_entries[] | [.key, (.value|tostring)] | @tsv' "$AUTHLINK_FILE")
log "done: linked=$linked already=$already skipped=$skipped errors=$errors (mappings: $n)"
[ "$errors" = 0 ] || exit 1
