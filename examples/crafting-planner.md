# Crafting Planner (`plan_craft`, `plan_session`, and `get_schemas`)

Use this workflow to turn a target item or module into a full multi-step build tree across your Emergency Processor and Emergency Printer, see the exact raw materials left to gather after subtracting your non-fuel hold, spot offline facilities or blockers up front, and verify safety margins before you head out.

## What to Ask

For a full multi-step build plan for a specific item:

> Plan how to craft 1 Displacement Shield from my current hold. Call `plan_craft` with `target: "Displacement Shield"` and `quantity: 1`. Show the ordered steps, raw shopping list, total time, any alternative recipes, and any blockers.

For a full session plan that combines ship alerts, objectives, crafting steps, and fuel/heat/cargo safety checks:

> Help me plan a session to get a displacement shield online. Call `plan_session` with `goal: "displacement shield"`.

To browse everything you can craft right now or within 2 missing inputs without picking a target first:

> Check what I can craft from my current hold right now and what is within 2 missing inputs using `get_schemas` with `max_missing: 2`.

## Tools That Fire

- **`plan_craft`** (`{ target, quantity }`), backed by allowlisted `list_industry`, `list_recipes` (`only_runnable: false`), `list_cargo`, and `preview_recipe` (called only when a facility is online and every input is already in non-fuel cargo).
- **`plan_session`** (`{ goal }`), composing `get_status`, `plan_craft`, and `get_objectives` over the same allowlisted read-only tools.
- **`get_schemas`** (`{ max_missing: 2, target? }`) when browsing craftable and near-miss recipes across facilities.

## What a Good Answer Looks Like

> **Target:** 1× Displacement Shield via **Mass Displacement Shield** on **Emergency Printer** (online)
> **Total Estimated Time:** 100 s (~1.7 min) | **Blockers:** none
>
> **Ordered Build Steps:**
> 1. **Refine Alloy** on *Emergency Processor* (2 runs, ~60 s, `[estimate]`): uses 100 kg Raw Ore (to gather) -> ~20 kg Refined Alloy.
> 2. **Mass Displacement Shield** on *Emergency Printer* (1 run, ~40 s, `[estimate]`): uses 500 Structural Plate (in cargo), 5 kg C-Salt (in cargo), and 20 kg Refined Alloy (produced in step 1) -> 1 Displacement Shield.
>
> **Raw Shopping List (non-fuel cargo subtracted):**
> - **Raw Ore:** need `100 kg` (have `0 kg`).
>
> **Notes:**
> - Yields marked `[estimate]` use nominal per-run recipe output because inputs are not all in your hold yet; exact Digital Chemistry yields come from `preview_recipe` once inputs are aboard and the facility is online.
> - Any offline facility, cyclic recipe, depth-4 cap, or unresolved volume/trait input (`per_run_m3`, `qualifying_types`) appears explicitly under **Blockers** rather than being silently assumed craftable.

## Safety Note

Strictly read-only—this workflow never starts, pauses, or cancels industry jobs and never activates modules. All stacks marked `is_fuel: true` are excluded from cargo subtraction, availability math, and `preview_recipe` `item_ids`, so your ship's fuel is never planned as a crafting ingredient.
