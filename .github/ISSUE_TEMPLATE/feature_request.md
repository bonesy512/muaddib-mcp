---
name: Feature request
about: Propose a new read-only tool, diagnostic, or future opt-in capability
title: "[Feature]: "
labels: ["enhancement"]
---

## Problem / Use Case

Describe what you are trying to accomplish in EVE Frontier with an AI copilot and why the current tools do not cover it.

## Scope & Read-Only Analysis

Check `docs/official-tools.md` for the official Ghost Protocol scopes (`observe`, `nav`, `ship`, `cargo`, `industry`, `character`, `build`, `combat`, `fleet`, `social`, `ui`, `player`, `wallet`).

- **Which Ghost Protocol scope(s) does this need?**
- **Why is read-only (`observe`) enough—or why isn't it enough?**
- **Which downstream tool(s) would need to be added to `DOWNSTREAM_ALLOWLIST` (if any)?**

## Trust & Safety Considerations

- Does the underlying downstream data include player names, `ship_name`, coordinates/positions, HUD markers, or other players? How should our wrapper strip or exclude them?
- If this proposes any mutating action (v2+ roadmap), what explicit per-action confirmation and opt-in pairing scope should gate it? *(Note: `wallet` scope is never enabled by default.)*

## Proposed Shape / Example Output

Sketch the proposed MCP tool inputs/outputs or CLI behavior.
