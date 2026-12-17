# Fuel Margin Plugin (`fuel-margin.mjs`)

Computes Fuel Bay fill percentage, estimated runway hours (explicitly labeled `estimate`), margin relative to a configurable `target_hours` (default `4`), and current ship thermal state.

- **Registered tool name:** `plugin_fuel_margin_check` (`readOnlyHint: true` forced)
- **Allowlisted downstream tools used:** `get_vitals`, `get_temperature`
- **Arguments:** `target_hours` *(optional number, default `4`)*

## Install

Copy [fuel-margin.mjs](./fuel-margin.mjs) into `~/.muaddib/plugins/fuel-margin.mjs`, set `MUADDIB_PLUGINS=1`, and verify with `node dist/index.js doctor`.
