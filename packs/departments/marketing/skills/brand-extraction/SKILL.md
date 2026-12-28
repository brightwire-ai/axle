---
name: brand-extraction
description: "Extract customer website/brand inputs into tenant BRAND.md (DRAFT) and seed Pulse Wiki Marketing pages. Human locks before LOCKED."
metadata:
  owner: sophia-marketing
  version: 1.1.0
  verification: fixtures/brand-extraction.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# Brand Extraction

## When to Use

- Customer / spoke onboarding needs a tenant `BRAND.md`
- The tenant admin asks to “pull brand from the website”
- Refreshing a DRAFT contract after site redesign
- Seeding Marketing Wiki pages that mirror the contract for humans

## When NOT to Use

- Editing the tenant’s already-LOCKED contract without an explicit brand-change brief
- Designing a one-off asset (read existing `BRAND.md` instead)
- Creating chat bot accounts (a `channel` request through the spoke admin, identity tier)

## Split of truth

| Layer | Artifact |
|-------|----------|
| Agent contract | Workspace `BRAND.md` (always uppercase; never freeform `brand.md`) |
| Human guide | Pulse Wiki `docs/marketing/*` |
| Template seed | `workspace/templates/brand/BRAND.template.md` |
| Skill-bundled fallback | this skill `references/BRAND.template.md` |

Wiki never replaces `BRAND.md`. Status **LOCKED** requires **human** palette + claims approval.

## Inputs (required)

- Website URL
- Tenant slug + legal/company name
- Brand owner (human)
- Optional: brand PDF, logo zip, prior deck

## Procedure

### 1. Load schema

1. Read existing workspace `BRAND.md` if any (do not clobber LOCKED without explicit order).
2. Else copy the schema template into workspace `BRAND.md` using the first path that exists:
   1. `~/.openclaw/workspace/templates/brand/BRAND.template.md` (seeded by skill-seed)
   2. **Skill-bundled fallback:** `~/.openclaw/skills/brand-extraction/references/BRAND.template.md`
      (also valid as `references/BRAND.template.md` relative to this skill root)
3. Fill only known tenant fields (slug/company/website). Leave evidence placeholders for extraction.
4. Keep **section numbers stable** (§1 identity, §2 tokens, §3 hard rules, §4 voice, §5 channels, §8 extraction).
5. **Never** invent lowercase `brand.md` or freeform brand notes as the contract — uppercase `BRAND.md` only.

### 2. Website pass

1. Read the public site with the hub web tools (`hub-web`). `web_map` finds the landings. `web_scrape` reads each page. Use `web_fetch` or the browser only when those tools are absent, or when a screenshot needs the browser. Save notes under `memory/` or a delivery card — not secrets. Do not send cookies or a logged-in URL.
2. Screenshot desktop home + 1–2 landings when browser is available.
3. Extract candidates:
   - primary / secondary / accent / surface hex
   - heading + body font families
   - logo URLs (svg/png) + **favicon / apple-touch-icon** (square mark)
   - 3 headlines + 3 body tone samples
   - product names + regulated-looking claims
4. Prefer evidence from CSS + logo over “vibes.” If uncertain, leave placeholder + `needs-human`.
5. **Pulse chrome mark (required for header/favicon):** run the skill-local
   script (Pillow required):
   `python3 <skillDir>/scripts/make-brand-icon.py --in <logo|favicon> --out-dir k8s/<slug>/brand --bg '<primary>'`
   where `<skillDir>` is this skill root (`brand-extraction/`). Same script also
   lives at `infra-config/scripts/spoke/make-brand-icon.py` for gitops pipelines;
   spokes should prefer the skill copy. Prefer favicon/apple-touch when already
   square; else crop/pad the logo onto brand primary. Output must be **square**
   `brand-icon.png` + `brand-icon.svg`. Never mount a wide wordmark as
   `logo-*.svg` for the 40×40 Pulse tile — it becomes an illegible smear
   (regression seen 2026-08-24: “BW” monogram placeholder).
6. Default product fallback (no customer mark yet): the tenant's primary brand color
   + gold lightbulb `pulse/public/brand-icon.png` (Harness OS product mark).

### 3. Populate DRAFT `BRAND.md`

- Status: **`DRAFT`** (never auto-LOCKED)
- Meta table: slug, company, website, owner
- §1–§5 from evidence
- §3 hard rules: start from the tenant defaults only as a checklist; **do not copy another tenant's palette** into a customer palette
- §5 channel map: only engines this tenant actually has (Wiki-only is valid)

### 4. Human Wiki mirror

If Pulse Wiki repo is present (`DOCS_ROOT` / `pulse-docs-<slug>`):

1. Ensure `docs/marketing/` pack exists (overview, visual, voice, channel map, production path, extraction runbook, brand-guide).
2. Update customer-specific values on visual/voice pages lightly — do not dump agent-only paths as the only human instruction.
3. Publish via `docusaurus-client` when asked; otherwise leave committed draft for publish step.

### 5. Hand off for lock

Post a short human checklist (Mattermost thread or Planka):

- [ ] Palette OK  
- [ ] Type OK  
- [ ] Logo masters stored  
- [ ] Claims / ban list OK  
- [ ] Approve status → LOCKED + bump version  

**Do not** set LOCKED yourself unless the human explicitly says to lock.

## Chat identity (if you announce in MM)

Use the **persona bot token** from `accounts.local.json5` (`sophia_marketing` / `default`).  
Posting always happens as your own bound account through the `message` tool; the gateway enforces it. See `mattermost-comms` § new thread.

## Pitfalls

- Copying platform default tokens into customer contracts
- Marking LOCKED without human review
- Using Wiki prose as the only agent source (agents must have `BRAND.md`)
- Trying to post as any account but your own
- Flattening section numbers (skills target §N)

## Verification

- [ ] `BRAND.md` exists with Status DRAFT or human-approved LOCKED  
- [ ] Section numbers match template  
- [ ] No platform-default hex in a tenant contract  
- [ ] Wiki Marketing runbook page present or explicitly deferred  
- [ ] Human lock checklist delivered  

## Fleet seed (deploy)

Spoke deploy / onboarding (`seed.sh`) should:

- Ship `workspace-templates/brand/BRAND.template.md` into the seed image and into
  `~/.openclaw/workspace/templates/brand/BRAND.template.md` at boot
- Create workspace `BRAND.md` from that template when missing (DRAFT; tenant
  slug/client + website placeholder only — never overwrite existing/LOCKED)
- Migrate invalid agent-generated lowercase `brand.md` only when no `BRAND.md` exists
- Wiki Marketing markdown pack → `docs/marketing/` when present

Agents still run this skill to fill evidence from the customer website. Local spoke can run this skill manually if seed left DRAFT placeholders.
