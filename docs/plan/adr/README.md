# Architecture decision records

Axle already has a canonical ADR collection in [`docs/adr/`](../../adr/ADR-001-planes-and-identities.md). Do not duplicate those decisions under `docs/plan/adr/`; this directory only points to the canonical series.

New records belong in `docs/adr/` and use a zero-padded identifier and descriptive slug:

```text
ADR-NNNN-short-title.md
```

Each ADR contains these sections:

1. **Context** — the problem, constraints, and forces behind the decision.
2. **Decision** — the chosen architecture and its scope.
3. **Consequences** — the expected benefits, costs, and follow-up work.
4. **Status** — for example Proposed, Accepted, Superseded, or Rejected, with a date when known.

The existing canonical records use the historical three-digit form (`ADR-001` through `ADR-019`). Keep those filenames and links stable; use the four-digit form for new records.

See [ADR-0001](0001-record-architecture-decisions.md) for the location decision.
