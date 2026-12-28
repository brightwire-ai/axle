# Project Management Workflow MVL: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | carlos (main) |
| Reviewer(s) | reviewer (Gabriela); casey (human) |
| PRD | `docs/prd/pm-workflow-mvl-prd.md` |
| Date | 2026-09-25 |
| Cost estimate | dev: 50 USD, 12 hours · run: < 100 USD/month |

## Changed on
2026-09-25

## 1. Summary
This plan implements the Minimum Viable Loop (MVL) for the hub's project management workflow. It closes the circuit between deterministic rule detection (Sweep/Fast Path) and automated agent turns (run-turn), ensuring that stalls are resolved without human "nudges."

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub Mode | `mode: comment` | `your-org-fleet:hub/values.yaml` |
| Sweep | Built without `directives` client | `axle:services/control-api/src/server.js:131` |
| Fast Path | Built with `directives`, but cooldown is 900s | `axle:services/control-api/src/server.js:134` |
| run-turn | No USD or tool-call caps enforced | `axle:services/control-api/src/directives.js:34` |
| Triage Scope| Missing `requests:triage` scope | `axle:services/control-api/src/scopes.js` |
| API Routes | Missing IdP endpoints | `axle:services/control-api/src/app.js` |

## 3. P0 preliminary research
The preliminary research (Finding F01-F99) confirmed that while the detection logic is active, the execution path is blocked by missing client injection and a lack of safety caps.

### 3.1 Questions the plan depends on
| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Can Elena use Planka? | Engineering needs to move cards. | Blocked: User not found in project. | open |

## 4. Target design
The hub will switch to `mode: act`. The Sweep will be injected with the `directives` client. `run-turn` will enforce a default 0.50 USD cap and 20 tool-call limit per turn.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| 1 | PF-01: Switch hub to `act` mode | main (runner) | P3 | `fleet:hub/values.yaml` set to `act`. | 0.5h |
| 2 | F02 fix: Pass `directives` to Sweep | engineering (runner) | 1 | `server.js` passes `directives` to Sweep. | 1h |
| 3 | PF-07: USD and tool-call caps | engineering (runner) | 2 | `directives.js` enforces turn caps. | 2h |
| 4 | SK-01 to SK-11: Skill revisions | main (runner) | 1 | Skills aligned with `run-turn` session keys. | 8h |

## 6. Verification and acceptance
- Project reaches `status: done` on the hub with zero human nudges.
- `run-turn` directives show successful wake and report.

## 7. Cost estimate
- dev: ~50 USD (Grok-4.5 / Gemini-2.5-Pro)
- run: ~100 USD/month for automated oversight.

## 8. Risks, rollback and open questions
- **Risk:** Loop runaway. **Mitigation:** PF-07 safety caps.

## 9. Sources
- `axle:docs/prd/pm-workflow-mvl-prd.md`
- `axle:docs/plan/pm-workflow-skill-plan.md`
- `axle:services/control-api/src/server.js`
- `axle:services/control-api/src/directives.js`
- `axle:services/control-api/src/app.js`
- `axle:services/control-api/src/scopes.js`
- `your-org-fleet:hub/values.yaml`
