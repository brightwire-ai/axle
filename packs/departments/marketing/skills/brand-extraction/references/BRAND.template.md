# BRAND.md — {{COMPANY}} Brand Contract

> **Agent-operational source of truth** for brand identity, tokens, hard rules, claims language, and channel pointers.
> Read this **before** building or QA'ing any marketing asset.
>
> Human narrative: Pulse Wiki → **Marketing** (seeded at onboarding).  
> Engine geometry (page size, EMU, Ghost CSS shell): lives in engine skills — **not** here.

| Field | Value |
|-------|--------|
| **Tenant / slug** | `{{SLUG}}` |
| **Company** | {{COMPANY}} |
| **Version** | `0.1.0-draft` |
| **Status** | **DRAFT** — not locked; human must approve palette + claims before LOCKED |
| **Owner** | {{BRAND_OWNER}} |
| **Editors** | {{EDITORS}} |
| **QA consumer** | {{QA_OWNER}} |
| **SE consumer** | {{SE_OWNER}} |
| **Website** | {{WEBSITE}} |
| **Last locked** | — |

### Authority (when files disagree)

1. **This file** (`BRAND.md`) — operational contract  
2. **Engine kits** — tokens only; cannot invent new brand colors/type  
3. **Pulse Wiki → Marketing** — human mirror; if it conflicts with Hard Rules here, **this file wins** until Wiki is updated  

### Out of scope here

- Engine-specific geometry (Paged.js margins, Slides EMU, Ghost theme files)
- Pixel QA recipes

---

## 1. Identity

### Who we are
{{WHO_WE_ARE}}

### Category
{{CATEGORY}}

### Buyer
{{BUYER}}

### Core reframe / wedge
{{WEDGE}}

### Personality (ship filter)

| Trait | Means | Does not mean |
|-------|--------|----------------|
| {{TRAIT_1}} | | |
| {{TRAIT_2}} | | |
| {{TRAIT_3}} | | |

### Product / platform names (locked)

| Name | Role |
|------|------|
| {{PRODUCT_1}} | |

### Adoption ladder (if applicable)

1.  
2.  
3.  
4.  

---

## 2. Visual tokens

### 2.1 Palette

> Extract from website CSS + logo. Confirm with human before LOCKED.

| Token | Hex | Role |
|-------|-----|------|
| `primary` | `{{PRIMARY}}` | |
| `primary-dark` | `{{PRIMARY_DARK}}` | |
| `accent` | `{{ACCENT}}` | Accent only unless human approves text use |
| `surface` | `{{SURFACE}}` | |
| `text` | `{{TEXT}}` | |
| `muted` | `{{MUTED}}` | |
| `border` | `{{BORDER}}` | |

**Status colors:** define only if needed; avoid raw traffic-light defaults unless brand uses them.

### 2.3 Type

| Role | Family | Notes / fallbacks |
|------|--------|-------------------|
| Heading | `{{FONT_HEAD}}` | |
| Body | `{{FONT_BODY}}` | |

### 2.4 Logos

| Variant | Path / URL | Use on |
|---------|------------|--------|
| Primary | | Light backgrounds |
| On-dark | | Dark backgrounds |
| Mark / favicon | | |

**Tier 1 masters** vs **Tier 2 delivery copies** — never treat CDN copies as the only master.

---

## 3. Hard rules (auto-fail)

Start from Brightwire defaults; delete inapplicable; add regulated constraints.

- [ ] No unapproved palette systems  
- [ ] Accent-as-body-text on light only if explicitly allowed below  
- [ ] Logo variant matches background  
- [ ] No banned faces outside §2.3  
- [ ] Claims must pass §4  

**Tenant-specific hard rules**

-  

---

## 4. Voice & claims

### Voice
{{VOICE}}

### Banned language
- Unsourced ROI / guaranteed outcomes  
- {{BANNED_EXTRA}}

### Claims freeze
Sales-facing assets require human or SE freeze before external-OK: {{CLAIMS_FREEZE_PROCESS}}

---

## 5. Channel map

| Channel | Engine on this tenant | Notes |
|---------|----------------------|-------|
| Human brand home | Pulse Wiki → Marketing | Always seed |
| Agent contract | `BRAND.md` | Always |
| Decks | {{DECKS}} | |
| PDFs / one-pagers | {{PDFS}} | |
| Website | {{WEBSITE_ENGINE}} | |
| Email | {{EMAIL}} | |

---

## 8. Onboarding / extraction schema

When cloning for a customer, replace values; **keep section numbers stable**.

**Extraction checklist**

1. Screenshot home + key landing  
2. Palette candidates from CSS + logo  
3. Type families  
4. Logo masters  
5. Tone samples (3 headlines, 3 body)  
6. Product names + regulated claims  
7. Human confirm before LOCKED  

**Do not** mark LOCKED without human review of palette + claims.

---

## 9. Quick preflight (author/QA)

- [ ] Tokens match §2  
- [ ] Hard rules §3 clean  
- [ ] Claims §4 respected  
- [ ] Channel-appropriate engine  
- [ ] Versioned preview for human reviewers  

---

*Template v1 — 2026-08-21 — fleet brand onboarding seed. Status must remain DRAFT until human lock.*
