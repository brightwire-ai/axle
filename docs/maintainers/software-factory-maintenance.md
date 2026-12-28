# Software Factory for platform maintenance

This page explains how the platform repository applies the same Software Factory controls built for hub and spoke builds ([Secure software factory](../architecture/secure-software-factory.md) and [Software Factory module PRD](../prd/software-factory-module-prd.md)) to maintain the platform itself. Pre-dispatch backlog analysis, issue clustering, dependency sequencing, and planning live in [maintainer-planning.md](maintainer-planning.md), and end-to-end issue lifecycle coordination lives in [issue-work-coordination.md](issue-work-coordination.md).

This page does not name a deployment, a tenant, or a person. Repository-specific identities, teams, and merge authority live in [MAINTAINER.md](../../MAINTAINER.md).

## Core principle: verify outside the authoring loop

The central rule of the Secure Software Factory is that **the more of the loop an agent runs, the less that agent's own judgment is the control**. For platform maintenance, that means four distinct roles never collapse into one session:

1. **Author** (coding agent, hub runner, or external contributor) writes the diff and repro test inside a bounded scope and opens a **draft** pull request.
2. **Deterministic Verifier** (CI aggregator `ci required` in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) runs static checks, secret scanning, layering checks, unit/contract tests, Helm chart and CEL admission validation, and conformance fixtures on the exact head commit.
3. **Independent Reviewer** (separate model family in a read-only checkout, plus peer maintainer cross-review) interrogates the diff against the issue's acceptance criteria, checks blast radius, and verifies the repro-first evidence without write access to the branch.
4. **Release Promoter** (post-merge testbed verification + Core Owner signing) promotes only verified, immutable, digest-pinned manifests from `main` to signed `vX.Y.Z` tags.

## Decoupling integration (`main`) from release promotion (`vX.Y.Z`)

Public open-source repositories must handle untrusted fork pull requests and concurrent agent pull requests without serializing every change through a single live cluster:

```mermaid
flowchart LR
  pr["Pull request (agent or fork)"] --> ci["Pre-merge: ci required + SF evidence + independent review"]
  ci --> mq["GitHub Merge Queue -> main"]
  mq --> manifest["Signed releases:main manifest"]
  manifest --> testbed["Post-merge: automated testbed adoption + conformance"]
  testbed -->|pass| tag["Core Owner cuts signed vX.Y.Z tag"]
  testbed -->|fail| revert["Auto-revert or fix-forward on main"]
  tag --> fleets["Installations adopt signed vX.Y.Z"]
```

- **Pre-merge (fast, zero cloud credentials):** Every pull request — including external forks — runs deterministic checks in CI. No fork pull request ever receives cloud OIDC tokens.
- **Pre-merge cloud sandbox (exception only):** Only pull requests touching cloud-provider-specific paths that CI cannot simulate request the sandbox workflow, and only after a trusted organization maintainer authorizes the protected GitHub Environment.
- **Post-merge testbed (primary live gate):** Merging to `main` publishes a signed development manifest (`releases:main`). The non-customer testbed adopts that exact manifest automatically, runs the full conformance and acceptance suite, and posts structured evidence on the testbed issue ([coordination protocol](coordination-protocol.md)). A failed build is reverted or fixed forward on `main` and is never tagged for public release.
- **Public release (`vX.Y.Z`):** Releases are cut on a schedule from manifests that already passed live testbed verification. Core Owners review one verified release train rather than every routine pull request.

## How hub Software Factory controls map to platform pull requests

| Software Factory control | Hub / spoke build lane | Platform repository (`main`) maintenance |
|---|---|---|
| Bounded brief & scope (SSF F3, F9) | Card `BRIEF`, `SCOPE`, `VERIFY`, `BUDGET` | GitHub issue acceptance criteria + `AGENTS.md` + narrow PR scope |
| Forced draft & checkpoint (SSF F10) | Runner opens draft PR, never merges | Coding agents and runners open draft PRs; marking ready triggers `ci required` |
| Deterministic checks (SSF F5) | Runner `VERIFY` + repo CI | Aggregator check `ci required` (lint, secrets, layering, unit, charts, conformance, dependency review) and `DCO sign-off`, both pinned to GitHub Actions |
| Proof of done (SF-P1) | Append-only evidence record on run | Repro-first test proof, `VERIFY` outcomes, and blast-radius note on PR |
| Adversarial & independent review (SSF F1, SF-P3) | Separate-family reviewer posting `axle/independent-review` | `axle/independent-review` status pinned to head SHA + peer `## Cross-review` |
| Factory self-protection (SSF F11) | Core paths require human approval | Narrowed Red Trusted Computing Base (TCB) in [`.github/tier-rules.yml`](../../.github/tier-rules.yml) and [`.github/CODEOWNERS`](../../.github/CODEOWNERS) |
| Offline regression evals (SF-P2) | Blind baseline-vs-candidate eval on packs/skills | `modeleval` and `runner-eval` fixtures in CI for pack, skill, and router changes |
| Post-deploy signal feedback (SF-P4, SF-P7) | Canary soak and distilled lessons | Post-merge testbed Hub Admin Agent report (`hub-verify: PASS` / `hub-verify: FAIL`) + watcher-filed `needs-triage` issues |

## Keeping the human bottleneck small

- **Narrow the Red tier to the TCB:** Only changes that can alter CI/workflows, merge policy, admission/RBAC/NetworkPolicy/secrets templates, auth/OIDC/runner enforcement, Terraform IAM, release signing, or legal/governance files require Core Owner approval.
- **Let Yellow move on verified evidence:** Routine features, bug fixes, refactors, ordinary Helm chart changes, and non-TCB service code merge through the Merge Queue once the four Yellow locks hold on the head SHA — freeing Core Owners to focus on TCB security reviews, architecture decisions, and signed releases.
- **Run hub coding runners on the platform repo under the same rules:** When the hub's own Software Factory dispatches `card/*` (`src:factory`) pull requests against this repository, those runs receive no bypass — they pass through the exact same `ci required`, independent review, and TCB Red gates as any other contributor.
