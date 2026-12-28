#!/usr/bin/env bash
# Post-restore (run by restore.sh after the dump is loaded). A dump from another install carries that install's local
# admin row: same username (planka.admin.username), another email. Planka's boot seed inserts DEFAULT_ADMIN_EMAIL, the
# insert fails on the username, and its fallback update matches by the new email, so the admin keeps the old email
# and password and every hook's admin login fails. Re-keying the row to this install's email lets the next boot's
# seed set the password from the admin Secret. A no-op when the email already matches or another row holds it.
set -euo pipefail
log() { printf '[module-restore] %s\n' "$*"; }
: "${PLANKA_ADMIN_EMAIL:?}" "${PLANKA_ADMIN_USERNAME:?}"
n=$(psql -v ON_ERROR_STOP=1 -tAq -v email="${PLANKA_ADMIN_EMAIL,,}" -v username="${PLANKA_ADMIN_USERNAME,,}" <<'SQL' | grep -c . || true
UPDATE user_account SET email = :'email'
 WHERE username = :'username' AND email <> :'email'
   AND NOT EXISTS (SELECT 1 FROM user_account WHERE email = :'email')
RETURNING id;
SQL
)
if [ "$n" = 0 ]; then log "local admin ${PLANKA_ADMIN_USERNAME,,}: email already ${PLANKA_ADMIN_EMAIL,,} (or held by another row); unchanged"
else log "local admin ${PLANKA_ADMIN_USERNAME,,}: email re-keyed to ${PLANKA_ADMIN_EMAIL,,}; Planka's next boot sets its password from the admin Secret"; fi
