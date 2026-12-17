# Muad'Dib Standalone Discord Webhook Bridge

A standalone Node.js helper (with its own `package.json`—keeping `discord.js` completely out of Muad'Dib's zero-bloat core) that forwards read-only `watch` alerts and periodic `get_briefing` daily summaries to a Discord channel webhook.

## Security & Trust Rules

- **Webhook URL via environment only:** Pass `DISCORD_WEBHOOK_URL` in your shell or local `.env` file. Never commit `.env` or paste webhook URLs into source control or issue reports.
- **Strictly read-only:** Forces `MUADDIB_ACTIONS=0` when spawning Muad'Dib; only calls `watch` and `get_briefing` over your local `observe`-only pairing.
- **Sanitized embeds:** Inherits Muad'Dib's sanitization—never sends ship names, coordinates, character IDs, or other-player data to Discord.

## Setup

1. Build the core Muad'Dib server in the repository root first:
   ```bash
   cd ../..
   npm install && npm run build
   ```
2. Install the standalone bridge dependency (`discord.js` lives only in this folder):
   ```bash
   cd examples/discord-bridge
   npm install
   ```
3. Preview the formatted Discord embed payload locally with `--dry-run` and `--mock` (no webhook or game needed):
   ```bash
   npm run dry-run
   ```
4. Set `DISCORD_WEBHOOK_URL` in your shell and run a one-shot briefing or continuous watch bridge:
   ```powershell
   $env:DISCORD_WEBHOOK_URL="https://discord.com/api/webhooks/<id>/<token>"

   # Post one daily briefing and exit:
   npm run briefing

   # Stream live watch alerts (every 15s) + post a daily briefing every 24h:
   node index.mjs --interval 15 --briefing-hours 24
   ```

## CLI Flags

- `--briefing-once`: fetches `get_briefing` once, posts one embed, and exits.
- `--interval <seconds>`: `watch` poll interval (default `15`).
- `--briefing-hours <hours>`: interval between scheduled daily briefings (default `24`).
- `--mock`: runs Muad'Dib with `--mock` fixtures without the game client.
- `--dry-run`: prints webhook embed JSON to stdout instead of calling Discord.
