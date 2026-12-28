---
name: artifact-handoff
description: "Hand a file a persona produced to the originating conversation. Use when a specialist rendered or saved a file and the main conversation needs it on Teams, in SharePoint, or inside a Word or PowerPoint file. Do not pass another persona's filesystem path."
---

# Hand off a file you produced

Load this with `docs_read`, repo `platform`, path `docs/skills/spoke/artifact-handoff/SKILL.md`.

Every spoke loads this. Mattermost and Teams, one persona or many. There is no per-spoke switch.

A specialist work area and the main work area are separate. The Teams attachment check only accepts paths under the gateway media store and the sending persona's own work area. The SharePoint upload runs on the hub and accepts file bytes, never a path. Copying a file into another persona's directory is refused.

`artifact_publish` is the governed handoff. It reads a file in the caller's own work area, or a browser screenshot path the browser tool just returned, and stores a copy in the gateway media outbox. The result is a handle, `axle-artifact:<id>`. The handle is not a path. Put that handle in the reply to the parent conversation. Do not include the work-area path.

## Publish

1. Produce the file in your own work area, or take the screenshot with the browser tool.
2. Call `artifact_publish` with `path` set to that file. Optional `name` is a single file name, not a path.
3. Read `handle`, `width`, `height`, `size` and `sha256` from the result. A 1200×1200 PNG reports those dimensions. On `isError`, the file was not handed off. Say the tool's error. Do not invent a path or a link.

Your work area is your own directory. On a spoke where main's workspace is the workspace root, another seat still lives in `workspace/<id>/` or `workspace/personas/<id>/`. A file there is that seat's, including `site-renders/` from a page render and `site/media/` from a generated image. Publish that path. The parent directory does not make the file someone else's, and it does not let main publish a file from a nested seat. A path in another persona's work area, a path outside your work area, and a path that is not a browser media file are refused. Passing a filesystem path to Teams or as `content_base64` is still refused.

## Use the handle

The parent conversation, or the same persona, uses the handle. It does not need the original path.

| Destination | Call |
|---|---|
| Teams message in the originating thread | `message` send with the handle as `media` or `filePath` |
| SharePoint | `sharepoint_upload_file` or `sharepoint_replace_file` with the handle as `content_base64` |
| Word | `office_document_save` format `docx`, and a line by itself: `!image <handle>` |
| PowerPoint, or a Word file that is only the image | `artifact_office_package` with `format` `pptx` or `docx` and `artifact` set to the handle, then upload or attach the new handle |

`office_document_save` for a deck does not accept an image line. The package tool embeds the PNG unchanged, so a 1200×1200 image stays 1200×1200. Upload that package with the new handle. Do not pass ZIP bytes or a path yourself.

A handle lasts 24 hours. If it is unknown or expired, publish the file again. Do not look for the outbox directory and do not copy the file into another persona's work area.
