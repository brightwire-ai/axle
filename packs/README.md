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

Tenant packs (`tenants/*`) and tenant-specific notes stay in the private agent-packs repository.

Customer and installation names in the copied files were replaced with the placeholders used by the publication scrub (Tenant A, Tenant B, Tenant C, Tenant D). `tools/lint-skill.sh` keeps its list of tenant identifiers, because that list is what the lint rejects.

Check every pack from this folder:

```bash
for m in */pack.yaml departments/*/pack.yaml; do
  d=$(dirname "$m")
  tools/build-pack.sh --check "$d" && python3 tools/validate-pack.py "$d" && tools/lint-skill.sh --pack "$d" && tools/eval-skill.sh --pack "$d"
done
```

Later pull requests wire pack builds and releases to this folder and point agent-packs at it.
