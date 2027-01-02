# Fleet Diagram Kit v0 (tokenized)

**Graduated:** 2026-09-02 from Brightwire dogfood (Fleet `09530c5b`)  
**Status:** seed package for multi-tenant spokes  
**Default palette:** neutral slate/amber — **not** Brightwire `#331956` / `#fdc65c`

## Canvas

| | |
|--|--|
| Default viewBox | `0 0 1280 720` |
| Aspect | 16:9 marketing figure |
| Origin | top-left |

## ID scheme

| Prefix | Use |
|--------|-----|
| `node-hub` | Central governance / control |
| `node-spoke-*` | Spoke deployments |
| `edge-*` | Connectors hub→spoke |
| `boundary-*` | Estate / tenant ring |
| `label-*` | Callouts |
| `anno-*` | Future slots |
| `ico-*` / `kit-*` | Symbols |

## Brand tokens

Author masters with `var(--brand-*, <neutral-fallback>)` **or** run:

```bash
python3 "${SKILL_ROOT:-$HOME/.openclaw/skills/marketing-diagram-svg}/scripts/inject-brand-tokens.py" \
  --brand BRAND.md \
  --in master.svg \
  --out master.tenant.svg
```

| Token CSS var | Role |
|---------------|------|
| `--brand-primary` | ink / fills / strokes |
| `--brand-primary-dark` | hub core |
| `--brand-accent` | gold-path accents |
| `--brand-accent-dark` | accent on light chrome |
| `--brand-soft` | spoke header band |
| `--brand-cream` | page / plate fill |
| `--brand-muted` | secondary labels |
| `--brand-white` | card face |
| `--brand-on-primary` | text on primary fill |
| `--brand-on-primary-muted` | secondary on primary |

Author with the neutral palette in `tokens.default.json`. Inject a tenant `BRAND.md` before publish. Do not ship a legacy brand map.

## Don’ts

- No drop shadows / glows / rainbow gradients  
- No nested UI card chrome stacks  
- ≤6 primary labeled regions  
- No second node graph in HTML/CSS (`check-shell-no-div-graph.py`)  
- No product logos or fake proof  
- No shipping Brightwire purple/gold as default kit colors  

## VERIFY

```bash
python3 -c "import xml.etree.ElementTree as ET; ET.parse('references/kit/v0/symbols.svg')"
python3 -c "import xml.etree.ElementTree as ET; ET.parse('references/kit/v0/examples/minimal-hub-spoke.svg')"
python3 packs/departments/marketing/skills/marketing-diagram-svg/scripts/check-shell-no-div-graph.py path/to/shell.html
```

## Examples

- `examples/minimal-hub-spoke.svg` — master
- `examples/minimal-hub-spoke.wire.svg` — wire (same viewBox)
