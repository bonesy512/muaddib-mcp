import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ACTION_ALLOWLIST,
  ALLOWED_V2_ACTION_SCOPES,
  FORBIDDEN_V2_SCOPES,
  PERMANENTLY_BANNED_TOOLS,
  assertAllowedActionTool,
  isAllowedActionTool,
  isPermanentlyBannedTool,
} from "./actions-downstream.js";
import { BridgeError, MockBridge } from "./bridge.js";
import {
  BRIDGE_ERROR_CODES,
  DOWNSTREAM_ALLOWLIST,
  assertAllowedDownstreamTool,
  isAllowedDownstreamTool,
  mapDownstreamError,
} from "./downstream.js";
import { registerTools } from "./tools.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const DOCUMENTED_ALLOWLIST_19 = [
  "available_commands",
  "get_guidance",
  "get_map_info",
  "get_rock_analysis",
  "get_ship_stats",
  "get_system_map",
  "get_temperature",
  "get_vitals",
  "list_cargo",
  "list_industry",
  "list_landmarks",
  "list_modules",
  "list_objectives",
  "list_recipes",
  "list_sections",
  "list_sites",
  "list_targets",
  "preview_recipe",
  "show_info",
] as const;

const KNOWN_MUTATING_TOOLS = [
  "self_destruct",
  "jettison",
  "warp_to",
  "start_mining",
  "start_job",
  "answer_prompt",
  "skip_objective",
  "delete_crown",
  "sever_connection",
  "jump",
  "jump_gate",
] as const;

const EXPECTED_MUADDIB_TOOLS = [
  "get_ship_state",
  "get_system_scan",
  "get_inventory",
  "get_schemas",
  "get_objectives",
  "analyze_material",
  "get_status",
  "plan_craft",
  "plan_session",
  "safe_to_log_off",
  "advise",
  "compare_materials",
  "plan_route",
  "get_briefing",
  "track_goals",
  "risk_forecast",
  "loot_triage",
  "recipe_roi",
  "return_trip",
] as const;

const DOCUMENTED_ERROR_CODES = [
  "capability_unavailable",
  "api_disabled",
  "not_connected",
  "permission_denied",
] as const;

/**
 * Parses all `#### \`tool_name\`` entries from docs/official-tools.md along
 * with the immediately following `**Scope:** ...` metadata line.
 */
function parseOfficialInventory(markdown: string): Map<string, { scope: string; metadataLine: string }> {
  const map = new Map<string, { scope: string; metadataLine: string }>();
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const headingMatch = /^#### `([^`]+)`\s*$/.exec(lines[i]);
    if (!headingMatch) continue;
    const toolName = headingMatch[1];

    let metadataLine = "";
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
      if (lines[j].startsWith("**Scope:**")) {
        metadataLine = lines[j];
        break;
      }
    }
    const scopeMatch = /\*\*Scope:\*\* `([^`]+)`/.exec(metadataLine);
    map.set(toolName, {
      scope: scopeMatch ? scopeMatch[1] : "unknown",
      metadataLine,
    });
  }

  return map;
}

describe("Muad'Dib trust & contract conformance", () => {
  it("DOWNSTREAM_ALLOWLIST is exactly the documented 19 read-only tools (code and docs in sync)", () => {
    assert.equal(DOWNSTREAM_ALLOWLIST.length, 19);
    assert.equal(new Set(DOWNSTREAM_ALLOWLIST).size, 19, "Allowlist must contain no duplicates");
    assert.deepEqual(
      [...DOWNSTREAM_ALLOWLIST].sort(),
      [...DOCUMENTED_ALLOWLIST_19].sort(),
    );

    // Cross-check docs/ARCHITECTURE.md mentions every allowlisted tool verbatim
    const archDoc = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "ARCHITECTURE.md"),
      "utf8",
    );
    for (const tool of DOWNSTREAM_ALLOWLIST) {
      assert.equal(
        archDoc.includes(`\`${tool}\``),
        true,
        `docs/ARCHITECTURE.md must document allowlisted tool "${tool}"`,
      );
    }
  });

  it("every allowlisted tool exists in docs/official-tools.md inventory under the observe scope without mutating warnings", () => {
    const inventoryMd = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "official-tools.md"),
      "utf8",
    );
    const inventory = parseOfficialInventory(inventoryMd);
    assert.ok(
      inventory.size >= 295,
      `Expected full official inventory (>=295 tools), parsed ${inventory.size}`,
    );

    for (const tool of DOWNSTREAM_ALLOWLIST) {
      const entry = inventory.get(tool);
      assert.ok(
        entry,
        `Allowlisted tool "${tool}" must exist in docs/official-tools.md inventory`,
      );
      assert.equal(
        entry.scope,
        "observe",
        `Allowlisted tool "${tool}" must belong to scope "observe" (found "${entry.scope}")`,
      );
      assert.equal(
        /Mutates UI\/tutorial state/i.test(entry.metadataLine),
        false,
        `Allowlisted tool "${tool}" must not be a UI/tutorial mutator`,
      );
    }
  });

  it("no allowlisted tool is in the known mutating set, and assertAllowedDownstreamTool blocks every one", () => {
    const allowlistSet = new Set<string>(DOWNSTREAM_ALLOWLIST);

    for (const mutatingTool of KNOWN_MUTATING_TOOLS) {
      assert.equal(
        allowlistSet.has(mutatingTool),
        false,
        `Mutating tool "${mutatingTool}" must NEVER be in DOWNSTREAM_ALLOWLIST`,
      );
      assert.equal(isAllowedDownstreamTool(mutatingTool), false);
      assert.throws(
        () => assertAllowedDownstreamTool(mutatingTool),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
    }
  });

  it("all 19 Muad'Dib MCP tools are registered with strict readOnly annotations", async () => {
    const bridge = new MockBridge();
    await bridge.connect();

    const server = new McpServer({
      name: "muaddib-conformance-test",
      version: "1.0.0-rc.3",
    });
    registerTools(server, bridge);

    const client = new Client({
      name: "muaddib-conformance-client",
      version: "1.0.0-rc.3",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 19);
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [...EXPECTED_MUADDIB_TOOLS].sort(),
      );

      for (const tool of tools) {
        assert.ok(
          tool.annotations,
          `Tool "${tool.name}" must declare MCP annotations`,
        );
        assert.equal(
          tool.annotations.readOnlyHint,
          true,
          `Tool "${tool.name}" must have readOnlyHint: true`,
        );
        assert.equal(
          tool.annotations.destructiveHint,
          false,
          `Tool "${tool.name}" must have destructiveHint: false`,
        );
        assert.equal(
          tool.annotations.idempotentHint,
          true,
          `Tool "${tool.name}" must have idempotentHint: true`,
        );
        assert.equal(
          tool.annotations.openWorldHint,
          false,
          `Tool "${tool.name}" must have openWorldHint: false`,
        );
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("error contract codes are exactly the four documented codes with retryable: false", async () => {
    assert.equal(BRIDGE_ERROR_CODES.length, 4);
    assert.deepEqual(
      [...BRIDGE_ERROR_CODES].sort(),
      [...DOCUMENTED_ERROR_CODES].sort(),
    );

    // Cross-check docs/TOOLS.md Shared Error Contract table matches the exact 4 codes
    const toolsDoc = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "TOOLS.md"),
      "utf8",
    );
    const tableSectionMatch =
      /## Shared Error Contract([\s\S]*?)\n---/.exec(toolsDoc);
    assert.ok(
      tableSectionMatch,
      "docs/TOOLS.md must contain the Shared Error Contract section",
    );
    const documentedTableCodes = [
      ...tableSectionMatch[1].matchAll(/^\|\s*`([^`]+)`\s*\|/gm),
    ].map((m) => m[1]);
    assert.deepEqual(
      documentedTableCodes.sort(),
      [...DOCUMENTED_ERROR_CODES].sort(),
      "docs/TOOLS.md error contract table must list the exact four codes",
    );

    // Verify mapDownstreamError hits all 4 codes and never returns any code outside them
    const samples: Array<{ input: unknown; expected: (typeof BRIDGE_ERROR_CODES)[number] }> = [
      { input: { code: "api_disabled", message: "Kill switch active" }, expected: "api_disabled" },
      { input: { code: "not_paired", message: "Not paired" }, expected: "permission_denied" },
      { input: { code: "no_client", message: "Client offline" }, expected: "not_connected" },
      {
        input: {
          code: "game_error",
          detail: { reason: "no_ship" },
          message: "No ship boarded",
        },
        expected: "capability_unavailable",
      },
      { input: new Error("unexpected parse failure"), expected: "capability_unavailable" },
    ];

    const observedCodes = new Set<string>();
    const validSet = new Set<string>(BRIDGE_ERROR_CODES);
    for (const sample of samples) {
      const mapped = mapDownstreamError(sample.input);
      assert.equal(mapped.code, sample.expected);
      assert.equal(mapped.retryable, false);
      assert.equal(validSet.has(mapped.code), true);
      observedCodes.add(mapped.code);
    }
    assert.deepEqual(
      [...observedCodes].sort(),
      [...DOCUMENTED_ERROR_CODES].sort(),
    );

    // Verify tool-layer serialized error envelope conforms on runtime errors
    const failingBridge = new MockBridge();
    failingBridge.request = async () => {
      throw new BridgeError("api_disabled", "Kill switch engaged");
    };
    const server = new McpServer({
      name: "muaddib-error-conformance",
      version: "0.4.0",
    });
    registerTools(server, failingBridge);
    const client = new Client({
      name: "muaddib-error-client",
      version: "0.4.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.callTool({ name: "get_ship_state", arguments: {} });
      assert.equal(res.isError, true);
      const first = (res.content as Array<{ type: string; text: string }>)[0];
      const payload = JSON.parse(first.text) as {
        error: { code: string; message: string; retryable: boolean };
      };
      assert.equal(validSet.has(payload.error.code), true);
      assert.equal(payload.error.code, "api_disabled");
      assert.equal(typeof payload.error.message, "string");
      assert.equal(payload.error.retryable, false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("v2 ACTION_ALLOWLIST is exact, frozen, disjoint from read allowlist, and restricted to industry/ship scopes", () => {
    const expectedActions = [
      "activate_module",
      "collect_output",
      "set_module_online",
      "start_job",
      "stop_job",
    ];
    assert.equal(Object.isFrozen(ACTION_ALLOWLIST), true);
    assert.deepEqual([...ACTION_ALLOWLIST].sort(), expectedActions.sort());

    const readSet = new Set<string>(DOWNSTREAM_ALLOWLIST);
    for (const actionTool of ACTION_ALLOWLIST) {
      assert.equal(
        readSet.has(actionTool),
        false,
        `ACTION_ALLOWLIST tool "${actionTool}" must be separate from read-only DOWNSTREAM_ALLOWLIST`,
      );
    }

    const inventoryMd = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "official-tools.md"),
      "utf8",
    );
    const inventory = parseOfficialInventory(inventoryMd);
    const allowedScopes = new Set<string>(ALLOWED_V2_ACTION_SCOPES);
    const forbiddenScopes = new Set<string>(FORBIDDEN_V2_SCOPES);

    for (const actionTool of ACTION_ALLOWLIST) {
      const entry = inventory.get(actionTool);
      assert.ok(
        entry,
        `ACTION_ALLOWLIST tool "${actionTool}" must exist in docs/official-tools.md`,
      );
      assert.equal(
        allowedScopes.has(entry.scope),
        true,
        `ACTION_ALLOWLIST tool "${actionTool}" must belong to industry or ship scope (found "${entry.scope}")`,
      );
      assert.equal(forbiddenScopes.has(entry.scope), false);
    }

    // Mining execution and forbidden-scope commands must NOT be in ACTION_ALLOWLIST
    for (const blocked of [
      "start_mining",
      "stop_mining",
      "aim_mining",
      "warp_to",
      "give_money",
      "sign_dapp_transaction",
      "fire_weapon",
      "build_structure",
      "create_fleet",
    ]) {
      assert.equal(isAllowedActionTool(blocked), false);
      assert.throws(
        () => assertAllowedActionTool(blocked),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
    }
  });

  it("permanently banned destructive tools are frozen and blocked in both read and action allowlists", () => {
    const expectedBanned = [
      "delete_crown",
      "jettison",
      "self_destruct",
      "sever_connection",
    ];
    assert.equal(Object.isFrozen(PERMANENTLY_BANNED_TOOLS), true);
    assert.deepEqual([...PERMANENTLY_BANNED_TOOLS].sort(), expectedBanned);

    for (const banned of expectedBanned) {
      assert.equal(isPermanentlyBannedTool(banned), true);
      assert.equal(isAllowedDownstreamTool(banned), false);
      assert.equal(isAllowedActionTool(banned), false);
      assert.throws(
        () => assertAllowedDownstreamTool(banned),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
      assert.throws(
        () => assertAllowedActionTool(banned),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
    }
  });
});
