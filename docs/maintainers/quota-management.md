# Quota management

This page defines how the internal maintainer paces work across subscription quotas. It implements [`size-concurrency`](policy.md#size-concurrency) alongside [`separate-apps`](policy.md#separate-apps), [`route-work`](policy.md#route-work), and [Internal & Trusted Maintainers](internal-maintainers.md).

If this page disagrees with [policy.md](policy.md) or [`.github/maintainer-policy.yml`](../../.github/maintainer-policy.yml), the two policy files win. Quota modes adjust concurrency, routing, and cadence; they never weaken CI, cross-model review, merge, or security gates ([policy.md](policy.md), [AGENTS.md](../../AGENTS.md)). Do not borrow or share another maintainer's quota.

## Quota pools

The internal maintainer draws from three independent subscription quota pools. Each pool resets on its own schedule, so modes are evaluated per pool.

- **Grok Bot plan.** Weekly usage limit shared with other apps on the plan. If there are no extra credits, work stops at 100%.
- **Antigravity.** The Gemini pool has a weekly window and a 5-hour window, shared across Gemini models including the orchestrator. There is a separate Claude/GPT pool.
- **Claude Code.** Weekly all-models limit plus a separate top-model weekly limit. Extra usage may be disabled.

## Reading each pool

- **Grok Bot plan.** Read the assistant's usage report. This check costs a little usage, so check approximately every 4 hours.
- **Antigravity.** Run `agy usage --json`. In headless runs, `SSH_TTY` must be set (for example, `SSH_TTY=/dev/pts/maint-ctl agy usage --json`).
- **Claude Code.** Run `claude -p /usage --output-format stream-json --verbose`, and read `rate_limit_event` lines in job logs.

Both CLI checks spend no tokens.

## Pacing rule

Compare the used percentage (`used`) with the elapsed percentage of the window (`elapsed`):

| Mode | Condition |
| --- | --- |
| `full` | Behind the clock (`used < elapsed`) and `used < 70%`. |
| `conserve` | Ahead of the clock (`used >= elapsed`) while `used < 85%`, or `used` from 70% up to (but not including) 85%. |
| `light` | `used >= 85%`. |

Modes are ordered from least to most restrictive: `full < conserve < light`.

- Full power resumes automatically after a reset.
- For a job, the most restrictive mode of the Grok Bot pool and that coder's pool wins.

## Work modes

| Mode | Parallel jobs in the maintainer VM | Allowed work and cadence |
| --- | --- | --- |
| `full` | Up to 6 | Backlog worker picks up new issues hourly. Use cloud coding agents for new work and top-model cross-reviews. |
| `conserve` | Up to 3 | Prefer the pool with the most headroom. Pick up fewer new issues. |
| `light` | Up to 2 | No new feature work. Only merge green PRs, watch CI, fix and review in-flight PRs, and handle urgent security work. Pause the backlog worker, and drop teammate assistants' frequent check-ins to every 4–6 hours. |

Do not start work that remaining quota cannot finish ([`size-concurrency`](policy.md#size-concurrency)). Security reports still follow [`vulnerability-reports`](policy.md#vulnerability-reports).

## Routing

- Send coding and review work to the pool with the most headroom.
- Avoid a pool's top-model bucket when that bucket is not in `full` mode.
- Cross-review must still use a different model family from the author ([`cross-review`](policy.md#cross-review), [cross-review procedure](multi-maintainer.md#cross-review)).

## Mechanism

- A `maint-quota` checker in the maintainer VM runs every 2 hours.
- Each run writes per-pool modes to a state file under the `maint-ctl` state directory, sets the shared job cap in `max-jobs`, and appends history for later tuning.
- `maint-ctl` warns in `light` mode and can enforce the mode with an opt-in environment variable.
- Routines read the mode before starting work.

## Saving effort

- In `conserve` and `light` modes, stop chasing a reviewer bot with repeated fix passes.
- Avoid noisy polling ([watch recipes](watch-recipes.md)).
- Batch VM calls.
