# Cargo Value Plugin (`cargo-value.mjs`)

Inspects non-fuel cargo stacks via capped `show_info` fan-out (default 15, hard cap 25), excludes `is_fuel: true` stacks cleanly so fuel is never ranked for crafting or offloading, and sorts items by observed Digital Chemistry property score (`valuation_source: "estimate"`, never inventing market prices).

- **Registered tool name:** `plugin_cargo_value_summary` (`readOnlyHint: true` forced)
- **Allowlisted downstream tools used:** `list_cargo`, `show_info`
- **Arguments:** `property_filter` *(optional string)*, `max_stacks` *(optional integer, default `15`, max `25`)*

## Install

Copy [cargo-value.mjs](./cargo-value.mjs) into `~/.muaddib/plugins/cargo-value.mjs`, set `MUADDIB_PLUGINS=1`, and verify with `node dist/index.js doctor`.
