# Merge-classes backlog run, 2026-09-24

Sweep log for the plan's interim lane (`docs/plan/merge-classes-plan.md`, cards MC11/MC12) plus the first deploy of
the P2 code. Seat: Casey's Mac (Claude Code), auto mode off for the merges; every merge below went through
`~/bin/axle-merge` (update-branch when BEHIND, wait CLEAN, squash, delete branch; failing non-CodeQL checks refuse).

## Outcome

| | start 13:20Z | end 15:00Z |
|---|---|---|
| open PRs (axle / fleet / agent-packs / axle-docs) | 30 (13 / 11 / 5 / 0) | 19 (6 / 7 / 6 / 0) |
| merged by the sweep (Class A, reviewer approve) | earlier change | earlier change |
| merged on Casey's decision in chat (Class B) | earlier change | earlier change |
| closed as superseded | earlier change | (landed via #279/#273), #262, #264 (via #261), #245 (probe) |

## What the deploy found

1. ** (MC22 fix cycle 1) had broken main.** Merged 2026-09-23 21:29Z on a `COMMENTED` verdict, it replaced
   `app.js` with a stub ("remaining routes omitted for brevity"), dropped `ROLE_NAMES`/`isScope`/`scopesForRole`/
   `resolveScopes` from `scopes.js` and wrote the LLM auth header as `Bearer ***}`. `server.js` imports the removed
   export, so the service could not start. The Cloud Build test step (build `baf31a8f`) was the only gate that caught
   it: the axle `ci` workflow does not run the control-api tests. Restored by **#283**.
2. **`requestManual` read GitHub's raw field names** (`html_url`, `user.login`) where `GitHubApp.pullRequest()` returns
   `url`/`author`; the route returned 500 on the hub. Fixed with a test by **#286**.
3. Deployed: `control-api@sha256:f82c1d66...` (Cloud Build `92a92634` from axle `18a8e39`), carrying MC20
   `mergeclasses.js` (#273) and MC22 `POST /api/reviews` (#279 as restored). Verified: -> 201, review row,
   Gabriela's verdict on GitHub within seconds; second call returns the same row.
4. **M3 in practice:** review rows were requested by hand for every open non-draft PR (13). Verdicts: 5 approve,
   4 comment, 4 request-changes. Class A with approve merged; is approved but conflicted.

## Open after the run

- **Casey decisions (Class B, reviewer approved):** (Planka persona identities on the six tenant
  spokes; both say "after #319 and the hub chart pin"). Class B, reviewer commented: (runner policy
  widening, flagged as a real capability expansion), agent-packs #45 and #47. Core:.
- **Back to authors:** (broken YAML), #278 (conflicts); agent-packs #48 (approved, CI red: "no pack.yaml
  found"), #50, #47, #45 (CI red or conflicts); #53 (reviewer wants the auto-provisioning claim sourced).
- **Drafts:**; (held). The sweep nudges after 7 idle days.

## Follow-ups for the EPIC

- MC22 fix cycle 2: wire `sweepOpenPulls` into the poller; `github.listAllowlistedRepos` / `github.pullRequests` do
  not exist; tests. Until then a seat requests rows by hand.
- Reviewer lane bug: agent-packs #50 and #54 received the **wiki** review prompt ("Wiki pages must cite their
  sources") although they touch `pack.yaml`; the prompt selection keys on routine paths, not the repo.
- MC21 (auto-merge by class) retires this sweep and the `routinePaths` gate: got `comment` only because a
  README under `services/` is outside routine paths, though `**/README.md` is Class A.
- New card: make axle `ci` run `services/control-api` `npm test` so a runner PR cannot merge green with a stub.
- Merge-helper rule added on the Mac: `UNSTABLE` merges when every *required* context is SUCCESS (CodeQL is optional).
