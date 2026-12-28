---
title: Projects & workflow
sidebar_position: 6
---

# Projects & workflow

> The state of the work that runs on the boards (spoke project workflow): what is waiting on a
> human, which projects are active and how they stand against plan, and the process line the
> Friday review reads. Numbers come from the `projects` dataset in Pulse (dashboards
> `projects/overview` and `projects/process-health`); the boards hold the detail. Rewritten
> whole when it changes; the Friday process line is prepended to `what-changed.md`.

## Waiting on a human
| Board | Card | Decision needed | Named human | Waiting since |
|---|---|---|---|---|
| (board) | (card number and title) | (one line: options, recommendation) | (name) | (date) |

## Active projects
| Board | Owner | Phase | State | Estimate → spend | Findings |
|---|---|---|---|---|---|
| (board title, link) | (persona) | (R1, R2, …) | (list) | (USD estimate → USD spend so far) | (open sweep findings) |

## Stalled or over budget
- (board / card — rule that fired, since when, what recovery did; or "none")

## Coding runners in flight
| Board | Card | Runner state | Pull request |
|---|---|---|---|
| | | (queued / running / succeeded / failed) | (link) |

## Completed (last 30 days)
| Board | Done on | Cycle time | Cost variance | Human interventions | Retro card |
|---|---|---|---|---|---|
| | (date) | (days) | (spend / estimate) | (count) | (link) |

## Workflow boards
| Board | Owner | This week planned | Published | Notes |
|---|---|---|---|---|
| (standing board, e.g. content calendar) | | | | |

## Process line (Fridays)
- Week (ISO week): stall rate (share of active cards past threshold without a human gate), median
  cycle time (intake to done), cost variance (spend / estimate on closed EPICs), human interventions
  per project, kickbacks and their reason tags; one proposed process change and its card.
- Retro cards this week: (links)

## Sources
- Pulse `projects` dataset (dashboards `projects/overview`, `projects/process-health`; snapshot time)
- Boards: project boards touched this week (names and states); retro cards (label `retro`)
- Persona daily notes of the project owners (dates)
