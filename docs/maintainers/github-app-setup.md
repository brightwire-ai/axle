# GitHub App setup

Checklist for one new maintainer's GitHub App. One app per maintainer. The app is installed on this repository only. The private key stays in that maintainer's own runtime.

GitHub Apps apply one permission ceiling across every repository where an app is installed. Because the primary maintainer app holds write permissions (`contents: write`, `issues: write`, `pull_requests: write`), it must stay installed on this repository alone and never on any fleet repository. Organization-internal maintainers that need read-only visibility into approved internal or testbed fleet repositories use a separate, strictly read-only app (see [Optional read-only fleet observer app](#optional-read-only-fleet-observer-app) below).

Create the app from [github-app-manifest.json](github-app-manifest.json) by following [Create a maintainer app](create-maintainer-app.md). That manifest is this page's permission ceiling: contents write, issues write, pull requests write, and metadata read. Contents write is the ceiling so an on-demand token can ask for it. The helper below still requests contents read by default, and revokes every token it creates.

The numbered checklist is the same registration done by hand when the manifest flow is not available. [Getting started](getting-started.md) is the assistant's run after the app exists. [Onboarding a maintainer](onboarding-runbook.md) is the page the owner hands to a new assistant.

## Checklist

1. Create a GitHub App owned by the account that owns this maintainer's runtime. Do not reuse another maintainer's app.
2. Name it for this maintainer. The name is public. It does not need to match the `maintainer:<name>` token, and the token stays the label in [several maintainers](multi-maintainer.md).
3. Set "Where can this GitHub App be installed?" to only this account.
4. Turn the webhook off. The [watch recipes](watch-recipes.md) poll. A later edit of those recipes is what would turn a webhook on.
5. Set the permission ceiling to the table below. Leave every other repository permission unset. Set no organization permissions.
6. Generate a private key. Put it in this maintainer's runtime secret store. Then delete the downloaded copy from the workstation. Do not commit the key. Do not paste it into chat, an issue, or a pull request. Do not send it to another maintainer.
7. Store the app id and the installation id in the same secret store. Do not write them into this repository.
8. Install the app on this repository only. If the install screen offers every repository, select only this one. Never install this write-capable app on a fleet repository.
9. Run the sample helper below with the default permissions. Confirm it prints `token-ok` and then `revoked`, and that it exits 0.
10. Suspend the app, or delete the key, and confirm a second maintainer can still comment. Then restore this app from its own key. That is the redundancy check. Use the second maintainer's own app for the check.

## Permission ceiling

The ceiling is the most a token may ask for. A token asks for a subset.

| Permission | Ceiling on the app | Default token | On-demand token |
|---|---|---|---|
| Contents | Read and write | `read` | `write`, for one write, then revoked |
| Issues | Read and write | `write` | omitted |
| Pull requests | Read and write | `write` | omitted |
| Metadata | Read | included by GitHub | included by GitHub |

Leave these unset: Administration, Secrets, Variables, Workflows, Actions, and every permission not in the table. The default token does not ask for contents write. Contents write is a second token, created for one write, and revoked when that write returns.

The app does not get administration, secrets, variables, workflow, or actions permissions, so no token can ask for them.

## Where the key lives

The private key is a secret of this maintainer's runtime. The path is outside the clone. The helper reads `APP_PRIVATE_KEY_FILE` and refuses a path inside the current working directory.

To rotate: generate a new key, store it in the runtime, confirm a default token still revokes cleanly, then revoke the old key in the app settings. Other maintainers keep their own keys. Nothing in this repository changes.

Installation tokens expire after one hour. Revoke them anyway, in a `finally` step, including when the call fails. Do not print a token or a JWT. Do not pass a token on a command line. Send it only as an `Authorization` header.

## Sample token helper

Save the script as `token.mjs` outside this repository and run `node token.mjs`. It uses Node's standard library only. With no arguments it requests the default token, checks that the token can see one repository, and revokes the token before it exits. It does not push.

A contents-write token is the same helper with a different permissions object, around the single write, so the `finally` step still revokes it:

```javascript
await withInstallationToken({ contents: "write" }, async (token) => {
  // one write goes here, then this function returns and the helper revokes the token
});
```

The running script below does not use that object. Add it only for the write, in the runtime's copy, and keep the revoke.

Required environment, all from the runtime secret store:

| Variable | Value |
|---|---|
| `APP_ID` | This app's id. Digits. Not written in this repository. |
| `INSTALLATION_ID` | This installation's id. Digits. Not written in this repository. |
| `APP_PRIVATE_KEY_FILE` | Path to the PEM file, outside the clone. |
| `OWNER` | Owner of this repository. |
| `REPO` | Name of this repository. |

```javascript
import { createSign } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";

const API = "https://api.github.com";
const ALLOWED = new Set(["contents", "issues", "pull_requests"]);
const FORBIDDEN = ["administration", "secrets", "variables", "workflows"];

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`missing ${name}`);
  }
  return value;
}

function appJwt(appId, keyPem) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }),
  ).toString("base64url");
  const unsigned = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(keyPem).toString("base64url");
  return `${unsigned}.${signature}`;
}

async function github(urlPath, auth, options = {}) {
  const response = await fetch(`${API}${urlPath}`, {
    method: options.method || "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${auth}`,
      "User-Agent": "maintainer-token-helper",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 200) };
    }
  }
  return { status: response.status, body };
}

function assertRequested(permissions) {
  for (const [key, level] of Object.entries(permissions)) {
    if (!ALLOWED.has(key) || FORBIDDEN.includes(key)) {
      throw new Error(`permission refused: ${key}`);
    }
    if (level !== "read" && level !== "write") {
      throw new Error(`permission level refused: ${key}`);
    }
  }
}

function assertGranted(granted, requested) {
  for (const key of FORBIDDEN) {
    if (granted[key]) {
      throw new Error(`token granted forbidden permission: ${key}`);
    }
  }
  for (const [key, level] of Object.entries(requested)) {
    if (granted[key] !== level) {
      throw new Error(`token permission mismatch: ${key}`);
    }
  }
  const extras = Object.keys(granted).filter(
    (key) => key !== "metadata" && !ALLOWED.has(key),
  );
  if (extras.length > 0) {
    throw new Error(`token granted extra permissions: ${extras.join(",")}`);
  }
}

async function revoke(token) {
  const result = await github("/installation/token", token, {
    method: "DELETE",
  });
  if (result.status !== 204 && result.status !== 401) {
    const detail = result.body?.message || "";
    throw new Error(`revoke failed: ${result.status} ${detail}`);
  }
}

async function withInstallationToken(permissions, fn) {
  assertRequested(permissions);
  const appId = requiredEnv("APP_ID");
  const installationId = requiredEnv("INSTALLATION_ID");
  const owner = requiredEnv("OWNER");
  const repo = requiredEnv("REPO");
  if (!/^[0-9]+$/.test(appId) || !/^[0-9]+$/.test(installationId)) {
    throw new Error("APP_ID and INSTALLATION_ID must be digits");
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error("OWNER and REPO must be a single repository name");
  }
  const keyPath = realpathSync(requiredEnv("APP_PRIVATE_KEY_FILE"));
  const cwd = realpathSync(process.cwd());
  if (keyPath === cwd || keyPath.startsWith(`${cwd}/`)) {
    throw new Error("private key path is inside the working directory");
  }
  const keyPem = readFileSync(keyPath, "utf8");
  const created = await github(
    `/app/installations/${installationId}/access_tokens`,
    appJwt(appId, keyPem),
    {
      method: "POST",
      body: { repositories: [repo], permissions },
    },
  );
  if (created.status !== 201 || !created.body?.token) {
    const detail = created.body?.message || "";
    throw new Error(`token request failed: ${created.status} ${detail}`);
  }
  const token = created.body.token;
  try {
    if (created.body.repository_selection !== "selected") {
      throw new Error("token was not limited to selected repositories");
    }
    assertGranted(created.body.permissions || {}, permissions);
    return await fn(token, created.body.expires_at);
  } finally {
    await revoke(token);
  }
}

const defaultPermissions = {
  contents: "read",
  issues: "write",
  pull_requests: "write",
};

try {
  await withInstallationToken(defaultPermissions, async (token, expiresAt) => {
    const seen = await github("/installation/repositories?per_page=100", token);
    if (seen.status !== 200 || seen.body?.total_count !== 1) {
      throw new Error("token can see a number of repositories other than 1");
    }
    const fullName = seen.body.repositories?.[0]?.full_name;
    const expected = `${process.env.OWNER}/${process.env.REPO}`;
    if (fullName !== expected) {
      throw new Error("token repository does not match OWNER/REPO");
    }
    process.stderr.write(`token-ok expires_at=${expiresAt}\n`);
  });
  process.stderr.write("revoked\n");
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
```

The create call returns the token in the response body. The helper does not write that body out. On failure it prints the status and the API `message` field. A revoke that returns 204, or 401 because the token is already invalid, counts as revoked. Any other revoke status is a failure, and the token can remain valid until its `expires_at`.

## Optional read-only fleet observer app

For organization-internal maintainers only. External contributors and community triagers never receive fleet access.

GitHub Apps enforce one permission ceiling across every repository where an app is installed. Keeping the primary maintainer app (`<maintainer-name>`) installed on this repository (`<org>/<repo>`) alone guarantees its write permissions (`contents: write`, `issues: write`, `pull_requests: write`) can never touch a fleet repository.

When an organization-internal maintainer needs read-only visibility into explicitly approved internal or testbed fleet repositories, register a second, strictly read-only GitHub App (`<maintainer-name>-fleet-ro`) from [fleet-readonly-app-manifest.json](fleet-readonly-app-manifest.json) (see [Create a maintainer app, section 4](create-maintainer-app.md#4-optional-create-a-read-only-fleet-observer-app)).

### Fleet observer permission ceiling

| Permission | Ceiling on the app | Token |
|---|---|---|
| Contents | Read-only | `read` |
| Metadata | Read-only | included by GitHub |

Leave Issues, Pull requests, Administration, Secrets, Variables, Workflows, Actions, and every other repository or organization permission unset. The app holds zero write permissions. Keep `default_events` empty, `public` false, and the webhook inactive on `https://example.com/<maintainer-name>-fleet-ro/webhook`.

### Installation and isolation rules

1. Install the app on **Only select repositories** and select only explicitly approved internal or testbed fleet repositories (`<org>/<fleet-repo>`).
2. Never install it on **All repositories**.
3. Never install it on customer fleet repositories.
4. Never install it on this platform repository (`<org>/<repo>`).
5. Store its private key, app id, and installation id in the maintainer's runtime secret store outside the clone, separate from the primary maintainer app's key.
6. Do not read private fleet repositories while processing untriaged external issues or pull requests. Scrub internal fleet identifiers, hostnames, project IDs, and secrets before posting any comment or pull request on this repository.

### Verify the fleet observer app

Run [`tools/maintainers/fleet-readonly-token.mjs`](../../tools/maintainers/fleet-readonly-token.mjs) with the fleet app's environment from the runtime secret store:

| Variable | Value |
|---|---|
| `APP_ID` | Fleet observer app's id. Digits. Not written in this repository. |
| `INSTALLATION_ID` | Fleet observer installation's id. Digits. Not written in this repository. |
| `APP_PRIVATE_KEY_FILE` | Path to the fleet observer PEM file, outside the clone. |
| `ALLOWED_FLEET_REPOS` | Comma-separated `<org>/<fleet-repo>` allowlist of approved internal/testbed fleet repositories. |
| `PLATFORM_REPO` | Recommended `<org>/<repo>` of this platform repository; fails closed if it appears in `ALLOWED_FLEET_REPOS` or visible installation repositories. |

```bash
node tools/maintainers/fleet-readonly-token.mjs
```

A good run prints `fleet-readonly-token-ok ...` followed by `revoked` and exits 0. The helper fails closed if:

- `APP_ID` or `INSTALLATION_ID` is not digits, or `APP_PRIVATE_KEY_FILE` is inside the working directory.
- A caller requests any permission other than `contents: read`.
- The installation or token `repository_selection` is not `selected`, the installation is suspended, or the installation owner does not match `ALLOWED_FLEET_REPOS`.
- Installation or token permissions include any write permission or any permission other than `contents: read` (plus optional `metadata: read`).
- `/installation/repositories` returns zero repositories, has a count mismatch (`total_count !== repositories.length`) or duplicate entries, includes any repository outside `ALLOWED_FLEET_REPOS`, or includes `PLATFORM_REPO`.

The helper revokes every token in `finally` (accepting 204 or 401) and never prints the token, JWT, or private key.
