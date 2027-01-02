---
name: marketing-diagram-svg
description: "SVG-first marketing diagrams for PageForge figures — tokenized kit v0, brand injection, FIX3 embed, shell lint. Hybrid: multipage HTML + SVG figures (not full-SVG brochures)."
metadata:
  owner: sophia-marketing
  version: 1.0.1
  verification: fixtures/marketing-diagram-svg.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# Marketing diagrams — SVG-first (fleet)

Use when building **marketing architecture / hub-spoke / flow figures** for PageForge
leave-behinds, one-up diagram shells, or Ghost figure series.

## Hybrid doctrine (locked)

| Surface | Medium |
|---------|--------|
| Multipage brochure / deck chrome, copy, photos, CTAs | **PageForge HTML** |
| Diagram / one-glance figure | **SVG master** (inline or pin) |
| Full brochure as one mega-SVG | **Do not** (default) |

Details: `references/SVG-vs-HTML-tradeoffs.md`.

**Not** a replacement for **mermaid** (Wiki/Docs/runbooks stay Mermaid).  
**Not** a replacement for **diagram-maker** (generic SVG authoring still available under `/app` skills).

## When to use

- Hub/spoke, control-plane, layered architecture one-glance figures
- Wire + master pair with stable ids / same viewBox
- Embedding a production master into a PageForge figure band (FIX3)
- Tenant re-skin of a diagram from `BRAND.md`

## Package layout

```
skills/shared/marketing-diagram-svg/
  SKILL.md
  references/
    kit/v0/symbols.svg              # tokenized symbol sheet (neutral defaults)
    kit/v0/examples/minimal-hub-spoke.svg
    kit/v0/README.md
    tokens.default.json             # neutral slate/amber, not a tenant palette
    tokens.synthetic-teal-coral.json
    embed-fix3-recipe.html
    SVG-vs-HTML-tradeoffs.md
    PRE-HUB-TEST-REPORT.md          # BW dogfood evidence (historical)
    BRAND-TOKEN-TRIAL.md
  scripts/
    inject-brand-tokens.py          # CANONICAL on spokes (skill-local)
    check-shell-no-div-graph.py
    selftest.sh
scripts/diagrams/                   # shared scripts location (seed root)
  inject-brand-tokens.py
  check-shell-no-div-graph.py
docs/svg-first-diagram-runbook.md   # hub runbook
```

## Install / load (spokes)

1. Skill ships via openclaw-seed **standard** tier as `marketing-diagram-svg`.
2. After seed roll, seats see it under `~/.openclaw/skills/marketing-diagram-svg`.
3. Optional seat mirror (Iris/Diana craft): ships with the department pack.
4. Shared lint/inject also at `/seed/scripts/diagrams/` inside seed image and
   `~/openclaw-seed/scripts/diagrams/` on hub.

```bash
# self-check (skill-local scripts — works on spokes)
SKILL_ROOT="${SKILL_ROOT:-$HOME/.openclaw/skills/marketing-diagram-svg}"
python3 -c "import xml.etree.ElementTree as ET; ET.parse('references/kit/v0/symbols.svg')"
python3 ${SKILL_ROOT}/scripts/check-shell-no-div-graph.py path/to/shell.html
```

## Brand tokenization (mandatory multi-tenant)

**Do not ship any tenant's brand hex as fleet defaults.**  
Kit defaults are **neutral slate/amber**. Every tenant publish injects `BRAND.md`.

### Preferred authoring

1. Draw geometry with `fill="var(--brand-primary, #1e293b)"` style fallbacks  
   (neutral fallback only).
2. At export / pin time, rewrite to concrete tenant hex:

```bash
python3 ${SKILL_ROOT}/scripts/inject-brand-tokens.py \
  --brand ./BRAND.md \
  --in documents/Marketing/diagrams/<stem>/master.svg \
  --out /tmp/master.tenant.svg \
  --mode rewrite
```

### Modes

| Mode | Use |
|------|-----|
| `rewrite` | Concrete hex for pins / resvg / stubborn PDF (default). Uses the active palette: `tokens.default.json` unless `--brand` or `--tokens` is passed. Leftover pilot hex is rewritten onto that palette. |
| `cssvars` | Keep `var()`; set tenant values in `<style>` (HTML inline) |
| `detect` | Fail if legacy pilot hex remain |

### Synthetic verify

```bash
python3 ${SKILL_ROOT}/scripts/inject-brand-tokens.py \
  --tokens skills/shared/marketing-diagram-svg/references/tokens.synthetic-teal-coral.json \
  --in skills/shared/marketing-diagram-svg/references/kit/v0/examples/minimal-hub-spoke.svg \
  --out /tmp/minimal-teal-coral.svg \
  --mode rewrite --fail-on-bw
# expect #0B3D4A / #E07A5F present; #331956 / #fdc65c absent
```

## Kit v0

See `references/kit/v0/README.md`.

- viewBox `0 0 1280 720` (16:9)
- ids: `node-hub`, `node-spoke-*`, `edge-*`, `boundary-*`
- symbols: hub disc, spoke card, boundary, label, annotation slot, arrow marker
- wire.svg: same viewBox, grayscale, stable ids

## Embed FIX3 pattern

`references/embed-fix3-recipe.html`:

1. Reserve a **figure band** (absolute box in the page).
2. Inline **production master.svg** with `width/height 100%` + `preserveAspectRatio="xMidYMid meet"`.
3. **Do not** CSS `scale()` a 1280×720 SVG into a smaller box.
4. Kit example ≠ customer figure (kit is Lego; master is product).
5. PNG pin is fallback; SoT stays SVG.

## Shell lint

```bash
python3 ${SKILL_ROOT}/scripts/check-shell-no-div-graph.py shell.html
```

Fails on `.hub`/`.spoke` absolute CSS node graphs or missing `<svg>`.

## Workflow (craft seats)

1. **Iris** — wire.svg same viewBox as intended master; lock geometry.  
2. **Diana** — master.svg from kit symbols + tokenized strokes/fills; thin HTML shell chrome only.  
3. Inject brand tokens from workspace `BRAND.md`.  
4. Lint shell; optional pin (resvg preferred, Playwright OK).  
5. **Quinton** — design-qa diagram structure gates (see marketing-design-qa).  
6. Embed via FIX3 into brochure figure **or** ship one-up shell.

## diagram-maker on craft seats (path docs)

Bundled OpenClaw skill (read-only on hub image):

`/usr/lib/node_modules/openclaw/skills/diagram-maker/`

On spokes it appears when the openclaw package skills are visible to the agent.
**Mirror for Iris/Diana (safe, no prod blast):**

- Prefer skill path via `marketing-diagram-svg` (this pack) for marketing figures.
- For generic SVG assembly, reference diagram-maker SKILL + `references/svg-template.md`.
- Do **not** copy random application trees into customer buckets.
- Seat workspace docs: link this skill under `docs/marketing/svg-first-diagrams.md` (optional local note).

## Pin renderer: resvg vs Playwright

| Renderer | Pros | Cons |
|----------|------|------|
| **resvg** / resvg-js | Deterministic, fast, no browser | May need package on craft image |
| **Playwright**/Chromium | Already on many seats | Heavier; font/hint variance |

**Policy:** prefer **resvg** when available (`npx @resvg/resvg-js` or `resvg-cli`); Playwright PNG pin remains acceptable fallback. Wiring into seed Dockerfile is optional follow-up (document-only in this graduation if image rebuild is out of scope).

```bash
# example if resvg-js present
npx --yes @resvg/resvg-js master.tenant.svg -o master-1280.png
```

## QA gates (cross-skill)

- `marketing-wireframe` — diagram wires are SVG viewBox locks, not HTML zone soup for node graphs
- `marketing-design-qa` — no div-graph; tokenized brand; FIX3 embed; ≤6 labels
- PageForge tools (mcp-pageforge) — figures are SVG; brochures stay HTML
- `project-planning` — keep mandatory OSS/prior-art scan (do not regress)

## Out of scope

- Prod customer publish (graduation ticket only)
- Replacing PageForge multipage pipeline
- Auto-adopting public diagram skills beyond this seed pack

## Self-test

```bash
bash "${SKILL_ROOT:-$HOME/.openclaw/skills/marketing-diagram-svg}/scripts/selftest.sh"
```
