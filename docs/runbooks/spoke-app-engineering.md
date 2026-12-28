# Spoke App Engineering & Reviewer Commissioning

This runbook documents how to enable governed source reads, complete paginated diffs, repository-scoped PR evidence lookup, isolated Python and Chromium verification (`python tests/verify.py`), and dual terminal report delivery to `main` for a spoke Engineering and Reviewer pair alongside an existing content repository.

All examples use placeholder identifiers (`alpha`, `example-org`, `example.com`). Never place tenant slugs, hostnames, or customer project IDs in this repository.

## 1. Infrastructure coordination & keeping existing flows intact

Coordinate every hub and spoke value change through the Hub Agent as reviewed fleet pull requests (`hub/values.yaml` and `spokes/<slug>/values.yaml`). Do not hand-edit live pods or reuse the write-capable maintainer App on a fleet repository.

Existing content and website authoring flows stay backward-compatible:

- Entry `0` of `runners.tenantContentRepos.<slug>` remains the tenant's content repository. Calling `GET /api/tenants/<slug>/source` without `?repo=` continues to resolve entry `0` with the default allowlist (`site/**`, `.github/CODEOWNERS`).
- Secondary/app entries (`index > 0`) are **default-deny** for source reads until `sourcePaths` is explicitly set on that entry.
- Existing `npm ci` / `npm test` `VERIFY` lines and the default `runner` image stay unchanged for every repository whose policy omits `runnerProfile` (or sets `runnerProfile: default`).

## 2. Required signed release artifacts

Pin every artifact by immutable digest (or signed OCI version) in the installation's fleet repository from a verified release manifest:

| Artifact | Purpose |
|---|---|
| `control-api` | Multi-repo `TenantSource`, `paginateRedactedDiff` (with 406 files fallback), `GET /api/tenants/:slug/pulls/:number{,/diff,/files,/checks}`, `POST /api/tenants/:slug/reviews`, stale-head rejection, dual terminal report hooks, and `runnerProfile` gating |
| `sidecar` | Loopback proxy allowlisting GET-only `pulls` alongside existing resources |
| `runner` | Updated `verify-commands.mjs` supporting safe Python verification steps |
| `runner-python` | Opt-in isolated image extending `runner` with Debian Bookworm `python3` (3.11), `python-is-python3`, `python3-venv`, `python3-pytest`, `chromium`, and core fonts (non-root, read-only root, no `ssh`). Python 3.12+, Playwright, and other locked application packages are **not** in this image; build a signed derivative for the one opted-in repository on that hub ([runner-python derivative](runner-python-derivative.md)) |
| `mcp-github` | `github_get_pull_diff` pagination (`page`, `offset`, `limit`) and `head_sha` guard |
| `axle-hub` chart | `runners.profiles.pythonChromium`, `runnerProfile`, and secondary-entry `sourcePaths` schema |
| `axle-spoke` chart | Default `sidecar.controlProxy.resources` including GET-only `pulls` |

## 3. Narrowly scoped GitHub App permissions

Install the Fleet App (and optional separate Reviewer App) only on the tenant's authorized content and app repositories.

| Permission | Fleet App | Reviewer App | Why it is required |
|---|---|---|---|
| `Metadata` | Read-only | Read-only | Required by GitHub for repository API calls |
| `Contents` | Read and write | Read-only | Runner branches/commits, `GET /api/tenants/:slug/source` at immutable 40-hex SHAs |
| `Pull requests` | Read and write | Read and write | Draft PRs, paginated diffs/files, reviews, stale-head checks |
| `Checks` | Read-only | Read-only | Structured check runs on `GET .../checks` and merge/review gates |
| `Commit statuses` | Read-only | Read-only | Commit status checks (including `axle/independent-review`) |
| `Actions` | Read-only | Read-only | Workflow run superseding detection in `commitChecks` |

When `Checks` or `Commit statuses` returns `401`/`403`, Control API fails closed with `state: "unavailable"`, `unavailable: "permission"`, `missing`, `missingPermissions` (exact GitHub App permission names), and `partialOutcomes` when one endpoint succeeded while the other was denied.

## 4. Fleet configuration

### Hub values (`hub/values.yaml`)

```yaml
runners:
  enabled: true
  # Standard runner image (existing content/website flows stay on this profile).
  image: registry.example.com/axle/runner@sha256:<runner-digest>

  # Opt-in isolated Python + Chromium verification profile.
  profiles:
    pythonChromium:
      enabled: true
      image: registry.example.com/axle/runner-python@sha256:<runner-python-digest>
      # When the opted-in repository needs Python 3.12+ and hash-locked Playwright
      # packages, pin the signed derivative digest instead:
      # image: registry.example.com/axle/runner-python-alpha-app@sha256:<derivative-digest>
      shmSizeLimit: 256Mi
      resources:
        requests:
          cpu: 500m
          memory: 1Gi
          ephemeral-storage: 1Gi
        limits:
          cpu: "2"
          memory: 2Gi
          ephemeral-storage: 4Gi

  tenantContentRepos:
    alpha:
      # Entry 0: existing content repository (website/wiki unchanged).
      - repo: example-org/alpha-content
        paths: ["wiki/**", "site/**", "content/**", "datasets/**", "dashboards/**"]
        ops: [write, replace]
        sourcePaths: ["site/**", "wiki/**", ".github/CODEOWNERS"]

      # Entry 1: governed app repository with explicit sourcePaths and python-chromium profile.
      - repo: example-org/alpha-app
        paths: ["src/**", "tests/**"]
        ops: [write, replace]
        sourcePaths:
          - "src/**"
          - "tests/**"
          - "README.md"
          - "pyproject.toml"
          - ".github/CODEOWNERS"
        runnerProfile: python-chromium
```

Security invariants enforced by Control API and `charts/axle-hub`:

- `sourcePaths` on secondary/app repositories rejects `.github/**` (except exact `.github/CODEOWNERS`), `.git/**`, dotfiles (`.env*`, `.ssh/**`), secret directories (`secrets/`, `credentials/`, `keys/`), and bare wildcards (`*`, `**`, `*.py`).
- `runnerProfile` is strictly hub-policy-controlled; callers cannot pass `runnerProfile` or `image` on HTTP dispatch bodies.
- Any `VERIFY` line invoking Python (`python tests/verify.py`, `python3 -m unittest`, `pytest`) fails closed with HTTP `400` before a Job exists unless the repository policy sets `runnerProfile: python-chromium`.
- The `job-python-chromium.json` template keeps `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false`, egress proxy allowlisting, and mounts a bounded memory-backed `/dev/shm` `emptyDir`.
- Stock `runner-python` does not install application, PDF, or Playwright packages, and `VERIFY` refuses `pip`. Prepare those packages only by building, signing, and digest-pinning a derivative of the signed `runner-python` base for the **one** repository on that hub that sets `runnerProfile: python-chromium` ([runner-python derivative](runner-python-derivative.md), `#2764`). Several opted-in repositories with different lockfiles need a platform change.

### Spoke values (`spokes/alpha/values.yaml`)

If the spoke overrides `sidecar.controlProxy.resources` explicitly, ensure `pulls` is included (it is GET-only in the sidecar proxy; `POST`/`PATCH`/`DELETE` return `403`):

```yaml
sidecar:
  controlProxy:
    enabled: true
    resources:
      - runners
      - reviews
      - requests
      - spend
      - site-review
      - source
      - site-render
      - specialists
      - render
      - hub-issue
      - hub-repo
      - web
      - builds
      - dashboards
      - datasets
      - pulls
```

No shared credentials, general shell access, production data, deployment rights, or extra engineering persona are required.

## 5. Synthetic commissioning drill

Run this drill on synthetic fixtures before using the workflow for real maintenance cards:

1. **Pinned source reads (both repositories, isolation verified):**
   - `GET /api/tenants/alpha/source?path=site/pages/index.astro` -> `200`, resolves `example-org/alpha-content`.
   - `GET /api/tenants/alpha/source?repo=example-org/alpha-app&path=src/app.py&ref=<40-hex-sha>` -> `200`, exact commit SHA and blob ID.
   - `GET /api/tenants/alpha/source?repo=example-org/alpha-app&path=.github/workflows/ci.yml` -> `403`.
   - `GET /api/tenants/alpha/source?repo=example-org/other-repo&path=src/app.py` -> `403`.
2. **Draft PR with isolated Python + Chromium verification:**
   - Dispatch a synthetic card targeting `example-org/alpha-app` with `## VERIFY` line `python tests/verify.py` (synthetic fixture data only).
   - Confirm the Job uses `job-python-chromium.json` and fails closed if `tests/verify.py` exits non-zero.
   - If `tests/verify.py` imports Playwright or other locked packages, confirm `runners.profiles.pythonChromium.image` is the signed derivative digest and run the synthetic browser check in [runner-python derivative](runner-python-derivative.md) section 5, including `tests/derivative_imports.py` for `pypdf` and the repository's application packages.
   - Confirm the runner opens a draft PR and records `result.verify` bound to `headSha`.
3. **Repository/PR/head lookup, complete paginated diffs, and checks:**
   - `GET /api/tenants/alpha/pulls/<prNumber>?repo=example-org/alpha-app&headSha=<40-hex-sha>` -> returns live PR state (`open`/`closed`/`merged`), `reviewStatus` (`present`/`stale`/`missing`), `verifyEvidence`, and `checks`.
   - Test a merged or externally created PR with no `reviews` row -> returns `200` with `reviewStatus: "missing"` (never conflates `prNumber` with `review.id`).
   - Page through `GET /api/tenants/alpha/pulls/<prNumber>/diff?repo=example-org/alpha-app&page=1&limit=102400` using `nextOffset` until `hasNext: false` (`paginationComplete: true`), then confirm `complete: true`; `complete: false` on the last page means the diff hit the size cap or left out the files in `omittedFiles`, such as binary files. Offsets and byte counts are UTF-8 bytes (`cursorUnit: "utf8-bytes"`) and a page never splits a character (or use `github_get_pull_diff` with `offset`/`limit`/`head_sha`).
   - Confirm `GET /api/tenants/alpha/pulls/<prNumber>/checks?repo=example-org/alpha-app` returns `state: "passing"` (or explicit `unavailable: "permission"` with `missingPermissions` if a GitHub App grant is still missing).
4. **Independent review and stale-head rejection:**
   - For an external open PR without a review row, create one via `POST /api/tenants/alpha/reviews` with `{"repo":"example-org/alpha-app","prNumber":<n>,"headSha":"<sha>"}`.
   - Post the independent review on that exact head via `POST /api/tenants/alpha/reviews/<reviewId>/decision` including `headSha`.
   - Push a new commit to the branch and confirm that lookups with the old `headSha` return `409`, `verifyEvidence.status` flips to `"stale"`, `reviewStatus` flips to `"stale"`, and `approve` / `request_changes` / explicit-`headSha` decisions return `409`.
5. **Dual terminal report delivery to `main`:**
   - Confirm the Engineering runner completion triggers the follow-up notification to `main`.
   - Confirm posting the Reviewer decision triggers the review follow-up notification to `main` (deduplicated if the GitHub review webhook also arrives).
