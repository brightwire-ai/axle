---
name: product-marketing-foundation
description: "Create and maintain the product marketing Source-of-Truth (SoT) document — ICP, positioning, differentiation, objections, proof points, claims freeze. Other marketing skills MUST read this before craft."
metadata:
  owner: sophia-marketing
  version: 1.0.0
  verification: fixtures/product-marketing-foundation.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# Product Marketing Foundation

**Patterns-only skill.** No upstream vendor install. Extracted and rewritten from
public marketing skill packs (marketingskills/product-marketing, copywriting, cro)
with the tenant-owned paths, workflow, and push-back gate.

## Purpose

Give every marketing agent and craft skill a **single shared positioning artifact**
to read before producing copy, decks, pages, or campaigns. Eliminate freestyle
claims, vague ICPs, and unsubstantiated differentiation by making the SoT the
mandatory first read.

**Canonical SoT path (workspace):**

```
docs/marketing/<tenant>-product-marketing.md
```

This is the the tenant instance. Tenant-specific SoTs (for spoke/client work)
live at `docs/marketing/<tenant-slug>-product-marketing.md` following the same
template.

## When to use

- Creating or updating the positioning SoT for the tenant or a tenant
- Starting a new marketing project (Orchestrator loads this before brief)
- Answering "who is our ICP?", "what's our differentiation?", "what claims are locked?"
- Onboarding a new marketing agent seat that needs product context
- Resolving a positioning disagreement during craft

## When NOT to use

- One-shot copy tweaks with an already-locked brief (read the SoT, don't re-author it)
- Brand visual/voice tokens (use `brand-extraction` — tokens ≠ positioning)
- Coding or infra work

## Split of truth

| Layer | Artifact | Owner |
|-------|----------|-------|
| Positioning SoT (ICP, offer, claims, differentiation) | `docs/marketing/<tenant>-product-marketing.md` | This skill |
| Brand tokens (visual, voice, palette) | `BRAND.md` + `brand-extraction` skill | `brand-extraction` |
| Marketing collaboration spine (seats, topology, SHIP-lock) | `marketing-team-collaboration` skill | That skill |
| Craft checklists (copy, CRO) | `docs/marketing/checklists/*.md` (P2) | Future |

**Brand-extraction is complementary, not a substitute.** Brand tokens (palette,
typography, voice adjectives) are not positioning (ICP, offer, why-we-win, claims).
Both are needed; they have different half-lives.

## Workflow

### Step 1: Load existing SoT

Read `docs/marketing/<tenant>-product-marketing.md` (or tenant path).

- If it exists: summarize current state, note `status` (DRAFT | LOCKED), review
  changelog. Ask which sections need updating.
- If it doesn't exist: create it using the template below. Draft from known
  product facts, public site, and prior work — mark gaps explicitly.

### Step 2: Draft / gap-fill

Work through each required section (below). For each:

1. Pull from known sources (product docs, site, the tenant admin input, prior briefs)
2. Draft honest content — **no invented customer quotes, no fabricated metrics**
3. Mark unknowns as `UNKNOWN` or `GAP: <what's needed>`
4. Note where the tenant admin or CommercialGate must validate

### Step 3: Mandatory push-back pass (anti-sycophancy gate)

**Before saving or marking LOCKED, run this mechanical checklist against every
section.** This is not optional. Push back on:

| # | Check | Fail action |
|---|-------|-------------|
| PB1 | ICP is specific (industry, size, role, scenario) — not "companies that want AI" | Flag VAGUE_ICP; ask for narrowing |
| PB2 | Every claim has a proof source (metric, customer, demo, public doc) or is marked UNVERIFIED | Flag UNVERIFIED; remove or annotate |
| PB3 | Anti-persona exists — who is NOT a fit and why | Flag MISSING_ANTI_PERSONA; draft one |
| PB4 | Alternative/status quo section names what customers do without us (not just competitor list) | Flag MISSING_ALTERNATIVE; ask "what do they do today?" |
| PB5 | Differentiation is specific (not "better/faster/ai-powered") — names the capability gap | Flag VAGUE_DIFF; ask "what exactly can't they do with the alternative?" |
| PB6 | Objections include top 3 real sales objections with responses | Flag THIN_OBJECTIONS; ask sales/the tenant admin |
| PB7 | No invented customer quotes or testimonials | Flag FABRICATED_QUOTE; remove immediately |
| PB8 | Claims freeze section identifies which claims are CommercialGate-locked vs external-OK | Flag MISSING_CLAIMS_GATE; add |
| PB9 | Brand pointer references `brand-extraction` tokens, not re-defining them | Flag BRAND_DUPLICATION; remove and pointer only |

**If any check fails, the SoT stays DRAFT** and the push-back notes are appended
to the changelog. LOCKED requires all checks passed (or explicitly waived by the tenant admin
with a noted reason).

### Step 4: Write status + changelog

- Set `status: DRAFT` or `status: LOCKED` at the top of the SoT
- Set `last_updated: YYYY-MM-DD` (ISO date)
- Maintain changelog at the bottom (newest first, one line per revision):
  - `v1 (2026-08-25) — Initial DRAFT from product-marketing-foundation skill.`
  - Future: `v2 (YYYY-MM-DD) — <what changed and why>.`
- **Pure typo fix:** no version bump, no changelog entry. Every substantive
  change bumps version and gets an entry.

### Step 5: Notify downstream

After saving, tell the Orchestrator (or the tenant admin) which sections changed so craft
seats can re-read. The SoT is the shared context — a dated paper trail of what
changed and why is worth keeping.

## Required SoT sections

The canonical SoT document must contain these sections (template in `docs/marketing/<tenant>-product-marketing.md`):

| # | Section | What it captures |
|---|---------|-----------------|
| 1 | Product Overview | One-line description, what it does, product category, product type, business model |
| 2 | ICP / Personas | Target company type, decision-makers, primary use case, JTBD, personas (B2B) |
| 3 | Problems & Pain Points | Core challenge, why current solutions fall short, cost of inaction, emotional tension |
| 4 | Alternative / Status Quo | What customers do without us (not just competitor names) — direct, secondary, indirect |
| 5 | Differentiation / Why We Win | Key differentiators, how we solve differently, why that's better, why customers choose us |
| 6 | Pricing Posture (high-level) | Business model, pricing approach, packaging — not exact price lists |
| 7 | Objections | Top 3+ sales objections with responses |
| 8 | Anti-Persona | Who is NOT a good fit and why |
| 9 | Proof Points | Metrics, customers/logos, testimonials (only real, verified), value themes |
| 10 | Claims Freeze | Which claims are CommercialGate-locked, which are external-OK, which are UNVERIFIED |
| 11 | Brand Pointer | Reference to `brand-extraction` BRAND.md — tokens are NOT positioning; complementary |
| 12 | Changelog | Version history, newest first |

## Hard rules

- **Other marketing craft skills read the SoT first.** This is the foundation dependency.
- **No invented quotes or metrics.** Mark UNKNOWN/GAP rather than fabricate.
- **LOCKED requires push-back pass clean** (all checks passed or admin-waived with note).
- **Claims freeze is enforced by CommercialGate**, not this skill. This skill identifies
  which claims exist and their verification status.
- **Brand tokens ≠ positioning.** Brand-extraction owns visual/voice; this skill owns
  ICP/offer/why-we-win/claims.
- **Patterns-only.** No `npx skills add`, no clawhub, no vendor install.

## Related skills

| Skill | Relationship |
|-------|-------------|
| `marketing-team-collaboration` | Orchestrator MUST load foundation SoT before Author craft |
| `brand-extraction` | Complementary — brand tokens (palette, voice) ≠ positioning (ICP, offer, claims) |
| Cross-review | Not marketing claims review; this skill handles positioning review |

## Dependency graph

```
product-marketing-foundation (SoT)
  ├── marketing-team-collaboration (Orchestrator loads SoT before brief)
  ├── copy / CRO checklists (P2 — read SoT before writing)
  ├── launch / campaign craft (read SoT first)
  └── brand-extraction (complementary, not dependent)
```

**Rule:** Foundation → craft. Craft skills that produce copy, pages, decks, or
campaigns without reading the SoT first are in violation.

## P2 pointer

Slim owned checklists for copywriting and CRO (pattern-extracted from upstream,
the tenant voice, claims freeze pointer to CommercialGate) will live at:

```
docs/marketing/checklists/copywriting.md
docs/marketing/checklists/cro.md
docs/marketing/checklists/README.md
```

These are P2 deliverables (2026-08-25), not this skill. One-line pointer only.
See `docs/marketing/checklists/README.md` for the index.
