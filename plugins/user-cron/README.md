# user-cron

Governed reminders on the OpenClaw gateway scheduler. The chart loads this plugin only when `gateway.userCron.enabled` is true (default false).

`user_cron` creates, lists, pauses, resumes, and deletes jobs for the signed-in person in the current chat. Jobs are ordinary `openclaw cron` agent turns: isolated, light context, a pinned budget model, announce delivery back to that chat. Pack-declared jobs (`declarationKey`) are never listed or changed. While the plugin is enabled it blocks the raw `cron` / `automations` tool so a shared seat cannot see another person's jobs.

The fired turn's tool list is `gateway.userCron.toolsAllow` (default `read`, `memory_search`, `memory_get`). It cannot include `cron`, `user_cron`, `exec`, `process`, `gateway`, or `openclaw`. Interactive approval gates still apply to any tool that is allowed.

No egress and no secret. Audit lines go to the gateway log as JSON (`audit` = `user-cron`) and do not include the stored prompt.
