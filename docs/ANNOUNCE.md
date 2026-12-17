# Launch Announcement Drafts — Muad'Dib (`muaddib-mcp` v1.0.0-rc.3)

> **Before posting:** Confirm repository and package URLs are live:
> - `<REPO_URL>` -> `https://github.com/bonesy512/muaddib-mcp`
> - `<NPM_URL>` -> `https://www.npmjs.com/package/muaddib-mcp`
> - If publishing before `v1.0.0` hits npm, keep the source-build install command and note `npx -y muaddib-mcp` arrives with the npm publish.

---

## 1. X / Twitter Thread (5 Posts Max — Post 1 Standalone)

### Post 1 (Standalone)
Built **Muad'Dib (`muaddib-mcp` v1.0.0-rc.3)** — a local-only, free (MIT), observe-only-by-default MCP server for EVE Frontier's official Ghost Protocol client.

It sees. It warns. It never flies your ship.

- Default pairing is `--scopes observe` only (no nav, combat, flight, or wallet)
- Immutable 19-tool read-only allowlist; strips coordinates, `ship_name`, character IDs, and other players
- 13 read-only tools (`advise`, `safe_to_log_off`, `plan_craft`, `plan_route`, `compare_materials`, + more) + terminal `watch`
- New in RC2: opt-in (`MUADDIB_ACTIONS=1`, OFF by default), dry-run confirmation-gated `craft` & `raise_shield` over a separate `muaddib-actions` pairing (with safety stops & permanent destructive bans; `mine` stays strictly preview-only)

Try it:
```bash
git clone <REPO_URL> && cd ghost-protocol-mcp && npm install && npm run build
node dist/index.js setup --client claude-desktop
```
(npm once live: `npx -y muaddib-mcp doctor` -> `<NPM_URL>`)
Code: `<REPO_URL>`

### Post 2 (Why the Trust Boundary Matters)
When I inventoried EVE Frontier's official local Ghost Protocol MCP server (`ghostprotocol.exe`), it exposed 301 tools across 13 scopes—including `self_destruct`, `jettison`, `warp_to`, `wallet` signing, and even 5 UI/tutorial-mutating commands inside `observe`.

Muad'Dib wraps your local binary behind a frozen 19-tool read-only allowlist tested by a conformance suite on every build. No hosted gateway, no accounts, no telemetry, no payment rails. Pairing stays in EVE Frontier's Allow/Deny popup and is revocable anytime in Settings > GHOST PROTOCOL.

### Post 3 (What It Actually Helps With)
Instead of dumping 301 raw commands on an LLM, Muad'Dib focuses on watching, warning, and planning:
- `advise` & `get_status`: deterministic in-code alerts (heat, fuel <2h / <30m, hull <50%, cargo >90%) ranked ahead of crafting opportunities and objectives
- `safe_to_log_off`: displacement shield fuel endurance estimate vs offline hours, heat trend, hull, and cargo at risk
- `plan_craft` & `plan_session`: cycle-safe multi-step Processor -> Printer plans with non-fuel raw shopping lists
- `compare_materials` & `plan_route`: cargo vs rock SNR bands (always labeled uncertain) and coordinate-free local route checks

Hard rules enforced in code: fuel (`is_fuel: true`) is never planned as an ingredient, unscanned rocks (`analyzed: 0`) never get fabricated numbers, and missing telemetry degrades verdicts instead of claiming certainty.

### Post 4 (CLI Tools & Opt-In V2 Actions)
Runs cleanly outside an AI chat too:
- `setup --client <antigravity|claude-desktop|claude-code|cursor|vscode|ollama>` (plus `setup --actions` for separate opt-in `muaddib-actions` pairing)
- `doctor` verifies binary, client, `observe` pairing, boarded ship, journal, plugins, and action pairing separately
- `watch --interval 15 [--notify]` watches vitals/temp with edge-triggered alerts (BurntToast or silent terminal bell fallback)
- Opt-in local JSONL journal (`MUADDIB_JOURNAL=1`), read-only plugins (`MUADDIB_PLUGINS=1`), and confirmation-gated v2 actions (`MUADDIB_ACTIONS=1`: `craft`, `raise_shield`, preview-only `mine` — never `wallet`, `combat`, `fleet`, `social`, or `build`; `self_destruct`/`jettison`/`delete_crown`/`sever_connection` permanently banned)

### Post 5 (Honest RC Status & Feedback)
`v1.0.0-rc.3` passes 59 unit + trust-conformance tests and works offline via `--mock` before pairing with the live game.

Honest caveat before `1.0.0`: `list_targets` (`attacking_me` / `targeted_by`) was live-validated in RC2, while boarded-ship live previews of fitted Displacement Shield flags, online facility `preview_recipe`/`start_job`, and scanned-rock `materials[].variant` bands remain pending a boarded-ship session with online facilities. Bug reports and `doctor` output welcome at `<REPO_URL>`.

---

## 2. Reddit / Forum Post

**Title:** I built Muad'Dib (`muaddib-mcp` v1.0.0-rc.3) — a local-only, observe-only-by-default MCP wrapper for EVE Frontier's Ghost Protocol (13 read-only tools + opt-in confirmation-gated V2 actions)

**Body:**

I wanted an AI copilot for EVE Frontier that could watch heat/fuel, check if I'm actually safe to log off, and plan multi-step Processor -> Printer crafting chains—without handing an LLM access to `self_destruct`, `jettison`, `warp_to`, or on-chain `wallet` signing.

After auditing EVE Frontier's official local Ghost Protocol MCP server (`ghostprotocol.exe`), I found it exposes **301 tools across 13 scopes**, including 5 UI/tutorial-mutating commands even inside `observe`, plus raw coordinates, `ship_name`, character IDs, and other-player entities.

So I built **Muad'Dib (`muaddib-mcp`)**: *"It sees. It warns. It never flies your ship."*

### Trust Model (Enforced in Code & Conformance Tests)

- **Local-only, free, MIT open source:** Runs over stdio on your machine and spawns only your local `ghostprotocol.exe`. No hosted gateway, no accounts, no telemetry, no fees/deposits.
- **`--scopes observe` only:** Never requests `nav`, `ship`, `cargo`, `industry`, `character`, `build`, `combat`, `fleet`, `social`, `ui`, `player`, or `wallet`.
- **Frozen 19-tool downstream allowlist:** Checked before any request reaches the transport and audited against the full 301-tool inventory by `src/conformance.test.ts`.
- **Sanitized output:** Strips `ship_name`, player/character/owner/pilot IDs, coordinates/positions/velocities, HUD markers, and excludes other players, ships, player structures, and beacons.
- **No retry nagging / kill-switch safe:** Clicking Deny in-game or hitting server-side `api_disabled` latches for the session with `retryable: false`. Revoke `muaddib` anytime in **Settings > GHOST PROTOCOL**.
- **No fabricated game facts:** Cargo stacks marked `is_fuel: true` are never counted as crafting ingredients, `analyzed: 0` rocks report unscanned rather than inventing numbers, rock SNR bands stay labeled `uncertain`, and fuel endurance is explicitly marked `estimate`.

### What's in `1.0.0-rc.3`

- **13 strictly read-only MCP tools (default):** `get_ship_state`, `get_system_scan`, `get_inventory`, `get_schemas`, `get_objectives`, `analyze_material`, `get_status`, `plan_craft`, `plan_session`, `safe_to_log_off`, `advise`, `compare_materials`, and `plan_route`.
- **Opt-in V2 design-gated action tools (`MUADDIB_ACTIONS=1`, OFF by default, unregistered when off):** Uses a **separate** `muaddib-actions` pairing (`industry` and/or `ship` scopes only — never `wallet`, `combat`, `fleet`, `social`, or `build`), defaults to dry-run previews until `confirm: true` is passed, checks code-enforced safety stops (`overheat`, `low_hull` `< 50%`, configurable `MUADDIB_FUEL_RESERVE_MIN` default `30m`, and `hostile_lock` / `under_attack` via live-confirmed `list_targets.attacking_me`), locks mutations to a frozen 5-tool `ACTION_ALLOWLIST`, and permanently bans `self_destruct`, `jettison`, `delete_crown`, and `sever_connection`. Includes `craft` (sequential one-job-at-a-time execution, fuel stacks excluded), `raise_shield` (via `ship` scope or honest `capability_unavailable` without UI hacks), and `mine` (strictly **preview-only** because beam-collision and turret-heat stops cannot be observed inside the frozen 19-tool read-only allowlist).
- **4 MCP prompts & 3 read-only MCP resources:** `morning-briefing`, `safe-to-log-off`, `crafting-plan`, `material-hunt`; `muaddib://status`, `muaddib://tools`, `muaddib://safety`.
- **4 local CLI helpers:** `setup` (with `--client` presets for Antigravity, Claude Desktop, Claude Code, Cursor, VS Code, and Ollama, plus `setup --actions`), `doctor` (checks read-only pairing plus separate action pairing state), `watch [--interval 15] [--mock] [--notify]`, and `journal [--tail 20 | --off]`.
- **Opt-in local extensions (all OFF by default):** Local JSONL journal (`MUADDIB_JOURNAL=1` -> `~/.muaddib/journal.jsonl`, sanitized) and local JS plugins (`MUADDIB_PLUGINS=1` -> `~/.muaddib/plugins/`, locked to the same 19-tool allowlist with forced `readOnly` annotations and per-plugin error isolation).

### Install & Try It

Requires Node.js 20+ and EVE Frontier (or run `--mock` without the game):

```bash
git clone <REPO_URL>
cd ghost-protocol-mcp
npm install
npm run build

# Print config snippet for your client (antigravity, claude-desktop, claude-code, cursor, vscode, ollama):
node dist/index.js setup --client claude-desktop

# Pair read-only in PowerShell (replace "Your Character Name"):
& "E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe" --program muaddib --character "Your Character Name" pair --scopes observe

# Verify binary, client, observe pairing, boarded ship, journal, and plugins:
node dist/index.js doctor
```

*(Once `1.0.0` is published to npm at `<NPM_URL>`, `npx -y muaddib-mcp doctor` / `npx -y muaddib-mcp setup` will work without cloning.)*

### Honest Status / Known Gaps

This is a release candidate (`1.0.0-rc.3`, 59 passing unit + conformance tests). Read-only core shapes plus `list_targets` (`attacking_me` / `targeted_by`) have been verified live against the game client; boarded-ship live preview checks of fitted Displacement Shield `can_activate`/`power_switch` flags, online facility `preview_recipe`/`start_job` payloads, and scanned-rock `materials[].variant` bands remain pending a boarded-ship session with online facilities (all three V2 previews cleanly returned `capability_unavailable` under live `no_ship` and passed full offline `--mock` dry-runs). Automated mining (`mine`) is intentionally preview-only rather than weakening the read-only allowlist.

Repo: `<REPO_URL>` | npm (upcoming): `<NPM_URL>`

---

## 3. Discord Message

Hey folks — sharing **Muad'Dib (`muaddib-mcp` v1.0.0-rc.3)**, a local-only, free (MIT), observe-only-by-default MCP wrapper over EVE Frontier's official Ghost Protocol client (`ghostprotocol.exe`).

> *It sees. It warns. It never flies your ship.*

**Trust model:**
- Default pairing is `--scopes observe` only (never `nav`, `combat`, `flight`, or `wallet`)
- Code-enforced frozen 19-tool read-only allowlist (out of 301 official tools) verified by conformance tests
- Strips coordinates, `ship_name`, character/owner IDs, HUD markers, and other players/structures/beacons
- Local stdio only — no hosted gateway, no telemetry, no accounts, revocable anytime in Settings > GHOST PROTOCOL
- Fuel stacks (`is_fuel: true`) are never planned or consumed as crafting ingredients; estimates and rock SNR bands are labeled honestly
- **Opt-in V2 actions (`MUADDIB_ACTIONS=1`, OFF by default):** separate `muaddib-actions` pairing (`industry`/`ship` only — never `wallet`/`combat`/`fleet`/`social`/`build`), dry-run previews until `confirm: true`, code safety stops (overheat, hull <50%, fuel reserve, hostile lock/attack), frozen 5-tool `ACTION_ALLOWLIST`, permanent bans (`self_destruct`, `jettison`, `delete_crown`, `sever_connection`); `craft` + `raise_shield` execute when confirmed, `mine` stays strictly preview-only

**What it includes:** 13 read-only tools (`advise`, `get_status`, `safe_to_log_off`, `plan_craft`, `plan_session`, `plan_route`, `compare_materials`, `analyze_material`, `get_schemas`, `get_inventory`, `get_ship_state`, `get_system_scan`, `get_objectives`), opt-in V2 `craft`/`raise_shield`/`mine`, 4 MCP prompts, 3 resources (`muaddib://status|tools|safety`), terminal `watch [--notify]` alerts, opt-in local journal (`MUADDIB_JOURNAL=1`), and opt-in allowlisted local plugins (`MUADDIB_PLUGINS=1`).

**Quick start (Node 20+):**
```bash
git clone <REPO_URL> && cd ghost-protocol-mcp && npm install && npm run build
node dist/index.js setup --client cursor   # also: antigravity, claude-desktop, claude-code, vscode, ollama (or --actions for V2)
& "E:\CCP\EVE Frontier\stillness\bin64\ghostprotocol.exe" --program muaddib --character "Your Character Name" pair --scopes observe
node dist/index.js doctor
```
Or preview without the game running: `node dist/index.js --mock` or `node dist/index.js watch --mock --interval 2`.

Repo: `<REPO_URL>` | npm (coming with v1.0): `<NPM_URL>`
Happy to take bug reports or live `doctor` output from anyone testing the RC!
