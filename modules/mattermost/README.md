# modules/mattermost (Threads)

Tenant Mattermost, OpenID Connect against the tenant realm as the only door (`module.yaml`,
`chart/values.yaml`). Lifecycle: `docs/runbooks/module-authoring.md`; chart tests `chart/tests/run.sh`.

## Image editions (Enterprise Entry tier default vs. Team Edition opt-in)

By default, `modules/mattermost` pins `docker.io/mattermost/mattermost-enterprise-edition`
(`module.yaml` `spec.images`, `chart/values.yaml` `image`) under Mattermost commercial terms.
Without a license file it runs in the free Entry tier, which includes OpenID Connect and MFA
enforcement from v11 with a 10,000-message history limit.

Installations that require the open-source binary distribution may **opt in** to Mattermost Team
Edition (`docker.io/mattermost/mattermost-team-edition`, MIT-compiled / AGPL-3.0 source; for
example `@sha256:335db2833330323d9a9f43313429f4b16b497067644660acfdfc2424ab04d2de` for `11.11.0`,
whereas the Enterprise default is `11.11.6`):

- **No OIDC and no MFA enforcement:** Team Edition disables native OpenID Connect
  (`MM_OPENIDSETTINGS_*`) and MFA enforcement (`MM_SERVICESETTINGS_ENFORCEMULTIFACTORAUTHENTICATION`).
  An installation choosing Team Edition loses MFA enforcement.
- **Required sign-in and verify overrides:** The chart defaults (`sso.enabled: true`,
  `mattermost.mfaEnforced: true`, `verify.checkOpenId: true`, and `MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL=false`)
  assume Enterprise Edition Entry-tier OIDC. When overriding `image` to Team Edition, set
  `sso.enabled: false`, `mattermost.mfaEnforced: false`, and `verify.checkOpenId: false`, and
  enable a Team Edition-supported sign-in path via `mattermost.extraEnv` (such as e-mail/password
  sign-in with `MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL=true` /
  `MM_EMAILSETTINGS_ENABLESIGNUPWITHEMAIL=true`, or GitLab/OAuth via `MM_GITLABSETTINGS_*`).

## authLink: OpenID linking of restored accounts

A legacy database restored through `restore.fromObject` brings users whose sign-in method is
e-mail/password (`authservice=''`) or the legacy realm (`authservice='gitlab'`). This server is
OpenID-only, so their first SSO login fails with "There is already an account associated with that
email address using a sign in method other than openid". `authLink` rewrites the accounts to the
tenant realm identity, inside the tenant namespace, as the module database identity:

```yaml
authLink:
  enabled: true
  users:                      # <e-mail>: <Keycloak user id = OIDC sub>   (tools/migrate/mm-openid-map.sh <slug>)
    casey@example.com: 11111111-2222-3333-4444-555555555555
  fromServices: ["", "gitlab"] # authservice values that may be replaced; openid always accepted; ldap/saml never
```

Rendered objects (only while the module is active and the map is not empty):

| Object | Purpose |
|---|---|
| ConfigMap `module-mattermost-authlink` (`users.json`) | the map, mounted read-only at `/config` |
| Job `module-mattermost-authlink` (Sync hook, wave -1) | `migrations/authlink.sh` with the module-tools image (digest-pinned) and the module DB identity (`module-mattermost-db` Secret); after the restore (-2), before the rollout (0) and verify (PostSync) |
| Deployment pod-template annotation `axle.dev/auth-link` | hash of the map: the server restarts after the hook and drops its user cache; also what makes the Application OutOfSync so the hook runs at all (hooks are not diffed) |

Per e-mail the script runs, with every value as a psql variable (never interpolated):

```sql
-- refuse a sub another account already owns (users.authdata is UNIQUE)
select count(*) from users where authdata = :'sub' and lower(email) <> lower(:'email');
update users set authservice = 'openid', authdata = :'sub', password = '', failedattempts = 0,
       emailverified = true, updateat = (extract(epoch from now()) * 1000)::bigint
 where lower(email) = lower(:'email')
   and (coalesce(authservice,'') = any(string_to_array(:'from', ',')) or authservice = 'openid')
   and (coalesce(authservice,'') <> 'openid' or authdata is distinct from :'sub' or coalesce(password,'') <> '');
```

Idempotent: a re-run reports `already linked (rows updated: 0)`. The log carries one line per e-mail
with the row count and a `done: linked= already= skipped= errors=` summary; malformed mappings and
sub collisions are errors (Job fails, sync Failed); an e-mail without an account or with an
authservice outside `fromServices` is a warning. `mfaactive`/`mfasecret` are left alone: Mattermost
enforces MFA for e-mail and LDAP accounts only. Leave `authLink` set after the cutover, or unset it
(no hook, one more rollout). Tests: `chart/tests/test_authlink.sh` (stub psql; `AUTHLINK_TEST_DSN`
runs the SQL against a real PostgreSQL) and `chart/tests/test_render.sh`.
