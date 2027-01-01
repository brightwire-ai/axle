# Launch test

The launch test is one install of Axle in an empty Azure subscription, done by the customer admin (or that admin's
local assistant) from the exported snapshot alone. The assistant follows this page and the
[Azure hub install](../runbooks/azure-hub-install.md) inside the snapshot. It receives no vendor credential, no
private registry, and no private package.

This page is the skeleton of that test. It does not export the snapshot and it does not run the install. When the
snapshot directory has not been handed over, the test has not started.

The deployment name in the evidence is **pilot deployment**.

## What the run uses

- The exported snapshot directory, called `<snapshot>`. It is a one-commit tree of the published files. It is the
  only source tree. Do not clone another repository, and do not copy a file in from outside `<snapshot>`.
- An empty Azure subscription in the customer admin's own tenant.
- The public distribution registry `ghcr.io/brightwire-ai/axle`. Anonymous pull is the default.
  `import-release.sh --public` reads `public-releases` from that registry when `AXLE_DIST_REGISTRY` is unset and
  ignores ambient registry credentials.
- `SOURCE_USERNAME`, `SOURCE_PASSWORD`, `AXLE_DIST_USERNAME`, and `AXLE_DIST_TOKEN` stay unset. Those four are for a
  private mirror only. Setting any of them fails this test.
- `example-vendor/...` placeholders where the runbook's install answers name pack repositories. Generic pack **source**
  is public in this repository under [`packs/`](../../packs/README.md), while signed generic pack OCI publication from
  the release workflow is still pending (#433). `packs/hub` and `packs/spoke-base` are allowlisted on `public-releases`
  (`tools/release/public-allowlist.txt`), while `packsRepo` remains on `example-vendor/...` until signed generic packs
  are published from this repository. A missing generic pack is a failed test. Do not fetch it from a private
  repository. Private tenant packs stay outside `public-releases`
  ([Azure hub install](../runbooks/azure-hub-install.md#64-tenant-packs)).

## Steps

Work only inside `<snapshot>`. Commands below are run from that directory.

1. Confirm the tree is the snapshot.

   ```bash
   git rev-parse --show-toplevel
   git rev-parse HEAD
   test -f docs/runbooks/azure-hub-install.md
   test -f docs/install/launch-test.md
   test -f tools/release/import-release.sh
   test -f keys/brightwire-release.pub
   test -d terraform/azure/envs/_template
   test -d fleet-template
   test ! -e oss
   ```

   `git rev-parse --show-toplevel` prints `<snapshot>`. `test ! -e oss` exits 0. Record the snapshot HEAD.

2. Record the workstation tool versions. The runbook's section 1 lists the tools. Record the output of:

   ```bash
   git --version
   az version
   terraform version
   kubectl version --client
   kubelogin --version
   helm version
   python3 --version
   gh --version
   oras version
   cosign version
   jq --version
   openssl version
   ```

3. The customer admin does every person step in the runbook (section 2). Step 8 (release read token) stays unused.
   The customer admin fills the operator, org-owner, and hub-admin roles, or assigns each one to someone in their
   own organization.

4. Run preflight from the snapshot, as the runbook's preflight section describes. P11 passes with the source
   credentials unset.

   ```bash
   python3 tools/azure/preflight.py --region <region> --profile small
   ```

5. Apply Terraform from `terraform/azure/envs/_template`, in the runbook's section 3 order, as the customer admin's
   Terraform identity.

6. Confirm the source credentials are unset, then dry-run the public release. `<acr>` is
   `terraform output -raw acr_login_server` from the template root.

   ```bash
   env | grep -E '^(SOURCE_USERNAME|SOURCE_PASSWORD|AXLE_DIST_USERNAME|AXLE_DIST_TOKEN)=' || echo 'source credentials unset'
   tools/release/import-release.sh --public --dry-run main <acr> > /tmp/launch-dry-run.txt 2>&1
   echo "dry-run exit:$?"
   grep -m1 '^release main:' /tmp/launch-dry-run.txt
   ```

   The dry-run follows the runbook's section 4.1 (`--public` reads `public-releases` anonymously) and adds no
   `SOURCE_USERNAME` or `SOURCE_PASSWORD`. The release commit printed on the `release main:` line is the commit that
   produced the manifest. The snapshot HEAD is the export's own commit. Record both. Do not check out the release
   commit from another remote.

7. Write pins (`import-release.sh --public` or `--public --pins-only`) and render the fleet from the snapshot's tools,
   still with source credentials unset (runbook sections 4.1 through 4.4). In `install.yaml`, `axleRepo`, `packsRepo`,
   and `docsRepo` stay on the `example-vendor/...` placeholders. Leave the section 4.5 secrets unset.

8. Run the install workflow (runbook section 5) on the fleet repository the customer admin created. Read the
   conformance report.

9. Fill the evidence template. Remove secrets before the template is saved or posted. Post the filled template on
   the issue that tracks this launch test.

## Pass criteria

Every line below is required. One miss fails the test.

1. The source tree is `<snapshot>`. Step 1's `git rev-parse --show-toplevel` is that directory, the listed paths
   exist, and `oss` is absent. No other repository was cloned during the run.
2. Source credentials stay unset for the whole run. Step 6 prints `source credentials unset` and nothing else from
   that `env` command. The fleet secrets `AXLE_DIST_USERNAME` and `AXLE_DIST_TOKEN` are unset.
3. The dry-run exits 0. Its output contains one line matching
   `^release main: manifest ghcr.io/brightwire-ai/axle/public-releases@sha256:[0-9a-f]{64}`.
   The manifest verifies with `keys/brightwire-release.pub`. The dry-run does not print
   `set SOURCE_USERNAME/SOURCE_PASSWORD`.
4. Terraform apply from the snapshot completes, and the install workflow's conformance report has FAIL 0. SKIP is
   only the runbook section 5.2 expected skips on an install: the live probe of `operator-principal`, and
   `hub-conversation`.
5. No step used a vendor credential, a private registry, a private repository, or a private package. A private
   mirror token, including one that makes the import succeed, fails the test.
6. If a generic pack the release lists is not on the public registry, record that pack name under Failures and
   stop. The test has failed. Publishing the pack to `public-releases` is the fix. Fetching it from a private
   repository fails the test.
7. The evidence template is complete. The posted text has secrets removed: no token, password, certificate, client
   secret, or private key. The deployment name is pilot deployment.

## Evidence template

Copy this block. Replace each field. Delete any line that would carry a secret, and write `<redacted>` where a
command argument was a secret.

```text
Launch test evidence

Deployment: pilot deployment
Date (UTC):
Tester role: customer admin
Snapshot path: <snapshot>
Snapshot HEAD:
Release line: (the `release main:` line from the dry-run)
Release commit: (the commit field on that line)
Region:
Subscription: (id only)
Start (UTC):
End (UTC):
Duration:

Tool versions:
- git:
- az:
- terraform:
- kubectl:
- kubelogin:
- helm:
- python3:
- gh:
- oras:
- cosign:
- jq:
- openssl:

Source credentials set: no
Fleet secrets AXLE_DIST_USERNAME / AXLE_DIST_TOKEN: unset
Distribution registry: ghcr.io/brightwire-ai/axle
Pack repositories: example-vendor/... placeholders
Generic packs: allowlisted in public-releases (packs/hub, packs/spoke-base)

Commands run:
- (each command, in order, with secrets replaced by <redacted>)

Dry-run exit code:
Manifest signature verified: yes
Conformance: PASS <n>, FAIL 0, SKIP <n>
SKIP names: operator-principal live probe, hub-conversation

Failures:
- (none, or each failure: the command, the error with secrets removed, the change, the rerun that exited 0)

Secrets removed: (what was stripped — tokens, certificates, client secrets, passwords — and confirmation that none remain)
```
