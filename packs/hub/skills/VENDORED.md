# Vendored skills

Pinned from mattpocock/skills commit `e4d08bbd9e963d9c2ffabefe892a6b2e7f3d1ed1` (upstream directory `skills/engineering/`, one folder per skill). Upstream license: MIT, Copyright (c) 2026 Matt Pocock. The license text is [LICENSE.mattpocock](LICENSE.mattpocock) and must stay beside these skills.

The pin was copied verbatim, then adapted so hub Planka is the tracker (`planka_create_card`, `planka_move_card`, `planka_create_comment`). List names: ready-for-agent = Ready, needs-info = Human Review, in-progress = In Progress, done = Done. `to-tickets` publishes one runner-ready card per tracer-bullet slice.

| Skill | Upstream path |
|---|---|
| wayfinder | skills/engineering/wayfinder |
| grill-with-docs | skills/engineering/grill-with-docs |
| to-spec | skills/engineering/to-spec |
| to-tickets | skills/engineering/to-tickets |
| triage | skills/engineering/triage |
| tdd | skills/engineering/tdd |
| implement | skills/engineering/implement |
| pr | skills/engineering/pr |
| code-review | skills/engineering/code-review |

No named skill was missing at that commit.

## How to bump

A bump is a new pull request with a new pin. Copy the skill folders from the new commit, record the commit in this file, keep `LICENSE.mattpocock` current, and adapt again so hub Planka stays the tracker. Do not edit these skills in place to chase upstream. This pack is the only install route. Do not install the upstream plugin.
