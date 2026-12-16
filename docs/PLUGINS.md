# Muad'Dib Plugin API

Muad'Dib supports **opt-in**, read-only local JavaScript plugins loaded from `~/.muaddib/plugins/`. Plugins let you compose custom read-only analytics, alerts, or dashboards on top of the exact same 19-tool `observe` allowlist that built-in Muad'Dib tools use.

> **Off by default.** Muad'Dib never scans or loads `~/.muaddib/plugins/` unless you explicitly set `MUADDIB_PLUGINS=1`.

---

## Enabling Plugins

Set `MUADDIB_PLUGINS=1` in your environment or MCP client server `env` block, and place `.mjs` (or `.js` ESM) plugin files in `~/.muaddib/plugins/`:

```json
{
  "mcpServers": {
    "muaddib": {
      "command": "node",
      "args": ["/path/to/ghost-protocol-mcp/dist/index.js"],
      "env": {
        "MUADDIB_PLUGINS": "1"
      }
    }
  }
}
```

Verify plugin status and loaded counts at any time with:

```bash
node dist/index.js doctor
```

---

## Plugin Module Contract

Each `.mjs` / `.js` file in `~/.muaddib/plugins/` exports (either as `export default { ... }` or named exports `export const name = ...; export const tools = [...]`):

- `name`: plugin identifier matching `/^[a-z0-9][a-z0-9_-]{0,31}$/i`
- `tools`: array of tool definitions:
  - `name`: tool identifier matching `/^[a-z0-9][a-z0-9_-]{0,47}$/i`
  - `description`: non-empty string shown to the AI client
  - `inputSchema` *(optional)*: plain descriptor map (`"string" | "number" | "integer" | "boolean"`, or `{ type, optional?, description? }`)—no `zod` import required—or empty `{}`
  - `handler(ctx, args)`: sync or async function returning a JSON-serializable object

Each tool is registered on the MCP server under the namespaced name **`plugin_<name>_<tool>`** with **`readOnly` annotations forced** (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).

---

## Context API (`ctx`)

Your `handler(ctx, args)` receives a frozen `ctx` object exposing **only** two functions:

1. **`ctx.callDownstream(toolName, args?)`**: calls EVE Frontier's local `ghostprotocol.exe` MCP server through Muad'Dib's immutable 19-tool `DOWNSTREAM_ALLOWLIST` (`available_commands`, `get_guidance`, `get_map_info`, `get_rock_analysis`, `get_ship_stats`, `get_system_map`, `get_temperature`, `get_vitals`, `list_cargo`, `list_industry`, `list_landmarks`, `list_modules`, `list_objectives`, `list_recipes`, `list_sections`, `list_sites`, `list_targets`, `preview_recipe`, `show_info`). Any tool outside that list throws `BridgeError("permission_denied", ..., retryable: false)` before touching the transport. All returned payloads are automatically sanitized through `stripForbiddenFields`.
2. **`ctx.stripForbiddenFields(value)`**: recursive sanitizer removing `ship_name`, character/player/pilot/owner identifiers, coordinates/positions/velocities, and HUD markers. (Muad'Dib also runs `stripForbiddenFields` automatically on every plugin return value.)

---

## Security Guarantees

- **No allowlist expansion:** `DOWNSTREAM_ALLOWLIST` is frozen and enforced against an internal immutable set in [src/downstream.ts](../src/downstream.ts). Plugins cannot add mutating, wallet, or other-player tools.
- **No pairing key access:** `ctx` does not expose `DownstreamClient`, transport streams, or pairing credentials.
- **Forced read-only annotations:** Plugins cannot override MCP tool annotations; every `plugin_<name>_<tool>` is declared `readOnlyHint: true`, `destructiveHint: false`.
- **Automatic sanitization:** Every downstream response and every plugin return payload passes through `stripForbiddenFields`.
- **Per-plugin error isolation:** A syntax error, invalid export, or thrown exception in one plugin is caught, logged to stderr, and isolated—other plugins and all built-in Muad'Dib tools continue running normally. Runtime handler exceptions return `{ "error": { "code", "message", "retryable": false } }`.
- **Trust local code:** Only place plugin files in `~/.muaddib/plugins/` that you wrote or reviewed yourself. Local JS modules execute in your Node.js process once `MUADDIB_PLUGINS=1` is set.

---

## Example Plugin (`~/.muaddib/plugins/fuel-margin.mjs`)

```js
export default {
  name: "fuelwatch",
  tools: [
    {
      name: "margin",
      description:
        "Report current Fuel Bay fill percentage and whether estimated runway exceeds a target hour threshold.",
      inputSchema: {
        target_hours: {
          type: "number",
          optional: true,
          description: "Desired fuel runway in hours (default 4).",
        },
      },
      async handler(ctx, args) {
        const targetHours =
          typeof args?.target_hours === "number" && args.target_hours > 0
            ? args.target_hours
            : 4;

        const vitals = await ctx.callDownstream("get_vitals");
        const fuel = typeof vitals?.fuel === "number" ? vitals.fuel : null;
        const cap =
          typeof vitals?.fuel_capacity === "number"
            ? vitals.fuel_capacity
            : null;
        const mins =
          typeof vitals?.fuel_minutes_left === "number"
            ? vitals.fuel_minutes_left
            : null;

        const fillPercent =
          fuel !== null && cap !== null && cap > 0
            ? Math.round((fuel / cap) * 1000) / 10
            : null;
        const estimatedHours =
          mins !== null ? Math.round((mins / 60) * 10) / 10 : null;

        return ctx.stripForbiddenFields({
          target_hours: targetHours,
          fuel_fill_percent: fillPercent,
          estimated_hours_remaining: estimatedHours,
          meets_target:
            estimatedHours !== null ? estimatedHours >= targetHours : null,
          source: estimatedHours !== null ? "estimate" : "unknown",
        });
      },
    },
  ],
};
```

When `MUADDIB_PLUGINS=1` is set, this registers as **`plugin_fuelwatch_margin`** with `readOnlyHint: true`.
