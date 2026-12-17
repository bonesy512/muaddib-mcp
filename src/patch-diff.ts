import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTION_ALLOWLIST } from "./actions-downstream.js";
import {
  DOWNSTREAM_ALLOWLIST,
  DownstreamClient,
  type DownstreamCaller,
  type DownstreamMcpTool,
  assertAllowedDownstreamTool,
  mapDownstreamError,
  resolveGhostProtocolPath,
  resolveProgramName,
} from "./downstream.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_OFFICIAL_SNAPSHOT_PATH = path.join(
  PACKAGE_ROOT,
  "docs",
  "official-tools.md",
);

export const MANUAL_SNAPSHOT_UPDATE_COMMAND =
  "node scripts/update-official-snapshot.mjs --write";

export interface SnapshotPropertySignature {
  type: string | null;
  enum_values?: string[];
  items_type?: string | null;
}

export interface SnapshotSchemaSignature {
  properties: Record<string, SnapshotPropertySignature>;
  required: string[];
}

export interface OfficialToolSnapshotEntry {
  name: string;
  scope: string;
  group: string | null;
  wallet_when: boolean;
  mutates_ui_warning: boolean;
  schema: SnapshotSchemaSignature;
}

export interface OfficialInventorySnapshot {
  snapshot_path: string;
  snapshot_date: string | null;
  total_tools: number;
  tools: Map<string, OfficialToolSnapshotEntry>;
}

export interface DownstreamInventoryEntry {
  name: string;
  scope: string | null;
  group: string | null;
  has_group: boolean;
  wallet_when: boolean | null;
  schema: SnapshotSchemaSignature | null;
  source: "available_commands" | "mcp_list_tools" | "both";
}

export interface DiffAddedTool {
  name: string;
  scope: string;
  group: string | null;
  source: "available_commands" | "mcp_list_tools" | "both";
}

export interface DiffRemovedTool {
  name: string;
  snapshot_scope: string;
  allowlisted: boolean;
  action_allowlisted: boolean;
}

export interface DiffScopeMove {
  name: string;
  from_scope: string;
  to_scope: string;
  allowlisted: boolean;
  action_allowlisted: boolean;
}

export interface DiffChangedTool {
  name: string;
  scope: string;
  changes: string[];
  allowlisted: boolean;
  action_allowlisted: boolean;
}

export interface InventoryDiffReport {
  ok: boolean;
  mode: "mock" | "live";
  connect_error: string | null;
  snapshot_path: string;
  snapshot_date: string | null;
  snapshot_tool_count: number;
  downstream_tool_count: number;
  sources_used: Array<"available_commands" | "mcp_list_tools">;
  compared_mcp_meta: boolean;
  drift_detected: boolean;
  summary: {
    added: number;
    removed: number;
    scope_moves: number;
    changed: number;
    allowlist_impacted: number;
    action_allowlist_impacted: number;
  };
  added: DiffAddedTool[];
  removed: DiffRemovedTool[];
  scope_moves: DiffScopeMove[];
  changed: DiffChangedTool[];
  manual_update_command: string;
}

export interface ValidateDiffOptions {
  mock?: boolean;
  snapshotPath?: string;
  snapshotMarkdown?: string;
  downstream?: DownstreamCaller;
  binaryPath?: string;
  program?: string;
  env?: NodeJS.ProcessEnv;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function normalizeSchemaType(rawType: unknown): string | null {
  if (typeof rawType === "string" && rawType.trim().length > 0) {
    return rawType.trim();
  }
  if (Array.isArray(rawType)) {
    const parts = rawType
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .map((t) => t.trim())
      .sort();
    return parts.length > 0 ? parts.join("|") : null;
  }
  return null;
}

export function extractSchemaSignature(
  rawSchema: unknown,
): SnapshotSchemaSignature {
  const rec = asRecord(rawSchema);
  if (!rec) {
    return { properties: {}, required: [] };
  }

  const properties: Record<string, SnapshotPropertySignature> = {};
  const rawProps = asRecord(rec.properties);
  if (rawProps) {
    for (const key of Object.keys(rawProps).sort()) {
      const propRec = asRecord(rawProps[key]);
      if (!propRec) {
        properties[key] = { type: null };
        continue;
      }
      const sig: SnapshotPropertySignature = {
        type: normalizeSchemaType(propRec.type),
      };
      if (Array.isArray(propRec.enum) && propRec.enum.length > 0) {
        sig.enum_values = propRec.enum.map((v) => String(v)).sort();
      }
      const itemsRec = asRecord(propRec.items);
      if (itemsRec) {
        sig.items_type = normalizeSchemaType(itemsRec.type);
      }
      properties[key] = sig;
    }
  }

  const required = Array.isArray(rec.required)
    ? [
        ...new Set(
          rec.required.filter(
            (r): r is string => typeof r === "string" && r.length > 0,
          ),
        ),
      ].sort()
    : [];

  return { properties, required };
}

/**
 * Parses `docs/official-tools.md` into a structured tool snapshot containing
 * every documented tool's scope, group, conditional wallet status, and
 * normalized JSON input schema signature.
 */
export function parseOfficialToolsSnapshot(
  markdown: string,
  snapshotPath = DEFAULT_OFFICIAL_SNAPSHOT_PATH,
): OfficialInventorySnapshot {
  const lines = markdown.split(/\r?\n/);
  const dateMatch = /on (\d{4}-\d{2}-\d{2})\./.exec(markdown.slice(0, 600));
  const snapshotDate = dateMatch ? dateMatch[1] : null;

  const tools = new Map<string, OfficialToolSnapshotEntry>();
  let currentScopeHeading = "unknown";

  for (let i = 0; i < lines.length; i++) {
    const scopeHeadingMatch = /^### Scope: `([^`]+)`/.exec(lines[i]);
    if (scopeHeadingMatch) {
      currentScopeHeading = scopeHeadingMatch[1];
      continue;
    }

    const toolMatch = /^#### `([^`]+)`\s*$/.exec(lines[i]);
    if (!toolMatch) continue;
    const name = toolMatch[1];

    let scope = currentScopeHeading;
    let group: string | null = null;
    let walletWhen = false;
    let mutatesUiWarning = false;
    let schema: SnapshotSchemaSignature = { properties: {}, required: [] };

    let j = i + 1;
    while (j < lines.length) {
      const line = lines[j];
      if (/^#### `[^`]+`\s*$/.test(line) || /^### Scope: `[^`]+`/.test(line)) {
        break;
      }

      if (line.startsWith("**Scope:**")) {
        const sMatch = /\*\*Scope:\*\* `([^`]+)`/.exec(line);
        if (sMatch) scope = sMatch[1];
        const gMatch = /\*\*Group:\*\* `([^`]+)`/.exec(line);
        if (gMatch) group = gMatch[1];
        if (/\*\*Conditional Wallet:\*\*/i.test(line)) walletWhen = true;
        if (/Mutates UI\/tutorial state/i.test(line)) mutatesUiWarning = true;
      }

      if (line.trim() === "**Input Schema:**") {
        let k = j + 1;
        while (k < lines.length && lines[k].trim() === "") k++;
        if (k < lines.length && lines[k].trim().startsWith("```json")) {
          const jsonLines: string[] = [];
          k++;
          while (k < lines.length && lines[k].trim() !== "```") {
            jsonLines.push(lines[k]);
            k++;
          }
          try {
            const parsed = JSON.parse(jsonLines.join("\n")) as unknown;
            schema = extractSchemaSignature(parsed);
          } catch {
            // Keep empty schema signature if a fenced block cannot be parsed.
          }
          j = k;
        }
      }
      j++;
    }

    tools.set(name, {
      name,
      scope,
      group,
      wallet_when: walletWhen,
      mutates_ui_warning: mutatesUiWarning,
      schema,
    });
    i = j - 1;
  }

  return {
    snapshot_path: snapshotPath,
    snapshot_date: snapshotDate,
    total_tools: tools.size,
    tools,
  };
}

interface ParsedCommandRow {
  name: string;
  scope: string | null;
  group: string | null;
  has_group: boolean;
  wallet_when: boolean;
}

function parseCommandRow(
  raw: unknown,
  fallbackName?: string,
): ParsedCommandRow | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const rawName =
    typeof rec.command === "string" && rec.command.trim().length > 0
      ? rec.command.trim()
      : typeof rec.name === "string" && rec.name.trim().length > 0
        ? rec.name.trim()
        : fallbackName?.trim();
  if (!rawName) return null;

  const scope =
    typeof rec.scope === "string" && rec.scope.trim().length > 0
      ? rec.scope.trim()
      : null;
  const hasGroup = typeof rec.group === "string" && rec.group.trim().length > 0;
  const group = hasGroup ? (rec.group as string).trim() : null;
  const walletWhen = Boolean(
    rec.wallet_when &&
      (typeof rec.wallet_when === "boolean"
        ? rec.wallet_when
        : typeof rec.wallet_when === "string"
          ? rec.wallet_when.trim().length > 0
          : Array.isArray(rec.wallet_when)
            ? rec.wallet_when.length > 0
            : true),
  );

  return {
    name: rawName,
    scope,
    group,
    has_group: hasGroup,
    wallet_when: walletWhen,
  };
}

/**
 * Defensively parses `available_commands({ only_available: false })` payloads
 * across array (`{ commands: [...] }`, `{ available: [...], unavailable: [...] }`,
 * bare array) and keyed-object (`{ commands: { <name>: { scope, ... } } }`) shapes.
 */
export function parseAvailableCommandsInventory(
  payload: unknown,
): Map<string, ParsedCommandRow> {
  const map = new Map<string, ParsedCommandRow>();

  const ingestArray = (arr: unknown[]) => {
    for (const item of arr) {
      const parsed = parseCommandRow(item);
      if (parsed) map.set(parsed.name, parsed);
    }
  };

  if (Array.isArray(payload)) {
    ingestArray(payload);
    return map;
  }

  const rec = asRecord(payload);
  if (!rec) return map;

  if (Array.isArray(rec.commands)) {
    ingestArray(rec.commands);
  } else {
    const cmdMap = asRecord(rec.commands);
    if (cmdMap) {
      for (const [key, value] of Object.entries(cmdMap)) {
        const parsed = parseCommandRow(value, key);
        if (parsed) map.set(parsed.name, parsed);
      }
    }
  }

  if (Array.isArray(rec.available)) {
    ingestArray(rec.available);
  }
  if (Array.isArray(rec.unavailable)) {
    ingestArray(rec.unavailable);
  }

  return map;
}

export function mergeDownstreamInventory(
  commandsMap: Map<string, ParsedCommandRow>,
  mcpTools: readonly DownstreamMcpTool[] | null,
): {
  entries: Map<string, DownstreamInventoryEntry>;
  sourcesUsed: Array<"available_commands" | "mcp_list_tools">;
  comparedMcpMeta: boolean;
} {
  const entries = new Map<string, DownstreamInventoryEntry>();
  const sourcesUsed: Array<"available_commands" | "mcp_list_tools"> = [];

  if (commandsMap.size > 0) {
    sourcesUsed.push("available_commands");
    for (const [name, row] of commandsMap.entries()) {
      entries.set(name, {
        name,
        scope: row.scope,
        group: row.group,
        has_group: row.has_group,
        wallet_when: row.wallet_when,
        schema: null,
        source: "available_commands",
      });
    }
  }

  const hasMcpTools = Array.isArray(mcpTools) && mcpTools.length > 0;
  if (hasMcpTools) {
    sourcesUsed.push("mcp_list_tools");
    for (const tool of mcpTools) {
      const schema = tool.inputSchema
        ? extractSchemaSignature(tool.inputSchema)
        : null;
      const existing = entries.get(tool.name);
      if (existing) {
        existing.schema = schema;
        existing.source = "both";
      } else {
        entries.set(tool.name, {
          name: tool.name,
          // When available_commands was queried too, an MCP tool outside it is mcp-meta.
          scope: commandsMap.size > 0 ? "mcp-meta" : null,
          group: null,
          has_group: false,
          wallet_when: null,
          schema,
          source: "mcp_list_tools",
        });
      }
    }
  }

  return {
    entries,
    sourcesUsed,
    comparedMcpMeta: hasMcpTools,
  };
}

function diffSchemas(
  snapshot: SnapshotSchemaSignature,
  live: SnapshotSchemaSignature,
): string[] {
  const changes: string[] = [];
  const snapProps = Object.keys(snapshot.properties).sort();
  const liveProps = Object.keys(live.properties).sort();
  const snapPropSet = new Set(snapProps);
  const livePropSet = new Set(liveProps);

  const addedProps = liveProps.filter((p) => !snapPropSet.has(p));
  const removedProps = snapProps.filter((p) => !livePropSet.has(p));
  if (addedProps.length > 0) {
    changes.push(`added input parameter(s): ${addedProps.join(", ")}`);
  }
  if (removedProps.length > 0) {
    changes.push(`removed input parameter(s): ${removedProps.join(", ")}`);
  }

  const snapReqSet = new Set(snapshot.required);
  const liveReqSet = new Set(live.required);
  const addedReq = live.required.filter((r) => !snapReqSet.has(r));
  const removedReq = snapshot.required.filter((r) => !liveReqSet.has(r));
  if (addedReq.length > 0) {
    changes.push(`newly required parameter(s): ${addedReq.join(", ")}`);
  }
  if (removedReq.length > 0) {
    changes.push(`no longer required parameter(s): ${removedReq.join(", ")}`);
  }

  for (const prop of snapProps) {
    if (!livePropSet.has(prop)) continue;
    const s = snapshot.properties[prop];
    const l = live.properties[prop];
    if (s.type !== l.type) {
      changes.push(
        `parameter "${prop}" type changed: ${s.type ?? "any"} -> ${l.type ?? "any"}`,
      );
    }
    const sEnum = (s.enum_values ?? []).join("|");
    const lEnum = (l.enum_values ?? []).join("|");
    if (sEnum !== lEnum) {
      changes.push(
        `parameter "${prop}" enum changed: [${sEnum || "none"}] -> [${lEnum || "none"}]`,
      );
    }
    if ((s.items_type ?? null) !== (l.items_type ?? null)) {
      changes.push(
        `parameter "${prop}" items type changed: ${s.items_type ?? "any"} -> ${l.items_type ?? "any"}`,
      );
    }
  }

  return changes;
}

/**
 * Pure, deterministic diff between the `docs/official-tools.md` snapshot and
 * a downstream tool inventory.
 */
export function diffOfficialInventories(
  snapshot: OfficialInventorySnapshot,
  downstream: Map<string, DownstreamInventoryEntry>,
  meta: {
    mode: "mock" | "live";
    sourcesUsed: Array<"available_commands" | "mcp_list_tools">;
    comparedMcpMeta: boolean;
  },
): InventoryDiffReport {
  const readAllowlistSet = new Set<string>(DOWNSTREAM_ALLOWLIST);
  const actionAllowlistSet = new Set<string>(ACTION_ALLOWLIST);

  const added: DiffAddedTool[] = [];
  const removed: DiffRemovedTool[] = [];
  const scopeMoves: DiffScopeMove[] = [];
  const changed: DiffChangedTool[] = [];

  // 1. Check for added tools, scope moves, and metadata/schema changes.
  for (const name of [...downstream.keys()].sort()) {
    const live = downstream.get(name)!;
    const snap = snapshot.tools.get(name);
    if (!snap) {
      added.push({
        name,
        scope: live.scope ?? "unknown",
        group: live.group,
        source: live.source,
      });
      continue;
    }

    const allowlisted = readAllowlistSet.has(name);
    const actionAllowlisted = actionAllowlistSet.has(name);

    if (live.scope && live.scope !== snap.scope) {
      scopeMoves.push({
        name,
        from_scope: snap.scope,
        to_scope: live.scope,
        allowlisted,
        action_allowlisted: actionAllowlisted,
      });
    }

    const toolChanges: string[] = [];
    if (live.has_group && snap.group !== null && live.group !== snap.group) {
      toolChanges.push(`group changed: ${snap.group} -> ${live.group}`);
    }
    if (live.wallet_when !== null && live.wallet_when !== snap.wallet_when) {
      toolChanges.push(
        `wallet_when changed: ${String(snap.wallet_when)} -> ${String(live.wallet_when)}`,
      );
    }
    if (live.schema) {
      toolChanges.push(...diffSchemas(snap.schema, live.schema));
    }

    if (toolChanges.length > 0) {
      changed.push({
        name,
        scope: live.scope ?? snap.scope,
        changes: toolChanges,
        allowlisted,
        action_allowlisted: actionAllowlisted,
      });
    }
  }

  // 2. Check for removed tools (skip mcp-meta when MCP listTools wasn't queried).
  for (const name of [...snapshot.tools.keys()].sort()) {
    const snap = snapshot.tools.get(name)!;
    if (!meta.comparedMcpMeta && snap.scope === "mcp-meta") {
      continue;
    }
    if (!downstream.has(name)) {
      removed.push({
        name,
        snapshot_scope: snap.scope,
        allowlisted: readAllowlistSet.has(name),
        action_allowlisted: actionAllowlistSet.has(name),
      });
    }
  }

  const allowlistImpacted = new Set<string>();
  const actionAllowlistImpacted = new Set<string>();
  for (const r of removed) {
    if (r.allowlisted) allowlistImpacted.add(r.name);
    if (r.action_allowlisted) actionAllowlistImpacted.add(r.name);
  }
  for (const m of scopeMoves) {
    if (m.allowlisted) allowlistImpacted.add(m.name);
    if (m.action_allowlisted) actionAllowlistImpacted.add(m.name);
  }
  for (const c of changed) {
    if (c.allowlisted) allowlistImpacted.add(c.name);
    if (c.action_allowlisted) actionAllowlistImpacted.add(c.name);
  }

  const driftDetected =
    added.length > 0 ||
    removed.length > 0 ||
    scopeMoves.length > 0 ||
    changed.length > 0;

  return {
    ok: !driftDetected,
    mode: meta.mode,
    connect_error: null,
    snapshot_path: snapshot.snapshot_path,
    snapshot_date: snapshot.snapshot_date,
    snapshot_tool_count: snapshot.total_tools,
    downstream_tool_count: downstream.size,
    sources_used: meta.sourcesUsed,
    compared_mcp_meta: meta.comparedMcpMeta,
    drift_detected: driftDetected,
    summary: {
      added: added.length,
      removed: removed.length,
      scope_moves: scopeMoves.length,
      changed: changed.length,
      allowlist_impacted: allowlistImpacted.size,
      action_allowlist_impacted: actionAllowlistImpacted.size,
    },
    added,
    removed,
    scope_moves: scopeMoves,
    changed,
    manual_update_command: MANUAL_SNAPSHOT_UPDATE_COMMAND,
  };
}

function buildMockMatchingInventory(
  snapshot: OfficialInventorySnapshot,
): {
  entries: Map<string, DownstreamInventoryEntry>;
  sourcesUsed: Array<"available_commands" | "mcp_list_tools">;
  comparedMcpMeta: boolean;
} {
  const entries = new Map<string, DownstreamInventoryEntry>();
  for (const [name, entry] of snapshot.tools.entries()) {
    const isMeta = entry.scope === "mcp-meta";
    entries.set(name, {
      name,
      scope: entry.scope,
      group: entry.group,
      has_group: entry.group !== null,
      wallet_when: isMeta ? null : entry.wallet_when,
      schema: entry.schema,
      source: isMeta ? "mcp_list_tools" : "both",
    });
  }
  return {
    entries,
    sourcesUsed: ["available_commands", "mcp_list_tools"],
    comparedMcpMeta: true,
  };
}

/**
 * Patch-day inventory diff adapter (`validate --diff`).
 *
 * Strictly read-only: calls only allowlisted `available_commands({ only_available: false })`
 * and MCP `tools/list`, compares against `docs/official-tools.md`, and NEVER
 * modifies `docs/official-tools.md` automatically.
 */
export async function runValidateDiff(
  options: ValidateDiffOptions = {},
): Promise<InventoryDiffReport> {
  const mode: "mock" | "live" = options.mock ? "mock" : "live";
  const snapshotPath = options.snapshotPath ?? DEFAULT_OFFICIAL_SNAPSHOT_PATH;

  let snapshot: OfficialInventorySnapshot;
  try {
    const md =
      options.snapshotMarkdown ?? fs.readFileSync(snapshotPath, "utf8");
    snapshot = parseOfficialToolsSnapshot(md, snapshotPath);
  } catch (e) {
    return {
      ok: false,
      mode,
      connect_error: `Failed to read official snapshot (${snapshotPath}): ${e instanceof Error ? e.message : String(e)}`,
      snapshot_path: snapshotPath,
      snapshot_date: null,
      snapshot_tool_count: 0,
      downstream_tool_count: 0,
      sources_used: [],
      compared_mcp_meta: false,
      drift_detected: false,
      summary: {
        added: 0,
        removed: 0,
        scope_moves: 0,
        changed: 0,
        allowlist_impacted: 0,
        action_allowlist_impacted: 0,
      },
      added: [],
      removed: [],
      scope_moves: [],
      changed: [],
      manual_update_command: MANUAL_SNAPSHOT_UPDATE_COMMAND,
    };
  }

  if (options.mock && !options.downstream) {
    const mockInv = buildMockMatchingInventory(snapshot);
    return diffOfficialInventories(snapshot, mockInv.entries, {
      mode: "mock",
      sourcesUsed: mockInv.sourcesUsed,
      comparedMcpMeta: mockInv.comparedMcpMeta,
    });
  }

  const ownsClient = !options.downstream;
  const downstream: DownstreamCaller =
    options.downstream ??
    new DownstreamClient({
      command: resolveGhostProtocolPath(options.binaryPath),
      program: resolveProgramName(options.program, options.env),
    });

  try {
    await downstream.connect();

    // Enforce the read-only allowlist explicitly before calling available_commands.
    assertAllowedDownstreamTool("available_commands");
    const rawAvailable = await downstream.callTool("available_commands", {
      only_available: false,
    });
    const commandsMap = parseAvailableCommandsInventory(rawAvailable);

    let mcpTools: DownstreamMcpTool[] | null = null;
    if (typeof downstream.listTools === "function") {
      try {
        mcpTools = await downstream.listTools();
      } catch {
        // If MCP listTools is unsupported or fails independently, still diff available_commands.
        mcpTools = null;
      }
    }

    const merged = mergeDownstreamInventory(commandsMap, mcpTools);
    if (merged.entries.size === 0) {
      return {
        ok: false,
        mode,
        connect_error:
          "Downstream returned an empty tool inventory from available_commands and listTools.",
        snapshot_path: snapshotPath,
        snapshot_date: snapshot.snapshot_date,
        snapshot_tool_count: snapshot.total_tools,
        downstream_tool_count: 0,
        sources_used: merged.sourcesUsed,
        compared_mcp_meta: merged.comparedMcpMeta,
        drift_detected: false,
        summary: {
          added: 0,
          removed: 0,
          scope_moves: 0,
          changed: 0,
          allowlist_impacted: 0,
          action_allowlist_impacted: 0,
        },
        added: [],
        removed: [],
        scope_moves: [],
        changed: [],
        manual_update_command: MANUAL_SNAPSHOT_UPDATE_COMMAND,
      };
    }

    return diffOfficialInventories(snapshot, merged.entries, {
      mode,
      sourcesUsed: merged.sourcesUsed,
      comparedMcpMeta: merged.comparedMcpMeta,
    });
  } catch (e) {
    const mapped = mapDownstreamError(
      e,
      "Failed to collect downstream tool inventory",
    );
    return {
      ok: false,
      mode,
      connect_error: `${mapped.code}: ${mapped.message}`,
      snapshot_path: snapshotPath,
      snapshot_date: snapshot.snapshot_date,
      snapshot_tool_count: snapshot.total_tools,
      downstream_tool_count: 0,
      sources_used: [],
      compared_mcp_meta: false,
      drift_detected: false,
      summary: {
        added: 0,
        removed: 0,
        scope_moves: 0,
        changed: 0,
        allowlist_impacted: 0,
        action_allowlist_impacted: 0,
      },
      added: [],
      removed: [],
      scope_moves: [],
      changed: [],
      manual_update_command: MANUAL_SNAPSHOT_UPDATE_COMMAND,
    };
  } finally {
    if (ownsClient) {
      await downstream.close?.();
    }
  }
}

export function formatInventoryDiffReport(report: InventoryDiffReport): string {
  const lines: string[] = [
    `Muad'Dib Validate --diff — Patch-Day Inventory Check (mode: ${report.mode})`,
    "================================================================",
    `Snapshot:   ${report.snapshot_tool_count} tools (dated ${report.snapshot_date ?? "unknown"})`,
    `Downstream: ${report.downstream_tool_count} tools (sources: ${report.sources_used.join(", ") || "none"})`,
    "",
  ];

  if (report.connect_error) {
    lines.push(`[FAIL] Inventory collection failed: ${report.connect_error}`);
    lines.push("");
    lines.push("Patch-Day Diff FAILED: could not inspect downstream inventory.");
    return lines.join("\n");
  }

  if (!report.drift_detected) {
    lines.push("[PASS] Zero tool inventory drift against docs/official-tools.md.");
    lines.push(
      `       0 added, 0 removed, 0 scope moves, 0 changed (${report.compared_mcp_meta ? "game + mcp-meta scopes" : "game scopes via available_commands"}).`,
    );
    return lines.join("\n");
  }

  if (report.scope_moves.length > 0) {
    lines.push(`Scope Moves (${report.scope_moves.length}):`);
    for (const m of report.scope_moves) {
      const tag = m.allowlisted
        ? " [READ-ALLOWLIST IMPACT]"
        : m.action_allowlisted
          ? " [ACTION-ALLOWLIST IMPACT]"
          : "";
      lines.push(`  [MOVE] ${m.name}: ${m.from_scope} -> ${m.to_scope}${tag}`);
    }
    lines.push("");
  }

  if (report.removed.length > 0) {
    lines.push(`Removed Tools (${report.removed.length}):`);
    for (const r of report.removed) {
      const tag = r.allowlisted
        ? " [READ-ALLOWLIST IMPACT]"
        : r.action_allowlisted
          ? " [ACTION-ALLOWLIST IMPACT]"
          : "";
      lines.push(`  [REMOVED] ${r.name} (was scope: ${r.snapshot_scope})${tag}`);
    }
    lines.push("");
  }

  if (report.added.length > 0) {
    lines.push(`Added Tools (${report.added.length}):`);
    for (const a of report.added) {
      const grp = a.group ? `, group: ${a.group}` : "";
      lines.push(`  [ADDED] ${a.name} (scope: ${a.scope}${grp})`);
    }
    lines.push("");
  }

  if (report.changed.length > 0) {
    lines.push(`Changed Tools (${report.changed.length}):`);
    for (const c of report.changed) {
      const tag = c.allowlisted
        ? " [READ-ALLOWLIST IMPACT]"
        : c.action_allowlisted
          ? " [ACTION-ALLOWLIST IMPACT]"
          : "";
      lines.push(`  [CHANGED] ${c.name} (scope: ${c.scope})${tag}`);
      for (const ch of c.changes) {
        lines.push(`            - ${ch}`);
      }
    }
    lines.push("");
  }

  lines.push(
    `Patch-Day Drift DETECTED: ${report.summary.added} added, ${report.summary.removed} removed, ${report.summary.scope_moves} scope move(s), ${report.summary.changed} changed (${report.summary.allowlist_impacted} read-allowlist, ${report.summary.action_allowlist_impacted} action-allowlist impacted).`,
  );
  lines.push("");
  lines.push("Manual Snapshot Update (never automatic):");
  lines.push("  1. Review any allowlist impacts above and adjust src/downstream.ts / src/bridge.ts if needed.");
  lines.push(`  2. To manually refresh docs/official-tools.md from live downstream, run:`);
  lines.push(`     ${report.manual_update_command}`);
  lines.push("  3. Review git diff docs/official-tools.md and run: npm run preflight");

  return lines.join("\n");
}
