# Contributing to Ghost Protocol MCP

Thanks for helping build a trustworthy, local-only, read-first MCP layer for EVE Frontier. Before opening a pull request, please read the trust rules below—they are enforced in code and tests and are non-negotiable.

## Local Setup & Tests

Requires **Node.js 20+**.

```bash
npm install
npm run build
npm test
```

`npm test` runs the `node:test` suite in `src/tools.test.ts` via `tsx`. All downstream Ghost Protocol interactions are mocked in memory using `@modelcontextprotocol/sdk`'s `InMemoryTransport`, so the full suite runs offline in under a second without EVE Frontier installed.

## Developing Without the Game (`--mock` Mode)

You can run the MCP server against deterministic fixture data without EVE Frontier running:

```bash
npm run dev -- --mock
# or against the compiled output:
node dist/index.js --mock
```

In `--mock` mode, `MockBridge` serves static fixtures for all thirteen read-only tools (the six v1 tools, `get_status`, `plan_craft`, `plan_session`, `safe_to_log_off`, `advise`, `compare_materials`, and `plan_route`) and never spawns `ghostprotocol.exe`. You can also test the CLI helpers locally with `node dist/index.js setup`, `node dist/index.js setup --client vscode`, `node dist/index.js doctor`, `node dist/index.js watch --mock`, and `node dist/index.js journal --off`, or point your MCP client at `["/path/to/ghost-protocol-mcp/dist/index.js", "--mock"]` to test prompts and schema changes offline.

## Non-Negotiable Trust Rules

Contributors must preserve every invariant below:

1. **Allowlist additions require justification and tests:** Every downstream call must pass through the 19-tool `DOWNSTREAM_ALLOWLIST` in `src/downstream.ts`. Adding a tool to the allowlist requires written justification in the PR proving the tool is strictly read-only (`observe` scope, does not mutate UI/tutorial state or open game windows, and does not expose wallet, identity, or other-player data) plus unit test coverage in `src/tools.test.ts`.
2. **No mutating or action tools without a design discussion:** Do not add action tools (flight, mining, crafting execution, fitting, cargo transfers, combat, social, build, UI mutation, or `pilot_task`) in a drive-by PR. Open a feature request issue first to align on opt-in gating, explicit per-action confirmation, and separate pairing scopes.
3. **Never log, persist, or transmit sensitive data:** Never output player names, `ship_name`, character/owner/pilot IDs, spatial positions/coordinates (`position`, `x`, `y`, `z`, `tip_x`, `tip_y`, `velocity`, `bearing`, etc.), HUD markers, or other-player data (ships, beacons, player structures, contacts, tribe/fleet rosters). All outgoing tool payloads must pass through `stripForbiddenFields` in `src/bridge.ts`.
4. **Never plan fuel as an ingredient and never fabricate readings:** Exclude `is_fuel: true` stacks from all crafting and refining plans, return `low`/`high` rock bands verbatim with uncertainty notes, and report `analyzed: 0` as unscanned without inventing numbers or yields.
5. **Local-only, zero telemetry, no wallet rails, no retry loops:** Do not add network listeners, external gateways, analytics/telemetry, payment rails, wallet-key handling, or automatic retry loops after player denial (`permission_denied`) or server-side kill-switch (`api_disabled`).
6. **No new runtime dependencies without discussion:** Keep `package.json` lean (`@modelcontextprotocol/sdk` and `zod` only unless discussed first).

## Pull Request Checklist

- [ ] `npm run build` succeeds with zero TypeScript errors.
- [ ] `npm test` passes with all existing and new tests green.
- [ ] Existing published MCP tool schemas in `src/tools.ts` are preserved (or any intentional change is documented in `CHANGELOG.md` and `README.md`).
- [ ] Any addition to `DOWNSTREAM_ALLOWLIST` is justified in the PR description and covered by allowlist/sanitization tests.
- [ ] No new dependencies were added without prior discussion.
- [ ] No secrets, pairing credentials, character names, or local absolute user paths are committed.
- [ ] Relevant docs (`README.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/`) are updated.
