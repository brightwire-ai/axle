# Brand Token Trial — PASS with fleet ask

**Date:** 2026-09-02  
**Method:** Mechanical hex swap on production `master.svg` + kit `symbols.svg`  
**Fake tenant palette:** teal `#0B3D4A` / coral `#E07A5F` (not Brightwire)

## Result

| Check | Result |
|-------|--------|
| Geometry unchanged (same paths/ids) | YES |
| Recolor renders clean pin | YES — `out/diagrams/hub-spoke-governance/brand-token-trial/tenant-master-1280.png` |
| Side-by-side comparison page | Pulse `Marketing/diagrams/brand-token-trial` |
| Proves fleet need | **Token injection required** — do not ship hardcoded Brightwire hex as fleet default |

## Artifacts
- `out/diagrams/hub-spoke-governance/brand-token-trial/master-tenant-trial.svg`
- `…/symbols-tenant-trial.svg`
- `…/tenant-master-1280.png`
- `…/side-by-side-1280.png`
- `documents/Marketing/diagrams/brand-token-trial.html`

## Hub ask
Graduate kit with **CSS custom properties or a tokens.json → SVG rewrite** step so each spoke injects its BRAND.md colors at build/export time.
