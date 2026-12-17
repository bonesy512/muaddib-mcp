# Architecture

Muad'Dib (`muaddib-mcp`) is a thin, local-only TypeScript MCP server that sits between your AI assistant and EVE Frontier's official Ghost Protocol client executable (`ghostprotocol.exe`).

## Data Flow Diagram

```text
+--------------------------------------------------+
|  AI Client (Antigravity / Claude Desktop / Cursor)
+------------------------+-------------------------+
                         |  MCP over stdio (local)
                         v
+--------------------------------------------------+
|  Muad'Dib / muaddib-mcp (src/index.ts)           |
|                                                  |
|  CLI subcommands (never start MCP stdio server): |
|    • setup    -> src/setup.ts    (pure stdout print)
|    • doctor   -> src/doctor.ts   (4 read-only checks)
|    • watch    -> src/watch.ts    (edge alert poller)
|    • journal  -> src/journal.ts  (local JSONL tail/--off)
|    • validate -> src/validate.ts (boarded-ship checklist)
|                                                  |
|  MCP surface (tools + prompts + resources)       |
|    19 read-only tools, 4 prompts, 3 resources,   |
|    opt-in plugins (MUADDIB_PLUGINS=1, default off)|
|    opt-in v2 actions (MUADDIB_ACTIONS=1, off)    |
|    Zod validation, retryable: false errors       |
|                         |                        |
|          +--------------+--------------+         |
|          | --mock                      | live    |
|          v                             v         |
|   MockBridge              GhostProtocolBridge    |
|   (fixtures only;         (src/bridge.ts)        |
|    no child process)      composes & sanitizes   |
|                           via stripForbiddenFields
|                                        |         |
|                                        v         |
|                     +----------------------------+
|                     |  TRUST BOUNDARY GATE       |
|                     |  19-tool DOWNSTREAM_       |
|                     |  ALLOWLIST (src/downstream)|
|                     |  + session deny/kill latch |
|                     +-------------+--------------+
+-----------------------------------+--------------+
                                    |  MCP over stdio (local child process)
                                    v
+--------------------------------------------------+
|  ghostprotocol.exe                               |
|    args: ["--program", "muaddib", "mcp"]         |
|          (override via MUADDIB_PROGRAM)          |
|    paired with: --scopes observe ONLY            |
+------------------------+-------------------------+
                         |  Local named pipe / IPC
                         v
+--------------------------------------------------+
|  EVE Frontier Client (running on same PC)        |
|    In-game Allow / Deny popup & revocation UI    |
+--------------------------------------------------+
```

## Two-Layer Trust Boundary

EVE Frontier's official Ghost Protocol MCP server exposes **301 tools across 13 scopes** (catalogued in [official-tools.md](./official-tools.md)), including destructive actions (`self_destruct`, `jettison`, `delete_crown`, `sever_connection`), flight and combat commands, on-chain `wallet` signing, and even five UI/tutorial-mutating commands inside the `observe` scope.

Muad'Dib (`muaddib-mcp`) enforces least privilege through two independent layers:

1. **In-game scope boundary (`--scopes observe`):** The pairing instructions (`node dist/index.js setup`) only ever request `--scopes observe`. EVE Frontier itself refuses every non-`observe` scope (`nav`, `ship`, `cargo`, `industry`, `character`, `build`, `combat`, `fleet`, `social`, `wallet`, `ui`, `player`) with `scope_denied`.
2. **Code-enforced allowlist (`DOWNSTREAM_ALLOWLIST`):** Even within `observe`, `src/downstream.ts` permits only **19 strictly read-only tools** and runs `assertAllowedDownstreamTool(name)` inside both `GhostProtocolBridge.callDownstream` and `DownstreamClient.callTool` before any request can touch the stdio transport:
   - `available_commands`, `get_guidance`, `get_map_info`, `get_rock_analysis`, `get_ship_stats`, `get_system_map`, `get_temperature`, `get_vitals`, `list_cargo`, `list_industry`, `list_landmarks`, `list_modules`, `list_objectives`, `list_recipes`, `list_sections`, `list_sites`, `list_targets`, `preview_recipe`, `show_info`.
   - Explicitly excluded even inside `observe`: UI/tutorial mutators (`answer_prompt`, `dismiss_keeper_message`, `restart_tutorial`, `skip_objective`, `skip_tutorial`), window openers (`get_trader`, `list_container`), wallet/identity tools (`get_wallet`, `get_chain_account`, `get_character_sheet`, `list_characters`), and other-player/spatial surveillance tools (`list_ships`, `list_nearby`, `list_overview`, `list_beacons`, `list_visible_structures`, `list_markers`, official `get_ship_state`).

## Error Contract

Every tool error is normalized by `mapDownstreamError` in [src/downstream.ts](../src/downstream.ts) into a `BridgeError` and serialized by [src/tools.ts](../src/tools.ts) as:

```json
{
  "error": {
    "code": "capability_unavailable | api_disabled | not_connected | permission_denied",
    "message": "...",
    "retryable": false
  }
}
```

`extractErrorDetails` parses plain text, JSON error envelopes, and live MCP JSON-RPC `data.detail.reason` payloads (such as `game_error` / `detail.reason: "no_ship"`, `"not_a_rock"`, or `"ship_powered_off"`). `retryable` is always `false` so agents do not spin in blind retry loops.

## Session Latching (No Retry Loops)

Two refusal classes are terminal for the lifetime of the server process:

- **Player denial / revocation (`not_paired`, `permission_denied`, `revoked`):** Latched in `DownstreamClient` (and `GhostProtocolBridge.terminalError` during `connect()`). Subsequent calls immediately return `permission_denied` without spawning `ghostprotocol.exe` or re-triggering the in-game Allow popup.
- **Server-side kill-switch (`api_disabled` / `kill_switch`):** Latched immediately. Subsequent calls return `api_disabled` with zero downstream retries.

Transient state errors like `no_ship` or `ship_powered_off` map to `capability_unavailable` and are **not** latched, so once the player boards a ship or powers on a facility, the next user-initiated read works cleanly.

## Sanitization Rules

Every composed payload passes through defense-in-depth sanitization before leaving the server:

1. **Recursive forbidden-key stripping (`stripForbiddenFields` in [src/bridge.ts](../src/bridge.ts)):** Recursively removes identity fields (`ship_name`, `player_name`, `character_name`, `character_id`, `pilot_name`, `pilot_id`, `owner`, `owner_name`, `owner_id`), spatial vectors and coordinates (`position`, `positions`, `pos`, `coords`, `coordinates`, `coordinate`, `location`, `velocity`, `x`, `y`, `z`, `tip_x`, `tip_y`, `world_direction`, `bearing`, `azimuth`, `elevation`), and HUD markers (`marker`, `markers`) at every nesting depth.
2. **Celestial-only scan filtering (`get_system_scan`):** Filters `list_landmarks`, `get_map_info`, and `list_sites` through a strict natural-celestial allowlist plus an exclusion pattern covering player structures, stations, docking ports, smart gates, refuges, cairns, ships, and beacons. Untrusted name strings pass through strictly as plain JSON data.
3. **Fuel exclusion (`get_schemas`, `analyze_material`, `plan_craft`, `plan_session`, `loot_triage`, & `recipe_roi`):** Every cargo stack with `is_fuel: true` is excluded from available crafting inputs, shopping-list subtraction, ROI evaluation, `item_ids` sent to `preview_recipe`, and `loot_triage` jettison suggestions.
4. **Bounded fan-out & uncertainty preservation:** `get_inventory` caps `show_info` calls at 100 stacks (`truncated: true` above 100), and `analyze_material` returns raw `low`/`high` SNR bands on scanned rocks and reports `analyzed: 0` as unscanned without fabricating values or yields.
5. **Opt-in local journal sanitization (`src/journal.ts`):** Disabled by default (`MUADDIB_JOURNAL=1` to opt in); writes strictly to local `~/.muaddib/journal.jsonl` after stripping forbidden identity, coordinate, marker, and other-player keys.
6. **Opt-in local plugin boundary (`src/plugin.ts`):** Disabled by default (`MUADDIB_PLUGINS=1` to opt in); loads `~/.muaddib/plugins/` with a frozen `ctx` (`callDownstream` + `stripForbiddenFields` only), forced `readOnly` annotations, automatic output sanitization, and per-plugin error isolation.

## Why `observe`-Only Pairing

Our live audit of `available_commands(only_available: false)` (documented in [official-tools.md](./official-tools.md)) showed that scopes with harmless-sounding names like `ship`, `cargo`, `industry`, `nav`, and `character` all expose mutating or destructive commands (`self_destruct`, `jettison`, `start_job`, `warp_to`, `delete_crown`, `sever_connection`), and `nav`/`cargo` also contain conditional on-chain signing commands (`wallet_when`). Pairing strictly with `--scopes observe` ensures that even if a bug or misconfiguration existed in any client, EVE Frontier itself enforces read-only boundaries.

When a user explicitly opts into v2 actions (`MUADDIB_ACTIONS=1`, off by default), Muad'Dib keeps the read-only `muaddib` process completely unchanged and spawns a separate `ActionDownstreamClient` (`src/actions-downstream.ts`) under `--program muaddib-actions mcp`, gated by `PERMANENTLY_BANNED_TOOLS`, a frozen 5-tool `ACTION_ALLOWLIST`, mandatory `confirm: true`, and code-enforced safety stops. See [V2-ACTIONS.md](./V2-ACTIONS.md) for details.
