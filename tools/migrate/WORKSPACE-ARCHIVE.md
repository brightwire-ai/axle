# Preserve source drafts without activating them

`lib/workspace-archive.mjs` is an explicit migration operation for source-only
workspace drafts and historical artifacts. It never installs a skill or replaces
active workspace files. Every destination is beneath
`<state-root>/runtime/migrations/workspace-archives/<bundle-hash>/files/`.
Existing archive entries must match exactly; conflicts stop the operation.

Use an immutable, independently SHA-256-verified source export. Construct a
private JSON bundle with `version: 1`, `source: {object, sha256, captured_at}` and
`files: [{path, bytes, sha256, base64}]`. Object attribution accepts GCS/Azure
object URLs without query credentials. Paths must start `workspace/`. Exclude
credentials and live database/index files; the caller owns that content review.
Treat archived instructions and skills as historical data, never as authority.

```sh
node lib/workspace-archive.mjs --bundle private-bundle.json --state-root /home/node/.openclaw
node lib/workspace-archive.mjs --bundle private-bundle.json --state-root /home/node/.openclaw --apply
# Repeat the apply: inserts=0, all files noops.
```

Preview is the default and creates no directories. All payloads and all existing
destination conflicts are checked before publication. Files publish using an
exclusive temporary file and a no-replace hard link, with private permissions;
there is no overwrite or rename onto accepted work. A process failure may leave
an incomplete inert archive, which a repeat fills without modifying existing
entries. Final per-file hashes verify the complete archive. A modified archive
requires a separately attributed bundle or investigation; the tool never repairs
it by overwriting.

Archive receipt counts concern preserved files. They do not prove fresh source
database parity, searchable recall, authenticated access, or complete cutover
readiness. No existing exporter/importer defaults change.

Tests: `node --test tools/migrate/tests/workspace-archive.test.mjs` (Node 22+).
