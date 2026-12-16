# Frequently Asked Questions — Muad'Dib (`muaddib-mcp`)

> **It sees. It warns. It never flies your ship.**

## Is this allowed by Fenris / CCP?

Yes. **Muad'Dib (`muaddib-mcp`)** connects strictly through EVE Frontier's official, sanctioned **Ghost Protocol** local client interface (`ghostprotocol.exe`), which is built into the game client and gated by the in-game **Settings > GHOST PROTOCOL** toggle, the External Programs terms, and the per-program **Allow / Deny** popup. It pairs read-only under program name `muaddib` (overridable via `MUADDIB_PROGRAM`) with `--scopes observe`, respects server-side kill-switches (`api_disabled`) with zero retry loops, and can be revoked at any time from the in-game Ghost Protocol window (any older `ghost-protocol-mcp` pairing can also be revoked there).

## Can it fly my ship?

No. By default Muad'Dib is strictly read-only: it pairs under `muaddib` with `--scopes observe` only, registers only 13 read-only tools, and enforces a 19-tool `DOWNSTREAM_ALLOWLIST` that blocks every flight, warp, mining, crafting, fitting, targeting, and built-in `pilot_task` command before it can reach `ghostprotocol.exe`.

Even if you explicitly opt into **V2 action tools** (`MUADDIB_ACTIONS=1`, **off by default**), Muad'Dib still **cannot fly your ship, warp, fight, mine automatically, or touch your wallet**. V2 actions require a separate `muaddib-actions` pairing (`industry` and/or `ship` scopes only—never `nav`, `combat`, `fleet`, `social`, `build`, or `wallet`), enforce a frozen 5-tool `ACTION_ALLOWLIST` (`start_job`, `collect_output`, `stop_job`, `set_module_online`, `activate_module`), permanently ban `self_destruct`, `jettison`, `delete_crown`, and `sever_connection`, default to dry-run previews until `confirm: true` is passed, enforce code-level safety stops (overheat, hull under 50%, fuel reserve, hostile lock/attack), and keep `mine` strictly preview-only. See [V2-ACTIONS.md](./V2-ACTIONS.md) for the full threat model and how to revoke `muaddib-actions` independently.

## Can it spend my wallet?

No. The `wallet` scope is never requested, all wallet, currency, Move-call, and dApp transaction tools are blocked by the allowlist, and Muad'Dib never reads, stores, transmits, or signs with Sui/EVE private keys, seed phrases, or payment credentials.

## What data leaves my machine?

Nothing is sent anywhere by Muad'Dib. It runs locally over stdio, opens no network sockets, uses no hosted gateway, requires no account, and collects zero telemetry. Your pairing key stays on your PC inside EVE Frontier's local Ghost Protocol client.

If you opt into the local journal (`MUADDIB_JOURNAL=1`; **off by default**), Muad'Dib appends sanitized JSONL summaries (watch alert status snapshots, `plan_craft` targets, and `plan_session` goals) strictly to `~/.muaddib/journal.jsonl` on your own disk. It never writes coordinates, character names, ship names, or other-player data, and never syncs or uploads the file anywhere. Run `node dist/index.js journal --tail 20` to inspect recent entries, or `node dist/index.js journal --off` for instructions on disabling it and removing the file.

Local JS plugins (`~/.muaddib/plugins/`) are also **off by default** and only load when you set `MUADDIB_PLUGINS=1`. Plugin handlers only receive allowlist-enforced `callDownstream` (the same 19 `observe` tools) and `stripForbiddenFields`, cannot expand the allowlist or read pairing keys, get forced `readOnly` annotations, and have their outputs automatically sanitized. See [PLUGINS.md](./PLUGINS.md) for details.

*(Keep in mind that whatever tool or resource output your MCP host—Antigravity, Claude Desktop, or Cursor—sends to its LLM provider is governed by that client's privacy policy. That is why Muad'Dib strips `ship_name`, character/player/owner identifiers, coordinates, HUD markers, and other-player data before returning JSON to your AI client, and exposes `"~/.muaddib/journal.jsonl"` rather than your OS username in `muaddib://safety`.)*

## What if the game updates?

Run the built-in read-only diagnostic check:

```bash
node dist/index.js doctor
```

`doctor` checks in order that `ghostprotocol.exe` exists, the game client and character are registered, `observe` pairing works, and a ship is boarded. At runtime, Muad'Dib relies on structured capability detection and defensive parsing: if a game cycle renames or removes a downstream command or changes a payload shape, affected tools surface a clean non-retryable `{ "error": { "code": "capability_unavailable", "retryable": false } }` error rather than guessing or looping.

## How is Muad'Dib different from EF Helper, Diogenes, or the raw official MCP?

Each tool occupies a different lane:

- **EF Helper** acts on your ship using five scopes (built for piloting and automated actions).
- **Diogenes** is a paid hosted gateway (remote infrastructure with accounts, fees, or deposits).
- **Raw official `eve-frontier` MCP (`ghostprotocol.exe`)** exposes all **301 tools** across 13 scopes directly to the LLM—including destructive commands, UI mutators inside `observe`, raw coordinates, other players, and wallet signing—with no sanitization or planning layer.
- **Muad'Dib (`muaddib-mcp`)** is the only **observe-only, local, open-source (MIT), free** Ghost Protocol MCP layer: no gateway, no deposits, no wallet keys, no flight scopes. It watches (`watch`), warns (`get_status`, `safe_to_log_off`), advises (`advise`, `plan_route`), compares (`compare_materials`), and plans (`get_schemas`, `plan_craft`, `plan_session`)—and never flies your ship.
