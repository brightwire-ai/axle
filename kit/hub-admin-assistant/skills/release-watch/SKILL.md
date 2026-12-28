# Release Watch (Kit)

Monitors signed Axle releases and records a `fleet-adopt-release` plan when a newer signed release is available.

## Steps

1. Call `operator_policy` and `action_get` for `fleet-adopt-release`.
2. Compare the latest signed release digest against the fleet's current pinned release.
3. When a newer signed release is available and no open adopt plan exists (`plan_list`), record a `fleet-adopt-release` plan via `plan_record` pinned to the exact immutable release digest and signer.
4. Wait for an enrolled hub admin to approve; the server dispatches the scoped workflow which opens a **draft** pins PR only. Never merge automatically.
