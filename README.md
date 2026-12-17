# Muad'Dib (`muaddib-mcp`)

[![CI](https://github.com/bonesy512/muaddib-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/bonesy512/muaddib-mcp/actions/workflows/ci.yml)
[![Conformance](https://github.com/bonesy512/muaddib-mcp/actions/workflows/conformance.yml/badge.svg)](https://github.com/bonesy512/muaddib-mcp/actions/workflows/conformance.yml)
[![Release Candidate](https://img.shields.io/badge/release-1.0.0--rc.3-blue.svg)](./CHANGELOG.md)
[![npm version](https://img.shields.io/npm/v/muaddib-mcp.svg)](https://www.npmjs.com/package/muaddib-mcp)
<!-- Release candidate 1.0.0-rc.3 (not yet published to npm; the npm badge activates upon first npm publish). -->

> **It sees. It warns. It never flies your ship.**

A trustworthy, local-only, observe-only [Model Context Protocol (MCP)](https://modelcontextprotocol.io) layer over **EVE Frontier**'s official Ghost Protocol server (`ghostprotocol.exe`).

EVE Frontier's official Ghost Protocol MCP server exposes 301 tools across 13 scopes, including flight, fitting, cargo destruction, and on-chain wallet signing. **Muad'Dib (`muaddib-mcp`)** wraps that local server behind nineteen narrow, read-only tools, four MCP prompts, three read-only MCP resources, a live watch CLI, a boarded-ship `validate` harness, an opt-in local journal with 7-day history and anomaly detection, and an opt-in local plugin API designed for AI assistants (Antigravity/Gemini, Claude Desktop, Claude Code, Cursor, VS Code, Ollama), stripping sensitive identity, coordinate, and other-player data before anything reaches the model.

> **Read-only by default (`1.0.0-rc.3`).** Muad'Dib pairs read-only under program name `muaddib` (`--scopes observe`, overridable via `MUADDIB_PROGRAM`) and exposes only 19 read-only tools out of the box. Opt-in, confirmation-gated v2 action tools (`craft`, `raise_shield`, and preview-only `mine`) are **off by default** (not registered unless `MUADDIB_ACTIONS=1`) and use a separate `muaddib-actions` pairing—see [docs/V2-ACTIONS.md](./docs/V2-ACTIONS.md).

## How Muad'Dib Compares

| Feature | Muad'Dib (`muaddib-mcp`) | Raw Official `eve-frontier` MCP | Hosted Gateways (e.g. Diogenes) |
| --- | --- | --- | --- |
| **Scopes** | `--scopes observe` only (read-only) | Up to 13 scopes (301 tools, incl. actions & UI mutators) | Varies by hosted service / configured permissions |
| **Local** | 100% local stdio over your own `ghostprotocol.exe` | 100% local stdio (`ghostprotocol.exe`) | Remote hosted relay / third-party infrastructure |
| **Cost** | Free, open-source (MIT) | Free (bundled with EVE Frontier client) | Paid service / account fees or deposits |
| **Wallet** | Never requested, blocked in code, zero wallet keys | Exposes 16 `wallet` tools + 4 conditional `wallet_when` tools | Service-dependent (often includes payment/deposit rails) |
| **Allowlist** | Frozen 19-tool code-enforced allowlist + conformance tests | None (exposes all tools granted by paired scopes) | Controlled by gateway operator, not verified locally in code |
| **Planner** | Multi-step `plan_craft`, `plan_session`, `advise`, `plan_route`, `safe_to_log_off`, `compare_materials`, `risk_forecast`, `loot_triage`, `recipe_roi`, `return_trip` (fuel never an ingredient) | Single-step per-facility `list_recipes` / `preview_recipe` only | Depends on hosted feature set |
| **Watch** | Built-in `watch [--interval 15] [--mock] [--notify]` edge alerts + opt-in local JSONL journal | None (request/response MCP server only) | Service-dependent |
| **Actions (opt-in)** | **OFF by default** (`MUADDIB_ACTIONS=1`); separate `muaddib-actions` pairing (`industry`/`ship` only), dry-run `confirm: true` gate, code safety stops, frozen 5-tool `ACTION_ALLOWLIST`, permanent destructive bans (`craft`, `raise_shield`; `mine` preview-only) | Every mutating/destructive command executes immediately once scopes are paired; no dry-run gate or safety stops | Depends on remote operator & granted scopes |

## Trust Model

- **Local-only:** Runs on your PC over stdio and spawns only your local `ghostprotocol.exe`. No hosted gateway, no network listeners, no accounts, and no telemetry.
- **`observe`-only pairing:** Every tool composes strictly from EVE Frontier's read-only `observe` scope. You do not need to grant `nav`, `ship`, `cargo`, `industry`, `character`, `combat`, `build`, `fleet`, `social`, `ui`, `player`, or `wallet`.
- **Allowlist enforced in code:** `src/downstream.ts` enforces an explicit 19-tool `DOWNSTREAM_ALLOWLIST` before any call reaches the downstream transport. Destructive commands, UI/tutorial mutators inside `observe`, wallet calls, and other-player surveillance tools are blocked in code and verified by automated tests.
- **Sanitized output:** Ship names, player/character/owner identifiers, coordinates (`position`, `x`, `y`, `z`, etc.), HUD markers, and player structures/ships/beacons are stripped or excluded before returning data.
- **No payment rails or wallet keys:** This server never reads, stores, requests, or signs with wallet keys or payment credentials.
- **Permission stays in-game:** EVE Frontier's Allow/Deny popup gates pairing. Clicking **Deny** stops asking for the rest of the session; a server-side kill-switch (`api_disabled`) halts immediately with no retry loops. You can revoke the pairing at any time in the game's Ghost Protocol window.

See [SECURITY.md](./SECURITY.md) for the full threat model and allowlist details.

## Tools (Read-Only)

Every tool is annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.

- `get_ship_state` — Hull integrity (`hull_percent`), fuel and burn rate, cargo usage, fitted modules, displacement shield status, power, sections, stats, and temperature.
- `get_system_scan` — Known celestial bodies and optional sites in the current system with distances in km, excluding player structures, ships, and beacons.
- `get_inventory` — Cargo hold stacks enriched with per-stack Digital Chemistry properties (fan-out capped at 100 stacks with a `truncated` flag) and optional client-side `property_filter`.
- `get_schemas` — Craftable and `max_missing` near-miss schemas across ship facilities with 1-level producible chain notes, `target` filtering, and fuel stacks strictly excluded as ingredients.
- `get_objectives` — Active objectives with step-by-step progress (`label` and `done`), omitting HUD markers and coordinates.
- `analyze_material` — Digital Chemistry properties and Processor refining yields for a hold item by name, or SNR-bounded `low`/`high` property bands with explicit uncertainty notes for a rock by target ID.
- `get_status` — Combined briefing composing ship state, top active objectives, near-miss schemas (`max_missing: 2`), and deterministic in-code alerts (overheat, low fuel under 2h, hull under 50%, cargo over 90% full).
- `plan_craft` — Cycle-safe multi-step crafting planner (up to depth 4) across ship facilities producing ordered steps, a non-fuel raw `shopping_list`, `total_time_seconds`, alternatives, and explicit blockers (`offline_facility`, unknown input shapes, cycles, depth cap) without fabricating yields.
- `plan_session` — Free-text goal planner matching active objectives and schemas into `current_alerts`, `goal_state` (`have` / `missing` / `producible`), `ordered_next_steps`, and ship `safety_notes` (returning `closest_matches` instead of a fabricated plan when unmatched).
- `safe_to_log_off` — Pre-logoff safety check comparing estimated displacement shield fuel endurance (`fuel_minutes_left`, labeled `estimate`) against `offline_hours` (default `8`), heat trend risk, hull state, and non-fuel cargo at risk, returning `verdict` (`safe` | `risky` | `unsafe`), `reasons[]`, `checklist[]`, and an explicit `uncertainty_note`.
- `advise` — Deterministic ranked next actions composing `get_status`, `safe_to_log_off`, `risk_forecast`, `get_objectives`, optional `plan_session(goal)`, and opt-in local journal recurring `watch_alert` patterns (hostiles and critical alerts first, then log-off risks and patterns, crafting opportunities, and objective steps, every action traced to a datum).
- `compare_materials` — Compares a Digital Chemistry property across cargo stacks (capped `show_info` fan-out) and optionally analyzed rocks (`get_rock_analysis` SNR bands), ranking exact cargo values ahead of uncertain bands and labeling every rock band `uncertain: true`.
- `plan_route` — Read-only local system navigation advisor matching `destination` against current-system landmarks/sites (or returning `closest_matches` honestly), reporting `distance_km` (`null` when unknown), Torch/Cast readiness, fuel estimate labeled `estimate`, hazards, and checklist with zero coordinates.
- `get_briefing` — One-call daily briefing composing `advise`, `risk_forecast` headline, active objectives, near-miss crafting schemas (fuel excluded), 7-day local journal trends, and statistical anomaly detection (quiet under 3 sessions) into a concise summary an AI can narrate in 30 seconds.
- `track_goals` — Read-only local goal tracker: records goal intent to the opt-in journal (`MUADDIB_JOURNAL=1`, returning `not_recorded` when off) or lists tracked goals with `first_seen`, `last_seen`, `days_active`, and live `related_objective` state without fabricating progress.
- `risk_forecast` — Deterministic `0–100` session risk score (`low` / `moderate` / `high` / `critical`) combining hostiles, heat, fuel hours, hull, cargo fill, and opt-in 7-day journal trends into a ranked `what_kills_you_first` list with `[estimate]` time-to-critical, mitigations, missing telemetry disclosure, and `confidence`.
- `loot_triage` — Suggestion-only (`executed: false` always) cargo value-density ranker (Digital Chemistry richness, objective relevance, recipe scarcity per `m³`); suggests lowest-density non-fuel jettison candidates with freed volume when cargo exceeds threshold (default `85%`), strictly protecting `is_fuel: true` stacks.
- `recipe_roi` — Ranks craftable and near-miss schemas across ship facilities by value (objective relevance, downstream recipe usage count) divided by input scarcity (missing count, rare/trait properties), excluding `is_fuel: true` cargo, returning `top_n` with score breakdowns.
- `return_trip` — Read-only `can_i_make_one_more_run` verdict (`go` | `caution` | `return_now`) from fuel runway, cargo headroom, post-run shield endurance estimate, heat state, hull integrity, and hostile presence, showing exact margins, `[estimate]` assumptions, missing telemetry, and a checklist.

See [docs/TOOLS.md](./docs/TOOLS.md) for full input schemas, output shapes, `--mock` example responses, error codes, prompts, and resources.

## MCP Prompts & Resources

- **Prompts (`src/prompts.ts`):** `morning-briefing`, `safe-to-log-off` (optional `offline_hours`), `crafting-plan` (`target`, optional `quantity`), and `material-hunt` (optional `property`, `target`). Each renders a templated user message instructing the AI which Muad'Dib tools to call, putting alerts first, never inventing yields, and never counting fuel as an ingredient.
- **Resources (`src/resources.ts`):** `muaddib://status` (live sanitized `get_status` JSON), `muaddib://tools` (read-only tool, prompt, resource, and allowlist catalog), and `muaddib://safety` (trust boundary, sanitization, and opt-in journal policy summary).

## Install & Setup

Requires **Node.js 20+** and a local **EVE Frontier** installation with Ghost Protocol enabled.

### Install via `npx muaddib-mcp` *(coming with npm publish)*

Once published to npm, you can run Muad'Dib directly with zero local clone or build step:

```bash
# Coming with npm publish (not published to npm yet):
npx -y muaddib-mcp setup --client npx
npx -y muaddib-mcp doctor
npx -y muaddib-mcp validate
npx -y muaddib-mcp watch --interval 15
```

Example MCP client config once published (print anytime via `node dist/index.js setup --client npx`):

```json
{
  "mcpServers": {
    "muaddib": {
      "command": "npx",
      "args": ["-y", "muaddib-mcp"]
    }
  }
}
```

Until npm publish, build from source using the steps below.

### 1. Build the server

```bash
git clone https://github.com/bonesy512/muaddib-mcp.git
cd muaddib-mcp
npm install
npm run build
```

Print copy-paste setup instructions (PowerShell `--scopes observe` pair command and MCP client JSON pre-filled with your local `dist/index.js` path—pure printing, writes no files and makes no downstream calls):

```bash
node dist/index.js setup

# Or print the exact config snippet and file path for a specific client:
# Supported: antigravity, claude-desktop, claude-code, cursor, vscode, ollama, npx
node dist/index.js setup --client vscode
node dist/index.js setup --client npx
```

### 2. Pair read-only with EVE Frontier

With EVE Frontier running and **Allow external programs** enabled in **Settings > GHOST PROTOCOL**, replace `"Your Character Name"` with your in-game character name, pair `muaddib` in PowerShell using **only** the `observe` scope, and click **Allow** on the in-game popup:

```powershell
& "E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe" --program muaddib --character "Your Character Name" pair --scopes observe
```

To use a custom Ghost Protocol program name, set `MUADDIB_PROGRAM=<name>` in your environment or MCP client `env` block. If you previously paired under the legacy name `ghost-protocol-mcp`, you can revoke that older pairing in **Settings > GHOST PROTOCOL** (or set `MUADDIB_PROGRAM=ghost-protocol-mcp` to keep using it). If EVE Frontier is installed somewhere else, set `GHOSTPROTOCOL_PATH` to point to your `ghostprotocol.exe`.

Verify your setup end-to-end (read-only) with the built-in doctor command:

```bash
node dist/index.js doctor
```

It checks in order that `ghostprotocol.exe` exists, the game client and character are running, the `observe` pairing succeeds, and a ship is boarded, exiting `0` only if all checks pass, and also reports opt-in local journal, plugin, and v2 action pairing states.

### Boarded-Ship Validation (`validate`) & Patch-Day Drift (`validate --diff`)

When you are boarded in space, run the one-command read-only checklist to invoke every read-only tool once, print each tool's pass/fail status and response keys, verify zero forbidden identity/coordinate leaks, and flag any downstream shape drift against [docs/official-tools.md](./docs/official-tools.md):

```bash
# Live boarded-ship validation (strictly read-only, exits 0 only if all pass):
node dist/index.js validate

# Preview against offline mock fixtures (or add --json for structured output):
node dist/index.js validate --mock

# Patch-day adapter: compare live downstream tool inventory against docs/official-tools.md
# (reports added/removed/changed tools & scope moves; exits nonzero on drift; never writes files):
node dist/index.js validate --diff
node dist/index.js validate --diff --mock
```

Refreshing [docs/official-tools.md](./docs/official-tools.md) after an EVE Frontier patch is **manual only** (never run automatically by `validate`, `preflight`, or CI). After reviewing `validate --diff` output and updating any impacted allowlist/bridge logic:

```bash
# Dry-run preview (default, writes nothing):
node scripts/update-official-snapshot.mjs

# Manual snapshot write (only after reviewing drift):
node scripts/update-official-snapshot.mjs --write
```

### Watch Mode (`watch`)

Monitor ship vitals and temperature in your terminal with timestamped, edge-triggered alerts (heat over `overheat_at_k`, fuel under 2 hours then under 30 minutes, hull drops, and cargo over 90% full):

```bash
node dist/index.js watch --interval 15
```

Alerts fire once per threshold crossing and automatically re-arm after recovery. Press `Ctrl+C` to exit cleanly. On terminal refusals (`api_disabled`, `not_paired`), `watch` prints the doctor fix and exits `1` with no retry loop.

Notifications are **opt-in**: pass `--notify` to fire desktop alerts on **critical** threshold crossings (uses Windows toast via PowerShell `BurntToast` when installed, falling back silently to a console bell + terminal title flash; notification errors never interrupt `watch`). To preview alerts without the game running, use `--mock` to simulate a thermal ramp:

```bash
node dist/index.js watch --interval 15 --notify
node dist/index.js watch --mock --interval 2
```

### Opt-In Local Journal (`journal`)

The local journal is **off by default** and never creates or writes files unless you opt in with `MUADDIB_JOURNAL=1`. When enabled, Muad'Dib appends timestamped, sanitized JSONL entries (status snapshots when `watch` fires alerts, `plan_craft` targets, and `plan_session` goals) strictly to `~/.muaddib/journal.jsonl` on your local disk—never recording coordinates, character names, ship names, or other-player data, and never uploading or syncing anything.

```bash
# View recent local journal entries (default last 20):
node dist/index.js journal --tail 20

# Show how to disable the journal and where the file lives:
node dist/index.js journal --off
```

### Opt-In Local Plugins (`MUADDIB_PLUGINS=1`)

Muad'Dib can load local read-only JS plugins from `~/.muaddib/plugins/` when you explicitly set `MUADDIB_PLUGINS=1` (**off by default**). Plugin tools register as `plugin_<name>_<tool>` with forced `readOnly` annotations, receive a frozen `ctx` exposing only allowlist-enforced `callDownstream` (same 19 `observe` tools) and `stripForbiddenFields`, cannot expand the allowlist or read pairing keys, and isolate errors per plugin. See [docs/PLUGINS.md](./docs/PLUGINS.md) for the full contract and an example plugin.

### Opt-In V2 Action Tools (`MUADDIB_ACTIONS=1`, Default Off)

Muad'Dib stays strictly read-only unless you explicitly opt into v2 action tools with `MUADDIB_ACTIONS=1`. When disabled (the default), action tools are **not registered** on the MCP server at all. When enabled, actions use a **separate Ghost Protocol pairing** (`muaddib-actions`, per-feature `industry` and/or `ship` scopes—never `wallet`, `combat`, `fleet`, `social`, or `build`), default to dry-run previews until `confirm: true` is passed, enforce pre-flight and mid-job safety stops (overheat, hull under 50%, configurable fuel reserve via `MUADDIB_FUEL_RESERVE_MIN` default 30 min, and hostile lock/attack), exclude fuel stacks from crafting, enforce a frozen 5-tool `ACTION_ALLOWLIST`, and permanently ban `self_destruct`, `jettison`, `delete_crown`, and `sever_connection`. `craft` and `raise_shield` (with honest `capability_unavailable` fallback) execute when confirmed; `mine` ships strictly **preview-only** because beam-collision and turret-heat stops are outside the read-only allowlist.

```bash
# Print the separate muaddib-actions pair commands and opt-in config (pure printing):
node dist/index.js setup --actions
```

See [docs/V2-ACTIONS.md](./docs/V2-ACTIONS.md) for the full v2 threat model, confirmation flow, safety stops, and independent revocation steps.

### 3. Add to your MCP client

Replace `/path/to/ghost-protocol-mcp/dist/index.js` with your local path (on Windows JSON, escape backslashes, e.g. `C:\\path\\to\\ghost-protocol-mcp\\dist\\index.js`). Add an optional `"env": { "GHOSTPROTOCOL_PATH": "..." }` block if your game is not in the default `E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe` location.

#### Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "ghost-protocol": {
      "command": "node",
      "args": ["/path/to/ghost-protocol-mcp/dist/index.js"]
    }
  }
}
```

#### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "ghost-protocol": {
      "command": "node",
      "args": ["/path/to/ghost-protocol-mcp/dist/index.js"]
    }
  }
}
```

#### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "ghost-protocol": {
      "command": "node",
      "args": ["/path/to/ghost-protocol-mcp/dist/index.js"]
    }
  }
}
```

## Examples & Ecosystem

See [examples/](./examples/) for copilot prompt recipes, ready-to-install plugins, a standalone Discord webhook bridge, and an offline local journal dashboard:

- [Morning Briefing (`examples/morning-briefing.md`)](./examples/morning-briefing.md) — `get_status` / `get_briefing` daily briefing with in-code alerts.
- [Crafting Planner (`examples/crafting-planner.md`)](./examples/crafting-planner.md) — `plan_craft` multi-step build tree, raw shopping list, and `get_schemas` near-miss workflow.
- [Material Hunt (`examples/material-hunt.md`)](./examples/material-hunt.md) — `get_inventory` `property_filter` + `analyze_material` hold and rock workflow.
- [Example Plugins Pack (`examples/plugins/`)](./examples/plugins/README.md) — Three conformance-safe local plugins (`fuel-margin`, `objective-reminder`, `cargo-value`) ready for `~/.muaddib/plugins/`.
- [Standalone Discord Bridge (`examples/discord-bridge/`)](./examples/discord-bridge/README.md) — Separate `package.json` (`discord.js` kept out of core) posting `watch` alerts and daily briefings to `DISCORD_WEBHOOK_URL`.
- [Offline Web Dashboard (`examples/dashboard/`)](./examples/dashboard/README.md) — Single static HTML file ([index.html](./examples/dashboard/index.html)), zero build step, zero network requests, reading `~/.muaddib/journal.jsonl` via file picker or drag-drop with inline SVG charts.
- [Muad'Dib Console (`examples/console/`)](./examples/console/README.md) — Localhost-only (`127.0.0.1`) dark industrial conversational web UI with stdio MCP bridging, 15s live telemetry (`get_status` + `risk_forecast`), streaming `watch` alerts, Gemini function calling (`GEMINI_API_KEY` server-side only), and explicit Confirm/Cancel action dry-run cards (no auto-execute path; `--mock` offline demo supported).

## Development & `--mock` Mode

To develop or test without EVE Frontier running, pass `--mock`. Mock mode serves deterministic fixtures from `MockBridge` and never spawns `ghostprotocol.exe`:

```bash
npm run dev -- --mock
# or against the built output:
node dist/index.js --mock
```

You can also pass `"--mock"` in your MCP client's `args` array (`["/path/to/ghost-protocol-mcp/dist/index.js", "--mock"]`) to test client integration offline.

Run the automated test suite or the full release preflight gate (build, unit + trust conformance tests, relative markdown link check, `npm pack --dry-run`, and repo secret/path audit):

```bash
npm run build
npm test
npm run preflight
```

## Documentation

- [Tool Reference (`docs/TOOLS.md`)](./docs/TOOLS.md) — Full schemas, output shapes, `--mock` examples, error codes, and downstream mappings for all 19 read-only tools, plus the 4 MCP prompts and 3 MCP resources.
- [V2 Action Tools (`docs/V2-ACTIONS.md`)](./docs/V2-ACTIONS.md) — Opt-in (`MUADDIB_ACTIONS=1`, default off) confirmation-gated actions (`craft`, `raise_shield`, preview-only `mine`), separate `muaddib-actions` pairing, safety stops, `ACTION_ALLOWLIST`, permanent bans, and revocation.
- [Plugin API (`docs/PLUGINS.md`)](./docs/PLUGINS.md) — Opt-in local JS plugin guide (`MUADDIB_PLUGINS=1`), security boundaries, `ctx` API, and working example plugin.
- [Architecture (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md) — Data-flow diagram, trust boundary, 19-tool allowlist, error contract, session latching, and sanitization rules.
- [FAQ (`docs/FAQ.md`)](./docs/FAQ.md) — Fenris/CCP policy, read-only & wallet guarantees, privacy (including the opt-in local journal), game updates, and comparison to hosted tools.
- [Roadmap (`docs/ROADMAP.md`)](./docs/ROADMAP.md) — v0.1–v0.5, v1.0 publish & MCP Registry, and design-gated opt-in future action tools.
- [Official Tool Inventory (`docs/official-tools.md`)](./docs/official-tools.md) — Full 301-tool audit of EVE Frontier's official Ghost Protocol server and v1 mapping.
- [Security Policy (`SECURITY.md`)](./SECURITY.md) — Threat model, allowlist exclusions, plugin boundaries, key handling, and private vulnerability reporting.
- [Contributing (`CONTRIBUTING.md`)](./CONTRIBUTING.md) — Local test workflow, `--mock` mode, non-negotiable trust rules, and PR checklist.
- [Changelog (`CHANGELOG.md`)](./CHANGELOG.md) — Version history including `1.0.0-rc.3`, `1.0.0-rc.2`, `1.0.0-rc.1`, `0.4.0`, and `0.1.0`.
- [Live Validation Runbook (`docs/LIVE-VALIDATION.md`)](./docs/LIVE-VALIDATION.md) — Exact boarded-ship checklist (pair, `doctor`, `validate`, `get_briefing`, `craft` dry-run + small craft, `raise_shield` dry-run, 5-minute `watch`, and local journal).
- [Release Checklist (`docs/RELEASE.md`)](./docs/RELEASE.md) — Step-by-step GitHub, npm provenance, MCP Registry (`io.github.bonesy512/muaddib-mcp`), and clean-machine publish verification guide.
- [Launch Announcements (`docs/ANNOUNCE.md`)](./docs/ANNOUNCE.md) — Builder-voice announcement drafts for X/Twitter, Reddit/forums, and Discord.
- [Copilot Examples (`examples/`)](./examples/) — Ready-to-use prompts for morning briefings, crafting planning, and material hunting.

## License

MIT
