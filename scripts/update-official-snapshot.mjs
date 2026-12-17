#!/usr/bin/env node
/**
 * Manual-only patch-day snapshot updater for `docs/official-tools.md`.
 *
 * NEVER invoked automatically by `validate`, `preflight`, or CI.
 * Strictly read-only downstream: calls only allowlisted
 * `available_commands({ only_available: false })` and MCP `tools/list`.
 *
 * Usage:
 *   # Dry-run preview (default, writes nothing):
 *   node scripts/update-official-snapshot.mjs
 *
 *   # Manual write after reviewing `node dist/index.js validate --diff`:
 *   node scripts/update-official-snapshot.mjs --write
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SNAPSHOT_PATH = path.join(REPO_ROOT, "docs", "official-tools.md");
const DIST_DOWNSTREAM = path.join(REPO_ROOT, "dist", "downstream.js");
const DIST_PATCH_DIFF = path.join(REPO_ROOT, "dist", "patch-diff.js");

const args = process.argv.slice(2);
const shouldWrite = args.includes("--write");

if (!fs.existsSync(DIST_DOWNSTREAM) || !fs.existsSync(DIST_PATCH_DIFF)) {
  console.error("Build output missing. Run `npm run build` first.");
  process.exit(1);
}

const {
  DownstreamClient,
  assertAllowedDownstreamTool,
  resolveGhostProtocolPath,
  resolveProgramName,
} = await import(`file://${DIST_DOWNSTREAM.replace(/\\/g, "/")}`);

const {
  diffOfficialInventories,
  formatInventoryDiffReport,
  mergeDownstreamInventory,
  parseAvailableCommandsInventory,
  parseOfficialToolsSnapshot,
} = await import(`file://${DIST_PATCH_DIFF.replace(/\\/g, "/")}`);

const SCOPE_ORDER = [
  "observe",
  "nav",
  "ship",
  "cargo",
  "industry",
  "character",
  "build",
  "combat",
  "fleet",
  "social",
  "wallet",
  "ui",
  "player",
  "mcp-meta",
];

function renderInventoryMarkdown(existingMarkdown, existingSnapshot, commandsMap, mcpTools) {
  const marker = "## Full Tool Inventory by Scope";
  const markerIdx = existingMarkdown.indexOf(marker);
  if (markerIdx === -1) {
    throw new Error(`Could not locate "${marker}" section in docs/official-tools.md.`);
  }

  const mcpByName = new Map();
  for (const t of mcpTools ?? []) {
    mcpByName.set(t.name, t);
  }

  const byScope = new Map();
  const addEntry = (scope, entry) => {
    const list = byScope.get(scope) ?? [];
    list.push(entry);
    byScope.set(scope, list);
  };

  for (const [name, row] of commandsMap.entries()) {
    const mcp = mcpByName.get(name);
    const prev = existingSnapshot.tools.get(name);
    addEntry(row.scope ?? "unknown", {
      name,
      scope: row.scope ?? "unknown",
      group: row.group,
      wallet_when: row.wallet_when,
      mutates_ui_warning: prev?.mutates_ui_warning ?? false,
      description: mcp?.description ?? "",
      inputSchema: mcp?.inputSchema ?? { type: "object", properties: {} },
    });
  }

  for (const t of mcpTools ?? []) {
    if (!commandsMap.has(t.name)) {
      addEntry("mcp-meta", {
        name: t.name,
        scope: "mcp-meta",
        group: null,
        wallet_when: false,
        mutates_ui_warning: false,
        description: t.description ?? "",
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      });
    }
  }

  const orderedScopes = [
    ...SCOPE_ORDER.filter((s) => byScope.has(s)),
    ...[...byScope.keys()].filter((s) => !SCOPE_ORDER.includes(s)).sort(),
  ];

  const today = new Date().toISOString().slice(0, 10);
  const header = existingMarkdown
    .slice(0, markerIdx)
    .replace(/on \d{4}-\d{2}-\d{2}\./, `on ${today}.`);

  const sections = [marker, ""];
  for (const scope of orderedScopes) {
    const list = (byScope.get(scope) ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    sections.push(`### Scope: \`${scope}\` (${list.length} tools)`, "");
    for (const item of list) {
      sections.push(`#### \`${item.name}\``, "");
      const meta = [`**Scope:** \`${item.scope}\``];
      if (item.group) meta.push(`**Group:** \`${item.group}\``);
      if (item.mutates_ui_warning) {
        meta.push("**Warning:** Mutates UI/tutorial state despite `observe` scope");
      }
      if (item.wallet_when) {
        meta.push("**Conditional Wallet:** Requires `wallet` for on-chain smart structures");
      }
      sections.push(meta.join(" | "), "");
      if (item.description) {
        sections.push(item.description.trim(), "");
      }
      sections.push("**Input Schema:**", "");
      sections.push("```json");
      sections.push(JSON.stringify(item.inputSchema, null, 2));
      sections.push("```", "");
    }
  }

  return `${header}${sections.join("\n").trimEnd()}\n`;
}

const existingMd = fs.readFileSync(SNAPSHOT_PATH, "utf8");
const snapshot = parseOfficialToolsSnapshot(existingMd, SNAPSHOT_PATH);

const client = new DownstreamClient({
  command: resolveGhostProtocolPath(),
  program: resolveProgramName(),
});

try {
  await client.connect();
  assertAllowedDownstreamTool("available_commands");
  const rawAvailable = await client.callTool("available_commands", {
    only_available: false,
  });
  const commandsMap = parseAvailableCommandsInventory(rawAvailable);
  let mcpTools = null;
  try {
    mcpTools = await client.listTools();
  } catch {
    mcpTools = null;
  }

  const merged = mergeDownstreamInventory(commandsMap, mcpTools);
  const report = diffOfficialInventories(snapshot, merged.entries, {
    mode: "live",
    sourcesUsed: merged.sourcesUsed,
    comparedMcpMeta: merged.comparedMcpMeta,
  });

  console.log(formatInventoryDiffReport(report));
  console.log("");

  if (!shouldWrite) {
    console.log(
      "Dry-run only — docs/official-tools.md was NOT modified. Pass --write to apply this manual snapshot update.",
    );
    process.exit(report.ok ? 0 : 1);
  }

  const updated = renderInventoryMarkdown(existingMd, snapshot, commandsMap, mcpTools);
  fs.writeFileSync(SNAPSHOT_PATH, updated, "utf8");
  console.log(
    `Updated ${SNAPSHOT_PATH} (${merged.entries.size} tools). Review \`git diff docs/official-tools.md\` and run \`npm run preflight\`.`,
  );
  process.exit(0);
} finally {
  await client.close();
}
