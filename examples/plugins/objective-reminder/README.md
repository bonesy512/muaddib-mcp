# Objective Reminder Plugin (`objective-reminder.mjs`)

Returns a focused reminder list of incomplete in-game objectives and the exact next task for each, omitting all HUD markers and spatial coordinates.

- **Registered tool name:** `plugin_objective_reminder_next` (`readOnlyHint: true` forced)
- **Allowlisted downstream tools used:** `list_objectives`
- **Arguments:** `max_items` *(optional integer, default `5`, max `20`)*

## Install

Copy [objective-reminder.mjs](./objective-reminder.mjs) into `~/.muaddib/plugins/objective-reminder.mjs`, set `MUADDIB_PLUGINS=1`, and verify with `node dist/index.js doctor`.
