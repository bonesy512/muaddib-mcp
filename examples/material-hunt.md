# Material Hunt (`get_inventory` + `analyze_material`)

Use this workflow to filter your cargo hold by a Digital Chemistry property, check likely refining yields for a stack in your hold, or inspect Material Analyzer property bands on a rock target.

## What to Ask

For materials already in your hold:

> Which items in my cargo carry `entanglement`? Call `get_inventory` with `property_filter: "entanglement"`, then call `analyze_material` on the matching item to check its properties and likely Processor refining yields.

For a composite rock in space (using its numeric target ID):

> Check what my Material Analyzer has scanned on rock `9223372036848705222` using `analyze_material`. Report the raw `low`/`high` property bands without guessing exact values.

## Tools That Fire

- **`get_inventory`** (`{ property_filter: "entanglement" }`), backed by `list_cargo` and per-stack `show_info({ item_id })` (capped at 100 stacks with a `truncated` flag).
- **`analyze_material`** (`{ target }`), backed by:
  - Hold item mode (name): `list_cargo`, `show_info`, and—if an online Processor has a matching refine recipe—`list_industry`, `list_recipes`, and `preview_recipe`.
  - Rock mode (numeric target ID): `get_rock_analysis`.

## What a Good Answer Looks Like

> **Matching Hold Stacks (`property_filter: "entanglement"`, `truncated: false`):**
> - **C-Salt** — 9.2 kg (`entanglement`: 1.5, `density`: 2100).
>
> **Hold Material Analysis (`Silicate Regolith`):**
> - Properties: `density` 2650, `entanglement` 0.7.
> - Likely refining yields (Emergency Processor → *Refine Silicate*, 4 runs, 120 s): ~148.5 kg **Silicon carbide** (`yield: 0.928`). *(If no Processor is online or no refine recipe matches, the tool returns `yields: null` with a plain-English reason instead of guessing.)*
>
> **Rock Analysis (`9223372036848705222`):**
> - 42% analyzed (420/1000 voxels, SNR 8.5): **Silicate Regolith** with `entanglement` band **0.4–0.9** (SNR-bounded uncertainty—never exact true values; yields remain `null` until mined ore is in cargo). If a rock reports `analyzed: 0`, it is unscanned and requires holding a Material Analyzer beam in-game first.

## Safety Note

Strictly read-only—this workflow never fires a Material Analyzer beam, mines rocks, or starts refining jobs. Fuel stacks (`is_fuel: true`) are never sent to `preview_recipe`, unscanned rocks never have values or yields fabricated, and all ship names, character identifiers, and spatial coordinates are stripped.
