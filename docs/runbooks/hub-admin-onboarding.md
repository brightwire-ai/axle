# Hub admin onboarding

How a new hub admin gets an account and a second factor. The factor itself, changing it, and a
reset are [Hub admin second factor](hub-admin-mfa.md). Hostnames and the person belong to the
installation. This page uses placeholders.

## Fleet change

Add the person in the installation's fleet repository.

On a hub that brokers through Google with `firstBrokerLogin: existing-users-only`, add them to
`hubRealm.users[]` in group `hub-admins`:

```yaml
keycloak:
  realmBootstrap:
    hubRealm:
      identityProviders:
        - alias: google
          providerId: google
          postBrokerLogin: mfa
      users:
        - username: admin-example
          email: admin@example.com
          groups: [hub-admins]
```

On a hub that brokers through Microsoft Entra, add them to the directory group behind `groupClaim`
instead of `users[]`. `postBrokerLogin: mfa` is the same.

Merge that change and let the realm bootstrap Job finish. The Job creates the account. It does not
mail a password.

With `mail.enabled: true` and opt-in `hubRealm.inviteEmail: true` (default `false`), the Job sends
one Keycloak `execute-actions-email` onboarding invite (per [platform mail](platform-mail.md)) when
it creates a new `hubRealm.users[]` account, after group assignment. Mail failures log a warning
without failing bootstrap and set user attribute `axle.inviteEmailFailed`. The next Job run
retries that invite and clears the attribute on success. Existing users without the attribute
are not re-emailed. Default actions are `CONFIGURE_TOTP` and `CONFIGURE_RECOVERY_AUTHN_CODES`
(plus `webauthn-register` for `hub-admins` when `passkeyRequired: true`, or the user's explicit
`requiredActions` if set). If a retry still fails, check the Job log and send a manual invite
with `POST /api/hub/identity/invites`.

To send an invite manually for an enabled hub admin who has no second factor enrolled yet, call
`POST /api/hub/identity/invites` with `{"userId":"<keycloak user id>"}` using a hub-realm
hub-admin token. The call is audited as `identity.mfa_invite`, refuses already-enrolled users
(409), and never returns the target email address.

Ask the identity provider to require its own phishing-resistant factor for hub admins. This
repository does not configure that provider. Entra Conditional Access, where a hub already uses it,
does not put `amr` on the hub token, so the Keycloak factor is still what the Control API checks.

## What the person does

1. Install an authenticator app (any TOTP app).
2. Sign in to the hub, for example Pulse or Argo CD, with the broker account whose email matches
   the fleet entry.
3. Scan the QR code, enter the six-digit code, and save the 12 recovery codes somewhere the phone
   is not. Each code works once.
4. Sign out and sign in again. The sign-in that enrolls the first authenticator does not carry
   `amr`. The Control API, and Axle MCP through it, refuse that first token when MFA is required.
   The second sign-in does.
5. Open `https://<keycloak host>/realms/hub/account`, **Account security → Signing in**, and add a
   passkey or a security key. Two factors mean a lost phone is not a lockout. The hub asks for the
   passkey first next time. OTP and recovery codes stay available under **Try another way**.

## Check that it worked

| Check | What you should see |
|---|---|
| `GET /api/hub/identity/mfa` | The new admin is listed, with factor type `otp` and, after they add one, `webauthn`. Dates are present. No credential secret. |
| Control API | A call as that person succeeds. `amr` contains `otp` (authenticator app or recovery code) or `hwk` (passkey or security key). `pwd` alone is refused. |
| Role | Groups include `hub-admins`. The principal is `hub-admin` bound to `hub`. |
| Pulse or Argo CD | The same broker sign-in opens the UI. |
| Hub chat | Where chat uses the hub realm (`chat.authLink`), there is no second, weaker chat password. |

Changing a factor, or resetting an admin who has lost every factor, is [Hub admin second factor](hub-admin-mfa.md).
