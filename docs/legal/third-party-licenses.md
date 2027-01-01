# Third-party licenses

Audit date: 2026-12-07. The repository license is Apache-2.0 (`LICENSE`,
decided 2026-12-05). This report lists dependencies whose license is
non-permissive or not in the permissive set. Casey recorded the decisions
below on 2026-12-07. Follow-up code changes are linked; they are not done
in this report.

Permissive here means the SPDX ids allow-listed in `ci/license_audit.py`
(MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, and the other ids in
`PERMISSIVE`). An `OR` expression that still offers one of those ids is
recorded as `dual-permissive` so the copyleft side is visible.

## What was read

- Every `package-lock.json` license field (npm already stores it). No
  packages were installed for that scan.
- Python direct requirements, then each package's PyPI `requires_dist`, on
  2026-12-07. Extras were followed only when the requirements file asks for
  them (`uvicorn[standard]`, `psycopg[binary]`). Other environment markers
  were not evaluated.
- Upstream license files at the git ref the module or Dockerfile pins, and
  Alpine v3.22 package metadata for the packages `services/module-tools/Dockerfile`
  names.
- Production Apache-2.0 npm tarballs (212), for a `NOTICE` file. One was found.
  See [NOTICE](#notice).

What was not read: copyright files inside Debian image digests (decision 15
accepts that gap), the `rapidocr` 3.9.2 wheel (it is large), and the bytes of
upstream container images.

## Decisions (2026-12-07)

1. **MuPDF in Pulse.** `mupdf` 1.28.0 was `AGPL-3.0-or-later` and a direct
   dependency of `services/pulse`. Decided 2026-12-07: remove it. Tracked on
   #1673. Removal landed on `main` in #1769 (`40f5cedc`). It is not in the
   Pulse lockfile on this branch.

2. **libvips via sharp.** `@img/sharp-libvips-*` is `LGPL-3.0-or-later`.
   `@img/sharp-win32-*` and `@img/sharp-wasm32` are `Apache-2.0 AND LGPL-3.0-or-later`
   (and MIT, for the wasm package). They come from the lockfiles of
   `services/pulse`, `services/mcp/image-gen`, and `services/site-builder/kit`.
   A linux image installs the matching linux package. The other platform
   packages are in the lockfile and install only on that OS.
   Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep
   the upstream notices. Component, version, source URL, and how to replace
   the library are in the LGPL section of [NOTICE](../../NOTICE).

3. **PostgreSQL client libraries.** `psycopg` and `psycopg-binary` are
   `LGPL-3.0-only` (`services/memory-archive/requirements.txt`, extra `binary`).
   The audit pin was 3.3.10; NOTICE also lists 3.3.11.
   `psycopg2-binary` 2.9.13 is "LGPL with exceptions"
   (`services/rag-api/requirements.txt`). The PyPI walk of the other pinned
   Python trees found no further GPL, AGPL, LGPL, or SSPL package.
   Decided 2026-12-07: accepted. These are dynamically imported Python
   database drivers. Component, version, source URL, and how to replace
   the library are in the LGPL section of [NOTICE](../../NOTICE).

4. **Twenty.** `modules/twenty/module.yaml` pins `twentycrm/twenty` v2.73.0.
   The upstream `LICENSE` at git ref `twenty/v2.73.0` is AGPL-3.0, and it says
   files marked `@license Enterprise` are under a commercial license instead.
   It also states that some packages (the application development toolkit,
   `twenty-ui`, and `packages/twenty-apps`) are under the MIT license and adds
   an AGPLv3 section 7 additional permission (Twenty Application Exception)
   that does not apply to Twenty itself.
   Decided 2026-12-07: classification of this upstream, with Documenso,
   Open WebUI, Planka, and the Mattermost Team Edition default, is tracked
   on #1676.

5. **Documenso.** `modules/documenso/module.yaml` pins `documenso/documenso`
   v2.16.0 and says the module runs the upstream image unmodified. The upstream
   `LICENSE` at tag `v2.16.0` is the AGPL-3.0 text with no extra grant. This
   audit did not diff the image bytes.
   Decided 2026-12-07: tracked on #1676.

6. **Akaunting.** Tag `3.1.21` `LICENSE.txt` is Business Source License 1.1
   (`BUSL-1.1`), not GPL-3.0. The change license is GPLv3, four years after
   publication of that version. The additional use grant limits production
   use (how many users, branding removal, and an accounting service for third
   parties). Additional Use Grant: production use is allowed unless there are
   more than two users, more than one company, or more than one thousand
   invoices; the name, logo, or branding is removed or white-labeled; or the
   work is offered as an accounting service. Change License: GPLv3, four years
   after each version is published.
   Akaunting is bring-your-own. This repository does not ship an Akaunting
   module or module image. An operator who runs Akaunting supplies that
   software under its upstream license. The MCP integration that talks to a
   connected Books instance remains in this repository at
   `services/mcp/akaunting`.
   Decided 2026-12-07 on #1674. The Akaunting module and its patched image
   are not part of the public snapshot.

7. **Open WebUI.** `modules/open-webui/module.yaml` pins v0.11.3. The upstream
   `LICENSE` at tag `v0.11.3` is the Open WebUI License: a BSD-style grant plus
   a branding restriction (removal is not allowed, with a stated exception for
   small deployments and a written or enterprise permission). It is not an OSI
   license. The module runs the upstream image; this repository has no
   Open WebUI Dockerfile.
   Decided 2026-12-07: tracked on #1676.

8. **Planka.** `modules/planka/module.yaml` pins 2.1.1. The upstream
   `LICENSE.md` at git ref `2.1.1` (there is no `v2.1.1` ref) is the PLANKA
   Community License, Fair Use License 1.1, last updated May 20, 2025. Files
   marked Pro/Enterprise are excluded. Permitted use is personal, internal,
   limited private hosting, non-profit, and education. Operating it as a
   hosted service for third parties for commercial gain is restricted.
   Decided 2026-12-07: tracked on #1676.

9. **Mattermost.** `modules/mattermost/module.yaml` pins
   `mattermost-enterprise-edition` 11.11.0. The upstream `LICENSE.txt` at tag
   `v11.11.0` says compiled versions produced by Mattermost, Inc. are under an
   MIT license, and that source use is AGPL-3.0 (with the exceptions written
   there) or a commercial license. Admin tools and configuration files are
   named as Apache-2.0. This audit does not decide whether the enterprise
   image is inside the MIT compiled grant.
   Decided 2026-12-07: the Mattermost Team Edition default, with the other
   upstream module classifications, is tracked on #1676.

10. **Valkey.** The Twenty cache image is `valkey/valkey:8-alpine` (Valkey
    8.1.12, digest-pinned, BSD-3-Clause) per `modules/twenty/module.yaml`.
    Landed in #1765.

11. **Claude Code.** Previously `services/runner/Dockerfile` installed
    `@anthropic-ai/claude-code@2.1.278` (npm license field
    `SEE LICENSE IN README.md`; `LICENSE.md` inside that tarball says all
    rights reserved and points at the publisher's legal terms,
    `https://code.claude.com/docs/en/legal-and-compliance`).
    Decided 2026-12-07 (#1734): `@anthropic-ai/claude-code` is removed from
    the default public `axle-runner` image (`CODER_NPM_PACKAGE` is empty by
    default, kept only as an optional empty-by-default build arg for private
    downstream bridges). `openclaw` (MIT) is the default public runner CLI,
    and the runner image label is `Apache-2.0 AND MIT`.

12. **OpenClaw channel packages.** `openclaw@2026.9.5` is MIT (npm, and the
    repository `LICENSE` at tag `v2026.9.5`). `@openclaw/mattermost` and
    `@openclaw/msteams` at the same version publish no `license` field and no
    `LICENSE` file in the tarball. Their `package.json` files in the monorepo
    also omit `license`. The extensions are installed by
    `services/gateway-image/Dockerfile`. The gateway and memory-archive image
    labels say `Apache-2.0 AND MIT` because those images contain Axle code and
    MIT OpenClaw.
    Decided 2026-12-07: both extensions are covered by the openclaw monorepo
    MIT license. Keep that `LICENSE` with the installed files.

13. **Weak copyleft and content licenses in npm.** MPL and EPL packages
    (`lightningcss` and its platform packages, `lunr-languages`, `elkjs`, and
    dev-only `axe-core`) and content licenses (`OFL-1.1` font packages,
    `caniuse-lite` under `CC-BY-4.0`, `@fortawesome/fontawesome-free` under
    `CC-BY-4.0 AND OFL-1.1 AND MIT`) are in the npm table.
    Decided 2026-12-07: accepted alongside Apache-2.0, with notices preserved.
    `axe-core` is a dev dependency only.

14. **Dual licenses with a permissive side.** `jszip` is
    `(MIT OR GPL-3.0-or-later)`. `dompurify` is `(MPL-2.0 OR Apache-2.0)`.
    Decided 2026-12-07: elect the permissive side. MIT for `jszip`,
    Apache-2.0 for `dompurify`.

15. **Operating-system packages in images.**
    - `services/module-tools/Dockerfile` is Alpine 3.22 plus named packages.
      From the Alpine v3.22 main index (not from the image's own package
      database): `bash`, `coreutils`, and `gzip` are `GPL-3.0-or-later`;
      `mariadb-client` is `GPL-2.0-or-later`; `mariadb-connector-c` is
      `LGPL-2.1-or-later`; base `busybox` is `GPL-2.0-only`. `musl` is MIT,
      `jq` is MIT, `curl` is the curl license, `postgresql16-client` is the
      PostgreSQL license, and `ca-certificates` is `MPL-2.0 AND MIT`. The
      image label is `Apache-2.0` for the Axle hook scripts.
    - Node, Python, and `services/browser-image` use Debian bookworm images
      (`node:*-bookworm-slim`, `python:3.12-slim`, `debian:bookworm-slim`).
      Debian's essential userland includes GPL-licensed packages. This audit
      did not read `/usr/share/doc/*/copyright` from those digests. The browser
      image also installs Debian `chromium` and font packages whose copyright
      files were not read. Node.js itself is MIT. CPython is PSF-2.0.
    Decided 2026-12-07: these base packages are an OCI aggregation. Image
    labels stay the Axle application license. No separate Debian copyright-file
    audit is required before launch.

16. **Code of conduct contact.** `CODE_OF_CONDUCT.md` is Contributor Covenant
    2.1. Decided 2026-12-07: the enforcement contact is `conduct@brightwire.ai`.

17. **RAG module manifest.** `modules/rag-api/module.yaml` `metadata.license`
    is Apache-2.0. Decided 2026-12-07: that replaces the previous proprietary
    line, matching the repository license.

## Other container software that did not need a decision

Checked, permissive, not repeated in the decision list:

| Path | What | License |
|---|---|---|
| `modules/*/module.yaml` | `oauth2-proxy` v7.12.0 | MIT (upstream `LICENSE` on the default branch) |
| `services/render-gotenberg/Dockerfile` | Gotenberg image, comment says 9.18.0-chromium without LibreOffice | MIT (upstream `LICENSE` on the default branch; the pinned digest was not unpacked) |
| `services/runner/Dockerfile` | `gh` 2.76.2 | MIT at tag `v2.76.2` |
| `services/memory-archive/Dockerfile` | `gitleaks` v8.24.3 | MIT at tag `v8.24.3` |
| `services/memory-archive/Dockerfile` | `mempalace` 3.11.0 | MIT (`license_expression` on PyPI) |
| `services/gateway-image/Dockerfile` | `cosign` v2.4.1 | Apache-2.0 at tag `v2.4.1`. The default build does not install it unless `COSIGN_SHA256` is set |
| `services/gateway-image/Dockerfile` and `services/runner/Dockerfile` | `openclaw` 2026.9.5 | MIT |

## Python dependencies

| Package | Version | Path | License | Proposed action |
|---|---|---|---|---|
| `psycopg` | 3.3.10 | `services/memory-archive/requirements.txt` | LGPL-3.0-only | Decided 2026-12-07: accepted. Dynamically imported Python database driver. |
| `psycopg-binary` | 3.3.10 | extra `binary` of that requirement | LGPL-3.0-only | Decided 2026-12-07: accepted. Dynamically imported Python database driver. |
| `psycopg2-binary` | 2.9.13 | `services/rag-api/requirements.txt` | LGPL with exceptions | Decided 2026-12-07: accepted. Dynamically imported Python database driver. |

Direct requirements whose looked-up license was permissive: `docling` 2.130.0
(MIT), `fastapi` 0.115.12 (MIT), `uvicorn` 0.34.2 (BSD-3-Clause), `rapidocr`
3.9.2 (Apache-2.0; the pin is `>=3.9.1,<3.10` and 3.9.2 is the newest release
inside it), `openai` 1.82.0 (Apache-2.0), `pydantic` 2.11.3 (MIT),
`google-cloud-storage` 2.18.0 (Apache-2.0), `jsonschema` (MIT), `pytest` (MIT),
`PyYAML` (MIT), `httpx` 0.28.1 (BSD-3-Clause), `mempalace` 3.11.0 (MIT).
Dev requirements add `pytest` and `httpx`, both permissive.

## Image labels

`org.opencontainers.image.licenses` is set on the final stage of every
Dockerfile. Axle service images use `Apache-2.0`. The gateway,
memory-archive, and runner images use `Apache-2.0 AND MIT` because OpenClaw
is MIT. The Akaunting image uses `BUSL-1.1`. The Gotenberg mirror uses `MIT`. Base-image
and bundled-package licenses stay in this report rather than being folded into
those labels, except where the label already names MIT.

## Lockfile fields that were missing, then verified

These npm packages have no usable license field in the lockfile. The upstream
license file was read on 2026-12-07. They are not Casey decisions. The npm
table repeats them so a later lockfile change cannot drop them silently.

| Package | Verified |
|---|---|
| `khroma` 2.1.0 | MIT |
| `busboy` 1.6.0 | MIT |
| `streamsearch` 1.1.0 | MIT |
| `eval` 0.1.8 | MIT |
| `format` 0.2.2 | MIT |
| `require-like` 0.1.2 | MIT |
| `duck` 0.1.12 | BSD-2-Clause (the license text has the two redistribution conditions; npm says only `BSD`) |

## LGPL

The LGPL record (component, version, license, upstream source URL, and
how a user replaces the library) is the LGPL section of
[NOTICE](../../NOTICE). Versions there are the lockfile or requirements
pin. NOTICE also lists sharp 0.35.6, libvips 1.3.5, and psycopg 3.3.11
so a matching pin bump still finds those versions. Source URLs are the
repository or Project-URL Code field on the published package.
`psycopg2-binary` was re-read on 2026-12-10 at the requirements pin
2.9.13. `psycopg` and `psycopg-binary` were re-read on 2026-12-21 at
the requirements pin 3.3.10 and on 2026-12-30 at 3.3.11.

What the images keep, checked against those published packages:

- `@img/sharp-libvips-linux-x64` 1.2.4, 1.3.3, and 1.3.5 ship `README.md`
  and no `LICENSE` or `COPYING`. `README.md` is the licensing notice.
  `versions.json` in those tarballs names libvips 8.17.3, 8.18.6, and
  8.18.8. Tarballs that ship `LICENSE`: `sharp` 0.34.5, 0.35.4, and
  0.35.6, and `@img/sharp-linux-x64`, `@img/sharp-win32-x64`, and
  `@img/sharp-wasm32` at those versions. The 0.34.5 and 0.35.4 tarballs
  were read 2026-12-08; 0.35.6 and libvips 1.3.5 were read 2026-12-30.
  The win32 and wasm license fields are
  `Apache-2.0 AND LGPL-3.0-or-later` and
  `Apache-2.0 AND LGPL-3.0-or-later AND MIT`.
- A Next.js standalone trace drops files the JavaScript graph does not
  import. `services/pulse/Dockerfile` copies `node_modules/sharp` and
  `node_modules/@img` after that trace. `services/mcp/image-gen/Dockerfile`
  and `services/site-builder/Dockerfile` copy the whole `node_modules`
  tree. The linux images install the optional package that matches the
  build. The win32 and wasm packages stay in the lockfile and are not
  in those images.
- `psycopg` 3.3.10 and 3.3.11 and `psycopg-binary` 3.3.10 and 3.3.11 ship
  `*.dist-info/licenses/LICENSE.txt`. `psycopg2-binary` 2.9.13 ships
  `*.dist-info/licenses/LICENSE`. The psycopg2-binary sdist also has
  `doc/COPYING.LESSER`; the wheel pip installs does not. Its `LICENSE`
  points at `doc/` and at https://www.gnu.org/licenses/.
  `services/memory-archive/Dockerfile` copies `/opt/py`.
  `services/rag-api/Dockerfile` installs requirements in the final stage.
  Neither deletes `*.dist-info`.

Replace libvips by replacing the installed `@img/sharp-libvips-*`
directory, or by reinstalling `sharp` with `SHARP_FORCE_GLOBAL_LIBVIPS`
set (`useGlobalLibvips` in sharp 0.34.5 `lib/libvips.js` and sharp 0.35.4
and 0.35.6 `dist/libvips.cjs`). Replace a psycopg driver by installing
another build into `/opt/py` (memory archive) or the image Python
(`rag-api`).

## NOTICE

A root `NOTICE` was added because `apache-arrow` 21.2.0 (Apache-2.0), a
production dependency of `@azure/storage-blob` in
`services/pulse/package-lock.json`, ships `NOTICE.txt`. Of the 212 production
Apache-2.0 npm tarballs listed from the lockfiles, that was the only `NOTICE`
file. The Python sdists of `google-cloud-storage` 2.18.0 and `openai` 1.82.0
contain `LICENSE` and no `NOTICE`. The `docling` 2.130.0 sdist has no `NOTICE`.
The `rapidocr` wheel was not unpacked.

Dockerfiles do not delete an upstream `NOTICE` or `LICENSE`. Akaunting patches
are Axle files applied on top of the upstream image. Gateway patches apply to
OpenClaw at build time and do not copy the upstream tree into git. The
engineering skills under `packs/hub/skills/` are the vendored source recorded
below.

## Vendored source

| Path | What | License |
|---|---|---|
| `packs/hub/skills/` (`LICENSE.mattpocock`, `VENDORED.md`) | Engineering skills pinned from mattpocock/skills commit `e4d08bbd9e963d9c2ffabefe892a6b2e7f3d1ed1` (wayfinder, grill-with-docs, to-spec, to-tickets, triage, tdd, implement, pr, code-review). The pin, the skill list, and the bump steps are in `packs/hub/skills/VENDORED.md`. Adapted so hub Planka is the tracker. | MIT, Copyright (c) 2026 Matt Pocock. The license text is `packs/hub/skills/LICENSE.mattpocock` and stays beside the skills. |

## npm packages that are not plainly permissive

Each row is one package name and version whose lockfile license is not
permissive. The last column is the proposed action. Permissive lockfile
entries are omitted.

| Package | Version | License in lockfile | Kind | Where | Proposed action |
|---|---|---|---|---|---|
| `@fontsource-variable/recursive` | 5.3.0 | OFL-1.1 | unknown | prod; services/render/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `@fontsource/open-sans` | 5.3.0 | OFL-1.1 | unknown | prod; services/render/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `@fortawesome/fontawesome-free` | 7.3.1 | (CC-BY-4.0 AND OFL-1.1 AND MIT) | unknown | prod; services/render/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `@img/sharp-libvips-darwin-arm64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-darwin-arm64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-darwin-x64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-darwin-x64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-arm` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-arm` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-arm64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-arm64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-ppc64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-ppc64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-riscv64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-riscv64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-s390x` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-s390x` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-x64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linux-x64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linuxmusl-arm64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linuxmusl-arm64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linuxmusl-x64` | 1.2.4 | LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-libvips-linuxmusl-x64` | 1.3.3 | LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-wasm32` | 0.34.5 | Apache-2.0 AND LGPL-3.0-or-later AND MIT | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-wasm32` | 0.35.4 | Apache-2.0 AND LGPL-3.0-or-later AND MIT | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-arm64` | 0.34.5 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-arm64` | 0.35.4 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-ia32` | 0.34.5 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-ia32` | 0.35.4 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-x64` | 0.34.5 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/mcp/image-gen/package-lock.json, services/pulse/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `@img/sharp-win32-x64` | 0.35.4 | Apache-2.0 AND LGPL-3.0-or-later | nonpermissive | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted. Dynamic linking alongside Apache-2.0; keep the upstream notices. |
| `axe-core` | 4.12.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `busboy` | 1.6.0 | (missing) | unknown | prod; services/mail-inbound/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `caniuse-lite` | 1.0.30001793 | CC-BY-4.0 | unknown | prod; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `caniuse-lite` | 1.0.30001810 | CC-BY-4.0 | unknown | prod; modules/docs/image/site/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `dompurify` | 3.4.15 | (MPL-2.0 OR Apache-2.0) | dual-permissive | prod; modules/docs/image/site/package-lock.json | Decided 2026-12-07: elect the permissive side, Apache-2.0. |
| `dompurify` | 3.4.17 | (MPL-2.0 OR Apache-2.0) | dual-permissive | prod; services/render/package-lock.json | Decided 2026-12-07: elect the permissive side, Apache-2.0. |
| `duck` | 0.1.12 | BSD | unknown | prod; services/mcp/gdrive/package-lock.json, services/mcp/ms-teams/package-lock.json, services/mcp/sharepoint/package-lock.json, services/rag-indexer/package-lock.json | Verified BSD-2-Clause from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `elkjs` | 0.9.3 | EPL-2.0 | unknown | prod; modules/docs/image/site/package-lock.json, services/render/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `eval` | 0.1.8 | (missing) | unknown | prod; modules/docs/image/site/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `format` | 0.2.2 | (missing) | unknown | prod; modules/docs/image/site/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `jszip` | 3.10.1 | (MIT OR GPL-3.0-or-later) | dual-permissive | prod; services/pulse/package-lock.json | Decided 2026-12-07: elect the permissive side, MIT. |
| `jszip` | 3.10.2 | (MIT OR GPL-3.0-or-later) | dual-permissive | prod; services/mcp/gdrive/package-lock.json, services/mcp/ms-teams/package-lock.json, services/mcp/sharepoint/package-lock.json, services/rag-indexer/package-lock.json, tools/isolation/package-lock.json | Decided 2026-12-07: elect the permissive side, MIT. |
| `khroma` | 2.1.0 | (missing) | unknown | prod; modules/docs/image/site/package-lock.json, services/render/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `lightningcss` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-android-arm64` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-android-arm64` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-darwin-arm64` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-darwin-arm64` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-darwin-x64` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-darwin-x64` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-freebsd-x64` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-freebsd-x64` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-linux-arm-gnueabihf` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-linux-arm-gnueabihf` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-linux-arm64-gnu` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-linux-arm64-gnu` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-linux-arm64-musl` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-linux-arm64-musl` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-linux-x64-gnu` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-linux-x64-gnu` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-linux-x64-musl` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-linux-x64-musl` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-win32-arm64-msvc` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-win32-arm64-msvc` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lightningcss-win32-x64-msvc` | 1.32.0 | MPL-2.0 | unknown | dev; services/pulse/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. Dev dependency only. |
| `lightningcss-win32-x64-msvc` | 1.33.0 | MPL-2.0 | unknown | prod; services/site-builder/kit/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `lunr-languages` | 1.22.0 | MPL-1.1 | unknown | prod; modules/docs/image/site/package-lock.json | Decided 2026-12-07: accepted alongside Apache-2.0; keep notices. |
| `require-like` | 0.1.2 | (missing) | unknown | prod; modules/docs/image/site/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
| `streamsearch` | 1.1.0 | (missing) | unknown | prod; services/mail-inbound/package-lock.json | Verified MIT from the upstream LICENSE file on 2026-12-07. The lockfile has no usable SPDX id. No further action. |
