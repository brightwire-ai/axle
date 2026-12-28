# Source reads and preview content operations

SKILL.md section 2 selects preview vs legacy PR and owns approval/security gates. Read this
procedure before source edits or content/media ops.

## Preserve the source

1. Use `control_api_request` GET `/api/tenants/<slug>/source?path=<path>` for your tenant only.
   `<path>` is a file, e.g. `site/pages/home.mdx`; POST and another slug are refused.
2. The body is `{repo, ref, sha, path, blob, size, encoding, redactions, redactedRules, content}`.
   `ref` is `main`, `sha` identifies that commit, and `content` is file text. Record document identity; apply section 2's 404/403 and redaction stop rules.
3. With zero redactions, construct the whole `write` from that text plus the requested change,
   preserving imports, layouts and reviewed behavior. For a preview follow-up, carry the preview
   branch's edits too, or use targeted `replace`; the main read cannot reset the preview.
4. Cite the source `sha` in the PR body or preview `reason`. Check existing runners/reviews and
   exact `site/**` paths; wait for slow work.

## Submit operations

Preview calls `site_preview_push` with `title`, `reason`, and ops. It posts `task.kind: edit`,
`pullRequest: false`, with no `review`. Without `publish-preview`, ordinary edits use
`coder-dispatch` (`{"cardId": "<id>"}`), not an inline runners body.

- `write` carries a whole file; `replace` carries `find` and `replace`; `append-line` appends.
- `delete`: `{op: delete, path}`, one file under `site/`, alongside the replacement edits.
  A 400 `task op must be one of` means an earlier platform change is not deployed: report, do not retry.
- `fetch` is media only, under `site/media/`: 10 MiB per file, 30 MiB per brief. Public media
  uses https without a sign-in page. SVG is a text `write`.
- A push pre-check 400 (`Could not resolve ...` or an uncopyable file) means no build
  ran. Correct the files before pushing again.

## SharePoint media

Use `{op: fetch, path: site/media/<file>, sharepoint: {drive_id, item_id}}`, with no `url`.
IDs: `sharepoint_list_drives`, `sharepoint_get_item`, or `sharepoint_search` (`id=`).
Web addresses, sharing links and `actor` are refused; `source` and `itemId` are not field names.

The Microsoft user is the signed-in Teams sender on the request creating the brief. That seat
must call the fetch; a child or `sessions_send` specialist has neither channel nor Microsoft user.
The ownership overlay for ordinary preview edits cannot move this call. A turn without a Microsoft
user cannot finish it. `sharepoint_download_file` returns bytes the seat cannot commit.

Hub `actorPassthrough` (off by default) can enable eligible person-driven document-client MCP
reads through the governed MCP port. It does not supply a delegated actor to Control API
`/runners` used by `site_preview_push`, so it does not remove this media materialization hop.
Signed-in Teams/main posts the SharePoint media fetch in either mode. Refuse person-scoped MCP
reads on cron, autonomous, nonbound or spawned-worker turns. Media sidecar restrictions still apply.

The tenant runner policy must list `fetchSources: ["sharepoint"]`; other spokes retain the https
form. After copying, reference `/media/<file>` in the page (`site/media/<file>` in the repo), never
SharePoint, sharing or graph URLs. Never use an open download for a SharePoint item.

## Review and verify

Apply SKILL.md section 2's independent source-review and green-head-check gates on legacy PRs.
A runner success opens a PR; `merge.sha` identifies the squash merge. Preview success instead
returns `push.sha` / `push.ref`, without review or PR. Only a merged promote PR creates its
`merge.sha`.

Then follow sections 3–4: matching rendered source, no failure, and changed-route rasters at
1280 and 390. Read `failed.reason`, `failed.sha` and `errorTail` to fix files before another
push; never blindly retrigger.
