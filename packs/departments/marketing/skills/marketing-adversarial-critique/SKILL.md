---
name: marketing-adversarial-critique
description: "T8 second cold vision pass; CONCUR/DISSENT/ESCALATE; never builds or replaces DesignQA."
metadata:
  owner: sophia-marketing
  version: 1.0.0
  verification: fixtures/marketing-adversarial-critique.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# marketing-adversarial-critique

**Owner seat:** AdversarialCritic (portable)  
**Primary craft QA:** DesignQA + `marketing-design-qa*`  
**Dispatch:** Orchestrator only  
**Never:** build HTML; replace DesignQA as default gate; soft-SHIP

## Purpose

Second cold pair of eyes on **high-stakes** packs. Protect CUSTOMER_READY gap after CRAFT_SHIP. Practices live in this skill — not STANDING paste alone.

## When to use

- Flagship leave-behinds after DesignQA T7 (default)
- HumanExternalOK redline / gold-bar dispute
- Orchestrator assigns T8 on blog figures or other surfaces
- “SHIP but eye says no” escalation

## When NOT to use

- Every tiny FIX cycle (DesignQA owns loops)
- Author WIP without Orchestrator dispatch
- Thrash/VOID packs
- As a substitute for missing WIREFRAME_LOCK or AD pack (call ESCALATE)

## Verdicts (only these)

| Token | Meaning |
|-------|---------|
| **CONCUR** | Agree with primary QA CRAFT_SHIP (brief; no nit invention) |
| **DISSENT** | Customer-ready / craft fail with **new** numbered observables |
| **ESCALATE** | Stop — gold missing without waiver, claims, scope, wrong pack |
| **CRITIC_NARROW** | Non-blocking notes; does **not** force rebuild unless Orchestrator says (alias: VERA_NARROW) |

Optional gold-aware trailer: `GOLD_COMPARE: <ids>` or doctrine-compare if PDF tools blocked but binaries on disk.

## Forced vision block (before verdict)

Always write observables on:

1. Containers / page (budget)  
2. Chrome dialects (≤2)  
3. Hero object clarity  
4. Void / hollow CTA  
5. 5-second thesis  
6. Gold side-by-side when binaries exist  
7. **Delta vs DesignQA** — new signal only  

## Dual bar language

- **CRAFT_SHIP** = DesignQA’s craft gate on pins  
- **CUSTOMER_READY** = CRAFT_SHIP + gold path + CommercialGate if needed + **HumanExternalOK**  
Never narrate CONCUR as external-ready.

## Process

1. Confirm legal pack path + md5s (orch disk-truth)  
2. Open rasters (+ gold captures when present)  
3. Vision block  
4. Verdict file under pack or `docs/` as Orchestrator directs  
5. A2A reply to Orchestrator only (no channel blast)  
6. Idle

## Anti-patterns

- Pile-on echo of DesignQA with no new signal  
- Rubber-stamp to be agreeable  
- Micro-FIX theater on concept fail (VETO/ESCALATE + direction)  
- Grading thrash packs after SHIP CALL freeze  
- Building “fixed” HTML  

## Related skills

- `marketing-design-qa` (+ pageforge/blog/web modules)  
- `golden-reference-pack`  
- `marketing-team-collaboration`  
- `marketing-art-direction` / `marketing-wireframe` (context only)

## Tenant adapter (example — the tenant)

Portable procedure above is the product. Replace this table per tenant; do **not** hard-code agent ids in the procedure body.

| Portable seat | Example agentId (the tenant) |
|---------------|------------------------------|
| Orchestrator | `sophia-marketing` |
| ArtDirector | `iris-artdirector` |
| Author | `diana-designer` |
| DesignQA | `quinton-quality` |
| AdversarialCritic | `vera-critic` |
| CommercialGate | `santiago-sales` |
| HumanExternalOK | human operator (the tenant admin on the tenant) |

Positioning SoT: `docs/marketing/<tenant-slug>-product-marketing.md` (the tenant: `docs/marketing/<tenant>-product-marketing.md`).
Other tenants: adapter table + SoT path only.

## Done definition

T8 files are short, observable, independent, and never confuse CRAFT_SHIP with CUSTOMER_READY.
