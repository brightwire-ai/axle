# ADR-0001: Record architecture decisions in the canonical ADR series

## Status

Accepted. This record documents the existing repository structure.

## Context

Axle already records architecture decisions in [`docs/adr/`](../../adr/ADR-001-planes-and-identities.md). Creating another decision series under `docs/plan/adr/` would split discovery, numbering, and links across two locations.

## Decision

Keep `docs/adr/` as the canonical ADR location. This plan directory is a pointer only; new architecture decisions are added to the canonical series using the format described in this directory's [README](README.md).

## Consequences

Readers have one authoritative decision history, existing links remain valid, and plan documents can link to canonical ADRs without copying their content. The historical canonical files retain their three-digit names; new records use the `ADR-NNNN-short-title.md` convention.
