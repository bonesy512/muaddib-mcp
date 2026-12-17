# Muad'Dib Example Plugins Pack

Three working, conformance-safe, read-only local plugins for Muad'Dib (`muaddib-mcp`). Every plugin uses **only** allowlisted `observe` downstream tools via `ctx.callDownstream`, sanitizes outputs via `ctx.stripForbiddenFields`, excludes fuel stacks where relevant, and registers with forced `readOnly` annotations when `MUADDIB_PLUGINS=1`.

## Included Plugins

| Plugin | File | Registered MCP Tool | Downstream Tools Used (`observe`) | Purpose |
| --- | --- | --- | --- | --- |
| **Fuel Margin** | [fuel-margin/fuel-margin.mjs](./fuel-margin/fuel-margin.mjs) | `plugin_fuel_margin_check` | `get_vitals`, `get_temperature` | Fuel Bay fill %, estimated hours remaining (`estimate`), margin vs target hours, and thermal context. |
| **Objective Reminder** | [objective-reminder/objective-reminder.mjs](./objective-reminder/objective-reminder.mjs) | `plugin_objective_reminder_next` | `list_objectives` | Crisp list of incomplete active objectives and their exact next task (zero markers or coordinates). |
| **Cargo Value** | [cargo-value/cargo-value.mjs](./cargo-value/cargo-value.mjs) | `plugin_cargo_value_summary` | `list_cargo`, `show_info` (capped) | Ranks non-fuel cargo stacks by Digital Chemistry property richness (`estimate`), excluding `is_fuel` stacks separately. |

## Install & Enable

1. Copy any `.mjs` file you want into `~/.muaddib/plugins/`:
   ```powershell
   New-Item -ItemType Directory -Force "$HOME\.muaddib\plugins"
   Copy-Item .\examples\plugins\fuel-margin\fuel-margin.mjs "$HOME\.muaddib\plugins\"
   Copy-Item .\examples\plugins\objective-reminder\objective-reminder.mjs "$HOME\.muaddib\plugins\"
   Copy-Item .\examples\plugins\cargo-value\cargo-value.mjs "$HOME\.muaddib\plugins\"
   ```
2. Set `MUADDIB_PLUGINS=1` in your MCP client config `env` block (plugins are **off by default**).
3. Verify loaded plugin and tool counts with `node dist/index.js doctor`.

See [docs/PLUGINS.md](../../docs/PLUGINS.md) for the full plugin contract and security boundaries.
