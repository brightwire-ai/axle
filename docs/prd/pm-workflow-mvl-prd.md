# Project Management Workflow: Minimum Viable Loop (MVL) — PRD

- **Status:** Draft, 2026-09-25.
- **Date:** 2026-09-25
- **Author:** carlos-admin

## 1. Problem
The standardized project-management workflow doctrine is sound, but the execution loop remains open (Findings F01-F99 in the skill plan). Wakes are not issued, routing is often incorrect, and turns lack budget controls. No project has yet run end-to-end in `mode: act` without manual intervention.

## 2. Goal
Prove the minimum viable loop (MVL) on the hub by running one project from intake to closeout in act mode, including the platform fixes and skill revisions required to close the circuit.

### Success Metrics
- **Completion:** One project reaches `status: done` on the hub with zero human "nudges" (manual moves or pings) beyond designed gates.
- **Wakes:** 100% of finding rules (Sweep) and event triggers (Fast Path) that require a turn issue a successful `run-turn` directive.
- **Safety:** Every MVL turn respects its USD and tool-call caps.
- **Latency:** Mean time from event to wake < 15 minutes.

## 3. Current State
- Hub runs in `mode: comment`.
- Sweep built without `directives` client (F02).
- Routing logic ignores the work card `owner` (reviewer) and treats humans as agents (F08, F11).
- `run-turn` directives lack USD/tool caps (F94).

## 4. Minimum Viable Loop (Scope)
The MVL covers Wave 0 and Wave 1 platform items plus the primary stage-skill revisions.

### Platform (Waves 0 & 1)
- **PF-01:** Hub switch to `mode: act`.
- **F02 fix:** Pass `directives` to the Sweep constructor in `server.js`.
- **PF-05:** Role-based wake routing (author/owner/reviewer).
- **PF-07:** USD and tool-call caps in `directives.js` and sidecar.
- **PF-12:** Conformance test for lists, labels, and comment shapes.

### Skills (Train A)
- **SK-01 to SK-11:** Revisions to `board-conventions`, `project-intake`, `prd-draft`, `critical-review`, `implementation-plan`, `cards-from-plan`, `card-execute`, `coder-dispatch`, `human-gate`, `project-close`, and `workflow-board` to align with the platform loop.

## 5. Users and Scenarios
- **Author (Persona):** Carlos (main) drafts PRDs and plans.
- **Reviewer (Persona):** Gabriela (reviewer) provides independent verdicts on a different model family.
- **Implementer (Coder):** Elena (engineering) or coding runners execute work cards.
- **Human:** Casey answers decision-blocking questions on the card.

## 6. Risk Class: R1
The MVL project is routine platform automation (docs and skills) but user-visible and involves changing the hub mode to `act`.

## 7. Rollout and Verification
- **Rollout:** Hub first (MVL), then tenant-a-energy, then brightwire.
- **Verification:** The "Project workflow MVL" board itself is the testbed.

## 8. Non-goals
- Spoke rollout (Phase 2).
- Non-repo document providers (Drive/SharePoint).
- Pulse projects read model refinements.

## 9. Sources
- brightwire-ai/axle:docs/plan/pm-workflow-skill-plan.md
- brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md
- brightwire-ai/axle:docs/templates/prd-template.md

## 10. Alternatives Considered
- **Full Fleet Rollout:** Implementing Wave 0–4 across all spokes immediately. Rejected: Too high risk; high chance of "woken, never acted" failure mode recurring at scale without the Wave 1 safety caps (PF-07).
- **Status Quo (Comment Mode):** Continuing to run the hub in `mode: comment`. Rejected: Does not fulfill the goal of standardizing automated execution or resolving the open loop.
- **Custom Department Loops:** Allowing each department pack to define its own execution loop. Rejected: Violates the PRD 9.1 requirement for platform-standardized doctrine and metrics.
