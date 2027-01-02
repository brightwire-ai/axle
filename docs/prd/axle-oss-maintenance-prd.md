# PRD: Maintaining open-source Axle with AI assistants

| Field | Value |
|---|---|
| Status | v0.9, 2026-12-07. Docs only. Nothing in this document is built, configured or deployed. v0.9 records the Decision 2026-12-07: Tenant A is the feature testbed, where a change lives, how work is directed, and what a hub admin does when a platform gap blocks them. v0.8, 2026-12-05, records the Decision 2026-12-05 (a fully open platform, published as a fresh repository by cut-over, Apache-2.0 with DCO, and the maintainer starting now on the private repository) and turns section 16 into the single decision register. v0.7, 2026-11-16: v0.6 folded in the federated maintenance and release-adoption draft, so this is the single PRD for maintaining Axle and for getting a fix adopted by every hub. The premium-model review (Claude Fable 5) ran on 2026-11-11 against v0.1; its findings are applied and listed in section 17. A second premium review (Claude Fable 5.2, 2026-11-15) ran against v0.4 and found six must-fix items. v0.7 applies them: as design where they fit Casey's decisions, and as open decisions where they would change one (OSS-D20 to D23 new, OSS-D15 back for confirmation). Its should-fix items S1 to S7 are not applied yet (section 17). v0.7 itself has not been reviewed. Casey decided hosting and identity on 2026-11-11 (`#hub-ops`), a role split on 2026-11-13 (`#your-org-ops` thread `hwbwsomfr3yhure8g1sreb9k1o`), and on 2026-11-15 replaced that split with a single **product agent**: the agent harness that maintains `brightwire-ai/axle`, with no named persona, acting on GitHub only as `axle-maintainer[bot]`, and either writing code itself or delegating to a coding runner (OSS-D1, D3, D4 decided; OSS-D15's surface decided, its timing still gated; OSS-D16 to D23 new; change log in section 17). License and DCO/CLA (OSS-D13) stay open for Casey. The decisions of 2026-12-07, 2026-12-05 and 2026-11-17 below supersede the body where they disagree, the newer one first. What is still open is in the section 16 register |
| Owner | platform (Casey, lead maintainer) |
| Author | Claude Code (Opus 5.5) on the Mac Studio, for Casey, card [OSS-MAINT-PRD](https://boards.axle.example.com/cards/9000000000000001140) |
| Origin | Hub Mattermost `#hub-ops`, thread `bzss8mu4yfbb3xqn1aaiimsehh`. The hub admin assistant posted an issue-intake proposal; Casey replied (2026-11-11): "create a PRD with your recommendations and let's have it reviewed by a premium model. I'm still not clear on how to manage the ecosystem. How do open source projects get maintained in this post AI environment? Should this not be tied to the Brightwire Axle deployment since really you're the hub admin assistant tied to this GCP Axle deployment? Or are you the assistant for me to maintain the entire project? And maybe we can test new features or bug fixes?" Role-model decisions: 2026-11-13 (Mattermost `#your-org-ops`, thread `hwbwsomfr3yhure8g1sreb9k1o`) split the role between an accountable persona and a bot execution lane; 2026-11-15 (Casey, direct instruction to the reviewing Claude Code session) replaced the split with a single product agent |
| Builds on | The card's RECOMMENDATIONS 1 to 6 (2026-11-11) |
| Related | [Hub admin assistant kit](hub-admin-assistant-kit-prd.md), [Azure enterprise deployment](azure-enterprise-deployment-prd.md) (D3, scoped GitHub Apps), [MSP access](../runbooks/msp-access.md) (A18 issues-only App), [ADR-006](../adr/ADR-006-operating-model.md), [ADR-015](../adr/ADR-015-hub-admin-routines-on-the-server.md), [ADR-016](../adr/ADR-016-tenant-c-is-the-canary.md), [canary spoke runbook](../operations/canary-spoke.md), [release and deploy](../architecture/release-and-deploy.md), [merge classes](../plan/merge-classes-plan.md), [reviewer seat](reviewer-seat-prd.md), [agent-runner work topology](agent-runner-work-topology-prd.md), [hub runners runbook](../runbooks/axle-mcp-hub-runners.md), [repo edits skill](../skills/hub-admin/repo-edits/SKILL.md) (governed issue intake), [spoke acceptance skill](../skills/hub-admin/spoke-acceptance/SKILL.md), [fleet operations guide](../operations/fleet-operations-guide.md), [platform PRD](axle-platform-prd.md) sections 13.4 and 21 |
| Priority | Behind the Tenant A Azure and Tenant D Azure deployments (Casey's order). Phase 0 hygiene items can land earlier only if they cost no deployment time |

## Decision 2026-12-07

Casey decided this on 2026-12-07 in a Claude Code session ("make the Tenant A deployment the primary sandbox testbed for new features", then "Proceed with your recommendations"). It supersedes the earlier decisions and the body where they disagree.

1. **Tenant A is the feature testbed (OSS-D25, [ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md)).**
   - Tenant A runs the newest signed `main` build on a weekday schedule, with every new feature switched on, and reports what each build proved.
   - On the Brightwire GCP hub the roster canary is `brightwire`, Brightwire's own spoke, not a customer.
   - Casey tags a build that passed both.
   - Customer installations adopt tags. An installation that has not cut over may adopt the exact build that last passed at Tenant A.
   - This replaces the Tenant C canary in sections 0, 5.4 and 9.1.
2. **Where a change lives decides its path (OSS-D26).**

   | The change | Where it lives | How it ships |
   |---|---|---|
   | An app, site page, dashboard or automation for a tenant's own users | The tenant's content repository | The spoke's agents build and publish it themselves, through the spoke build lane. This repository never sees it |
   | A skill, a specialist or an industry workflow | The installation's private packs, or a specialist that `main` creates at runtime | Stays private to the installation |
   | Configuration: a flag, sizing, a module, an MCP server | The installation's fleet repository | A fleet pull request by its hub admin |
   | A change to Axle itself: a tool, a module, an API, chart behaviour, or a bug fix | This repository | An issue filed through governed intake. It is built here, released, and adopted |

   - While this repository is private, an installation does not open pull requests on it, run a patched build of Axle, or keep a fork.
   - A prototype the installation already built may be linked from the issue as a reference. The fix is rebuilt here from `main`, generic and tested.
   - After publication, an installation's own engineers can contribute like any outside contributor (section 8.3, OSS-D22).
3. **How work is directed (OSS-D27).** The queue is the GitHub issues. An issue labeled `accepted` is work. Its priority label and milestone set the order, and its acceptance criteria define done.
   - **Casey** directs by deciding on the issue: accept, priority, milestone, criteria, or a comment. He may tell a hub admin assistant that already acts with his GitHub login to apply that decision for him in the session where he gives it.
   - **Casey's chat with the maintainer** is its console. There he can start or stop a run, ask for status, or name which accepted issue to work next. Decisions about an issue are not made there.
   - **Pedro** (`pedro-product`) works the feature queue for Casey. In a weekday product check he decides each open feature (accept it with criteria and a priority, defer it, or close it), and he drafts release notes. Until an earlier change gives him a write path, he sends Casey the decisions to apply.
   - **An issue assigned to a person** is being built in the internal development lane (section 5.5): Casey, or an assistant on his Mac, builds it directly and links the pull request. The maintainer does not dispatch an assigned issue.
4. **A hub admin blocked by a platform gap (OSS-D28).** The skill is [hub tickets](../skills/hub-admin/hub-tickets/SKILL.md#blocked-by-a-platform-gap).
   1. The assistant working with the hub admin files the issue, with the use case and acceptance criteria.
   2. It parks the blocked task on its card with the issue link, and moves to other work.
   3. The hub admin makes one choice:
      - nothing for a bug, which the maintainer accepts;
      - accept, for a feature;
      - "build it now", which goes to the internal lane.
   4. The fix returns through the testbed (item 1) and the installation's next adoption.
   5. The assistant resumes the task when the build reaches that installation.

   Patching the installation in place is not an option (item 2).

## Decision 2026-12-05

Casey (owner) decided this on 2026-12-05 by accepting the recommended defaults of a Claude Code session that first gathered the earlier threads, sessions and plans in one place. The program card is [OSS-PLAN](https://boards.axle.example.com/cards/9000000000000001144) (plan v5). This decision supersedes sections 0 to 17 and the 2026-11-17 addendum where they disagree. Section 16 is now the single decision register.

1. **A fully open platform.** Axle is published as one open repository: platform code, charts, Terraform modules, generic packs and skills, CI and release workflows, and docs. There is no Community and Enterprise split and no held-back enterprise code. What stays private sits outside the platform: each installation's fleet repository, tenant packs and customer content, and industry-specific packs and connectors. Brightwire sells deployment, managed hubs, support and industry packs, not access to the code. This supersedes the 2026-11-13 open-core plan (a private hub plus an extracted single-tenant Community repository) and `oss/EXTRACTION-PLAN.md`.
2. **A fresh repository by cut-over (OSS-D15).** Publication is a new public repository started from a reviewed snapshot of this one, not a visibility change of this one, because this repository's history, pull requests, issues and Actions logs name customers (section 10.1). At cut-over this repository is renamed `your-org/axle-archive` and stays private and read-only, and the public repository is created as `brightwire-ai/axle`, so fleet repositories, runner policies and the Axle MCP keep resolving the same name. Development continues in the public repository: there is one live product repository. Fleets move to the first public release tag at cut-over. `oss/INVENTORY.md` is the audit input. Its never class is the starting list of files to rewrite or leave out, re-reviewed because the release workflows must be public for the public repository to build itself. Its Community and Enterprise columns no longer decide anything.
3. **License (OSS-D13).** Apache-2.0, in [`LICENSE`](../../LICENSE) from v0.8. Outside contributions carry a Developer Certificate of Origin sign-off (`git commit -s`). No CLA.
4. **The maintainer starts now, on the private repository.** The Axle Maintainer of the 2026-11-17 decision goes live before publication. While the repository is private, its issues come from Brightwire's own installations and from Casey, which makes this the low-risk period in which to prove it. Once it is live, the Brightwire hub admin assistant stops triaging product issues and files `from:hub` issues like any other installation. The hostile-input qualification (seeded injection, spam and security issues) runs before cut-over, not before go-live.
5. **Installation bugs need no product acceptance.** The maintainer accepts a `bug` or `deploy-support` issue that an installation filed, once it has reproduced the problem or confirmed that the evidence on the issue is enough to act on, and sets its priority. Features still wait for Pedro or Casey; until Pedro has a tool that labels GitHub issues, Casey accepts them. This removes a stall in the 2026-11-17 design, where nothing could be dispatched because the only party allowed to accept an issue had no way to label it.

**Phases (plan v5).** They replace the section 14 table where the two disagree. Its phase 1 entry gate (the Azure customer installations cut over first) no longer applies.

| Phase | What happens | Done when |
|---|---|---|
| 1 Maintainer live | Casey creates the bot's account and GitHub identity ([MAINTAINER.md, Identity](../../MAINTAINER.md#identity)). The maintainer works installation issues on the private repository | Two weeks of installation issues triaged the same business day, with fixes drafted for accepted bugs |
| 2 Readiness | The maintainer works the publication-readiness issues in the milestone **Public launch**: community files, the customer-reference scrub, a public distribution registry, the snapshot export and the launch test | Every Public launch issue is closed |
| 3 Cut-over | The section 10.1 checklist and the hostile-input qualification; then Casey renames this repository, creates the public one and pushes the snapshot | Casey approves the launch-test evidence and makes the first public push |
| 4 Steady state | The maintainer works the public queue. Installations adopt releases by exact pin (section 9.5) | A monthly review of triage speed, merged fixes, spend and Casey's hours |

**The launch test** is the deployment picture Casey described on 2026-12-04: someone with an empty Azure subscription and a local AI assistant installs Axle from the public repository alone, with no Brightwire credential, private registry or private package. Publication waits on that evidence, not on a date.

## Decision 2026-11-17

Casey (owner) decided this on 2026-11-17. The work record is hub card [OSS-MAINT-BOT](https://boards.axle.example.com/cards/9000000000000001145). This addendum supersedes the 2026-11-15 single product-agent model where the two disagree. Sections 0 through 17 are unchanged; read this addendum first. The bot's operating manual is [`MAINTAINER.md`](../../MAINTAINER.md).

**Independent maintainer.** A cloud Grok Bot named Axle Maintainer, not part of any Axle deployment, acts on GitHub only as `axle-maintainer[bot]`. That GitHub App is installed on `brightwire-ai/axle` only. The bot triages issues, replies in comments, and hands each accepted fix to a Cursor cloud agent, which opens a draft pull request. The bot does not code the fix on its own branch. A later option, selected with the `engine:cheap` label, is a GitHub Actions open-source coding agent on the Fireworks API. That engine is not wired. The default is `engine:cursor`. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. It does not handle a security report unattended, or hold Azure credentials.

**Pedro directs.** `pedro-product`, the Brightwire product spoke agent, sets direction on the GitHub project board. He triages labels, priority, and milestones, writes acceptance criteria, closes or defers issues, drafts release notes, and coordinates the Marketing and Sales spoke agents. He does not write product code, merge, or hold secrets. Nobody steers the maintainer from a side channel. Direction is the GitHub issue, its labels, and the project item. Casey can overrule Pedro by commenting on the issue.

**Casey keeps** merges, tags, IAM, and publishing.

**Tenant A sandbox (historical, 2026-11-17; not a current procedure).** Adding the label `test:tenant-a` to a pull request runs `.github/workflows/test-tenant-a.yml`. The workflow deploys that build to a Tenant A sandbox namespace (LMO Tenant A Energy demo, Azure AKS) with an OIDC federated credential scoped to the namespace, runs smoke tests, and comments on the pull request. Client id, tenant id, subscription id, and namespace are GitHub Actions variables on the `tenant-a-sandbox` environment, not secrets. The skeleton skips with a notice when those variables are unset. A later optional Tenant A MCP grant for the maintainer is read-only and diagnostic: health, versions and digests, logs, config without secrets, and job or queue status. It does not include document or chat content, and it has no write or deploy tools. Tenant A platform changes stay with the Tenant A hub admin assistant.

**Current state 2027-01-01.** The retired label `test:tenant-a` and `.github/workflows/test-tenant-a.yml` are not in this repository. Current catalog labels are `verify:testbed` and `needs-testbed-verify`. Governed intake applies `from:hub` on the platform hub, or the neutral `src:hub` label plus a private `issue_caller_links` row on a customer edge. The dated decisions above keep the wording recorded at the time.

Where this disagrees with sections 5 and 8, the addendum wins: product acceptance, priority, and release notes belong to Pedro, and the fix is a draft pull request from the coding agent. The App, the bot account, the GitHub environment, and the Azure federated credential are not created here.

## 0. Short answers to Casey's questions

1. **How are open-source projects maintained now that AI assistants exist?** The same way as before at the points
   that matter. Humans set direction, review, merge and release. Automation took the repetitive work long ago:
   labeling, stale-issue handling, dependency bumps, CI, release notes. AI assistants extend that layer to reading an
   issue, reproducing it, finding duplicates and drafting a first fix as a draft PR. Section 4 covers the practices
   this PRD borrows, and the failure mode the industry already hit: a flood of low-quality AI-written reports.
   One caveat up front: `axle` is a **private** repository today, and on 2026-11-13 Casey decided that **this
   repository**, not a fresh one, is the surface being prepared for public release (OSS-D15). The visibility change
   itself stays a human gate, and publication timing is gated on hygiene and audit: the section 10.1 checklist.
   v0.7 puts OSS-D15 back to Casey for confirmation, because a visibility change publishes far more than code.
   Until it is public, intake is customer hubs (A18) and internal reports, not a community flood.
   **Answered 2026-12-05:** publication is a fresh public repository cut over from a reviewed snapshot, and this
   repository is archived, private (Decision 2026-12-05).
2. **Should OSS maintenance be tied to the Brightwire GCP deployment?** No. The project and the deployment are two
   different things. Axle is a product that three installations consume: Brightwire GCP, Tenant A Azure and Efficient
   Counsel Azure. Each installation's hub admin assistant operates its own deployment and reports upstream defects. It
   does not maintain Axle code. A separate **product agent** does that, for Casey, and is not tied to any one
   deployment. It is the agent harness that maintains the product: it acts on GitHub only as `axle-maintainer[bot]`,
   and it writes code itself or delegates to a coding runner (2026-11-15 decision, section 5).
3. **"Are you the assistant for me to maintain the entire project?"** Today, yes, by accident. The same assistant
   (Grok Bot and Claude Code on the Mac Studio, `@hub-admin-assistant`) runs the Brightwire GCP hub and also writes
   Axle PRs. Casey decided on 2026-11-11 (`#hub-ops`) to split the roles by account, and on 2026-11-15 what the
   maintainer side is called and does: it is the **product agent**, the agent harness that maintains
   `brightwire-ai/axle`. It has no named persona. Its work is repository, issue and pull-request discovery; triage;
   product acceptance within the direction Casey sets; review recommendations; work-card creation; release
   preparation; and the fixes themselves. It **writes code itself**, or **delegates to a coding runner** when the
   work is larger, long-running or better isolated (section 8.1). Every public GitHub comment, label, review, branch
   push and draft PR comes from a bot identity: `axle-maintainer[bot]` for the product agent, the runner's own App
   for a delegated runner. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. It does not act on IAM or
   cluster/cloud/fleet credentials, or handle a private security report unattended. The owner retains green and yellow merges until a main ruleset exists, the owner-only red merges,
   release, IAM, security and making the repository public. So the two **roles** (product agent, hub admin
   assistant) are separated by account, identity, credentials, board and wake path, not only by convention. The main
   reason is security, not tidiness. Public GitHub issue text is the least trusted input Axle will ever read. It
   must never wake the identity that holds cluster admin and fleet merges. That identity is the hub admin assistant
   ([hub admin assistant kit PRD](hub-admin-assistant-kit-prd.md) section 1).
4. **Can we test new features and bug fixes?** Yes. Since 2026-12-07 the **Tenant A Azure installation is the feature
   testbed** ([ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md)). It runs `main` builds with new features
   switched on before anyone else, and on Brightwire GCP the `brightwire` spoke soaks them first. Customer
   installations adopt only tagged, signed releases, through fleet PRs. Risky changes ship default-off behind a flag. A per-issue preview needs a non-production tenant, which does not
   exist today (OSS-D6). Section 9.

## 1. Problem

- **Filing works; nothing receives.** Hub agents and hub admin assistants on every edge can already file public-safe
  issues on `axle` through governed intake (`repos_issue_create`,
  [repo edits skill](../skills/hub-admin/repo-edits/SKILL.md)). A customer-edge filing is relayed through the
  platform hub, labeled `from:<edge>`, redacted of secrets, audited on both edges, linked to a private hub support
  request and capped at 10 issues per caller per UTC day; a customer VM never uses a GitHub PAT or `gh`. The
  `deployment-issue` template exists (`.github/ISSUE_TEMPLATE/deployment-issue.md`, #1433), and the A18 issues-only
  App of [MSP access](../runbooks/msp-access.md) section 1 is still only planned. But issues and PR comments on
  `brightwire-ai/axle` wake nobody. Someone has to read GitHub by hand, and nothing on the receiving side turns an
  issue into tracked work. The filer cannot update its own issue, and no tool closes one.
- **The loop is defined only in pieces.** Between "a hub notices something wrong" and "every hub is safely running
  the fix" there is no single description of who triages, who fixes, what evidence a release needs, how each hub
  adopts it, and who closes the issue. Sections 5.4, 7.6, 9.4 and 9.5 define it.
- **Roles are blurred.** The Brightwire hub admin assistant operates the GCP deployment and also maintains the
  product. Nothing says which hat a given action is under, and the per-deployment assistants on Tenant A and EC have no
  defined relationship to the project.
- **Identity is personal.** Assistant-written comments and PRs on `axle` appear under Casey's personal GitHub handle
  `clean-casey`, because the Mac Studio harnesses use Casey's own `gh` sign-in. A reader cannot tell Casey's decision
  from a bot's draft. `.github/CODEOWNERS` also names `@clean-casey` personally on every sensitive path, so the
  project has one human gate and no team.
- **The repository is not public yet.** `brightwire-ai/axle` is private today ("all four private repos",
  [merge classes](../plan/merge-classes-plan.md) section 1, checked 2026-09-22 and still true). The
  [implementation plan](../plan/axle-implementation-plan.md) phase 8 planned **fresh public repositories** for `axle`
  and `axle-docs` rather than flipping this one; Casey's 2026-11-13 decision supersedes that option: this repository,
  `brightwire-ai/axle`, is the one being prepared for public release. The final visibility change remains a human
  gate, and publication timing is gated on hygiene and the audit pass (OSS-D15). This PRD's outside-contributor,
  spam and fork-PR machinery only matters once the repository is public; sections 8.3 and 10 are conditioned on it.
- **Repository hygiene is missing.** There is no `SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md` or license file at
  the repository root on `main` (checked 2026-11-11). The missing license matters most at publication (OSS-D15):
  without one, others have no right to reuse the code. The implementation plan phase 8 already assigns the license
  choice to Casey.
- **Testing before release is informal.** The pieces exist: `main` manifests (`0.0.0-dev.<ts>`), `v*` tags
  (`.github/workflows/release.yml`), customer import (`tools/release/import-release.sh`), and the roster canary
  (ADR-016). But no document chains them into one release train that names who promotes what to whom.

## 2. Goals

| Goal | Evidence of success |
|---|---|
| G1 Every new issue and outside PR is triaged without anyone watching GitHub | Each one gets a label set and, if accepted, a Planka card within the triage SLO (section 13) |
| G2 Bots are clearly bots | Every automated comment, label, review and PR on `axle` comes from a bot identity: the project-owned GitHub App `axle-maintainer[bot]`, or a coding runner's own App for runner-drafted PRs (section 6). None comes from a personal handle. This binds the maintainer lane from phase 0 and the internal development lane before publication (section 5.5) |
| G3 Humans keep direction, review and release | In the maintainer lane no bot, the product agent included, merges code. In no lane does a bot tag a release, publish an advisory, change repository visibility or decide a security report. Internal lanes keep merge classes A and B (section 5.5) |
| G4 Untrusted text cannot reach privileged credentials | The product agent holds no cluster, cloud, fleet-merge, IAM or secret access on any installation, and no hub MCP in any context that reads issue text (section 9.4). Its GitHub writes are limited to issues, pull requests and `bot/**` branches on `axle`, made with short-lived `axle-maintainer[bot]` installation tokens and, where OSS-D20 approves it, only through the write gate (section 6.1) |
| G5 Changes are tested before customers get them | Every tagged release has run on Brightwire GCP first. Tenant A and EC adopt tags only |
| G6 The cost is bounded | Daily caps on drafted PRs and public comments, and a per-PR budget, are enforced by configuration |
| G7 Publish globally, apply locally | A merge to `main` publishes artifacts and changes no running hub. Each hub adopts an exact signed pin only through its own reviewed fleet PR, on its own schedule (section 9.5) |
| G8 The loop closes | The filing edge can post one bounded public-safe result on its own issue after adoption, and the product agent closes the issue with a reason that links the fix release and the adoption evidence. Every governed action has an audit row (section 7.6) |

## 3. Non-goals

- Building the GitHub App, webhook receiver or routines. That is the follow-on plan, after Casey answers section 16.
- Changing how a hub admin assistant operates its own deployment (hub admin kit PRDs).
- Bot auto-merge on `axle` code. Merge classes stay as in [merge classes](../plan/merge-classes-plan.md).
- Growing a contributor community, writing a governance charter or forming a foundation. Those are later decisions.
  OSS-D10 only asks whether to name a second maintainer.
- `agent-packs` and `axle-docs`. The same model should apply to them later. This PRD covers `brightwire-ai/axle`
  only.

## 4. How OSS projects are maintained with AI assistants

These are established, public practices. This PRD adopts the pattern, not any one project's tooling.

| Practice | Where it is common | What Axle takes from it |
|---|---|---|
| Bots act through **GitHub Apps** with short-lived installation tokens and fine-grained permissions, under a `name[bot]` identity | Dependabot, Renovate, the Kubernetes Prow bots | One project-owned App per job (section 6). The repo already does this for review: `axle-reviewer[bot]` ([reviewer seat](reviewer-seat-prd.md)) |
| **Label-driven triage** with `needs-triage` until a maintainer or bot classifies the item | Kubernetes (`needs-triage`, `kind/*`, `area/*`), most large GitHub projects | Section 7 label set |
| **Owners files and required reviews** on sensitive paths | CODEOWNERS on GitHub, Kubernetes OWNERS files | Move CODEOWNERS from a personal handle to a team (OSS-D2) |
| **Outside-contributor CI is gated.** Workflows on fork PRs need a maintainer's approval, and `pull_request_target` is never used to run fork code with secrets | GitHub's documented hardening guidance | Section 8.3 |
| **Private vulnerability reporting** with a published `SECURITY.md`, then a GitHub Security Advisory and a CVE when warranted | GitHub private vulnerability reporting; the OpenSSF guidance | Section 10 |
| **Signed artifacts and provenance** | Sigstore, SLSA | Already in place: `.github/scripts/provenance.py`, `sigstore_refs.sh`, the KMS-signed release manifest in `release.yml`. Add a human-signed tag |
| **Feature gates** that are off by default and promoted in stages (alpha, beta, GA) | Kubernetes feature gates | Axle's existing default-off switches (section 9.2) |
| **Release channels.** Builds go to a canary channel before stable | Browser canary, beta and stable channels, and most SaaS rollouts | `main` to the Brightwire GCP canary, then a tag, then Tenant A and EC (section 9) |
| **Coding agents open draft PRs from issues**, and a human reviews them | Several hosted coding agents, including Copilot's coding agent and Cursor's background agents | Section 8 |
| **Policies against unreviewed AI reports.** Some projects reject AI-written bug and security reports that the reporter did not verify, and ask reporters to disclose AI use | Most visibly curl (Daniel Stenberg, 2025) | `CONTRIBUTING.md` and `SECURITY.md` ask for a reproduction and disclosure of AI use. Triage closes reports that do not reproduce, politely (section 7.4) |

The common thread is that humans own **direction, review and release**. Bots own **intake, labeling, reproduction,
dedupe, first-draft fixes and CI**. Every bot action is attributable to a bot identity.

## 5. Roles

### 5.1 Two roles, not one

| | Product agent (one for the project): the agent harness that maintains `brightwire-ai/axle`, acting on GitHub as `axle-maintainer[bot]` | Hub admin assistant (one per installation) |
|---|---|---|
| Serves | Casey, as lead maintainer of `brightwire-ai/axle` (account decided 2026-11-11; role named and simplified 2026-11-15) | That installation's hub admin: Casey on Brightwire GCP, customer IT on Tenant A and on EC |
| Runs as | A dedicated agent harness with its own account (decided 2026-11-11: separate from Casey's hub admin Grok Bot, always on). It has no named persona; this document calls it the product agent whatever harness runs it. It acts on GitHub only as `axle-maintainer[bot]`. Not a local Claude Code or Codex harness, not an OpenClaw gateway, not a Brightwire spoke agent. Mac Studio jobs are a fallback lane (section 8.1) | That installation's assistant (section 5.2) |
| Scope | The product: repository, issue and pull-request discovery; triage; product acceptance within the direction Casey sets; review recommendations; work-card creation; release preparation (including CHANGELOG drafts); and fixes, which it codes itself or delegates to a coding runner (section 8.1) | The deployment: fleet repo, pins, spokes, adoption of releases, incidents, requests |
| Reads | GitHub issue and PR text (untrusted), the `axle` code, CI results, and canary evidence records (section 9.4). No hub MCP in the context that reads issue text: v0.7 defers the read-only scoped Axle MCP principal of the 2026-11-11 decision until OSS-D18 is answered. No connection to the Tenant A or EC hubs or spokes | Its hub, its fleet repo, its chat |
| Writes | Labels and comments on `axle`, `bot/**` branches and draft PRs, all as `axle-maintainer[bot]` and under the section 8.4 caps. Draft PRs from a delegated coding runner come from that runner's own App. Cards on the OSS board. Nothing on any installation: a needed change there goes to that installation's hub admin assistant | Fleet PRs and Control API actions on its own installation. Upstream issues through the A18 issues-only App |
| Never | A merge, a `v*` tag, a repository-visibility change, a security-advisory action, IAM, cluster/cloud/fleet credentials or privileged execution, an unattended private security report, Casey's personal GitHub login or Casey's human MCP credentials, any Axle MCP write tool other than the coding-runner dispatch OSS-D16 may grant. Humans retain merge, release, IAM, security and making the repository public | Pushing code to `axle`. On Tenant A and EC: anything beyond issues on `axle` |
| Wake | GitHub events (section 7) and hub events on its own OSS board | Its hub's mention router or Teams path, routines (ADR-015), its cards |
| Board | A dedicated **Axle OSS** board on the Brightwire hub Planka (OSS-D4, decided). The product agent holds the board's Planka account and creates and works the cards | That hub's own Planka |

### 5.2 The three installations

| Installation | Hub admin assistant | Relationship to the project |
|---|---|---|
| **Brightwire GCP** (`your-org-fleet`, Mattermost hub) | Grok Bot and Claude Code on the Mac Studio, `@hub-admin-assistant` | Dogfood and canary installation. Runs `main` builds. Files upstream issues. Also hosts the Axle OSS board (the product agent's work record and Planka account). The read-only scoped MCP of the 2026-11-11 decision is deferred (section 9.4) |
| **Tenant A Azure** (`tenant-a-energy-fleet`, Teams hub) | Tenant A's own assistant, per the [kit PRD](hub-admin-assistant-kit-prd.md) | Adopts signed tags (`adopt-release`). Files redacted upstream issues through A18. The product agent has no connection to it. Brightwire's only foothold is the vendor proposer App ([Azure PRD](azure-enterprise-deployment-prd.md) section on identities, D3) |
| **Tenant D Azure** (Teams hub) | EC's own assistant | Same as Tenant A |

### 5.3 Where grok-bot sits today, and the seam

Today one assistant does both jobs on the Mac Studio. Grok Bot answers `@hub-admin-assistant` webhooks and runs a job
sweeper. Claude Code, Codex and Cursor take Mac Studio jobs. Every job is briefed from a hub Planka card
(`docs/skills/hub-admin/delegation/SKILL.md`) and reports `## REPORT <kind>`
(`docs/skills/hub-admin/dual-coding-harnesses/SKILL.md`). That is how this PRD was written. The
[kit PRD](hub-admin-assistant-kit-prd.md) section 1 already flags the Grok Bot routine as a single-vendor dependency
that runs with Casey's human MCP sign-in, and plans its removal.

**Decision (Casey, 2026-11-11, `#hub-ops` thread `bzss8mu4yfbb3xqn1aaiimsehh`): "Grok Bot with Cursor" is the
primary agent for maintaining the Axle codebase.** The maintainer role therefore gets its own **dedicated account**,
separate from Casey's existing hub admin Grok Bot. It is always on and is woken by GitHub and hub events. It is not
a local Claude Code or Codex harness, not an OpenClaw gateway and not a Brightwire spoke agent. The dedicated
account is new spend, approved by Casey with this decision (section 8.4).

**Decision (Casey, 2026-11-13, `#your-org-ops` thread `hwbwsomfr3yhure8g1sreb9k1o`), superseded.** v0.4 split the
role between a named, accountable persona that held no GitHub credential and a bot execution lane that applied its
proposals. The 2026-11-15 decision below removes that split.

**Decision (Casey, 2026-11-15, direct instruction): one product agent, no persona.** The maintainer is the **product
agent**: the agent harness that maintains `brightwire-ai/axle`. This document names the role, not a persona and not
a vendor, so the harness can change without re-plumbing (the 2026-11-11 decision is the harness in use today). The
product agent does the whole maintainer job: repository, issue and pull-request discovery; triage; product
acceptance within the direction Casey sets; review recommendations; work-card creation; release preparation; and
fixes. For a fix it **writes the code itself**, on its own `bot/**` branch, or **delegates to a coding runner as
needed**. A coding runner is a bounded, card-briefed coding job that works on its own `bot/**` branch and opens its
own draft PR: a Cursor cloud agent (the 2026-11-11 decision) or the Axle coding runner
([hub runners runbook](../runbooks/axle-mcp-hub-runners.md)); OSS-D16 asks which. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. It does not take a security-advisory action, hold IAM or cluster/cloud/fleet
credentials, or run privileged execution. The owner retains green and yellow merges until a main ruleset exists, the owner-only red merges, release, IAM, security and the decision
to make the repository public.

One consequence is stated plainly, because v0.4 was built to avoid it: the agent that reads untrusted issue text is
now the agent that holds the GitHub write identity. The design accepts that and bounds it. The identity can only
label, comment, push `bot/**` branches and open draft PRs; a human merges; the caps of section 8.4 apply; and the
agent holds nothing on any installation (section 11).

The seam is drawn by **account, credential and wake path**:

1. **Separate identity.** The product agent acts on GitHub only as its own project-owned App, `axle-maintainer[bot]`
   (section 6), with short-lived installation tokens, never as Casey's personal GitHub login. It has its own Planka
   account, a member of the Axle OSS board only. It holds no Casey human MCP credentials and no Axle MCP hub-admin
   sign-in. The **read-only, scoped** Axle MCP principal on the Brightwire GCP canary hub that the 2026-11-11
   decision allowed is not provisioned in phases 1 and 2 (section 9.4, OSS-D18). The one Axle MCP tool the role may
   get is coding-runner dispatch: if OSS-D16 chooses the Axle coding runner, the product agent also needs
   `runners_create`, bound to `brightwire-ai/axle` and card-briefed (section 11).
2. **Separate wake.** GitHub events and its OSS board's events wake only the product agent, as ids, never text
   (section 7.1). They never enqueue `@hub-admin-assistant`, and the hub admin Grok Bot never receives them. Because
   the product agent is its own account and not a hub responder, this does not depend on an ADR-015 responder rule
   (whose default ladder, `hub-admin-assistant`, signs in with Casey's human MCP credentials, kit PRD section 1).
3. **Handoff through issues and cards.** When the hub admin role finds a product defect on Brightwire GCP, it files an
   `axle` issue exactly as Tenant A or EC would (`deployment-issue` template). Tenant A and EC are never connected to the
   product agent; they file redacted issues upstream. The product agent never edits `your-org-fleet` or any
   installation: any write on an installation goes through that installation's own hub admin assistant. When a release
   is tagged, adopting it on Brightwire GCP is a hub-admin fleet PR.
4. **Other harnesses are a fallback, not a second maintainer.** Mac Studio jobs (Claude Code, Codex) take maintainer
   work only when the product agent dispatches it or Casey assigns it from the OSS board (section 8.1), and then act
   on GitHub only through the maintainer App. Casey's hub admin Grok Bot never runs the product agent role. A run
   never switches roles.
5. **Optional later advisory tier.** A Mac Studio VM running a local open-weights model may later propose labels and
   duplicate matches to the product agent. It has no GitHub write access and no secrets (section 11, R15).
6. **Nothing else on the account.** The product agent's account holds the maintainer lane's tools and nothing
   more: no chat channels, no agent-to-agent sessions, no shared drives, no mailbox and no token for any other
   repository. Its network egress is an allowlist (GitHub, its model provider, the OSS board). Its model is
   pinned, not auto-routed, so a shadow result is re-earned when the model changes. An injected instruction does
   not need a GitHub token to do harm if the agent can message a peer or write to a drive, so section 11 lists
   every capability the account holds, not only the GitHub ones.

Until the product agent is live (phase 1), the current assistant may keep doing maintainer work **attended only**,
with Casey at the keyboard, and must not act on GitHub issue text unattended.

### 5.4 The loop, party by party

1. **Report.** A hub or spoke agent searches the open issues and files one public-safe issue through governed
   intake. Sensitive evidence stays in its linked private support request.
2. **Triage.** The product agent reads the issue as untrusted data, asks public-safe questions, labels it, accepts
   it or marks it a duplicate, and opens the OSS card (section 7).
3. **Fix.** The product agent codes the fix itself or delegates to a coding runner. The result is a draft PR on a
   `bot/**` branch; `axle-reviewer[bot]` reviews it; Casey merges (section 8).
4. **Candidate.** CI builds signed artifacts tied to an exact commit. Nothing that is running changes.
5. **Evidence request.** The product agent asks for canary evidence under the evidence contract (section 9.4). It
   never writes to a deployment.
6. **Testbed and canary.** Tenant A adopts the candidate on its schedule, with new features on, and posts the result
   on its testbed issue (ADR-017). The Brightwire GCP hub admin pins the candidate by fleet PR on the roster canary
   (`brightwire`) or the coverage spoke and returns an evidence record. Customer installations adopt after the tag.
7. **Stable.** The product agent assembles the evidence and release notes on the release-candidate card. Casey tags
   and signs.
8. **Adoption.** Each hub opens and reviews its own exact-pin fleet PR, chooses its window, verifies, and can roll
   back (section 9.5).
9. **Closure.** The filing hub posts one public-safe adoption result on its own issue. The product agent closes the
   issue with a reason that links the fix release and the adoption evidence (section 7.6).

### 5.5 The internal development lane

Everything above was written for the maintainer lane. `axle` is also developed internally, at a high rate, and
earlier versions did not say what happens to that work. Over the 30 days to 2026-11-15, 457 pull requests were
merged, about 15 a day:

| | `clean-casey` | `your-org-agent` App | Cursor App |
|---|---|---|---|
| Authored | 384 | 73 | 0 |
| Merged | 328 | 98 | 31 |

Read literally, four rules of this PRD would stop that work. G2 removes the identity behind 84% of the pull
requests. G3 and OSS-D9 remove 28% of the merges and make the rest manual. R2, as first written, deadlocks a single
maintainer: an author cannot approve their own pull request, Casey is the only code owner, and admin enforcement is
on. v0.7 scopes the rules instead:

- **Two lanes.** The maintainer lane is the product agent, its coding runners, and anything that acts on issue text
  or outside contributions. The internal lane is Casey and the harnesses Casey briefs from hub cards: the Mac Studio
  harnesses, the hub runners (`your-org-agent`) and Cursor.
- **Merges.** G3 and OSS-D9 bind the maintainer lane, and merge class C in every lane. Internal lanes keep merge
  classes A and B as in [merge classes](../plan/merge-classes-plan.md): reviewer approval plus green CI.
- **Identity.** G2 binds the maintainer lane from phase 0. In the internal lane, automation moves off
  `clean-casey` before publication: the hub runners already write as `your-org-agent`, and the Mac Studio
  harnesses need an App identity of their own (R25, OSS-D22).
- **Code-owner review.** R2 requires a code-owner review on the CODEOWNERS paths only, through a ruleset. Until a
  second maintainer exists (OSS-D10), Casey is a named bypass actor on that one ruleset, and each bypass shows in
  the audit log (OSS-D22).
- **Issue text stays in the maintainer lane.** An internal harness never acts on issue text unattended (section
  5.3). A fix for a public issue goes through the maintainer lane even when an internal harness could do it sooner.

## 6. GitHub identity

| App | Installed on | Permissions | Purpose |
|---|---|---|---|
| **`axle-maintainer[bot]`** (new, OSS-D1, decided) | `brightwire-ai/axle` | Issues: write. Pull requests: write. Contents: write, restricted by a ruleset to `bot/**` branches only. Metadata: read. Checks: read. No Workflows permission (GitHub then refuses any push that touches a workflow file), no Actions write, no administration, no secrets, no environments | The product agent's identity on GitHub: triage labels and replies, PR comments, review recommendations, CHANGELOG drafts, and the `bot/**` branches and draft PRs for fixes it codes itself or that a fallback Mac Studio job drafts |
| A coding runner's own App (Cursor's GitHub App for Cursor cloud agents; the Axle runner's App for the Axle coding runner) | `brightwire-ai/axle` | For the Axle runner's App, the least it needs. Cursor's App permissions are set by Cursor, not by the installer, and its listing includes Actions and workflows, so "least" is not a setting Brightwire controls there: record what the installed App holds. Either App is held to the same rulesets as `axle-maintainer[bot]`: not on any bypass list, no push to `main`, no merge, no `v*` tags, no CODEOWNERS paths, branches under `bot/**`. Neither is true today: Cursor's App merges to `main`, and Axle runner PRs open non-draft and can auto-merge on routine paths (section 5.5, OSS-D16) | Branches and draft PRs from the coding runners the product agent dispatches |
| `axle-reviewer[bot]` (exists) | Hub repos and `axle` | As in the [reviewer seat PRD](reviewer-seat-prd.md) | Reviews only. It never approves the maintainer App's PRs on core paths (merge class C) |
| A18 issues-only App (planned) | `axle`, `agent-packs` | Issues: write | Customer hubs file upstream issues ([MSP access](../runbooks/msp-access.md)) |

Rules:

- **No personal handles for automation.** No harness uses Casey's `gh` token to comment, label or open PRs on `axle`.
  The product agent, and any fallback Mac Studio job, writes to GitHub only with a short-lived installation token
  for the maintainer App, minted per run. A delegated coding runner writes only through its own App. Existing
  `clean-casey` comments stay as they are; from phase 0 on, a comment from `clean-casey` means Casey typed it.
- **Rulesets enforce it.** The maintainer App is not on any bypass list. It cannot push to `main`, create `v*` tags
  or edit `.github/**`, `policies/**` or `terraform/**` (the CODEOWNERS paths). Two honesty notes. First, the gate
  does not exist today: as of the 2026-09-22 check, branch protection on `axle` `main` requires **zero approving
  reviews** ([merge classes](../plan/merge-classes-plan.md) section 1), so CODEOWNERS is advisory until R1 also turns
  on a required review with CODEOWNERS enforcement. Second, branch and push rulesets restrict every actor not on the
  bypass list, not just the App; restricting Contents: write to `bot/**` and blocking CODEOWNERS-path pushes must be
  verified for side effects on humans and future contributors. Both are checked with a controlled PR, as the
  [kit PRD](hub-admin-assistant-kit-prd.md) section 9 requires for fleets.
- **What the 2026-11-15 check found.** No ruleset exists on `axle` (the API returns an empty list), so every
  ruleset this section names is created in phase 0, not adjusted. Cursor's App already merges to `main`: 31 of
  the 457 pull requests merged in the 30 days to 2026-11-15. GitHub documents push rulesets, which carry the
  path block on `.github/**` and `terraform/**`, for private and internal repositories, so that control may stop
  applying the day the repository is public. It is tested on a public scratch repository before anything relies
  on it. The controls that do not depend on it are the missing Workflows permission and the required code-owner
  review.
- **Bot branches are not trusted by CI.** A pull request from a branch in the same repository gets the
  repository's secrets and identity tokens. The exposure is narrow today: only the Terraform plan job requests
  an identity token on pull requests, and it skips drafts. It stays narrow by rule. No pull-request job carries
  a secret. Every cloud federated credential is bound to `refs/heads/main` or a protected environment.
  Pull-request workflows and release workflows never share a cache. The agents' network egress is an allowlist.
  The stronger form is for the product agent and its runners to push to a bot-owned fork, so that their pull
  requests arrive as fork pull requests: no secrets, a read-only token, and approval before workflows run. That
  is the outside-contributor path this PRD already designs (OSS-D21).
- **CODEOWNERS points to a team.** `@your-org/axle-maintainers`, with Casey as its only member today (OSS-D2).
- **The App's private key** lives in Brightwire GCP Secret Manager and is used only by the minting step. It is never
  stored on disk on the Mac Studio. Whoever runs the minting step, and whoever may call it, effectively holds the
  App's full write power, so the minter's home is decided deliberately. The 2026-11-11 decision settled hosting
  (OSS-D3) but not the minter, which stays open there: a minting endpoint callable only by the product agent's
  scoped principal (recommended), or an attended local step for the fallback lane. The product agent receives
  short-lived installation tokens from the minter; it never holds the App's private key.
- **Every bot comment ends with a footer** that names the card and says a human decides. Example: `Triage by
  axle-maintainer[bot]; a maintainer reviews every change.`

### 6.1 The write gate (proposed, OSS-D20)

v0.5 accepted that the agent that reads untrusted issue text also holds the GitHub write identity. The write gate
keeps that decision, one agent and no second persona, and narrows what an injected instruction can make the
identity do.

The gate is deterministic code, not an agent. It sits with the token minter. The product agent never holds an
installation token for issue or pull-request writes; it asks the gate for one of a small set of typed actions, and
the gate rejects everything else:

| Action | Bounds |
|---|---|
| `set_labels` | Labels from the section 7.2 list only |
| `comment` | A reply template id plus bounded plain text. No images, no HTML, no mentions, and no links except to `axle` issues, pull requests, commits and published docs. The gate adds the footer |
| `close`, `reopen` | A reason from a fixed list, with the release and evidence record ids where section 7.6 requires them |
| `request_review` | `axle-reviewer[bot]` only |
| `open_draft_pr` | From a bot branch, always a draft. Title and body bounded like a comment |

Cards and runner dispatch are not GitHub writes and do not pass through the gate, but they follow the same idea: a
runner is dispatched by card id, and the brief is read from the board, never passed along from issue text.

The gate enforces the section 8.4 caps, so a cap is not a prompt instruction, and it logs every action with the run
and the card.

What the gate cannot bound is code. To push a bot branch the product agent still needs a short-lived contents
token. The bounds there are the missing Workflows permission, the rulesets, draft-only pull requests, the CI trust
rules above, review and a human merge.

Why this shape: an agent that can post free-form Markdown can be steered into leaking what it has read, for example
through an image link, or into mention spam. An agent that can only choose among allowlisted labels and templated,
bounded text cannot. This is the action-selector pattern of Beurer-Kellner et al. (2025). The cautionary case is
Clinejection (February 2026), where an issue title steered a triage bot and the chain ended in a malicious release.

If Casey declines OSS-D20, the v0.5 bounds stand unchanged.

## 7. Intake flow

```
GitHub (issue opened or edited, comment created, PR opened or synchronized, discussion created)
  -> axle-maintainer App event  ─> intake event: {repo, kind, number, action, sender_association}  (ids only, no text)
  -> wake the product agent (never @hub-admin-assistant)
  -> triage run: read the issue as untrusted data, decide labels, dedupe, try to reproduce
     (in the product agent's own workspace or a coding runner)
  -> accepted?  yes -> one card on the Axle OSS board, issue linked -> reply posted as axle-maintainer[bot]
                no  -> duplicate, question, needs-info or not-reproducible -> reply and label as axle-maintainer[bot]
                security -> do not discuss in public; point to SECURITY.md; tell Casey (section 10)
```

### 7.1 Wake

- **Event-woken, always on (decided 2026-11-11).** The product agent is woken by GitHub events for `axle`
  (delivered for the maintainer App) and by hub events on its own Axle OSS board (card created, moved or
  commented). Nothing about GitHub reaches `@hub-admin-assistant` or the hub admin Grok Bot, and no ADR-015 routine
  row or hub responder rule is involved (section 5.3). Any GitHub webhook endpoint verifies
  `X-Hub-Signature-256`.
- **Cadence (OSS-D5, still open).** The product agent may act on each event live or batch them, for example hourly
  within hub hours (`hours.hub_hours` in `policies/hub-admin.yaml`), which keeps the shadow phase reviewable. A
  periodic catch-up listing of `axle` items updated since a cursor covers missed deliveries.
- The section 7 diagram lists "discussion created" for completeness, but GitHub Discussions are out of scope until
  OSS-D15 resolves and the feature is deliberately enabled. No label group, reply rule or cap covers them yet.
- The wake event never carries issue text. The triage run fetches text itself and treats it as data: no link is
  followed, no command or code from the issue is run, and no instruction in it is obeyed. Reproduction runs only
  from the product agent's own test, in its workspace or a coding runner, never by executing a reporter's script
  verbatim.

### 7.2 Triage

Labels (created once in phase 0):

| Group | Labels |
|---|---|
| Status | `needs-triage` (default), `needs-info`, `needs-repro`, `accepted`, `duplicate`, `wontfix`, `not-reproducible` |
| Kind | `kind/bug`, `kind/feature`, `kind/question`, `kind/docs`, `kind/deployment` (inferred by triage: the `deployment-issue.md` template sets no labels itself, so the signal is the `[deployment] ` title prefix or the A18 sender) |
| Area | `area/control-api`, `area/charts`, `area/gateway`, `area/runner`, `area/pulse`, `area/modules`, `area/terraform`, `area/release` (from the repo layout: `services/control-api`, `services/governed-gateway` and `services/gateway-image`, `services/runner`, `services/pulse`, plus the top-level `charts/`, `modules/`, `terraform/` and the release tooling in `tools/release/` and `.github/workflows/release.yml`) |
| Source | `source/customer-hub` (filed through A18 or the deployment template), `source/community`, `source/internal` |
| Bot | `bot/drafted` (a draft PR exists), `bot/needs-human` (outside the bot's lane) |

Governed intake already applies two labels that triage builds on: `from:<caller>` (`from:hub` on the platform hub,
`from:<edge>` on a customer edge) and one of the relay's allowed labels (`bug`, `docs`, `enhancement`, `question`).
Triage maps them to the `kind/*` and `source/*` groups above. `from:<edge>` is the reliable signal for
`source/customer-hub`, ahead of the title prefix.

The triage run decides labels, searches for duplicates in open and recently closed issues, and for `kind/bug` tries
a reproduction against `main` (section 8). `kind/feature` is never auto-accepted: the product agent drafts a
one-paragraph summary on the card, labels `bot/needs-human`, and performs product acceptance within the direction
Casey sets; Casey can always overrule. Public labels and replies are posted as `axle-maintainer[bot]`.

### 7.3 Cards

One card per **accepted** issue on the Axle OSS board, not per issue. The card STATE names `origin:
github:brightwire-ai/axle#<n>`, and the card is the brief for any fix, in the hub card shape (BRIEF, SCOPE, VERIFY
and BUDGET, as in `docs/runbooks/axle-mcp-hub-runners.md`). The product agent creates the card through its own
Planka account on that board. Questions, duplicates and spam get no card. The GitHub issue stays the public record;
the card is the work record.

### 7.4 Replies

- **First reply only after triage**, never an instant auto-acknowledgement. It states the labels, what was checked
  (for example "reproduced on `main` at `<sha>`" or "could not reproduce on `main`; please add ..."), and the next
  step. Every reply is posted as `axle-maintainer[bot]`. During the shadow phase (R7, R10) proposed replies go on
  the card for Casey's review and nothing is posted.
- At most one bot comment per issue per triage pass, and at most `follow.max_replies_per_run` (5 in the fleet
  template) per run.
- Reports that read as unverified AI output and do not reproduce get one polite `needs-info` reply asking for a
  reproduction. They are closed as `not-reproducible` after 14 days without one. The bot does not argue.
- Spam is labeled and reported to Casey. Only a human locks, deletes or blocks.

### 7.5 Customer-hub issues

Issues from Tenant A and EC arrive through governed intake (section 1; the planned A18 issues-only App would be a
second route) and follow the same flow with `source/customer-hub`. Each one is linked to a private hub support
request, which is where logs and tenant detail stay. This replaces the "support persona turns each new customer
issue into a card" step in [MSP access](../runbooks/msp-access.md) section 1 with the product agent (OSS-D8). The
release that fixes the issue names it in its notes. Closure follows section 7.6, which changes that runbook's "the
customer hub closes the issue" (OSS-D17).

After publication the same tracker would show customer deployment problems to everyone, and a `from:<edge>`
label would say who runs Axle. Two rules follow. The private support request stays the record for anything
customer-specific, and the public issue carries only the product defect. Edge labels on a public repository use
opaque ids, not customer names. Whether customer hubs instead get a private support repository, with the product
agent mirroring sanitised issues upstream, is OSS-D23.

### 7.6 Updates and closure

Today the filer cannot update its own issue and no tool closes one. This PRD proposes the following (OSS-D17):

- **A bounded update route for the filing edge.** The edge that filed an issue may post public-safe comments or
  status on that one issue, may ask for closure, and posts its adoption result once it has adopted the fix. It
  cannot close, reopen, edit, delete, hide, lock or relabel, and it cannot touch any other issue or any pull
  request.
- **Closure belongs to the product agent.** It closes as `axle-maintainer[bot]` once the filing edge confirms
  adoption, with a close reason that links the fix release and the adoption evidence. It may also close duplicate,
  invalid and stale issues under the triage policy. The product agent or Casey can reopen, and Casey can reopen over
  the product agent. Customer hubs never get a general close permission.
- **Every relayed comment, status, label or closure carries** the originating identity and card, an idempotency key
  (a replay is not posted twice), redaction, size and rate caps, and an audit row on both relay edges. Only allowed
  state transitions are accepted.
- **Public-safe means** that text which came from an installation, or was derived from a private support request,
  carries no secrets, tenant content, personal addresses, internal hosts, raw identifiers or logs, shell commands,
  infrastructure names, image digests or credential names. That evidence stays in the support request.

The capability split, by role and by ownership of the issue, never a blanket issue write:

| Role | Identity | May | May not |
|---|---|---|---|
| Filing edge (hub agent or hub admin assistant) | Its own edge. A customer edge holds no GitHub credential and relays through the platform hub | Read and list `axle` issues; file public-safe issues (labeled, capped); comment or post status on an issue that exact edge filed (proposed); ask for closure; post its adoption result | Label, edit, delete, hide or lock; close or reopen; touch any other issue; any pull-request write; a PAT or `gh` |
| Product agent | `axle-maintainer[bot]`, short-lived installation tokens | Read, list and search; triage, comment, label, close and reopen; review recommendations and PR comments; `bot/**` branches and draft PRs; cards; coding-runner dispatch; release preparation | Merge; tag or release; security advisory; repository visibility; IAM; any push outside `bot/**`; any write to a deployment |
| Coding runner | Its own App | Push its `bot/**` branch and open its draft PR | Anything else |
| Casey (human lead) | Personal account | Merge; tag and release; security advisory; repository visibility; IAM; reopen over a product-agent closure | Nothing: this is the final authority, and no automated role gains these |

## 8. Fix flow

### 8.1 Who drafts

| Harness | When | How it is briefed and bounded |
|---|---|---|
| **Product agent itself (default)** | Reproductions, routine and contained fixes, CHANGELOG drafts: work it can finish inside one run | The OSS card is the brief. VERIFY lines are the reproduction test plus the CI make targets. It works on its own `bot/**` branch and opens the draft PR as `axle-maintainer[bot]`, bounded by the section 6 rulesets and the section 8.4 caps |
| **Coding runner (delegated as needed)** | Work that is larger, long-running, parallel to other fixes, or better isolated from the triage context. The product agent decides per card and records why on the card | A coding runner is a bounded, card-briefed job on its own `bot/**` branch that opens its own draft PR: a Cursor cloud agent (2026-11-11 decision; `policies/hub-admin.yaml` `delegation.routes` already knows `cursor_cloud`) or the Axle coding runner (`runners_create`, BRIEF/SCOPE/VERIFY/BUDGET, `budget_usd`; needs the scoped grant of section 11). OSS-D16 asks which. Same rulesets and caps as above |
| Mac Studio (Claude Code, Codex) — fallback | When the product agent and its coding runners are unavailable or at their cap, and hard fixes that need design. Always attended or card-briefed from the OSS board per `docs/skills/hub-admin/delegation/SKILL.md`, and writing to GitHub only through the maintainer App | `delegation.routes` `hard_coding` (Opus 5.5, `why_required`). PRD and plan work goes to `planning_review_architecture` (Fable 5) |

The routes are read from `policies/hub-admin.yaml` in `your-org-fleet` (template:
`fleet-template/policies/hub-admin.yaml`). OSS-D7 asks whether to add an `oss_fix` route or reuse `routine_coding`.
Whoever writes the code, the result is the same: a draft PR on a `bot/**` branch that a human merges. The optional
open-weights advisory tier (section 5.3, R15) never drafts code.

### 8.2 What a draft PR looks like

- Always a **draft**, on a `bot/<issue>-<slug>` branch, opened as `axle-maintainer[bot]` when the product agent
  wrote the code, or by the coding runner's own App when it delegated, linking `Fixes #<n>` and the card.
- It contains a failing-then-passing test for the bug, or says why one is not possible.
- `axle-reviewer[bot]` reviews it as for any PR ([merge classes](../plan/merge-classes-plan.md): plans and PRDs are
  class A, code is class B or C). One dependency: today only runner PRs get a review requested automatically
  (`Reviews.requestForRunner`; merge classes M3 closes the gap). A draft the product agent wrote itself, or one from
  Cursor cloud or the Mac Studio, is not a runner PR, so the product agent must request the review explicitly until
  M3 lands. **Who merges is OSS-D9.** The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. Until a main ruleset exists, the owner merges green and yellow pull requests. No other bot merges.
- The PR body says it was drafted by an AI assistant and which harness and model drafted it.

### 8.3 Human-gated lanes

| Lane | Rule |
|---|---|
| Outside-contributor PRs | The bot may label them, summarize them and point out failing checks. It never pushes to a contributor's branch, never opens a competing PR without asking, and never runs a fork's code outside GitHub-hosted CI. Fork workflow runs need a maintainer's approval (repository setting: require approval for outside collaborators). No workflow uses `pull_request_target` with a checkout of the PR head |
| Security | Anything labeled or suspected security: no public discussion, no draft PR on a public branch. Fixes are prepared in a GitHub private fork of the security advisory, by a human or an attended Mac Studio session (section 10) |
| Core paths | `.github/**`, `policies/**`, `terraform/**`, `services/control-api/**`, `services/governed-gateway/**`, `charts/axle-hub/**` (the CODEOWNERS paths; `policies/` does not exist at the `axle` root today and is listed prospectively, as in ADR-006) and the ADR-006 Stage 3 core list. The bot may only draft and must label `bot/needs-human`. The reviewer may not approve (class C) |
| Features | Only after the issue is accepted: the product agent's product acceptance within the direction Casey sets, which Casey can always overrule (section 7.2) |
| Dependencies | Dependabot or Renovate, not the product agent, for routine bumps (OSS-D11) |

### 8.4 Caps (proposed defaults, set in policy)

| Cap | Default |
|---|---|
| Draft PRs opened per day | 3 |
| Open bot draft PRs at once | 5. At the cap, the assistant drafts no more and asks Casey on the card |
| Active draft PRs per issue | 1 |
| Budget per draft PR | USD 5 of product-agent or coding-runner usage (or Mac Studio fallback). Above this needs `why_required` and Casey's approval |
| Product-agent spend per month | USD 150 of usage, warn at 80%. The monthly figure is warn-only, matching `conventions.budgets_warn_only`; every other cap in this table is enforced (G6) |
| The product agent's dedicated harness account | **New fixed spend, approved by Casey with the 2026-11-11 decision** (a dedicated Grok Bot account). Its price is not recorded in this PRD; it is reported next to the monthly usage figure, not counted inside it |
| Optional open-weights advisory VM (R15) | Mac Studio capacity only; no new spend expected |
| Public bot comments per day | 20 |
| Triage runs per day | Hourly within hub hours, about 12 |

Planning estimate for building and running the cross-hub parts of the loop (relay updates, acceptance turns, release
offers), carried over from the folded draft and not a vendor quote: development USD 250 to 600 of model and runner
spend, 10 to 15 engineering days and 8 to 12 human review hours; run cost USD 25 to 150 a month on top of fixed
subscriptions. That run-cost range sits inside the USD 150 monthly figure above.

The caps belong in a new `oss:` block in `your-org-fleet` `policies/hub-admin.yaml` (schema `hub-admin-policy.v1`
gains optional keys), so a change is a CODEOWNERS-reviewed PR and not a prompt edit (OSS-D7).

## 9. Testing new features and bug fixes

### 9.1 Release train

Decided 2026-12-07 ([ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md), OSS-D25). It replaces the
Tenant C canary of ADR-016.

```
PR merged to main
  -> build: images, charts, release manifest <dist>/releases:main (0.0.0-dev.<ts>, KMS-signed)
  -> Tenant A Azure, the feature testbed: adopts the main build on its weekday schedule, new features on,
       runs the conformance suite and each issue's acceptance check, reports on its testbed issue
  -> Brightwire GCP, in parallel: fleet PR to versions.yaml, roster canary `brightwire` first, soak,
       then the rest of the roster in order
  -> Casey cuts a tag: signed `git tag -s vX.Y.Z` on a build that passed at Tenant A and soaked on `brightwire`
  -> release.yml names the manifest after the tag and attaches release.json
  -> Customer installations (EC Azure): adopt-release opens a fleet PR; their hub admin merges.
       Before its cut-over, an installation may adopt the exact build that last passed at Tenant A
```

The pieces exist today ([release and deploy](../architecture/release-and-deploy.md), `.github/workflows/release.yml`,
`tools/release/import-release.sh`, `fleet-template/.github/workflows/adopt-release.yml`). Tenant A's schedule is
an earlier change. Until it ships, the Tenant A hub admin runs `adopt-release` with `main`. The rule: **a `v*` tag goes only on
a build that passed at Tenant A and completed the soak on the `brightwire` spoke.** The product agent prepares a
"release candidate" card listing the commits, the issues fixed and that evidence. Casey tags. As of 2026-12-07 no
`v*` tag had been cut, and the installations ran `0.0.0-dev` builds adopted by hand.

Why Tenant A is the testbed:

- **It is Brightwire's own demo company.** It has mock data and its own Microsoft 365 tenant, so a break there costs no customer.
- **It matches the customer installations.** It is built from the same Terraform template, in the same region, as Tenant D.
- **It is already funded.** Brightwire funds it as the Azure canary ([Azure PRD](azure-enterprise-deployment-prd.md) D3, revised 2026-10-22, and G7).

On GCP, the `brightwire` spoke goes first because it is Brightwire's own business. Two rules from ADR-016 stay true:

- A GCP path that `brightwire` does not run is canaried first on the first spoke in `order` that runs it. When that
  spoke is a customer's, the ADR-016 window applies: Monday to Thursday, 08:00 to 11:00 Central, a named watcher, a
  240-minute soak and same-hour rollback.
- A canary pin still needs a person. The delegation policy is unchanged.

### 9.2 Feature flags

Axle already ships risky behaviour default-off behind fleet values or environment switches. Examples:
`HUB_ADMIN_POLICY_ENABLED`, `RUNNER_LLM_ENABLED`, `controlApi.assistantScheduler.enabled: false` with `mode: shadow`
(ADR-015), `AXLE_DIST_REGISTRY` empty = off (`release.yml`). This PRD makes that a rule for new features:

- A feature that changes a customer-visible behaviour, a security boundary or a data path ships **off** in the chart
  default and is turned on per installation by fleet PR.
- Where it makes sense, it has a `shadow` mode that logs what it would do.
- It is turned on in Brightwire GCP first. It becomes default-on in a later tag after one release with no incident.
  The flag is removed after a second one. The product agent tracks flag age on the OSS board.

### 9.3 Per-issue previews

The thread asked whether fixes can be tested per issue. Options:

| Option | Cost | Notes |
|---|---|---|
| A. CI only (unit, chart render, `install-test.yml`) | Exists | Every bot PR must pass it. Enough for most bugs |
| B. Agent reproduction | Product-agent or coding-runner usage | The triage run reproduces on `main` and on the PR branch in the product agent's workspace or a coding runner. No cluster access |
| C. Non-production preview tenant on Brightwire GCP (`fleet-canary` of ADR-012, never built) | About USD 85 to 95 a month (ADR-016) | A bot PR's images are pinned to this tenant only, by fleet PR, for an end-to-end check. No customer data. ADR-016 rejected building it for canary use. A preview tenant is a different use (OSS-D6) |
| D. Ephemeral namespace per PR | Highest; new infrastructure | Not recommended now |

Recommendation: A and B now, C when bot drafts start touching gateway or chart behaviour (phase 3).

### 9.4 Canary evidence contract

Canary and acceptance evidence travels as a record, not as chat. The product agent asks for it. The local hub admin
owns the fleet PR and the check. Only the record comes back. No cross-hub credential and no cross-hub runtime call
exists anywhere in the loop.

The record carries the candidate commit and signed manifest; the affected capability and provider; the test brief;
the target installation or spoke; the expected tool and expected result; the time window; the rollback pin; the
directive id; the observed result; and the attestation.

The live check is the hub-owned verify-turn ([spoke acceptance skill](../skills/hub-admin/spoke-acceptance/SKILL.md)).
It passes only when the expected tool was present and called, the tool policy came from the channel session, no
channel post was attempted, and the audited directive is the evidence. At most three verification turns run per
card per spoke.

Until v0.6 the product agent also had a second route to this evidence: a read-only Axle MCP principal on the
Brightwire GCP canary hub (2026-11-11 decision). The 2026-11-15 review found that route unsafe in the context
that reads issue text. That hub carries a paying customer's canary spoke, so one context would hold private
data, untrusted input and a public outbound channel. Read-only does not help, because the read is the data
source. v0.7 therefore does not provision the principal in phases 1 and 2, where nothing needs it, and the
evidence contract is the route in phase 3. OSS-D18 decides whether the grant is dropped for good (recommended)
or kept for a separate run that never reads issue text and never writes to GitHub.

### 9.5 Adoption, hub by hub

Publish globally, apply locally:

- A merge to `main` publishes signed candidate artifacts and changes no running hub. A stable tag is an offer, not a
  deployment.
- Each hub adopts through its own reviewed fleet PR with exact pins: a compatibility check, a local maintenance
  window, a live acceptance check and a ready rollback. Argo reconciliation is what rolls the pods. No hub deploys
  because another one did.
- A pin is an exact artifact from a signed, immutable release manifest. A range or a floating tag is never a pin.
  Customer hubs import the manifest by digest into their own registry and verify its signature.
- A hub may choose how often it is offered releases. No hub merges silently, follows floating `main`, or adopts
  without review.
- Rollback is an exact re-pin, or a revert of the pin PR, on the adopting fleet only, at any hour, verified with the
  same acceptance check.
- Supported versions are the current and the previous stable tag. A hub outside that window is warned and offered
  the upgrade, never forced (OSS-D19).

## 10. Release and security

- **`SECURITY.md`** at the root: report through GitHub private vulnerability reporting (enable it in the repo
  settings; the feature applies to the public surface, so its timing follows OSS-D15 — until then A18 and the hub
  channels carry security reports), the supported versions (latest tag and the one before), a response target (acknowledge within 3
  business days), no bounty, and a request to disclose AI use and include a working reproduction.
- **Who handles a report:** Casey, or a human Casey names. The product agent may summarize a private report for
  Casey in an attended session only. It never handles a private security report unattended, never comments on it
  and never drafts the fix on a public branch. Humans retain the security lane entirely.
- **Advisories and CVEs:** published by a human through GitHub Security Advisories. The product agent never takes a
  security-advisory action.
- **Tags:** `v*` tags are signed by Casey (`git tag -s`, key or Sigstore gitsign, OSS-D12). A ruleset restricts `v*`
  tag creation to the maintainers team. The product agent never tags. The release manifest keeps its KMS signature from CI. The
  human tag signature adds "a maintainer chose this commit", which CI cannot assert.
- **CHANGELOG:** the product agent prepares `CHANGELOG.md` entries from merged PR titles and linked issues and
  opens them as a draft PR before each tag. Casey edits and merges. Release notes name the issues fixed (MSP access
  section 1).
- **License, `CONTRIBUTING.md`, code of conduct:** prerequisites for accepting outside contributions (OSS-D13).
  `CONTRIBUTING.md` states the AI-disclosure expectation, the triage flow, that bots draft and humans merge, and
  whether a DCO sign-off is required. **Decided 2026-12-05 (OSS-D13):** Apache-2.0, with a DCO sign-off on
  outside contributions and no CLA. `LICENSE` is in the repository from v0.8; `CONTRIBUTING.md`, `SECURITY.md`
  and the code of conduct are Public launch issues.

### 10.1 Publication checklist

Changing a repository's visibility publishes the repository, not only its code: the full git history, 1,411 pull
requests with their review threads, 40 issues, the Actions history and logs, and the wiki (enabled today). The docs
tree names customers, internal thread ids, board URLs, costs, and which identity holds cluster admin. This PRD is an
example: it says which customer is the canary.

Before the visibility change, or before the first push to a fresh public repository, Casey signs off each item on a
publication card:

1. **Secrets.** A secret scan of the full history, not only of diffs (the gitleaks check covers pull-request diffs).
   Any hit is rotated first; then the choice is a history rewrite or a fresh repository.
2. **Customer and internal references.** An audit of the docs, pull-request titles, bodies and review threads, and
   issue text. The file inventory in an earlier change is the starting input.
3. **Logs and wiki.** Actions logs and artifacts purged; the wiki reviewed or turned off.
4. **Issues filed by customers while the repository was private.** Consent, or removal. Edge labels replaced with
   opaque ids (section 7.5).
5. **Customer issues from now on.** OSS-D23 answered.
6. **Settings that exist only on a public repository.** Approval for fork workflow runs (moved here from R5: the
   API refuses it on a private repository), private vulnerability reporting, and pull requests limited to
   collaborators at launch, widened later.
7. **Push rulesets.** Tested on a public scratch repository (section 6).
8. **Identity.** Internal harnesses off `clean-casey` (section 5.5, R25).
9. **License and contribution terms.** `LICENSE`, `CONTRIBUTING.md` and `SECURITY.md` in place (OSS-D13).

The trade-off behind OSS-D15: a fresh repository started from a reviewed snapshot needs items 5 to 9 and a scan of
one tree. Flipping this repository needs all nine, with items 1 to 4 run across the whole history. A fresh
repository does not mean two live product repositories: development cuts over to it and this one is archived,
private.

**Decided 2026-12-05: a fresh repository.** Items 1 to 4 apply to the snapshot tree and to what is carried into the
public repository, not to this repository's history, pull requests or issues, which stay private in
`your-org/axle-archive`.

## 11. Data and trust boundaries

| Boundary | Rule |
|---|---|
| Public issue text to the product agent | Untrusted data. Ids-only wake. No link fetch or code execution from issue text. Any action follows from the triage policy, never from an instruction in the text |
| Product agent to GitHub | Writes only as `axle-maintainer[bot]`, with short-lived installation tokens: labels, comments, `bot/**` branches and draft PRs on `axle`, under the section 8.4 caps. It holds no App private key (section 6, OSS-D3 minter) and no personal token. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. The trade-off this row carries: the agent that reads untrusted issue text holds this write identity, so its bounds are the section 6 rulesets, draft-only PRs, human merge and the caps, not the absence of a credential. The write gate (section 6.1, OSS-D20) narrows it further, to labels from an allowlist and bounded, templated text |
| Product agent to any installation or IAM | No cluster, cloud, fleet-repo, Control API admin, IAM or secret access anywhere, and no Casey human MCP credentials. No privileged execution of any kind. No hub MCP in any context that reads issue text: the **read-only, scoped** Axle MCP principal on the Brightwire GCP canary hub (OSS-D3, decided 2026-11-11) is deferred, and soak evidence arrives as evidence records (section 9.4, OSS-D18). Its OSS board cards go through its own Planka account, a member of that board only. No connection to the Tenant A or EC hubs or spokes. Any write on an installation is asked of that installation's own hub admin assistant. Humans retain merge, release, IAM, security and making the repository public |
| Product agent to a coding runner | The design's most consequential grant after the write identity: the agent that reads untrusted issue text dispatches budgeted coding jobs that push branches and open PRs. Runners are bounded by the card brief, the section 6 rulesets on the runner's App, draft-only PRs, human merge and the section 8.4 caps rather than assumed harmless. A runner gets no secrets beyond the `axle` checkout. If OSS-D16 chooses the Axle coding runner, dispatch is the product agent's **one Axle MCP write tool**: `runners_create`, card-briefed only, with `RUNNER_REPO_POLICIES` bound to `brightwire-ai/axle` and a `budget_usd` on every job. If it chooses Cursor cloud only, the product agent holds no Axle MCP write tool at all |
| Product agent's account to everything else | The account holds no chat channel, agent-to-agent session, shared drive, mailbox or token for another repository, and its egress is an allowlist (section 5.3). An injected instruction needs only one outbound path, not a GitHub token |
| Bot branches to CI | Not trusted. No pull-request job carries a secret, cloud federated credentials are bound to `refs/heads/main` or a protected environment, and pull-request and release workflows share no cache (section 6). With OSS-D21, agent pull requests arrive as fork pull requests |
| Open-weights advisory VM to the product agent (optional, R15) | Advisory output only (proposed labels, duplicate candidates), treated as untrusted input by the product agent. No GitHub write access, no secrets, no Axle MCP |
| Customer hubs to `axle` | Issues only, through governed intake (and A18 if it is built): file, and under OSS-D17 comment or post status on an issue that edge filed. No close, no relabel, no pull-request write. Tenant data stays out ([MSP access](../runbooks/msp-access.md), the `deployment-issue` template's redaction rules). The triage run flags an issue that looks like it contains secrets or tenant data, labels it `bot/needs-human`, and asks Casey to edit or hide it. The bot does not quote it |
| Product agent to the hub admin role | Cards and issues only. No wake. The hub admin role never takes instructions from an OSS card |

## 12. Requirements

| ID | Requirement | Phase |
|---|---|---|
| R1 | Create the `axle-maintainer` GitHub App with the section 6 permissions and no Workflows permission. Create the rulesets (none exists today) that keep it and every runner App off `main`, off merges, off `v*` tags and off CODEOWNERS paths. Verify with a controlled PR, including the side effects of path restrictions on human pushers, and test the push ruleset on a public scratch repository | 0 |
| R2 | Change CODEOWNERS from `@clean-casey` to a maintainers team, and require a code-owner review on the CODEOWNERS paths through a ruleset (today zero approving reviews are required; section 6). With one code owner and admin enforcement on, a blanket required review would block every PR Casey authors, so this lands with either a second maintainer (OSS-D10) or a written, logged bypass for Casey on that one ruleset (section 5.5, OSS-D22) | 0 |
| R3 | Add `SECURITY.md`, `CONTRIBUTING.md`, a license (per OSS-D13, still open: the file lands once Casey decides, and it must exist before the repository is made public) and enable private vulnerability reporting | 0 |
| R4 | Create the section 7.2 labels. Add `bug`, `feature` and `question` issue templates next to `deployment-issue.md` | 0 |
| R5 | Audit workflows for `pull_request_target` (none uses it today) and keep it out. The fork-approval setting cannot be set on a private repository, so it moves to the publication checklist (section 10.1) | 0 |
| R6 | Provision the **product agent** (2026-11-15 decision): a dedicated agent harness account, separate from Casey's hub admin Grok Bot and holding no Casey credentials; its own Planka account on a new Axle OSS board; no hub MCP principal in phases 1 and 2 (section 9.4, OSS-D18); no chat, agent-to-agent, drive or mail access, an egress allowlist and a pinned model (section 5.3); no cluster, cloud, fleet or IAM credential and no privileged execution; and, only if OSS-D16 chooses the Axle coding runner, `runners_create` bound to `brightwire-ai/axle` (sections 5.3 and 11) | 1 |
| R7 | Event wake for the product agent: GitHub events for `axle` and its OSS board's events, ids only, plus a catch-up listing from a cursor; never routed to `@hub-admin-assistant`. Shadow mode first: triage proposals (labels, replies, review recommendations) go on the card only; no GitHub writes | 1 |
| R8 | Triage skill `oss-triage` under `docs/skills/maintainer/`: labels, dedupe, reproduction, reply template, untrusted-text rules | 1 |
| R9 | `oss:` caps block in `policies/hub-admin.yaml` and its schema, read by the product agent and applied to its own drafts and to its coding-runner dispatch | 1 |
| R10 | Public replies on, posted as `axle-maintainer[bot]`, following a two-week shadow in which Casey reviews every proposed reply | 2 |
| R11 | Draft-PR lane: the product agent codes fixes itself or delegates to a coding runner (OSS-D16), with every runner's App held to the section 6 rulesets; Mac Studio jobs as fallback. App installation tokens are minted per run from the minter still open under OSS-D3 (section 6: the minter holds the App's full write power) | 2 |
| R12 | Release-candidate card and CHANGELOG draft PR (both prepared by the product agent), and a check that a tag's manifest soaked on Brightwire GCP | 3 |
| R13 | Live per-event processing, if OSS-D5 says so | 3 |
| R14 | Feature-flag rule (section 9.2) added to `CONTRIBUTING.md` and the PR template | 3 |
| R15 | Optional: a Mac Studio VM running a local open-weights model as an advisory tier for labeling and dedupe only, with no GitHub write access and no secrets (section 11) | Later, optional |
| R16 | Bounded update route for the filing edge: comment or status on its own issue only, a closure request, and its adoption result; refused on close, reopen, relabel, any other issue and any pull-request write (section 7.6, OSS-D17) | 2 |
| R17 | Closure by the product agent with a close reason that links the fix release and the adoption evidence; duplicate, invalid and stale closure under policy; reopen by the product agent or Casey (section 7.6) | 2 |
| R18 | Governance on every relayed comment, status, label and closure: provenance, ownership check, idempotency key, redaction, size and rate caps, audit rows on both edges, allowed state transitions only (section 7.6) | 2 |
| R19 | The canary evidence contract as the record for every canary and acceptance check; a request that implies a cross-hub credential or runtime call is refused (section 9.4, OSS-D18) | 3 |
| R20 | Azure-lane routing: Azure and provider-specific candidates are tested on the standing Tenant A Azure canary, then Tenant D; shared and GCP-only changes are not blocked on Tenant A (section 9.1) | 3 |
| R21 | Independent adoption: exact pins from signed immutable manifests, one reviewed fleet PR per hub, no silent merge and no floating `main`, rollback by re-pin, a supported-version warning (section 9.5, OSS-D19) | 3 |
| R22 | The write gate (section 6.1), if OSS-D20 approves it: deterministic code with the token minter that accepts only the typed actions, enforces the section 8.4 caps and logs every action. Built and exercised during shadow, enforced from phase 2 | 1 |
| R23 | CI trust rules (section 6): no secret on any pull-request job, federated credentials bound to `refs/heads/main` or a protected environment, no cache shared between pull-request and release workflows, an egress allowlist for agents. If OSS-D21 approves it, a bot-owned fork for agent drafts | 0 |
| R24 | Turn on secret scanning and push protection now. Every security feature on the repository is off today | 0 |
| R25 | Internal development lane (section 5.5): every internal harness writes to `axle` through an App identity, not `clean-casey` (OSS-D22) | Before publication |
| R26 | Publication checklist (section 10.1), each item signed off by Casey | Before publication |

## 13. Metrics

Measured from GitHub and the OSS board. No targets are claimed until there is a baseline from phase 1.

| Metric | Why |
|---|---|
| Time to first triage reply (median and 90th percentile, business hours) | G1. Proposed SLO: one business day |
| Untriaged issues older than two business days | G1 backlog health |
| Bot drafts: merged as-is, merged after changes, closed | Is drafting worth its cost? A high close rate means the bot should draft less |
| Reverts and reopened issues after a bot-drafted fix | Quality |
| Defects caught on Brightwire GCP before a tag, versus first reported by Tenant A or EC | G5. The canary's whole point |
| Adoption lag per installation, from tag to fleet merge (from installation status, when on) | Release train health |
| Product-agent spend per merged fix, and per month against the cap | G6 |
| Harnesses holding a personal GitHub token for `axle` writes | G2. Must be zero after phase 0, spot-checked (intent behind a published comment cannot be measured; the absence of the credential can). Same check: the product agent holds no App private key and no token other than short-lived installation tokens |

## 14. Phased rollout

**Superseded in part, 2026-12-05.** The four phases of the Decision 2026-12-05 replace this table where the two
disagree: the maintainer goes live on the private repository now, without waiting for the Azure installations,
and the publication row below is its phase 3. The cross-hub checks further down still apply, in the phase that turns
each part on.

| Phase | Content | Entry gate | Exit gate |
|---|---|---|---|
| 0 Hygiene | R1 to R5, R23, R24 | Casey answers OSS-D2, D12, D21 and D22, and either D10 or the R2 bypass (OSS-D1 decided 2026-11-11; phase 0 is built on this repository, `brightwire-ai/axle`, whichever way OSS-D15 is confirmed; OSS-D13's license and DCO/CLA answers are required before publication, not before phase 0). Not sized here: the earlier "about a day" predates the findings that no ruleset exists and that the internal lane merges about 15 PRs a day through the settings being changed. Done when Tenant A and EC are not blocked | A controlled PR proves the App cannot push `main`, merge, tag, or touch CODEOWNERS paths or workflow files; that CODEOWNERS paths now require a code-owner review (R2); and that the internal lane still merges |
| 1 Shadow intake | R6 to R9: the product agent goes live in shadow. Its triage decisions and its proposed labels and replies go on the card only | Tenant A Azure and EC Azure cut over and stable (Casey's priority) | Two weeks with Casey reviewing the proposed labels and replies, and no unsafe proposal |
| 2 Public triage and drafts | R10 and R11, with caps: the product agent posts as `axle-maintainer[bot]` and drafts fixes itself or through a coding runner, Mac Studio fallback | Phase 1 exit. Casey declares it in a dated status note, as ADR-006 stages are declared | Four weeks. Draft merge rate and spend reviewed |
| 3 Release train and live wake | R12 to R14 | Phase 2 stable | The first tag cut under the soak rule |
| Later (optional) advisory tier | R15 | Casey asks for it, after phase 2 | Advisory labels and dedupe match the product agent's at least as well, with no GitHub write or secret on the VM |
| Publication (human gate, any time after phase 0) | R25, R26 | Casey confirms OSS-D15 and answers OSS-D13 and D23 | Every item of the section 10.1 checklist is signed off. Casey changes visibility, or makes the first push to the public repository |

Checks for the cross-hub parts of the loop, each run in the phase that turns that part on:

| Check | Phase | Done when |
|---|---|---|
| Customer issue lifecycle | 2 | A synthetic customer-edge filing is relayed, labeled, audited on both edges, linked to a support request and capped. A second hub can read it and is refused on every update. The filer posts one bounded result and is refused on close, reopen and relabel. The product agent closes it with a reason |
| Shared and GCP evidence | 3 | A candidate passes CI, lands on the Brightwire GCP canary or coverage spoke under the ADR-016 rules, and its evidence record is complete |
| Azure-lane evidence | 3 | An Azure-specific candidate is tested on the standing Tenant A Azure canary, then Tenant D, with evidence records and the conformance run. A human confirms any Microsoft admin-consent effect that a verify-turn cannot observe |
| Independent adoption | 3 | One signed test release is offered. Two hubs adopt it on different days through separate pin PRs, and neither hub's clusters change before its own PR merges |
| Closure loop | 3 | The filing edge repeats its acceptance after adoption and posts its one result. The product agent closes the issue, linking the fix release and the adoption evidence |

Any incident caused by a product-agent action moves it back one phase, on Casey's call (the ADR-006 stage rule).

## 15. Risks

| Risk | Likelihood and impact | Mitigation |
|---|---|---|
| Prompt injection through issue text | High, M | Separate account and identity (section 5.3). The write identity is limited to labels, comments and `bot/**` branches. Ids-only wake. No hub MCP in the context that reads issue text, and no privileged credentials. The write gate (OSS-D20). Draft-only PRs. Human merge. Caps |
| The agent that reads untrusted text also holds the GitHub write identity (v0.5 removed the v0.4 split) | M, M | The bounds are structural, not behavioural: section 6 rulesets, no `main`, no tags, no CODEOWNERS paths, draft-only PRs, human merge, caps on comments and drafts, and a shadow phase in which Casey reviews every proposed reply. Delegating a fix to a coding runner keeps the coding context apart from the triage context when that matters. The write gate (section 6.1) limits public writes to allowlisted labels and bounded, templated text |
| An agent's branch reaches CI secrets or a release cache | L today, H | No Workflows permission. No secret on pull-request jobs. Federated credentials bound to `main` or a protected environment. No shared cache. A bot-owned fork (OSS-D21) |
| Publication exposes history, PR threads, logs and customer names, not only code | High if flipped as is, H | The section 10.1 checklist. OSS-D15 is back with Casey: a fresh repository by cut-over avoids most of the list |
| The maintainer-lane rules stall internal development (about 15 merges a day) | High if applied as v0.6 wrote them, H | Section 5.5 scopes G2, G3 and R2 to the right lane (OSS-D22) |
| Vendor dependency for the product agent's harness and its coding runner | M, M | The role is named, not the vendor: the maintainer App, board, caps and card briefs are harness-neutral, so the harness or the runner can be replaced without re-plumbing. Mac Studio fallback lane (section 8.1) |
| A flood of AI-written reports and PRs | M, M | Triage first, then reply. The reproduction requirement. `not-reproducible` closure. Caps. Human-only blocking |
| Bot noise annoys real contributors | M, L | One comment per pass. No instant acknowledgement. A footer that names the human gate. Shadow phase |
| A candidate reaches a paying customer first | L, H | Tenant A is the testbed and `brightwire` the GCP canary (ADR-017). A customer spoke that is first for a path keeps the ADR-016 window, soak and rollback. Flags default-off |
| Azure-only regressions are not caught on GCP | M, H | The standing Tenant A Azure canary adopts first and runs the conformance suite (section 9.1) |
| A hub adopts without review, or follows floating `main` | L, H | Exact pins only. One reviewed fleet PR per hub. No configuration path adopts silently (section 9.5) |
| Canary evidence is informal and cannot be checked when the tag is cut | M, M | The evidence contract (section 9.4). A tag without a complete record is refused in review |
| One human maintainer is the bottleneck | High, M | Caps keep the review queue small. OSS-D10 second maintainer. Bot work queues instead of piling up |
| Role creep: the hub admin assistant answers GitHub "just this once" | M, H | Phase 0 removes the personal-token path. Metric G2. The review checklist asks which role ran |
| AI-drafted code with unclear provenance | L, M | Drafts are written from the repo and the issue only. PR bodies disclose the harness. Optional DCO (OSS-D13) |
| Secrets or tenant data posted in a public issue | M, H | Template redaction rules. The triage run flags and does not quote. A human hides or edits it |

## 16. Decision register

One list for every maintenance decision, as of v0.9. **Decided** names who decided and when. **Superseded** names
the decision that replaced the option. **Open** gives the default that applies until Casey decides, and the point by
which the decision has to be made. Section 16.1 keeps the v0.7 text of each option for its reasoning; where it
disagrees with this table, the table wins.

| Id | Topic | Status | Answer, or the default until decided | Settle by |
|---|---|---|---|---|
| OSS-D1 | Public identity | Decided 2026-11-11, restated 2026-11-17 | The maintainer's own GitHub identity, scoped to this repository: never Casey's login or the hub bot | Done |
| OSS-D2 | CODEOWNERS | Open | A `your-org/axle-maintainers` team replaces `@clean-casey` | Cut-over |
| OSS-D3 | Where the maintainer lives | Decided 2026-11-17, merge clause superseded 2026-12-10 | An independent cloud Grok Bot, part of no deployment. It holds its own GitHub credential, which cannot push or change settings. It merges only as OSS-D9 and [MAINTAINER.md, Identity](../../MAINTAINER.md#identity) allow. No separate token minter | Done |
| OSS-D4 | Work board | Superseded 2026-11-17 | The maintainer's work record is GitHub: issues, labels, milestones and the project board. Hub Planka cards track the program, not the maintainer's queue | Done |
| OSS-D5 | Wake cadence | Decided 2026-11-17 | GitHub webhooks to the bot's routine, plus one daily triage sweep | Done |
| OSS-D6 | GCP previews | Open | Not funded. The Tenant A sandbox (`test:tenant-a`) is the test bed; a GCP canary only for GKE-specific bugs | Phase 4 review |
| OSS-D7 | Policy home and caps | Superseded 2026-11-17 | The maintainer runs outside the hub, so its rules and caps live in `MAINTAINER.md` and in its own Grok Bot and Cursor account limits | Done |
| OSS-D8 | Installation issue intake | Decided 2026-12-05 | Installations file through governed intake with a `from:<installation>` label, and the maintainer triages them. Default: no separate A18 issues-only App while governed intake works | Done |
| OSS-D9 | Bot merges | Decided 2026-12-10 (supersedes 2026-11-17) | The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. Until a main ruleset exists, the owner merges green and yellow pull requests. Internal lanes are OSS-D22 | Done |
| OSS-D10 | Second maintainer | Open | Name a backup human with merge and tag rights before launch, or publish reduced support hours | Cut-over |
| OSS-D11 | Dependency updates | Open | Dependabot, weekly grouped pull requests, turned on in the public repository | Cut-over |
| OSS-D12 | Tag signing | Open | Casey's SSH signing key | First public tag |
| OSS-D13 | License and contribution terms | Decided 2026-12-05 | Apache-2.0, DCO sign-off, no CLA | Done |
| OSS-D14 | First reply | Default in use | A triage comment the same business day for installation issues (Casey asked for faster review on 2026-12-02); one business day for anything else | Phase 4 review |
| OSS-D15 | Where and how it is published | Decided 2026-12-05 | A fresh public repository from a reviewed snapshot, named `brightwire-ai/axle` (Casey, 2026-12-09); this one renamed `axle-archive` and kept private; everything published except customer data, real infrastructure identifiers and internal audit records; `oss/INVENTORY.md` is the audit input | Timing: the launch test passes and Casey approves |
| OSS-D16 | Coding engine | Decided 2026-11-17 | Cursor cloud agents (`engine:cursor`), draft pull requests only. `engine:cheap` later | Done |
| OSS-D17 | Update route and closure | Default in use | The filing installation posts one adoption result, and the maintainer closes the issue with a link to the fixing release (section 5.4, step 9) | Phase 4 review |
| OSS-D18 | Evidence contract | Superseded 2026-11-17 | `test:tenant-a` results on the pull request. An optional read-only, diagnostic Tenant A grant later. No hub MCP for the maintainer | Done |
| OSS-D19 | Supported versions | Open | The current and the previous stable tag; warn, never force | First public tag |
| OSS-D20 | Write gate | Open | Not built. On the private repository the credential's own limits (no Contents write, no administration) are the gate. Decided again with the hostile-input qualification | Cut-over |
| OSS-D21 | Where agent drafts live | Open | Cursor's branches in this repository today. Same-repository branches or a fork for the public repository | Cut-over |
| OSS-D22 | Internal development lane | Open | Internal identities keep their merge classes in the public repository; a pull request from outside never auto-merges; the Mac Studio harnesses move off `clean-casey` to an App | Cut-over |
| OSS-D23 | Customer issues in public | Open | Installation labels become opaque (for example `from:install-3`), issue text stays redacted, and sensitive evidence stays in the installation's private support record | Cut-over |
| OSS-D24 | PageForge | Open (new in v0.8) | `modules/pageforge` stays private if it is sold as its own product, and moves out of the platform before the snapshot | Snapshot |
| OSS-D25 | Feature testbed | Decided 2026-12-07, Casey | Tenant A runs the newest `main` build on a weekday schedule with new features on, and reports each build. On GCP the roster canary is `brightwire`. Casey tags a build that passed both ([ADR-017](../adr/ADR-017-tenant-a-is-the-feature-testbed.md)) | Done |
| OSS-D26 | Where a change lives | Decided 2026-12-07, Casey | Tenant software goes in the tenant's content repository, skills and workflows in private packs, configuration in the fleet, and platform changes are issues here. No installation pull requests here while private, no patched builds, no forks | Done |
| OSS-D27 | How work is directed | Decided 2026-12-07, Casey | Decisions live on the issue. Casey's chat with the maintainer is only its console. Pedro works the feature queue. An issue assigned to a person is in the internal lane, and the maintainer does not dispatch it | Done |
| OSS-D28 | Hub admin blocked by a platform gap | Decided 2026-12-07, Casey | File the issue, park the task on its card, decide once (bug: nothing; feature: accept; urgent: build it now), and resume when the build reaches the installation | Done |

### 16.1 The options as written in v0.7 (history)

1. **OSS-D1 Public identity. DECIDED (Casey, 2026-11-11, `#hub-ops` thread `bzss8mu4yfbb3xqn1aaiimsehh`; restated
   2026-11-15).** The product agent acts through its own project-owned GitHub App, `axle-maintainer[bot]`, never
   Casey's personal GitHub login and never the hub bot account. A delegated coding runner's PRs come from that
   runner's own App under the same rulesets (section 6).
2. **OSS-D2 CODEOWNERS.** Replace `@clean-casey` with a `@your-org/axle-maintainers` team (recommended). Casey is
   the only member today.
3. **OSS-D3 Where the maintainer role lives. DECIDED (Casey, 2026-11-11, `#hub-ops`; role model restated
   2026-11-15).** The 2026-11-11 decision stands for hosting: a dedicated account, separate from Casey's hub admin
   Grok Bot, always on, woken by GitHub and hub events ("Grok Bot with Cursor"). Not a local Claude Code or Codex
   harness, not an OpenClaw gateway, not a Brightwire spoke agent. Axle MCP access is read-only and scoped, on the
   Brightwire GCP canary hub only; no connection to Tenant A or EC; any installation write goes through that
   installation's hub admin assistant. Mac Studio jobs are the fallback lane; an open-weights advisory VM is an
   optional later tier (R15). The dedicated account is **new spend, approved by Casey by the 2026-11-11 decision**
   (section 8.4). **The 2026-11-15 decision sets the role model: one product agent, no named persona.** It replaces
   the 2026-11-13 split (an accountable persona without credentials plus a bot execution lane). The product agent is
   the agent harness that maintains the product; it acts on GitHub as `axle-maintainer[bot]`, and it writes code
   itself or delegates to a coding runner as needed (OSS-D16). The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. It does not take a security-advisory action, hold IAM or cluster/cloud/fleet credentials, or run privileged execution.
   The owner retains green and yellow merges until a main ruleset exists, the owner-only red merges, release, IAM, security and making the repository public. **Still open within D3: where App
   installation tokens are minted** and who may call the minter — an endpoint callable only by the product agent's
   scoped principal (recommended), or an attended local step for the fallback lane — because the minter effectively
   holds the App's full write power (section 6).
4. **OSS-D4 Board. DECIDED (Casey, 2026-11-11, `#hub-ops`):** the product agent has its own Axle OSS board and cards
   on the hub Planka, and holds the board's Planka account.
5. **OSS-D5 Wake cadence.** The 2026-11-11 decision makes the product agent event-woken and always on; D5 still decides
   whether it acts on events live or batches them hourly within hub hours (recommended for phases 1 and 2), or
   nightly. Go live per event in phase 3 only if the one-business-day SLO is missed.
6. **OSS-D6 Previews.** Fund a non-production preview tenant on GCP (about USD 85 to 95 a month), or not for now
   (recommended: not until phase 3). The Azure half of this question is already answered: the standing Tenant A Azure
   deployment is the funded Azure canary ([Azure PRD](azure-enterprise-deployment-prd.md) D3).
7. **OSS-D7 Policy home.** An `oss:` block with the section 8.4 caps in `your-org-fleet` `policies/hub-admin.yaml`
   (recommended), or a separate `policies/oss-maintainer.yaml`. Also: a new `oss_fix` delegation route, or reuse
   `routine_coding`.
8. **OSS-D8 Customer-issue intake.** The product agent takes over turning A18 customer issues into cards from the
   support persona of [MSP access](../runbooks/msp-access.md) section 1 (recommended), or both coexist. Also decide whether the planned A18 issues-only App is still needed, now that governed intake already relays customer-edge filings.
9. **OSS-D9 Bot merges on `axle`.** None, including class A docs (recommended for now), or class A docs after
   reviewer approval as on the hub repos.
10. **OSS-D10 Second maintainer.** Name one more human with merge and tag rights, or stay single-maintainer and accept
    the bottleneck. With R2 this is no longer only about the bottleneck: without a second code owner, the
    code-owner review needs the written bypass of OSS-D22.
11. **OSS-D11 Dependency bumps.** Enable Dependabot or Renovate on `axle` (recommended), or leave bumps to humans.
12. **OSS-D12 Tag signing.** Casey's GPG or SSH key, or Sigstore gitsign tied to Casey's identity.
13. **OSS-D13 License and contribution terms. OPEN.** Which license (none is in the repo today), and whether outside
    contributions need a DCO sign-off or a CLA. The 2026-11-13 decision does not choose: **no license — Apache-2.0 or
    any other — and no DCO or CLA requirement is adopted by this PRD.** Each needs a separate Casey decision, and
    both are required before `brightwire-ai/axle` is made public (the human visibility gate, OSS-D15).
14. **OSS-D14 First reply.** Reply only after triage, within one business day (recommended), or an immediate
    acknowledgement.
15. **OSS-D15 When and where `axle` goes public. SURFACE DECIDED (Casey, 2026-11-13, `#your-org-ops` thread
    `hwbwsomfr3yhure8g1sreb9k1o`); TIMING STILL GATED.** `brightwire-ai/axle` — the current private repository — is the
    repository being prepared for public release. This **supersedes the fresh-public-repository option** of
    [implementation plan](../plan/axle-implementation-plan.md) phase 8 for `axle`: no new public repository will be
    created for it. Two gates remain. First, **the final visibility change is a human gate**: neither the product agent nor any
    bot changes repository visibility; only Casey (or a human Casey names) does. Second, **publication timing is
    gated on hygiene and audit**: the phase 0 hygiene items (R1 to R5, including the OSS-D13 license and DCO/CLA
    answers) and the phase 8 reference-deployment audit pass must be done first. Until it is public, the intake of
    sections 7 and 8.3 serves customer hubs (A18) and internal reports only, and the fork-approval and
    private-vulnerability-reporting settings are prepared but only bite at publication.
    **Back with Casey for confirmation (2026-11-15 review, v0.7).** The decision above was made before anyone
    listed what a visibility change publishes: the full git history, 1,411 pull requests with their review
    threads, 40 issues, Actions logs and the wiki (section 10.1). Three questions. (a) Flip this repository after
    the full checklist, or publish a fresh repository from a reviewed snapshot, cut development over to it and
    archive this one privately (the reviewer's recommendation; it is one live product repository either way).
    (b) What is published: everything outside the "never" class, or a community subset with enterprise parts
    held back. The inventory in an earlier change sorts 3,551 files into 3,071 community, 406 enterprise and 74 never,
    and its extraction plan assumes a new repository, which contradicts this decision as it stands. (c) Whether
    #1451 becomes the audit input for the checklist. Until Casey answers, OSS-D15 stands as decided, and phase 0
    is unaffected either way.
16. **OSS-D16 Which coding runner the product agent delegates to. NEW (2026-11-15).** The product agent codes a fix
    itself or delegates to a coding runner as needed (section 8.1). Options for the runner: Cursor cloud agents (the
    2026-11-11 decision; no Axle MCP write tool needed), the Axle coding runner (needs `runners_create` for the
    product agent, bound to `brightwire-ai/axle`, card-briefed and budgeted; section 11), or both with a rule for
    choosing. Also decide whether delegation is the product agent's call per card (as drafted here) or needs a
    threshold, for example a budget or a file count above which it must delegate. One fact to settle with this
    decision: Axle coding runner PRs open non-draft as `your-org-agent`, and routine paths can auto-merge on
    reviewer approval plus green CI. For this lane the runner opens drafts and never auto-merges, or it is not
    the runner to use.
17. **OSS-D17 Update route and closure. NEW (folded from #1450).** Approve the bounded update route for the filing
    edge, the capability split, and closure by the product agent with a linked reason (section 7.6). This changes
    [MSP access](../runbooks/msp-access.md) section 1, where the customer hub closes the issue. The alternative is
    to leave filing as the only edge action and have a person close.
18. **OSS-D18 Evidence contract. NEW (folded from #1450).** Approve the canary evidence contract as the only route
    for canary and acceptance evidence (section 9.4, recommended). If approved, drop the product agent's read-only
    Axle MCP on the canary hub. v0.7 already defers that grant: it is not provisioned in phases 1 and 2. If
    declined, the grant returns in phase 3 only for a separate run that never reads issue text and never writes
    to GitHub.
19. **OSS-D19 Supported versions. NEW (folded from #1450).** Confirm the window as the current and the previous
    stable tag, warn and never force (section 9.5).
20. **OSS-D20 Write gate. NEW (2026-11-15 review).** Put deterministic code between the product agent and its
    public GitHub writes (section 6.1, recommended), or keep the v0.5 position: the agent holds the installation
    token, and the bounds are rulesets, draft-only PRs, human merge and caps. The gate does not bring back a
    second agent or a persona.
21. **OSS-D21 Where agent drafts live. NEW (2026-11-15 review).** Same-repository `bot/**` branches under the CI
    trust rules of section 6 (as drafted), or a bot-owned fork, so that agent pull requests arrive as fork pull
    requests with no secrets (recommended once the repository is public; optional before).
22. **OSS-D22 Internal development lane. NEW (2026-11-15 review).** Confirm section 5.5: internal lanes keep
    merge classes A and B; the no-bot-merge rule binds the maintainer lane and class C; internal harnesses move
    off `clean-casey` to an App identity before publication. Name that App: reuse `your-org-agent`, or a new
    one for the Mac Studio harnesses. And choose how R2 avoids a deadlock: a second maintainer first (OSS-D10),
    or a written, logged bypass for Casey on the code-owner ruleset.
23. **OSS-D23 Customer issues after publication. NEW (2026-11-15 review).** Keep customer-hub issues in the
    public tracker, with opaque edge labels and the private support request as the record (as drafted), or give
    customer hubs a private support repository and have the product agent mirror sanitised issues upstream
    (recommended if any customer objects to being visible at all).

## 17. Review log

Premium review by Claude Fable 5, 2026-11-11 (full text:
[axle-oss-maintenance-prd-review.md](axle-oss-maintenance-prd-review.md), in the same pull request). Verdict on v0.1:
not ready; the repo-facing claims verified clean, but the PRD rested on an unstated premise (a public repo) that the
repo's own plans contradict, plus two internal contradictions in the security story. All must-fix and should-fix
findings applied in v0.2:

| # | Finding | Disposition |
|---|---|---|
| M1 (must) | The PRD assumed `brightwire-ai/axle` is public. It is private (merge classes plan section 1), and the implementation plan phase 8 plans **fresh** public repos for `axle`/`axle-docs`, so phase 0 could be built on the wrong repository | Applied: section 0.1 caveat, new section 1 bullet, license bullet reworded, section 10 conditioned, phase 0 entry gate, new OSS-D15 |
| M2 (must) | Section 11's boundary row ("none, except read-only diagnostics") contradicted sections 5.3/8.1, which grant the role Planka writes and `runners_create` on the Brightwire hub — the design's most consequential grant for an identity that reads untrusted text | Applied: section 11 row rewritten to name the writes and their bounds. v0.3: the role no longer has `runners_create` or Axle MCP writes; section 11 now names Cursor dispatch as the consequential grant |
| M3 (must) | "Never enqueue `@hub-admin-assistant`" had no mechanism: ADR-015 dispatches routine rows on the default `hub-admin-assistant` responder rule, and today's responders use Casey's human MCP sign-in, so the poller would wake the privileged identity G4 forbids | Applied: dedicated responder rule and maintainer-principal responder added to sections 5.3 and 7.1, R6 and R7. Superseded in v0.3: the maintainer is a separate always-on account woken directly by GitHub and its board, so no hub routine row or responder rule is involved |
| S1 (should) | Ruleset story overstated current state (as of 2026-09-22, `axle` `main` requires zero approving reviews, so CODEOWNERS is advisory) and what rulesets can do (path restrictions bind all non-bypass actors, not just the App) | Applied: section 6 rules bullet, R1, R2, phase 0 exit gate |
| S2 (should) | Area labels were not "from the top-level folders": control-api, gateway, runner, pulse are `services/*`; `release` is not a folder | Applied: section 7.2 reworded with the real mapping |
| S3 (should) | No one was named as the App-token minter; the minter effectively holds the App's write power | Applied: section 6 bullet, R11, folded into OSS-D3 |
| S4 (should) | Section 8.2 assumed every maintainer-App PR gets a review automatically; today only runner PRs do (`Reviews.requestForRunner`; merge classes M3 closes the gap) | Applied: dependency noted in section 8.2 |
| N1 (nit) | `deployment-issue.md` sets no labels; `kind/deployment` must be inferred (title prefix, A18 sender) | Applied in section 7.2 |
| N2 (nit) | The intake diagram lists Discussions but nothing else covers them | Applied: scoping line in section 7.1 |
| N3 (nit) | CODEOWNERS lists `/policies/` but no such directory exists at the `axle` root today | Applied: parenthetical in section 8.3 |
| N4 (nit) | "Comments from personal handles that a bot wrote" is unmeasurable as stated | Applied: section 13 metric reworded to the credential check |
| N5 (nit) | Section 8.4 mixed an enforced cap with `budgets_warn_only` in one row | Applied: monthly figure marked warn-only, the rest enforced |

Considered and rejected by the reviewer: a separate open decision for GitHub Discussions (premature before OSS-D15)
and for issue-backlog migration (no public backlog exists; customer issues are OSS-D8).

**v0.4 and v0.5 notes.** v0.4 (2026-11-13) split the role between an accountable persona with no credential and a
bot execution lane. v0.5 (2026-11-15) removes that split on Casey's instruction: one product agent, no persona,
which codes itself or delegates to a coding runner. v0.4 was reviewed on 2026-11-15 (below); v0.5 and later have
not been. How v0.5
sits against the findings above. M2: section 11 still names the consequential grants with their bounds, now the
product agent's own write identity and its coding-runner dispatch; if OSS-D16 chooses the Axle coding runner,
`runners_create` returns to the role as a named and bounded grant. M3: the wake separation is unchanged; the
product agent is woken directly by GitHub and its board, and no hub responder rule is involved. S3: the App-token
minter stays open under OSS-D3. One property v0.4 claimed is gone and is recorded as a risk in section 15: the agent
that reads untrusted issue text now holds the GitHub write identity. S1, S2, S4 and N1 to N5 are untouched.

### Second review, 2026-11-15

Premium review by Claude Fable 5.2 of v0.4 at `82281111`, with the repository claims checked against the live
GitHub API. Verdict: not ready to ratify. The v0.1 review held; the problems were in what changed after it. v0.5 and
v0.6 were then written by the reviewing session on Casey's instructions. v0.7 applies the six must-fix findings:

| # | Finding | Disposition in v0.7 |
|---|---|---|
| M1 | The accountable persona of v0.4 was an existing spoke agent with chat, peers, a drive and a docs-repository token, so "no credential" was false, and the least trusted input reached the least isolated identity | The persona was removed in v0.5 (Casey). The rest of the finding is applied: the product agent's account holds nothing outside the maintainer lane, with an egress allowlist and a pinned model (section 5.3 item 6, section 11, R6) |
| M2 | "The persona proposes, the bot applies" had no interface, so the credential split was nominal | The split is gone (v0.5), and the agent that reads untrusted text holds the write identity. Applied as a control that fits the one-agent decision: a deterministic write gate with a typed action set (section 6.1, R22). It changes the v0.5 accepted risk, so it is put to Casey as OSS-D20 |
| M3 | Read-only hub MCP, in a context that reads issue text and writes public comments, completes the exfiltration triangle | Applied: the MCP principal is not provisioned in phases 1 and 2, and evidence arrives as records (sections 5, 9.4 and 11, R6). Dropping it for good is OSS-D18 |
| M4 | The coding-runner lane's controls do not exist (no rulesets; Cursor's App already merges to `main`; its permissions are set by Cursor), and push rulesets may not apply to a public repository | Applied: section 6 states the current facts, removes the Workflows permission, and adds the CI trust rules and the public-repository test (R1, R23). A bot-owned fork is OSS-D21 |
| M5 | The PRD ignored how `axle` is developed today (457 merges in 30 days), and G2, G3 and R2 would have stopped it | Applied: section 5.5, G2 and G3 scoped by lane, R2 reworded, phase 0 no longer sized at a day, R25. Confirmation is OSS-D22 |
| M6 | "This repository goes public" exposes history, PR threads, issues, logs and customer names, and customer-hub issues would become public | Applied: the publication checklist (section 10.1, R26), section 7.5, R24, and R5 corrected. OSS-D15 goes back to Casey for confirmation, and OSS-D23 is new |
| New | Axle coding runner PRs open non-draft and can auto-merge, against "always a draft, Casey merges" | Recorded in section 6 and OSS-D16 |

Should-fix findings not applied in v0.7, left for the follow-on plan:

- S1: tie the tag to the soaked manifest digest; define release branches, `-rc` tags and a deprecation policy.
- S2: phase 0 against OpenSSF Scorecard and the OSPS Baseline (actions pinned by SHA, Dependabot, a tag ruleset,
  the organisation's two-factor requirement).
- S3: a volume-based shadow exit gate with a seeded adversarial set.
- S4: an AI-contribution policy in line with current practice (LLVM, the Linux kernel).
- S5: priority labels, issue forms and a stale lifecycle.
- S6: webhook receiver de-duplication, redelivery and hosting.
- S7: further metrics.

S8 is applied (R5). v0.7 has not itself been reviewed.

### Change log

| Version | Date | Change |
|---|---|---|
| v0.1 | 2026-11-11 | First draft from the card's recommendations |
| v0.2 | 2026-11-11 | Premium review findings applied (table above) |
| v0.3 | 2026-11-11 | Recorded Casey's decision in Hub Mattermost `#hub-ops` thread `bzss8mu4yfbb3xqn1aaiimsehh`: **"Grok Bot with Cursor" is the primary agent for maintaining the Axle codebase.** A dedicated Grok Bot account (not Casey's hub admin Grok Bot), always on, event-woken, delegating all code changes to Cursor cloud agents; own GitHub App identity, own Planka board and account, no Casey credentials; read-only scoped Axle MCP on the Brightwire GCP canary hub only, no Tenant A or EC connection. Mac Studio jobs become the fallback lane; an open-weights advisory VM is an optional later tier (R15). OSS-D1, D3 (except the token minter) and D4 marked decided; the account is new spend Casey approved. Updated sections 0, 2 (G2), 5, 6, 7.1, 8.1, 8.2, 8.4, 9.3, 11, 12, 14, 15 and 16. This supersedes the v0.2 M3 fix (hub responder rule) and the hub-runner lane for the maintainer role |
| v0.4 | 2026-11-13 | Recorded Casey's decision in Mattermost `#your-org-ops` thread `hwbwsomfr3yhure8g1sreb9k1o` (2026-11-13): the role was split between a named, accountable product-maintainer persona working through governed tools with no GitHub credential, and the dedicated `axle-maintainer[bot]`/Cursor lane as the execution identity that applied its proposals. OSS-D15's surface decided: this repository, `brightwire-ai/axle`, is the one being prepared for public release, superseding the fresh-public-repository option; the visibility change stays a human gate and publication timing is gated on hygiene and audit. OSS-D13 (license, DCO/CLA) stays open — no license or DCO/CLA choice is made here. The role split is superseded by v0.5; the OSS-D15 and OSS-D13 text stands |
| v0.5 | 2026-11-15 | Recorded Casey's instruction of 2026-11-15: **remove the named persona and the accountable/execution split; the maintainer is the product agent**, the agent harness that maintains `brightwire-ai/axle`. It acts on GitHub only as `axle-maintainer[bot]` and **codes fixes itself or delegates to a coding runner as needed** (a Cursor cloud agent or the Axle coding runner; new OSS-D16). Human gates are unchanged: Casey merges, tags, handles security and IAM, and makes the repository public. Section 11 and a new section 15 risk record that the agent reading untrusted issue text now holds the GitHub write identity, bounded by rulesets, draft-only PRs, human merge and caps. Fixed a truncated thread id in OSS-D15. Updated sections 0, 2, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16 and 17 |
| v0.6 | 2026-11-15 | Folded in the federated maintenance and release-adoption draft (v0.2 of 2026-11-13), on Casey's instruction to combine the two, so that one PRD covers the whole loop; #1450 is closed as superseded. Added: the loop party by party (5.4); the relay's intake labels (7.2); the update route, closure rules and capability split (7.6); the canary evidence contract (9.4); adoption hub by hub (9.5); goals G7 and G8; requirements R16 to R21; cross-hub checks (14); a planning cost estimate (8.4); OSS-D17 to D19. Corrected three places where the two drafts disagreed, each checked against `main`: issue filing already works through governed intake (repo edits skill), so the gap is the receiving side; the standing Tenant A Azure deployment is already the funded Azure canary (Azure PRD D3), so OSS-D6 is now about GCP only; and closure moves from the customer hub to the product agent, pending OSS-D17. Not carried over: the draft's role model and its first two rejected shortcuts, both written for the v0.4 split; its USD 225 monthly cap (this PRD keeps USD 150); and its P0 research tables, whose sources are now in the Related row. Narrowed one rule: the draft's ban on shell commands and digests in public text applies here to text that came from an installation, not to the product agent's replies about public code |
| v0.7 | 2026-11-16 | Applied the six must-fix findings of the second premium review (Claude Fable 5.2, 2026-11-15, of v0.4; table above). Applied as design, where they fit Casey's decisions: no hub MCP in the context that reads issue text (deferred; sections 5, 9.4, 11); the product agent's account holds nothing outside the maintainer lane (5.3); the current facts, the CI trust rules for bot branches and no Workflows permission (6); a new internal development lane section that scopes G2, G3 and R2 (5.5); the publication checklist (10.1) and customer issues after publication (7.5); R1, R2, R5 and R6 reworded and R22 to R26 added; a publication row in the rollout. Put to Casey, where they would alter a decision: the write gate (6.1, OSS-D20), a bot-owned fork (OSS-D21), the internal lane's identity and the R2 bypass (OSS-D22), customer issues after publication (OSS-D23), and OSS-D15 back for confirmation with an earlier change as the audit input. Fixed the section 17 pointer to the v0.1 review. Should-fix S1 to S7 are not applied |
| addendum | 2026-11-17 | Decision 2026-11-17, Casey, card OSS-MAINT-BOT. Independent cloud Grok Bot "Axle Maintainer" (`axle-maintainer[bot]`, not part of any deployment) triages and hands accepted fixes to a Cursor cloud agent as draft pull requests. Pedro (`pedro-product`) directs on the GitHub project board. `test:tenant-a` is the Tenant A sandbox check. Does not revise sections 0–17; the addendum supersedes them where they disagree. Bootstrap is `MAINTAINER.md` |
| v0.8 | 2026-12-05 | Recorded the Decision 2026-12-05 (Casey accepted the recommended defaults, card OSS-PLAN): a fully open platform with no Community and Enterprise split, superseding the 2026-11-13 open-core plan and `oss/EXTRACTION-PLAN.md`; publication as a fresh repository by cut-over, with this one renamed `axle-archive` (OSS-D15); Apache-2.0 with DCO and no CLA, and `LICENSE` added (OSS-D13); the maintainer starts now on the private repository; installation bugs are accepted by the maintainer, features by Pedro or Casey. Section 16 is now the decision register, with the v0.7 option text kept as 16.1; OSS-D24 (PageForge) is new. Updated the header, section 0 item 1, section 10, section 10.1 and section 14. `MAINTAINER.md` and `.github/labels.yml` follow the new acceptance rule |
| v0.9 | 2026-12-07 | Recorded the Decision 2026-12-07 (Casey, Claude Code session): Tenant A is the feature testbed and `brightwire` the GCP roster canary (OSS-D25, ADR-017, which supersedes ADR-016 decisions 1 and 6); where a change lives (OSS-D26); how Casey, Pedro and the maintainer direct work (OSS-D27); and what a hub admin does when a platform gap blocks them (OSS-D28). Updated the header, section 0 item 4, section 5.4 step 6, section 9.1 and the risk table. Casey accepted an earlier change (testbed adoption schedule) and #1665 (product director write path). `MAINTAINER.md`, the canary runbook banner and the hub-tickets skill follow |
