# Runner eval

A fixed set of coding tasks, one card shape, and one grader. The hub runner and a
baseline CLI (Claude Code, Codex, or Cursor's agent) get the same card. The grader
does not ask a model whether the diff is good.

The cheap suite is three axle replays. Each card budget is at most USD 1.50 and
900 seconds. Together they cap one harness at **USD 3.50** and **2100 seconds**.
Comparing the hub runner with one baseline is capped at **USD 7.00** of card
budget. The extended tasks are opt-in and are not started by `prove` unless you
ask for that suite.

## Tasks

| Id | Suite | What a pass is |
|---|---|---|
| `replay-teams-channel-id` | cheap | Sidecar unit test from an earlier change, installed from the gold commit |
| `replay-overlay-identity` | cheap | Sidecar unit test from the sidecar half of an earlier change |
| `replay-private-office` | cheap | Sidecar unit test from the sidecar half of an earlier change |
| `extended-cc1` | extended | `cloudcost.test.js` from an earlier change, after `npm ci` in `services/control-api`. Cap USD 3.00 and 1200 seconds |
| `extended-st02` | extended | Brief recovered from the server-tools plan. No merged oracle. A scope grade only checks the diff |
| `extended-tenant-a-gke-retire` | extended | Brief recovered from the fleet conflict card. Scope grade only, and only if you already have that checkout |

`prepare` checks out `base`, then copies the oracle tests from `gold` so the
agent can run them. `score` copies those tests again before it runs them, so a
weakened assertion does not count. A pass also requires a change under
`source_paths` and a diff inside `owns`.

## Commands

From `tools/runner-eval` (stdlib only):

```sh
python3 -m runner_eval check
python3 -m runner_eval list
python3 -m runner_eval list --suite cheap
python3 -m runner_eval list --suite spoke-build
python3 -m runner_eval card replay-overlay-identity
python3 -m runner_eval prepare replay-overlay-identity --dest /tmp/overlay
python3 -m runner_eval score replay-overlay-identity --worktree /tmp/overlay --harness hub --metrics usage.json
python3 -m runner_eval prove
python3 -m runner_eval compare --baseline base.json --candidate cand.json --repeats 3 --out blind.json --key-out key.json
python3 -m runner_eval compare --baseline claude --candidate codex --suite spoke-build --repeats 3 --report-only
python3 -m runner_eval unblind --result blind.json --key key.json
python3 -m runner_eval n5-check
python3 -m runner_eval score-rubric --ledger builds.json
```

`prove` checks the cheap oracles: the base commit fails the tests, and the gold
sources pass. It does not call a model. It needs this repository's git history
and Node.

`usage.json` is optional. Recognized fields are `wall_seconds`, `cost_usd`,
`requests`, and `tokens.input` / `tokens.output`. Missing numbers stay null.
The single-run result schema is `runner-eval-result.v1`.

### Paired blind comparison (`compare`)

`compare` evaluates a baseline and a candidate over the same task IDs across
`N` repeats (`--repeats`, default `3`):

- **Blind arm randomization:** assigns `arm_a` and `arm_b` randomly using
  `random.SystemRandom` (or `--seed` for deterministic unit tests) and
  randomizes pair execution order.
- **No identity or secret leakage:** the blind result packet
  (`runner-eval-compare.v1`) never names baseline vs candidate, arm labels,
  tokens, API keys, or brief text. Unavailable usage (such as USD on the
  subscription path) stays `null`, never `0`. Pass `--key-out <path>` to write
  the separate unblind key (`runner-eval-unblind.v1`), and run `unblind` later
  to join the key with the blind packet.
- **Noise-floor regression flagging:** reports per-arm `pass_rate`, `tokens`
  (`input`, `output`, `total`), `requests`, `cost_usd`, and `per_task` counts.
  `regression_flagged` is `true` only when the candidate pass rate drops below
  the baseline by more than `--noise-floor` (default `0.05`). Identical arms
  report `regression_flagged: false`. Pass `--report-only` to exit `0` even
  when a regression is flagged.
- **Per-run caps:** `--max-budget-usd`, `--max-tokens`, and `--max-requests`
  stop execution cleanly once a cap is reached and record
  `stop_reason: "budget_cap"` (with `cap_triggered` naming the limit) instead
  of `stop_reason: "completed"`.

`--baseline` and `--candidate` accept either pre-recorded result files/directories
(`.json`, `.jsonl`, or a directory of `.json` files) or baseline CLI harness
names (`claude`, `codex`, `cursor`). Harness mode is dry-run by default and
executes CLIs only when `--run --dest <dir>` is passed.

### Hub runner

`hub` writes the card and prints the bare card-only dispatch body for `POST /api/runners`
(`{"card": "https://boards.example.com/cards/123456"}` when `--card-id` is a Planka card URL, or a
bare 1–32 decimal-digit string).
Put the markdown on a Planka card first. The Control API reads BRIEF, SCOPE,
VERIFY, and BUDGET from that card and opens a draft pull request. This tool
does not merge.

```sh
python3 -m runner_eval hub replay-overlay-identity --dest /tmp/overlay-card
```

`--dispatch` posts that bare `card` JSON body directly to `RUNNER_EVAL_DISPATCH_URL`
(targeting `POST /api/runners`, not the Axle MCP `name`/`arguments` tool-call envelope
required by `POST /api/hub/runners`) only when `RUNNER_EVAL_DISPATCH_URL`,
`RUNNER_EVAL_TOKEN`, and `--card-id` are all set. The token is not printed.

### Baseline CLI

The baseline receives the same card file and no second brief. Claude's argv is
the headless form the runner image already knows. Codex is `codex exec` with
the card path. Cursor's agent is `agent -p` with the card path. If the binary
on the machine wants different flags, run it yourself and then `score` the
worktree. That is still the same grader.

```sh
python3 -m runner_eval baseline replay-overlay-identity --harness claude --dest /tmp/overlay-card
python3 -m runner_eval baseline replay-overlay-identity --harness claude --dest /tmp/overlay-card --run
```

`--run` is the only path that executes a model CLI. A missing binary exits
without a fake score. Wall time is recorded. Cost, requests, and tokens are
filled only when the process writes `.runner-eval/usage.json`.

## What this does not do

It does not start the three extended tasks, clone the fleet repository, or
spend a model budget. CC1's grader installs control-api dependencies when you
score that task. ST02 has no behavioral oracle until the tool exists on main.
The fleet conflict task cannot be prepared from this checkout.
