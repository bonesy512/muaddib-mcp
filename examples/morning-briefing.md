# Morning Briefing (`get_status`)

Use this prompt when you log into EVE Frontier and want an immediate ship, objective, and crafting check without opening five separate panels.

## What to Ask

> Give me a morning briefing on my ship. Call `get_status` and highlight any active alerts first, then summarize hull, fuel, cargo, my next objective step, and any near-miss crafting opportunities.

## Tools That Fire

- **`get_status`** (composes `get_ship_state`, `get_objectives`, and `get_schemas({ max_missing: 2 })` under the read-only `observe` allowlist).

## What a Good Answer Looks Like

> **Alerts:**
> - **Overheat (warning):** Ship internal temperature is 719.4 K, above the 500 K overheat threshold. Move away from the star or power down heat-generating modules before running beams or casts.
> - **Low fuel (warning):** 1.5 hours remaining (90 min) at the current burn rate—below the 2-hour alert threshold.
>
> **Ship Summary:** Hull is at 100%, cargo hold is 12.5 / 349.8 m³ (3.6% full), 23 of 24 modules are online, and your Displacement Shield is not yet fitted.
>
> **Top Objectives:**
> - *Shelter* — Next step: **Install the Displacement Shield** (0/1 steps done).
> - *Shell Damage* — Next step: **Print Homeostatic Inoculation** (0/2 steps done).
>
> **Near-Miss Schemas:** 1 recipe is craftable now, and **Displacement Shield** on the Emergency Printer is 1 input away (`Refined Alloy`, which your Emergency Processor can refine).

## Safety Note

Strictly read-only. Alerts (`overheat`, `low_fuel`, `low_hull`, `cargo_nearly_full`) are computed deterministically in code—never guessed by the model. Ship names, coordinates, HUD markers, and other-player data are stripped, and fuel stacks (`is_fuel: true`) are never counted as crafting ingredients in the near-miss summary.
