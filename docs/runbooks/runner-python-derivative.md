# Signed per-repository `runner-python` derivative image

The opt-in `python-chromium` runner profile (`#2606`, `#2633`) ships the signed `runner-python` image: Debian Bookworm `python3` (3.11), `pytest`, and system Chromium at `/usr/bin/chromium`. That image does not include Python 3.12+, Playwright, application packages, or a PDF parser. `VERIFY` refuses `pip` / `pip3` (`services/runner/src/verify-commands.mjs`), and the Job template mounts no dependency volume (`charts/axle-hub/templates/_helpers.tpl` `axle-hub.runnerPythonChromiumJob`).

The supported path is a **signed derivative image** built `FROM` the signed `runner-python` digest, locked to **one** opted-in repository's hash-pinned requirements, and pinned by `@sha256:` on the hub-wide `runners.profiles.pythonChromium.image` field. This recipe covers one such repository per hub. Supporting several opted-in repositories with different lockfiles needs a platform change: the chart renders one `pythonChromium` image, and Control API copies that image for every `runnerProfile: python-chromium` Job. Do not add a platform dependency layer in the chart or the Control API, and do not install packages at Job runtime.

All examples use placeholder identifiers (`alpha`, `example-org`, `example.com`, `registry.example.com`). Never place tenant slugs, hostnames, customer project IDs, secrets, or signing private keys in this repository.

Commissioning of the profile itself stays in [Spoke App Engineering](spoke-app-engineering.md). The signed base digest is the `runner-python` entry of a verified release manifest (`#2763`).

## What the base image already provides

From `services/runner-python/Dockerfile` and the chart Job template:

| Item | Value |
|---|---|
| User | `USER 1000:1000` |
| Workdir | `/work` (`HOME=/tmp`) |
| System Python | Debian `python3` / `python-is-python3` (Bookworm 3.11) plus `python3-venv` and `python3-pytest` |
| Browser binary | `/usr/bin/chromium` (`chromium` package) |
| Image env | `CHROMIUM_BIN`, `CHROME_BIN`, and `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` = `/usr/bin/chromium` |
| Chart env (same paths) | `charts/axle-hub/templates/_helpers.tpl` sets those three variables again on `job-python-chromium.json` |
| Root filesystem | Job `readOnlyRootFilesystem: true`; writable mounts are `/work`, `/tmp`, and memory-backed `/dev/shm` |
| Network installs during `VERIFY` | Refused. Allowed Python steps are `python[3] <script.py>`, `python[3] -m unittest`, and `[python[3] -m] pytest` |

A derivative keeps that contract. It adds an isolated CPython 3.12+ on `PATH` and a hash-locked virtualenv. It reuses `/usr/bin/chromium`. It does not download Playwright's bundled browser.

## 1. Resolve and verify the signed base digest

Read `runner-python` from a verified release manifest (`#2763`). A floating tag is not a pin.

Public distribution (anonymous pull). `oras pull` writes `release.json` the same way [Azure foundation](azure-foundation.md) reads a release:

```bash
# Replace <version> with an immutable release (vX.Y.Z) or, before cut-over, the
# exact digest-named main build the installation is allowed to adopt.
oras pull ghcr.io/brightwire-ai/axle/public-releases:<version>
jq -r '.images[] | select(.name == "runner-python") | .digest' release.json
# Expect exactly one sha256:<64 hex> line. Zero or two lines means stop (#2763).
```

After a customer import, the same digest lives under the installation registry (`tools/release/import-release.sh` copies to `<registry>/axle/runner-python`). Admission on a customer fleet admits only that registry (`docs/architecture/release-and-deploy.md`).

Verify the Axle signature and SLSA provenance with the committed public key (`keys/README.md`). The publish job attests with `cosign attest --type slsaprovenance1` and verifies with `cosign verify-attestation --type slsaprovenance1` (`.github/workflows/build-images.yml`). Customer import uses the same selector for every image (`tools/release/import-release.sh`, `att=slsaprovenance1`). Cosign 3.1.5, the release installed by `sigstore/cosign-installer` v4.1.4 in those workflows, documents `--type` as `slsaprovenance|slsaprovenance02|slsaprovenance1|…` or a predicate URI. `slsaprovenance` is the older SLSA predicate; it is not the selector this pipeline emits.

```bash
BASE_DIGEST=sha256:<runner-python-digest>
# Public registry, or the installation copy after import:
BASE_REF=ghcr.io/brightwire-ai/axle/runner-python@${BASE_DIGEST}
# BASE_REF=registry.example.com/axle/runner-python@${BASE_DIGEST}

cosign verify --key keys/brightwire-release.pub "${BASE_REF}" >/dev/null
cosign verify-attestation --key keys/brightwire-release.pub --type slsaprovenance1 "${BASE_REF}" >/dev/null
echo "runner-python base signature ok"
```

Stop if the manifest does not name exactly one `runner-python` digest, or if either verify command fails.

## 2. Hash-lock the repository's Python requirements

Keep the lockfile in the application repository, not in `brightwire-ai/axle`. Include runtime, test, PDF, and Playwright packages. Pin every transitive dependency. `pip install --require-hashes` refuses a line that has no `--hash=sha256:…`.

Example `requirements.in` (versions are illustrations; pin the versions that repository actually uses):

```
playwright==1.49.1
pytest==8.3.4
pypdf==5.1.0
```

Generate `requirements.lock` with hashes, using the same CPython 3.12 pin the derivative will copy (`services/memory-archive/build.yaml`):

```bash
PY_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

docker run --rm -v "$PWD":/work -w /work "${PY_IMAGE}" \
  bash -lc 'pip install --disable-pip-version-check --no-cache-dir pip-tools==7.4.1 \
    && pip-compile --generate-hashes --allow-unsafe --output-file requirements.lock requirements.in'
```

Commit `requirements.lock`. Rebuild the lock whenever a direct pin changes. Do not run `pip install` without `--require-hashes` in the image build.

## 3. Build the derivative

The derivative is a two-stage Dockerfile next to that lockfile. Stage 1 is the digest-pinned CPython 3.12 image already used by this repository. Stage 2 is the signed `runner-python` digest from step 1. CPython 3.12 is copied to `/opt/cpython-3.12` so it does not replace Node under `/usr/local` and does not replace Debian `/usr/bin/python3`. A virtualenv at `/opt/runner-venv` is prepended to `PATH`, so `VERIFY` still invokes `python3` and gets 3.12 with the locked packages.

`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` keeps Playwright from fetching its own Chromium. Runtime Chromium stays `/usr/bin/chromium`.

```dockerfile
# syntax=docker/dockerfile:1
# Per-repository derivative of the signed axle runner-python image.
# Build from the application repository that owns requirements.lock.

ARG PY_IMAGE=python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64
ARG RUNNER_PYTHON_IMAGE=ghcr.io/brightwire-ai/axle/runner-python@sha256:<runner-python-digest>

FROM ${PY_IMAGE} AS cpython

FROM ${RUNNER_PYTHON_IMAGE}
USER root

# Isolated CPython 3.12 from the pinned slim image. Node stays in /usr/local.
COPY --from=cpython /usr/local/bin/python3.12 /opt/cpython-3.12/bin/python3.12
COPY --from=cpython /usr/local/lib/libpython3.12.so.1.0 /opt/cpython-3.12/lib/libpython3.12.so.1.0
COPY --from=cpython /usr/local/lib/python3.12 /opt/cpython-3.12/lib/python3.12

COPY requirements.lock /tmp/requirements.lock

ENV LD_LIBRARY_PATH=/opt/cpython-3.12/lib \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1

RUN set -eux; \
    /opt/cpython-3.12/bin/python3.12 -c 'import sys; assert sys.version_info >= (3, 12), sys.version'; \
    /opt/cpython-3.12/bin/python3.12 -m venv /opt/runner-venv; \
    /opt/runner-venv/bin/pip install --require-hashes -r /tmp/requirements.lock; \
    /opt/runner-venv/bin/python -c 'import sys, playwright, pytest, pypdf; assert sys.version_info >= (3, 12), sys.version'; \
    rm -f /tmp/requirements.lock; \
    find /opt/cpython-3.12 /opt/runner-venv -name __pycache__ -type d -prune -exec rm -rf {} +; \
    chmod -R a-w,a+rX /opt/cpython-3.12 /opt/runner-venv; \
    test -x /usr/bin/chromium; \
    /usr/bin/chromium --version

ENV PATH="/opt/runner-venv/bin:${PATH}" \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
    CHROMIUM_BIN=/usr/bin/chromium \
    CHROME_BIN=/usr/bin/chromium \
    PYTHONDONTWRITEBYTECODE=1

USER 1000:1000
```

If `pip install --require-hashes` reports a missing hash, regenerate the lock so every transitive package is named; do not drop `--require-hashes`.

If `python3.12 -m venv` fails because a shared library is missing, install the matching Bookworm runtime library in this build stage only (`libssl3`, `libffi8`, and the other libraries `ldd /opt/cpython-3.12/bin/python3.12` names). Do not leave `apt` caches or a compiler toolchain in the final image.

Build (network is allowed at **build** time only):

```bash
docker build \
  --build-arg RUNNER_PYTHON_IMAGE="${BASE_REF}" \
  -t registry.example.com/axle/runner-python-alpha-app:build \
  -f Dockerfile.runner-python \
  .
```

Confirm the interpreter and browser before pushing:

```bash
docker run --rm --network none --user 1000:1000 --read-only \
  --tmpfs /tmp --tmpfs /work --tmpfs /dev/shm \
  --entrypoint python3 \
  registry.example.com/axle/runner-python-alpha-app:build \
  -c 'import sys; assert sys.version_info >= (3, 12); import playwright, pytest, pypdf; print(sys.version.split()[0])'
```

## 4. Push, sign, and pin by digest

Push to the installation registry (the registry admission already allows). Record the immutable digest. A tag is not a pin.

```bash
docker push registry.example.com/axle/runner-python-alpha-app:build
DERIV_DIGEST=$(docker inspect --format '{{index .RepoDigests 0}}' registry.example.com/axle/runner-python-alpha-app:build)
# docker inspect prints registry.example.com/axle/runner-python-alpha-app@sha256:...
DERIV_REF=${DERIV_DIGEST}
echo "${DERIV_REF}"
```

Sign the digest with the installation's cosign key. Axle platform images are signed with the release key (`AXLE_COSIGN_KEY`, verify with `keys/brightwire-release.pub`). A per-repository derivative is **not** an Axle release artifact: sign it with the installation key the hub already uses for customer-built images, and keep the private key out of git, the fleet values, and this runbook.

```bash
# Installation signing key (KMS URI or local key reference). Never commit the private key.
cosign sign --yes --key <installation-cosign-key> "${DERIV_REF}"
cosign verify --key <installation-cosign-pub> "${DERIV_REF}" >/dev/null
echo "derivative signature ok"
```

Pin that digest in the installation fleet repository (`hub/values.yaml`). The chart field that selects the Job image is **`runners.profiles.pythonChromium.image`**. Helm fails the render unless the value matches `@sha256:` plus 64 hex characters (`charts/axle-hub/templates/_helpers.tpl`). `charts/axle-platform` admission likewise rejects a runner image that is not digest-pinned.

The repository opts into that profile with **`runnerProfile: python-chromium`**. For a tenant app repository the field is on the `runners.tenantContentRepos.<slug>` list entry. For a hub `runners.repoPolicies` entry the Control API reads the same `runnerProfile` key (`services/control-api/src/runners.js`). Callers cannot pass `runnerProfile` or `image` on the HTTP dispatch body. Control API copies `job-python-chromium.json` and never changes the image (`charts/axle-hub/templates/runners/configmap-job-template.yaml`).

```yaml
runners:
  enabled: true
  image: registry.example.com/axle/runner@sha256:<runner-digest>

  profiles:
    pythonChromium:
      enabled: true
      # Signed per-repository derivative, not the stock runner-python digest,
      # when that repository needs Python 3.12+ and locked Playwright packages.
      image: registry.example.com/axle/runner-python-alpha-app@sha256:<derivative-digest>
      shmSizeLimit: 256Mi

  tenantContentRepos:
    alpha:
      - repo: example-org/alpha-content
        paths: ["wiki/**", "site/**"]
        ops: [write, replace]
      - repo: example-org/alpha-app
        paths: ["src/**", "tests/**"]
        ops: [write, replace]
        sourcePaths: ["src/**", "tests/**", "README.md", "pyproject.toml"]
        runnerProfile: python-chromium
```

This recipe is scoped to **one** opted-in repository per hub. The chart renders one `runners.profiles.pythonChromium.image`. Every repository whose policy sets `runnerProfile: python-chromium` receives that same digest. Build the derivative from that one repository's lockfile, set `runnerProfile: python-chromium` only on that repository, and leave every other repository on the default `runner` image.

A second repository that needs a different lockfile cannot select its own derivative with the current chart or Control API. That needs a platform change (a per-repository image field, or an equivalent selector). Do not point a second `python-chromium` repository at this hub pin and expect isolation.

Roll the pin through a reviewed fleet pull request. Reverting that pull request is the rollback.

## 5. Synthetic browser verification

Run this against the **pinned digest**, with the same isolation the Job uses: uid 1000, read-only root, no network, writable `/tmp`, `/work`, and `/dev/shm`. The check imports every locked direct dependency, including the PDF parser and the repository's application packages, launches Chromium through Playwright at `/usr/bin/chromium`, opens a local fixture, and fails if a package is missing.

Keep the import list in the application repository as `tests/derivative_imports.py`. Add one import (or equivalent assertion) for each direct package in `requirements.in`, including application modules the suite needs. The example lock above requires at least:

```python
# tests/derivative_imports.py — owned by the opted-in repository.
import pytest  # noqa: F401
import pypdf  # noqa: F401
from playwright.sync_api import sync_playwright  # noqa: F401
# Also import the application packages this repository locked, for example:
# import alpha_app  # noqa: F401
```

```bash
docker run --rm --network none --user 1000:1000 --read-only \
  --tmpfs /tmp --tmpfs /work --tmpfs /dev/shm \
  -e PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
  -e PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
  -e CHROMIUM_BIN=/usr/bin/chromium \
  -v "$PWD/tests/derivative_imports.py:/tmp/derivative_imports.py:ro" \
  --entrypoint python3 \
  "${DERIV_REF}" \
  -c '
import os, sys
from pathlib import Path
assert sys.version_info >= (3, 12), sys.version
import runpy
runpy.run_path("/tmp/derivative_imports.py")
from playwright.sync_api import sync_playwright

fixture = Path("/tmp/synthetic.html")
fixture.write_text("<!doctype html><title>synthetic</title><h1>synthetic-ok</h1>", encoding="utf-8")
exe = os.environ["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"]
assert exe == "/usr/bin/chromium", exe
assert Path(exe).is_file(), exe

with sync_playwright() as p:
    browser = p.chromium.launch(
        executable_path=exe,
        headless=True,
        args=["--no-sandbox", "--disable-gpu"],
    )
    page = browser.new_page()
    page.goto(fixture.as_uri())
    text = page.locator("h1").inner_text()
    browser.close()

assert text == "synthetic-ok", text
print("derivative-playwright ok")
'
```

Pass: stdout contains `derivative-playwright ok` and the container exits 0.

Fail closed: omit `pypdf`, Playwright, or an application package from a throw-away rebuild, or run the same snippet on the stock `runner-python` digest. The import in `tests/derivative_imports.py` must fail. A Job whose `tests/verify.py` imports a missing package must exit non-zero; the runner then refuses to open the pull request.

On the hub, dispatch a synthetic card whose `## VERIFY` line is `python tests/verify.py` (fixture data only). Confirm the Job uses `job-python-chromium.json`, the container image is the derivative digest, and `result.verify` is bound to `headSha` ([Spoke App Engineering](spoke-app-engineering.md) section 5).

## 6. Security boundaries

- **Non-root.** The derivative ends as `USER 1000:1000`. The Job sets `runAsNonRoot: true`, `runAsUser: 1000`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, and `automountServiceAccountToken: false`.
- **Read-only root.** Packages live in the image under `/opt/cpython-3.12` and `/opt/runner-venv`. The Job does not mount a dependency volume. `/work`, `/tmp`, and `/dev/shm` stay emptyDir.
- **No runtime installs.** `VERIFY` refuses `pip`, `pip3`, `python -m pip`, and `python -c`. Do not add a setup step that installs from the network or from an unlocked requirements file when the Job starts.
- **Digest pins.** `FROM` the signed `runner-python` digest. Pin CPython with the `python:3.12-slim-bookworm@sha256:…` digest above. Pin the derivative in `runners.profiles.pythonChromium.image` as `@sha256:`. Do not pin `:latest`, a moving tag, or an unsigned rebuild of an unverified base.
- **Signatures.** Verify the Axle base with `keys/brightwire-release.pub` before `FROM`. Sign the derivative digest with the installation cosign key and verify that signature before the fleet pull request.
- **One opted-in repository per hub.** One lockfile, one derivative, one repository with `runnerProfile: python-chromium`. Default content jobs stay on `runners.image`. A repository whose policy omits `runnerProfile` (or sets `default`) never receives this image. Several opted-in repositories with different lockfiles need a platform change; the current hub-wide `pythonChromium.image` cannot isolate them.
- **Browser.** Reuse `/usr/bin/chromium` from the base image. Keep `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`. Do not ship a second Chromium download inside the derivative.
- **No extra credentials.** The derivative carries no GitHub token, registry password, or tenant material. The runner still receives the claim token at runtime only.

## Related paths

| Path | Role |
|---|---|
| `services/runner-python/Dockerfile` | Signed base image; Chromium at `/usr/bin/chromium` |
| `services/runner-python/build.yaml` | Base image smoke (non-root, `python3 -m pytest`, Chromium dump-dom) |
| `charts/axle-hub/values.yaml` | `runners.profiles.pythonChromium.image`, `runnerProfile` |
| `charts/axle-hub/templates/_helpers.tpl` | Digest check and `job-python-chromium.json` env |
| `services/control-api/src/runners.js` | Hub-policy `runnerProfile`; template load; callers cannot set the image |
| `services/runner/src/verify-commands.mjs` | Allowed `VERIFY` grammar; `pip` refused |
| `keys/brightwire-release.pub` | Cosign public key for Axle release artifacts |
| [Spoke App Engineering](spoke-app-engineering.md) | Profile commissioning |
| `#2763` | Signed release must name one `runner-python` digest |
| `#2764` | This dependency path |
