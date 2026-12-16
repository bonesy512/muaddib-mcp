# Security Policy

## Architecture & Threat Model

Muad'Dib (`muaddib-mcp`) runs strictly on the player's local machine over stdio and communicates only with the local EVE Frontier Ghost Protocol binary (`ghostprotocol.exe`). It opens no network sockets, sends no telemetry, uses no external gateway, requires no accounts, and handles no payment rails or wallet keys.

This wrapper is designed to mitigate five primary threats when connecting an AI agent to EVE Frontier:

1. **Over-privileged game access:** EVE Frontier's official Ghost Protocol MCP server exposes 301 tools across 13 scopes, including destructive ship/cargo/character actions, navigation, combat, and on-chain Sui wallet signing. Even the `observe` scope includes UI/tutorial-mutating commands. Muad'Dib (`muaddib-mcp`) exposes only thirteen read-only MCP tools (six v1 tools, `get_status`, `plan_craft`, `plan_session`, `safe_to_log_off`, `advise`, `compare_materials`, and `plan_route`), four MCP prompts, three read-only MCP resources, and four read-only/local CLI commands (`setup`, `doctor`, `watch`, and `journal`), reducing the reachable downstream surface to a strict 19-tool read-only allowlist.
2. **Prompt injection via player-authored strings:** Many official Ghost Protocol responses include player-written text marked as `untrusted` (ship names, landmark names, structure names, messages). Our wrapper strips `ship_name` and player/owner/pilot identifiers outright, never executes or interprets remaining untrusted strings as instructions, and passes landmark/site names strictly as plain JSON data.
3. **Location & player-data leakage:** Raw spatial coordinates (`position`, `x`, `y`, `z`, `tip_x`, `tip_y`, `velocity`, `bearing`, `azimuth`, `elevation`), HUD markers, player/character identifiers, and other-player entities (ships, contacts, tribe members, beacons, player structures) are excluded or recursively stripped before any response leaves this server.
4. **Runaway loops & permission nagging:** If the player denies or revokes pairing (`not_paired` / `permission_denied`), the client latches the refusal and stops asking for the rest of the session. If CCP/Fenris disables the API server-side (`api_disabled`), the client latches the kill-switch and stops immediately with no retry loops. Every error surfaces `retryable: false`.
5. **Accidental fuel depletion in crafting plans:** `get_schemas`, `analyze_material`, `plan_craft`, and `plan_session` exclude all cargo stacks marked `is_fuel: true` from ingredient availability, cargo subtraction, and `preview_recipe` inputs so fuel is never recommended for consumption.

## What the Allowlist Blocks

`src/downstream.ts` defines a constant `DOWNSTREAM_ALLOWLIST` (19 read-only `observe` tools) and enforces `assertAllowedDownstreamTool(name)` before any tool call can reach the MCP transport—verified by unit tests in `src/tools.test.ts`. Any downstream tool outside this list throws `BridgeError("permission_denied")` before touching `ghostprotocol.exe`.

Specifically, the allowlist blocks:

- **All mutating and destructive scopes:** `nav`, `ship`, `cargo`, `industry`, `character`, `build`, `combat`, `fleet`, `social`, `wallet`, `ui`, and `player` (e.g., `self_destruct`, `jettison`, `warp_to`, `start_mining`, `start_job`, `delete_crown`, `delete_memory`, `delete_raiment`, `sever_connection`, `sign_dapp_transaction`, `give_money`).
- **UI/tutorial-mutating commands inside `observe`:** `answer_prompt`, `dismiss_keeper_message`, `restart_tutorial`, `skip_objective`, and `skip_tutorial`.
- **Window-opening `observe` commands:** `get_trader` and `list_container`.
- **Wallet, chain, and identity tools inside `observe`:** `get_wallet`, `get_wallet_overview`, `list_wallet_transactions`, `get_chain_account`, `build_move_call`, `get_character_sheet`, and `list_characters`.
- **Other-player and spatial-surveillance tools inside `observe`:** `list_ships`, `list_nearby`, `list_overview`, `list_beacons`, `list_visible_structures`, `list_contacts`, `list_tribe_*`, `list_fleet_*`, `list_kill_reports`, `list_markers`, and official `get_ship_state`.
- **Built-in pilot automation:** `pilot_task`, `pilot_task_status`, and `pilot_task_stop`.

For defense in depth, always pair `muaddib` with `--scopes observe` only, so EVE Frontier itself enforces read-only permissions independently of this wrapper.

## V2 Opt-In Action Security (`MUADDIB_ACTIONS=1`, Default Off)

Design-gated v2 action tools (`craft`, `raise_shield`, and preview-only `mine`) are **disabled by default** and are not registered on the MCP server unless `MUADDIB_ACTIONS=1` is explicitly set (see [docs/V2-ACTIONS.md](./docs/V2-ACTIONS.md)):

- **Separate pairing (`muaddib-actions`):** Action execution uses an independent `ActionDownstreamClient` (`src/actions-downstream.ts`) paired separately under `muaddib-actions` (overridable via `MUADDIB_ACTION_PROGRAM`) with only per-feature `industry` (craft) and/or `ship` (shield) scopes plus `observe` for probes. Read-only `muaddib` (`--scopes observe`) is untouched. `wallet`, `combat`, `fleet`, `social`, and `build` scopes are never requested in v2.
- **Frozen `ACTION_ALLOWLIST` & permanent bans:** `src/actions-downstream.ts` rejects `PERMANENTLY_BANNED_TOOLS` (`self_destruct`, `jettison`, `delete_crown`, `sever_connection`) first, then enforces a frozen 5-tool `ACTION_ALLOWLIST` (`activate_module`, `collect_output`, `set_module_online`, `start_job`, `stop_job`) before any call reaches the transport. Mining execution tools (`start_mining`, `stop_mining`, `aim_mining`) are excluded and `mine` stays strictly preview-only. Both allowlists and bans are enforced by `src/conformance.test.ts`.
- **Mandatory confirmation gate:** Every action tool defaults to a dry-run preview (`what_would_happen`, `inputs_consumed`, `fuel_impact`, `safety_check`) when `confirm` is absent or `false`. No `confirm: true`, no execution, ever.
- **Code-enforced safety stops & fuel protection:** Every action checks overheat, hull `< 50%`, fuel below configurable reserve (`MUADDIB_FUEL_RESERVE_MIN`, default `30` min), and hostile lock/attack (`list_targets` counts only) before executing and on every job wait poll; any stop aborts with `retryable: false` and issues best-effort `stop_job` mid-craft. `craft` passes only explicit non-fuel (`is_fuel !== true`) `item_ids` to `start_job`.
- **Independent revocation:** Revoke `muaddib-actions` in EVE Frontier **Settings > GHOST PROTOCOL** (or remove `MUADDIB_ACTIONS=1`) at any time without affecting your read-only `muaddib` pairing.

## Plugin Security Boundaries (`MUADDIB_PLUGINS=1`)

Local plugins (`~/.muaddib/plugins/`, implemented in `src/plugin.ts`) are **disabled by default** and only load when `MUADDIB_PLUGINS=1` is set:

- **Immutable allowlist:** `DOWNSTREAM_ALLOWLIST` is frozen and checked against an internal immutable set in `src/downstream.ts`; plugins cannot add allowlist entries or call mutating, wallet, or other-player commands through `ctx.callDownstream`.
- **Minimal frozen context:** Plugin handlers receive a frozen `ctx` containing only `callDownstream` and `stripForbiddenFields`—never `DownstreamClient`, pairing keys, or transport handles.
- **Forced read-only annotations & sanitization:** Every plugin tool registers as `plugin_<name>_<tool>` with hardcoded `readOnlyHint: true`, `destructiveHint: false`, and all downstream and handler outputs pass through `stripForbiddenFields`.
- **Per-plugin error isolation:** Import errors, invalid exports, and runtime exceptions in one plugin are isolated so other plugins and all built-in tools keep working. Only install local plugins you wrote or audited yourself.

## Key & Credential Handling

- **Pairing credentials:** Ghost Protocol's pairing key is stored and managed locally by EVE Frontier / `ghostprotocol.exe`. It never leaves your machine and must **never** be committed to version control, pasted into issue reports, or shared in logs.
- **Wallet keys:** Muad'Dib (`muaddib-mcp`) never requests the `wallet` scope and never reads, stores, transmits, or signs with Sui/EVE private keys, seed phrases, or payment credentials.
- **Revocation:** You can revoke `muaddib`, the opt-in `muaddib-actions` pairing, and any legacy `ghost-protocol-mcp` pairing independently at any time in EVE Frontier's **Settings > GHOST PROTOCOL** window. Revocation takes effect immediately on the game side, and this server latches the refusal and stops asking for the remainder of the session.

## Reporting a Vulnerability

Please report security issues privately via **GitHub Security Advisories** on this repository rather than opening a public issue.

When reporting, include:

- The affected version (`package.json` version or commit hash).
- Steps to reproduce or a minimal failing test case.
- Whether the issue bypasses the downstream allowlist, leaks stripped fields (identity, position, or other-player data), or violates the no-retry/kill-switch contract.

Do **not** include your pairing key, character names, coordinates, or raw in-game logs containing other players in public reports.
