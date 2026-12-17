# Tool Reference

Muad'Dib (`muaddib-mcp`) exposes **19 strictly read-only MCP tools** (six v1 tools, `get_status`, `plan_craft`, `plan_session`, `safe_to_log_off`, `advise`, `compare_materials`, `plan_route`, `get_briefing`, `track_goals`, `risk_forecast`, `loot_triage`, `recipe_roi`, and `return_trip`), **4 MCP prompts**, and **3 read-only MCP resources**. Every tool is registered in [src/tools.ts](../src/tools.ts) with:

- `readOnlyHint: true`
- `destructiveHint: false`
- `idempotentHint: true`
- `openWorldHint: false`

Successful calls return both a pretty-printed JSON text block in `content[0].text` and the parsed object in `structuredContent`. All example responses below were captured verbatim from `node dist/index.js --mock`.

> **Opt-in V2 Action Tools (`MUADDIB_ACTIONS=1`, default OFF):** When `MUADDIB_ACTIONS=1` is explicitly set, three additional confirmation-gated tools (`craft`, `raise_shield`, and preview-only `mine`) are registered over a separate `muaddib-actions` pairing. All 19 read-only tools and schemas below remain unchanged. See [V2-ACTIONS.md](./V2-ACTIONS.md) for v2 schemas, safety stops, and threat model.

## Shared Error Contract

Every refusal or failure returns `isError: true` with a single JSON text payload:

```json
{
  "error": {
    "code": "capability_unavailable",
    "message": "Human-readable explanation",
    "retryable": false
  }
}
```

| Error Code | Meaning | Typical Triggers |
| --- | --- | --- |
| `permission_denied` | Pairing/scope refused or downstream tool blocked by `DOWNSTREAM_ALLOWLIST`. | `not_paired`, `scope_denied`, player clicked Deny (latched for session), or non-allowlisted downstream tool. |
| `api_disabled` | Ghost Protocol API is disabled (kill-switch). | `api_disabled` / `kill_switch` (latched immediately for session; no retry loops). |
| `not_connected` | Local game client or character is unavailable. | `no_client`, `pipe_error`, `disconnected`, `no_character`, `not_in_game`, or missing binary. |
| `capability_unavailable` | Read cannot be satisfied in current game state or target is invalid. | `no_ship`, `ship_not_loaded`, `not_a_rock`, `ship_powered_off`, hold item not found, unknown bridge method, or malformed response. |

---

## 1. `get_ship_state`

Current ship state: hull integrity, fuel level and burn rate, cargo hold usage, fitted modules and power draw, displacement shield status, plus (live bridge) powergrid, temperature, sections, and ship stats.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {}
}
```

**Output Shape:**

- `hull_percent`: `number | null` (computed from `hull_hp` and `hull_damage`)
- `fuel`: `{ current, capacity, burn_rate_per_min, estimated_minutes_remaining }` (burn rate and minutes may be `null` when ship power is off)
- `cargo`: `{ used_m3, capacity_m3 }`
- `modules`: `[{ name, slot ("exterior" | "interior" | "unknown"), powered, power_draw, active? }]`
- `displacement_shield`: `{ fitted, active, fuel_hours_remaining }`
- Live bridge additions: `power` (`{ load, output, capacitor, capacitor_capacity }`), `temperature` (`{ internal_k, external_k, overheat_at_k, state }`), `sections` (`{ count, interior_modules, exterior_modules, exterior_limit, items[] }`), `stats` (`[{ title, stats[] }]`).
- Sanitization: `ship_name` and all position/coordinate keys are stripped recursively.

**Example Call:**

```json
{
  "name": "get_ship_state",
  "arguments": {}
}
```

**Example Response (`--mock`):**

```json
{
  "hull_percent": 100,
  "fuel": {
    "current": 420,
    "capacity": 600,
    "burn_rate_per_min": 2.1,
    "estimated_minutes_remaining": 200
  },
  "cargo": {
    "used_m3": 18.4,
    "capacity_m3": 60
  },
  "modules": [
    {
      "name": "Cutting Laser",
      "slot": "exterior",
      "powered": true,
      "power_draw": 12
    },
    {
      "name": "Displacement Shield",
      "slot": "interior",
      "powered": false,
      "power_draw": 0
    }
  ],
  "displacement_shield": {
    "fitted": true,
    "active": false,
    "fuel_hours_remaining": 9.5
  }
}
```

**Common Errors:** `no_ship` / `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 2. `get_system_scan`

Known celestial bodies and sites in the current solar system with distances in kilometres (`distance_km`, or `null` when the game reports `null`). Excludes all other players, ships, player structures, stations/ports, smart gates, refuges, cairns, and beacons.

**Composes downstream (`observe`):** `list_landmarks`, `get_map_info`, and `list_sites` (only when `include_sites` is `true`).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "include_sites": {
      "type": "boolean",
      "default": true
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `system_id`: `string`
- `bodies`: `[{ type ("star" | "planet" | "moon" | "lagrange_point" | "gate" | "asteroid_belt" | "asteroid_belt_cluster" | "trojan"), name, distance_km }]`
- `sites` (live bridge, empty `[]` when `include_sites: false`): `[{ type: "site", kind, name, distance_km }]`
- `system_info` (live bridge, optional): `[{ label?, value }]` from system map header/body chips.
- Sanitization: all `position`/coordinate and owner/pilot fields are stripped; untrusted landmark/site name strings pass through strictly as data.

**Example Call:**

```json
{
  "name": "get_system_scan",
  "arguments": {
    "include_sites": true
  }
}
```

**Example Response (`--mock`):**

```json
{
  "system_id": "G48|L11",
  "bodies": [
    {
      "type": "star",
      "name": "G48|L11",
      "distance_km": 0
    },
    {
      "type": "planet",
      "name": "G48|L11 I",
      "distance_km": 42000000
    },
    {
      "type": "gate",
      "name": "Stargate",
      "distance_km": 18500000
    }
  ]
}
```

**Common Errors:** `not_in_space` / `unknown_system` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 3. `get_inventory`

Cargo hold contents with quantities and Digital Chemistry properties, optionally filtered client-side by property name (case-insensitive).

**Composes downstream (`observe`):** `list_cargo`, then `show_info({ item_id })` per stack (capped at the first 100 stacks, setting `truncated: true` if cargo exceeds 100 stacks).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "property_filter": {
      "type": "string"
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `items`: `[{ name, quantity, unit, volume_m3?, is_fuel?, properties: [{ name, value_per_unit }] }]`
- `truncated` (live bridge): `boolean` (`true` if cargo exceeded the 100-stack `show_info` fan-out cap)
- Sanitization: all identity and position/coordinate fields are stripped recursively.

**Example Call:**

```json
{
  "name": "get_inventory",
  "arguments": {
    "property_filter": "entanglement"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "items": [
    {
      "name": "C-Salt",
      "quantity": 9.2,
      "unit": "kg",
      "properties": [
        {
          "name": "entanglement",
          "value_per_unit": 1
        }
      ]
    }
  ]
}
```

**Common Errors:** `no_ship` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 4. `get_schemas`

What the current hold can craft across ship facilities, including 1-level multi-step producible-input notes and `max_missing` near-miss schemas ranked by fewest missing inputs. Strictly excludes all `is_fuel: true` stacks—fuel is never planned as an ingredient.

**Composes downstream (`observe`):** `list_industry`, `list_recipes({ module_id, only_runnable: false })`, `list_cargo`, and `preview_recipe` (with explicit non-fuel `item_ids` for craftable candidates on online facilities).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string"
    },
    "max_missing": {
      "type": "integer",
      "minimum": 0,
      "default": 0
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `craftable`: `[{ recipe_id, name, kind, facility, facility_online, run_seconds, outputs[], missing: [], preview?, preview_reason? }]`
- `near_miss`: same schema objects for recipes with `1 <= missing.length <= max_missing`, ranked by fewest missing inputs first (tie-broken by most producible missing inputs, then name). Each missing entry includes `{ name, type_id, required, have, unit, reason, producible, produced_by?: { recipe_id, recipe, facility, kind } }`.
- Trait-based `qualifying_types`, density-dependent `per_run_m3` inputs, and unknown shapes never crash the solver; unresolved inputs are marked missing with an explicit `reason`.

**Example Call:**

```json
{
  "name": "get_schemas",
  "arguments": {
    "max_missing": 2
  }
}
```

**Example Response (`--mock`):**

```json
{
  "craftable": [],
  "near_miss": []
}
```

**Common Errors:** `no_ship` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`. (Offline-facility `preview_recipe` refusals such as `ship_powered_off` are recorded in `preview_reason` without failing the whole call.)

---

## 5. `get_objectives`

Active objectives with step-by-step progress, omitting HUD markers and spatial coordinates.

**Composes downstream (`observe`):** `list_objectives`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {}
}
```

**Output Shape:**

- `completed_count` (live bridge): `number`
- `total` (live bridge): `number`
- `objectives`: `[{ key?, title, description?, done?, steps: [{ label, done, kind?, active?, progress?, value? }] }]`
- Renames official `tasks[].title` -> `steps[].label` and `completed` -> `done`. Never calls `list_markers` and strips any `marker`/`markers`/coordinate keys.

**Example Call:**

```json
{
  "name": "get_objectives",
  "arguments": {}
}
```

**Example Response (`--mock`):**

```json
{
  "objectives": [
    {
      "title": "Shelter",
      "steps": [
        {
          "label": "Print Displacement Shield",
          "done": true
        }
      ]
    }
  ]
}
```

**Common Errors:** `not_connected`, `permission_denied`, `api_disabled`.

---

## 6. `analyze_material`

Material composition of a targeted rock (numeric target ID) or a hold item (by name), with Digital Chemistry properties and likely Processor refining yields when available.

**Composes downstream (`observe`):**
- **Hold item mode** (non-numeric `target`): `list_cargo`, `show_info({ item_id })`, plus `list_industry`, `list_recipes`, and `preview_recipe` if an online Processor has a matching refine recipe for the non-fuel stack.
- **Rock mode** (numeric `target` matching `/^\d+$/`): `get_rock_analysis({ ball_id })`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string"
    }
  },
  "required": ["target"],
  "additionalProperties": false
}
```

**Output Shape:**

- **Hold item mode (live bridge):** `{ mode: "hold_item", target, quantity, unit, is_fuel?, properties, composition, yields: { facility, recipe_id, recipe, runs, max_runs, seconds, outputs[], skipped_outputs? } | null, reason? }`. If no Processor is online, no refine recipe matches, or the stack is fuel, returns properties with `yields: null` and a plain-English `reason`.
- **Rock mode (live bridge):** `{ mode: "rock", target, scanned, analyzed, solid, analyzed_share, dwell_s, snr, lost, composition: [{ material, type_id?, type_name?, voxels, share, variant?: { variant_id?, property_bands: [{ property_id?, name, low, high }], ruled_out? } }], yields: null, uncertainty_note }`. When `analyzed: 0` or `lost: true`, reports unscanned (`scanned: false`, `composition: []`, `yields: null`) and never fabricates values.

**Example Call:**

```json
{
  "name": "analyze_material",
  "arguments": {
    "target": "C-Salt"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "target": "unknown",
  "composition": []
}
```

**Common Errors:** `not_a_rock`, `not_in_space`, `no_ship`, or hold item not found (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 7. `get_status`

Combined read-only briefing composing `get_ship_state`, `get_objectives`, and `get_schemas({ max_missing: 2 })` with deterministic in-code alerts.

**Composes downstream (`observe`):** Same allowlisted tools as `get_ship_state` + `get_objectives` + `get_schemas` (`get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_objectives`, `list_industry`, `list_cargo`, `list_recipes`, and `preview_recipe`).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {}
}
```

**Output Shape:**

- `alerts`: `[{ code ("overheat" | "low_fuel" | "low_hull" | "cargo_nearly_full"), severity ("warning" | "critical"), message, value, threshold }]`, computed strictly in code ([src/status.ts](../src/status.ts)):
  - `overheat`: `internal_k > overheat_at_k` (default `500 K`) or `state` is `"overheated"` / `"critical"`.
  - `low_fuel`: `estimated_minutes_remaining < 120` (2 hours), or fuel depleted (`current <= 0` with `capacity > 0`).
  - `low_hull`: `hull_percent < 50`.
  - `cargo_nearly_full`: `(used_m3 / capacity_m3) * 100 > 90`.
- `ship`: `{ hull_percent, fuel: { current, capacity, burn_rate_per_min, estimated_minutes_remaining, estimated_hours_remaining }, cargo: { used_m3, capacity_m3, fill_percent }, displacement_shield, modules_summary: { total, powered, offline }, temperature }`
- `top_objectives`: up to 5 objectives (incomplete first) with `{ title, done, next_step, steps_done, steps_total }`
- `near_miss_schemas`: up to 5 near-miss schemas from `max_missing: 2` with `{ name, facility, missing_count, missing: [{ name, producible, produced_by? }] }`
- `craftable_count`: `number`

**Example Call:**

```json
{
  "name": "get_status",
  "arguments": {}
}
```

**Example Response (`--mock`):**

```json
{
  "alerts": [],
  "ship": {
    "hull_percent": 100,
    "fuel": {
      "current": 420,
      "capacity": 600,
      "burn_rate_per_min": 2.1,
      "estimated_minutes_remaining": 200,
      "estimated_hours_remaining": 3.3
    },
    "cargo": {
      "used_m3": 18.4,
      "capacity_m3": 60,
      "fill_percent": 30.7
    },
    "displacement_shield": {
      "fitted": true,
      "active": false,
      "fuel_hours_remaining": 9.5
    },
    "modules_summary": {
      "total": 2,
      "powered": 1,
      "offline": 1
    },
    "temperature": null
  },
  "top_objectives": [
    {
      "title": "Shelter",
      "done": false,
      "next_step": null,
      "steps_done": 1,
      "steps_total": 1
    }
  ],
  "near_miss_schemas": [],
  "craftable_count": 0
}
```

**Common Errors:** Propagates errors from `get_ship_state`, `get_objectives`, or `get_schemas` (`no_ship`, `not_connected`, `permission_denied`, `api_disabled`).

---

## 8. `plan_craft`

Cycle-safe multi-step crafting planner (up to depth 4) across all ship facilities. Resolves recipes producing `target`, picks the recipe with the fewest missing inputs (noting alternatives), recursively expands producible missing inputs into dependency-ordered steps (deepest prerequisite first), subtracts available non-fuel cargo (strictly excluding `is_fuel: true` stacks), aggregates raw leaves into `shopping_list`, computes `total_time_seconds`, and surfaces offline facilities, unknown input shapes, cycles, and depth caps in `blockers[]` without crashing. Calls `preview_recipe` only when a facility is online and all inputs are already in non-fuel cargo; otherwise marks outputs `yield_source: "estimate"` with an explicit `estimate_note`.

**Composes downstream (`observe`):** `list_industry`, `list_recipes({ module_id, only_runnable: false })`, `list_cargo`, and `preview_recipe` (only for online facilities whose inputs are already in non-fuel cargo).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "target": {
      "type": "string"
    },
    "quantity": {
      "type": "integer",
      "minimum": 1,
      "default": 1
    }
  },
  "required": ["target"],
  "additionalProperties": false
}
```

**Output Shape:**

- `found`: `boolean` (`false` when no recipe matches `target`, returning `closest_matches[]` and an `unknown_target` blocker without fabricating steps)
- `target`: `string`, `quantity`: `number`
- `selected_recipe?`: `{ recipe_id, recipe, facility, facility_online }`
- `alternatives`: `[{ recipe_id, recipe, facility, facility_online, missing_inputs }]`
- `steps`: ordered execution steps `[{ depth, facility, facility_online, recipe_id, recipe, kind, runs, time_seconds, yield_source ("preview" | "estimate"), estimate_note?, inputs: [{ name, type_id, required, from_cargo, produced, to_gather, unit, note? }], outputs: [{ name, type_id, quantity, unit, yield_source }] }]`
- `shopping_list`: aggregated raw leaves still needed after subtracting non-fuel cargo `[{ name, type_id, quantity_needed, unit, have_in_cargo, reason? }]`
- `total_time_seconds`: `number`
- `blockers`: `[{ kind ("offline_facility" | "unknown_input_shape" | "cycle_detected" | "depth_limit" | "unknown_target"), message, facility?, recipe?, item? }]`
- `closest_matches?`: `string[]` (present when `found: false`)

**Example Call:**

```json
{
  "name": "plan_craft",
  "arguments": {
    "target": "Displacement Shield",
    "quantity": 1
  }
}
```

**Example Response (`--mock`):**

```json
{
  "found": true,
  "target": "Displacement Shield",
  "quantity": 1,
  "selected_recipe": {
    "recipe_id": 4001,
    "recipe": "Mass Displacement Shield",
    "facility": "Emergency Printer",
    "facility_online": true
  },
  "alternatives": [],
  "steps": [
    {
      "depth": 1,
      "facility": "Emergency Processor",
      "facility_online": true,
      "recipe_id": 3001,
      "recipe": "Refine Alloy",
      "kind": "refine",
      "runs": 2,
      "time_seconds": 60,
      "yield_source": "estimate",
      "estimate_note": "Estimated from nominal per-run output (inputs not all in hold yet; actual Digital Chemistry yield requires preview_recipe).",
      "inputs": [
        {
          "name": "Raw Ore",
          "type_id": 100,
          "required": 100,
          "from_cargo": 0,
          "produced": 0,
          "to_gather": 100,
          "unit": "kg"
        }
      ],
      "outputs": [
        {
          "name": "Refined Alloy",
          "type_id": 201,
          "quantity": 20,
          "unit": "kg",
          "yield_source": "estimate"
        }
      ]
    },
    {
      "depth": 0,
      "facility": "Emergency Printer",
      "facility_online": true,
      "recipe_id": 4001,
      "recipe": "Mass Displacement Shield",
      "kind": "print",
      "runs": 1,
      "time_seconds": 40,
      "yield_source": "estimate",
      "estimate_note": "Estimated from nominal per-run output (inputs not all in hold yet; actual Digital Chemistry yield requires preview_recipe).",
      "inputs": [
        {
          "name": "Structural Plate",
          "type_id": 98214,
          "required": 500,
          "from_cargo": 500,
          "produced": 0,
          "to_gather": 0,
          "unit": "count"
        },
        {
          "name": "C-Salt",
          "type_id": 83839,
          "required": 5,
          "from_cargo": 5,
          "produced": 0,
          "to_gather": 0,
          "unit": "kg"
        },
        {
          "name": "Refined Alloy",
          "type_id": 201,
          "required": 20,
          "from_cargo": 0,
          "produced": 20,
          "to_gather": 0,
          "unit": "kg"
        }
      ],
      "outputs": [
        {
          "name": "Displacement Shield",
          "type_id": 99034,
          "quantity": 1,
          "unit": "units",
          "yield_source": "estimate"
        }
      ]
    }
  ],
  "shopping_list": [
    {
      "name": "Raw Ore",
      "type_id": 100,
      "quantity_needed": 100,
      "unit": "kg",
      "have_in_cargo": 0
    }
  ],
  "total_time_seconds": 100,
  "blockers": []
}
```

**Common Errors:** `no_ship` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`. (Offline facilities and `preview_recipe` refusals such as `ship_powered_off` are surfaced as `blockers` / estimate notes rather than failing the call.)

---

## 9. `plan_session`

Free-text goal planner that matches `goal` (e.g. `"displacement shield"`, `"cast torch"`) against active objectives and known schema targets, then composes `get_status`, `plan_craft`, and `get_objectives` into an actionable session brief with alerts, material state, ordered next steps, and safety notes. When `goal` matches neither an objective nor a schema, returns `matched: false`, `goal_state: null`, `ordered_next_steps: []`, and `closest_matches`—never fabricating a plan.

**Composes downstream (`observe`):** Same allowlisted tools as `get_status` + `plan_craft` + `get_objectives` (`get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_objectives`, `list_industry`, `list_cargo`, `list_recipes`, and `preview_recipe`).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "goal": {
      "type": "string"
    }
  },
  "required": ["goal"],
  "additionalProperties": false
}
```

**Output Shape:**

- `goal`: `string`
- `matched`: `boolean`
- `current_alerts`: `StatusAlert[]` from `get_status`
- `goal_state`: `{ matched_objectives: [{ title, done, remaining_steps[] }], matched_recipe: string | null, have: [{ name, quantity, unit }], missing: ShoppingListItem[], producible: [{ recipe, facility, facility_online, runs, kind }], blockers: PlanBlocker[] } | null` (`null` when `matched: false`)
- `ordered_next_steps`: `[{ order, action ("resolve_blocker" | "gather" | "refine" | "print" | "objective"), description }]` (empty `[]` when `matched: false`)
- `safety_notes`: `string[]` summarizing ship heat margin, fuel runway hours (noting fuel is never planned as an ingredient), and free cargo volume (`m³`)
- `closest_matches?`: `{ objectives: string[], schemas: string[] }` (present when `matched: false`)
- `message?`: plain-English note when `matched: false`

**Example Call:**

```json
{
  "name": "plan_session",
  "arguments": {
    "goal": "displacement shield"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "goal": "displacement shield",
  "matched": true,
  "current_alerts": [],
  "goal_state": {
    "matched_objectives": [
      {
        "title": "Shelter",
        "done": false,
        "remaining_steps": []
      }
    ],
    "matched_recipe": "Mass Displacement Shield",
    "have": [
      {
        "name": "Structural Plate",
        "quantity": 500,
        "unit": "count"
      },
      {
        "name": "C-Salt",
        "quantity": 5,
        "unit": "kg"
      }
    ],
    "missing": [
      {
        "name": "Raw Ore",
        "type_id": 100,
        "quantity_needed": 100,
        "unit": "kg",
        "have_in_cargo": 0
      }
    ],
    "producible": [
      {
        "recipe": "Refine Alloy",
        "facility": "Emergency Processor",
        "facility_online": true,
        "runs": 2,
        "kind": "refine"
      },
      {
        "recipe": "Mass Displacement Shield",
        "facility": "Emergency Printer",
        "facility_online": true,
        "runs": 1,
        "kind": "print"
      }
    ],
    "blockers": []
  },
  "ordered_next_steps": [
    {
      "order": 1,
      "action": "gather",
      "description": "Gather 100 kg of Raw Ore."
    },
    {
      "order": 2,
      "action": "refine",
      "description": "Refine 2 run(s) of Refine Alloy on Emergency Processor (~60s) [estimate]."
    },
    {
      "order": 3,
      "action": "print",
      "description": "Print 1 run(s) of Mass Displacement Shield on Emergency Printer (~40s) [estimate]."
    }
  ],
  "safety_notes": [
    "Heat: temperature telemetry not reported in current mode.",
    "Fuel runway: 3.3 h (200 min) remaining (fuel is never planned as a crafting ingredient).",
    "Cargo space: 41.6 m³ free (18.4 / 60 m³ used)."
  ]
}
```

**Common Errors:** Propagates errors from `get_status`, `get_objectives`, or `plan_craft` (`no_ship`, `not_connected`, `permission_denied`, `api_disabled`).

---

## 10. `safe_to_log_off`

Pre-logoff safety evaluator ([src/logoff.ts](../src/logoff.ts)) assessing displacement shield fuel endurance vs `offline_hours` (estimated from `fuel_minutes_left` and explicitly labeled `estimate`), heat trend risk (internal and ambient temperature vs `overheat_at_k`), hull integrity, and non-fuel cargo at risk. Returns a deterministic `verdict` (`safe` | `risky` | `unsafe`), plain-English `reasons[]`, an actionable `checklist[]` (raise shield, move from star, refuel, dock), and an explicit `uncertainty_note`. Never claims certainty the data does not support—missing fuel endurance, temperature, or hull telemetry degrades the verdict to at least `risky`.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, and `list_cargo` (lightweight summary with zero `show_info` fan-out).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "offline_hours": {
      "type": "number",
      "exclusiveMinimum": 0,
      "default": 8
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `verdict`: `"safe" | "risky" | "unsafe"`
- `offline_hours`: `number`
- `reasons`: `string[]`
- `checklist`: `string[]` (deduplicated actionable reminders such as raising the Displacement Shield, moving away from the star, refueling, or docking)
- `shield_endurance`: `{ fitted, active, estimated_hours, endurance_source ("estimate" | "unknown"), estimate_note, meets_offline_hours }`
- `heat_risk`: `{ level ("nominal" | "elevated" | "critical" | "unknown"), internal_k, external_k, overheat_at_k, state, note }`
- `hull_state`: `{ hull_percent, status ("healthy" | "damaged" | "critical" | "unknown") }`
- `cargo_at_risk`: `{ used_m3, capacity_m3, fill_percent, non_fuel_stacks, fuel_stacks, notable_items: [{ name, quantity, unit }], note }`
- `uncertainty_note`: `string` noting that fuel endurance is an estimate and other players/ships are intentionally excluded.

**Example Call:**

```json
{
  "name": "safe_to_log_off",
  "arguments": {
    "offline_hours": 8
  }
}
```

**Example Response (`--mock`):**

```json
{
  "verdict": "unsafe",
  "offline_hours": 8,
  "reasons": [
    "Displacement Shield is fitted but currently inactive.",
    "Estimated fuel endurance (3.3 h [estimate]) is shorter than your planned 8 h offline.",
    "Temperature telemetry is unavailable in current data; cannot confirm thermal trend or star proximity."
  ],
  "checklist": [
    "Raise (activate) your Displacement Shield before logging off, or dock.",
    "Refuel your Fuel Bays before logging off, shorten your offline window, or dock.",
    "Move away from the local star if nearby and confirm ship temperature is nominal in-game.",
    "Dock to protect 2 non-fuel cargo stack(s) currently aboard."
  ],
  "shield_endurance": {
    "fitted": true,
    "active": false,
    "estimated_hours": 3.3,
    "endurance_source": "estimate",
    "estimate_note": "Estimate derived from current fuel_minutes_left at current burn rate; actual offline displacement shield burn may differ.",
    "meets_offline_hours": false
  },
  "heat_risk": {
    "level": "unknown",
    "internal_k": null,
    "external_k": null,
    "overheat_at_k": 500,
    "state": null,
    "note": "Temperature telemetry is unavailable in current data; cannot confirm thermal trend or star proximity."
  },
  "hull_state": {
    "hull_percent": 100,
    "status": "healthy"
  },
  "cargo_at_risk": {
    "used_m3": 18.4,
    "capacity_m3": 60,
    "fill_percent": 30.7,
    "non_fuel_stacks": 2,
    "fuel_stacks": 0,
    "notable_items": [
      {
        "name": "C-Salt",
        "quantity": 9.2,
        "unit": "kg"
      },
      {
        "name": "Structural Plate",
        "quantity": 740,
        "unit": "count"
      }
    ],
    "note": "2 non-fuel stack(s) aboard (30.7% hold full) would be at risk if the ship is destroyed while offline; 0 fuel stack(s) tracked separately."
  },
  "uncertainty_note": "Read-only snapshot only: fuel endurance is an estimate from fuel_minutes_left, and Muad'Dib intentionally excludes other players and ships so it cannot confirm nearby hostiles or future environmental changes."
}
```

**Common Errors:** `no_ship`, `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 11. `advise`

Deterministic read-only rules engine ([src/advise.ts](../src/advise.ts)) composing `get_status`, `safe_to_log_off` (8h window), `risk_forecast`, `get_objectives`, optional `plan_session(goal)`, and opt-in local journal alert history into ranked next actions. Priority order is enforced strictly in code: critical alerts and hostile/critical risk threats first (hostile lock/attack, overheat, fuel under 30 min, hull under 50%, critical `risk_forecast`), then warnings and log-off risks (high `risk_forecast`, low fuel under 2h, cargo over 90%, shield endurance under 8h or shield inactive, plus recurring past `watch_alert` patterns and anomalies when `MUADDIB_JOURNAL=1`), then crafting opportunities (goal plan steps and near-miss schemas missing 1–2 inputs), then active objective next steps. Every action traces directly to a returned datum—no game facts are invented.

**Composes downstream (`observe`):** Same allowlisted tools as `get_status` + `safe_to_log_off` + `risk_forecast` + `get_objectives` + optional `plan_session` (`get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_targets`, `list_objectives`, `list_industry`, `list_cargo`, `list_recipes`, `preview_recipe`).

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "goal": {
      "type": "string"
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `goal?`: `string` (echoed when a non-empty `goal` was supplied)
- `risk_forecast?`: `{ score, band ("low" | "moderate" | "high" | "critical"), confidence ("high" | "medium" | "low"), headline, top_threat (string | null) }`
- `actions`: `[{ rank, severity ("critical" | "warning" | "opportunity" | "info"), action, why, tool_hint }]`
- `summary`: `string` summarizing action counts and top priority

**Example Call:**

```json
{
  "name": "advise",
  "arguments": {
    "goal": "displacement shield"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "goal": "displacement shield",
  "actions": [
    {
      "rank": 1,
      "severity": "warning",
      "action": "Raise (activate) your Displacement Shield or dock before logging off.",
      "why": "safe_to_log_off verdict is \"unsafe\": Displacement Shield is fitted but inactive.",
      "tool_hint": "safe_to_log_off"
    },
    {
      "rank": 2,
      "severity": "warning",
      "action": "Refuel or dock before logging off for 8 h: shield fuel endurance is below 8 h.",
      "why": "safe_to_log_off estimates 3.3 h [estimate] fuel endurance (< 8 h target).",
      "tool_hint": "safe_to_log_off"
    },
    {
      "rank": 3,
      "severity": "opportunity",
      "action": "Gather 100 kg of Raw Ore.",
      "why": "Goal \"displacement shield\" matched recipe \"Mass Displacement Shield\".",
      "tool_hint": "plan_session"
    },
    {
      "rank": 4,
      "severity": "opportunity",
      "action": "Refine 2 run(s) of Refine Alloy on Emergency Processor (~60s) [estimate].",
      "why": "Goal \"displacement shield\" matched recipe \"Mass Displacement Shield\".",
      "tool_hint": "plan_session"
    },
    {
      "rank": 5,
      "severity": "opportunity",
      "action": "Print 1 run(s) of Mass Displacement Shield on Emergency Printer (~40s) [estimate].",
      "why": "Goal \"displacement shield\" matched recipe \"Mass Displacement Shield\".",
      "tool_hint": "plan_session"
    }
  ],
  "summary": "5 ranked action(s) (2 warning, 3 opportunity). Top priority: Raise (activate) your Displacement Shield or dock before logging off."
}
```

**Common Errors:** Propagates errors from `get_status`, `safe_to_log_off`, `get_objectives`, or `plan_session` (`no_ship`, `not_connected`, `permission_denied`, `api_disabled`).

---

## 12. `compare_materials`

Compares a Digital Chemistry property across hold cargo stacks (with capped `show_info` fan-out) and optionally nearby analyzed rocks (`get_rock_analysis` SNR bands) ([src/materials.ts](../src/materials.ts)). Verified cargo `value_per_unit` rows always sort ahead of uncertain rock SNR bands (`[low..high]`), every rock band is explicitly marked `uncertain: true` with an `uncertainty_note`, and `ranking_note` calls out whenever a rock band's upper bound exceeds the highest verified cargo value.

**Composes downstream (`observe`):** `list_cargo`, `show_info({ item_id })` (capped at 100 stacks), plus `list_targets` and `get_rock_analysis({ ball_id })` (capped at 20 rocks) when rock targets are present or passed in `candidates`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "property": {
      "type": "string",
      "minLength": 1
    },
    "candidates": {
      "type": "array",
      "items": {
        "type": "string"
      }
    }
  },
  "required": ["property"],
  "additionalProperties": false
}
```

**Output Shape:**

- `property`: `string`
- `truncated`: `boolean` (`true` if cargo exceeded the 100-stack `show_info` fan-out cap)
- `entries`: ranked table `[{ rank, name, source ("cargo" | "rock"), value (number | null), band ({ low, high } | null), uncertain (boolean), uncertainty_note?, quantity?, unit?, is_fuel?, distance_km? }]`
- `unscanned_rocks`: `[{ target_id, note }]` for targeted rocks with `analyzed: 0` (never invented)
- `skipped_candidates?`: `[{ candidate, reason }]` for explicitly requested rock candidates that failed analysis (e.g. `not_a_rock`)
- `ranking_note`: `string` explaining exact vs uncertain band ranking

**Example Call:**

```json
{
  "name": "compare_materials",
  "arguments": {
    "property": "entanglement"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "property": "entanglement",
  "truncated": false,
  "entries": [
    {
      "rank": 1,
      "name": "C-Salt",
      "source": "cargo",
      "value": 1,
      "band": null,
      "uncertain": false,
      "quantity": 9.2,
      "unit": "kg",
      "is_fuel": false
    }
  ],
  "unscanned_rocks": [],
  "ranking_note": "Ranked descending by exact cargo Digital Chemistry value_per_unit (is_fuel stacks flagged and never planned as crafting ingredients)."
}
```

**Common Errors:** `no_ship` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 13. `plan_route`

Read-only local system navigation advisor ([src/route.ts](../src/route.ts)) composing `get_system_scan` (`include_sites: true`) with ship fuel, heat, hull, and Torch/Cast modules (`list_modules`). Matches `destination` against known natural celestial bodies and sites in the current system—or returns `matched: false` with `closest_matches[]` without inventing a route. Reports `distance_km` honestly (`null` when the game returns `null`), `cast_readiness` (Torch modules fitted/online), `fuel_estimate` explicitly labeled `estimate`, `hazards[]`, and `checklist[]` with zero spatial coordinates.

**Composes downstream (`observe`):** `list_landmarks`, `get_map_info`, `list_sites`, `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "destination": {
      "type": "string",
      "minLength": 1
    }
  },
  "required": ["destination"],
  "additionalProperties": false
}
```

**Output Shape:**

- `destination`: `string`, `system_id`: `string | null`, `matched`: `boolean`
- `destination_match`: `{ name, type, kind?, distance_km } | null`
- `closest_matches?`: `string[]` (present when `matched: false`)
- `distance_km`: `number | null`, `distance_note`: `string`
- `cast_readiness`: `{ torch_fitted, torch_online, torch_modules: [{ name, slot, powered, active? }], ready_for_cast (boolean | null), note }`
- `fuel_estimate`: `{ source ("estimate" | "unknown"), current, capacity, estimated_minutes_remaining, estimated_hours_remaining, estimate_note }`
- `hazards`: `[{ code, severity ("warning" | "critical" | "info"), message }]`
- `checklist`: `string[]`
- `note`: `string`

**Example Call:**

```json
{
  "name": "plan_route",
  "arguments": {
    "destination": "Stargate"
  }
}
```

**Example Response (`--mock`):**

```json
{
  "destination": "Stargate",
  "system_id": "G48|L11",
  "matched": true,
  "destination_match": {
    "name": "Stargate",
    "type": "gate",
    "distance_km": 18500000
  },
  "distance_km": 18500000,
  "distance_note": "Current scan reports 18,500,000 km to \"Stargate\".",
  "cast_readiness": {
    "torch_fitted": false,
    "torch_online": false,
    "torch_modules": [],
    "ready_for_cast": false,
    "note": "No Torch or Cast module is fitted according to list_modules."
  },
  "fuel_estimate": {
    "source": "estimate",
    "current": 420,
    "capacity": 600,
    "estimated_minutes_remaining": 200,
    "estimated_hours_remaining": 3.3,
    "estimate_note": "Estimate from current fuel_minutes_left at current burn rate; actual warp or cast fuel cost depends on mass, distance, and drive burn and is not guaranteed by read-only telemetry."
  },
  "hazards": [
    {
      "code": "unknown_heat",
      "severity": "info",
      "message": "Temperature telemetry unavailable in current data; check heat gauge before warping or casting."
    }
  ],
  "checklist": [
    "Check ship temperature in-game before initiating warp or cast.",
    "Fit and power a Torch/Cast module if you plan to cast.",
    "Verify \"Stargate\" on your in-game navigation overview before warping manually (Muad'Dib is strictly read-only)."
  ],
  "note": "Read-only local system navigation advice for \"Stargate\" in system G48|L11. No spatial coordinates are returned, and Muad'Dib never initiates warp or jump commands."
}
```

**Common Errors:** `no_ship`, `not_in_space`, `unknown_system` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 14. `get_briefing`

One-call daily briefing ([src/briefing.ts](../src/briefing.ts)) composing `advise`, `risk_forecast` (headline and band), active objectives, near-miss crafting schemas (fuel strictly excluded), 7-day journal trends, and deterministic anomaly detection into a compact structured summary (`narration_seconds_target: 30`) that an AI assistant can narrate in 30 seconds. Every datum traces directly to telemetry, fuel hours remain explicitly labeled `estimate`, and zero forbidden identity or spatial keys are surfaced.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_targets`, `list_objectives`, `list_industry`, `list_cargo`, `list_recipes`, `preview_recipe`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "goal": {
      "type": "string"
    },
    "offline_hours": {
      "type": "number",
      "exclusiveMinimum": 0,
      "default": 8
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `headline`: `string`, `narration_seconds_target`: `30`, `goal?`: `string`
- `risk_forecast`: `{ score, band ("low" | "moderate" | "high" | "critical"), confidence ("high" | "medium" | "low"), headline, top_threat (string | null) }`
- `ship_snapshot`: `{ hull_percent, fuel_hours_estimate, fuel_source ("estimate" | "unknown"), cargo_fill_percent, internal_k, temperature_state, shield_fitted, shield_active, logoff_verdict ("safe" | "risky" | "unsafe") }`
- `urgent_alerts`: `[{ severity ("critical" | "warning"), action, why }]` (up to 4)
- `top_actions`: `[{ rank, severity, action, tool_hint }]` (up to 4 from `advise`)
- `objectives_summary`: `{ active_count, next_steps: [{ objective, next_step, progress }] }` (up to 3)
- `near_miss_crafting`: `[{ name, facility, missing_count, missing_inputs }]` (up to 3, fuel excluded)
- `journal_patterns`: `{ enabled, recurring_alerts: [{ code, count, latest_timestamp }] }`
- `history_7d`: `{ enabled, window_days (7), sessions_count, watch_sessions_count, server_sessions_count, total_watch_time_seconds, total_watch_time_minutes, watch_time_source ("recorded" | "estimate"), recurring_alerts: [{ code, count, first_half_count, second_half_count, trend ("increasing" | "decreasing" | "stable"), trend_source ("estimate"), latest_timestamp }], goals_from_plan_session: [{ goal, mentions, first_seen, last_seen, matched_objectives, completion_signal ("completed" | "in_progress" | "unmatched"), signal_source ("estimate"), signal_detail }], estimate_note }`
- `anomalies`: `{ status ("quiet" | "active" | "clear"), session_count, min_sessions_required (3), message, anomalies: [{ code ("alert_frequency_spike" | "fuel_burn_rate_change" | "heat_event_clustering"), severity, summary, source ("estimate"), data }] }` (explicitly quiet under 3 recorded sessions)
- `talking_points`: `string[]` (3–5 crisp plain-English sentences for 30-second narration)

**Example Call:**

```json
{
  "name": "get_briefing",
  "arguments": {}
}
```

**Example Response (`--mock`):**

```json
{
  "headline": "No critical emergencies; 2 warnings to review (Raise (activate) your Displacement Shield or dock before logging off.)",
  "narration_seconds_target": 30,
  "ship_snapshot": {
    "hull_percent": 100,
    "fuel_hours_estimate": 3.3,
    "fuel_source": "estimate",
    "cargo_fill_percent": 30.7,
    "internal_k": null,
    "temperature_state": null,
    "shield_fitted": true,
    "shield_active": false,
    "logoff_verdict": "unsafe"
  },
  "urgent_alerts": [
    {
      "severity": "warning",
      "action": "Raise (activate) your Displacement Shield or dock before logging off.",
      "why": "safe_to_log_off verdict is \"unsafe\": Displacement Shield is fitted but inactive."
    },
    {
      "severity": "warning",
      "action": "Refuel or dock before logging off for 8 h: shield fuel endurance is below 8 h.",
      "why": "safe_to_log_off estimates 3.3 h [estimate] fuel endurance (< 8 h target)."
    }
  ],
  "top_actions": [
    {
      "rank": 1,
      "severity": "warning",
      "action": "Raise (activate) your Displacement Shield or dock before logging off.",
      "tool_hint": "safe_to_log_off"
    },
    {
      "rank": 2,
      "severity": "warning",
      "action": "Refuel or dock before logging off for 8 h: shield fuel endurance is below 8 h.",
      "tool_hint": "safe_to_log_off"
    }
  ],
  "objectives_summary": {
    "active_count": 1,
    "next_steps": []
  },
  "near_miss_crafting": [],
  "journal_patterns": {
    "enabled": false,
    "recurring_alerts": []
  },
  "talking_points": [
    "Ship status: hull 100%, ~3.3 h fuel [estimate], cargo 30.7% full; log-off verdict is unsafe.",
    "Priority warning: Raise (activate) your Displacement Shield or dock before logging off."
  ]
}
```

**Common Errors:** `no_ship` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 15. `track_goals`

Read-only local goal tracker ([src/goals.ts](../src/goals.ts)) over the opt-in local journal (`MUADDIB_JOURNAL=1`, default off). When called with `goal`, records explicit goal intent to `~/.muaddib/journal.jsonl` only if `MUADDIB_JOURNAL=1`—otherwise returns `status: "not_recorded"` with a plain-English explanation and creates no files. When called without `goal`, aggregates tracked goals from `goal_track` and `plan_session` journal entries (`first_seen`, `last_seen`, `days_active`, `mentions`, `sources`) joined with live `get_objectives` (`related_objective` or `null`, never fabricating progress).

**Composes downstream (`observe`):** `list_objectives`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "goal": {
      "type": "string"
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- **Record mode (`goal` provided):** `{ mode: "record", goal, recorded (boolean), status ("recorded" | "not_recorded"), timestamp?, reason?, how_to_enable?, related_objective ({ title, done, steps_done, steps_total, next_step } | null), progress_note }`
- **List mode (`goal` omitted):** `{ mode: "list", journal_enabled, total_goals, goals: [{ goal, first_seen, last_seen, days_active, mentions, sources, related_objective, progress_note }], note }`

**Example Call:**

```json
{
  "name": "track_goals",
  "arguments": {}
}
```

**Example Response (`--mock`, default journal off):**

```json
{
  "mode": "list",
  "journal_enabled": false,
  "total_goals": 0,
  "goals": [],
  "note": "Local journal is disabled (MUADDIB_JOURNAL is not '1') and no prior goals exist on disk. Set MUADDIB_JOURNAL=1 to record and track goals locally."
}
```

**Common Errors:** Never fails solely due to missing journal file; live objective lookup falls back gracefully to `related_objective: null` without fabricating progress.

---

## 16. `risk_forecast`

Deterministic `0–100` session risk evaluator ([src/risk.ts](../src/risk.ts)) combining hostile presence (`list_targets` counts only—never player/ship IDs or coordinates), ship heat, fuel runway, hull integrity, cargo fill, and opt-in 7-day journal trends into a risk band (`low` `0–24`, `moderate` `25–49`, `high` `50–74`, `critical` `75–100`), a ranked `what_kills_you_first` list (each citing its exact datum and time-to-critical estimate labeled `estimate`), and actionable mitigations. Deterministic weights (`hostiles: 30`, `heat: 25`, `fuel: 22`, `hull: 15`, `cargo: 4`, `journal_trends: 4`) are documented in code. Quiet honesty: any unavailable telemetry is explicitly listed in `missing_telemetry`, and `score` is computed strictly from available signals with a `confidence` (`high` / `medium` / `low`) rating.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_targets`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {}
}
```

**Output Shape:**

- `score`: `number` (`0..100`), `band`: `"low" | "moderate" | "high" | "critical"`
- `confidence`: `"high" | "medium" | "low"`, `confidence_note`: `string`
- `observed_weight`: `number`, `max_weight`: `100`
- `headline`: `string`
- `what_kills_you_first`: `[{ rank, hazard ("hostiles" | "heat" | "fuel" | "hull" | "cargo" | "journal_trends"), points, max_points, datum, time_to_critical_estimate, time_source ("estimate" | "unknown"), mitigation }]`
- `mitigations`: `string[]` (deduplicated)
- `missing_telemetry`: `string[]`
- `weights_used`: `{ hostiles, heat, fuel, hull, cargo, journal_trends }`

**Example Call:**

```json
{
  "name": "risk_forecast",
  "arguments": {}
}
```

**Example Response (`--mock`):**

```json
{
  "score": 3,
  "band": "low",
  "confidence": "medium",
  "confidence_note": "Score computed strictly from available signals (71/100 weight); missing: temperature (internal_k / state), journal_history (opt-in MUADDIB_JOURNAL=1 off).",
  "observed_weight": 71,
  "max_weight": 100,
  "headline": "Session risk 3/100 (low, medium confidence) — top threat: Estimated fuel remaining: 200 min (3.3 h) [estimate].",
  "what_kills_you_first": [
    {
      "rank": 1,
      "hazard": "fuel",
      "points": 3,
      "max_points": 22,
      "datum": "Estimated fuel remaining: 200 min (3.3 h) [estimate]",
      "time_to_critical_estimate": "~3.3 h remaining at current burn [estimate]",
      "time_source": "estimate",
      "mitigation": "Top up Fuel Bays before extending the session."
    }
  ],
  "mitigations": [
    "Top up Fuel Bays before extending the session."
  ],
  "missing_telemetry": [
    "temperature (internal_k / state)",
    "journal_history (opt-in MUADDIB_JOURNAL=1 off)"
  ],
  "weights_used": {
    "hostiles": 30,
    "heat": 25,
    "fuel": 22,
    "hull": 15,
    "cargo": 4,
    "journal_trends": 4
  }
}
```

**Common Errors:** `no_ship`, `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 17. `loot_triage`

Suggestion-only (`executed: false`, `suggestion_only: true` always) cargo value-density ranker ([src/triage.ts](../src/triage.ts)). Scores non-fuel cargo stacks by Digital Chemistry property richness, active objective relevance, and recipe input scarcity divided by stack volume (`m³`). When cargo fill exceeds `cargo_threshold_percent` (default `85`), suggests jettison candidates lowest value density first until projected fill drops back to or below threshold, reporting cumulative `total_freed_m3`. Cargo stacks marked `is_fuel: true` are **strictly protected** and never included in `ranked_stacks` or `jettison_candidates`.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_cargo`, `show_info` (capped at 100 stacks), `list_objectives`, `list_industry`, `list_recipes`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "cargo_threshold_percent": {
      "type": "number",
      "exclusiveMinimum": 0,
      "maximum": 100,
      "default": 85
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `executed`: `false` (always), `suggestion_only`: `true` (always)
- `cargo_threshold_percent`, `cargo_used_m3`, `cargo_capacity_m3`, `cargo_fill_percent`, `over_threshold`
- `fuel_stacks_protected`: `number`, `fuel_volume_protected_m3`: `number`
- `ranked_stacks`: `[{ rank, name, quantity, unit, volume_m3, volume_source ("cargo" | "estimated_from_quantity"), value_score, value_density_per_m3, breakdown: { chemistry_score, objective_relevance_score, recipe_scarcity_score }, properties, is_fuel: false }]`
- `jettison_candidates`: `[{ name, quantity, unit, volume_m3, value_density_per_m3, cumulative_freed_m3, reason }]`
- `total_freed_m3`: `number`, `projected_fill_percent`: `number | null`, `density_source`: `"estimate"`, `note`: `string`

**Example Call:**

```json
{
  "name": "loot_triage",
  "arguments": {
    "cargo_threshold_percent": 85
  }
}
```

**Example Response (`--mock`):**

```json
{
  "executed": false,
  "suggestion_only": true,
  "cargo_threshold_percent": 85,
  "cargo_used_m3": 18.4,
  "cargo_capacity_m3": 60,
  "cargo_fill_percent": 30.7,
  "over_threshold": false,
  "fuel_stacks_protected": 0,
  "fuel_volume_protected_m3": 0,
  "ranked_stacks": [
    {
      "rank": 1,
      "name": "C-Salt",
      "quantity": 9.2,
      "unit": "kg",
      "volume_m3": 4.6,
      "volume_source": "cargo",
      "value_score": 16,
      "value_density_per_m3": 3.48,
      "breakdown": {
        "chemistry_score": 15,
        "objective_relevance_score": 0,
        "recipe_scarcity_score": 0
      },
      "properties": [
        "entanglement"
      ],
      "is_fuel": false
    },
    {
      "rank": 2,
      "name": "Structural Plate",
      "quantity": 740,
      "unit": "count",
      "volume_m3": 13.8,
      "volume_source": "cargo",
      "value_score": 1,
      "value_density_per_m3": 0.07,
      "breakdown": {
        "chemistry_score": 0,
        "objective_relevance_score": 0,
        "recipe_scarcity_score": 0
      },
      "properties": [],
      "is_fuel": false
    }
  ],
  "jettison_candidates": [],
  "total_freed_m3": 0,
  "projected_fill_percent": 30.7,
  "density_source": "estimate",
  "note": "Cargo (30.7%) is within the 85% threshold; no jettison candidates suggested. 0 fuel stack(s) strictly protected. Suggestion only — Muad'Dib never jettisons cargo."
}
```

**Common Errors:** `no_ship`, `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 18. `recipe_roi`

Crafting ROI ranker ([src/roi.ts](../src/roi.ts)) ordering craftable and near-miss (`missing <= max_missing`) schemas across ship facilities by `roi_score = value_score / scarcity_score`. `value_score` weighs active objective relevance, downstream recipe usage count (intermediate materials that unlock further recipes), and base craft value; `scarcity_score` weighs missing input count, rare/trait qualifying inputs, and unknown input shapes. Fuel stacks (`is_fuel: true`) are strictly excluded when checking available cargo.

**Composes downstream (`observe`):** `list_industry`, `list_recipes`, `list_cargo`, `list_objectives`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "top_n": {
      "type": "integer",
      "minimum": 1,
      "maximum": 25,
      "default": 5
    },
    "max_missing": {
      "type": "integer",
      "minimum": 0,
      "default": 2
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `top_n`, `max_missing`, `total_evaluated`, `fuel_excluded: true`, `score_source: "estimate"`
- `recommendations`: `[{ rank, name, facility, facility_online, kind, craftable_now, near_miss, missing_count, missing_inputs, roi_score, breakdown: { value_score, objective_relevance, downstream_usage_count, downstream_usage_score, base_craft_value, scarcity_score, rare_property_inputs, unknown_shape_inputs }, why }]`
- `note`: `string`

**Example Call:**

```json
{
  "name": "recipe_roi",
  "arguments": {
    "top_n": 5,
    "max_missing": 2
  }
}
```

**Example Response (`--mock`):**

```json
{
  "top_n": 5,
  "max_missing": 2,
  "total_evaluated": 2,
  "fuel_excluded": true,
  "score_source": "estimate",
  "recommendations": [
    {
      "rank": 1,
      "name": "Refine Alloy",
      "facility": "Emergency Processor",
      "facility_online": true,
      "kind": "refine",
      "craftable_now": false,
      "near_miss": true,
      "missing_count": 1,
      "missing_inputs": [
        "Raw Ore"
      ],
      "roi_score": 12,
      "breakdown": {
        "value_score": 30,
        "objective_relevance": 0,
        "downstream_usage_count": 1,
        "downstream_usage_score": 20,
        "base_craft_value": 10,
        "scarcity_score": 2.5,
        "rare_property_inputs": 0,
        "unknown_shape_inputs": 0
      },
      "why": "feeds 1 downstream recipe(s) (+20); near-miss: missing 1 input(s) (Raw Ore)"
    },
    {
      "rank": 2,
      "name": "Mass Displacement Shield",
      "facility": "Emergency Printer",
      "facility_online": true,
      "kind": "print",
      "craftable_now": false,
      "near_miss": true,
      "missing_count": 1,
      "missing_inputs": [
        "Refined Alloy"
      ],
      "roi_score": 8.33,
      "breakdown": {
        "value_score": 25,
        "objective_relevance": 10,
        "downstream_usage_count": 0,
        "downstream_usage_score": 0,
        "base_craft_value": 15,
        "scarcity_score": 3,
        "rare_property_inputs": 1,
        "unknown_shape_inputs": 0
      },
      "why": "matches objective \"Shelter\" (+10); near-miss: missing 1 input(s) (Refined Alloy); 1 rare/trait input(s)"
    }
  ],
  "note": "Ranked top 2 of 2 schema(s) (missing <= 2) by value/scarcity ROI [estimate]. Cargo stacks marked is_fuel: true are strictly excluded."
}
```

**Common Errors:** `no_ship`, `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## 19. `return_trip`

Read-only "can I make one more run?" decision tool ([src/return-trip.ts](../src/return-trip.ts)). Evaluates fuel runway vs `run_minutes` + return buffer (`fuel_reserve_minutes: 30`), cargo headroom vs `expected_cargo_m3`, post-run displacement shield fuel endurance vs `offline_hours`, heat state, hull integrity, and hostile target locks/attacks (`list_targets` counts only) into a clear verdict (`go` | `caution` | `return_now`), explicit numerical margins, assumptions labeled `estimate`, `missing_telemetry`, and an actionable checklist. Never invents missing telemetry—missing fuel or heat prevents a blind `go` verdict.

**Composes downstream (`observe`):** `get_vitals`, `list_modules`, `get_ship_stats`, `list_sections`, `get_temperature`, `list_targets`.

**Input Schema:**

```json
{
  "type": "object",
  "properties": {
    "run_minutes": {
      "type": "number",
      "exclusiveMinimum": 0,
      "default": 30
    },
    "expected_cargo_m3": {
      "type": "number",
      "minimum": 0,
      "default": 10
    },
    "offline_hours": {
      "type": "number",
      "exclusiveMinimum": 0,
      "default": 8
    }
  },
  "additionalProperties": false
}
```

**Output Shape:**

- `can_i_make_one_more_run`: `"go" | "caution" | "return_now"`
- `headline`: `string`
- `assumptions`: `{ run_minutes, expected_cargo_m3, fuel_reserve_minutes, offline_hours, source: "estimate", note }`
- `margins`: `{ fuel_minutes_left, fuel_margin_minutes, fuel_source ("estimate" | "unknown"), cargo_free_m3, cargo_margin_m3, cargo_fill_percent, shield_hours_estimate, shield_margin_hours, shield_fitted, shield_active, heat_margin_k, temperature_state, hull_percent, locked_by_count, attacking_count }`
- `blocking_factors`: `string[]`, `caution_factors`: `string[]`, `checklist`: `string[]`, `missing_telemetry`: `string[]`

**Example Call:**

```json
{
  "name": "return_trip",
  "arguments": {
    "run_minutes": 30,
    "expected_cargo_m3": 10,
    "offline_hours": 8
  }
}
```

**Example Response (`--mock`):**

```json
{
  "can_i_make_one_more_run": "caution",
  "headline": "CAUTION: One more ~30m run is possible with caveats — Temperature telemetry unavailable; verify HUD heat gauge manually.",
  "assumptions": {
    "run_minutes": 30,
    "expected_cargo_m3": 10,
    "fuel_reserve_minutes": 30,
    "offline_hours": 8,
    "source": "estimate",
    "note": "Fuel runway, round-trip buffer, and post-run shield endurance are estimates from current burn rate; warping, combat, or activating extra modules increases burn."
  },
  "margins": {
    "fuel_minutes_left": 200,
    "fuel_margin_minutes": 140,
    "fuel_source": "estimate",
    "cargo_free_m3": 41.6,
    "cargo_margin_m3": 31.6,
    "cargo_fill_percent": 30.7,
    "shield_hours_estimate": 2.8,
    "shield_margin_hours": -5.2,
    "shield_fitted": true,
    "shield_active": false,
    "heat_margin_k": null,
    "temperature_state": null,
    "hull_percent": 100,
    "locked_by_count": 0,
    "attacking_count": 0
  },
  "blocking_factors": [],
  "caution_factors": [
    "Temperature telemetry unavailable; verify HUD heat gauge manually.",
    "Post-run shield fuel endurance (~2.8 h [estimate]) would fall below 8 h offline target; refuel or dock afterward."
  ],
  "checklist": [
    "Refuel or dock after returning if logging off for 8 h."
  ],
  "missing_telemetry": [
    "temperature (internal_k / state)"
  ]
}
```

**Common Errors:** `no_ship`, `ship_not_loaded` (`capability_unavailable`), `not_connected`, `permission_denied`, `api_disabled`.

---

## MCP Prompts (v0.4)

Registered in [src/prompts.ts](../src/prompts.ts) via `server.registerPrompt(...)`. Each prompt returns a single templated `user` message telling the AI which Muad'Dib read-only tools to invoke and enforcing our response discipline: active alerts and blockers first, never invent yields or telemetry, fuel (`is_fuel: true`) is never an ingredient, and strictly read-only behavior.

| Prompt | Arguments | Tools Instructed | Purpose |
| --- | --- | --- | --- |
| `morning-briefing` | *(none)* | `advise`, `get_status`, optional `get_system_scan` | Daily ship, mission, and crafting summary with deterministic ranked next actions and critical alerts first. |
| `safe-to-log-off` | `offline_hours` (optional string) | `safe_to_log_off`, `get_status` | Pre-logoff safety checklist evaluating verdict (`safe` \| `risky` \| `unsafe`), displacement shield endurance estimate, heat risk, hull, cargo at risk, and checklist. |
| `crafting-plan` | `target` (required string), `quantity` (optional positive-integer string, default `"1"`) | `plan_craft`, `get_status` | Multi-step build plan, non-fuel raw shopping list, blockers, alternatives, and explicit `[preview]` / `[estimate]` yield labels. |
| `material-hunt` | `property` (optional string), `target` (optional string) | `get_status`, `get_inventory`, `analyze_material`, optional `get_system_scan` | Cargo filtering by Digital Chemistry property (e.g. `entanglement`) and hold-item / rock analysis without fabricated yields or readings. |

---

## MCP Resources (v0.4)

Registered in [src/resources.ts](../src/resources.ts) via `server.registerResource(...)`. All three resources are strictly read-only, return `application/json`, and pass through `stripForbiddenFields` just like tools.

| URI | Downstream Calls | Contents |
| --- | --- | --- |
| `muaddib://status` | Allowlisted `get_status` read tools | Live sanitized `get_status` JSON briefing (in-code alerts, ship summary, top objectives, near-miss schemas). On bridge failure, returns `{ "error": { "code", "message", "retryable": false } }`. |
| `muaddib://tools` | None (static metadata) | Full catalog of all 19 read-only tools, 4 prompts, 3 resources, and the 19-tool `DOWNSTREAM_ALLOWLIST`. |
| `muaddib://safety` | None (static metadata) | Summary of Muad'Dib's local-only, observe-only trust model, blocked command categories, sanitization rules, fuel/yield guarantees, and opt-in local journal policy (`MUADDIB_JOURNAL=1`, default off, `~/.muaddib/journal.jsonl`). |
