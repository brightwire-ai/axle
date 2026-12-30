# Runbook: hub admin second factor

Hub admins sign in to the hub realm through the installation's identity provider (Google Workspace or
Microsoft Entra). After that sign-in, Keycloak asks for a second factor of its own. This runbook covers
turning that on, adding a hub admin, changing your own factors, and resetting an admin who has lost all
of theirs.

Source: `charts/axle-hub/templates/keycloak/realm-bootstrap-configmap.yaml` (`ensure_mfa_flow`,
`ensure_second_factor_actions`), chart README "Identity providers".

## What the hub asks for

With `postBrokerLogin: mfa` on the hub realm's identity provider, every sign-in runs the flow
`broker-mfa` after the identity provider returns:

| The admin has | The hub asks for | `amr` in the token |
|---|---|---|
| A passkey or security key | The passkey (or "Try another way") | `hwk` |
| An authenticator app | A six-digit code | `otp` |
| Recovery codes | One unused code, when chosen under "Try another way" | `otp` |
| Nothing yet | Set up an authenticator app, then save 12 recovery codes | none on this first sign-in |

Any one enrolled factor is enough. The Control API's MFA check (`controlApi.operator.mfa`, default
`amr` list `mfa,otp,hwk,swk`) accepts all three.

The sign-in that enrolls the first authenticator does not carry `amr`, because Keycloak runs the setup
as a required action and not as an authenticator. Argo CD, Pulse and the chat server let that sign-in
through. The Control API, and Axle MCP through it, refuse it when MFA is required. Sign in once more.
In Claude Code, run `/mcp`, pick `axle` and authenticate again.

`postBrokerLogin: otp` (the older value) still works. It asks only for an authenticator-app code and
issues no recovery codes.

## Require passkeys for hub admins

`hubRealm.passkeyRequired` is opt-in (default `false`). Set it in the fleet's `hub/values.yaml`
once existing admins are ready to register a passkey:

```yaml
keycloak:
  realmBootstrap:
    hubRealm:
      passkeyRequired: true
```

On the next sync, the realm-bootstrap Job:

1. Enables `webauthn-register` and names the WebAuthn relying party (if still `keycloak`).
2. Adds the `webauthn-register` required action to every enabled human member of `adminGroup`
   (`hub-admins`) who has neither a `webauthn` nor a `webauthn-passwordless` credential.
   `GET /api/hub/identity/mfa` reports `mfaPending: true` (`status: MFA pending`) while
   `webauthn-register` is pending.

`broker-mfa-enroll` and `operator-otp-enroll` stay OTP-only. The passkey requirement is
scoped to `adminGroup` through the required action and through invite actions for new
admins. Non-admin hub users are not asked to register a passkey at first enrollment.

This enforcement is applied when the Job runs. An admin added to the group later, or one
who deletes their passkey, can still sign in OTP-only until the next sync. Rolling
`passkeyRequired` back to `false` does not clear pending `webauthn-register` actions;
remove those actions by hand if a rollback should drop the registration prompt.

Verify on the testbed deployment before enabling `passkeyRequired` on other hubs.

## Password-mode realms (`operator-otp`)

Clients bound with `requireOtp: true` use `operator-otp`. After username and password (`amr`
`pwd`), it runs `operator-otp-verify` (passkey `hwk`, OTP `otp`, or recovery code `otp`) and
`operator-otp-enroll` (OTP). The Job converges those sub-flows first and disables any legacy
top-level `auth-otp-form` execution last, so a bound client is not left with username and
password alone during upgrade. Hubs that use Google or Entra sign-in only are not affected.

That `operator-otp` upgrade is not gated on `passkeyRequired` or `inviteEmail`. On every
realm that has a `requireOtp` client, including a tenant realm, the Job enables Recovery
Authentication Codes and WebAuthn Register, chains recovery codes after OTP setup, and
asks enabled users who already have OTP or a passkey but no recovery codes to save codes
at next sign-in. The backfill runs once per realm and pages the user list.

## Turn it on

In the fleet's `hub/values.yaml`, on the hub realm's identity provider:

```yaml
keycloak:
  realmBootstrap:
    hubRealm:
      identityProviders:
        - alias: google          # or microsoft
          providerId: google
          postBrokerLogin: mfa   # was otp, or absent
```

On the next sync of the `hub` Application the realm-bootstrap Job:

1. Enables the required actions Configure OTP, Recovery Authentication Codes and WebAuthn Register.
2. Sets Configure OTP to ask for recovery codes right after a new authenticator is set up.
3. Names the WebAuthn relying party after the realm's display name. Passkey managers show that name
   instead of `keycloak`. A name set by hand is kept.
4. Adds the Recovery Authentication Codes required action to every enabled user who has an
   authenticator app or a passkey but no recovery codes. Keycloak only offers codes with a new
   authenticator, so existing admins would never be asked otherwise. They save codes at their next
   sign-in, once.
5. Converges the flow `broker-mfa` and binds the provider to it.

Check the Job log for `required action ... enabled`, `<user> will save recovery codes at next
sign-in` and no `ERROR`. No credential is read, created or deleted by the Job.

On Microsoft Entra the tenant's Conditional Access policy may already require MFA at Microsoft. With
`mfa` on, admins answer both. That is defense in depth. Entra's MFA alone does not reach the hub token's
`amr`, so turning on `controlApi.operator.mfa.required` needs the Keycloak factor.

## Add a hub admin

1. Open a fleet PR that adds the person to `hubRealm.users[]` with group `hub-admins` (Google
   hubs with `existing-users-only`), or adds them to the Entra group behind `groupClaim` (Azure hubs).
   Add their chat link under `chat.authLink` if the hub chat needs it. After merge, the Job creates
   the user.
2. Send the new admin these steps:
   - Install an authenticator app on your phone (Microsoft Authenticator, Google Authenticator,
     1Password or another TOTP app).
   - Sign in to the hub (for example Pulse or Argo CD) with your work account.
   - Scan the QR code, enter the six-digit code, and name the device ("work phone").
   - Save the 12 recovery codes somewhere safe and offline, such as a password manager or a printed
     copy. Tick the box and continue. Each code works once.
   - Add a passkey or security key (next section). Two different factors mean a lost phone is not a
     lockout.
3. Check: the admin signs in again and reaches Pulse; in Claude Code `operator_identity` on Axle MCP
   shows role `hub-admin`.

## Change your own factors

Open the account console at `https://<keycloak host>/realms/hub/account`. It signs you in with the
same flow. Under **Account security → Signing in**:

- **Add a passkey or security key.** Under Passkey (or Security key), choose "Set up". Your browser
  or phone stores it. The hub asks for it first next time.
- **Move to a new phone.** Under Authenticator application, choose "Set up" and scan with the new
  phone. When the new code works, delete the old phone's entry. Add the new one first. With
  nothing else enrolled, deleting the last one means the next sign-in enrolls from scratch.
- **New recovery codes.** Under Recovery authentication codes, choose "Set up" (or regenerate).
  The old codes stop working. Keycloak also asks for new ones when only a few are left.

Keycloak asks you to sign in again before it changes a credential if your last sign-in is more than
five minutes old.

## Lost every factor

This needs a second person, because the person who lost their factors cannot sign in. Only reset
someone after you have confirmed it is really them through a channel other than the one the request
came in on. For example, a video call or a phone number you already had.

Never reset your own account. The Control API refuses an approver whose user id or email is the
target, and it also refuses the admin who filed the request. Filing and approving take two people.
On a hub with one admin, or when the only admin who can still sign in is the one who filed the
request, use the break-glass script below.

See who is enrolled first. `GET /api/hub/identity/mfa`, with your own hub-admin token, returns each
hub admin's user id, username, and second-factor types with the date each was created. It does not
return credential ids, secrets, or email addresses.

Then file a needs-human request. This does not delete anything:

```http
POST /api/hub/identity/mfa-resets
Authorization: Bearer <your access token>
Content-Type: application/json

{"userId":"<their user id>","verifiedOutOfBand":true}
```

`verifiedOutOfBand` must be the boolean `true`. That records that you checked the person on a
separate channel. The route does not perform the check. A different hub admin approves:

```http
POST /api/hub/identity/mfa-resets/<request id>/approve
Authorization: Bearer <the other admin's access token>
```

The approver cannot be the person who filed the request, and cannot be the target, by user id or
by email. Filing writes an `identity.mfa_reset` audit row. A request expires one hour after it is
filed. Approval deletes the OTP, WebAuthn, passwordless WebAuthn and recovery-code credentials,
then ends the user's sessions. If a later step fails after a credential was removed, the route
still ends those sessions. The approval audit names the requester and the approver and is written
before any credential is removed. If that write fails, nothing is removed. Enrollment mail goes
through the platform mail path (Keycloak `execute-actions-email`, [platform mail](platform-mail.md)).
If mail is not configured, the audit says so and the reset still stands. The hub token, a hub
agent, and a service account are refused. If the reset client is not configured, the route answers
503. The needs-human row is held in the Control API process, not in the requests queue. A restart
drops a request that has not been approved; file it again.

The realm bootstrap Job creates client `control-api-mfa` and Secret
`keycloak-client-control-api-mfa`. The client is not a hub admin and has no browser login. Its
realm role is `manage-users`, which can also create a user and change group membership. The
Control API calls it only for these routes. The deployment starts before that Job, so restart it
once the secret exists. Until then the routes answer 503.

### Break-glass

When nobody else can call the route, the holder of the Keycloak bootstrap admin credential runs
`tools/keycloak/mfa-reset.sh` inside the Keycloak pod. The admin password reaches `kcadm` through
`KC_CLI_PASSWORD`, not a command-line argument, and the admin token file sits in a private temporary
directory that is removed on exit or interrupt. Nothing leaves the pod. First list, then reset:

```bash
kubectl -n platform exec -i keycloak-0 -- sh -s -- hub <username> list  < tools/keycloak/mfa-reset.sh
kubectl -n platform exec -i keycloak-0 -- sh -s -- hub <username> reset < tools/keycloak/mfa-reset.sh
```

`list` prints the user's credentials (id, type, label; never secret values). `reset` deletes the
second factors (`otp`, `webauthn`, `webauthn-passwordless`, `recovery-authn-codes`), keeps every other
credential, and ends every session of the user.

On Azure installations the Keycloak namespace and pod name come from the install. Check them with
`kubectl get pods -A -l app.kubernetes.io/name=keycloak`. The script needs the pod's
`KC_BOOTSTRAP_ADMIN_USERNAME` and `KC_BOOTSTRAP_ADMIN_PASSWORD` (Keycloak 26). Check with
`kubectl -n <ns> exec keycloak-0 -- sh -c 'env | grep -c KC_BOOTSTRAP_ADMIN'`, which prints a count,
not the values.

The person's next sign-in enrolls an authenticator app and new recovery codes, as on day one. Then
they add a passkey again. Adding a new hub admin is [Hub admin onboarding](hub-admin-onboarding.md).

## Verify on an installation

- `GET /admin/realms/hub/authentication/flows/operator-otp/executions` (when `requireOtp: true`
  is used) lists `auth-username-password-form`, `operator-otp-verify`, and `operator-otp-enroll`
  (any legacy top-level `auth-otp-form` is `DISABLED`).
- `GET /admin/realms/hub/authentication/flows/broker-mfa/executions` lists `broker-mfa-verify`
  (CONDITIONAL; condition, WebAuthn, OTP, recovery code) and `broker-mfa-enroll` (CONDITIONAL;
  sub-flow-executed `not-executed`, OTP REQUIRED).
- `GET /admin/realms/hub/identity-provider/instances/<alias>` has
  `postBrokerLoginFlowAlias: broker-mfa`.
- A sign-in with each factor gives a token whose `amr` is `otp` or `hwk` (decode a token from a
  client with `includeAmr`, such as the hub chat client).
