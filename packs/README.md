# Generic packs

These are the generic agent packs that every Axle installation shares. They were copied from the private `your-org/packs-repo` repository at commit `035cc950` (2026-12-14), with no history, as decided in an issue.

| Folder | What it is |
|---|---|
| `spoke-base/` | The base pack every spoke extends. |
| `hub/` | The hub pack. |
| `hub-customer/` | The customer-hub pack, derived from `hub/`. |
| `departments/` | The generic department packs, including `legal/` and `_template/`. |
| `schemas/` | Pack and card-state schemas. |
| `tools/` | Build, validate, lint, evaluate, compose and sign scripts. |
| `keys/cosign.pub` | The public key that verifies pack signatures. No private key is here. |

> **Public source vs signed packages:** This directory holds the public **source** for Axle's generic packs. The
> release workflow does not yet build and publish signed generic pack OCI packages (#433).
> `tools/release/public-allowlist.txt` allowlists `packs/hub` and `packs/spoke-base` for `public-releases`.

Private tenant packs (`tenants/*`, for example `tenants/example-tenant/`) and tenant-specific notes stay in the
installation's private agent-packs repository (`ci/pack_public_guard.py` rejects `packs/tenants/` in Axle). Layer a
private tenant pack on a chosen Axle revision by running `packs/tools/compose-pack.sh` with `extends: spoke-base`,
checking the `# extends spoke-base <version> (spoke-base)` comment in the composed `pack.yaml`, and rebuilding and
adopting the image by digest. See [Installing Axle](../docs/install/README.md),
[Azure hub install](../docs/runbooks/azure-hub-install.md#64-tenant-packs), and
[Pack authoring](../docs/runbooks/pack-authoring.md).

Customer and installation names in the copied files were replaced with the placeholders used by the publication scrub (Tenant A, Tenant B, Tenant C, Tenant D). `tools/lint-skill.sh` keeps its list of tenant identifiers, because that list is what the lint rejects.

Check every pack from this folder:

```bash
for m in */pack.yaml departments/*/pack.yaml; do
  d=$(dirname "$m")
  tools/build-pack.sh --check "$d" && python3 tools/validate-pack.py "$d" && tools/lint-skill.sh --pack "$d" && tools/eval-skill.sh --pack "$d"
done
```

Wiring signed generic pack builds and releases from this folder into the release workflow is tracked in #433.
