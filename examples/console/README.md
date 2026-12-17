# Muad'Dib Console (`examples/console/`)

A localhost-only, dark industrial conversational web UI for **Muad'Dib (`muaddib-mcp`)**. Zero frameworks and zero external npm dependencies—runs directly on Node.js 20+ built-ins (`node:http`, SSE, `node:child_process`, native `fetch`), spawns the compiled Muad'Dib MCP server (`../../dist/index.js`) over local stdio, and bridges Muad'Dib tools to Gemini function calling and your browser.

> **It sees. It warns. It never flies your ship.**

---

## Features

- **Left pane (Navigator Chat):** Conversational Gemini function calling with inline tool call cards (tool name, compact args, summary, expandable raw JSON), streaming `watch` alerts as system messages, high-contrast **Confirm / Cancel** cards for action dry-run previews, and a client-side **Export .md** button downloading `muaddib-chat-YYYYMMDD-HHMM.md` (timestamped messages, summarized tool cards, confirm outcomes, telemetry snapshot header; zero server storage or secrets).
- **Right pane (Live Telemetry):** Polls `get_status` and `risk_forecast` every 15 seconds for hull integrity, fuel runway (`[estimate]`), heat vs `overheat_at_k`, cargo fill, risk band (`0–100`), active alerts, top objectives, and near-miss schemas.
- **Top status bar:** Live connection state, Ghost Protocol dispatch mode (`direct` / `compact` / `mock`), `ACTIONS: OFF (READ-ONLY)` vs `ACTIONS: ON (CONFIRM-GATED)` indicator, Gemini status, and local journal state.
- **Sequential multi-step confirm flow:** Requests like *"Process Bloom, when complete craft Optic"* plan first, render Step 1's dry-run preview card, wait for your explicit **Confirm** click, report Step 1 completion into chat, and then render Step 2's dry-run preview card for a separate **Confirm** click—never auto-executing.

---

## Setup

### 1. Build Muad'Dib core first (repo root)

```bash
cd ../..
npm ci
npm run build
```

### 2. Configure `GEMINI_API_KEY` (never commit `.env`)

Copy [`.env.example`](./.env.example) to `.env` inside `examples/console/` and paste your Gemini API key:

```powershell
cd examples/console
Copy-Item .env.example .env
# Edit .env and set GEMINI_API_KEY=...
```

`.env` is gitignored by the root [`.gitignore`](../../.gitignore) and excluded from npm packs. Your `GEMINI_API_KEY` is read strictly on the local Node server (`x-goog-api-key` header on outbound Gemini calls) and is **never** sent to the browser or rendered in client code.

### 3. Run in `--mock` Demo Mode (No Game Required)

You can run the full console offline against Muad'Dib's deterministic mock fixtures (works with `GEMINI_API_KEY` for full natural language, or even without a key using built-in demo commands like `Morning briefing`, `Risk forecast`, and `preview craft Displacement Shield`):

```bash
npm run mock
# Open http://127.0.0.1:3847 in your browser
```

To demo action confirmation cards offline with mock fixtures:

```powershell
$env:MUADDIB_ACTIONS="1"
node server.mjs --mock
```

### 4. Run Against Live EVE Frontier

Make sure read-only pairing (`muaddib` with `--scopes observe`) passes `node ../../dist/index.js doctor`, then start the console:

```bash
npm start
# Open http://127.0.0.1:3847 in your browser
```

To enable opt-in V2 action tools (`craft`, `raise_shield`, preview-only `mine`), pair the separate `muaddib-actions` program (`node ../../dist/index.js setup --actions`) and set `MUADDIB_ACTIONS=1` in `.env` or your shell environment before starting.

---

## Security Model

1. **Localhost bind only:** `server.mjs` binds strictly to `127.0.0.1` (refusing non-loopback hosts in code). Nothing is exposed on your LAN or public internet.
2. **API key isolation:** `GEMINI_API_KEY` never leaves the local Node process except in HTTPS requests to Google's Gemini API (`generativelanguage.googleapis.com`), never appears in `/api/state`, SSE payloads, or `public/app.js`, and is scrubbed from error messages.
3. **`MUADDIB_ACTIONS` respected end-to-end:** When `MUADDIB_ACTIONS` is not `1` (the default), Muad'Dib does not register action tools, the Console filters action tools out of Gemini's `functionDeclarations`, and both MCP calls and `POST /api/confirm` refuse with `403` / `permission_denied`.
4. **No auto-execute path anywhere:**
   - The Navigator system prompt instructs Gemini to always preview with `confirm: false`.
   - **Enforced in server code:** `enforceModelToolPolicy()` in `gemini.mjs` unconditionally forces `confirm: false` on every model-initiated action tool call, even if a model attempts to pass `confirm: true`.
   - **One-time human confirmation tokens:** Each dry-run preview issues a single-use cryptographic `confirmation_id`. Only clicking **Confirm** in the browser sends `POST /api/confirm`, which executes once (`confirm: true`) and rejects replays or cancelled tokens. `public/app.js` has no automated call path to `/api/confirm`.
5. **Opt-in journal & Muad'Dib core trust rules preserved:** `MUADDIB_JOURNAL` remains off by default (`MUADDIB_JOURNAL=1` to opt in), and all downstream reads remain locked to Muad'Dib's frozen 19-tool `observe` allowlist and recursive coordinate/identity sanitization. See [SECURITY.md](../../SECURITY.md) and [V2-ACTIONS.md](../../docs/V2-ACTIONS.md).

---

## Tests

Run the Console test suite (tests the live stdio MCP bridge against `../../dist/index.js --mock`, actions hidden when `MUADDIB_ACTIONS` is off, server-side `confirm: false` enforcement, Confirm/Cancel & replay gating, sequential multi-step confirm flow, localhost-only binding, and static UI no-auto-execute verification):

```bash
npm test
```
