# Roadmap — Muad'Dib (`muaddib-mcp`)

> **It sees. It warns. It never flies your ship.**

## Strategic Wedge

**Muad'Dib (`muaddib-mcp`) is the only observe-only, local, free Ghost Protocol MCP server for EVE Frontier.**

Most tools in the ecosystem either ask for flight/action scopes, sit behind a paid hosted gateway, or dump hundreds of raw commands directly onto an LLM. Muad'Dib takes a deliberate, narrower wedge: it runs entirely on your PC, pairs strictly with `--scopes observe`, enforces a 19-tool read-only allowlist in code, strips sensitive identity and spatial data, and focuses on **watching, warning, and planning**.

### Honest Competitive Positioning

| Option | Model | Scopes & Surface | Focus |
| --- | --- | --- | --- |
| **EF Helper** | Automation / helper | Acts on your ship using five scopes | Piloting and action execution |
| **Diogenes** | Paid hosted gateway | Hosted service / remote infrastructure | Managed cloud relay with fees/deposits |
| **Raw Official `eve-frontier` MCP** | Local `ghostprotocol.exe` | Exposes all **301 tools** across 13 scopes directly to the LLM (including destructive actions, UI mutators inside `observe`, raw coordinates, other players, and wallet signing) | Low-level unfiltered protocol bridge |
| **Muad'Dib (`muaddib-mcp`)** | **Local, open-source (MIT), free** | **`--scopes observe` only** + 19-tool code-enforced allowlist + 19 sanitized read-only tools | **Watches, warns, and plans—never flies your ship** |

*(Ghost Protocol pairs under program name `muaddib` by default, overridable via `MUADDIB_PROGRAM`; older `ghost-protocol-mcp` pairings can be revoked in Settings > GHOST PROTOCOL.)*

---

## Milestones

### v0.1 — Read-First Core (Done)

- Six read-only v1 MCP tools (`get_ship_state`, `get_system_scan`, `get_inventory`, `get_schemas`, `get_objectives`, `analyze_material`) with strict `readOnly` annotations and Zod input schemas.
- Local stdio MCP client (`src/downstream.ts`) over `ghostprotocol.exe` (`--program ghost-protocol-mcp mcp`), configurable via `GHOSTPROTOCOL_PATH`.
- Code-enforced `observe`-only `DOWNSTREAM_ALLOWLIST` and recursive sanitization (`ship_name`, player/owner/pilot IDs, coordinates, HUD markers, player structures/ships/beacons).
- Non-retryable error contract (`capability_unavailable`, `api_disabled`, `not_connected`, `permission_denied`, `retryable: false`) with session latching on Deny and kill-switch (`api_disabled`).
- Fuel exclusion (`is_fuel: true` never planned as an ingredient), 100-stack inventory fan-out cap (`truncated`), 1-level producible near-miss chains, rock uncertainty bands without fabrication, `--mock` mode, 301-tool official inventory (`docs/official-tools.md`), and `node:test` suite.

### v0.2 — Diagnostics, Briefing, Setup & Watch (Done)

- `node dist/index.js doctor` — ordered read-only preflight checks (binary, running client & character, `observe` pairing, boarded ship) with plain-English fixes and strict exit codes.
- `get_status` — combined briefing composing ship state, top objectives, and near-miss schemas (`max_missing: 2`) with deterministic in-code alerts (`overheat`, `low_fuel`, `low_hull`, `cargo_nearly_full`).
- `node dist/index.js setup` — pure-print setup helper outputting the PowerShell `--scopes observe` pair command and copy-paste configs for Antigravity, Claude Desktop, and Cursor.
- `node dist/index.js watch [--interval 15] [--mock]` — local background watcher polling `get_vitals` + `get_temperature` via the allowlist, printing edge-triggered timestamped alerts (heat over threshold, fuel under 2h then under 30m, hull drops, cargo over 90%), stopping cleanly on Ctrl+C or terminal refusal (`api_disabled`, `not_paired`) with zero retries, plus a `--mock` heat ramp.
- Copilot recipes (`examples/`), GitHub Actions Node 20/22 CI matrix, full reference docs (`docs/TOOLS.md`, `docs/ARCHITECTURE.md`, `docs/FAQ.md`), and Muad'Dib (`muaddib-mcp`) branding.

### v0.3 — Planner Intelligence (Done)

- **`plan_craft`:** Cycle-safe multi-step crafting planner (up to depth 4) turning a target item and quantity into dependency-ordered facility steps, a raw `shopping_list` subtracting non-fuel cargo (`is_fuel: true` excluded), `total_time_seconds`, alternative recipes, explicit blockers (`offline_facility`, unknown input shapes, cycles, depth cap), and preview-or-estimate yield tagging.
- **`plan_session`:** Read-only free-text goal planner matching active objectives and known schemas, composing `get_status`, `plan_craft`, and `get_objectives` into `current_alerts`, `goal_state` (`have` / `missing` / `producible`), `ordered_next_steps`, and ship `safety_notes` (returning `closest_matches` instead of a fabricated plan when unmatched).

### v0.4 — MCP Prompts, Resources & Local Journal (Done)

- **First-class MCP prompts (`src/prompts.ts`):** `morning-briefing`, `safe-to-log-off`, `crafting-plan`, and `material-hunt` registered via the official SDK, guiding AI assistants to put alerts first, never invent yields, and never plan fuel as an ingredient.
- **Read-only MCP resources (`src/resources.ts`):** `muaddib://status` (live sanitized `get_status` JSON), `muaddib://tools` (read-only tool/prompt/resource/allowlist catalog), and `muaddib://safety` (trust boundary and opt-in journal policy summary).
- **Opt-in local journal (`src/journal.ts`):** Disabled by default; opted in via `MUADDIB_JOURNAL=1`, appending sanitized JSONL entries (watch alert snapshots, `plan_craft` targets, `plan_session` goals) strictly to `~/.muaddib/journal.jsonl`—never coordinates, character/ship names, or other-player data—with CLI `journal [--tail 20]`, `journal --off`, and `doctor` status reporting.

### v0.5 — Advisor, Pre-Logoff Safety & Watch Notifications (In Progress)

- **Pairing rename to `muaddib`:** Renamed default Ghost Protocol pairing program from `ghost-protocol-mcp` to `muaddib` with `MUADDIB_PROGRAM` override and legacy revocation guidance in `doctor`.
- **`safe_to_log_off`:** Pre-logoff safety evaluator checking displacement shield fuel endurance (`fuel_minutes_left`, labeled `estimate`), heat trend risk, hull integrity, and non-fuel cargo at risk into `safe` | `risky` | `unsafe` verdicts and actionable checklists.
- **`advise`:** Deterministic ranked next-action advisor composing `get_status`, `safe_to_log_off`, `get_objectives`, optional `plan_session(goal)`, and opt-in local journal recurring risk patterns.
- **Opt-in `watch --notify`:** Critical alert desktop notifications via PowerShell `BurntToast` (Windows) with silent console beep + terminal title flash fallback.
- **`compare_materials` & `plan_route`:** Digital Chemistry property ranking across cargo stacks and analyzed rock SNR bands (verified values ahead of uncertain bands), plus coordinate-free local system route advice with Torch/Cast readiness, fuel estimates, and hazards.
- **Opt-in local Plugin API (`MUADDIB_PLUGINS=1`) & `setup --client` presets:** Local `~/.muaddib/plugins/` modules constrained to the immutable 19-tool allowlist with forced `readOnly` annotations and per-plugin error isolation, plus client presets for Antigravity, Claude Desktop, Claude Code, Cursor, VS Code, and Ollama.
- **`get_briefing`, CLI `validate`, & i18n-ready CLI strings:** One-call 30-second daily briefing tool composing `advise`, objectives, near-miss schemas, and journal patterns; `node dist/index.js validate [--mock] [--json]` boarded-ship read-only validation and `docs/official-tools.md` shape-drift harness; and structured English defaults in `src/strings.ts` for `doctor`, `setup`, and `watch`.
- **Intelligence & Ecosystem Stride:** Opt-in `session_start`/`session_end` journal history with 7-day trends and objective completion signals (`estimate`); `track_goals(goal?)` read-only goal tracker (`not_recorded` when journal is off, zero fabricated progress); deterministic anomaly detection in `advise` and `get_briefing` (quiet under 3 sessions); three conformance-safe example plugins (`examples/plugins/`); standalone Discord webhook bridge (`examples/discord-bridge/`); and single-file offline inline-SVG dashboard (`examples/dashboard/index.html`).
- **Navigator Intelligence Stride:** Four new strictly read-only decision tools over the unchanged 19-tool allowlist—`risk_forecast` (0–100 deterministic risk score, `what_kills_you_first`, missing telemetry confidence, wired into `advise` and `get_briefing`), `loot_triage` (suggestion-only `executed: false` cargo value-density triage with fuel protection), `recipe_roi` (value vs scarcity crafting ROI ranker), and `return_trip` (`can_i_make_one_more_run` verdict with margins and `[estimate]` assumptions).

### v1.0 — Public Release & MCP Registry (Planned)

- Live-validate the two remaining unconfirmed downstream sub-shapes (`preview_recipe` success payload on an online facility and `get_rock_analysis` `materials[].variant` band key on a scanned rock).
- Publish `muaddib-mcp` to npm with provenance attestation.
- Submit to the official MCP Registry and publish tagged, signed GitHub releases with SemVer schema stability guarantees.

### v2 — Design-Gated Action Tools (Opt-In, Implemented Behind `MUADDIB_ACTIONS=1`)

Read-only remains the default experience—action tools are **not even registered** unless you explicitly opt in via `MUADDIB_ACTIONS=1` (full threat model and usage in [V2-ACTIONS.md](./V2-ACTIONS.md)):

- **Separate action pairing (`muaddib-actions`):** Isolated `ActionDownstreamClient` (`src/actions-downstream.ts`) paired per feature (`industry` for `craft`, `ship` for `raise_shield`) via `node dist/index.js setup --actions` and verified read-only by `doctor`. Read-only `muaddib` (`--scopes observe`) stays untouched. `wallet`, `combat`, `fleet`, `social`, and `build` are **never** requested.
- **Confirmation gate & dry-run default:** Every action tool requires `confirm: true` and returns a full dry-run preview (`what_would_happen`, `inputs_consumed`, `fuel_impact`, `safety_check`) whenever `confirm` is omitted or `false`.
- **Code-enforced safety stops & permanent bans:** Checks overheat, hull `< 50%`, configurable fuel reserve (`MUADDIB_FUEL_RESERVE_MIN`, default `30` min), and hostile lock/attack (`list_targets` counts) before every action and throughout job loops; frozen 5-tool `ACTION_ALLOWLIST` (`start_job`, `collect_output`, `stop_job`, `set_module_online`, `activate_module`); `self_destruct`, `jettison`, `delete_crown`, and `sever_connection` permanently banned in code and conformance-tested.
- **Implemented vs preview-only:** `craft` executes `plan_craft` steps one job at a time (never consuming fuel stacks); `raise_shield` activates a fitted Displacement Shield via `ship` scope or returns `capability_unavailable` honestly without UI hacks; `mine` ships strictly **preview-only** because beam-collision and turret-heat stops cannot be observed inside the frozen 19-tool read-only allowlist.
