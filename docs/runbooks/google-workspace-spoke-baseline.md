# Google Workspace spoke baseline

Grant and check Drive membership and Gmail delegation for one Axle spoke. Decision: [ADR-014](../adr/ADR-014-google-workspace-spoke-baseline.md). Design: [the plan](../plan/google-workspace-spoke-baseline-plan.md). Schema, script draft, and examples: `docs/templates/google-workspace/`.

This runbook does not itself change a tenant. `--check` is read-only. `--apply` runs only after a human has read a `--check` report for that tenant. Pulse does not run either mode. The script does not authorize domain-wide delegation and does not call Secret Manager. Casey accepted G-D1 through G-D9 on 2026-10-22. Writing these docs still does not create the secret, commit a fleet file, or run `--check` or `--apply`.

## What the spoke accounts are allowed to have

Two keyless service accounts. The Drive account is a `writer` on each enrolled Shared Drive or folder. Its own token requests `https://www.googleapis.com/auth/drive`. That scope is not entered on the Domain-wide delegation page.

The Gmail account's domain-wide delegation holds only the scopes the manifest turns on:

| Capability | Scope on the Gmail client |
|---|---|
| `gmailCompose` | `https://www.googleapis.com/auth/gmail.compose` |
| `gmailRead` | `https://www.googleapis.com/auth/gmail.readonly` |
| `calendarRead` | `https://www.googleapis.com/auth/calendar.readonly` |

Anything else (`gmail.send`, `gmail.modify`, `https://mail.google.com/`, a calendar write scope, an `admin.directory.*` scope, a Drive scope on either delegation client, a Drive role of `fileOrganizer` or `organizer`) is drift until `exceptions[]` names it and names the approved card.

The Drive client's delegation list is empty. `absent` in the paste is the clean reading.

## Who runs it

A **super administrator** of that Google Workspace customer. Domain-wide delegation and the customer id are super-admin screens. Creating a missing Drive permission also needs the signed-in user to be a manager of that Shared Drive, or the owner of that folder. Do not widen the spoke account to get past a 403.

## Install

Python 3.9 or newer (`python3 --version`). On macOS, `brew install python` if `python3` is missing.

From the unzipped grant pack, or from `docs/templates/google-workspace/`:

```bash
python3 -m pip install --user -r requirements.txt
```

That installs PyYAML so a hub admin can `--validate` the fleet YAML. The JSON file inside the Pulse zip does not need it. `--check` reads that JSON, not the fleet YAML.

## Admin sign-in

The script's sign-in is a Desktop OAuth client in a Cloud project the super admin controls. It is not the spoke service account and it is not GAM.

1. In that Cloud project, configure the OAuth consent screen as Internal.
2. Create an OAuth client of type Desktop.
3. Download the JSON. Keep it outside the git checkout. Do not commit it and do not paste it into the manifest.

```bash
python3 check_google_workspace.py --login --client ~/admin-client.json
```

Open the printed URL as the super admin of **this** customer. The script saves an access token at `~/.config/axle/google-workspace-admin-token.json` and refuses a path inside the repository. The token lasts about an hour. Run `--login` again when it expires. The script does not keep a refresh token.

The consent screen asks for these scopes. They belong to this sign-in, not to the spoke accounts:

```text
https://www.googleapis.com/auth/admin.directory.customer.readonly
https://www.googleapis.com/auth/admin.directory.user.readonly
https://www.googleapis.com/auth/apps.licensing
https://www.googleapis.com/auth/drive
```

`apps.licensing` can manage licenses in the product. This script only reads whether the agent user has a Workspace license. It does not assign one. Assigning the license is the user-creation step below, done in the Admin console.

## Manifest

Fleet file: `spokes/<slug>/google-workspace.yaml`, validated by `docs/templates/google-workspace/manifest.schema.json`. It holds `version`, `spoke`, `baseline`, boolean `capabilities`, and the secret name `int--workspace-grant--<slug>--CONFIG`. No domain, customer id, service-account email, client id, Drive target, or mailbox. `additionalProperties` is false, so an identifier cannot be stored under another name.

The identifiers are one JSON version of that secret (`grant.schema.json`). `TODO` in that JSON means the value was not recorded. Replace it in a new secret version from the Admin console or from the runtime secret names in the plan. Do not print the value and do not commit it. `--validate` on the merged manifest lists the remaining `TODO` paths and `unknowns`. `--check` refuses to run while either remains, and it refuses the fleet file alone.

```bash
python3 check_google_workspace.py --validate --manifest ./google-workspace.yaml
python3 check_google_workspace.py --validate --manifest ./manifest.json
```

The first command prints the spoke and the secret name. The second prints `TODO` paths. Neither prints identifier values.

Copy the Drive service-account email from `int--gdrive--<slug>--DWD_GSA_EMAIL` into the grant JSON (the value, not into git). Copy the Gmail email from `int--gmail--<slug>--DWD_GSA_EMAIL` the same way. The numeric client id is on the service account's Advanced settings in the Cloud console, and it is the Client ID column on the Domain-wide delegation page. The customer id is Admin console → Account → Account settings. Before the grant-pack route exists, a hub admin who already has payload access may materialize the merged file with `gcloud secrets versions access --out-file` and must not commit it. The script does not run that command.

## Agent user

When the merged manifest has a mailbox, the user already exists before `--apply`. This script does not create users.

1. Create a licensed user on the spoke's domain. The address is the grant record's `mailbox.address`. It is not a Group and not a person's mailbox.
2. Do not suspend the user and do not archive them. Suspension blocks delegation as well as sign-in.
3. Leave the user out of every admin role.
4. Clear the recovery email and the recovery phone.
5. Set a random password, do not store it where a person can read it, and sign the user out of any session the creation wizard opened.

Google has no control that blocks the web sign-in and still allows delegation. Withholding the password is the control this baseline uses.

## Delegation paste

Open Admin console → Security → Access and data control → API controls → Domain-wide delegation.

For each numeric client id in the merged manifest, open View details and copy the scopes into `delegation.txt`. If the client id is not on the page, write `absent`.

```text
client <drive oauthClientId>
absent

client <gmail oauthClientId>
https://www.googleapis.com/auth/gmail.compose
```

One URL per line. Keep every scope you see, including ones you expect to be drift. The script compares the paste to the manifest. It does not edit the page.

Also scan the page for a client id that belongs to this spoke and is not in the grant record. Add it with a new secret version before treating the check as complete. The script only knows the ids it was given. Do not put the client id in the fleet file.

To add a scope the report lists as `missing`: open the client, choose Edit, keep every scope that is already there, add the missing URL, and Authorize. Do not remove a line in that box as part of this runbook. Removing a scope is a separate reviewed change. Do not use GAM's service-account authorization for this. That flow authorizes GAM's own client, and its usual list includes domain-wide Drive and full Gmail.

Do not add `https://www.googleapis.com/auth/drive` on this page. The Drive account requests that scope as itself.

## Check

From the directory that contains the script and the manifest:

```bash
python3 check_google_workspace.py --manifest ./manifest.json --delegation ./delegation.txt --check --report ~/check.json
```

The Pulse zip uses `manifest.json` beside the script, so `--manifest` can be omitted there. `~/check.json` sits outside the repository. The script refuses a report path inside the git checkout.

The script reads:

- `customers.get` (`my_customer`), and stops the comparison if the id or the primary domain differs
- the agent user, when the manifest has one: not suspended, not archived, not an administrator, no recovery email or phone
- whether that user has a Google Workspace license
- each Drive target and the Drive service account's permission on it
- the pasted delegation list

Exit 0 means every enrolled target is at its manifest role, the paste matches, and the mailbox checks passed. Exit 1 means drift or a read failure. Exit 2 means the manifest, the paste, or the arguments are wrong. Nothing was written.

`--check` does not POST, PATCH, or DELETE.

## How to read the report

Stdout is a summary: spoke, secret name, secret version, and status counts. It does not include the domain, customer id, emails, client ids, Drive ids, or mailbox addresses. `--report` writes the full JSON. Keep that file on the administrator's machine. It holds ids, roles, and scope URLs. It does not hold file contents or tokens. Do not commit it or paste it into a log. The card records the exit code, the counts, the secret name, and the secret version.

| `driveTargets[].status` | Meaning |
|---|---|
| `in-sync` | The account's role matches the manifest, or a `drive-role` exception covers the live role exactly. |
| `missing` | No permission for this account. `--check` sets `action` to `would-create`. |
| `narrower` | The role is `reader` or `commenter` and the manifest says `writer`. `--check` sets `action` to `would-patch`. |
| `role-drift` | Some other role, including `fileOrganizer` or `organizer`. `--apply` will not change it. |
| `ambiguous` | More than one permission for this account. `--apply` will not change them. |
| `error` | The id did not resolve, or Drive returned an error. `error` is the API status when the body had one. |

| `delegation[].status` | Meaning |
|---|---|
| `in-sync` | The pasted scopes are exactly the capability scopes plus `exceptions`. `absent` is in sync when the expected list is empty. |
| `missing` | An expected scope is not on the client. `action` is `console`. `--apply` will not add it. |
| `drift` | The paste has a scope the manifest does not allow. `--apply` will not remove it and will not change Drive. |
| `unconfirmed` | That client id was not in the paste. |

`mailbox.status` of `drift` names `suspended`, `archived`, `admin`, `recovery-email`, `recovery-phone`, or `primary-email`. `--apply` does not fix those. `license.status` of `unlicensed` or `unreadable` also blocks `--apply` when the manifest has a mailbox.

## Apply

Run `--apply` only after the `--check` report is attached to the card and someone has decided what the drift is. Delegation drift is fixed in the console, or recorded as an exception, and `--check` is run again before `--apply`.

```bash
python3 check_google_workspace.py --manifest ./manifest.json --delegation ./delegation.txt --apply --report ~/apply.json
```

`--apply` refuses to change any Drive target when the customer does not match, the paste is not clean, a Drive read failed, or the agent user is missing, drifting, or unlicensed. The report's `apply` field is `refused`.

When those checks pass, `--apply`:

- POSTs a permission at the manifest role when the Drive account has none on that target, with `sendNotificationEmail=false`
- PATCHes the role to `writer` when the only current role is `reader` or `commenter` and the manifest says `writer`

It does not delete a permission, does not change `fileOrganizer` or `organizer`, does not authorize a delegation client, and does not grant a role above `writer`. A second `--apply` with nothing missing changes nothing. Run `--check` again afterwards and keep that report. Exit 0 on the second check is the done condition for that tenant.

## Order for the first two spokes

1. G-D5 is accepted. A later fleet change puts `spokes/example/google-workspace.yaml` and `spokes/tenant-f/google-workspace.yaml` in fleet. Each file is the baseline, the flags, and the secret name. No identifiers. Do not run `--apply` in the same sitting.
2. The grant-record versions are a separate, reviewed write to Secret Manager. Copy from the runtime secret names in the plan. Do not copy a key. Do not print the values. `TODO` and `unknowns` stay in that JSON until someone fills them. Do not commit the JSON.
3. A Brightwire super admin runs `--check` from a Pulse zip or from a hub-admin local merge, and keeps `check.json` on that machine. The card records the exit code, the counts, the secret name, and the secret version. A Drive client that is not `absent` is classified before any `--apply`. An id that 404s is corrected in a new secret version and checked again. It is not created by this script.
4. A Tenant F super admin runs `--check` the same way. A live `reader` role against the manifest's `writer` becomes either an edit to ADR-014 or a `drive-role` exception on the grant record with the card id. The existing reader account stays the reader unless that classification says otherwise.
5. `--apply` runs per tenant, by that tenant's super admin, only for rows whose `--check` action was `would-create` or `would-patch`, and only after unexpected delegation scopes are excepted or removed in their own reviewed change.

The isolated document reader (`tools/workspace/google_documents.py`) grants `reader` and refuses domain-wide delegation. Do not point it at the Drive account named in the grant record.

## Evidence

Record the exit code, the status counts, the secret name, the secret version, the UTC time, and who signed in. Do not record the access token, the Desktop client secret, a service-account key, the customer id, the client ids, the domain, the mailbox, the Drive ids, or the contents of any file the account can read. The local `--report` file is the administrator's copy and stays off the Axle logs.
