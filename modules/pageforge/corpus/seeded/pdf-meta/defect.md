# pdf-meta — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` emits PDF document info with an
empty `/Title` and no `/Lang` entry. The `pdf-meta` row fails: title and
language must be set (PRD 6.1; PDF/UA and archival variants are deferred
and no conformance beyond what is supported is claimed). Exactly one
defect — page boxes, metadata markers and everything else are unchanged.

## Why the spec alone cannot carry it

Document info is written by the template and generator at emit time.
The collateral spec has no document-info fields; an empty `/Title` is a
fact of the emitted PDF.

## Fixed counterpart

See `fixed.md`: `/Title` set from the asset title and `/Lang` set.
