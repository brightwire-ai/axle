# Create a maintainer app

One GitHub App per maintainer, created from [github-app-manifest.json](github-app-manifest.json). The manifest is the permission ceiling in [GitHub App setup](github-app-setup.md). Replace the placeholders in a local copy. Do not commit the replaced file, the private key, the app id, or the installation id.

Placeholders:

| Placeholder | Replace with |
|---|---|
| `<org>` | The account that owns this repository. |
| `<repo>` | The name of this repository. |
| `<maintainer-name>` | This maintainer's public name. A short token: a leading letter, then letters, digits, or hyphens. GitHub also shows this string as the app name, so keep it inside GitHub's name limit. |

The manifest grants only:

| Permission | Level on the app |
|---|---|
| Contents | write |
| Issues | write |
| Pull requests | write |
| Metadata | read |

Contents write is the ceiling so a short-lived token can ask for it. The [token helper](github-app-setup.md) asks for contents read unless the caller passes contents write for one operation and then revokes that token.

The manifest does not grant Administration, Secrets, Variables, Workflows, or Actions. `default_events` is empty. `hook_attributes.active` is false, so GitHub does not deliver webhooks. The hook URL is the placeholder `https://example.com/<maintainer-name>/webhook`. Leave it. Do not point it at a real server, and do not set `active` to true.

`public` is false, so only the app's owner can install it. `redirect_url` is `http://127.0.0.1:8754/callback`, so the temporary code returns to this machine. Nothing has to listen on that port. If GitHub rejects that URL, replace it with an `https` URL on a host the owner controls, and do not use a host anyone else operates. The code exchanges for the private key.

## 1. Submit the manifest

Do this as a person who can create apps on `<org>`. Finish the whole flow within one hour.

1. Copy `github-app-manifest.json` to a directory outside the clone. Replace every `<org>`, `<repo>`, and `<maintainer-name>` in that copy. Leave `redirect_url` as it is unless the note above applies. Leave the hook inactive.
2. Save the HTML below as a local file, for example `create-maintainer-app.html`, outside the clone. Replace `<org>` in the form action. If the app is owned by a personal account rather than `<org>`, set the action to `https://github.com/settings/apps/new` instead. Replace `PASTE_THE_REPLACED_MANIFEST_JSON_HERE` with the replaced manifest object, including its braces. Replace `<state>` with a random string of at least 20 characters, and keep that string only for this browser session.
3. Open the HTML file in a browser and submit it.

```html
<form action="https://github.com/organizations/<org>/settings/apps/new?state=<state>" method="post">
  <input type="hidden" name="manifest" id="manifest">
  <button type="submit">Create maintainer app</button>
</form>
<script>
  const manifest = PASTE_THE_REPLACED_MANIFEST_JSON_HERE;
  document.getElementById("manifest").value = JSON.stringify(manifest);
</script>
```

That POST is the registration URL from GitHub's manifest flow: `https://github.com/organizations/<org>/settings/apps/new` for an organization, or `https://github.com/settings/apps/new` for a personal account.

## 2. What the owner does by hand

GitHub opens a confirmation page. The owner does these steps in the browser.

1. Approve creation. On the confirmation page, check the name and the permissions against the table above. Webhook delivery is off. If the page offers an install target, choose only the account `<org>`. Then create the app.
2. Copy the temporary code. The browser is sent to `redirect_url` with `?code=...&state=...`. If nothing is listening, the address bar still has the query. Confirm `state` matches the value in the form. If it does not, stop and delete the app. Do not exchange the code. The code is a secret. Do not commit it or paste it into chat.
3. Exchange the code on this machine, within the hour. `SECRET_DIR` is outside the clone. The block stores the key and deletes the rest of the response. It does not print the key. Run it in one shell.

```bash
export CODE='paste-the-code-here'
export SECRET_DIR='/absolute/path/outside/the/clone'
mkdir -p "$SECRET_DIR"
curl -sS -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  -o "$SECRET_DIR/manifest-conversion.json" \
  "https://api.github.com/app-manifests/${CODE}/conversions"
python3 - <<'PY'
import json, os, pathlib, sys
secret_dir = pathlib.Path(os.environ["SECRET_DIR"])
payload = json.loads((secret_dir / "manifest-conversion.json").read_text())
if "pem" not in payload:
    print(payload.get("message", "conversion failed"))
    sys.exit(1)
pem = payload["pem"]
if not pem.endswith("\n"):
    pem += "\n"
key = secret_dir / "maintainer.pem"
key.write_text(pem)
key.chmod(0o600)
app_id = secret_dir / "app-id"
app_id.write_text(str(payload["id"]) + "\n")
app_id.chmod(0o600)
(secret_dir / "manifest-conversion.json").unlink()
print("stored pem and app id; conversion response deleted")
PY
```

The conversion response also holds a client secret and a webhook secret. They are deleted with that file. This app does not use OAuth or webhooks. If the exchange was lost, open the app's settings and generate one private key there, store that file the same way, and delete the download. Keep a single key.

4. Install on this repository only. On the app's settings page, choose Install, account `<org>`, and only the repository `<repo>`. If the screen offers every repository, switch it to selected repositories and select `<repo>` alone. Do not install this app on any fleet repository: GitHub Apps enforce one permission ceiling across every repository where an app is installed, so adding a fleet repository here would grant this app write access to that fleet repository.
5. Store the installation id in the same secret directory. It is the number in the installation URL after GitHub creates the installation. Store it as `INSTALLATION_ID`. Store the app id from `app-id` as `APP_ID`. Point `APP_PRIVATE_KEY_FILE` at `maintainer.pem`. Set `OWNER` to `<org>` and `REPO` to `<repo>`. All of these stay in the maintainer's own runtime. None of them go into this repository, an issue, or a pull request.

## 3. Verify least privilege

Run the token helper from [GitHub App setup](github-app-setup.md), with the runtime environment above and the working directory set so the key is outside it:

```bash
node token.mjs
```

A good run prints `token-ok` and then `revoked`, and exits 0. That means the default token was contents read, issues write, and pull requests write, it could see exactly one repository, and it was revoked. The helper does not print the token.

Then open the app's permissions settings and confirm the ceiling:

- Contents: Read and write
- Issues: Read and write
- Pull requests: Read and write
- Metadata: Read-only
- Administration, Secrets, Variables, Workflows, and Actions: no access
- Webhook: inactive, still the example.com placeholder

Do not add a permission to make a later job pass. Recreate the app from the manifest if the ceiling is wider than the table.

Suspending this app, or deleting its key, must leave every other maintainer's app working. Those apps use their own keys.

## 4. Optional: create a read-only fleet observer app

For organization-internal maintainers only. External contributors and community triagers do not receive fleet access.

Because GitHub Apps apply one permission ceiling across every installed repository, the primary write-capable app (`<maintainer-name>`) stays installed on `<org>/<repo>` only. When an organization-internal maintainer needs read-only access to explicitly approved internal or testbed fleet repositories, create a second GitHub App (`<maintainer-name>-fleet-ro`) from [fleet-readonly-app-manifest.json](fleet-readonly-app-manifest.json).

The manifest grants only:

| Permission | Level on the app |
|---|---|
| Contents | read |
| Metadata | read |

Every other repository permission (Issues, Pull requests, Administration, Secrets, Variables, Workflows, Actions) and every organization permission stays unset. `default_events` is empty, `public` is false, and `hook_attributes.active` is false with the placeholder `https://example.com/<maintainer-name>-fleet-ro/webhook`.

1. Follow sections 1 and 2 above using [fleet-readonly-app-manifest.json](fleet-readonly-app-manifest.json). Replace `<org>`, `<repo>`, and `<maintainer-name>` in a copy outside the clone.
2. Exchange the temporary code and store the resulting private key (for example `fleet-ro.pem`) and app id in `SECRET_DIR` outside the clone. Keep them separate from the primary app's key and never share keys across apps or maintainers.
3. Install the app under **Only select repositories** on explicitly approved internal or testbed fleet repositories (`<org>/<fleet-repo>`) only. Never choose **All repositories**, never select customer fleet repositories, and never select the platform repository `<org>/<repo>`.
4. Store the fleet app's `APP_ID`, `INSTALLATION_ID`, `APP_PRIVATE_KEY_FILE`, `ALLOWED_FLEET_REPOS` (comma-separated `<org>/<fleet-repo>` list), and `PLATFORM_REPO` (`<org>/<repo>`) in the maintainer's runtime secret store.
5. Verify least privilege with [`tools/maintainers/fleet-readonly-token.mjs`](../../tools/maintainers/fleet-readonly-token.mjs) from a working directory outside `SECRET_DIR`:

```bash
node tools/maintainers/fleet-readonly-token.mjs
```

A good run prints `fleet-readonly-token-ok ...` followed by `revoked` and exits 0. The verifier fails closed if `repository_selection` is not `selected`, if any write or extra permission is granted, if any visible repository is outside `ALLOWED_FLEET_REPOS`, or if `PLATFORM_REPO` is listed or visible. It revokes the token in `finally` and never prints the token, JWT, or private key.

Then open the fleet observer app's GitHub settings and confirm:

- Contents: Read-only
- Metadata: Read-only
- Issues, Pull requests, Administration, Secrets, Variables, Workflows, and Actions: no access
- Webhook: inactive, still the `example.com` placeholder
- Installation repository access: **Only select repositories**, matching `ALLOWED_FLEET_REPOS` with no customer fleet repositories and no platform repository
