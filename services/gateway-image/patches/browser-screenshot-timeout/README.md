# browser-screenshot-timeout

OpenClaw 2026.9.5 gives screenshot capture 20 seconds (`DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS` and the agent tool's `requestedTimeoutMs ?? 2e4`). Other browser actions use 60 seconds. A page that has already rendered can still fail the screenshot export with a timeout, which is what happened when a 1200×1200 tile was re-rendered in the main browser (HUS `018296b4`).

There is no config key for that default. This patch sets both sites to 60 seconds, the same budget as `DEFAULT_BROWSER_ACTION_TIMEOUT_MS`. A caller can still pass a shorter `timeoutMs`.

The saved screenshot lands in the gateway media store (`media/browser`, then an outbound copy). That path is not a persona work area. `artifact_publish` accepts it and returns a handle. The handle is what Teams and SharePoint use.

Anchors: `constants-*.mjs` and `plugin-service-*.mjs`. Applied from `enabled.txt`.
