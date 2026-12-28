# claims — seeded defect (spec-level)

## What the fixture carries

The `big-number` stat region is a content render field: `placeholder` is
false and the number "98 percent of audits close same-day" carries no
`source`. That is exactly the PRD 6.4 seeded defect — an unsourced stat.
The C03 validator already rejects this spec ("a non-placeholder stat
needs a source"), and the C06 `claims` row must fail it for the same
reason: every stat needs a source that resolves against the claims
file. Exactly one defect — no other region carries a claim (everything
else is placeholder wireframe copy, legal on a wireframe render).

## Fixed counterpart

`fixed.json`: the same stat with a source reference into the claims
file. Resolving that reference against the actual claims file is C10+
work (no claims file exists yet); the fixture pins the presence of the
source, which is what the seeded defect removes.
