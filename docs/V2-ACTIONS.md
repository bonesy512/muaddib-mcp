# Muad'Dib V2 Action Tools (Opt-In, Confirmation-Gated)

> **Read-only remains the default.** Action tools are **off by default** and are not even registered on the MCP server unless you explicitly set `MUADDIB_ACTIONS=1`. Your read-only `muaddib` (`--scopes observe`) pairing is never modified.

Muad'Dib v2 introduces a narrow, design-gated action layer for crafting (`craft`), displacement shield activation (`raise_shield`), and honest mining readiness previews (`mine`), backed by a separate Ghost Protocol pairing (`muaddib-actions`), mandatory confirmation, deterministic code-enforced safety stops, a frozen 5-tool action allowlist, and permanent bans on destructive commands.

---

## Threat Model

Adding mutating capabilities to an AI assistant introduces risks that do not exist in read-only v1:

1. **Unintended mutations from conversational or prompt-injected tool calls:** An LLM could invoke an action tool prematurely or misinterpret a planning question as a command to act.
   - *Mitigation:* Action tools are completely unregistered unless `MUADDIB_ACTIONS=1`. When enabled, every action tool defaults to a **dry-run preview** unless `confirm: true` is explicitly supplied in the tool arguments.
2. **Scope creep into flight, combat, construction, or on-chain wallet signing:** Granting broad scopes to a single program puts ships and assets at risk if any prompt or client misbehaves.
   - *Mitigation:* V2 uses a **separate Ghost Protocol pairing** (`muaddib-actions`) limited strictly to per-feature `industry` (crafting) and/or `ship` (shield module activation), plus `observe` for status probes. `wallet`, `combat`, `fleet`, `social`, and `build` scopes are **never requested** in v2.
3. **Destructive commands inside `ship`, `cargo`, or `character` scopes:** Even `ship` contains `self_destruct`, and nearby scopes contain `jettison`, `delete_crown`, and `sever_connection`.
   - *Mitigation:* `src/actions-downstream.ts` enforces a frozen `PERMANENTLY_BANNED_TOOLS` list first, followed by a frozen 5-tool `ACTION_ALLOWLIST`, before any call touches the transport. Both are verified by automated conformance tests ([src/conformance.test.ts](../src/conformance.test.ts)).
4. **Mid-job ship hazards (overheat, hull damage, low fuel, incoming lock/attack):** Starting a multi-step craft job and leaving it unchecked while heat climbs or a hostile locks your ship risks losing the ship.
   - *Mitigation:* Deterministic **safety stops in code** run before every action, before every crafting step, and on every job poll loop. Any trigger aborts immediately with no retry (and issues a best-effort `stop_job` if a craft job is running).
5. **Accidental fuel consumption:** Passing arbitrary cargo stacks to `start_job` could consume fuel needed to survive or power the displacement shield.
   - *Mitigation:* `craft` re-reads `list_cargo` before every step and explicitly selects only non-fuel (`is_fuel !== true`) `item_ids` to pass to `start_job`. If only fuel stacks match an ingredient, `craft` aborts cleanly.
6. **Unsafe automation when stop telemetry cannot be observed:** Automating mining without beam collision and turret-heat telemetry risks overheating turrets, hitting obstacles, or mining blindly.
   - *Mitigation:* `mine` is intentionally **preview-only** in v2 and never calls `start_mining`, `stop_mining`, or `aim_mining`, even when `confirm: true`.

---

## Pairing Separation (`muaddib` vs `muaddib-actions`)

Muad'Dib keeps read-only telemetry and mutating actions strictly isolated across two independent Ghost Protocol pairings and two independent child processes:

| Property | Read-Only Pairing (Default) | V2 Action Pairing (Opt-In) |
| --- | --- | --- |
| Program name | `muaddib` (override: `MUADDIB_PROGRAM`) | `muaddib-actions` (override: `MUADDIB_ACTION_PROGRAM`) |
| Enabled when | Always | Only when `MUADDIB_ACTIONS=1` |
| Scopes requested | `--scopes observe` | `--scopes observe,industry,ship` (or `observe,industry` / `observe,ship` per feature) |
| Forbidden scopes | All other 12 scopes | `wallet`, `combat`, `fleet`, `social`, `build` (never requested in v2) |
| Client class | `DownstreamClient` ([src/downstream.ts](../src/downstream.ts)) | `ActionDownstreamClient` ([src/actions-downstream.ts](../src/actions-downstream.ts)) |
| Allowlist | Frozen 19-tool `DOWNSTREAM_ALLOWLIST` | Frozen 5-tool `ACTION_ALLOWLIST` |
| Revocation | Revoke `muaddib` in Settings > GHOST PROTOCOL | Revoke `muaddib-actions` independently without breaking read-only tools |

Generate copy-paste PowerShell pair commands and client config JSON without pairing or writing files:

```bash
node dist/index.js setup --actions
```

Verify both read-only checks and the separate `muaddib-actions` pairing (read-only probe only, zero mutations):

```powershell
$env:MUADDIB_ACTIONS="1"
node dist/index.js doctor
```

When `MUADDIB_ACTIONS` is not `1`, `doctor` prints `[INFO] Action pairing (v2, program "muaddib-actions"): Disabled (default; set MUADDIB_ACTIONS=1 to opt in).` and does not spawn an action client.

---

## Confirmation Flow (Dry-Run Default)

Every v2 action tool enforces a strict two-step confirmation contract:

1. **Default / dry-run (`confirm` omitted or `false`):**
   - Never connects to or calls `ActionDownstreamClient`.
   - Reads current ship state, cargo, facilities/modules, and safety stops over the read-only `muaddib` bridge.
   - Returns `{ mode: "dry_run", executed: false, confirm_required: true, what_would_happen, inputs_consumed, fuel_impact, safety_check, ... }` (or `mode: "preview_only"` for `mine`).
2. **Confirmed execution (`confirm: true`):**
   - Re-checks every safety stop in code first. If any stop triggers, aborts immediately (`mode: "aborted"`, `executed: false`, `retryable: false`).
   - Executes only through `ACTION_ALLOWLIST` on `ActionDownstreamClient` (`muaddib-actions`).
   - Never retries after a safety stop, job failure, pairing denial, or `api_disabled` kill-switch.

---

## Code-Enforced Safety Stops

Before every action, before every `craft` step, and on every poll cycle while waiting for an industry job to complete, `checkSafetyStops` ([src/actions.ts](../src/actions.ts)) evaluates four deterministic checks using only allowlisted read-only tools (`get_vitals`, `get_temperature`, `list_targets`):

| Stop Code | Trigger Condition | Configuration |
| --- | --- | --- |
| `overheat` | `get_temperature.internal > overheat_at_k` (fallback `500 K`) or thermal `state` is `overheated` / `critical` | Game-reported `overheat_at` (fallback `500 K`) |
| `low_hull` | Computed `hull_percent < 50%` from `get_vitals` (`hull_hp`, `hull_damage`) | Fixed `50%` |
| `fuel_below_reserve` | `fuel_minutes_left < reserve` or fuel tank depleted (`0`) | `MUADDIB_FUEL_RESERVE_MIN` (default `30` minutes) |
| `hostile_lock` / `under_attack` | `list_targets` reports `targeted_by.length > 0` (`hostile_lock`) or `attacking.length > 0` (`under_attack`) | Counts only; ship/player IDs never surfaced |

Any triggered stop aborts immediately with `aborted: true`, `abort_reason`, `safety_stops[]`, and `retryable: false`. If a stop fires mid-craft during a running job, Muad'Dib issues a best-effort `stop_job({ module_id, now: false })` before returning the abort report.

---

## Frozen Action Allowlist & Permanently Banned List

### `ACTION_ALLOWLIST` (5 tools, frozen in [src/actions-downstream.ts](../src/actions-downstream.ts))

| Downstream Tool | Official Scope | Used By | Purpose |
| --- | --- | --- | --- |
| `start_job` | `industry` | `craft` | Starts one crafting/refining job using explicit non-fuel `item_ids` |
| `collect_output` | `industry` | `craft` | Collects finished output into ship cargo (`destination_id: 0`) |
| `stop_job` | `industry` | `craft` | Best-effort safe stop when a safety stop triggers mid-job |
| `set_module_online` | `ship` | `raise_shield` | Brings a fitted offline Displacement Shield online (`online: true`) |
| `activate_module` | `ship` | `raise_shield` | Activates a fitted Displacement Shield when `can_activate: true` |

Any mutating tool outside this 5-tool set—including `start_mining`, `stop_mining`, `aim_mining`, and every `wallet`, `combat`, `fleet`, `social`, `build`, `nav`, `cargo`, `character`, `ui`, and `player` command—is rejected in code with `permission_denied` (`retryable: false`) before touching the transport.

### `PERMANENTLY_BANNED_TOOLS` (Frozen, Never Allowed)

These four destructive commands are explicitly checked and rejected **first** in `assertAllowedActionTool` and verified absent from both `DOWNSTREAM_ALLOWLIST` and `ACTION_ALLOWLIST` by [src/conformance.test.ts](../src/conformance.test.ts):

- `self_destruct`
- `jettison`
- `delete_crown`
- `sever_connection`

---

## V2 Tools: Implemented vs Preview-Only

When `MUADDIB_ACTIONS=1`, three additional MCP tools are registered in [src/tools.ts](../src/tools.ts):

### 1. `craft` — **Implemented (Dry-Run + Confirmed Execution)**

- **Input:** `{ target: string, quantity?: number (default 1, integer >= 1), confirm?: boolean (default false) }`
- **Scope required on `muaddib-actions`:** `industry` (plus `observe` for probes)
- **Dry-run (`confirm` absent/`false`):** Runs `plan_craft(target, quantity)` and `checkSafetyStops`, returning `what_would_happen`, `inputs_consumed` (all tagged `is_fuel: false`), `fuel_impact` (`fuel_stacks_consumed: 0`, estimated fuel remaining), `safety_check`, `blocking_reasons`, and the full `plan`.
- **Confirmed (`confirm: true`):** Refuses immediately if any safety stop or plan blocker (missing raw materials, offline facility, unknown input shape) is present. Otherwise iterates steps **one job at a time**:
  1. Re-checks safety stops.
  2. Verifies the facility in `list_industry` is online and idle (refuses to overwrite an existing active job).
  3. Re-reads `list_cargo` and selects explicit non-fuel `item_ids` (`is_fuel !== true`). Refuses cleanly if only fuel stacks match an input.
  4. Calls `start_job({ module_id, recipe_id, runs, item_ids })`.
  5. Polls `checkSafetyStops` and `list_industry` until finished, aborting with best-effort `stop_job` on any safety stop or immediately on job failure/timeout (no retries).
  6. Calls `collect_output({ module_id, destination_id: 0 })` before advancing to the next dependent step.

### 2. `raise_shield` — **Implemented (With Honest `capability_unavailable` Fallback)**

- **Input:** `{ confirm?: boolean (default false) }`
- **Scope required on `muaddib-actions`:** `ship` (plus `observe` for probes)
- **Official surface check ([official-tools.md](./official-tools.md)):** EVE Frontier's official Ghost Protocol MCP server exposes no dedicated `raise_displacement_shield` command. Fitted modules are exposed via `list_modules` with `module_id`, `online`, `active`, `power_switch`, and `can_activate`, controllable via `set_module_online` and `activate_module` (`ship` scope).
- **Dry-run (`confirm` absent/`false`):** Returns current Displacement Shield status, `fuel_impact` (`estimated_hours_remaining` and `estimated_minutes_remaining` from `get_vitals.fuel_minutes_left`, explicitly labeled `source: "estimate"`), `safety_check`, `official_activation_supported`, and the exact `ship`-scope calls that would run.
- **Confirmed (`confirm: true`):** Checks safety stops first, returns cleanly if already online/active, or calls `set_module_online` / `activate_module` as supported. If no Displacement Shield module is fitted or the module reports `power_switch: false` and `can_activate: false`, returns a structured `capability_unavailable` error with an explanation—Muad'Dib never hacks around UI clicks or keybinds.

### 3. `mine` — **Preview-Only (Execution Intentionally Not Implemented)**

- **Input:** `{ confirm?: boolean (default false) }`
- **Behavior (both `confirm: false` and `confirm: true`):** Always returns `mode: "preview_only"`, `executed: false`, `execution_supported: false`, mining module and cargo hold readiness, estimated fuel endurance, `safety_check`, and a `manual_checklist`.
- **Why preview-only:** Verified against [official-tools.md](./official-tools.md), safe EF Helper-style automated mining requires observing beam hit/collision state (`get_beam_state`, `get_beam_end`), turret heat (separate from ship internal heat), collision shapes (`list_collision_objects`, `get_collision_shapes`), and mineable nearby object IDs (`list_nearby`). None of those commands are in Muad'Dib's frozen 19-tool read-only allowlist—and `list_nearby` exposes other-player ships and coordinates, which violates Muad'Dib's privacy boundary. Rather than weakening the read-only allowlist or running mining without full beam-collision stops, `start_mining`, `stop_mining`, and `aim_mining` are excluded from `ACTION_ALLOWLIST` and `mine` stays strictly preview-only in v2.

---

## Live Dry-Run Validation (2026-12-16, Read-Only Pairing Only)

Live read-only validation was run with `MUADDIB_ACTIONS` unset and zero mutating calls against the connected `eve-frontier` Ghost Protocol server:

- **Confirmed live `list_targets` payload:** `{"active":null,"attacking_me":[],"health":[],"locked":[],"locking":[],"targeted_by":[]}`. This caught a real schema mismatch in our initial draft: EVE Frontier names the aggression array **`attacking_me`** rather than `attacking`. [src/actions.ts](../src/actions.ts) was tightened to read `targets.attacking_me` directly and all mock/test fixtures were updated to match the exact 6-key live shape.
- **Confirmed `list_modules` & `list_industry` schema tightening:** Cross-checking our previously captured boarded-ship `list_modules` shape (`active`, `can_activate`, `carried_by`, `category_name`, `charge`, `group_name`, `module_id`, `offline_reason`, `online`, `placement`, `power_draw`, `power_switch`, `ready`, `reserve_fuel`, `slot_online`, `type_id`, `type_name`) and official `list_industry` job schema (`job.state` values `running` | `ready` | `discontinuing` | `completing` | `paused`) caught two additional refinements now tightened in [src/actions.ts](../src/actions.ts): `raise_shield` previews now expose `ready`, `slot_online`, and `offline_reason` (and flag HUD slot lag when `online: true` with `slot_online: false`), and `craft` job polling checks official `job.state` first (treating `ready` as collectible, `paused` as an immediate abort, and keeping `completing`/`discontinuing` waiting rather than falsely declaring completion).
- **Live ship state during validation (`no_ship`):** During the 2026-12-16 live probe, `available_commands(only_available: true)` reported `situation: { dock_hold: false, hardpoints: false, in_fleet: false, in_space: false, keeper_message: false, ship: false, system_loaded: false }`, and `get_vitals`, `get_temperature`, `list_modules`, `list_industry`, and `list_cargo` all returned `game_error` / `detail.reason: "no_ship"` (`"You have no ship: it was destroyed or never boarded"`). Because no ship was boarded during this probe:
  - Live `craft`, `raise_shield`, and `mine` preview runs cleanly surfaced `{ code: "capability_unavailable", retryable: false }` with zero retries and zero calls to `ActionDownstreamClient`.
  - Boarded-ship live preview verification of fitted Displacement Shield `can_activate`/`power_switch` flags, online facility `start_job`/`preview_recipe` responses, and fitted mining modules remains **pending a boarded-ship session with online facilities**; offline `--mock` preview runs against the tightened live-confirmed shapes (`Displacement Shield` dry-run craft plan, `Displacement Shield` module preview with `ready`/`slot_online`/`offline_reason`, and `Cutting Laser` preview-only `mine` readiness) all succeeded with zero action calls.

---

## Offline Testing (`--mock`)

To test v2 action previews and mocked execution without EVE Frontier running:

```powershell
$env:MUADDIB_ACTIONS="1"
node dist/index.js --mock
```

In `--mock` mode, Muad'Dib uses `MockActionCaller` (which still enforces `assertAllowedActionTool` and never spawns `ghostprotocol.exe`).

---

## How to Revoke

You can disable or revoke v2 actions at any time in two independent ways:

1. **In-game (immediate, server-enforced):** Open EVE Frontier **Settings > GHOST PROTOCOL** and revoke the **`muaddib-actions`** program pairing. Your read-only **`muaddib`** pairing continues working untouched.
2. **In your MCP client config:** Remove `"MUADDIB_ACTIONS": "1"` from your client's `env` block (or unset `MUADDIB_ACTIONS`) and restart the client. Action tools will no longer be registered on the MCP server at all.
