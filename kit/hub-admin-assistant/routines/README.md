# Kit Routines

Hub-admin assistant routine definitions shipped with the Control API image. Schedules, overrides, `disabled`, caps, and `routines.authority` live exclusively in the fleet overlay (`policies/hub-admin.yaml`). Unit AX7 switches the hub scheduler to read routines from `/kit/hub-admin-assistant/routines/` when `assistantKit.enabled` is true.
