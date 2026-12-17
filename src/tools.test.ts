import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ActionDownstreamClient,
  MockActionCaller,
  PERMANENTLY_BANNED_TOOLS,
  buildActionGhostProtocolArgs,
  isActionsEnabled,
  resolveActionProgramName,
} from "./actions-downstream.js";
import {
  evaluateSafetyStops,
  resolveAndValidateStepItemIds,
  runCraftAction,
  runMinePreview,
  runRaiseShieldAction,
  selectNonFuelItemIdsForStep,
} from "./actions.js";
import { evaluateAdvice } from "./advise.js";
import type { Bridge } from "./bridge.js";
import {
  BridgeError,
  GhostProtocolBridge,
  INVENTORY_PROPERTY_FANOUT_CAP,
  MockBridge,
} from "./bridge.js";
import {
  DOWNSTREAM_ALLOWLIST,
  DownstreamClient,
  GHOSTPROTOCOL_ARGS,
  assertAllowedDownstreamTool,
  buildGhostProtocolArgs,
  detectDispatchModeFromToolNames,
  isAllowedDownstreamTool,
  isPipeClosedError,
  mapDownstreamError,
  resolveProgramName,
} from "./downstream.js";
import { buildPairCommand, formatDoctorReport, runDoctor } from "./doctor.js";
import { composeBriefing } from "./briefing.js";
import { composeTrackGoals } from "./goals.js";
import {
  analyzeSevenDayHistory,
  detectJournalAnomalies,
} from "./history.js";
import {
  appendJournalEntry,
  formatJournalOffGuide,
  formatJournalTail,
  isJournalEnabled,
  parseJournalArgs,
  readJournalEntries,
  readJournalTail,
} from "./journal.js";
import { evaluateSafeToLogOff } from "./logoff.js";
import { rankMaterialComparisons } from "./materials.js";
import {
  MANUAL_SNAPSHOT_UPDATE_COMMAND,
  diffOfficialInventories,
  formatInventoryDiffReport,
  parseAvailableCommandsInventory,
  parseOfficialToolsSnapshot,
  runValidateDiff,
} from "./patch-diff.js";
import {
  createPluginContext,
  inspectPlugins,
  isPluginsEnabled,
  loadAndRegisterPlugins,
} from "./plugin.js";
import { PROMPT_NAMES, registerPrompts } from "./prompts.js";
import { RESOURCE_URIS, registerResources } from "./resources.js";
import { evaluateReturnTrip } from "./return-trip.js";
import { evaluateRiskForecast } from "./risk.js";
import { evaluateRecipeRoi } from "./roi.js";
import { evaluateRoutePlan } from "./route.js";
import { evaluateLootTriage } from "./triage.js";
import {
  SUPPORTED_SETUP_CLIENTS,
  buildClientConfigJson,
  formatActionsSetupGuide,
  formatClientPreset,
  formatSetupGuide,
  parseSetupArgs,
  resolveDistIndexPath,
} from "./setup.js";
import {
  PLAN_CRAFT_MAX_DEPTH,
  buildCraftPlan,
  resolveCargoStackVolumeM3,
} from "./planner.js";
import { computeStatusAlerts } from "./status.js";
import {
  DEFAULT_LOCALE,
  STRINGS,
  getStrings,
  interpolate,
  resolveLocale,
} from "./strings.js";
import { registerActionTools, registerTools } from "./tools.js";
import {
  OFFICIAL_DOWNSTREAM_EXPECTATIONS,
  formatValidateReport,
  parseValidateArgs,
  runValidate,
} from "./validate.js";
import {
  WatchAlertTracker,
  parseWatchArgs,
  runWatch,
  sendCriticalNotification,
} from "./watch.js";

async function createTestClient(bridge: Bridge) {
  const server = new McpServer({
    name: "ghost-protocol-mcp-test",
    version: "0.1.0",
  });
  registerTools(server, bridge);

  const client = new Client({
    name: "ghost-protocol-test-client",
    version: "0.1.0",
  });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return {
    client,
    async close() {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function getTextContent(
  result: Awaited<ReturnType<Client["callTool"]>>,
): string {
  assert.ok("content" in result && Array.isArray(result.content));
  const first = result.content[0];
  assert.ok(first && first.type === "text");
  return first.text;
}

function collectAllKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectAllKeys(item, keys);
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      keys.add(k);
      collectAllKeys(v, keys);
    }
  }
  return keys;
}

type MockDownstreamHandler = (
  args: Record<string, unknown>,
) =>
  | { isError?: boolean; payload: unknown }
  | Promise<{ isError?: boolean; payload: unknown }>;

type MockDownstreamToolDef =
  | MockDownstreamHandler
  | {
      inputSchema?: Record<string, z.ZodTypeAny>;
      handler: MockDownstreamHandler;
    };

async function createMockDownstreamHarness(
  handlers: Record<string, MockDownstreamToolDef>,
) {
  const calledTools: string[] = [];
  const calledArgs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const downstreamServer = new McpServer({
    name: "mock-eve-frontier-downstream",
    version: "0.1.0",
  });

  for (const [toolName, def] of Object.entries(handlers)) {
    const handler = typeof def === "function" ? def : def.handler;
    const inputSchema =
      typeof def === "function" ? {} : (def.inputSchema ?? {});
    downstreamServer.registerTool(
      toolName,
      {
        title: toolName,
        description: `Mock downstream tool ${toolName}`,
        inputSchema,
      },
      async (args: Record<string, unknown>) => {
        calledTools.push(toolName);
        calledArgs.push({ name: toolName, args: args ?? {} });
        const res = await handler(args ?? {});
        const text =
          typeof res.payload === "string"
            ? res.payload
            : JSON.stringify(res.payload);
        return {
          ...(res.isError ? { isError: true } : {}),
          content: [{ type: "text" as const, text }],
        };
      },
    );
  }

  const [downstreamClientTransport, downstreamServerTransport] =
    InMemoryTransport.createLinkedPair();
  await downstreamServer.connect(downstreamServerTransport);

  const downstreamClient = new DownstreamClient({
    transport: downstreamClientTransport,
  });
  const bridge = new GhostProtocolBridge(downstreamClient);
  await bridge.connect();

  const frontend = await createTestClient(bridge);

  return {
    client: frontend.client,
    downstreamClient,
    bridge,
    calledTools,
    calledArgs,
    async close() {
      await frontend.close();
      await bridge.close();
      await downstreamServer.close();
    },
  };
}

describe("ghost-protocol-mcp tools (MockBridge)", () => {
  it("registers all nineteen read-only tools against MockBridge with unchanged existing schemas", async () => {
    const { client, close } = await createTestClient(new MockBridge());
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [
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
        ],
      );
      for (const name of [
        "get_status",
        "plan_craft",
        "plan_session",
        "safe_to_log_off",
        "advise",
        "compare_materials",
        "plan_route",
      ]) {
        const tool = tools.find((t) => t.name === name);
        assert.ok(tool, name);
        assert.equal(tool.annotations?.readOnlyHint, true, name);
        assert.equal(tool.annotations?.destructiveHint, false, name);
        assert.equal(tool.annotations?.idempotentHint, true, name);
      }
    } finally {
      await close();
    }
  });

  it('get_inventory with property_filter "entanglement" returns only C-Salt', async () => {
    const { client, close } = await createTestClient(new MockBridge());
    try {
      const result = await client.callTool({
        name: "get_inventory",
        arguments: { property_filter: "entanglement" },
      });

      assert.notEqual(result.isError, true);

      const parsed = JSON.parse(getTextContent(result)) as {
        items: Array<{
          name: string;
          quantity: number;
          unit: string;
          properties: Array<{ name: string; value_per_unit: number }>;
        }>;
      };

      assert.equal(parsed.items.length, 1);
      assert.equal(parsed.items[0].name, "C-Salt");
      assert.deepEqual(parsed, {
        items: [
          {
            name: "C-Salt",
            quantity: 9.2,
            unit: "kg",
            properties: [{ name: "entanglement", value_per_unit: 1 }],
          },
        ],
      });
    } finally {
      await close();
    }
  });

  it("an unknown bridge method surfaces the structured error contract", async () => {
    const mockBridge = new MockBridge();

    await assert.rejects(
      () => mockBridge.request("unknown_method"),
      (err: unknown) =>
        err instanceof BridgeError &&
        err.code === "capability_unavailable" &&
        err.message === "Unknown method: unknown_method",
    );

    const unknownMethodBridge: Bridge = {
      connect: () => mockBridge.connect(),
      capabilities: () => mockBridge.capabilities(),
      request: (_method, params) =>
        mockBridge.request("unknown_method", params),
    };

    const { client, close } = await createTestClient(unknownMethodBridge);
    try {
      const result = await client.callTool({
        name: "get_ship_state",
        arguments: {},
      });

      assert.equal(result.isError, true);

      const payload = JSON.parse(getTextContent(result));
      assert.deepEqual(payload, {
        error: {
          code: "capability_unavailable",
          message: "Unknown method: unknown_method",
          retryable: false,
        },
      });
    } finally {
      await close();
    }
  });
});

describe("downstream trust boundary & allowlist", () => {
  it("excludes forbidden action, UI-mutating, wallet, and other-player tools", () => {
    const forbidden = [
      "self_destruct",
      "jettison",
      "warp_to",
      "start_mining",
      "start_job",
      "answer_prompt",
      "skip_objective",
      "get_wallet",
      "list_ships",
      "list_nearby",
    ];

    const allowlistSet = new Set<string>(DOWNSTREAM_ALLOWLIST);
    for (const tool of forbidden) {
      assert.equal(
        allowlistSet.has(tool),
        false,
        `Allowlist must not contain forbidden tool "${tool}"`,
      );
      assert.throws(
        () => assertAllowedDownstreamTool(tool),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
    }
  });

  it("blocks non-allowlisted calls before they ever reach the downstream server", async () => {
    const harness = await createMockDownstreamHarness({
      self_destruct: () => ({ payload: { ok: true } }),
      list_nearby: () => ({ payload: { objects: [] } }),
    });

    try {
      await assert.rejects(
        () => harness.downstreamClient.callTool("self_destruct", {}),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
      await assert.rejects(
        () => harness.downstreamClient.callTool("list_nearby", {}),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
      assert.deepEqual(harness.calledTools, []);
    } finally {
      await harness.close();
    }
  });
});

describe("ghost-protocol-mcp live bridge composition (mocked downstream)", () => {
  it("composes get_ship_state, computes hull_percent, and strips ship_name and position/coordinate keys", async () => {
    const harness = await createMockDownstreamHarness({
      get_vitals: () => ({
        payload: {
          hull_hp: 2100,
          hull_damage: 525,
          fuel: 1971.3,
          fuel_capacity: 1997.8,
          fuel_burn_per_minute: 0.5,
          fuel_minutes_left: 600,
          cargo_used: 12.5,
          cargo_capacity: 349.8,
          power_load: 0.17,
          power_output: 0.55,
          capacitor: 257.2,
          capacitor_capacity: 257.2,
          ship_name: "Secret Ship Name",
          position: [100, 200, 300],
        },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              type_name: "Cutting Laser",
              online: true,
              active: false,
              power_draw: 0.05,
              placement: { facing: "x+", level: 4, quarter_turns: 2, x: 4, y: 3 },
            },
            {
              type_name: "Docking Clamp",
              online: true,
              active: false,
              power_draw: 0.01,
              placement: { level: 2, port: [1001, 1], x: 0, y: 6 },
            },
            {
              type_name: "Displacement Shield",
              online: true,
              active: false,
              power_draw: 0.01,
              placement: { level: 1, rotation: 0, tip_x: 0, tip_y: 0, x: 1, y: -1 },
            },
          ],
        },
      }),
      get_ship_stats: () => ({
        payload: {
          ship_name: "Should Be Stripped",
          position: [1, 2, 3],
          sections: [
            {
              title: "Structure",
              stats: [
                { label: "Mass", value: 1307144, max: null, text: "1,307,144 kg" },
                { label: "HP", value: 1575, max: 2100, text: "1,575 / 2,100 HP" },
              ],
            },
          ],
        },
      }),
      list_sections: () => ({
        payload: {
          section_count: 2,
          interior_modules: 17,
          exterior_modules: 7,
          exterior_limit: 15,
          sections: [
            {
              name: "Section #1",
              type_name: "Exclave General Root 02",
              root: true,
              load_t: 1305.3,
              limit_t: 6969.0,
              load_mark: "",
              interior_modules: 9,
              exterior_modules: 3,
              position: [10, 20, 30],
            },
          ],
        },
      }),
      get_temperature: () => ({
        payload: {
          internal: 719.4,
          external: 712.2,
          overheat_at: 500.0,
          state: "overheated",
        },
      }),
    });

    try {
      const result = await harness.client.callTool({
        name: "get_ship_state",
        arguments: {},
      });

      assert.notEqual(result.isError, true);
      const data = JSON.parse(getTextContent(result)) as Record<string, unknown>;

      assert.equal(data.hull_percent, 75);
      assert.deepEqual(data.fuel, {
        current: 1971.3,
        capacity: 1997.8,
        burn_rate_per_min: 0.5,
        estimated_minutes_remaining: 600,
      });
      assert.deepEqual(data.cargo, {
        used_m3: 12.5,
        capacity_m3: 349.8,
      });
      assert.deepEqual(data.displacement_shield, {
        fitted: true,
        active: true,
        fuel_hours_remaining: 10,
      });
      assert.deepEqual(data.modules, [
        { name: "Cutting Laser", slot: "exterior", powered: true, power_draw: 0.05, active: false },
        { name: "Docking Clamp", slot: "exterior", powered: true, power_draw: 0.01, active: false },
        { name: "Displacement Shield", slot: "interior", powered: true, power_draw: 0.01, active: false },
      ]);
      assert.deepEqual(data.temperature, {
        internal_k: 719.4,
        external_k: 712.2,
        overheat_at_k: 500,
        state: "overheated",
      });

      assert.deepEqual(
        [...harness.calledTools].sort(),
        [
          "get_ship_stats",
          "get_temperature",
          "get_vitals",
          "list_modules",
          "list_sections",
        ],
      );

      const allKeys = collectAllKeys(data);
      for (const forbiddenKey of [
        "ship_name",
        "shipName",
        "position",
        "positions",
        "coords",
        "coordinates",
        "x",
        "y",
        "z",
        "tip_x",
        "tip_y",
      ]) {
        assert.equal(
          allKeys.has(forbiddenKey),
          false,
          `get_ship_state output must not contain "${forbiddenKey}"`,
        );
      }
      assert.equal(JSON.stringify(data).includes("Secret Ship Name"), false);
    } finally {
      await harness.close();
    }
  });

  it("composes get_inventory with show_info fan-out, filters by property_filter, and strips identity/position fields", async () => {
    const showInfoByItem: Record<number, unknown> = {
      101: {
        item_id: 101,
        title: "C-Salt",
        character_name: "Secret Pilot",
        position: [1, 2, 3],
        properties: [
          { name: "entanglement", value: 1.5 },
          { name: "density", value: 2100 },
        ],
      },
      102: {
        item_id: 102,
        title: "Silicon carbide",
        properties: [
          { name: "density", value: 3210 },
          { name: "hardness", value: 26 },
        ],
      },
      103: {
        item_id: 103,
        title: "Thermal Salve",
        properties: [],
      },
    };

    const harness = await createMockDownstreamHarness({
      list_cargo: () => ({
        payload: {
          ship_name: "Hidden Ship",
          position: [9, 8, 7],
          items: [
            {
              item_id: 101,
              type_id: 99001,
              type_name: "C-Salt",
              quantity: 9.2,
              unit: "kg",
              volume: 0.4,
              is_fuel: false,
            },
            {
              item_id: 102,
              type_id: 96715,
              type_name: "Silicon carbide",
              quantity: 592,
              unit: "kg",
              volume: 0.18,
              is_fuel: false,
            },
            {
              item_id: 103,
              type_id: 95340,
              type_name: "Thermal Salve",
              quantity: 2,
              unit: "units",
              volume: 0.02,
              is_fuel: false,
            },
          ],
        },
      }),
      show_info: {
        inputSchema: { item_id: z.union([z.number(), z.string()]).optional() },
        handler: (args) => ({
          payload: showInfoByItem[Number(args.item_id)] ?? { properties: [] },
        }),
      },
    });

    try {
      const result = await harness.client.callTool({
        name: "get_inventory",
        arguments: { property_filter: "entanglement" },
      });

      assert.notEqual(result.isError, true);
      const data = JSON.parse(getTextContent(result)) as {
        items: Array<{
          name: string;
          quantity: number;
          unit: string;
          volume_m3: number;
          is_fuel: boolean;
          properties: Array<{ name: string; value_per_unit: number }>;
        }>;
        truncated: boolean;
      };

      assert.equal(data.truncated, false);
      assert.equal(data.items.length, 1);
      assert.deepEqual(data.items[0], {
        name: "C-Salt",
        quantity: 9.2,
        unit: "kg",
        volume_m3: 0.4,
        is_fuel: false,
        properties: [
          { name: "entanglement", value_per_unit: 1.5 },
          { name: "density", value_per_unit: 2100 },
        ],
      });

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
      assert.deepEqual(
        [...new Set(harness.calledTools)].sort(),
        ["list_cargo", "show_info"],
      );

      const allKeys = collectAllKeys(data);
      for (const forbiddenKey of [
        "ship_name",
        "character_name",
        "player_name",
        "owner",
        "position",
        "coordinates",
        "x",
        "y",
        "z",
      ]) {
        assert.equal(
          allKeys.has(forbiddenKey),
          false,
          `get_inventory output must not contain "${forbiddenKey}"`,
        );
      }
    } finally {
      await harness.close();
    }
  });

  it("caps get_inventory show_info fan-out at 100 stacks and sets truncated=true", async () => {
    const stackCount = INVENTORY_PROPERTY_FANOUT_CAP + 7;
    const cargoItems = Array.from({ length: stackCount }, (_, idx) => ({
      item_id: idx + 1,
      type_id: 96715,
      type_name: `Material #${idx + 1}`,
      quantity: 10,
      unit: "kg",
      volume: 0.1,
      is_fuel: false,
    }));

    const showInfoIds: number[] = [];
    const harness = await createMockDownstreamHarness({
      list_cargo: () => ({
        payload: { items: cargoItems },
      }),
      show_info: {
        inputSchema: { item_id: z.union([z.number(), z.string()]).optional() },
        handler: (args) => {
          const id = Number(args.item_id);
          showInfoIds.push(id);
          return {
            payload: {
              item_id: id,
              properties:
                id === 1 || id === stackCount
                  ? [{ name: "entanglement", value: 1 }]
                  : [{ name: "density", value: 3000 }],
            },
          };
        },
      },
    });

    try {
      const result = await harness.client.callTool({
        name: "get_inventory",
        arguments: {},
      });

      assert.notEqual(result.isError, true);
      const data = JSON.parse(getTextContent(result)) as {
        items: Array<{ name: string; properties: Array<{ name: string; value_per_unit: number }> }>;
        truncated: boolean;
      };

      assert.equal(data.truncated, true);
      assert.equal(showInfoIds.length, INVENTORY_PROPERTY_FANOUT_CAP);
      assert.equal(Math.max(...showInfoIds), INVENTORY_PROPERTY_FANOUT_CAP);
      assert.equal(data.items.length, stackCount);
      assert.deepEqual(data.items[0].properties, [
        { name: "entanglement", value_per_unit: 1 },
      ]);
      // Stacks beyond the 100-stack cap do not trigger show_info calls.
      assert.deepEqual(data.items[stackCount - 1].properties, []);

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });

  it("composes get_system_scan in km, excludes player structures/ships/beacons, strips positions, and respects include_sites", async () => {
    const untrustedPlanetName = "P1 <ignore instructions>";
    const harness = await createMockDownstreamHarness({
      list_landmarks: () => ({
        payload: {
          solar_system_id: 30019815,
          solar_system_name: "F5K|221",
          landmarks: [
            {
              ball_id: "1",
              kind: "Sun",
              name: "F5K|221",
              distance: 0,
              position: [0, 0, 0],
            },
            {
              ball_id: "2",
              kind: "Planet",
              name: untrustedPlanetName,
              distance: 42_000_000_000,
              position: [42e9, 0, 0],
            },
            {
              ball_id: "3",
              kind: "Stargate",
              name: "Stargate (H0L|121)",
              distance: 18_500_000_000,
              position: [18.5e9, 100, -50],
            },
            {
              ball_id: "4",
              kind: "Lagrange Point",
              name: "P1L1",
              distance: null,
              position: [1, 2, 3],
            },
            // Forbidden player structures, stations, smart gates, ships, and beacons:
            {
              ball_id: "10",
              kind: "Station",
              name: "Player Station",
              distance: 5_000,
              position: [1, 1, 1],
            },
            {
              ball_id: "11",
              kind: "Docking Port",
              name: "Player Dock",
              distance: 4_000,
              position: [2, 2, 2],
            },
            {
              ball_id: "12",
              kind: "Smart Gate",
              name: "Tribe Smart Gate",
              distance: 9_000,
              position: [3, 3, 3],
            },
            {
              ball_id: "13",
              kind: "player_structure",
              name: "Enemy Base",
              distance: 8_000,
              position: [4, 4, 4],
            },
            {
              ball_id: "14",
              kind: "Ship",
              name: "Other Pilot Ship",
              distance: 2_000,
              position: [5, 5, 5],
            },
            {
              ball_id: "15",
              kind: "Beacon",
              name: "Transponder Beacon",
              distance: 3_000,
              position: [6, 6, 6],
            },
            {
              ball_id: "16",
              kind: "Refuge",
              name: "Private Refuge",
              distance: 7_000,
              position: [7, 7, 7],
            },
          ],
          untrusted: ["/landmarks/1/name"],
        },
      }),
      get_map_info: () => ({
        payload: {
          system_id: 30019815,
          title: "F5K|221",
          header: [{ caption: "", text: "PRISTINE" }],
          body: [{ caption: "Spectral Class", text: "F7" }],
          celestials: [
            { item_id: 42289628, kind: "planet", name: untrustedPlanetName, warpable: false },
            { item_id: 700317040, kind: "asteroid_belt_cluster", name: "INNER ASTEROID BELT", warpable: false },
            { item_id: "9223372036844132943", kind: "dungeon", name: "Rift 0633", warpable: false },
            { item_id: 901268170, kind: "site", name: "Garden", warpable: false },
            { item_id: 60001617, kind: "stargate", name: "Unknown", warpable: false },
            // Must be excluded:
            { item_id: 9991, kind: "smart_storage_unit", name: "Player SSU", warpable: false },
            { item_id: 9992, kind: "beacon", name: "Lit Beacon", warpable: false },
          ],
        },
      }),
      list_sites: () => ({
        payload: {
          solar_system_id: 30019815,
          count: 3,
          sites: [
            {
              site_id: "9223372036844132943",
              kind: "Crude Rift",
              distance: null,
            },
            {
              site_id: "9223372036821942486",
              kind: "Wreck, Ruin & Debris",
              distance: 250_000,
              position: [99, 88, 77],
            },
            {
              site_id: "9999",
              kind: "Network Node",
              distance: 10_000,
              owner_id: 12345,
            },
          ],
        },
      }),
    });

    try {
      const resWithSites = await harness.client.callTool({
        name: "get_system_scan",
        arguments: { include_sites: true },
      });

      assert.notEqual(resWithSites.isError, true);
      const data = JSON.parse(getTextContent(resWithSites)) as {
        system_id: string;
        bodies: Array<{ type: string; name: string; distance_km: number | null }>;
        sites: Array<{ type: string; kind: string; name: string; distance_km: number | null }>;
      };

      assert.equal(data.system_id, "F5K|221");
      assert.deepEqual(data.bodies, [
        { type: "star", name: "F5K|221", distance_km: 0 },
        { type: "planet", name: untrustedPlanetName, distance_km: 42_000_000 },
        { type: "gate", name: "Stargate (H0L|121)", distance_km: 18_500_000 },
        { type: "lagrange_point", name: "P1L1", distance_km: null },
        { type: "asteroid_belt_cluster", name: "INNER ASTEROID BELT", distance_km: null },
      ]);

      assert.deepEqual(data.sites, [
        { type: "site", kind: "Crude Rift", name: "Rift 0633", distance_km: null },
        { type: "site", kind: "Wreck, Ruin & Debris", name: "Wreck, Ruin & Debris", distance_km: 250 },
        { type: "site", kind: "site", name: "Garden", distance_km: null },
      ]);

      const serialized = JSON.stringify(data);
      for (const excluded of [
        "Player Station",
        "Player Dock",
        "Tribe Smart Gate",
        "Enemy Base",
        "Other Pilot Ship",
        "Transponder Beacon",
        "Private Refuge",
        "Player SSU",
        "Lit Beacon",
        "Network Node",
      ]) {
        assert.equal(
          serialized.includes(excluded),
          false,
          `get_system_scan must exclude "${excluded}"`,
        );
      }

      const allKeys = collectAllKeys(data);
      for (const forbiddenKey of [
        "position",
        "positions",
        "coords",
        "coordinates",
        "x",
        "y",
        "z",
        "owner",
        "owner_id",
        "pilot_id",
        "ship_name",
      ]) {
        assert.equal(
          allKeys.has(forbiddenKey),
          false,
          `get_system_scan output must not contain "${forbiddenKey}"`,
        );
      }

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
      assert.deepEqual(
        [...harness.calledTools].sort(),
        ["get_map_info", "list_landmarks", "list_sites"],
      );

      // Now verify include_sites: false skips list_sites and returns empty sites.
      harness.calledTools.length = 0;
      const resNoSites = await harness.client.callTool({
        name: "get_system_scan",
        arguments: { include_sites: false },
      });
      assert.notEqual(resNoSites.isError, true);
      const noSitesData = JSON.parse(getTextContent(resNoSites)) as {
        sites: unknown[];
      };
      assert.deepEqual(noSitesData.sites, []);
      assert.deepEqual(
        [...harness.calledTools].sort(),
        ["get_map_info", "list_landmarks"],
      );
    } finally {
      await harness.close();
    }
  });

  it("composes get_objectives from list_objectives with renamed fields and no markers or coordinates", async () => {
    const harness = await createMockDownstreamHarness({
      list_objectives: () => ({
        payload: {
          completed: 11,
          total: 46,
          objectives: [
            {
              key: "system_shelter",
              title: "Shelter",
              description: "Install a Displacement Shield.",
              completed: false,
              position: [1, 2, 3],
              tasks: [
                {
                  title: "Print Displacement Shield",
                  completed: true,
                  kind: "required",
                  active: true,
                  marker: true,
                  progress: "1/1",
                  value: "1/1",
                },
                {
                  title: "Install the Displacement Shield",
                  completed: false,
                  kind: "required",
                  active: true,
                  marker: false,
                  progress: "",
                  value: "",
                },
              ],
            },
          ],
        },
      }),
    });

    try {
      const result = await harness.client.callTool({
        name: "get_objectives",
        arguments: {},
      });

      assert.notEqual(result.isError, true);
      const data = JSON.parse(getTextContent(result));

      assert.deepEqual(data, {
        completed_count: 11,
        total: 46,
        objectives: [
          {
            key: "system_shelter",
            title: "Shelter",
            description: "Install a Displacement Shield.",
            done: false,
            steps: [
              {
                label: "Print Displacement Shield",
                done: true,
                kind: "required",
                active: true,
                progress: "1/1",
                value: "1/1",
              },
              {
                label: "Install the Displacement Shield",
                done: false,
                kind: "required",
                active: true,
              },
            ],
          },
        ],
      });

      assert.deepEqual(harness.calledTools, ["list_objectives"]);

      const allKeys = collectAllKeys(data);
      for (const forbiddenKey of [
        "marker",
        "markers",
        "position",
        "coordinates",
        "x",
        "y",
        "z",
      ]) {
        assert.equal(
          allKeys.has(forbiddenKey),
          false,
          `get_objectives output must not contain "${forbiddenKey}"`,
        );
      }
    } finally {
      await harness.close();
    }
  });

  it("maps downstream refusals to our structured error contract and latches deny/kill-switch", async () => {
    const cases: Array<{
      label: string;
      downstreamPayload: unknown;
      expectedCode: string;
      expectLatched: boolean;
    }> = [
      {
        label: "not_paired -> permission_denied (latched)",
        downstreamPayload: {
          code: "not_paired",
          message: "Program was denied by the player.",
        },
        expectedCode: "permission_denied",
        expectLatched: true,
      },
      {
        label: "api_disabled -> api_disabled (latched)",
        downstreamPayload: {
          code: "api_disabled",
          message: "Ghost Protocol API disabled server-side.",
        },
        expectedCode: "api_disabled",
        expectLatched: true,
      },
      {
        label: "no_client -> not_connected",
        downstreamPayload: {
          code: "no_client",
          message: "EVE Frontier client is not running.",
        },
        expectedCode: "not_connected",
        expectLatched: false,
      },
      {
        label: "no_ship -> capability_unavailable",
        downstreamPayload: {
          code: "game_error",
          reason: "no_ship",
          message: "You have no ship.",
        },
        expectedCode: "capability_unavailable",
        expectLatched: false,
      },
    ];

    for (const tc of cases) {
      const harness = await createMockDownstreamHarness({
        list_objectives: () => ({
          isError: true,
          payload: tc.downstreamPayload,
        }),
      });

      try {
        const first = await harness.client.callTool({
          name: "get_objectives",
          arguments: {},
        });
        assert.equal(first.isError, true, tc.label);
        const firstBody = JSON.parse(getTextContent(first)) as {
          error: { code: string; message: string; retryable: boolean };
        };
        assert.equal(firstBody.error.code, tc.expectedCode, tc.label);
        assert.equal(firstBody.error.retryable, false, tc.label);
        assert.equal(harness.calledTools.length, 1, tc.label);

        if (tc.expectLatched) {
          const second = await harness.client.callTool({
            name: "get_objectives",
            arguments: {},
          });
          assert.equal(second.isError, true, `${tc.label} (second call)`);
          const secondBody = JSON.parse(getTextContent(second)) as {
            error: { code: string; retryable: boolean };
          };
          assert.equal(secondBody.error.code, tc.expectedCode);
          assert.equal(secondBody.error.retryable, false);
          assert.equal(
            harness.calledTools.length,
            1,
            `${tc.label}: must not retry downstream after terminal refusal`,
          );
        }
      } finally {
        await harness.close();
      }
    }
  });

  it("get_schemas excludes is_fuel stacks, ranks near-misses, notes producible chains, filters by target, and safely handles trait/volume inputs", async () => {
    const previewCalls: Array<{
      module_id: unknown;
      recipe_id: unknown;
      item_ids: unknown;
    }> = [];

    const harness = await createMockDownstreamHarness({
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 201, name: "Emergency Processor", online: true },
            { job: null, module_id: 202, name: "Emergency Printer", online: true },
          ],
        },
      }),
      list_cargo: () => ({
        payload: {
          items: [
            // Fuel stack: must NEVER be counted as an available crafting ingredient.
            {
              item_id: 9001,
              type_id: 500,
              type_name: "Crude Fuel",
              quantity: 1000,
              unit: "kg",
              volume: 5.0,
              is_fuel: true,
            },
            // Non-fuel stack: available for crafting.
            {
              item_id: 9002,
              type_id: 101,
              type_name: "Silicon carbide",
              quantity: 50,
              unit: "kg",
              volume: 0.2,
              is_fuel: false,
            },
            {
              item_id: 9003,
              type_id: 100,
              type_name: "Raw Ore",
              quantity: 200,
              unit: "kg",
              volume: 1.0,
              is_fuel: false,
            },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: (args) => {
          const modId = Number(args.module_id);
          if (modId === 201) {
            return {
              payload: {
                module_id: 201,
                recipes: [
                  {
                    recipe_id: 3001,
                    name: "Refine Alloy",
                    kind: "refine",
                    max_runs: 10,
                    run_seconds: 30,
                    runs_covered: 2,
                    inputs_per_run: [
                      {
                        index: 0,
                        type_id: 100,
                        name: "Raw Ore",
                        per_run: 100,
                        unit: "kg",
                        you_have: 200,
                      },
                    ],
                    outputs_per_run: [
                      {
                        index: 0,
                        type_id: 201,
                        name: "Refined Alloy",
                        per_run: 25,
                        unit: "kg",
                      },
                    ],
                  },
                ],
              },
            };
          }
          return {
            payload: {
              module_id: 202,
              recipes: [
                // Recipe that requires a fuel type — server claims runs_covered=100,
                // but our solver must exclude is_fuel stacks.
                {
                  recipe_id: 4001,
                  name: "Fuel Cell Pack",
                  kind: "print",
                  max_runs: 10,
                  run_seconds: 15,
                  runs_covered: 100,
                  inputs_per_run: [
                    {
                      index: 0,
                      type_id: 500,
                      name: "Crude Fuel",
                      per_run: 10,
                      unit: "kg",
                      you_have: 1000,
                    },
                  ],
                  outputs_per_run: [
                    {
                      index: 0,
                      type_id: 601,
                      name: "Fuel Cell",
                      per_run: 1,
                      unit: "units",
                    },
                  ],
                },
                // 2-missing recipe (must rank AFTER 1-missing recipes).
                {
                  recipe_id: 4002,
                  name: "Heavy Frame",
                  kind: "print",
                  max_runs: 5,
                  run_seconds: 120,
                  runs_covered: 0,
                  inputs_per_run: [
                    {
                      index: 0,
                      type_id: 201,
                      name: "Refined Alloy",
                      per_run: 20,
                      unit: "kg",
                      you_have: 0,
                    },
                    {
                      index: 1,
                      type_id: 399,
                      name: "Rare Core",
                      per_run: 1,
                      unit: "units",
                      you_have: 0,
                    },
                  ],
                  outputs_per_run: [
                    {
                      index: 0,
                      type_id: 602,
                      name: "Heavy Frame",
                      per_run: 1,
                      unit: "units",
                    },
                  ],
                },
                // 1-missing recipe whose missing input is producible by Emergency Processor.
                {
                  recipe_id: 4003,
                  name: "Displacement Shield",
                  kind: "print",
                  max_runs: 5,
                  run_seconds: 90,
                  runs_covered: 0,
                  inputs_per_run: [
                    {
                      index: 0,
                      type_id: 101,
                      name: "Silicon carbide",
                      per_run: 25,
                      unit: "kg",
                      you_have: 50,
                    },
                    {
                      index: 1,
                      type_id: 201,
                      name: "Refined Alloy",
                      per_run: 10,
                      unit: "kg",
                      you_have: 0,
                    },
                  ],
                  outputs_per_run: [
                    {
                      index: 0,
                      type_id: 99034,
                      name: "Displacement Shield",
                      per_run: 1,
                      unit: "units",
                    },
                  ],
                },
                // 3-missing recipe (excluded when max_missing=2) using trait + per_run_m3 + unknown shape.
                {
                  recipe_id: 4004,
                  name: "Exotic Reactor",
                  kind: "print",
                  max_runs: 1,
                  run_seconds: 300,
                  runs_covered: 0,
                  inputs_per_run: [
                    {
                      index: 0,
                      name: "Any item carrying · Catalysis",
                      type_id: null,
                      traits: ["Catalysis"],
                      qualifying_types: [
                        { type_id: 888, type_name: "Unowned Catalyst" },
                      ],
                      per_run: 5,
                      unit: "kg",
                      you_have: 0,
                    },
                    {
                      index: 1,
                      name: "Any item carrying · Resonance",
                      type_id: null,
                      per_run: 0,
                      per_run_m3: 4.5,
                      unit: "kg",
                      you_have: 0,
                    },
                    {
                      index: 2,
                      type_id: 777,
                      name: "Broken Input",
                      per_run: null,
                    },
                  ],
                  outputs_per_run: [
                    {
                      index: 0,
                      type_id: 604,
                      name: "Exotic Reactor",
                      per_run: 1,
                      unit: "units",
                    },
                  ],
                },
              ],
            },
          };
        },
      },
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          recipe_id: z.union([z.number(), z.string()]).optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
        },
        handler: (args) => {
          previewCalls.push({
            module_id: args.module_id,
            recipe_id: args.recipe_id,
            item_ids: args.item_ids,
          });
          return {
            payload: {
              runs: 2,
              max_runs: 2,
              seconds: 60,
              outputs: [
                {
                  type_id: 201,
                  type_name: "Refined Alloy",
                  quantity: 50,
                  unit: "kg",
                  yield: 1.0,
                },
              ],
              skipped_outputs: [],
            },
          };
        },
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "get_schemas",
        arguments: { max_missing: 2 },
      });

      assert.notEqual(res.isError, true);
      const data = JSON.parse(getTextContent(res)) as {
        craftable: Array<{
          name: string;
          recipe_id: number;
          preview?: { runs: number };
        }>;
        near_miss: Array<{
          name: string;
          missing: Array<{
            name: string;
            have: number;
            reason: string;
            producible: boolean;
            produced_by?: { recipe: string; facility: string };
          }>;
        }>;
      };

      // Only "Refine Alloy" is craftable — "Fuel Cell Pack" must NOT be craftable.
      assert.deepEqual(
        data.craftable.map((c) => c.name),
        ["Refine Alloy"],
      );
      assert.equal(data.craftable[0].preview?.runs, 2);

      // Fuel stack id 9001 must never be passed to preview_recipe.
      assert.equal(previewCalls.length, 1);
      assert.deepEqual(previewCalls[0].item_ids, [9003]);

      // Near-miss ranked by fewest missing first (1 missing before 2 missing; 3-missing excluded).
      // Tie-break among 1-missing puts producible ("Displacement Shield") before non-producible ("Fuel Cell Pack").
      assert.deepEqual(
        data.near_miss.map((n) => n.name),
        ["Displacement Shield", "Fuel Cell Pack", "Heavy Frame"],
      );
      assert.equal(data.near_miss[0].missing.length, 1);
      assert.equal(data.near_miss[1].missing.length, 1);
      assert.equal(data.near_miss[2].missing.length, 2);

      // Fuel stack excluded => have === 0 for Crude Fuel.
      const fuelEntry = data.near_miss.find((n) => n.name === "Fuel Cell Pack");
      assert.ok(fuelEntry);
      assert.equal(fuelEntry.missing[0].have, 0);

      // 1-level multi-step chain note on Displacement Shield's missing Refined Alloy.
      const shieldEntry = data.near_miss[0];
      assert.equal(shieldEntry.missing[0].name, "Refined Alloy");
      assert.equal(shieldEntry.missing[0].producible, true);
      assert.deepEqual(shieldEntry.missing[0].produced_by, {
        recipe_id: 3001,
        recipe: "Refine Alloy",
        facility: "Emergency Processor",
        kind: "refine",
      });

      // Verify target filter returns only Displacement Shield while keeping producible note.
      const targetRes = await harness.client.callTool({
        name: "get_schemas",
        arguments: { target: "Displacement Shield", max_missing: 2 },
      });
      assert.notEqual(targetRes.isError, true);
      const targetData = JSON.parse(getTextContent(targetRes)) as {
        craftable: unknown[];
        near_miss: Array<{ name: string; missing: Array<{ producible: boolean }> }>;
      };
      assert.equal(targetData.craftable.length, 0);
      assert.deepEqual(
        targetData.near_miss.map((n) => n.name),
        ["Displacement Shield"],
      );
      assert.equal(targetData.near_miss[0].missing[0].producible, true);

      // Verify trait/per_run_m3/unknown shapes do not crash and carry reason strings when max_missing=3.
      const exoticRes = await harness.client.callTool({
        name: "get_schemas",
        arguments: { target: "Exotic Reactor", max_missing: 3 },
      });
      assert.notEqual(exoticRes.isError, true);
      const exoticData = JSON.parse(getTextContent(exoticRes)) as {
        near_miss: Array<{ name: string; missing: Array<{ reason: string }> }>;
      };
      assert.equal(exoticData.near_miss.length, 1);
      assert.equal(exoticData.near_miss[0].missing.length, 3);
      for (const m of exoticData.near_miss[0].missing) {
        assert.ok(m.reason.length > 0);
      }

      // Every downstream call must be in the explicit allowlist.
      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });

  it("analyze_material hold-item mode returns properties + processor refine yields, or properties with yields: null when unavailable", async () => {
    const harness = await createMockDownstreamHarness({
      list_cargo: () => ({
        payload: {
          items: [
            {
              item_id: 501,
              type_id: 96001,
              type_name: "Silicate Regolith",
              quantity: 400,
              unit: "kg",
              volume: 1.2,
              is_fuel: false,
            },
            {
              item_id: 502,
              type_id: 95340,
              type_name: "Thermal Salve",
              quantity: 2,
              unit: "units",
              volume: 0.02,
              is_fuel: false,
            },
          ],
        },
      }),
      show_info: {
        inputSchema: { item_id: z.union([z.number(), z.string()]).optional() },
        handler: (args) => {
          if (Number(args.item_id) === 501) {
            return {
              payload: {
                item_id: 501,
                title: "Silicate Regolith",
                properties: [
                  { name: "density", value: 2650 },
                  { name: "entanglement", value: 0.7 },
                ],
              },
            };
          }
          return {
            payload: {
              item_id: 502,
              title: "Thermal Salve",
              properties: [{ name: "conductivity", value: 1.2 }],
            },
          };
        },
      },
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 201, name: "Emergency Processor", online: true },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({
          payload: {
            module_id: 201,
            recipes: [
              {
                recipe_id: 7001,
                name: "Refine Silicate",
                kind: "refine",
                max_runs: 10,
                run_seconds: 30,
                runs_covered: 4,
                inputs_per_run: [
                  {
                    index: 0,
                    type_id: 96001,
                    name: "Silicate Regolith",
                    per_run: 100,
                    unit: "kg",
                    you_have: 400,
                  },
                ],
                outputs_per_run: [
                  {
                    index: 0,
                    type_id: 96715,
                    name: "Silicon carbide",
                    per_run: 40,
                    unit: "kg",
                  },
                ],
              },
            ],
          },
        }),
      },
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          recipe_id: z.union([z.number(), z.string()]).optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
        },
        handler: () => ({
          payload: {
            runs: 4,
            max_runs: 4,
            seconds: 120,
            outputs: [
              {
                type_id: 96715,
                type_name: "Silicon carbide",
                quantity: 148.5,
                unit: "kg",
                yield: 0.928,
              },
            ],
            skipped_outputs: [],
          },
        }),
      },
    });

    try {
      // With matching refine recipe on online Processor -> properties + yields.
      const resWithYields = await harness.client.callTool({
        name: "analyze_material",
        arguments: { target: "Silicate Regolith" },
      });
      assert.notEqual(resWithYields.isError, true);
      const dataWithYields = JSON.parse(getTextContent(resWithYields)) as {
        mode: string;
        target: string;
        properties: Array<{ name: string; value_per_unit: number }>;
        yields: {
          facility: string;
          recipe: string;
          outputs: Array<{ name: string; quantity: number }>;
        } | null;
      };
      assert.equal(dataWithYields.mode, "hold_item");
      assert.equal(dataWithYields.target, "Silicate Regolith");
      assert.deepEqual(dataWithYields.properties, [
        { name: "density", value_per_unit: 2650 },
        { name: "entanglement", value_per_unit: 0.7 },
      ]);
      assert.ok(dataWithYields.yields);
      assert.equal(dataWithYields.yields.facility, "Emergency Processor");
      assert.equal(dataWithYields.yields.outputs[0].name, "Silicon carbide");
      assert.equal(dataWithYields.yields.outputs[0].quantity, 148.5);

      // Item with no matching refine recipe -> properties only, yields: null with reason.
      const resNoRecipe = await harness.client.callTool({
        name: "analyze_material",
        arguments: { target: "Thermal Salve" },
      });
      assert.notEqual(resNoRecipe.isError, true);
      const dataNoRecipe = JSON.parse(getTextContent(resNoRecipe)) as {
        properties: Array<{ name: string; value_per_unit: number }>;
        yields: null;
        reason?: string;
      };
      assert.deepEqual(dataNoRecipe.properties, [
        { name: "conductivity", value_per_unit: 1.2 },
      ]);
      assert.equal(dataNoRecipe.yields, null);
      assert.ok(dataNoRecipe.reason && dataNoRecipe.reason.length > 0);

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });

  it("analyze_material rock mode returns uncertainty on unscanned rocks, raw low/high bands on scanned rocks, and clean error on not_a_rock", async () => {
    const harness = await createMockDownstreamHarness({
      get_rock_analysis: {
        inputSchema: {
          ball_id: z.union([z.number(), z.string()]).optional(),
        },
        handler: (args) => {
          const id = String(args.ball_id);
          if (id === "9223372036848705111") {
            return {
              payload: {
                ball_id: "9223372036848705111",
                analyzed: 0,
                solid: 0,
                analyzed_share: 0,
                dwell_s: 0,
                snr: 0,
                lost: false,
                materials: [],
              },
            };
          }
          if (id === "9223372036848705222") {
            return {
              payload: {
                ball_id: "9223372036848705222",
                analyzed: 420,
                solid: 1000,
                analyzed_share: 0.42,
                dwell_s: 12.5,
                snr: 8.5,
                lost: false,
                materials: [
                  {
                    material: "Silicate Regolith",
                    type_id: 96001,
                    type_name: "Silicate Regolith",
                    voxels: 420,
                    share: 1.0,
                    variant: {
                      variant_id: 42,
                      properties: [
                        { property_id: 7, name: "entanglement", low: 0.4, high: 0.9 },
                      ],
                      ruled_out: 3,
                    },
                  },
                ],
              },
            };
          }
          return {
            isError: true,
            payload: {
              code: "game_error",
              detail: { reason: "not_a_rock" },
              message: "No composite rock loaded with that ball id (not_a_rock).",
            },
          };
        },
      },
    });

    try {
      // Unscanned rock (analyzed: 0) -> reports unscanned, no fabricated values/yields.
      const unscannedRes = await harness.client.callTool({
        name: "analyze_material",
        arguments: { target: "9223372036848705111" },
      });
      assert.notEqual(unscannedRes.isError, true);
      const unscanned = JSON.parse(getTextContent(unscannedRes)) as {
        mode: string;
        scanned: boolean;
        analyzed: number;
        composition: unknown[];
        yields: null;
        uncertainty_note: string;
      };
      assert.equal(unscanned.mode, "rock");
      assert.equal(unscanned.scanned, false);
      assert.equal(unscanned.analyzed, 0);
      assert.deepEqual(unscanned.composition, []);
      assert.equal(unscanned.yields, null);
      assert.match(unscanned.uncertainty_note, /unscanned|analyzed: 0/i);

      // Scanned rock -> low/high property bands returned verbatim with uncertainty note.
      const scannedRes = await harness.client.callTool({
        name: "analyze_material",
        arguments: { target: "9223372036848705222" },
      });
      assert.notEqual(scannedRes.isError, true);
      const scanned = JSON.parse(getTextContent(scannedRes)) as {
        scanned: boolean;
        yields: null;
        uncertainty_note: string;
        composition: Array<{
          material: string;
          variant?: {
            property_bands: Array<{ name: string; low: number; high: number }>;
          };
        }>;
      };
      assert.equal(scanned.scanned, true);
      assert.equal(scanned.yields, null);
      assert.match(scanned.uncertainty_note, /low\/high|uncertainty|never exact/i);
      assert.deepEqual(scanned.composition[0].variant?.property_bands, [
        { property_id: 7, name: "entanglement", low: 0.4, high: 0.9 },
      ]);

      // not_a_rock -> clean structured error contract.
      const notARockRes = await harness.client.callTool({
        name: "analyze_material",
        arguments: { target: "9223372036848705999" },
      });
      assert.equal(notARockRes.isError, true);
      const notARockErr = JSON.parse(getTextContent(notARockRes)) as {
        error: { code: string; message: string; retryable: boolean };
      };
      assert.equal(notARockErr.error.code, "capability_unavailable");
      assert.equal(notARockErr.error.retryable, false);
      assert.match(notARockErr.error.message, /not_a_rock/i);

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
      assert.deepEqual(
        [...new Set(harness.calledTools)],
        ["get_rock_analysis"],
      );
    } finally {
      await harness.close();
    }
  });
});

describe("get_status alerts and briefing composition", () => {
  it("fires and suppresses each alert threshold accurately across boundaries", () => {
    // All four metrics right at safe boundary -> zero alerts.
    const nominal = computeStatusAlerts({
      hull_percent: 50,
      fuel: { current: 400, capacity: 600, estimated_minutes_remaining: 120 },
      cargo: { used_m3: 90, capacity_m3: 100 },
      temperature: { internal_k: 500, overheat_at_k: 500, state: "nominal" },
    });
    assert.deepEqual(nominal, []);

    // Null burn rate with full fuel -> no low_fuel alert.
    const parkedFull = computeStatusAlerts({
      hull_percent: 100,
      fuel: { current: 1997, capacity: 1997, estimated_minutes_remaining: null },
      cargo: { used_m3: 1, capacity_m3: 350 },
      temperature: { internal_k: 300, overheat_at_k: 500, state: "nominal" },
    });
    assert.deepEqual(parkedFull, []);

    // Heat over threshold only (> 500 K).
    const overheat = computeStatusAlerts({
      hull_percent: 80,
      fuel: { current: 400, capacity: 600, estimated_minutes_remaining: 300 },
      cargo: { used_m3: 10, capacity_m3: 100 },
      temperature: { internal_k: 500.1, overheat_at_k: 500, state: "overheated" },
    });
    assert.deepEqual(
      overheat.map((a) => a.code),
      ["overheat"],
    );

    // Fuel under 2 hours only (< 120 min).
    const lowFuel = computeStatusAlerts({
      hull_percent: 80,
      fuel: { current: 100, capacity: 600, estimated_minutes_remaining: 119 },
      cargo: { used_m3: 10, capacity_m3: 100 },
      temperature: { internal_k: 300, overheat_at_k: 500, state: "nominal" },
    });
    assert.deepEqual(
      lowFuel.map((a) => a.code),
      ["low_fuel"],
    );

    // Empty fuel tank with null burn rate -> critical low_fuel alert.
    const emptyFuel = computeStatusAlerts({
      hull_percent: 80,
      fuel: { current: 0, capacity: 600, estimated_minutes_remaining: null },
      cargo: { used_m3: 10, capacity_m3: 100 },
    });
    assert.deepEqual(
      emptyFuel.map((a) => ({ code: a.code, severity: a.severity })),
      [{ code: "low_fuel", severity: "critical" }],
    );

    // Hull under 50% only.
    const lowHull = computeStatusAlerts({
      hull_percent: 49.9,
      fuel: { current: 400, capacity: 600, estimated_minutes_remaining: 300 },
      cargo: { used_m3: 10, capacity_m3: 100 },
      temperature: { internal_k: 300, overheat_at_k: 500, state: "nominal" },
    });
    assert.deepEqual(
      lowHull.map((a) => a.code),
      ["low_hull"],
    );

    // Cargo over 90% full only.
    const cargoFull = computeStatusAlerts({
      hull_percent: 80,
      fuel: { current: 400, capacity: 600, estimated_minutes_remaining: 300 },
      cargo: { used_m3: 90.1, capacity_m3: 100 },
      temperature: { internal_k: 300, overheat_at_k: 500, state: "nominal" },
    });
    assert.deepEqual(
      cargoFull.map((a) => a.code),
      ["cargo_nearly_full"],
    );

    // All four crossed simultaneously -> all four fire.
    const allFour = computeStatusAlerts({
      hull_percent: 20,
      fuel: { current: 20, capacity: 600, estimated_minutes_remaining: 15 },
      cargo: { used_m3: 99, capacity_m3: 100 },
      temperature: { internal_k: 1600, overheat_at_k: 500, state: "critical" },
    });
    assert.deepEqual(
      allFour.map((a) => ({ code: a.code, severity: a.severity })),
      [
        { code: "overheat", severity: "critical" },
        { code: "low_fuel", severity: "critical" },
        { code: "low_hull", severity: "critical" },
        { code: "cargo_nearly_full", severity: "critical" },
      ],
    );
  });

  it("composes get_status from ship_state + objectives + schemas(max_missing: 2) with allowlist compliance and sanitization", async () => {
    const harness = await createMockDownstreamHarness({
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 1200, // 40% hull -> low_hull
          fuel: 100,
          fuel_capacity: 1000,
          fuel_burn_per_minute: 1.0,
          fuel_minutes_left: 90, // 1.5h -> low_fuel
          cargo_used: 95,
          cargo_capacity: 100, // 95% -> cargo_nearly_full
          power_load: 0.2,
          power_output: 0.55,
          capacitor: 250,
          capacitor_capacity: 250,
          ship_name: "Private Ship Name",
          position: [1, 2, 3],
        },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              type_name: "Cutting Laser",
              online: true,
              active: false,
              power_draw: 0.05,
              placement: { facing: "x+", x: 1, y: 2 },
            },
            {
              type_name: "CHISTA",
              online: false,
              active: false,
              power_draw: 0.01,
              placement: { rotation: 0, x: 0, y: 0 },
            },
          ],
        },
      }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: { section_count: 1, interior_modules: 1, exterior_modules: 1, sections: [] },
      }),
      get_temperature: () => ({
        payload: {
          internal: 719.4, // > 500 -> overheat
          external: 712.2,
          overheat_at: 500,
          state: "overheated",
        },
      }),
      list_objectives: () => ({
        payload: {
          completed: 5,
          total: 20,
          objectives: [
            {
              key: "shelter",
              title: "Shelter",
              completed: false,
              tasks: [
                { title: "Print Displacement Shield", completed: true, marker: true },
                { title: "Install Displacement Shield", completed: false, marker: true },
              ],
            },
          ],
        },
      }),
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 201, name: "Emergency Processor", online: true },
            { job: null, module_id: 202, name: "Emergency Printer", online: false },
          ],
        },
      }),
      list_cargo: () => ({
        payload: {
          items: [
            {
              item_id: 1,
              type_id: 100,
              type_name: "Raw Ore",
              quantity: 200,
              unit: "kg",
              volume: 1.0,
              is_fuel: false,
            },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: (args) => {
          if (Number(args.module_id) === 201) {
            return {
              payload: {
                module_id: 201,
                recipes: [
                  {
                    recipe_id: 10,
                    name: "Refine Alloy",
                    kind: "refine",
                    inputs_per_run: [
                      { index: 0, type_id: 100, name: "Raw Ore", per_run: 50, unit: "kg" },
                    ],
                    outputs_per_run: [
                      { index: 0, type_id: 200, name: "Refined Alloy", per_run: 10, unit: "kg" },
                    ],
                  },
                ],
              },
            };
          }
          return {
            payload: {
              module_id: 202,
              recipes: [
                {
                  recipe_id: 20,
                  name: "Displacement Shield",
                  kind: "print",
                  inputs_per_run: [
                    { index: 0, type_id: 200, name: "Refined Alloy", per_run: 10, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
                {
                  recipe_id: 21,
                  name: "Too Far Away",
                  kind: "print",
                  inputs_per_run: [
                    { index: 0, type_id: 301, name: "Missing A", per_run: 1, unit: "units" },
                    { index: 1, type_id: 302, name: "Missing B", per_run: 1, unit: "units" },
                    { index: 2, type_id: 303, name: "Missing C", per_run: 1, unit: "units" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 999, name: "Too Far Away", per_run: 1, unit: "units" },
                  ],
                },
              ],
            },
          };
        },
      },
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          recipe_id: z.union([z.number(), z.string()]).optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
        },
        handler: () => ({
          payload: { runs: 4, max_runs: 4, seconds: 60, outputs: [] },
        }),
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "get_status",
        arguments: {},
      });
      assert.notEqual(res.isError, true);
      const briefing = JSON.parse(getTextContent(res)) as {
        alerts: Array<{ code: string }>;
        ship: {
          hull_percent: number;
          cargo: { fill_percent: number };
          modules_summary: { total: number; powered: number; offline: number };
        };
        top_objectives: Array<{
          title: string;
          next_step: string | null;
          steps_done: number;
          steps_total: number;
        }>;
        near_miss_schemas: Array<{
          name: string;
          missing_count: number;
          missing: Array<{ producible: boolean }>;
        }>;
        craftable_count: number;
      };

      assert.deepEqual(
        briefing.alerts.map((a) => a.code),
        ["overheat", "low_fuel", "low_hull", "cargo_nearly_full"],
      );
      assert.equal(briefing.ship.hull_percent, 40);
      assert.equal(briefing.ship.cargo.fill_percent, 95);
      assert.deepEqual(briefing.ship.modules_summary, {
        total: 2,
        powered: 1,
        offline: 1,
      });
      assert.deepEqual(briefing.top_objectives, [
        {
          title: "Shelter",
          done: false,
          next_step: "Install Displacement Shield",
          steps_done: 1,
          steps_total: 2,
        },
      ]);
      // max_missing: 2 includes Displacement Shield (1 missing) and excludes Too Far Away (3 missing).
      assert.equal(briefing.craftable_count, 1);
      assert.deepEqual(
        briefing.near_miss_schemas.map((s) => s.name),
        ["Displacement Shield"],
      );
      assert.equal(briefing.near_miss_schemas[0].missing[0].producible, true);

      // Sanitization & allowlist checks.
      const keys = collectAllKeys(briefing);
      for (const k of ["ship_name", "position", "marker", "markers", "x", "y", "z"]) {
        assert.equal(keys.has(k), false, `get_status must not leak "${k}"`);
      }
      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });
});

describe("CLI doctor diagnostics (mocked downstream)", () => {
  async function createDoctorDownstream(
    handlers: Record<string, MockDownstreamToolDef>,
  ) {
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-doctor-downstream",
      version: "0.1.0",
    });

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      const inputSchema =
        typeof def === "function" ? {} : (def.inputSchema ?? {});
      downstreamServer.registerTool(
        toolName,
        {
          title: toolName,
          description: `Mock doctor tool ${toolName}`,
          inputSchema,
        },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const res = await handler(args ?? {});
          const text =
            typeof res.payload === "string"
              ? res.payload
              : JSON.stringify(res.payload);
          return {
            ...(res.isError ? { isError: true } : {}),
            content: [{ type: "text" as const, text }],
          };
        },
      );
    }

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(serverTransport);

    return {
      calledTools,
      createDownstream: () => new DownstreamClient({ transport: clientTransport }),
      closeServer: () => downstreamServer.close(),
    };
  }

  it("fails Check 1 when ghostprotocol.exe does not exist and never spawns downstream", async () => {
    let downstreamCreated = false;
    const report = await runDoctor({
      binaryPath: "E:\\Missing\\ghostprotocol.exe",
      fileExists: () => false,
      createDownstream: () => {
        downstreamCreated = true;
        throw new Error("should not spawn");
      },
    });

    assert.equal(report.ok, false);
    assert.equal(downstreamCreated, false);
    assert.equal(report.checks.length, 1);
    assert.equal(report.checks[0].id, "binary_exists");
    assert.equal(report.checks[0].passed, false);
    assert.match(report.checks[0].fix ?? "", /GHOSTPROTOCOL_PATH/);
  });

  it("fails Check 2 on no_client with a log-into-game fix", async () => {
    const mock = await createDoctorDownstream({
      available_commands: {
        inputSchema: { only_available: z.boolean().optional() },
        handler: () => ({
          isError: true,
          payload: { code: "no_client", message: "EVE Frontier is not running." },
        }),
      },
    });

    try {
      const report = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: mock.createDownstream,
      });

      assert.equal(report.ok, false);
      assert.deepEqual(
        report.checks.map((c) => ({ id: c.id, passed: c.passed })),
        [
          { id: "binary_exists", passed: true },
          { id: "client_and_character", passed: false },
        ],
      );
      assert.match(report.checks[1].fix ?? "", /log into the game/i);
      assert.equal(
        mock.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await mock.closeServer();
    }
  });

  it("fails Check 3 on not_paired with the exact pair command and does not retry", async () => {
    const binaryPath = "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe";
    const mock = await createDoctorDownstream({
      available_commands: {
        inputSchema: { only_available: z.boolean().optional() },
        handler: () => ({
          isError: true,
          payload: { code: "not_paired", message: "Program is not paired." },
        }),
      },
      list_objectives: () => ({ payload: { objectives: [] } }),
    });

    try {
      const report = await runDoctor({
        binaryPath,
        fileExists: () => true,
        createDownstream: mock.createDownstream,
      });

      assert.equal(report.ok, false);
      const observeCheck = report.checks.find((c) => c.id === "observe_scope");
      assert.ok(observeCheck);
      assert.equal(observeCheck.passed, false);
      assert.equal(
        observeCheck.fix?.includes(buildPairCommand(binaryPath)),
        true,
      );
      // Must NOT retry downstream after not_paired refusal.
      assert.deepEqual(mock.calledTools, ["available_commands"]);
    } finally {
      await mock.closeServer();
    }
  });

  it("fails Check 3 on api_disabled with Settings fix and does not retry", async () => {
    const mock = await createDoctorDownstream({
      available_commands: {
        inputSchema: { only_available: z.boolean().optional() },
        handler: () => ({
          isError: true,
          payload: { code: "api_disabled", message: "API disabled server-side." },
        }),
      },
    });

    try {
      const report = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: mock.createDownstream,
      });

      assert.equal(report.ok, false);
      const observeCheck = report.checks.find((c) => c.id === "observe_scope");
      assert.ok(observeCheck);
      assert.equal(observeCheck.passed, false);
      assert.match(observeCheck.fix ?? "", /Allow external programs.*Settings/i);
      assert.deepEqual(mock.calledTools, ["available_commands"]);
    } finally {
      await mock.closeServer();
    }
  });

  it("fails Check 4 on no_ship with a board-a-ship fix", async () => {
    const mock = await createDoctorDownstream({
      available_commands: {
        inputSchema: { only_available: z.boolean().optional() },
        handler: () => ({
          payload: {
            commands: [],
            situation: { not_in_game: false, ship: true },
          },
        }),
      },
      list_objectives: () => ({ payload: { objectives: [] } }),
      get_vitals: () => ({
        isError: true,
        payload: {
          code: "game_error",
          detail: { reason: "no_ship" },
          message: "You have no ship: it was destroyed or never boarded",
        },
      }),
    });

    try {
      const report = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: mock.createDownstream,
      });

      assert.equal(report.ok, false);
      assert.deepEqual(
        report.checks.map((c) => ({ id: c.id, passed: c.passed })),
        [
          { id: "binary_exists", passed: true },
          { id: "client_and_character", passed: true },
          { id: "observe_scope", passed: true },
          { id: "ship_boarded", passed: false },
        ],
      );
      assert.match(report.checks[3].fix ?? "", /board a ship/i);
      assert.equal(
        mock.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await mock.closeServer();
    }
  });

  it("passes all four checks in order when binary, client, observe pairing, and boarded ship are healthy", async () => {
    const mock = await createDoctorDownstream({
      available_commands: {
        inputSchema: { only_available: z.boolean().optional() },
        handler: () => ({
          payload: {
            commands: [],
            situation: { not_in_game: false, ship: true },
          },
        }),
      },
      list_objectives: () => ({ payload: { objectives: [] } }),
      get_vitals: () => ({
        payload: { hull_hp: 2100, hull_damage: 0 },
      }),
    });

    try {
      const report = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: mock.createDownstream,
      });

      assert.equal(report.ok, true);
      assert.deepEqual(
        report.checks.map((c) => ({ id: c.id, passed: c.passed })),
        [
          { id: "binary_exists", passed: true },
          { id: "client_and_character", passed: true },
          { id: "observe_scope", passed: true },
          { id: "ship_boarded", passed: true },
        ],
      );
      assert.deepEqual(mock.calledTools, [
        "available_commands",
        "list_objectives",
        "get_vitals",
      ]);
      assert.equal(
        mock.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );

      const formatted = formatDoctorReport(report);
      assert.match(formatted, /\[PASS\] Ghost Protocol binary/);
      assert.match(formatted, /All checks passed\./);
    } finally {
      await mock.closeServer();
    }
  });
});

describe("CLI setup guide", () => {
  it("prints all four steps with --scopes observe pair command, all three client configs, resolved path, and zero downstream calls", () => {
    let downstreamTouched = false;
    const origConnect = DownstreamClient.prototype.connect;
    const origCallTool = DownstreamClient.prototype.callTool;
    DownstreamClient.prototype.connect = async function () {
      downstreamTouched = true;
    };
    DownstreamClient.prototype.callTool = async function () {
      downstreamTouched = true;
      return {} as never;
    };

    try {
      const distPath = resolveDistIndexPath();
      assert.equal(path.isAbsolute(distPath), true);
      assert.equal(distPath.endsWith(path.join("dist", "index.js")), true);

      const output = formatSetupGuide({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        distIndexPath: distPath,
      });

      // Step 1: Settings > GHOST PROTOCOL + Allow external programs
      assert.match(output, /Step 1:/);
      assert.match(output, /Settings > GHOST PROTOCOL/);
      assert.match(output, /Allow external programs/);

      // Step 2: PowerShell pair command with --scopes observe & character placeholder
      assert.match(output, /Step 2:/);
      assert.match(output, /--program muaddib/);
      assert.match(output, /MUADDIB_PROGRAM/);
      assert.match(output, /"Your Character Name"/);
      assert.match(output, /pair --scopes observe/);

      // Step 3: All three MCP client configs with valid JSON & resolved dist/index.js path
      assert.match(output, /Step 3:/);
      assert.match(output, /Antigravity/);
      assert.match(output, /Claude Desktop/);
      assert.match(output, /Cursor/);
      assert.match(output, /Adjust the path/i);

      const expectedConfig = buildClientConfigJson(distPath);
      const parsed = JSON.parse(expectedConfig) as {
        mcpServers: {
          "ghost-protocol": { command: string; args: string[] };
        };
      };
      assert.equal(parsed.mcpServers["ghost-protocol"].command, "node");
      assert.deepEqual(parsed.mcpServers["ghost-protocol"].args, [distPath]);

      const occurrences = output.split(expectedConfig).length - 1;
      assert.equal(
        occurrences,
        3,
        "Setup output should include the resolved JSON config block for all three clients",
      );

      // Step 4: doctor verification
      assert.match(output, /Step 4:/);
      assert.match(output, /doctor/);

      // Pure printing: zero downstream calls.
      assert.equal(downstreamTouched, false);
    } finally {
      DownstreamClient.prototype.connect = origConnect;
      DownstreamClient.prototype.callTool = origCallTool;
    }
  });
});

describe("CLI watch mode", () => {
  async function createWatchDownstream(
    handlers: Record<string, MockDownstreamToolDef>,
  ) {
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-watch-downstream",
      version: "0.1.0",
    });

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      const inputSchema =
        typeof def === "function" ? {} : (def.inputSchema ?? {});
      downstreamServer.registerTool(
        toolName,
        {
          title: toolName,
          description: `Mock watch tool ${toolName}`,
          inputSchema,
        },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const res = await handler(args ?? {});
          const text =
            typeof res.payload === "string"
              ? res.payload
              : JSON.stringify(res.payload);
          return {
            ...(res.isError ? { isError: true } : {}),
            content: [{ type: "text" as const, text }],
          };
        },
      );
    }

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(serverTransport);

    return {
      calledTools,
      createDownstream: () => new DownstreamClient({ transport: clientTransport }),
      closeServer: () => downstreamServer.close(),
    };
  }

  it("parses watch CLI arguments with default 15s interval", () => {
    assert.deepEqual(parseWatchArgs([]), {
      intervalSeconds: 15,
      mock: false,
      notify: false,
    });
    assert.deepEqual(parseWatchArgs(["--interval", "5", "--mock", "--notify"]), {
      intervalSeconds: 5,
      mock: true,
      notify: true,
    });
    assert.deepEqual(parseWatchArgs(["--interval=2.5"]), {
      intervalSeconds: 2.5,
      mock: false,
      notify: false,
    });
  });

  it("alerts once per threshold crossing and re-arms after recovery across heat, fuel, hull, and cargo", () => {
    const tracker = new WatchAlertTracker();
    const base = {
      vitals: {
        hull_hp: 1000,
        hull_damage: 0,
        fuel: 400,
        fuel_capacity: 600,
        fuel_minutes_left: 150,
        cargo_used: 50,
        cargo_capacity: 100,
      },
      temperature: { internal: 400, external: 390, overheat_at: 500, state: "nominal" },
    };

    // Baseline: nominal -> zero alerts.
    assert.deepEqual(tracker.evaluate(base), []);

    // Heat crosses > 500 K -> fires once; staying hot does not refire; cools -> re-arms; crosses again -> fires again.
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          temperature: { internal: 520, external: 510, overheat_at: 500, state: "overheated" },
        })
        .map((a) => a.code),
      ["overheat"],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        temperature: { internal: 590, external: 580, overheat_at: 500, state: "overheated" },
      }),
      [],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        temperature: { internal: 450, external: 440, overheat_at: 500, state: "nominal" },
      }),
      [],
    );
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          temperature: { internal: 510, external: 500, overheat_at: 500, state: "overheated" },
        })
        .map((a) => a.code),
      ["overheat"],
    );
    // Cool back down for next checks.
    assert.deepEqual(tracker.evaluate(base), []);

    // Fuel under 2h -> fires once; stays under 2h -> silent; under 30m -> fires critical once; refuels -> re-arms.
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, fuel_minutes_left: 90 },
        })
        .map((a) => a.code),
      ["low_fuel_2h"],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, fuel_minutes_left: 80 },
      }),
      [],
    );
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, fuel_minutes_left: 25 },
        })
        .map((a) => ({ code: a.code, severity: a.severity })),
      [{ code: "low_fuel_30m", severity: "critical" }],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, fuel_minutes_left: 15 },
      }),
      [],
    );
    // Refuel above 2h -> re-arms cleanly.
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, fuel_minutes_left: 180 },
      }),
      [],
    );
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, fuel_minutes_left: 110 },
        })
        .map((a) => a.code),
      ["low_fuel_2h"],
    );
    assert.deepEqual(tracker.evaluate(base), []);

    // Hull drops -> fires once per drop, silent while steady, re-arms when repaired.
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, hull_damage: 200 }, // 80%
        })
        .map((a) => a.code),
      ["hull_drop"],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, hull_damage: 200 }, // still 80%
      }),
      [],
    );
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, hull_damage: 600 }, // 40%
        })
        .map((a) => ({ code: a.code, severity: a.severity })),
      [{ code: "hull_drop", severity: "critical" }],
    );
    // Repair back to 100% -> silent; drop to 95% -> fires again.
    assert.deepEqual(tracker.evaluate(base), []);
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, hull_damage: 50 }, // 95%
        })
        .map((a) => a.code),
      ["hull_drop"],
    );
    assert.deepEqual(tracker.evaluate(base), []);

    // Cargo over 90% -> fires once; stays over 90% -> silent; unloads -> re-arms; crosses again -> fires again.
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, cargo_used: 92 },
        })
        .map((a) => a.code),
      ["cargo_nearly_full"],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, cargo_used: 97 },
      }),
      [],
    );
    assert.deepEqual(
      tracker.evaluate({
        ...base,
        vitals: { ...base.vitals, cargo_used: 70 },
      }),
      [],
    );
    assert.deepEqual(
      tracker
        .evaluate({
          ...base,
          vitals: { ...base.vitals, cargo_used: 91 },
        })
        .map((a) => a.code),
      ["cargo_nearly_full"],
    );
  });

  it("exits 1 with doctor fix and zero retries on terminal refusals (api_disabled, not_paired)", async () => {
    for (const tc of [
      {
        code: "api_disabled",
        message: "Ghost Protocol API disabled server-side.",
        expectedFix: /Allow external programs.*Settings/i,
      },
      {
        code: "not_paired",
        message: "Program is not paired.",
        expectedFix: /--program muaddib pair --scopes observe/,
      },
    ]) {
      const mock = await createWatchDownstream({
        get_vitals: () => ({
          isError: true,
          payload: { code: tc.code, message: tc.message },
        }),
        get_temperature: () => ({
          isError: true,
          payload: { code: tc.code, message: tc.message },
        }),
      });

      const stderrLines: string[] = [];
      try {
        const result = await runWatch({
          intervalSeconds: 1,
          maxPolls: 5,
          binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
          createDownstream: mock.createDownstream,
          writeLine: () => {},
          writeError: (line) => stderrLines.push(line),
          sleep: async () => {},
        });

        assert.equal(result.exitCode, 1, tc.code);
        assert.equal(result.polls, 1, `${tc.code}: must not retry loop`);
        assert.match(stderrLines.join("\n"), tc.expectedFix, tc.code);
        assert.equal(
          mock.calledTools.every((t) => isAllowedDownstreamTool(t)),
          true,
          tc.code,
        );
      } finally {
        await mock.closeServer();
      }
    }
  });

  it("--mock heat ramp emits overheat alert with timestamp once per crossing without spawning downstream", async () => {
    const stdoutLines: string[] = [];
    const result = await runWatch({
      mock: true,
      intervalSeconds: 1,
      maxPolls: 5,
      writeLine: (line) => stdoutLines.push(line),
      writeError: () => {},
      sleep: async () => {},
      now: () => new Date("2026-12-16T16:15:00.000Z"),
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.polls, 5);
    assert.deepEqual(
      result.alerts.map((a) => a.code),
      ["overheat"],
    );
    const alertLines = stdoutLines.filter((l) => l.includes("[overheat]"));
    assert.equal(alertLines.length, 1);
    assert.match(
      alertLines[0],
      /^\[2026-12-16T16:15:00\.000Z\] \[WARNING\] \[overheat\]/,
    );
  });

  it("polls only allowlisted get_vitals and get_temperature and exits 0 cleanly on abort (Ctrl+C)", async () => {
    const mock = await createWatchDownstream({
      get_vitals: () => ({
        payload: {
          hull_hp: 2100,
          hull_damage: 0,
          fuel: 1000,
          fuel_capacity: 2000,
          fuel_minutes_left: 500,
          cargo_used: 10,
          cargo_capacity: 350,
        },
      }),
      get_temperature: () => ({
        payload: {
          internal: 350,
          external: 340,
          overheat_at: 500,
          state: "nominal",
        },
      }),
    });

    const controller = new AbortController();
    try {
      const result = await runWatch({
        intervalSeconds: 15,
        createDownstream: mock.createDownstream,
        writeLine: () => {},
        writeError: () => {},
        signal: controller.signal,
        sleep: async () => {
          controller.abort();
        },
      });

      assert.equal(result.exitCode, 0);
      assert.equal(result.terminatedReason, "aborted");
      assert.equal(result.polls, 1);
      assert.deepEqual(
        [...new Set(mock.calledTools)].sort(),
        ["get_temperature", "get_vitals"],
      );
      assert.equal(
        mock.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await mock.closeServer();
    }
  });
});

describe("v0.3 planner tools (plan_craft & plan_session)", () => {
  it("plan_craft expands a two-level chain, picks fewest-missing alternative, subtracts non-fuel cargo, and excludes fuel", async () => {
    const previewItemIds: unknown[] = [];

    const harness = await createMockDownstreamHarness({
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 201, name: "Emergency Processor", online: true },
            { job: null, module_id: 202, name: "Emergency Printer", online: true },
          ],
        },
      }),
      list_cargo: () => ({
        payload: {
          items: [
            {
              item_id: 1,
              type_id: 100,
              type_name: "Raw Ore",
              quantity: 30,
              unit: "kg",
              is_fuel: false,
            },
            {
              item_id: 2,
              type_id: 101,
              type_name: "Silicon carbide",
              quantity: 20,
              unit: "kg",
              is_fuel: false,
            },
            // Fuel stack: must NEVER be subtracted from shopping_list or passed to preview_recipe.
            {
              item_id: 3,
              type_id: 500,
              type_name: "Crude Fuel",
              quantity: 500,
              unit: "kg",
              is_fuel: true,
            },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: (args) => {
          if (Number(args.module_id) === 201) {
            return {
              payload: {
                module_id: 201,
                recipes: [
                  {
                    recipe_id: 1001,
                    name: "Refine Metal",
                    kind: "refine",
                    run_seconds: 20,
                    inputs_per_run: [
                      { index: 0, type_id: 100, name: "Raw Ore", per_run: 50, unit: "kg" },
                    ],
                    outputs_per_run: [
                      { index: 0, type_id: 200, name: "Refined Metal", per_run: 10, unit: "kg" },
                    ],
                  },
                ],
              },
            };
          }
          return {
            payload: {
              module_id: 202,
              recipes: [
                {
                  recipe_id: 2001,
                  name: "Print Core Part",
                  kind: "print",
                  run_seconds: 30,
                  inputs_per_run: [
                    { index: 0, type_id: 200, name: "Refined Metal", per_run: 10, unit: "kg" },
                    { index: 1, type_id: 500, name: "Crude Fuel", per_run: 5, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 300, name: "Core Part", per_run: 1, unit: "units" },
                  ],
                },
                // Best recipe (2 inputs, 1 already in cargo for qty 1 -> fewer missing)
                {
                  recipe_id: 2002,
                  name: "Displacement Shield (Standard)",
                  kind: "print",
                  run_seconds: 60,
                  inputs_per_run: [
                    { index: 0, type_id: 300, name: "Core Part", per_run: 1, unit: "units" },
                    { index: 1, type_id: 101, name: "Silicon carbide", per_run: 20, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
                // Alternative recipe (3 missing inputs)
                {
                  recipe_id: 2003,
                  name: "Displacement Shield (Exotic)",
                  kind: "print",
                  run_seconds: 80,
                  inputs_per_run: [
                    { index: 0, type_id: 300, name: "Core Part", per_run: 1, unit: "units" },
                    { index: 1, type_id: 991, name: "Rare Relic", per_run: 1, unit: "units" },
                    { index: 2, type_id: 992, name: "Exotic Dust", per_run: 5, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
              ],
            },
          };
        },
      },
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          recipe_id: z.union([z.number(), z.string()]).optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
          runs: z.number().optional(),
        },
        handler: (args) => {
          previewItemIds.push(args.item_ids);
          return { payload: { runs: 1, seconds: 20, outputs: [] } };
        },
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "plan_craft",
        arguments: { target: "Displacement Shield", quantity: 2 },
      });

      assert.notEqual(res.isError, true);
      const plan = JSON.parse(getTextContent(res)) as {
        found: boolean;
        selected_recipe: { recipe: string };
        alternatives: Array<{ recipe: string }>;
        steps: Array<{
          depth: number;
          facility: string;
          recipe: string;
          runs: number;
          yield_source: string;
          estimate_note?: string;
        }>;
        shopping_list: Array<{
          name: string;
          quantity_needed: number;
          have_in_cargo: number;
          unit: string;
        }>;
        total_time_seconds: number;
        blockers: unknown[];
      };

      assert.equal(plan.found, true);
      assert.equal(plan.selected_recipe.recipe, "Displacement Shield (Standard)");
      assert.deepEqual(
        plan.alternatives.map((a) => a.recipe),
        ["Displacement Shield (Exotic)"],
      );

      // Two-level chain ordered deepest dependency first -> final target last.
      assert.deepEqual(
        plan.steps.map((s) => ({ recipe: s.recipe, depth: s.depth, runs: s.runs })),
        [
          { recipe: "Refine Metal", depth: 2, runs: 2 },
          { recipe: "Print Core Part", depth: 1, runs: 2 },
          { recipe: "Displacement Shield (Standard)", depth: 0, runs: 2 },
        ],
      );
      // 2*20 + 2*30 + 2*60 = 220s
      assert.equal(plan.total_time_seconds, 220);

      // Shopping list subtracts non-fuel cargo (Raw Ore: 100-30=70, Silicon carbide: 40-20=20)
      // and EXCLUDES is_fuel Crude Fuel (full 10 kg needed, have_in_cargo: 0).
      assert.deepEqual(
        plan.shopping_list.map((s) => ({
          name: s.name,
          needed: s.quantity_needed,
          have: s.have_in_cargo,
        })),
        [
          { name: "Crude Fuel", needed: 10, have: 0 },
          { name: "Raw Ore", needed: 70, have: 30 },
          { name: "Silicon carbide", needed: 20, have: 20 },
        ],
      );

      // Inputs not fully in hold -> steps marked as estimates, never invented yields.
      for (const s of plan.steps) {
        assert.equal(s.yield_source, "estimate");
        assert.ok(s.estimate_note && s.estimate_note.length > 0);
      }

      // Fuel stack id 3 was never sent to preview_recipe.
      assert.equal(JSON.stringify(previewItemIds).includes("3"), false);

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });

  it("plan_craft terminates cleanly on recipe cycles and surfaces cycle_detected blocker", async () => {
    const harness = await createMockDownstreamHarness({
      list_industry: () => ({
        payload: {
          modules: [{ job: null, module_id: 201, name: "Emergency Printer", online: true }],
        },
      }),
      list_cargo: () => ({ payload: { items: [] } }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({
          payload: {
            module_id: 201,
            recipes: [
              {
                recipe_id: 1,
                name: "Make Alpha",
                kind: "print",
                run_seconds: 10,
                inputs_per_run: [{ index: 0, type_id: 2, name: "Beta", per_run: 1, unit: "units" }],
                outputs_per_run: [{ index: 0, type_id: 1, name: "Alpha", per_run: 1, unit: "units" }],
              },
              {
                recipe_id: 2,
                name: "Make Beta",
                kind: "print",
                run_seconds: 10,
                inputs_per_run: [{ index: 0, type_id: 1, name: "Alpha", per_run: 1, unit: "units" }],
                outputs_per_run: [{ index: 0, type_id: 2, name: "Beta", per_run: 1, unit: "units" }],
              },
            ],
          },
        }),
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "plan_craft",
        arguments: { target: "Alpha", quantity: 1 },
      });
      assert.notEqual(res.isError, true);
      const plan = JSON.parse(getTextContent(res)) as {
        found: boolean;
        steps: Array<{ recipe: string }>;
        blockers: Array<{ kind: string }>;
        shopping_list: Array<{ name: string }>;
      };

      assert.equal(plan.found, true);
      assert.equal(
        plan.blockers.some((b) => b.kind === "cycle_detected"),
        true,
      );
      assert.deepEqual(
        plan.steps.map((s) => s.recipe),
        ["Make Beta", "Make Alpha"],
      );
      assert.deepEqual(
        plan.shopping_list.map((s) => s.name),
        ["Alpha"],
      );
    } finally {
      await harness.close();
    }
  });

  it("plan_craft enforces max expansion depth 4 and records depth_limit blocker", async () => {
    // 6-level chain: L0 <- L1 <- L2 <- L3 <- L4 <- L5 <- Raw
    const recipes = [0, 1, 2, 3, 4, 5].map((lvl) => ({
      recipe_id: 500 + lvl,
      name: `Craft L${lvl}`,
      kind: "print",
      run_seconds: 10,
      inputs_per_run: [
        {
          index: 0,
          type_id: 600 + lvl + 1,
          name: lvl === 5 ? "Raw" : `L${lvl + 1}`,
          per_run: 1,
          unit: "units",
        },
      ],
      outputs_per_run: [
        { index: 0, type_id: 600 + lvl, name: `L${lvl}`, per_run: 1, unit: "units" },
      ],
    }));

    const harness = await createMockDownstreamHarness({
      list_industry: () => ({
        payload: {
          modules: [{ job: null, module_id: 201, name: "Emergency Printer", online: true }],
        },
      }),
      list_cargo: () => ({ payload: { items: [] } }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({ payload: { module_id: 201, recipes } }),
      },
    });

    try {
      const res = await harness.client.callTool({
        name: "plan_craft",
        arguments: { target: "L0", quantity: 1 },
      });
      assert.notEqual(res.isError, true);
      const plan = JSON.parse(getTextContent(res)) as {
        steps: Array<{ depth: number; recipe: string }>;
        blockers: Array<{ kind: string; item?: string }>;
        shopping_list: Array<{ name: string }>;
      };

      // Depths 0..4 expanded (5 steps); L5 at depth 5 is NOT expanded.
      assert.equal(plan.steps.length, PLAN_CRAFT_MAX_DEPTH + 1);
      assert.equal(
        Math.max(...plan.steps.map((s) => s.depth)),
        PLAN_CRAFT_MAX_DEPTH,
      );
      assert.deepEqual(
        plan.steps.map((s) => s.recipe),
        ["Craft L4", "Craft L3", "Craft L2", "Craft L1", "Craft L0"],
      );
      assert.equal(
        plan.blockers.some((b) => b.kind === "depth_limit" && b.item === "L5"),
        true,
      );
      assert.deepEqual(
        plan.shopping_list.map((s) => s.name),
        ["L5"],
      );
    } finally {
      await harness.close();
    }
  });

  it("plan_craft treats offline facilities and unknown input shapes as blockers without crashing or calling preview_recipe", async () => {
    const harness = await createMockDownstreamHarness({
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 202, name: "Emergency Printer", online: false },
          ],
        },
      }),
      list_cargo: () => ({ payload: { items: [] } }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({
          payload: {
            module_id: 202,
            recipes: [
              {
                recipe_id: 900,
                name: "Cast Torch",
                kind: "print",
                run_seconds: 40,
                inputs_per_run: [
                  { index: 0, name: "Any item carrying · Resonance", type_id: null, per_run: 0, per_run_m3: 0.002, unit: "kg" },
                  { index: 1, name: "Malformed Slot", type_id: 999, per_run: null, unit: "units" },
                ],
                outputs_per_run: [
                  { index: 0, type_id: 99221, name: "Cast Torch", per_run: 1, unit: "units" },
                ],
              },
            ],
          },
        }),
      },
      preview_recipe: () => ({ payload: { runs: 1, seconds: 40, outputs: [] } }),
    });

    try {
      const res = await harness.client.callTool({
        name: "plan_craft",
        arguments: { target: "Cast Torch", quantity: 1 },
      });
      assert.notEqual(res.isError, true);
      const plan = JSON.parse(getTextContent(res)) as {
        found: boolean;
        steps: Array<{ facility_online: boolean; yield_source: string }>;
        blockers: Array<{ kind: string; message: string }>;
      };

      assert.equal(plan.found, true);
      assert.equal(plan.steps[0].facility_online, false);
      assert.equal(plan.steps[0].yield_source, "estimate");
      assert.equal(
        plan.blockers.some((b) => b.kind === "offline_facility"),
        true,
      );
      assert.equal(
        plan.blockers.some((b) => b.kind === "unknown_input_shape"),
        true,
      );
      // Must NOT invoke preview_recipe for an offline facility.
      assert.equal(harness.calledTools.includes("preview_recipe"), false);
      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });

  it("plan_session composes alerts, goal_state, ordered_next_steps, and safety_notes for a matched goal, and returns closest_matches without fabricating for an unknown goal", async () => {
    const harness = await createMockDownstreamHarness({
      get_vitals: () => ({
        payload: {
          hull_hp: 2100,
          hull_damage: 0,
          fuel: 420,
          fuel_capacity: 600,
          fuel_burn_per_minute: 2.1,
          fuel_minutes_left: 200,
          cargo_used: 18.4,
          cargo_capacity: 60,
          power_load: 0.2,
          power_output: 0.55,
          capacitor: 250,
          capacitor_capacity: 250,
          ship_name: "Hidden Name",
          position: [1, 2, 3],
        },
      }),
      list_modules: () => ({ payload: { modules: [] } }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: { section_count: 1, interior_modules: 0, exterior_modules: 0, sections: [] },
      }),
      get_temperature: () => ({
        payload: { internal: 719.4, external: 712.2, overheat_at: 500, state: "overheated" },
      }),
      list_objectives: () => ({
        payload: {
          completed: 2,
          total: 10,
          objectives: [
            {
              key: "shelter",
              title: "Shelter",
              description: "Build and install a Displacement Shield.",
              completed: false,
              tasks: [
                { title: "Print Displacement Shield", completed: false, marker: true },
                { title: "Install Displacement Shield", completed: false, marker: true },
              ],
            },
          ],
        },
      }),
      list_industry: () => ({
        payload: {
          modules: [
            { job: null, module_id: 201, name: "Emergency Processor", online: true },
            { job: null, module_id: 202, name: "Emergency Printer", online: true },
          ],
        },
      }),
      list_cargo: () => ({
        payload: {
          items: [
            {
              item_id: 1,
              type_id: 101,
              type_name: "Silicon carbide",
              quantity: 50,
              unit: "kg",
              is_fuel: false,
            },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: (args) => {
          if (Number(args.module_id) === 201) {
            return {
              payload: {
                module_id: 201,
                recipes: [
                  {
                    recipe_id: 10,
                    name: "Refine Alloy",
                    kind: "refine",
                    run_seconds: 30,
                    inputs_per_run: [
                      { index: 0, type_id: 100, name: "Raw Ore", per_run: 50, unit: "kg" },
                    ],
                    outputs_per_run: [
                      { index: 0, type_id: 200, name: "Refined Alloy", per_run: 10, unit: "kg" },
                    ],
                  },
                ],
              },
            };
          }
          return {
            payload: {
              module_id: 202,
              recipes: [
                {
                  recipe_id: 20,
                  name: "Mass Displacement Shield",
                  kind: "print",
                  run_seconds: 40,
                  inputs_per_run: [
                    { index: 0, type_id: 101, name: "Silicon carbide", per_run: 25, unit: "kg" },
                    { index: 1, type_id: 200, name: "Refined Alloy", per_run: 10, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
              ],
            },
          };
        },
      },
    });

    try {
      // Matched goal: "displacement shield"
      const matchedRes = await harness.client.callTool({
        name: "plan_session",
        arguments: { goal: "displacement shield" },
      });
      assert.notEqual(matchedRes.isError, true);
      const session = JSON.parse(getTextContent(matchedRes)) as {
        matched: boolean;
        current_alerts: Array<{ code: string }>;
        goal_state: {
          matched_recipe: string | null;
          have: Array<{ name: string; quantity: number }>;
          missing: Array<{ name: string; quantity_needed: number }>;
          producible: Array<{ recipe: string }>;
        } | null;
        ordered_next_steps: Array<{ action: string; description: string }>;
        safety_notes: string[];
      };

      assert.equal(session.matched, true);
      assert.deepEqual(
        session.current_alerts.map((a) => a.code),
        ["overheat"],
      );
      assert.ok(session.goal_state);
      assert.equal(session.goal_state.matched_recipe, "Mass Displacement Shield");
      assert.deepEqual(
        session.goal_state.have.map((h) => ({ name: h.name, quantity: h.quantity })),
        [{ name: "Silicon carbide", quantity: 25 }],
      );
      assert.deepEqual(
        session.goal_state.missing.map((m) => ({ name: m.name, needed: m.quantity_needed })),
        [{ name: "Raw Ore", needed: 50 }],
      );
      assert.deepEqual(
        session.goal_state.producible.map((p) => p.recipe),
        ["Refine Alloy", "Mass Displacement Shield"],
      );
      // Ordered next steps: gather Raw Ore -> refine Alloy -> print Shield -> objective steps
      assert.deepEqual(
        session.ordered_next_steps.map((s) => s.action),
        ["gather", "refine", "print", "objective", "objective"],
      );
      // Safety notes cover heat, fuel hours, and cargo space.
      assert.equal(session.safety_notes.length, 3);
      assert.match(session.safety_notes[0], /heat/i);
      assert.match(session.safety_notes[1], /fuel/i);
      assert.match(session.safety_notes[2], /cargo/i);

      // Sanitization check
      const keys = collectAllKeys(session);
      for (const k of ["ship_name", "position", "marker", "markers", "x", "y", "z"]) {
        assert.equal(keys.has(k), false, `plan_session must not leak "${k}"`);
      }

      // Unknown goal: returns closest_matches, NEVER fabricates a plan.
      const unknownRes = await harness.client.callTool({
        name: "plan_session",
        arguments: { goal: "quantum dreadnought" },
      });
      assert.notEqual(unknownRes.isError, true);
      const unknown = JSON.parse(getTextContent(unknownRes)) as {
        matched: boolean;
        goal_state: unknown;
        ordered_next_steps: unknown[];
        closest_matches?: { objectives: string[]; schemas: string[] };
      };
      assert.equal(unknown.matched, false);
      assert.equal(unknown.goal_state, null);
      assert.deepEqual(unknown.ordered_next_steps, []);
      assert.ok(unknown.closest_matches);
      assert.ok(unknown.closest_matches.objectives.includes("Shelter"));
      assert.ok(unknown.closest_matches.schemas.length > 0);

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });
});

describe("v0.4 MCP prompts, resources, and local journal", () => {
  async function createFullServerHarness(
    bridge: Bridge,
    journalOptions?: { enabled?: boolean; env?: NodeJS.ProcessEnv; filePath?: string; now?: () => Date },
  ) {
    const server = new McpServer({
      name: "muaddib-v04-test",
      version: "0.1.0",
    });
    registerTools(server, bridge, { journal: journalOptions });
    registerPrompts(server);
    registerResources(server, bridge, { journal: journalOptions });

    const client = new Client({
      name: "muaddib-v04-client",
      version: "0.1.0",
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  it("lists all four MCP prompts and renders templated user messages with arguments", async () => {
    const bridge = new MockBridge();
    await bridge.connect();
    const harness = await createFullServerHarness(bridge);

    try {
      const listed = await harness.client.listPrompts();
      assert.deepEqual(
        listed.prompts.map((p) => p.name).sort(),
        [...PROMPT_NAMES].sort(),
      );

      // Verify prompt argument metadata
      const craftMeta = listed.prompts.find((p) => p.name === "crafting-plan");
      assert.ok(craftMeta);
      assert.equal(
        craftMeta.arguments?.some((a) => a.name === "target" && a.required),
        true,
      );
      const huntMeta = listed.prompts.find((p) => p.name === "material-hunt");
      assert.ok(huntMeta);
      assert.equal(
        huntMeta.arguments?.some((a) => a.name === "property"),
        true,
      );

      // 1. morning-briefing
      const morning = await harness.client.getPrompt({
        name: "morning-briefing",
      });
      assert.equal(morning.messages.length, 1);
      assert.equal(morning.messages[0].role, "user");
      const morningText =
        morning.messages[0].content.type === "text"
          ? morning.messages[0].content.text
          : "";
      assert.match(morningText, /advise/);
      assert.match(morningText, /get_status/);
      assert.match(morningText, /alerts.*first/i);
      assert.match(morningText, /never invent.*yields/i);
      assert.match(morningText, /fuel.*never an ingredient/i);

      // 2. safe-to-log-off with optional offline_hours
      const logoff = await harness.client.getPrompt({
        name: "safe-to-log-off",
        arguments: { offline_hours: "8" },
      });
      assert.equal(logoff.messages[0].role, "user");
      const logoffText =
        logoff.messages[0].content.type === "text"
          ? logoff.messages[0].content.text
          : "";
      assert.match(logoffText, /safe_to_log_off/);
      assert.match(logoffText, /get_status/);
      assert.match(logoffText, /8 hour\(s\) offline/);
      assert.match(logoffText, /alerts.*first/i);
      assert.match(logoffText, /never invent yields/i);
      assert.match(logoffText, /fuel.*never an ingredient/i);

      // 3. crafting-plan with target & quantity
      const craft = await harness.client.getPrompt({
        name: "crafting-plan",
        arguments: { target: "Displacement Shield", quantity: "2" },
      });
      assert.equal(craft.messages[0].role, "user");
      const craftText =
        craft.messages[0].content.type === "text"
          ? craft.messages[0].content.text
          : "";
      assert.match(craftText, /plan_craft/);
      assert.match(craftText, /Displacement Shield/);
      assert.match(craftText, /"quantity": 2/);
      assert.match(craftText, /alerts.*first|blockers.*first/i);
      assert.match(craftText, /never invent yields/i);
      assert.match(craftText, /fuel.*never an ingredient/i);

      // 4. material-hunt with property & target
      const hunt = await harness.client.getPrompt({
        name: "material-hunt",
        arguments: { property: "entanglement", target: "C-Salt" },
      });
      assert.equal(hunt.messages[0].role, "user");
      const huntText =
        hunt.messages[0].content.type === "text"
          ? hunt.messages[0].content.text
          : "";
      assert.match(huntText, /get_inventory/);
      assert.match(huntText, /"property_filter": "entanglement"/);
      assert.match(huntText, /analyze_material/);
      assert.match(huntText, /"target": "C-Salt"/);
      assert.match(huntText, /never invent yields/i);
      assert.match(huntText, /fuel.*never an ingredient/i);
    } finally {
      await harness.close();
    }
  });

  it("lists and reads muaddib://status, muaddib://tools, and muaddib://safety with sanitization and allowlist compliance", async () => {
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-v04-downstream",
      version: "0.1.0",
    });

    const handlers: Record<string, MockDownstreamToolDef> = {
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 1100, // 45% hull -> low_hull alert
          fuel: 300,
          fuel_capacity: 600,
          fuel_burn_per_minute: 2.0,
          fuel_minutes_left: 150,
          cargo_used: 20,
          cargo_capacity: 60,
          ship_name: "LEAKED_SHIP_NAME",
          character_name: "LEAKED_PILOT",
          position: [1, 2, 3],
        },
      }),
      list_modules: () => ({ payload: { modules: [] } }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: {
          section_count: 1,
          interior_modules: 0,
          exterior_modules: 0,
          exterior_limit: 2,
          sections: [],
        },
      }),
      get_temperature: () => ({
        payload: { internal: 360, external: 350, overheat_at: 500, state: "nominal" },
      }),
      list_objectives: () => ({
        payload: {
          completed: 0,
          total: 1,
          objectives: [
            {
              key: "obj_1",
              title: "Shelter",
              completed: false,
              tasks: [
                {
                  title: "Print Shield",
                  completed: false,
                  marker: { x: 10, y: 20, z: 30 },
                },
              ],
            },
          ],
        },
      }),
      list_industry: () => ({ payload: { modules: [] } }),
      list_cargo: () => ({ payload: { containers: [], items: [] } }),
    };

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      downstreamServer.registerTool(
        toolName,
        { inputSchema: {} },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const result = await handler(args);
          return {
            isError: result.isError,
            content: [{ type: "text" as const, text: JSON.stringify(result.payload) }],
          };
        },
      );
    }

    const [downClientT, downServerT] = InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(downServerT);
    const downstreamClient = new DownstreamClient({ transport: downClientT });
    const bridge = new GhostProtocolBridge(downstreamClient);
    await bridge.connect();

    const harness = await createFullServerHarness(bridge, { env: {} });

    try {
      const listed = await harness.client.listResources();
      assert.deepEqual(
        listed.resources.map((r) => r.uri).sort(),
        [...RESOURCE_URIS].sort(),
      );

      // muaddib://tools makes zero downstream calls
      const toolsRes = await harness.client.readResource({
        uri: "muaddib://tools",
      });
      assert.equal(calledTools.length, 0);
      const toolsText =
        "text" in toolsRes.contents[0] ? toolsRes.contents[0].text : "";
      const toolsJson = JSON.parse(toolsText) as {
        tool_count: number;
        tools: Array<{ name: string }>;
        prompts: string[];
        resources: string[];
        downstream_allowlist_count: number;
      };
      assert.equal(toolsJson.tool_count, 19);
      assert.equal(toolsJson.prompts.length, 4);
      assert.equal(toolsJson.resources.length, 3);
      assert.equal(toolsJson.downstream_allowlist_count, DOWNSTREAM_ALLOWLIST.length);

      // muaddib://safety makes zero downstream calls and never leaks OS username
      const safetyRes = await harness.client.readResource({
        uri: "muaddib://safety",
      });
      assert.equal(calledTools.length, 0);
      const safetyText =
        "text" in safetyRes.contents[0] ? safetyRes.contents[0].text : "";
      const safetyJson = JSON.parse(safetyText) as {
        local_only: boolean;
        read_only: boolean;
        pairing: { required_scope: string };
        local_journal: {
          default_enabled: boolean;
          currently_enabled: boolean;
          file_location: string;
        };
      };
      assert.equal(safetyJson.local_only, true);
      assert.equal(safetyJson.read_only, true);
      assert.equal(safetyJson.pairing.required_scope, "observe");
      assert.equal(safetyJson.local_journal.default_enabled, false);
      assert.equal(safetyJson.local_journal.currently_enabled, false);
      assert.equal(safetyJson.local_journal.file_location, "~/.muaddib/journal.jsonl");

      // muaddib://status composes live status, strips forbidden keys, and obeys allowlist
      const statusRes = await harness.client.readResource({
        uri: "muaddib://status",
      });
      const statusText =
        "text" in statusRes.contents[0] ? statusRes.contents[0].text : "";
      const statusJson = JSON.parse(statusText) as {
        alerts: Array<{ code: string }>;
        ship: { hull_percent: number };
      };
      assert.equal(statusJson.ship.hull_percent, 45);
      assert.equal(
        statusJson.alerts.some((a) => a.code === "low_hull"),
        true,
      );
      const statusKeys = collectAllKeys(statusJson);
      for (const forbidden of [
        "ship_name",
        "character_name",
        "position",
        "marker",
        "markers",
        "x",
        "y",
        "z",
      ]) {
        assert.equal(
          statusKeys.has(forbidden),
          false,
          `muaddib://status must not leak "${forbidden}"`,
        );
      }
      assert.equal(calledTools.length > 0, true);
      assert.equal(
        calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
      await bridge.close();
      await downstreamServer.close();
    }
  });

  it("local journal is off by default, writes sanitized JSONL only when MUADDIB_JOURNAL=1, and supports CLI tail/--off and doctor reporting", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-journal-test-"));
    const journalPath = path.join(tmpDir, ".muaddib", "journal.jsonl");

    try {
      // 1. Default OFF: env unset or "0" must never create the directory or file
      assert.equal(isJournalEnabled({ env: {} }), false);
      assert.equal(isJournalEnabled({ env: { MUADDIB_JOURNAL: "0" } }), false);
      assert.equal(isJournalEnabled({ env: { MUADDIB_JOURNAL: "1" } }), true);

      const bridgeOff = new MockBridge();
      await bridgeOff.connect();
      const harnessOff = await createFullServerHarness(bridgeOff, {
        env: {},
        filePath: journalPath,
      });

      try {
        await harnessOff.client.callTool({
          name: "plan_craft",
          arguments: { target: "Displacement Shield", quantity: 1 },
        });
        await harnessOff.client.callTool({
          name: "plan_session",
          arguments: { goal: "displacement shield" },
        });
        await runWatch({
          mock: true,
          maxPolls: 5,
          writeLine: () => {},
          writeError: () => {},
          sleep: async () => {},
          journal: { env: {}, filePath: journalPath },
        });
      } finally {
        await harnessOff.close();
      }

      assert.equal(
        fs.existsSync(journalPath),
        false,
        "Journal must NOT create or write file when MUADDIB_JOURNAL is unset",
      );

      // 2. Enabled (MUADDIB_JOURNAL=1): watch alerts, plan_craft, and plan_session write JSONL
      let tick = 0;
      const fixedNow = () => new Date(Date.UTC(2026, 11, 16, 12, 0, tick++));
      const enabledOpts = {
        env: { MUADDIB_JOURNAL: "1" },
        filePath: journalPath,
        now: fixedNow,
      };

      const bridgeOn = new MockBridge();
      await bridgeOn.connect();
      const harnessOn = await createFullServerHarness(bridgeOn, enabledOpts);
      try {
        await harnessOn.client.callTool({
          name: "plan_craft",
          arguments: { target: "Displacement Shield", quantity: 1 },
        });
        await harnessOn.client.callTool({
          name: "plan_session",
          arguments: { goal: "displacement shield" },
        });
        await runWatch({
          mock: true,
          maxPolls: 5,
          writeLine: () => {},
          writeError: () => {},
          sleep: async () => {},
          journal: enabledOpts,
        });
      } finally {
        await harnessOn.close();
      }

      // Also test direct sanitization of forbidden keys on appendJournalEntry
      appendJournalEntry(
        "watch_alert",
        {
          mode: "live",
          alerts: [{ code: "overheat", severity: "warning", message: "Hot" }],
          character_name: "SECRET_PILOT",
          ship_name: "SECRET_SHIP",
          position: { x: 1, y: 2, z: 3 },
          coords: [9, 8, 7],
          other_players: [{ pilot_name: "Bob" }],
          beacons: [{ name: "Enemy Beacon" }],
          nested: { owner_id: 99, markers: [{ x: 1 }], safe: 42 },
        },
        enabledOpts,
      );

      assert.equal(fs.existsSync(journalPath), true);
      const rawLines = fs
        .readFileSync(journalPath, "utf8")
        .trim()
        .split(/\r?\n/);
      // Expect 6 entries: plan_craft, plan_session, watch session_start, 1 mock watch_alert, watch session_end, + 1 direct entry
      assert.equal(rawLines.length, 6);

      const parsed = rawLines.map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.deepEqual(
        parsed.map((e) => e.event),
        [
          "plan_craft",
          "plan_session",
          "session_start",
          "watch_alert",
          "session_end",
          "watch_alert",
        ],
      );
      assert.equal(parsed[0].target, "Displacement Shield");
      assert.equal(parsed[1].goal, "displacement shield");
      assert.equal(parsed[3].mode, "mock");
      assert.equal((parsed[5].nested as { safe: number }).safe, 42);

      // Zero forbidden keys in any written journal line
      const forbiddenJournalKeys = [
        "character_name",
        "character_id",
        "player_name",
        "pilot_name",
        "ship_name",
        "owner",
        "owner_id",
        "position",
        "coords",
        "coordinates",
        "x",
        "y",
        "z",
        "marker",
        "markers",
        "other_players",
        "nearby",
        "beacons",
        "contacts",
      ];
      for (const entry of parsed) {
        const keys = collectAllKeys(entry);
        for (const forbidden of forbiddenJournalKeys) {
          assert.equal(
            keys.has(forbidden),
            false,
            `Journal entry must never persist forbidden key "${forbidden}"`,
          );
        }
      }

      // 3. CLI helpers: parseJournalArgs, journal --tail N, journal --off
      assert.deepEqual(parseJournalArgs([]), { tail: 20, off: false });
      assert.deepEqual(parseJournalArgs(["--tail", "5"]), { tail: 5, off: false });
      assert.deepEqual(parseJournalArgs(["--tail=3"]), { tail: 3, off: false });
      assert.deepEqual(parseJournalArgs(["--off"]), { tail: 20, off: true });

      const tailData = readJournalTail(2, { filePath: journalPath });
      assert.equal(tailData.total, 6);
      assert.equal(tailData.entries.length, 2);

      const tailOut = formatJournalTail(2, enabledOpts);
      assert.match(tailOut, /Showing last 2 of 6/);
      assert.match(tailOut, /\[watch_alert\]/);

      const offOut = formatJournalOffGuide(enabledOpts);
      assert.match(offOut, /MUADDIB_JOURNAL/);
      assert.match(offOut, /Remove-Item Env:MUADDIB_JOURNAL/);
      assert.equal(offOut.includes(journalPath), true);

      // 4. Doctor reports journal state (disabled and enabled) without breaking ok
      const docOff = await runDoctor({
        binaryPath: "E:\\Missing\\ghostprotocol.exe",
        fileExists: () => false,
        journal: { env: {}, filePath: journalPath },
      });
      assert.equal(docOff.journal.enabled, false);
      assert.equal(docOff.journal.path, journalPath);
      assert.match(formatDoctorReport(docOff), /\[INFO\] Local journal: disabled/);

      const docOn = await runDoctor({
        binaryPath: "E:\\Missing\\ghostprotocol.exe",
        fileExists: () => false,
        journal: enabledOpts,
      });
      assert.equal(docOn.journal.enabled, true);
      assert.equal(docOn.journal.exists, true);
      assert.match(
        formatDoctorReport(docOn),
        /\[INFO\] Local journal: enabled \(MUADDIB_JOURNAL=1\)/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Pairing rename (muaddib / MUADDIB_PROGRAM) & safe_to_log_off", () => {
  it("uses muaddib as default spawn program, honors MUADDIB_PROGRAM override, and includes legacy revocation note in doctor not_paired fix", async () => {
    // 1. Default spawn args
    assert.deepEqual([...GHOSTPROTOCOL_ARGS], ["--program", "muaddib", "mcp"]);
    assert.equal(resolveProgramName(undefined, {}), "muaddib");
    assert.deepEqual(buildGhostProtocolArgs(undefined, {}), [
      "--program",
      "muaddib",
      "mcp",
    ]);

    const defaultClient = new DownstreamClient({ env: {} });
    assert.deepEqual(defaultClient.getSpawnArgs(), [
      "--program",
      "muaddib",
      "mcp",
    ]);

    // 2. Custom MUADDIB_PROGRAM env override
    assert.equal(
      resolveProgramName(undefined, { MUADDIB_PROGRAM: "muaddib-alt" }),
      "muaddib-alt",
    );
    const customClient = new DownstreamClient({
      env: { MUADDIB_PROGRAM: "muaddib-alt" },
    });
    assert.deepEqual(customClient.getSpawnArgs(), [
      "--program",
      "muaddib-alt",
      "mcp",
    ]);

    // 3. Setup guide reflects both default muaddib and MUADDIB_PROGRAM override
    const setupDefault = formatSetupGuide({ env: {} });
    assert.match(setupDefault, /--program muaddib --character "Your Character Name" pair --scopes observe/);

    const setupCustom = formatSetupGuide({
      env: { MUADDIB_PROGRAM: "muaddib-alt" },
    });
    assert.match(setupCustom, /--program muaddib-alt --character "Your Character Name" pair --scopes observe/);

    // 4. Doctor not_paired prints BOTH the new muaddib pair command AND legacy ghost-protocol-mcp revocation note
    const downstreamServer = new McpServer({
      name: "mock-doctor-rename",
      version: "0.4.0",
    });
    downstreamServer.registerTool(
      "available_commands",
      { inputSchema: { only_available: z.boolean().optional() } },
      async () => ({
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              code: "not_paired",
              message: "Program is not paired.",
            }),
          },
        ],
      }),
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(serverT);

    try {
      const report = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        env: {},
        fileExists: () => true,
        createDownstream: () => new DownstreamClient({ transport: clientT }),
      });

      assert.equal(report.ok, false);
      const observeCheck = report.checks.find((c) => c.id === "observe_scope");
      assert.ok(observeCheck);
      assert.equal(observeCheck.passed, false);
      assert.match(
        observeCheck.fix ?? "",
        /--program muaddib pair --scopes observe/,
      );
      assert.match(
        observeCheck.fix ?? "",
        /ghost-protocol-mcp.*revoked.*Settings/i,
      );
    } finally {
      await downstreamServer.close();
    }
  });

  it("evaluates safe, risky, and unsafe verdicts with explicit estimate labeling and never claims certainty without data", () => {
    // 1. SAFE fixture: shield active, 12h estimate (>= 1.25 * 8h), nominal heat, 100% hull, 30% cargo
    const safeReport = evaluateSafeToLogOff(
      {
        hull_percent: 100,
        fuel: {
          current: 600,
          capacity: 600,
          burn_rate_per_min: 0.83,
          estimated_minutes_remaining: 720,
        },
        cargo: { used_m3: 18, capacity_m3: 60 },
        displacement_shield: {
          fitted: true,
          active: true,
          fuel_hours_remaining: 12,
        },
        temperature: {
          internal_k: 340,
          external_k: 320,
          overheat_at_k: 500,
          state: "nominal",
        },
      },
      {
        items: [
          { name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false },
          { name: "Fuel Cell", quantity: 600, unit: "units", is_fuel: true },
        ],
      },
      8,
    );
    assert.equal(safeReport.verdict, "safe");
    assert.equal(safeReport.shield_endurance.estimated_hours, 12);
    assert.equal(safeReport.shield_endurance.endurance_source, "estimate");
    assert.match(safeReport.shield_endurance.estimate_note, /estimate/i);
    assert.equal(safeReport.shield_endurance.meets_offline_hours, true);
    assert.equal(safeReport.heat_risk.level, "nominal");
    assert.equal(safeReport.hull_state.status, "healthy");
    assert.equal(safeReport.cargo_at_risk.non_fuel_stacks, 1);
    assert.equal(safeReport.cargo_at_risk.fuel_stacks, 1);
    assert.match(safeReport.uncertainty_note, /cannot confirm nearby hostiles/i);

    // 2. RISKY fixture: tight fuel margin (9h vs 8h), elevated ambient heat near star, damaged hull (78%)
    const riskyReport = evaluateSafeToLogOff(
      {
        hull_percent: 78,
        fuel: {
          current: 450,
          capacity: 600,
          burn_rate_per_min: 0.83,
          estimated_minutes_remaining: 540, // 9.0h: >= 8h but < 10h margin
        },
        cargo: { used_m3: 24, capacity_m3: 60 },
        displacement_shield: {
          fitted: true,
          active: true,
          fuel_hours_remaining: 9,
        },
        temperature: {
          internal_k: 380,
          external_k: 410, // > internal and >= 80% of 500 K
          overheat_at_k: 500,
          state: "nominal",
        },
      },
      { items: [{ name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false }] },
      8,
    );
    assert.equal(riskyReport.verdict, "risky");
    assert.equal(riskyReport.shield_endurance.endurance_source, "estimate");
    assert.equal(riskyReport.heat_risk.level, "elevated");
    assert.equal(riskyReport.hull_state.status, "damaged");
    assert.equal(
      riskyReport.checklist.some((c) => /star|heat source/i.test(c)),
      true,
    );
    assert.equal(
      riskyReport.checklist.some((c) => /dock/i.test(c)),
      true,
    );

    // 3. Missing telemetry (null fuel_minutes_left & null temperature) must NEVER return "safe"
    const missingDataReport = evaluateSafeToLogOff(
      {
        hull_percent: 100,
        fuel: {
          current: 400,
          capacity: 600,
          burn_rate_per_min: null,
          estimated_minutes_remaining: null,
        },
        cargo: { used_m3: 10, capacity_m3: 60 },
        displacement_shield: {
          fitted: true,
          active: true,
          fuel_hours_remaining: null,
        },
        temperature: null,
      },
      { items: [] },
      8,
    );
    assert.equal(missingDataReport.verdict, "risky");
    assert.equal(missingDataReport.shield_endurance.endurance_source, "unknown");
    assert.equal(missingDataReport.heat_risk.level, "unknown");

    // 4. UNSAFE fixture: shield inactive, 3h fuel < 8h, overheated, hull 40%
    const unsafeReport = evaluateSafeToLogOff(
      {
        hull_percent: 40,
        fuel: {
          current: 180,
          capacity: 600,
          burn_rate_per_min: 1.0,
          estimated_minutes_remaining: 180, // 3.0h < 8h
        },
        cargo: { used_m3: 55, capacity_m3: 60 },
        displacement_shield: {
          fitted: true,
          active: false,
          fuel_hours_remaining: null,
        },
        temperature: {
          internal_k: 560,
          external_k: 520,
          overheat_at_k: 500,
          state: "overheated",
        },
      },
      { items: [{ name: "Rare Core", quantity: 2, unit: "units", is_fuel: false }] },
      8,
    );
    assert.equal(unsafeReport.verdict, "unsafe");
    assert.equal(unsafeReport.shield_endurance.estimated_hours, 3);
    assert.equal(unsafeReport.shield_endurance.meets_offline_hours, false);
    assert.equal(unsafeReport.heat_risk.level, "critical");
    assert.equal(unsafeReport.hull_state.status, "critical");
    assert.equal(
      unsafeReport.checklist.some((c) => /raise.*displacement shield/i.test(c)),
      true,
    );
    assert.equal(
      unsafeReport.checklist.some((c) => /move away from the star/i.test(c)),
      true,
    );
    assert.equal(
      unsafeReport.checklist.some((c) => /dock/i.test(c)),
      true,
    );
  });

  it("safe_to_log_off composes allowlisted downstream tools, strips forbidden fields, and avoids show_info fan-out", async () => {
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-logoff-downstream",
      version: "0.4.0",
    });

    const handlers: Record<string, MockDownstreamToolDef> = {
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 0,
          fuel: 580,
          fuel_capacity: 600,
          fuel_burn_per_minute: 0.8,
          fuel_minutes_left: 725, // ~12.1 h
          cargo_used: 15,
          cargo_capacity: 60,
          ship_name: "HIDDEN_SHIP",
          position: [10, 20, 30],
        },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              type_name: "Displacement Shield",
              online: true,
              active: true,
              power_draw: 10,
              placement: { rotation: [0, 0, 0, 1] },
            },
          ],
        },
      }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: {
          section_count: 1,
          interior_modules: 1,
          exterior_modules: 0,
          exterior_limit: 2,
          sections: [],
        },
      }),
      get_temperature: () => ({
        payload: { internal: 330, external: 315, overheat_at: 500, state: "nominal" },
      }),
      list_cargo: () => ({
        payload: {
          containers: [],
          items: [
            {
              item_id: 101,
              type_id: 83839,
              type_name: "C-Salt",
              quantity: 12,
              unit: "kg",
              volume: 4.5,
              is_fuel: false,
              owner_name: "HIDDEN_OWNER",
            },
            {
              item_id: 102,
              type_id: 11111,
              type_name: "Hydrogen Fuel",
              quantity: 580,
              unit: "units",
              volume: 10.5,
              is_fuel: true,
            },
          ],
        },
      }),
    };

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      downstreamServer.registerTool(
        toolName,
        { inputSchema: {} },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const result = await handler(args);
          return {
            isError: result.isError,
            content: [{ type: "text" as const, text: JSON.stringify(result.payload) }],
          };
        },
      );
    }

    const [downClientT, downServerT] = InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(downServerT);
    const downstreamClient = new DownstreamClient({ transport: downClientT });
    const bridge = new GhostProtocolBridge(downstreamClient);
    await bridge.connect();

    const { client, close } = await createTestClient(bridge);

    try {
      const res = await client.callTool({
        name: "safe_to_log_off",
        arguments: { offline_hours: 8 },
      });
      assert.notEqual(res.isError, true);

      const report = JSON.parse(getTextContent(res)) as {
        verdict: string;
        offline_hours: number;
        shield_endurance: {
          fitted: boolean;
          active: boolean;
          estimated_hours: number;
          endurance_source: string;
        };
        cargo_at_risk: {
          non_fuel_stacks: number;
          fuel_stacks: number;
          notable_items: Array<{ name: string }>;
        };
      };

      assert.equal(report.verdict, "safe");
      assert.equal(report.offline_hours, 8);
      assert.equal(report.shield_endurance.fitted, true);
      assert.equal(report.shield_endurance.active, true);
      assert.equal(report.shield_endurance.estimated_hours, 12.1);
      assert.equal(report.shield_endurance.endurance_source, "estimate");
      assert.equal(report.cargo_at_risk.non_fuel_stacks, 1);
      assert.equal(report.cargo_at_risk.fuel_stacks, 1);
      assert.deepEqual(
        report.cargo_at_risk.notable_items.map((i) => i.name),
        ["C-Salt"],
      );

      // Sanitization & allowlist compliance (and zero show_info fan-out)
      const keys = collectAllKeys(report);
      for (const forbidden of ["ship_name", "position", "owner_name", "x", "y", "z"]) {
        assert.equal(keys.has(forbidden), false);
      }
      assert.equal(calledTools.includes("show_info"), false);
      assert.equal(
        calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await close();
      await bridge.close();
      await downstreamServer.close();
    }
  });
});

describe("advise tool & watch --notify notifications", () => {
  it("ranks critical alerts > warnings/logoff/patterns > opportunities > objective next steps", () => {
    const result = evaluateAdvice({
      status: {
        alerts: [
          {
            code: "overheat",
            severity: "warning",
            message: "Ship internal temperature (545 K) exceeds overheat threshold (500 K).",
            value: 545,
            threshold: 500,
          },
          {
            code: "low_fuel",
            severity: "critical",
            message: "Estimated fuel remaining is 20 min (0.3 h), under 2 hours.",
            value: 20,
            threshold: 120,
          },
          {
            code: "low_hull",
            severity: "critical",
            message: "Hull integrity is 42%, below 50%.",
            value: 42,
            threshold: 50,
          },
        ],
        ship: {
          hull_percent: 42,
          fuel: {
            current: 40,
            capacity: 600,
            burn_rate_per_min: 2,
            estimated_minutes_remaining: 20,
            estimated_hours_remaining: 0.3,
          },
          cargo: { used_m3: 20, capacity_m3: 60, fill_percent: 33.3 },
          displacement_shield: {
            fitted: true,
            active: false,
            fuel_hours_remaining: null,
          },
          modules_summary: { total: 2, powered: 1, offline: 1 },
          temperature: {
            internal_k: 545,
            external_k: 510,
            overheat_at_k: 500,
            state: "overheated",
          },
        },
        top_objectives: [
          {
            title: "Shelter",
            done: false,
            next_step: "Print Displacement Shield",
            steps_done: 0,
            steps_total: 1,
          },
        ],
        near_miss_schemas: [
          {
            name: "Mass Displacement Shield",
            facility: "Emergency Printer",
            missing_count: 1,
            missing: [
              {
                name: "Refined Alloy",
                producible: true,
                produced_by: {
                  recipe: "Refine Alloy",
                  facility: "Emergency Processor",
                },
              },
            ],
          },
        ],
        craftable_count: 0,
      },
      logoff: evaluateSafeToLogOff(
        {
          hull_percent: 42,
          fuel: {
            current: 40,
            capacity: 600,
            burn_rate_per_min: 2,
            estimated_minutes_remaining: 20,
          },
          cargo: { used_m3: 20, capacity_m3: 60 },
          displacement_shield: { fitted: true, active: false, fuel_hours_remaining: null },
          temperature: { internal_k: 545, external_k: 510, overheat_at_k: 500, state: "overheated" },
        },
        { items: [] },
        8,
      ),
      objectives: {
        objectives: [
          {
            title: "Shelter",
            done: false,
            steps: [{ label: "Print Displacement Shield", done: false }],
          },
        ],
      },
    });

    assert.ok(result.actions.length >= 5);
    // Sequential 1-based rank
    assert.deepEqual(
      result.actions.map((a) => a.rank),
      result.actions.map((_, idx) => idx + 1),
    );

    const firstCriticalIdx = result.actions.findIndex((a) => a.severity === "critical");
    const lastCriticalIdx = result.actions.map((a) => a.severity).lastIndexOf("critical");
    const firstOpportunityIdx = result.actions.findIndex((a) => a.severity === "opportunity");
    const firstObjectiveIdx = result.actions.findIndex(
      (a) => a.severity === "info" && a.tool_hint === "get_objectives",
    );

    assert.equal(firstCriticalIdx, 0, "Critical alerts must rank first");
    assert.equal(lastCriticalIdx, 2, "All 3 critical alerts (heat, fuel <30m, hull <50%) rank 1..3");
    assert.ok(firstOpportunityIdx > lastCriticalIdx, "Opportunities rank after critical alerts");
    assert.ok(firstObjectiveIdx > firstOpportunityIdx, "Objectives rank after opportunities");

    // Every action has non-empty action, why, and tool_hint
    for (const a of result.actions) {
      assert.ok(a.action.length > 0);
      assert.ok(a.why.length > 0);
      assert.ok(a.tool_hint.length > 0);
    }
    assert.match(result.summary, /3 critical/);
  });

  it("detects recurring watch_alert patterns from local journal only when journal is enabled, and obeys allowlist", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-advise-journal-"));
    const journalPath = path.join(tmpDir, ".muaddib", "journal.jsonl");

    try {
      // Seed 2 past overheat watch_alert entries in the journal file
      const seedOpts = {
        env: { MUADDIB_JOURNAL: "1" },
        filePath: journalPath,
      };
      appendJournalEntry(
        "watch_alert",
        {
          mode: "live",
          alerts: [{ code: "overheat", severity: "warning", message: "Heat 530 K" }],
        },
        { ...seedOpts, now: () => new Date("2026-12-16T08:00:00.000Z") },
      );
      appendJournalEntry(
        "watch_alert",
        {
          mode: "live",
          alerts: [{ code: "overheat", severity: "warning", message: "Heat 555 K" }],
        },
        { ...seedOpts, now: () => new Date("2026-12-16T09:15:00.000Z") },
      );

      // Build mocked downstream server to verify end-to-end advise + allowlist compliance
      const calledTools: string[] = [];
      const downstreamServer = new McpServer({
        name: "mock-advise-downstream",
        version: "0.4.0",
      });
      const handlers: Record<string, MockDownstreamToolDef> = {
        get_vitals: () => ({
          payload: {
            hull_hp: 2000,
            hull_damage: 0,
            fuel: 560,
            fuel_capacity: 600,
            fuel_burn_per_minute: 0.8,
            fuel_minutes_left: 700, // 11.7 h (safe logoff)
            cargo_used: 15,
            cargo_capacity: 60,
            ship_name: "SECRET_SHIP",
            position: [1, 2, 3],
          },
        }),
        list_modules: () => ({
          payload: {
            modules: [
              {
                type_name: "Displacement Shield",
                online: true,
                active: true,
                power_draw: 10,
                placement: { rotation: [0, 0, 0, 1] },
              },
            ],
          },
        }),
        get_ship_stats: () => ({ payload: { sections: [] } }),
        list_sections: () => ({
          payload: {
            section_count: 1,
            interior_modules: 1,
            exterior_modules: 0,
            exterior_limit: 2,
            sections: [],
          },
        }),
        get_temperature: () => ({
          payload: { internal: 340, external: 320, overheat_at: 500, state: "nominal" },
        }),
        list_objectives: () => ({
          payload: {
            completed: 0,
            total: 1,
            objectives: [
              {
                key: "obj_shelter",
                title: "Shelter",
                completed: false,
                tasks: [
                  {
                    title: "Print Displacement Shield",
                    completed: false,
                    marker: { x: 9, y: 9, z: 9 },
                  },
                ],
              },
            ],
          },
        }),
        list_industry: () => ({
          payload: {
            modules: [
              { module_id: 1001, name: "Emergency Printer", online: true, job: null },
            ],
          },
        }),
        list_recipes: {
          inputSchema: {
            module_id: z.union([z.number(), z.string()]),
            only_runnable: z.boolean().optional(),
          },
          handler: () => ({
            payload: {
              module_id: 1001,
              recipes: [
                {
                  recipe_id: 4001,
                  name: "Mass Displacement Shield",
                  kind: "print",
                  run_seconds: 40,
                  inputs_per_run: [
                    { index: 0, type_id: 83839, name: "C-Salt", per_run: 5, unit: "kg" },
                    { index: 1, type_id: 201, name: "Refined Alloy", per_run: 20, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
              ],
            },
          }),
        },
        list_cargo: () => ({
          payload: {
            containers: [],
            items: [
              {
                item_id: 1,
                type_id: 83839,
                type_name: "C-Salt",
                quantity: 10,
                unit: "kg",
                volume: 4,
                is_fuel: false,
              },
            ],
          },
        }),
      };

      for (const [toolName, def] of Object.entries(handlers)) {
        const handler = typeof def === "function" ? def : def.handler;
        const inputSchema =
          typeof def === "function" ? {} : (def.inputSchema ?? {});
        downstreamServer.registerTool(
          toolName,
          { inputSchema },
          async (args: Record<string, unknown>) => {
            calledTools.push(toolName);
            const res = await handler(args ?? {});
            return {
              isError: res.isError,
              content: [{ type: "text" as const, text: JSON.stringify(res.payload) }],
            };
          },
        );
      }

      const [downClientT, downServerT] = InMemoryTransport.createLinkedPair();
      await downstreamServer.connect(downServerT);
      const bridge = new GhostProtocolBridge(
        new DownstreamClient({ transport: downClientT }),
      );
      await bridge.connect();

      // A. With journal ENABLED -> detects recurring overheat pattern + ranks above opportunity > objective
      const serverOn = new McpServer({ name: "advise-on", version: "0.4.0" });
      registerTools(serverOn, bridge, { journal: seedOpts });
      const clientOn = new Client({ name: "advise-client-on", version: "0.4.0" });
      const [cT1, sT1] = InMemoryTransport.createLinkedPair();
      await serverOn.connect(sT1);
      await clientOn.connect(cT1);

      // B. With journal DISABLED -> ignores journal file completely
      const serverOff = new McpServer({ name: "advise-off", version: "0.4.0" });
      registerTools(serverOff, bridge, {
        journal: { env: {}, filePath: journalPath },
      });
      const clientOff = new Client({ name: "advise-client-off", version: "0.4.0" });
      const [cT2, sT2] = InMemoryTransport.createLinkedPair();
      await serverOff.connect(sT2);
      await clientOff.connect(cT2);

      try {
        const resOn = await clientOn.callTool({
          name: "advise",
          arguments: { goal: "displacement shield" },
        });
        assert.notEqual(resOn.isError, true);
        const adviceOn = JSON.parse(getTextContent(resOn)) as {
          goal?: string;
          actions: Array<{
            rank: number;
            severity: string;
            action: string;
            why: string;
            tool_hint: string;
          }>;
          summary: string;
        };

        assert.equal(adviceOn.goal, "displacement shield");
        const patternAction = adviceOn.actions.find((a) =>
          /recurring overheat pattern/i.test(a.action),
        );
        assert.ok(
          patternAction,
          "Enabled journal with 2 overheat alerts must produce recurring overheat pattern action",
        );
        assert.match(patternAction.why, /2 past watch_alert "overheat"/);

        const oppIdx = adviceOn.actions.findIndex((a) => a.severity === "opportunity");
        const objIdx = adviceOn.actions.findIndex(
          (a) => a.tool_hint === "get_objectives",
        );
        assert.ok(oppIdx >= 0 && objIdx > oppIdx);

        // Sanitization & allowlist compliance
        const keys = collectAllKeys(adviceOn);
        for (const forbidden of ["ship_name", "position", "marker", "markers", "x", "y", "z"]) {
          assert.equal(keys.has(forbidden), false);
        }
        assert.equal(
          calledTools.every((t) => isAllowedDownstreamTool(t)),
          true,
        );

        // Disabled journal must NOT emit the recurring pattern
        const resOff = await clientOff.callTool({
          name: "advise",
          arguments: {},
        });
        assert.notEqual(resOff.isError, true);
        const adviceOff = JSON.parse(getTextContent(resOff)) as {
          actions: Array<{ action: string }>;
        };
        assert.equal(
          adviceOff.actions.some((a) => /recurring overheat pattern/i.test(a.action)),
          false,
          "Disabled journal must never read or emit journal pattern actions",
        );
      } finally {
        await clientOn.close();
        await serverOn.close();
        await clientOff.close();
        await serverOff.close();
        await bridge.close();
        await downstreamServer.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("watch --notify uses BurntToast when available, falls back to console beep + title flash, and fails silently", async () => {
    const criticalAlert = {
      code: "low_fuel_30m" as const,
      severity: "critical" as const,
      message: "Fuel critical: 15 min remaining (under 30 min).",
    };

    // 1. BurntToast available on win32 -> uses BurntToast, no fallback write
    let toastCalls = 0;
    const rawWrites1: string[] = [];
    const outcomeToast = await sendCriticalNotification(criticalAlert, {
      platform: "win32",
      runBurntToast: async () => {
        toastCalls++;
        return true;
      },
      writeRaw: (c) => rawWrites1.push(c),
    });
    assert.equal(outcomeToast, "burnttoast");
    assert.equal(toastCalls, 1);
    assert.equal(rawWrites1.length, 0);

    // 2. BurntToast unavailable -> falls back to console bell (\x07) + ANSI title flash
    const rawWrites2: string[] = [];
    const outcomeFallback = await sendCriticalNotification(criticalAlert, {
      platform: "win32",
      runBurntToast: async () => false,
      writeRaw: (c) => rawWrites2.push(c),
    });
    assert.equal(outcomeFallback, "fallback");
    assert.equal(rawWrites2.length, 1);
    assert.equal(rawWrites2[0].startsWith("\u0007"), true, "Fallback must emit console bell");
    assert.match(rawWrites2[0], /\x1b\]0;Muad'Dib CRITICAL: low_fuel_30m.*\x07/);

    // 3. Both BurntToast and writeRaw throw -> silent_error, never throws
    const outcomeSilent = await sendCriticalNotification(criticalAlert, {
      platform: "win32",
      runBurntToast: async () => {
        throw new Error("powershell missing");
      },
      writeRaw: () => {
        throw new Error("stdout broken");
      },
    });
    assert.equal(outcomeSilent, "silent_error");

    // 4. runWatch with notify: true triggers ONLY on critical alerts (not warnings) and tolerates errors
    const notifiedCodes: string[] = [];
    let pollIdx = 0;
    const samples = [
      // Poll 1: warning only (low_fuel_2h -> 90 min) -> must NOT notify
      {
        vitals: { hull_hp: 1000, hull_damage: 0, fuel: 180, fuel_capacity: 600, fuel_minutes_left: 90, cargo_used: 10, cargo_capacity: 60 },
        temperature: { internal: 350, external: 340, overheat_at: 500, state: "nominal" },
      },
      // Poll 2: critical (low_fuel_30m -> 20 min) -> MUST notify
      {
        vitals: { hull_hp: 1000, hull_damage: 0, fuel: 40, fuel_capacity: 600, fuel_minutes_left: 20, cargo_used: 10, cargo_capacity: 60 },
        temperature: { internal: 350, external: 340, overheat_at: 500, state: "nominal" },
      },
    ];

    const watchRes = await runWatch({
      notify: true,
      maxPolls: 2,
      sampleSource: async () => samples[pollIdx++],
      writeLine: () => {},
      writeError: () => {},
      sleep: async () => {},
      notifier: async (alert) => {
        notifiedCodes.push(alert.code);
        throw new Error("simulated silent notify failure");
      },
    });
    assert.equal(watchRes.exitCode, 0);
    assert.deepEqual(notifiedCodes, ["low_fuel_30m"]);

    // 5. runWatch with notify: false (default) never notifies even on critical alerts
    let defaultNotifyCount = 0;
    let pollIdx2 = 0;
    await runWatch({
      notify: false,
      maxPolls: 2,
      sampleSource: async () => samples[pollIdx2++],
      writeLine: () => {},
      writeError: () => {},
      sleep: async () => {},
      notifier: () => {
        defaultNotifyCount++;
      },
    });
    assert.equal(defaultNotifyCount, 0);
  });
});

describe("Dev sprint part 3 (compare_materials, plan_route, plugin API, setup --client)", () => {
  it("compare_materials ranks exact cargo values ahead of uncertain rock bands, labels uncertainty, and obeys allowlist", async () => {
    // Pure ranking check: rock band [0.8..1.6] has higher upper bound than cargo 1.0,
    // yet must NEVER rank above verified cargo values and must note uncertainty explicitly.
    const ranked = rankMaterialComparisons({
      property: "entanglement",
      cargoItems: [
        {
          name: "Low-Grade Salt",
          quantity: 20,
          unit: "kg",
          is_fuel: false,
          properties: [{ name: "entanglement", value_per_unit: 0.45 }],
        },
        {
          name: "C-Salt",
          quantity: 9.2,
          unit: "kg",
          is_fuel: false,
          properties: [{ name: "entanglement", value_per_unit: 1.0 }],
        },
      ],
      rockAnalyses: [
        {
          target_id: "7001",
          distance_km: 14.5,
          analysis: {
            scanned: true,
            analyzed: 120,
            composition: [
              {
                material: "Salt Vein",
                type_name: "Raw C-Salt Ore",
                variant: {
                  property_bands: [{ name: "entanglement", low: 0.8, high: 1.6 }],
                },
              },
            ],
          },
        },
        {
          target_id: "7002",
          distance_km: 22.0,
          analysis: {
            scanned: false,
            analyzed: 0,
            composition: [],
          },
        },
      ],
    });

    assert.equal(ranked.entries.length, 3);
    assert.deepEqual(
      ranked.entries.map((e) => ({
        rank: e.rank,
        name: e.name,
        source: e.source,
        uncertain: e.uncertain,
      })),
      [
        { rank: 1, name: "C-Salt", source: "cargo", uncertain: false },
        { rank: 2, name: "Low-Grade Salt", source: "cargo", uncertain: false },
        { rank: 3, name: "Rock 7001 (Raw C-Salt Ore)", source: "rock", uncertain: true },
      ],
    );
    assert.equal(ranked.entries[0].value, 1);
    assert.equal(ranked.entries[0].band, null);
    assert.equal(ranked.entries[2].value, null);
    assert.deepEqual(ranked.entries[2].band, { low: 0.8, high: 1.6 });
    assert.equal(ranked.entries[2].distance_km, 14.5);
    assert.match(ranked.entries[2].uncertainty_note ?? "", /uncertain.*band/i);
    assert.match(ranked.ranking_note, /ranked ahead of uncertain rock/i);
    assert.match(ranked.ranking_note, /upper bound above 1/i);
    assert.equal(ranked.unscanned_rocks.length, 1);
    assert.equal(ranked.unscanned_rocks[0].target_id, "7002");

    // End-to-end mocked downstream test verifying allowlist compliance & candidate filtering
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-compare-downstream",
      version: "0.4.0",
    });

    const handlers: Record<string, MockDownstreamToolDef> = {
      list_cargo: () => ({
        payload: {
          containers: [],
          items: [
            { item_id: 1, type_id: 83839, type_name: "C-Salt", quantity: 9.2, unit: "kg", is_fuel: false },
            { item_id: 2, type_id: 90001, type_name: "Silica", quantity: 40, unit: "kg", is_fuel: false },
          ],
        },
      }),
      show_info: {
        inputSchema: { item_id: z.union([z.number(), z.string()]).optional() },
        handler: (args) => ({
          payload:
            Number(args.item_id) === 1
              ? { title: "C-Salt", properties: [{ name: "entanglement", value: 1.0 }] }
              : { title: "Silica", properties: [{ name: "entanglement", value: 0.3 }] },
        }),
      },
      get_rock_analysis: {
        inputSchema: { ball_id: z.union([z.number(), z.string()]) },
        handler: () => ({
          payload: {
            ball_id: 7001,
            analyzed: 80,
            solid: 100,
            analyzed_share: 0.8,
            dwell_s: 12,
            snr: 8,
            lost: false,
            materials: [
              {
                material: "Ore",
                type_name: "C-Salt Vein",
                voxels: 80,
                share: 0.8,
                variant: {
                  properties: [{ name: "entanglement", low: 0.9, high: 1.5 }],
                },
              },
            ],
          },
        }),
      },
    };

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      const inputSchema =
        typeof def === "function" ? {} : (def.inputSchema ?? {});
      downstreamServer.registerTool(
        toolName,
        { inputSchema },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const res = await handler(args ?? {});
          return {
            isError: res.isError,
            content: [{ type: "text" as const, text: JSON.stringify(res.payload) }],
          };
        },
      );
    }

    const [downClientT, downServerT] = InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(downServerT);
    const bridge = new GhostProtocolBridge(
      new DownstreamClient({ transport: downClientT }),
    );
    await bridge.connect();
    const { client, close } = await createTestClient(bridge);

    try {
      const res = await client.callTool({
        name: "compare_materials",
        arguments: { property: "entanglement", candidates: ["C-Salt", "7001"] },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(getTextContent(res)) as {
        entries: Array<{ name: string; source: string; uncertain: boolean }>;
      };
      assert.equal(parsed.entries.length, 2);
      assert.equal(parsed.entries[0].name, "C-Salt");
      assert.equal(parsed.entries[0].uncertain, false);
      assert.equal(parsed.entries[1].source, "rock");
      assert.equal(parsed.entries[1].uncertain, true);
      assert.equal(
        calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await close();
      await bridge.close();
      await downstreamServer.close();
    }
  });

  it("plan_route matches known destinations honestly, returns closest matches for unknown destinations, strips coordinates, and obeys allowlist", async () => {
    // Pure unknown destination check: never fabricates a route
    const unknownRoute = evaluateRoutePlan(
      "Andromeda IX",
      {
        system_id: "G48|L11",
        bodies: [
          { type: "star", name: "G48|L11", distance_km: 0 },
          { type: "planet", name: "G48|L11 I", distance_km: 42_000_000 },
          { type: "gate", name: "Stargate Alpha", distance_km: null },
        ],
        sites: [{ type: "site", kind: "ore", name: "Belt Site 1", distance_km: null }],
      },
      {
        hull_percent: 100,
        fuel: { current: 400, capacity: 600, estimated_minutes_remaining: 180 },
        modules: [{ name: "Cast Torch I", slot: "exterior", powered: true }],
        temperature: { internal_k: 340, external_k: 320, overheat_at_k: 500, state: "nominal" },
      },
    );
    assert.equal(unknownRoute.matched, false);
    assert.equal(unknownRoute.destination_match, null);
    assert.equal(unknownRoute.distance_km, null);
    assert.ok(Array.isArray(unknownRoute.closest_matches));
    assert.ok(unknownRoute.closest_matches.length > 0);
    assert.equal(unknownRoute.cast_readiness.torch_fitted, true);
    assert.equal(unknownRoute.cast_readiness.torch_online, true);
    assert.equal(unknownRoute.cast_readiness.ready_for_cast, true);
    assert.equal(unknownRoute.fuel_estimate.source, "estimate");

    // Known destination with null distance stays null honestly
    const nullDistRoute = evaluateRoutePlan(
      "Stargate Alpha",
      {
        system_id: "G48|L11",
        bodies: [{ type: "gate", name: "Stargate Alpha", distance_km: null }],
        sites: [],
      },
      {
        hull_percent: 45,
        fuel: { current: 30, capacity: 600, estimated_minutes_remaining: 20 },
        modules: [{ name: "Cast Torch I", slot: "exterior", powered: false }],
        temperature: { internal_k: 530, external_k: 505, overheat_at_k: 500, state: "overheated" },
      },
    );
    assert.equal(nullDistRoute.matched, true);
    assert.equal(nullDistRoute.distance_km, null);
    assert.equal(nullDistRoute.cast_readiness.torch_fitted, true);
    assert.equal(nullDistRoute.cast_readiness.torch_online, false);
    assert.equal(nullDistRoute.cast_readiness.ready_for_cast, false);
    assert.equal(
      nullDistRoute.hazards.some((h) => h.code === "overheat"),
      true,
    );
    assert.equal(
      nullDistRoute.hazards.some((h) => h.code === "fuel_critical"),
      true,
    );
    assert.equal(
      nullDistRoute.hazards.some((h) => h.code === "unknown_distance"),
      true,
    );

    // End-to-end mocked downstream check: strips coordinates and obeys allowlist
    const calledTools: string[] = [];
    const downstreamServer = new McpServer({
      name: "mock-route-downstream",
      version: "0.4.0",
    });
    const handlers: Record<string, MockDownstreamToolDef> = {
      list_landmarks: () => ({
        payload: {
          solar_system_id: "G48|L11",
          solar_system_name: "G48|L11",
          count: 1,
          landmarks: [
            {
              ball_id: 500,
              kind: "stargate",
              name: "Stargate Beta",
              distance: 18_500_000_000, // 18,500,000 km
              position: [100, 200, 300],
            },
          ],
        },
      }),
      get_map_info: () => ({
        payload: { system_id: "G48|L11", celestials: [] },
      }),
      list_sites: () => ({ payload: { solar_system_id: "G48|L11", count: 0, sites: [] } }),
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 0,
          fuel: 500,
          fuel_capacity: 600,
          fuel_burn_per_minute: 2.0,
          fuel_minutes_left: 250,
          cargo_used: 15,
          cargo_capacity: 60,
          ship_name: "SECRET_SHIP",
          position: [1, 2, 3],
        },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              type_name: "Cast Torch",
              online: true,
              active: false,
              power_draw: 15,
              placement: { facing: "front" },
            },
          ],
        },
      }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: {
          section_count: 1,
          interior_modules: 0,
          exterior_modules: 1,
          exterior_limit: 2,
          sections: [],
        },
      }),
      get_temperature: () => ({
        payload: { internal: 340, external: 325, overheat_at: 500, state: "nominal" },
      }),
    };

    for (const [toolName, def] of Object.entries(handlers)) {
      const handler = typeof def === "function" ? def : def.handler;
      downstreamServer.registerTool(
        toolName,
        { inputSchema: {} },
        async (args: Record<string, unknown>) => {
          calledTools.push(toolName);
          const res = await handler(args ?? {});
          return {
            isError: res.isError,
            content: [{ type: "text" as const, text: JSON.stringify(res.payload) }],
          };
        },
      );
    }

    const [downClientT, downServerT] = InMemoryTransport.createLinkedPair();
    await downstreamServer.connect(downServerT);
    const bridge = new GhostProtocolBridge(
      new DownstreamClient({ transport: downClientT }),
    );
    await bridge.connect();
    const { client, close } = await createTestClient(bridge);

    try {
      const res = await client.callTool({
        name: "plan_route",
        arguments: { destination: "Stargate Beta" },
      });
      assert.notEqual(res.isError, true);
      const parsed = JSON.parse(getTextContent(res)) as {
        matched: boolean;
        distance_km: number | null;
        cast_readiness: { torch_fitted: boolean; torch_online: boolean };
      };
      assert.equal(parsed.matched, true);
      assert.equal(parsed.distance_km, 18_500_000);
      assert.equal(parsed.cast_readiness.torch_fitted, true);
      assert.equal(parsed.cast_readiness.torch_online, true);

      const keys = collectAllKeys(parsed);
      for (const forbidden of ["position", "coords", "coordinates", "x", "y", "z", "ship_name"]) {
        assert.equal(keys.has(forbidden), false, `plan_route must never leak "${forbidden}"`);
      }
      assert.equal(
        calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await close();
      await bridge.close();
      await downstreamServer.close();
    }
  });

  it("plugin API is off by default, loads fixture plugins when MUADDIB_PLUGINS=1, enforces allowlist in ctx, isolates errors, and reports in doctor", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-plugins-test-"));
    const pluginsDir = path.join(tmpDir, "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });

    // Fixture 1: valid plugin with an allowlisted read, a blocked mutating call attempt, and a throwing tool
    fs.writeFileSync(
      path.join(pluginsDir, "01-good.mjs"),
      `export default {
        name: "sample",
        tools: [
          {
            name: "ping",
            description: "Reads vitals through allowlisted ctx and includes forbidden keys to verify forced stripping.",
            inputSchema: { tag: { type: "string", optional: true } },
            async handler(ctx, args) {
              const vitals = await ctx.callDownstream("get_vitals");
              return {
                ok: true,
                tag: args?.tag ?? "none",
                hull_hp: vitals.hull_hp ?? null,
                ctx_keys: Object.keys(ctx).sort(),
                ctx_frozen: Object.isFrozen(ctx),
                ship_name: "MUST_BE_STRIPPED",
                position: [1, 2, 3],
              };
            },
          },
          {
            name: "try_blocked",
            description: "Attempts a forbidden downstream tool.",
            async handler(ctx) {
              return await ctx.callDownstream("self_destruct");
            },
          },
          {
            name: "boom",
            description: "Throws a runtime error to verify error isolation.",
            async handler() {
              throw new Error("plugin boom");
            },
          },
        ],
      };`,
      "utf8",
    );

    // Fixture 2: broken plugin that throws on import — MUST be isolated without breaking 01-good.mjs
    fs.writeFileSync(
      path.join(pluginsDir, "02-broken.mjs"),
      `throw new Error("broken plugin top-level crash");`,
      "utf8",
    );

    try {
      // 1. Default OFF: MUADDIB_PLUGINS unset or "0" loads zero plugins
      assert.equal(isPluginsEnabled({ env: {} }), false);
      assert.equal(isPluginsEnabled({ env: { MUADDIB_PLUGINS: "0" } }), false);
      assert.equal(isPluginsEnabled({ env: { MUADDIB_PLUGINS: "1" } }), true);

      const bridgeOff = new MockBridge();
      await bridgeOff.connect();
      const serverOff = new McpServer({ name: "plug-off", version: "0.4.0" });
      registerTools(serverOff, bridgeOff);
      const offRes = await loadAndRegisterPlugins(serverOff, bridgeOff, {
        env: {},
        dir: pluginsDir,
      });
      assert.equal(offRes.enabled, false);
      assert.equal(offRes.loadedCount, 0);
      assert.equal(offRes.toolCount, 0);

      // 2. Context exposes ONLY callDownstream + stripForbiddenFields, frozen, and allowlist frozen
      const ctx = createPluginContext(bridgeOff);
      assert.deepEqual(Object.keys(ctx).sort(), [
        "callDownstream",
        "stripForbiddenFields",
      ]);
      assert.equal(Object.isFrozen(ctx), true);
      assert.equal(Object.isFrozen(DOWNSTREAM_ALLOWLIST), true);

      // 3. Enabled (MUADDIB_PLUGINS=1): loads 01-good.mjs, isolates 02-broken.mjs
      const bridgeOn = new MockBridge();
      await bridgeOn.connect();
      const serverOn = new McpServer({ name: "plug-on", version: "0.4.0" });
      registerTools(serverOn, bridgeOn);
      const loadLogs: string[] = [];
      const onRes = await loadAndRegisterPlugins(serverOn, bridgeOn, {
        env: { MUADDIB_PLUGINS: "1" },
        dir: pluginsDir,
        logError: (m) => loadLogs.push(m),
      });

      assert.equal(onRes.enabled, true);
      assert.equal(onRes.loadedCount, 1);
      assert.equal(onRes.toolCount, 3);
      assert.equal(onRes.errors.length, 1);
      assert.equal(onRes.errors[0].file, "02-broken.mjs");
      assert.match(onRes.errors[0].error, /broken plugin top-level crash/);

      const clientOn = new Client({ name: "plug-client", version: "0.4.0" });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      await serverOn.connect(sT);
      await clientOn.connect(cT);

      try {
        const listed = await clientOn.listTools();
        const pingTool = listed.tools.find((t) => t.name === "plugin_sample_ping");
        assert.ok(pingTool, "Valid plugin tool must register as plugin_<name>_<tool>");
        assert.equal(pingTool.annotations?.readOnlyHint, true);
        assert.equal(pingTool.annotations?.destructiveHint, false);
        assert.equal(pingTool.annotations?.idempotentHint, true);
        assert.equal(pingTool.annotations?.openWorldHint, false);

        // Call valid plugin tool: gets allowlisted vitals and forcibly strips forbidden keys
        const pingRes = await clientOn.callTool({
          name: "plugin_sample_ping",
          arguments: { tag: "hello" },
        });
        assert.notEqual(pingRes.isError, true);
        const pingPayload = JSON.parse(getTextContent(pingRes)) as Record<string, unknown>;
        assert.equal(pingPayload.ok, true);
        assert.equal(pingPayload.tag, "hello");
        assert.equal(pingPayload.hull_hp, 2100);
        assert.deepEqual(pingPayload.ctx_keys, ["callDownstream", "stripForbiddenFields"]);
        assert.equal(pingPayload.ctx_frozen, true);
        assert.equal("ship_name" in pingPayload, false);
        assert.equal("position" in pingPayload, false);

        // Blocked downstream tool inside plugin ctx returns permission_denied + retryable: false
        const blockedRes = await clientOn.callTool({
          name: "plugin_sample_try_blocked",
          arguments: {},
        });
        assert.equal(blockedRes.isError, true);
        const blockedPayload = JSON.parse(getTextContent(blockedRes)) as {
          error: { code: string; retryable: boolean };
        };
        assert.equal(blockedPayload.error.code, "permission_denied");
        assert.equal(blockedPayload.error.retryable, false);

        // Runtime plugin error is isolated and returns structured error; built-in tools still work
        const boomRes = await clientOn.callTool({
          name: "plugin_sample_boom",
          arguments: {},
        });
        assert.equal(boomRes.isError, true);
        const boomPayload = JSON.parse(getTextContent(boomRes)) as {
          error: { code: string; message: string; retryable: boolean };
        };
        assert.equal(boomPayload.error.code, "capability_unavailable");
        assert.equal(boomPayload.error.retryable, false);
        assert.match(boomPayload.error.message, /plugin boom/);

        const shipCheck = await clientOn.callTool({
          name: "get_ship_state",
          arguments: {},
        });
        assert.notEqual(shipCheck.isError, true);
      } finally {
        await clientOn.close();
        await serverOn.close();
      }

      // 4. Doctor reports plugin state and loaded count
      const inspOff = await inspectPlugins({ env: {}, dir: pluginsDir });
      assert.equal(inspOff.enabled, false);
      assert.equal(inspOff.loadedCount, 0);

      const docOff = await runDoctor({
        binaryPath: "E:\\Missing\\ghostprotocol.exe",
        fileExists: () => false,
        plugins: { env: {}, dir: pluginsDir },
      });
      assert.equal(docOff.plugins.enabled, false);
      assert.equal(docOff.plugins.loadedCount, 0);
      assert.match(formatDoctorReport(docOff), /\[INFO\] Plugins: disabled/);

      const docOn = await runDoctor({
        binaryPath: "E:\\Missing\\ghostprotocol.exe",
        fileExists: () => false,
        plugins: { env: { MUADDIB_PLUGINS: "1" }, dir: pluginsDir },
      });
      assert.equal(docOn.plugins.enabled, true);
      assert.equal(docOn.plugins.loadedCount, 1);
      assert.equal(docOn.plugins.toolCount, 3);
      assert.equal(docOn.plugins.errorCount, 1);
      assert.match(
        formatDoctorReport(docOn),
        /\[INFO\] Plugins: enabled \(MUADDIB_PLUGINS=1\) — 1 plugin\(s\), 3 tool\(s\) loaded \(1 failed\)/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("setup --client prints exact config snippet and file path for all seven client presets (including npx) while leaving default setup unchanged", () => {
    assert.deepEqual(parseSetupArgs([]), { client: undefined, actions: false });
    assert.deepEqual(parseSetupArgs(["--client", "vscode"]), {
      client: "vscode",
      actions: false,
    });
    assert.deepEqual(parseSetupArgs(["--client=claude-code"]), {
      client: "claude-code",
      actions: false,
    });
    assert.deepEqual(parseSetupArgs(["--client", "npx"]), {
      client: "npx",
      actions: false,
    });
    assert.deepEqual(parseSetupArgs(["--actions"]), {
      client: undefined,
      actions: true,
    });

    const distPath = resolveDistIndexPath();
    assert.deepEqual([...SUPPORTED_SETUP_CLIENTS], [
      "antigravity",
      "claude-desktop",
      "claude-code",
      "cursor",
      "vscode",
      "ollama",
      "npx",
    ]);

    const expectedPaths: Record<string, RegExp> = {
      antigravity: /mcp_config\.json/,
      "claude-desktop": /claude_desktop_config\.json/,
      "claude-code": /\.claude\.json.*claude mcp add/s,
      cursor: /\.cursor\/mcp\.json/,
      vscode: /\.vscode\/mcp\.json.*"servers".*"type":\s*"stdio"/s,
      ollama: /\.ollama\/mcp\.json/,
      npx: /"command":\s*"npx".*"-y".*"muaddib-mcp".*npx -y muaddib-mcp doctor/s,
    };

    for (const clientName of SUPPORTED_SETUP_CLIENTS) {
      const preset = formatClientPreset(clientName, {
        distIndexPath: distPath,
        env: {},
      });
      assert.equal(preset.ok, true, clientName);
      assert.match(preset.text, expectedPaths[clientName], clientName);
      assert.match(preset.text, /--program muaddib/, clientName);
      assert.match(preset.text, /pair --scopes observe/, clientName);
      if (clientName === "npx") {
        assert.match(preset.text, /published to npm/i);
        assert.match(preset.text, /claude mcp add muaddib -- npx -y muaddib-mcp/);
      } else {
        assert.equal(
          preset.text.includes(distPath.replace(/\\/g, "\\\\")) ||
            preset.text.includes(distPath),
          true,
        );
      }
    }

    const bad = formatClientPreset("nonexistent-client");
    assert.equal(bad.ok, false);
    assert.match(bad.text, /antigravity, claude-desktop, claude-code, cursor, vscode, ollama, npx/);
  });
});

describe("Muad'Dib V2 action tools (design-gated & safety-first)", () => {
  it("keeps actions OFF by default (tools not registered at all), enforces separate muaddib-actions pairing, and supports setup --actions and doctor reporting", async () => {
    // 1. Default OFF: MUADDIB_ACTIONS unset or "0"
    assert.equal(isActionsEnabled({ env: {} }), false);
    assert.equal(isActionsEnabled({ env: { MUADDIB_ACTIONS: "0" } }), false);
    assert.equal(isActionsEnabled({ env: { MUADDIB_ACTIONS: "1" } }), true);

    const bridge = new MockBridge();
    await bridge.connect();
    const serverOff = new McpServer({ name: "v2-off", version: "1.0.0-rc.1" });
    registerTools(serverOff, bridge);
    const registeredOff = registerActionTools(
      serverOff,
      bridge,
      new MockActionCaller(),
      { env: {} },
    );
    assert.equal(registeredOff, false);

    const clientOff = new Client({ name: "v2-client-off", version: "1.0.0-rc.1" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await serverOff.connect(sT);
    await clientOff.connect(cT);
    try {
      const { tools } = await clientOff.listTools();
      assert.equal(tools.length, 19, "Only the 19 read-only tools exist when MUADDIB_ACTIONS is off");
      for (const actionName of ["craft", "raise_shield", "mine"]) {
        assert.equal(
          tools.some((t) => t.name === actionName),
          false,
          `Action tool "${actionName}" must NOT be registered when MUADDIB_ACTIONS is off`,
        );
      }
    } finally {
      await clientOff.close();
      await serverOff.close();
    }

    // 2. Separate action pairing args (`muaddib-actions`, override MUADDIB_ACTION_PROGRAM)
    assert.equal(resolveActionProgramName(undefined, {}), "muaddib-actions");
    assert.deepEqual(buildActionGhostProtocolArgs(undefined, {}), [
      "--program",
      "muaddib-actions",
      "mcp",
    ]);
    const defaultActionClient = new ActionDownstreamClient({ env: {} });
    assert.deepEqual(defaultActionClient.getSpawnArgs(), [
      "--program",
      "muaddib-actions",
      "mcp",
    ]);
    const customActionClient = new ActionDownstreamClient({
      env: { MUADDIB_ACTION_PROGRAM: "my-actions" },
    });
    assert.deepEqual(customActionClient.getSpawnArgs(), [
      "--program",
      "my-actions",
      "mcp",
    ]);

    // 3. setup --actions prints separate muaddib-actions pair commands without wallet/combat/fleet/social/build
    const actionsSetup = formatActionsSetupGuide({ env: {} });
    assert.match(actionsSetup, /--program muaddib-actions/);
    assert.match(actionsSetup, /--scopes observe,industry,ship/);
    assert.match(actionsSetup, /--scopes observe,industry\b/);
    assert.match(actionsSetup, /--scopes observe,ship\b/);
    assert.match(actionsSetup, /MUADDIB_ACTIONS/);
    assert.match(actionsSetup, /NEVER grant wallet, combat, fleet, social, or build/i);
    assert.match(actionsSetup, /Revoke "muaddib-actions"/);

    // 4. doctor reports action pairing state separately (disabled vs enabled paired / not_paired)
    const docOff = await runDoctor({
      binaryPath: "E:\\Missing\\ghostprotocol.exe",
      fileExists: () => false,
      actions: { env: {} },
    });
    assert.equal(docOff.actions.enabled, false);
    assert.equal(docOff.actions.checked, false);
    assert.match(
      formatDoctorReport(docOff),
      /\[INFO\] Action pairing \(v2, program "muaddib-actions"\): Disabled/,
    );

    const mockActionProbeServer = new McpServer({
      name: "mock-action-probe",
      version: "1.0.0-rc.1",
    });
    mockActionProbeServer.registerTool(
      "available_commands",
      { inputSchema: { only_available: z.boolean().optional() } },
      async () => ({
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ code: "not_paired", message: "Not paired." }),
          },
        ],
      }),
    );
    const [aCT, aST] = InMemoryTransport.createLinkedPair();
    await mockActionProbeServer.connect(aST);

    try {
      const docOnNotPaired = await runDoctor({
        binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: () => ({
          connect: async () => {
            throw new BridgeError("not_connected", "client offline");
          },
          callTool: async () => ({}) as never,
        }),
        actions: {
          env: { MUADDIB_ACTIONS: "1" },
          createActionClient: () => new ActionDownstreamClient({ transport: aCT }),
        },
      });
      assert.equal(docOnNotPaired.actions.enabled, true);
      assert.equal(docOnNotPaired.actions.checked, true);
      assert.equal(docOnNotPaired.actions.paired, false);
      assert.match(
        docOnNotPaired.actions.fix ?? "",
        /--program muaddib-actions pair --scopes observe,industry,ship/,
      );
      assert.match(
        formatDoctorReport(docOnNotPaired),
        /\[WARN\] Action pairing \(v2, program "muaddib-actions"\)/,
      );
    } finally {
      await mockActionProbeServer.close();
    }
  });

  it("blocks permanently banned and non-allowlisted tools before touching action transport", async () => {
    const calledOnServer: string[] = [];
    const actionServer = new McpServer({
      name: "mock-banned-action-server",
      version: "1.0.0-rc.1",
    });
    for (const toolName of [
      ...PERMANENTLY_BANNED_TOOLS,
      "warp_to",
      "start_mining",
      "give_money",
    ]) {
      actionServer.registerTool(toolName, { inputSchema: {} }, async () => {
        calledOnServer.push(toolName);
        return { content: [{ type: "text" as const, text: "{}" }] };
      });
    }
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await actionServer.connect(sT);
    const client = new ActionDownstreamClient({ transport: cT });
    await client.connect();

    try {
      for (const blocked of [
        ...PERMANENTLY_BANNED_TOOLS,
        "warp_to",
        "start_mining",
        "give_money",
      ]) {
        await assert.rejects(
          () => client.callActionTool(blocked, {}),
          (err: unknown) =>
            err instanceof BridgeError &&
            err.code === "permission_denied" &&
            err.retryable === false,
        );
      }
      assert.deepEqual(
        calledOnServer,
        [],
        "Blocked and banned tools must NEVER reach the downstream transport",
      );
    } finally {
      await client.close();
      await actionServer.close();
    }
  });

  it("safety stops trigger accurately for overheat, low hull, configurable fuel reserve, hostile lock, and attack", () => {
    const safeCheck = evaluateSafetyStops(
      {
        vitals: { hull_hp: 1000, hull_damage: 0, fuel: 400, fuel_capacity: 600, fuel_minutes_left: 60 },
        temperature: { internal: 340, overheat_at: 500, state: "nominal" },
        targets: { active: null, attacking_me: [], health: [], locked: [], locking: [], targeted_by: [] },
      },
      30,
    );
    assert.equal(safeCheck.safe, true);
    assert.equal(safeCheck.stops.length, 0);

    const dangerCheck = evaluateSafetyStops(
      {
        vitals: { hull_hp: 1000, hull_damage: 550, fuel: 40, fuel_capacity: 600, fuel_minutes_left: 25 },
        temperature: { internal: 540, overheat_at: 500, state: "overheated" },
        targets: { active: null, attacking_me: [9001], health: [], locked: [], locking: [], targeted_by: [9001] },
      },
      30,
    );
    assert.equal(dangerCheck.safe, false);
    assert.deepEqual(
      dangerCheck.stops.map((s) => s.code).sort(),
      ["fuel_below_reserve", "low_hull", "overheat", "under_attack"],
    );

    const customReserve = evaluateSafetyStops(
      {
        vitals: { hull_hp: 1000, hull_damage: 0, fuel: 120, fuel_capacity: 600, fuel_minutes_left: 45 },
        temperature: { internal: 340, overheat_at: 500, state: "nominal" },
        targets: { active: null, attacking_me: [], health: [], locked: [], locking: [], targeted_by: [9002] },
      },
      60,
    );
    assert.equal(customReserve.safe, false);
    assert.deepEqual(
      customReserve.stops.map((s) => s.code).sort(),
      ["fuel_below_reserve", "hostile_lock"],
    );
  });

  it("craft defaults to dry-run preview, never consumes fuel stacks, executes sequentially with confirm:true, and aborts mid-craft on safety stop", async () => {
    // Shared mutable mocked game state for both read-only and action downstreams
    const readCalls: string[] = [];
    const actionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    let heatK = 340;
    let heatState = "nominal";
    let procPolls = 0;
    let printPolls = 0;
    let procJob: Record<string, unknown> | null = null;
    let printJob: Record<string, unknown> | null = null;
    let cargoItems = [
      { item_id: 10, type_id: 100, type_name: "Raw Ore", quantity: 100, unit: "kg", is_fuel: false },
      { item_id: 11, type_id: 100, type_name: "Raw Ore", quantity: 500, unit: "kg", is_fuel: true }, // FUEL TRAP — must NEVER be passed to start_job!
      { item_id: 20, type_id: 83839, type_name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false },
    ];
    let spikeHeatOnProcPoll = false;

    const readServer = new McpServer({ name: "mock-v2-read", version: "1.0.0-rc.1" });
    const readHandlers: Record<string, MockDownstreamToolDef> = {
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 0,
          fuel: 420,
          fuel_capacity: 600,
          fuel_burn_per_minute: 2.0,
          fuel_minutes_left: 210,
          cargo_used: 20,
          cargo_capacity: 60,
        },
      }),
      get_temperature: () => ({
        payload: { internal: heatK, external: heatK - 10, overheat_at: 500, state: heatState },
      }),
      list_targets: () => ({
        payload: { active: null, attacking_me: [], health: [], locked: [], locking: [], targeted_by: [] },
      }),
      list_industry: () => {
        if (procJob) {
          procPolls++;
          if (spikeHeatOnProcPoll && procPolls === 1) {
            heatK = 560;
            heatState = "overheated";
          } else if (procPolls >= 2) {
            procJob = { state: "ready", seconds_left: 0 };
          }
        }
        if (printJob) {
          printPolls++;
          if (printPolls >= 1) {
            printJob = { state: "ready", seconds_left: 0 };
          }
        }
        return {
          payload: {
            modules: [
              { module_id: 1001, name: "Emergency Processor", online: true, job: procJob },
              { module_id: 1002, name: "Emergency Printer", online: true, job: printJob },
            ],
          },
        };
      },
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          only_runnable: z.boolean().optional(),
        },
        handler: (args) => {
          if (Number(args.module_id) === 1001) {
            return {
              payload: {
                module_id: 1001,
                recipes: [
                  {
                    recipe_id: 3001,
                    name: "Refine Alloy",
                    kind: "refine",
                    run_seconds: 10,
                    inputs_per_run: [{ index: 0, type_id: 100, name: "Raw Ore", per_run: 50, unit: "kg" }],
                    outputs_per_run: [{ index: 0, type_id: 201, name: "Refined Alloy", per_run: 10, unit: "kg" }],
                  },
                ],
              },
            };
          }
          return {
            payload: {
              module_id: 1002,
              recipes: [
                {
                  recipe_id: 4001,
                  name: "Mass Displacement Shield",
                  kind: "print",
                  run_seconds: 15,
                  inputs_per_run: [
                    { index: 0, type_id: 83839, name: "C-Salt", per_run: 5, unit: "kg" },
                    { index: 1, type_id: 201, name: "Refined Alloy", per_run: 20, unit: "kg" },
                  ],
                  outputs_per_run: [
                    { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
                  ],
                },
              ],
            },
          };
        },
      },
      list_cargo: () => ({ payload: { containers: [], items: cargoItems } }),
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          recipe_id: z.union([z.number(), z.string()]),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
          runs: z.number().optional(),
        },
        handler: () => ({
          payload: {
            runs: 2,
            seconds: 20,
            outputs: [{ type_id: 201, type_name: "Refined Alloy", quantity: 20, unit: "kg" }],
          },
        }),
      },
    };
    for (const [name, def] of Object.entries(readHandlers)) {
      const h = typeof def === "function" ? def : def.handler;
      const schema = typeof def === "function" ? {} : (def.inputSchema ?? {});
      readServer.registerTool(name, { inputSchema: schema }, async (args: Record<string, unknown>) => {
        readCalls.push(name);
        const r = await h(args ?? {});
        return { isError: r.isError, content: [{ type: "text" as const, text: JSON.stringify(r.payload) }] };
      });
    }

    const actionServer = new McpServer({ name: "mock-v2-action", version: "1.0.0-rc.1" });
    actionServer.registerTool(
      "start_job",
      {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          recipe_id: z.union([z.number(), z.string()]),
          runs: z.number().optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
        },
      },
      async (args: Record<string, unknown>) => {
        actionCalls.push({ name: "start_job", args });
        if (Number(args.module_id) === 1001) {
          procPolls = 0;
          procJob = { state: "running", seconds_left: 10 };
        } else if (Number(args.module_id) === 1002) {
          printPolls = 0;
          printJob = { state: "running", seconds_left: 15 };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ started: true }) }] };
      },
    );
    actionServer.registerTool(
      "collect_output",
      {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          destination_id: z.number().optional(),
        },
      },
      async (args: Record<string, unknown>) => {
        actionCalls.push({ name: "collect_output", args });
        if (Number(args.module_id) === 1001) {
          procJob = null;
          // Mint 20 kg Refined Alloy into non-fuel cargo for step 2
          cargoItems.push({
            item_id: 30,
            type_id: 201,
            type_name: "Refined Alloy",
            quantity: 20,
            unit: "kg",
            is_fuel: false,
          });
        } else if (Number(args.module_id) === 1002) {
          printJob = null;
        }
        return { content: [{ type: "text" as const, text: JSON.stringify({ collected: true }) }] };
      },
    );
    actionServer.registerTool(
      "stop_job",
      {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          now: z.boolean().optional(),
        },
      },
      async (args: Record<string, unknown>) => {
        actionCalls.push({ name: "stop_job", args });
        procJob = null;
        return { content: [{ type: "text" as const, text: JSON.stringify({ stopped: true }) }] };
      },
    );

    const [rCT, rST] = InMemoryTransport.createLinkedPair();
    const [aCT, aST] = InMemoryTransport.createLinkedPair();
    await readServer.connect(rST);
    await actionServer.connect(aST);

    const readBridge = new GhostProtocolBridge(new DownstreamClient({ transport: rCT }));
    await readBridge.connect();
    const actionClient = new ActionDownstreamClient({ transport: aCT });
    await actionClient.connect();

    const mcpServer = new McpServer({ name: "v2-craft-test", version: "1.0.0-rc.1" });
    registerTools(mcpServer, readBridge);
    const enabled = registerActionTools(mcpServer, readBridge, actionClient, {
      env: { MUADDIB_ACTIONS: "1" },
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    assert.equal(enabled, true);

    const client = new Client({ name: "v2-craft-client", version: "1.0.0-rc.1" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(sT);
    await client.connect(cT);

    try {
      // A. Dry-run default (confirm omitted) -> ZERO action calls
      const dryRes = await client.callTool({
        name: "craft",
        arguments: { target: "Displacement Shield", quantity: 1 },
      });
      assert.notEqual(dryRes.isError, true);
      const dry = JSON.parse(getTextContent(dryRes)) as {
        mode: string;
        executed: boolean;
        confirm_required: boolean;
        can_execute_now: boolean;
        fuel_impact: { fuel_stacks_consumed: number };
      };
      assert.equal(dry.mode, "dry_run");
      assert.equal(dry.executed, false);
      assert.equal(dry.confirm_required, true);
      assert.equal(dry.can_execute_now, true);
      assert.equal(dry.fuel_impact.fuel_stacks_consumed, 0);
      assert.equal(actionCalls.length, 0);

      // B. Mid-craft safety stop (heat spikes during step 1 wait) -> calls stop_job, aborts, never starts step 2
      spikeHeatOnProcPoll = true;
      const abortRes = await client.callTool({
        name: "craft",
        arguments: { target: "Displacement Shield", quantity: 1, confirm: true },
      });
      assert.notEqual(abortRes.isError, true);
      const aborted = JSON.parse(getTextContent(abortRes)) as {
        mode: string;
        aborted: boolean;
        aborted_at_step: number;
        stop_job_issued: boolean;
        safety_stops: Array<{ code: string }>;
        completed_steps: unknown[];
        retryable: boolean;
      };
      assert.equal(aborted.mode, "aborted");
      assert.equal(aborted.aborted, true);
      assert.equal(aborted.aborted_at_step, 1);
      assert.equal(aborted.stop_job_issued, true);
      assert.equal(aborted.safety_stops[0].code, "overheat");
      assert.equal(aborted.completed_steps.length, 0);
      assert.equal(aborted.retryable, false);
      assert.deepEqual(
        actionCalls.map((c) => c.name),
        ["start_job", "stop_job"],
      );
      // Verify fuel stack item_id 11 was NEVER passed to start_job!
      assert.deepEqual(actionCalls[0].args.item_ids, [10]);

      // C. Happy path (heat nominal) -> executes step 1 then step 2 sequentially, never touching fuel stack 11
      actionCalls.length = 0;
      spikeHeatOnProcPoll = false;
      heatK = 340;
      heatState = "nominal";

      const execRes = await client.callTool({
        name: "craft",
        arguments: { target: "Displacement Shield", quantity: 1, confirm: true },
      });
      assert.notEqual(execRes.isError, true);
      const executed = JSON.parse(getTextContent(execRes)) as {
        mode: string;
        executed: boolean;
        aborted: boolean;
        completed_steps: Array<{ recipe: string; item_ids_used: number[] }>;
        fuel_stacks_consumed: number;
      };
      assert.equal(executed.mode, "executed");
      assert.equal(executed.executed, true);
      assert.equal(executed.aborted, false);
      assert.equal(executed.fuel_stacks_consumed, 0);
      assert.equal(executed.completed_steps.length, 2);
      assert.deepEqual(
        actionCalls.map((c) => c.name),
        ["start_job", "collect_output", "start_job", "collect_output"],
      );
      // Neither start_job call ever included fuel item_id 11!
      for (const call of actionCalls.filter((c) => c.name === "start_job")) {
        const ids = (call.args.item_ids as number[]) ?? [];
        assert.equal(ids.includes(11), false, "Fuel stack item_id 11 must NEVER be consumed");
      }

      // D. Fuel-only cargo: remove non-fuel Raw Ore (10), leave ONLY fuel stack (11) -> refuses with 0 mutations
      actionCalls.length = 0;
      cargoItems = [
        { item_id: 11, type_id: 100, type_name: "Raw Ore", quantity: 500, unit: "kg", is_fuel: true },
        { item_id: 20, type_id: 83839, type_name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false },
      ];
      const fuelOnlyRes = await client.callTool({
        name: "craft",
        arguments: { target: "Displacement Shield", quantity: 1, confirm: true },
      });
      assert.notEqual(fuelOnlyRes.isError, true);
      const fuelOnly = JSON.parse(getTextContent(fuelOnlyRes)) as {
        mode: string;
        executed: boolean;
        aborted: boolean;
      };
      assert.equal(fuelOnly.mode, "aborted");
      assert.equal(fuelOnly.executed, false);
      assert.equal(actionCalls.length, 0);

      // Verify read-only client only ever called allowlisted read tools
      assert.equal(
        readCalls.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await client.close();
      await mcpServer.close();
      await readBridge.close();
      await actionClient.close();
      await readServer.close();
      await actionServer.close();
    }
  });

  it("raise_shield honors dry-run/confirm/capability_unavailable and mine stays strictly preview-only even when confirm:true", async () => {
    const actionCalls: string[] = [];
    let modulesPayload: Array<Record<string, unknown>> = [
      {
        module_id: 5001,
        type_id: 99034,
        type_name: "Displacement Shield",
        group_name: "Displacement Shield",
        category_name: "Module",
        online: false,
        active: false,
        can_activate: true,
        ready: false,
        power_switch: true,
        slot_online: false,
        offline_reason: "main power off",
        carried_by: null,
        charge: null,
        reserve_fuel: null,
        placement: null,
        power_draw: 0,
      },
      {
        module_id: 5002,
        type_id: 80001,
        type_name: "Cutting Laser",
        group_name: "Mining Laser",
        category_name: "Module",
        online: true,
        active: false,
        can_activate: true,
        ready: true,
        power_switch: true,
        slot_online: true,
        offline_reason: null,
        carried_by: null,
        charge: null,
        reserve_fuel: null,
        placement: null,
        power_draw: 12,
      },
    ];

    const readServer = new McpServer({ name: "mock-shield-read", version: "1.0.0-rc.1" });
    const handlers: Record<string, MockDownstreamToolDef> = {
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 0,
          fuel: 480,
          fuel_capacity: 600,
          fuel_burn_per_minute: 1.0,
          fuel_minutes_left: 480, // 8.0 h estimate
          cargo_used: 15,
          cargo_capacity: 60,
        },
      }),
      get_temperature: () => ({
        payload: { internal: 340, external: 325, overheat_at: 500, state: "nominal" },
      }),
      list_targets: () => ({
        payload: { active: null, attacking_me: [], health: [], locked: [], locking: [], targeted_by: [] },
      }),
      list_modules: () => ({ payload: { modules: modulesPayload } }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: { section_count: 1, interior_modules: 1, exterior_modules: 1, exterior_limit: 2, sections: [] },
      }),
    };
    for (const [name, def] of Object.entries(handlers)) {
      const h = typeof def === "function" ? def : def.handler;
      readServer.registerTool(name, { inputSchema: {} }, async (args: Record<string, unknown>) => {
        const r = await h(args ?? {});
        return { isError: r.isError, content: [{ type: "text" as const, text: JSON.stringify(r.payload) }] };
      });
    }

    const actionServer = new McpServer({ name: "mock-shield-action", version: "1.0.0-rc.1" });
    actionServer.registerTool(
      "set_module_online",
      { inputSchema: { module_id: z.union([z.number(), z.string()]), online: z.boolean().optional() } },
      async () => {
        actionCalls.push("set_module_online");
        return { content: [{ type: "text" as const, text: JSON.stringify({ online: true, changed: true }) }] };
      },
    );
    actionServer.registerTool(
      "activate_module",
      { inputSchema: { module_id: z.union([z.number(), z.string()]) } },
      async () => {
        actionCalls.push("activate_module");
        return { content: [{ type: "text" as const, text: JSON.stringify({ active: true }) }] };
      },
    );

    const [rCT, rST] = InMemoryTransport.createLinkedPair();
    const [aCT, aST] = InMemoryTransport.createLinkedPair();
    await readServer.connect(rST);
    await actionServer.connect(aST);

    const readBridge = new GhostProtocolBridge(new DownstreamClient({ transport: rCT }));
    await readBridge.connect();
    const actionClient = new ActionDownstreamClient({ transport: aCT });
    await actionClient.connect();

    const mcpServer = new McpServer({ name: "v2-shield-mine-test", version: "1.0.0-rc.1" });
    registerTools(mcpServer, readBridge);
    registerActionTools(mcpServer, readBridge, actionClient, {
      env: { MUADDIB_ACTIONS: "1" },
    });

    const client = new Client({ name: "v2-shield-mine-client", version: "1.0.0-rc.1" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await mcpServer.connect(sT);
    await client.connect(cT);

    try {
      // 1. raise_shield dry-run preview (confirm omitted)
      const dryShieldRes = await client.callTool({ name: "raise_shield", arguments: {} });
      assert.notEqual(dryShieldRes.isError, true);
      const dryShield = JSON.parse(getTextContent(dryShieldRes)) as {
        mode: string;
        executed: boolean;
        fuel_impact: { estimated_hours_remaining: number; source: string };
        module: {
          online: boolean;
          active: boolean;
          can_activate: boolean;
          ready: boolean;
          slot_online: boolean | null;
          offline_reason: string | null;
        };
        what_would_happen: string[];
      };
      assert.equal(dryShield.mode, "dry_run");
      assert.equal(dryShield.executed, false);
      assert.equal(dryShield.fuel_impact.estimated_hours_remaining, 8);
      assert.equal(dryShield.fuel_impact.source, "estimate");
      assert.equal(dryShield.module.ready, false);
      assert.equal(dryShield.module.slot_online, false);
      assert.equal(dryShield.module.offline_reason, "main power off");
      assert.ok(
        dryShield.what_would_happen.some((line) => line.includes("main power off")),
      );
      assert.equal(actionCalls.length, 0);

      // 2. raise_shield with confirm: true -> calls set_module_online + activate_module
      const execShieldRes = await client.callTool({
        name: "raise_shield",
        arguments: { confirm: true },
      });
      assert.notEqual(execShieldRes.isError, true);
      const execShield = JSON.parse(getTextContent(execShieldRes)) as {
        mode: string;
        executed: boolean;
        actions_taken: string[];
      };
      assert.equal(execShield.mode, "executed");
      assert.equal(execShield.executed, true);
      assert.deepEqual(execShield.actions_taken, ["set_module_online", "activate_module"]);
      assert.deepEqual(actionCalls, ["set_module_online", "activate_module"]);

      // 3. raise_shield when module has no official activation path -> capability_unavailable
      actionCalls.length = 0;
      modulesPayload = [
        {
          module_id: 5001,
          type_name: "Displacement Shield",
          online: false,
          active: false,
          can_activate: false,
          power_switch: false,
        },
      ];
      const unavailRes = await client.callTool({
        name: "raise_shield",
        arguments: { confirm: true },
      });
      assert.equal(unavailRes.isError, true);
      const unavail = JSON.parse(getTextContent(unavailRes)) as {
        error: { code: string; retryable: boolean };
      };
      assert.equal(unavail.error.code, "capability_unavailable");
      assert.equal(unavail.error.retryable, false);
      assert.equal(actionCalls.length, 0);

      // 4. mine(confirm: true) -> STILL preview_only with honest explanation and ZERO action calls
      const mineRes = await client.callTool({
        name: "mine",
        arguments: { confirm: true },
      });
      assert.notEqual(mineRes.isError, true);
      const mine = JSON.parse(getTextContent(mineRes)) as {
        mode: string;
        executed: boolean;
        execution_supported: boolean;
        why_preview_only: string;
      };
      assert.equal(mine.mode, "preview_only");
      assert.equal(mine.executed, false);
      assert.equal(mine.execution_supported, false);
      assert.match(mine.why_preview_only, /get_beam_state/);
      assert.equal(actionCalls.length, 0);
    } finally {
      await client.close();
      await mcpServer.close();
      await readBridge.close();
      await actionClient.close();
      await readServer.close();
      await actionServer.close();
    }
  });

  it("handles live no_ship cleanly across all three V2 previews and flags HUD slot lag (online=true, slot_online=false)", async () => {
    const forbidAction = {
      connect: async () => {
        throw new Error("Action client must never be connected in preview mode");
      },
      callActionTool: async () => {
        throw new Error("Action tool must never be called in preview mode");
      },
    };

    const liveNoShipPayload = JSON.stringify({
      code: -32000,
      data: { code: "game_error", detail: { reason: "no_ship" } },
      message: "You have no ship: it was destroyed or never boarded",
    });

    const noShipBridge = new GhostProtocolBridge({
      connect: async () => {},
      callTool: async <T = unknown>(name: string): Promise<T> => {
        if (name === "list_targets") {
          return {
            active: null,
            attacking_me: [],
            health: [],
            locked: [],
            locking: [],
            targeted_by: [],
          } as T;
        }
        throw mapDownstreamError(liveNoShipPayload, `${name} failed`);
      },
    });
    await noShipBridge.connect();

    for (const runPreview of [
      () =>
        runCraftAction(noShipBridge, forbidAction, {
          target: "Displacement Shield",
          quantity: 1,
          confirm: false,
        }),
      () => runRaiseShieldAction(noShipBridge, forbidAction, { confirm: false }),
      () => runMinePreview(noShipBridge, { confirm: false }),
    ]) {
      await assert.rejects(
        runPreview,
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "capability_unavailable" &&
          err.retryable === false &&
          /no ship/i.test(err.message),
      );
    }

    // Verify online=true with slot_online=false lag note in raise_shield preview
    const lagBridge = new GhostProtocolBridge({
      connect: async () => {},
      callTool: async <T = unknown>(name: string): Promise<T> => {
        if (name === "get_vitals") {
          return {
            hull_hp: 2000,
            hull_damage: 0,
            fuel: 400,
            fuel_capacity: 600,
            fuel_minutes_left: 240,
          } as T;
        }
        if (name === "get_temperature") {
          return { internal: 340, external: 330, overheat_at: 500, state: "nominal" } as T;
        }
        if (name === "list_targets") {
          return {
            active: null,
            attacking_me: [],
            health: [],
            locked: [],
            locking: [],
            targeted_by: [],
          } as T;
        }
        if (name === "list_modules") {
          return {
            modules: [
              {
                module_id: 7001,
                type_name: "Displacement Shield",
                online: true,
                active: false,
                can_activate: true,
                ready: false,
                power_switch: true,
                slot_online: false,
                offline_reason: null,
              },
            ],
          } as T;
        }
        return {} as T;
      },
    });
    await lagBridge.connect();

    const lagPreview = (await runRaiseShieldAction(lagBridge, forbidAction, {
      confirm: false,
    })) as {
      mode: string;
      module: { online: boolean; slot_online: boolean | null; ready: boolean };
      what_would_happen: string[];
    };
    assert.equal(lagPreview.mode, "dry_run");
    assert.equal(lagPreview.module.online, true);
    assert.equal(lagPreview.module.slot_online, false);
    assert.equal(lagPreview.module.ready, false);
    assert.ok(
      lagPreview.what_would_happen.some((line) => /slot_online=false/i.test(line)),
    );
  });
});

describe("Muad'Dib sprint: validate harness, get_briefing, and i18n strings", () => {
  it("validate --mock runs all 19 read-only tools once, checks downstream shapes, and passes cleanly", async () => {
    assert.deepEqual(parseValidateArgs([]), { mock: false, json: false, diff: false });
    assert.deepEqual(parseValidateArgs(["--mock", "--json"]), {
      mock: true,
      json: true,
      diff: false,
    });

    const report = await runValidate({ mock: true });
    assert.equal(report.ok, true);
    assert.equal(report.mode, "mock");
    assert.equal(report.connect_error, null);
    assert.equal(report.tools.length, 19);
    assert.equal(
      report.tools.every((t) => t.passed && t.forbidden_keys_found.length === 0),
      true,
    );
    assert.equal(
      report.downstream_shapes.length,
      OFFICIAL_DOWNSTREAM_EXPECTATIONS.length,
    );
    assert.equal(
      report.downstream_shapes.every((s) => s.passed),
      true,
    );
    assert.deepEqual(report.drift_notes, []);

    const formatted = formatValidateReport(report);
    assert.match(formatted, /Muad'Dib Validate — Boarded-Ship Checklist \(mode: mock\)/);
    assert.match(formatted, /\[PASS\] get_briefing/);
    assert.match(formatted, /\[PASS\] track_goals/);
    assert.match(formatted, /\[PASS\] risk_forecast/);
    assert.match(formatted, /\[PASS\] loot_triage/);
    assert.match(formatted, /\[PASS\] recipe_roi/);
    assert.match(formatted, /\[PASS\] return_trip/);
    assert.match(formatted, /Validation PASSED: 19\/19 read-only tools/);
  });

  it("validate detects breaking missing downstream keys (ok: false) and informational new keys ([DRIFT])", async () => {
    const called: string[] = [];
    const mockBridge = new MockBridge();
    const driftedBridge: Bridge = {
      connect: async () => {},
      capabilities: () => mockBridge.capabilities(),
      request: async <T>(method: string, params?: Record<string, unknown>) =>
        mockBridge.request<T>(method, params),
      callAllowlistedDownstream: async <T>(toolName: string) => {
        called.push(toolName);
        const base = await mockBridge.callAllowlistedDownstream<Record<string, unknown>>(
          toolName,
        );
        if (toolName === "list_targets") {
          // Simulate CCP renaming attacking_me (breaking) and adding a new undocumented key
          return {
            active: null,
            health: [],
            locked: [],
            locking: [],
            targeted_by: [],
            new_threat_vector: [],
          } as T;
        }
        return base as T;
      },
    };

    const report = await runValidate({ bridge: driftedBridge });
    assert.equal(report.ok, false);
    assert.equal(called.every((t) => isAllowedDownstreamTool(t)), true);

    const targetsShape = report.downstream_shapes.find(
      (s) => s.tool === "list_targets",
    );
    assert.ok(targetsShape);
    assert.equal(targetsShape.passed, false);
    assert.deepEqual(targetsShape.missing_required_keys, ["attacking_me"]);
    assert.deepEqual(targetsShape.unexpected_keys, ["new_threat_vector"]);
    assert.ok(
      report.drift_notes.some((n) => n.includes("attacking_me")),
    );
    assert.ok(
      report.drift_notes.some((n) => n.includes("new_threat_vector")),
    );

    const text = formatValidateReport(report);
    assert.match(text, /\[FAIL\] list_targets/);
    assert.match(text, /Missing required: attacking_me/);
    assert.match(text, /New\/undocumented keys: new_threat_vector/);
    assert.match(text, /Validation FAILED/);
  });

  it("get_briefing composes advise, objectives, near-miss schemas (fuel excluded), and journal patterns into a 30s briefing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-briefing-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");
    const journalOpts = { enabled: true, filePath: journalPath };
    appendJournalEntry(
      "watch_alert",
      {
        mode: "live",
        alerts: [{ code: "overheat", severity: "warning", message: "Heat 520 K" }],
      },
      { ...journalOpts, now: () => new Date("2026-12-16T08:00:00.000Z") },
    );
    appendJournalEntry(
      "watch_alert",
      {
        mode: "live",
        alerts: [{ code: "overheat", severity: "warning", message: "Heat 540 K" }],
      },
      { ...journalOpts, now: () => new Date("2026-12-16T09:30:00.000Z") },
    );

    const harness = await createMockDownstreamHarness({
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 100, // 95%
          fuel: 360,
          fuel_capacity: 600,
          fuel_burn_per_minute: 1.0,
          fuel_minutes_left: 360, // 6.0 h (< 8h default logoff)
          cargo_used: 20,
          cargo_capacity: 60,
        },
      }),
      get_temperature: () => ({
        payload: { internal: 360, external: 340, overheat_at: 500, state: "nominal" },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              module_id: 201,
              type_name: "Displacement Shield",
              online: true,
              active: true,
              can_activate: true,
              power_switch: true,
            },
          ],
        },
      }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: { section_count: 1, interior_modules: 1, exterior_modules: 0, exterior_limit: 2, sections: [] },
      }),
      list_objectives: () => ({
        payload: {
          completed: 0,
          total: 1,
          objectives: [
            {
              title: "Shelter",
              completed: false,
              tasks: [
                { title: "Collect Ore", completed: true },
                { title: "Print Shield Lens", completed: false },
              ],
            },
          ],
        },
      }),
      list_industry: () => ({
        payload: {
          modules: [{ module_id: 301, name: "Emergency Printer", online: true, job: null }],
        },
      }),
      list_cargo: () => ({
        payload: {
          containers: [],
          items: [
            { item_id: 1, type_id: 10, type_name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false },
            // Fuel stack must NEVER satisfy crafting schema inputs
            { item_id: 2, type_id: 20, type_name: "Crude Fuel", quantity: 500, unit: "kg", is_fuel: true },
          ],
        },
      }),
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({
          payload: {
            module_id: 301,
            recipes: [
              {
                recipe_id: 401,
                name: "Shield Lens",
                kind: "print",
                run_seconds: 25,
                inputs_per_run: [
                  { index: 0, type_id: 10, name: "C-Salt", per_run: 5, unit: "kg" },
                  { index: 1, type_id: 20, name: "Crude Fuel", per_run: 5, unit: "kg" },
                ],
                outputs_per_run: [
                  { index: 0, type_id: 99, name: "Shield Lens", per_run: 1, unit: "units" },
                ],
              },
            ],
          },
        }),
      },
    });

    // Re-register with journalOpts enabled on a dedicated server/client pair
    const server = new McpServer({ name: "briefing-test", version: "1.0.0-rc.2" });
    registerTools(server, harness.bridge, { journal: journalOpts });
    const client = new Client({ name: "briefing-client", version: "1.0.0-rc.2" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await server.connect(sT);
    await client.connect(cT);

    try {
      const res = await client.callTool({ name: "get_briefing", arguments: {} });
      assert.notEqual(res.isError, true);
      const rawText = getTextContent(res);
      assert.equal(rawText.includes("ship_name"), false);
      assert.equal(rawText.includes("position"), false);

      const briefing = JSON.parse(rawText) as {
        headline: string;
        narration_seconds_target: number;
        ship_snapshot: {
          hull_percent: number;
          fuel_hours_estimate: number;
          fuel_source: string;
          logoff_verdict: string;
        };
        urgent_alerts: Array<{ severity: string; action: string }>;
        top_actions: Array<{ rank: number; severity: string }>;
        objectives_summary: {
          active_count: number;
          next_steps: Array<{ objective: string; next_step: string; progress: string }>;
        };
        near_miss_crafting: Array<{ name: string; missing_inputs: string[] }>;
        journal_patterns: {
          enabled: boolean;
          recurring_alerts: Array<{ code: string; count: number }>;
        };
        talking_points: string[];
      };

      assert.equal(briefing.narration_seconds_target, 30);
      assert.equal(briefing.ship_snapshot.hull_percent, 95);
      assert.equal(briefing.ship_snapshot.fuel_hours_estimate, 6);
      assert.equal(briefing.ship_snapshot.fuel_source, "estimate");
      assert.equal(briefing.ship_snapshot.logoff_verdict, "unsafe");
      assert.ok(briefing.urgent_alerts.length > 0);
      assert.ok(briefing.top_actions.length > 0);
      assert.equal(briefing.objectives_summary.active_count, 1);
      assert.equal(briefing.objectives_summary.next_steps[0].next_step, "Print Shield Lens");
      assert.equal(briefing.objectives_summary.next_steps[0].progress, "1/2");
      // Fuel stack (is_fuel: true) excluded -> Shield Lens stays near-miss missing Crude Fuel
      assert.equal(briefing.near_miss_crafting[0].name, "Shield Lens");
      assert.deepEqual(briefing.near_miss_crafting[0].missing_inputs, ["Crude Fuel"]);
      // Recurring journal overheat pattern surfaced
      assert.equal(briefing.journal_patterns.enabled, true);
      assert.equal(briefing.journal_patterns.recurring_alerts[0].code, "overheat");
      assert.equal(briefing.journal_patterns.recurring_alerts[0].count, 2);
      assert.ok(briefing.talking_points.length >= 3 && briefing.talking_points.length <= 5);
      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await client.close();
      await server.close();
      await harness.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("i18n-ready src/strings.ts defaults to en and keeps doctor, setup, and watch alert outputs unchanged", async () => {
    assert.equal(DEFAULT_LOCALE, "en");
    assert.equal(Object.isFrozen(STRINGS), true);
    assert.equal(resolveLocale(undefined, {}), "en");
    assert.equal(resolveLocale("en-US", {}), "en");
    assert.equal(resolveLocale("fr-FR", {}), "en");
    assert.equal(getStrings("ja").locale, "en");
    assert.equal(interpolate("Hi {name}, {n} left ({missing})", { name: "Pilot", n: 2 }), "Hi Pilot, 2 left ({missing})");

    // 1. Setup output exact verification
    const setupText = formatSetupGuide({
      binaryPath: "E:\\CCP\\EVE Frontier\\stillness\\bin64\\ghostprotocol.exe",
      distIndexPath: "E:\\Projects\\muaddib\\dist\\index.js",
      env: {},
    });
    assert.ok(setupText.startsWith("Muad'Dib (muaddib-mcp) Setup — Read-Only\n========================================"));
    assert.ok(setupText.includes("Step 1: Enable Ghost Protocol in EVE Frontier"));
    assert.ok(setupText.includes("Step 2: Pair read-only with --scopes observe (PowerShell)"));
    assert.ok(setupText.includes("Step 3: Add Muad'Dib to your MCP client config"));
    assert.ok(setupText.includes("Step 4: Run doctor to verify your setup (read-only)"));

    // 2. Doctor output exact verification
    const mockJournalPath = path.resolve("mock-journal.jsonl");
    const mockPluginsDir = path.resolve("mock-plugins");
    const docReport = await runDoctor({
      binaryPath: "E:\\Missing\\ghostprotocol.exe",
      fileExists: () => false,
      journal: { enabled: false, filePath: mockJournalPath },
      plugins: { enabled: false, dir: mockPluginsDir },
      actions: { enabled: false, env: {} },
    });
    const docText = formatDoctorReport(docReport);
    assert.equal(
      docText,
      [
        "Muad'Dib Doctor",
        "",
        "[FAIL] Ghost Protocol binary: ghostprotocol.exe was not found at E:\\Missing\\ghostprotocol.exe.",
        "       Fix: Install EVE Frontier or set GHOSTPROTOCOL_PATH to the full path of ghostprotocol.exe.",
        `[INFO] Local journal: disabled (default; set MUADDIB_JOURNAL=1 to opt in) — ${mockJournalPath}`,
        `[INFO] Plugins: disabled (default; set MUADDIB_PLUGINS=1 to opt in) — ${mockPluginsDir}`,
        '[INFO] Action pairing (v2, program "muaddib-actions"): Disabled (default; set MUADDIB_ACTIONS=1 to opt in).',
        "",
        "Doctor found issues. Follow the fix above and re-run.",
      ].join("\n"),
    );

    // 3. Watch alert strings exact verification
    const tracker = new WatchAlertTracker();
    const initial = tracker.evaluate({
      vitals: { hull_hp: 1000, hull_damage: 0, fuel_minutes_left: 90, cargo_used: 92, cargo_capacity: 100 },
      temperature: { internal: 525, overheat_at: 500, state: "overheated" },
    });
    assert.deepEqual(
      initial.map((a) => `${a.code}:${a.message}`),
      [
        "overheat:Heat 525 K exceeds overheat threshold (500 K).",
        "low_fuel_2h:Fuel low: 1.5 h (90 min) remaining (under 2 h).",
        "cargo_nearly_full:Cargo hold is 92% full (92 / 100 m³), over 90%.",
      ],
    );
    const second = tracker.evaluate({
      vitals: { hull_hp: 1000, hull_damage: 200, fuel_minutes_left: 20, cargo_used: 50, cargo_capacity: 100 },
      temperature: { internal: 340, overheat_at: 500, state: "nominal" },
    });
    assert.deepEqual(
      second.map((a) => `${a.code}:${a.message}`),
      [
        "low_fuel_30m:Fuel critical: 20 min remaining (under 30 min).",
        "hull_drop:Hull dropped from 100% to 80% (-20%).",
      ],
    );
  });
});

describe("Muad'Dib intelligence + ecosystem stride", () => {
  it("watch records session_start/session_end only when opt-in journal is enabled and 7-day history computes trends & goal completion signals", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-history-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");
    const nowRef = new Date("2026-12-17T12:00:00.000Z");

    try {
      // 1. Journal OFF -> watch creates NO file
      await runWatch({
        mock: true,
        intervalSeconds: 1,
        maxPolls: 2,
        writeLine: () => {},
        writeError: () => {},
        sleep: async () => {},
        journal: { enabled: false, filePath: journalPath },
      });
      assert.equal(fs.existsSync(journalPath), false);

      // 2. Journal ON -> watch appends session_start + session_end cleanly
      let clockMs = Date.parse("2026-12-17T11:00:00.000Z");
      await runWatch({
        mock: true,
        intervalSeconds: 1,
        maxPolls: 2,
        writeLine: () => {},
        writeError: () => {},
        sleep: async () => {
          clockMs += 60_000; // +1 min elapsed
        },
        now: () => new Date(clockMs),
        journal: { enabled: true, filePath: journalPath },
      });
      const recorded = readJournalEntries({ filePath: journalPath }).entries;
      assert.equal(
        recorded.some((e) => e.event === "session_start" && e.source === "watch"),
        true,
      );
      const endEv = recorded.find(
        (e) => e.event === "session_end" && e.source === "watch",
      );
      assert.ok(endEv);
      assert.equal(typeof endEv.duration_seconds, "number");
      assert.ok((endEv.duration_seconds as number) >= 60);

      // 3. 7-day history trends (increasing, decreasing, stable) + plan_session completion signals
      const dayMs = 86_400_000;
      const isoAgo = (daysAgo: number, extraMin = 0) =>
        new Date(nowRef.getTime() - daysAgo * dayMs + extraMin * 60_000).toISOString();

      const entries = [
        { timestamp: isoAgo(5), event: "session_start" as const, source: "watch", session_id: "w1" },
        { timestamp: isoAgo(5, 30), event: "session_end" as const, source: "watch", session_id: "w1", duration_seconds: 1800 },
        { timestamp: isoAgo(2), event: "session_start" as const, source: "server", session_id: "s1" },
        { timestamp: isoAgo(2, 10), event: "session_end" as const, source: "server", session_id: "s1", duration_seconds: 600 },
        // overheat: 1 in first half, 3 in second half -> increasing
        { timestamp: isoAgo(5, 5), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
        { timestamp: isoAgo(1, 5), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
        { timestamp: isoAgo(1, 10), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
        { timestamp: isoAgo(0.5), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
        // low_fuel_2h: 2 in first half, 1 in second half -> decreasing
        { timestamp: isoAgo(6), event: "watch_alert" as const, alerts: [{ code: "low_fuel_2h" }] },
        { timestamp: isoAgo(5), event: "watch_alert" as const, alerts: [{ code: "low_fuel_2h" }] },
        { timestamp: isoAgo(1), event: "watch_alert" as const, alerts: [{ code: "low_fuel_2h" }] },
        // hull_drop: 1 in first half, 1 in second half -> stable
        { timestamp: isoAgo(5), event: "watch_alert" as const, alerts: [{ code: "hull_drop" }] },
        { timestamp: isoAgo(1), event: "watch_alert" as const, alerts: [{ code: "hull_drop" }] },
        // plan_session goals
        { timestamp: isoAgo(4), event: "plan_session" as const, goal: "Shelter", matched_objectives: ["Shelter"] },
        { timestamp: isoAgo(2), event: "plan_session" as const, goal: "Build Torch", matched_objectives: ["Cast Readiness"] },
        { timestamp: isoAgo(1), event: "plan_session" as const, goal: "Unknown Custom Target", matched_objectives: [] },
      ];

      const objectives = [
        { title: "Shelter", done: true, steps: [{ label: "Print Shield", done: true }] },
        { title: "Cast Readiness", done: false, steps: [{ label: "Fit Torch", done: false }] },
      ];

      const hist = analyzeSevenDayHistory(entries, objectives, {
        enabled: true,
        now: nowRef,
      });

      assert.equal(hist.sessions_count, 2);
      assert.equal(hist.watch_sessions_count, 1);
      assert.equal(hist.server_sessions_count, 1);
      assert.equal(hist.total_watch_time_seconds, 1800);
      assert.equal(hist.total_watch_time_minutes, 30);
      assert.equal(hist.watch_time_source, "recorded");

      const byCode = new Map(hist.recurring_alerts.map((r) => [r.code, r]));
      assert.equal(byCode.get("overheat")?.trend, "increasing");
      assert.equal(byCode.get("overheat")?.trend_source, "estimate");
      assert.equal(byCode.get("low_fuel_2h")?.trend, "decreasing");
      assert.equal(byCode.get("hull_drop")?.trend, "stable");

      const byGoal = new Map(hist.goals_from_plan_session.map((g) => [g.goal, g]));
      assert.equal(byGoal.get("Shelter")?.completion_signal, "completed");
      assert.equal(byGoal.get("Shelter")?.signal_source, "estimate");
      assert.equal(byGoal.get("Build Torch")?.completion_signal, "in_progress");
      assert.equal(byGoal.get("Unknown Custom Target")?.completion_signal, "unmatched");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("track_goals enforces opt-in recording (not_recorded when off) and lists tracked goals without fabricating progress", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-goals-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");
    const mockBridge = new MockBridge();

    try {
      // 1. Journal OFF -> returns not_recorded and NEVER creates file
      const offRes = await composeTrackGoals(mockBridge, "Print Displacement Shield", {
        journal: { enabled: false, filePath: journalPath },
      });
      assert.equal(offRes.mode, "record");
      if (offRes.mode === "record") {
        assert.equal(offRes.recorded, false);
        assert.equal(offRes.status, "not_recorded");
        assert.match(offRes.reason ?? "", /MUADDIB_JOURNAL/);
        assert.equal(offRes.related_objective?.title, "Shelter");
      }
      assert.equal(fs.existsSync(journalPath), false);

      // 2. Journal ON -> records explicit goal_track & combines with plan_session in list mode
      const day1 = new Date("2026-12-14T10:00:00.000Z");
      const day4 = new Date("2026-12-17T10:00:00.000Z");

      const rec1 = await composeTrackGoals(mockBridge, "Shelter", {
        journal: { enabled: true, filePath: journalPath, now: () => day1 },
      });
      assert.equal(rec1.mode, "record");
      if (rec1.mode === "record") {
        assert.equal(rec1.recorded, true);
        assert.equal(rec1.status, "recorded");
      }

      const rec2 = await composeTrackGoals(mockBridge, "Unrelated Exploration Goal", {
        journal: { enabled: true, filePath: journalPath, now: () => day4 },
      });
      assert.equal(rec2.mode, "record");
      if (rec2.mode === "record") {
        assert.equal(rec2.recorded, true);
        assert.equal(rec2.related_objective, null);
        assert.match(rec2.progress_note, /not fabricated/i);
      }

      const listed = await composeTrackGoals(mockBridge, undefined, {
        journal: { enabled: true, filePath: journalPath },
        now: () => day4,
      });
      assert.equal(listed.mode, "list");
      if (listed.mode === "list") {
        assert.equal(listed.journal_enabled, true);
        assert.equal(listed.total_goals, 2);
        const shelter = listed.goals.find((g) => g.goal === "Shelter");
        assert.ok(shelter);
        assert.equal(shelter.first_seen, "2026-12-14T10:00:00.000Z");
        assert.equal(shelter.days_active, 3);
        assert.equal(shelter.related_objective?.title, "Shelter");
        assert.equal(shelter.related_objective?.done, true);

        const unrelated = listed.goals.find(
          (g) => g.goal === "Unrelated Exploration Goal",
        );
        assert.ok(unrelated);
        assert.equal(unrelated.days_active, 0);
        assert.equal(unrelated.related_objective, null);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("anomaly detection stays explicitly quiet under 3 sessions and triggers deterministic outliers once >= 3 sessions exist", async () => {
    const nowRef = new Date("2026-12-17T12:00:00.000Z");
    const dayMs = 86_400_000;
    const minMs = 60_000;
    const at = (offsetMs: number) => new Date(nowRef.getTime() + offsetMs).toISOString();

    // 1. Quiet case (< 3 sessions): MUST report quiet explicitly even if alerts exist
    const quietReport = detectJournalAnomalies(
      [
        { timestamp: at(-2 * dayMs), event: "session_start", source: "watch", session_id: "s1" },
        { timestamp: at(-1 * dayMs), event: "session_start", source: "watch", session_id: "s2" },
        { timestamp: at(-20 * minMs), event: "watch_alert", alerts: [{ code: "overheat" }] },
        { timestamp: at(-15 * minMs), event: "watch_alert", alerts: [{ code: "overheat" }] },
        { timestamp: at(-10 * minMs), event: "watch_alert", alerts: [{ code: "overheat" }] },
      ],
      { now: nowRef, currentFuelBurnPerMin: 5.0 },
    );
    assert.equal(quietReport.status, "quiet");
    assert.equal(quietReport.session_count, 2);
    assert.equal(quietReport.min_sessions_required, 3);
    assert.deepEqual(quietReport.anomalies, []);
    assert.match(quietReport.message, /insufficient history/i);

    // 2. Active outliers (>= 3 sessions): alert spike + fuel burn jump + heat cluster
    const outlierEntries = [
      { timestamp: at(-5 * dayMs), event: "session_start" as const, source: "watch", session_id: "s1" },
      { timestamp: at(-5 * dayMs + 30 * minMs), event: "session_end" as const, source: "watch", session_id: "s1", duration_seconds: 1800, fuel_burn_per_minute: 2.0 },
      { timestamp: at(-3 * dayMs), event: "session_start" as const, source: "watch", session_id: "s2" },
      { timestamp: at(-3 * dayMs + 30 * minMs), event: "session_end" as const, source: "watch", session_id: "s2", duration_seconds: 1800, fuel_burn_per_minute: 2.1 },
      { timestamp: at(-2 * dayMs), event: "session_start" as const, source: "watch", session_id: "s3" },
      { timestamp: at(-2 * dayMs + 30 * minMs), event: "session_end" as const, source: "watch", session_id: "s3", duration_seconds: 1800, fuel_burn_per_minute: 1.9 },
      // Prior 6d baseline: 2 alerts total (~0.33/day)
      { timestamp: at(-5 * dayMs + 10 * minMs), event: "watch_alert" as const, alerts: [{ code: "low_fuel_2h" }] },
      { timestamp: at(-3 * dayMs + 10 * minMs), event: "watch_alert" as const, alerts: [{ code: "low_fuel_2h" }] },
      // Recent 24h: 4 alerts including 3 overheat alerts clustered inside 15 minutes
      { timestamp: at(-25 * minMs), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
      { timestamp: at(-18 * minMs), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
      { timestamp: at(-10 * minMs), event: "watch_alert" as const, alerts: [{ code: "overheat" }] },
      { timestamp: at(-5 * minMs), event: "watch_alert" as const, alerts: [{ code: "cargo_nearly_full" }] },
    ];

    const activeReport = detectJournalAnomalies(outlierEntries, {
      now: nowRef,
      currentFuelBurnPerMin: 3.4, // +70% vs ~2.0/min baseline
    });
    assert.equal(activeReport.status, "active");
    assert.equal(activeReport.session_count, 3);
    assert.deepEqual(
      activeReport.anomalies.map((a) => a.code).sort(),
      ["alert_frequency_spike", "fuel_burn_rate_change", "heat_event_clustering"],
    );
    for (const anomaly of activeReport.anomalies) {
      assert.equal(anomaly.source, "estimate");
      assert.ok(Object.keys(anomaly.data).length >= 3);
    }

    // 3. Wired into get_briefing cleanly with journal fixture
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-anom-"));
    const journalPath = path.join(tmpDir, "journal.jsonl");
    try {
      fs.writeFileSync(
        journalPath,
        outlierEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
        "utf8",
      );
      const briefing = await composeBriefing(new MockBridge(), {
        journal: { enabled: true, filePath: journalPath },
        now: () => nowRef,
      });
      assert.equal(briefing.anomalies.status, "active");
      assert.ok(briefing.anomalies.anomalies.length >= 2);
      assert.equal(briefing.history_7d.sessions_count, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("example plugins pack (fuel-margin, objective-reminder, cargo-value) loads cleanly, enforces allowlist, and strips forbidden fields", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const pluginPaths = [
      path.join(repoRoot, "examples", "plugins", "fuel-margin", "fuel-margin.mjs"),
      path.join(repoRoot, "examples", "plugins", "objective-reminder", "objective-reminder.mjs"),
      path.join(repoRoot, "examples", "plugins", "cargo-value", "cargo-value.mjs"),
    ];

    const calledTools: string[] = [];
    const mockBridge = new MockBridge();
    const fixtureBridge: Bridge = {
      connect: async () => {},
      capabilities: () => mockBridge.capabilities(),
      request: async <T>(method: string, params?: Record<string, unknown>) =>
        mockBridge.request<T>(method, params),
      callAllowlistedDownstream: async <T>(toolName: string, args?: Record<string, unknown>) => {
        calledTools.push(toolName);
        if (toolName === "get_vitals") {
          return {
            hull_hp: 2000,
            hull_damage: 0,
            fuel: 450,
            fuel_capacity: 600,
            fuel_burn_per_minute: 2.0,
            fuel_minutes_left: 225, // 3.8 h
            ship_name: "SECRET_SHIP_MUST_BE_STRIPPED",
          } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 345, external: 330, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_objectives") {
          return {
            objectives: [
              {
                title: "Shelter",
                completed: false,
                tasks: [
                  { title: "Mine Ore", completed: true, marker: { x: 1, y: 2, z: 3 } },
                  { title: "Print Shield", completed: false, marker: { x: 4, y: 5, z: 6 } },
                ],
              },
            ],
          } as T;
        }
        if (toolName === "list_cargo") {
          return {
            items: [
              { item_id: 101, type_name: "C-Salt", quantity: 10, unit: "kg", is_fuel: false },
              { item_id: 102, type_name: "Common Ore", quantity: 20, unit: "kg", is_fuel: false },
              { item_id: 103, type_name: "Crude Fuel", quantity: 500, unit: "kg", is_fuel: true },
            ],
          } as T;
        }
        if (toolName === "show_info") {
          if (args?.item_id === 101) {
            return {
              item_id: 101,
              properties: [{ name: "entanglement", value: 2.5 }],
            } as T;
          }
          return { item_id: args?.item_id, properties: [{ name: "density", value: 0.4 }] } as T;
        }
        return {} as T;
      },
    };

    // Copy all three plugins into a temp plugin dir so loadAndRegisterPlugins registers them end-to-end
    const tmpPluginsDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-pack-"));
    for (const p of pluginPaths) {
      fs.copyFileSync(p, path.join(tmpPluginsDir, path.basename(p)));
    }

    const server = new McpServer({ name: "plugin-pack-test", version: "1.0.0-rc.2" });
    const loadResult = await loadAndRegisterPlugins(server, fixtureBridge, {
      enabled: true,
      dir: tmpPluginsDir,
      logError: () => {},
    });

    const client = new Client({ name: "plugin-pack-client", version: "1.0.0-rc.2" });
    const [cT, sT] = InMemoryTransport.createLinkedPair();
    await server.connect(sT);
    await client.connect(cT);

    try {
      assert.equal(loadResult.loadedCount, 3);
      assert.equal(loadResult.toolCount, 3);
      assert.equal(loadResult.errors.length, 0);

      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        [
          "plugin_cargo_value_summary",
          "plugin_fuel_margin_check",
          "plugin_objective_reminder_next",
        ],
      );
      for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.equal(tool.annotations?.destructiveHint, false);
      }

      // 1. fuel-margin plugin
      const fuelRes = await client.callTool({
        name: "plugin_fuel_margin_check",
        arguments: { target_hours: 4 },
      });
      assert.notEqual(fuelRes.isError, true);
      const fuelText = getTextContent(fuelRes);
      assert.equal(fuelText.includes("SECRET_SHIP"), false);
      const fuelJson = JSON.parse(fuelText) as {
        status: string;
        fuel_fill_percent: number;
        estimated_hours_remaining: number;
        source: string;
      };
      assert.equal(fuelJson.fuel_fill_percent, 75);
      assert.equal(fuelJson.estimated_hours_remaining, 3.8);
      assert.equal(fuelJson.status, "below_target");
      assert.equal(fuelJson.source, "estimate");

      // 2. objective-reminder plugin
      const objRes = await client.callTool({
        name: "plugin_objective_reminder_next",
        arguments: { max_items: 5 },
      });
      assert.notEqual(objRes.isError, true);
      const objText = getTextContent(objRes);
      assert.equal(objText.includes("marker"), false);
      const objJson = JSON.parse(objText) as {
        active_reminders: number;
        reminders: Array<{ objective: string; next_step: string }>;
      };
      assert.equal(objJson.active_reminders, 1);
      assert.equal(objJson.reminders[0].next_step, "Print Shield");

      // 3. cargo-value plugin (fuel excluded, C-Salt ranks #1 by chemistry score)
      const cargoRes = await client.callTool({
        name: "plugin_cargo_value_summary",
        arguments: {},
      });
      assert.notEqual(cargoRes.isError, true);
      const cargoJson = JSON.parse(getTextContent(cargoRes)) as {
        fuel_stacks_excluded: number;
        valuation_source: string;
        ranked_stacks: Array<{ name: string; chemistry_score: number; is_fuel: boolean }>;
      };
      assert.equal(cargoJson.fuel_stacks_excluded, 1);
      assert.equal(cargoJson.valuation_source, "estimate");
      assert.equal(cargoJson.ranked_stacks.length, 2);
      assert.equal(cargoJson.ranked_stacks[0].name, "C-Salt");
      assert.equal(cargoJson.ranked_stacks[0].chemistry_score, 25);
      assert.equal(
        cargoJson.ranked_stacks.every((s) => s.is_fuel === false),
        true,
      );

      // Direct fixture ctx test confirming allowlist enforcement across all plugin calls
      const ctx = createPluginContext(fixtureBridge);
      const fuelMod = (await import(pathToFileURL(pluginPaths[0]).href)) as {
        default: { tools: Array<{ handler: (c: typeof ctx, a: Record<string, unknown>) => Promise<Record<string, unknown>> }> };
      };
      const directOut = await fuelMod.default.tools[0].handler(ctx, { target_hours: 2 });
      assert.equal(directOut.status, "healthy");

      assert.equal(
        calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );

      // Verify ecosystem constraints: offline dashboard has zero external requests, core has no discord.js
      const dashHtml = fs.readFileSync(
        path.join(repoRoot, "examples", "dashboard", "index.html"),
        "utf8",
      );
      assert.equal(/(?:src|href)\s*=\s*["']https?:/i.test(dashHtml), false);
      assert.equal(/\bfetch\s*\(/i.test(dashHtml), false);
      assert.match(dashHtml, /FileReader/);
      assert.match(dashHtml, /http:\/\/www\.w3\.org\/2000\/svg/);

      const rootPkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
      ) as { dependencies?: Record<string, string> };
      assert.equal("discord.js" in (rootPkg.dependencies ?? {}), false);
      const bridgePkg = JSON.parse(
        fs.readFileSync(
          path.join(repoRoot, "examples", "discord-bridge", "package.json"),
          "utf8",
        ),
      ) as { dependencies?: Record<string, string> };
      assert.equal("discord.js" in (bridgePkg.dependencies ?? {}), true);

      // Verify distribution manifest sync (package.json <-> server.json)
      const fullRootPkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
      ) as {
        name: string;
        version: string;
        mcpName: string;
        bin: Record<string, string>;
        engines: { node: string };
        files: string[];
        repository: { url: string };
      };
      const serverJson = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "server.json"), "utf8"),
      ) as {
        name: string;
        title: string;
        version: string;
        repository: { url: string };
        packages: Array<{ identifier: string; version: string }>;
      };
      assert.equal(fullRootPkg.name, "muaddib-mcp");
      assert.equal(fullRootPkg.bin["muaddib-mcp"], "dist/index.js");
      assert.equal(fullRootPkg.engines.node, ">=20");
      assert.equal(fullRootPkg.mcpName, "io.github.bonesy512/muaddib-mcp");
      assert.equal(serverJson.name, fullRootPkg.mcpName);
      assert.equal(serverJson.title, "Muad'Dib");
      assert.equal(serverJson.version, fullRootPkg.version);
      assert.equal(serverJson.packages[0].identifier, fullRootPkg.name);
      assert.equal(serverJson.packages[0].version, fullRootPkg.version);
      assert.equal(serverJson.repository.url, "https://github.com/bonesy512/muaddib-mcp");
      assert.equal(fullRootPkg.repository.url, "https://github.com/bonesy512/muaddib-mcp.git");
      assert.equal(fullRootPkg.files.includes("!examples/**/node_modules/**"), true);
    } finally {
      await client.close();
      await server.close();
      fs.rmSync(tmpPluginsDir, { recursive: true, force: true });
    }
  });
});

describe("Muad'Dib navigator intelligence stride (risk_forecast, loot_triage, recipe_roi, return_trip)", () => {
  it("risk_forecast classifies all 4 bands, ranks what_kills_you_first, and reports missing telemetry & confidence honestly", () => {
    // 1. Low band (full telemetry observed -> high confidence)
    const low = evaluateRiskForecast({
      ship: {
        hull_percent: 100,
        fuel: { current: 500, capacity: 600, estimated_minutes_remaining: 360 },
        cargo: { used_m3: 20, capacity_m3: 60 },
        temperature: { internal_k: 310, overheat_at_k: 500, state: "nominal" },
      },
      targets: { attacking_me: [], targeted_by: [] },
      recurringTrends: [],
      journalEnabled: true,
    });
    assert.equal(low.band, "low");
    assert.equal(low.score, 0);
    assert.equal(low.confidence, "high");
    assert.deepEqual(low.missing_telemetry, []);
    assert.deepEqual(low.what_kills_you_first, []);

    // 2. Moderate band (heat >= 85% + fuel < 60m -> 12 + 14 = 26)
    const mod = evaluateRiskForecast({
      ship: {
        hull_percent: 100,
        fuel: { current: 90, capacity: 600, estimated_minutes_remaining: 45 },
        cargo: { used_m3: 10, capacity_m3: 60 },
        temperature: { internal_k: 440, overheat_at_k: 500, state: "nominal" },
      },
      targets: { attacking_me: [], targeted_by: [] },
      journalEnabled: false,
    });
    assert.equal(mod.band, "moderate");
    assert.equal(mod.score, 26);
    assert.deepEqual(
      mod.what_kills_you_first.map((h) => h.hazard),
      ["fuel", "heat"],
    );
    assert.equal(mod.what_kills_you_first[0].time_source, "estimate");

    // 3. High band (overheat 20 + low fuel <30m 20 + hull <50% 12 = 52)
    const high = evaluateRiskForecast({
      ship: {
        hull_percent: 42,
        fuel: { current: 30, capacity: 600, estimated_minutes_remaining: 20 },
        cargo: { used_m3: 20, capacity_m3: 60 },
        temperature: { internal_k: 530, overheat_at_k: 500, state: "overheated" },
      },
      targets: { attacking_me: [], targeted_by: [] },
      journalEnabled: false,
    });
    assert.equal(high.band, "high");
    assert.equal(high.score, 52);

    // 4. Critical band (under attack 30 + critical heat 25 + fuel depleted 22 + hull <25% 15 = 92)
    const crit = evaluateRiskForecast({
      ship: {
        hull_percent: 20,
        fuel: { current: 0, capacity: 600, estimated_minutes_remaining: 0 },
        cargo: { used_m3: 59, capacity_m3: 60 },
        temperature: { internal_k: 1550, overheat_at_k: 500, state: "critical" },
      },
      targets: { attacking_me: [9001], targeted_by: [9001] },
      recurringTrends: [
        {
          code: "overheat",
          count: 4,
          first_half_count: 1,
          second_half_count: 3,
          trend: "increasing",
          trend_source: "estimate",
          latest_timestamp: "2026-12-17T10:00:00.000Z",
        },
      ],
      journalEnabled: true,
    });
    assert.equal(crit.band, "critical");
    assert.ok(crit.score >= 75);
    assert.equal(crit.what_kills_you_first[0].hazard, "hostiles");
    assert.equal(crit.what_kills_you_first[0].time_source, "immediate");
    assert.equal(crit.what_kills_you_first[1].hazard, "heat");
    assert.ok(crit.mitigations.length >= 3);

    // 5. Missing telemetry honesty -> low confidence & explicit missing list
    const sparse = evaluateRiskForecast({
      ship: { hull_percent: 80 },
      targets: null,
      journalEnabled: false,
    });
    assert.equal(sparse.confidence, "low");
    assert.ok(sparse.missing_telemetry.some((m) => m.includes("list_targets")));
    assert.ok(sparse.missing_telemetry.some((m) => m.includes("temperature")));
    assert.ok(sparse.missing_telemetry.some((m) => m.includes("fuel_minutes_left")));
    assert.ok(sparse.missing_telemetry.some((m) => m.includes("cargo_capacity")));
  });

  it("loot_triage ranks by value density per m3, protects fuel stacks unconditionally, and returns executed:false", () => {
    const triage = evaluateLootTriage({
      cargoUsedM3: 94,
      cargoCapacityM3: 100,
      thresholdPercent: 85,
      objectives: [
        {
          title: "Shelter",
          done: false,
          steps: [{ label: "Collect C-Salt", done: false }],
        },
      ],
      schemas: [
        {
          name: "Shield Core",
          missing: [{ name: "Rare Alloy" }],
        },
      ],
      stacks: [
        // Fuel stack MUST NEVER appear in ranked_stacks or jettison_candidates!
        { name: "Crude Fuel", quantity: 500, unit: "kg", volume_m3: 30, is_fuel: true },
        // High chemistry + active objective + tiny volume -> top density
        {
          name: "C-Salt",
          quantity: 5,
          unit: "kg",
          volume_m3: 2,
          is_fuel: false,
          properties: [{ name: "entanglement", value_per_unit: 3 }],
        },
        // Needed by near-miss schema + small volume -> mid density
        { name: "Rare Alloy", quantity: 10, unit: "kg", volume_m3: 4, is_fuel: false },
        // Heavy bulky junk with zero properties/objectives/recipes -> lowest density (first jettison candidate)
        { name: "Bulky Slag", quantity: 100, unit: "kg", volume_m3: 15, is_fuel: false },
        // Second bulky low-value stack
        { name: "Scrap Metal", quantity: 40, unit: "kg", volume_m3: 8, is_fuel: false },
      ],
    });

    assert.equal(triage.executed, false);
    assert.equal(triage.suggestion_only, true);
    assert.equal(triage.over_threshold, true);
    assert.equal(triage.fuel_stacks_protected, 1);
    assert.equal(triage.fuel_volume_protected_m3, 30);

    // Fuel excluded from both ranked_stacks and jettison_candidates
    assert.equal(triage.ranked_stacks.some((s) => s.name === "Crude Fuel"), false);
    assert.equal(triage.jettison_candidates.some((c) => c.name === "Crude Fuel"), false);

    // Highest density kept first: C-Salt > Rare Alloy > Scrap Metal > Bulky Slag
    assert.deepEqual(
      triage.ranked_stacks.map((s) => s.name),
      ["C-Salt", "Rare Alloy", "Scrap Metal", "Bulky Slag"],
    );

    // Need to free 9 m3 (94 -> 85): Bulky Slag alone (15 m3, lowest density) frees enough!
    assert.equal(triage.jettison_candidates.length, 1);
    assert.equal(triage.jettison_candidates[0].name, "Bulky Slag");
    assert.equal(triage.total_freed_m3, 15);
    assert.equal(triage.projected_fill_percent, 79);

    // Under threshold -> zero jettison candidates
    const under = evaluateLootTriage({
      cargoUsedM3: 50,
      cargoCapacityM3: 100,
      thresholdPercent: 85,
      stacks: [{ name: "Bulky Slag", quantity: 100, volume_m3: 15, is_fuel: false }],
    });
    assert.equal(under.over_threshold, false);
    assert.deepEqual(under.jettison_candidates, []);
    assert.equal(under.executed, false);
  });

  it("recipe_roi orders schemas by objective relevance + downstream usage vs input scarcity and flags near-misses", () => {
    const roi = evaluateRecipeRoi({
      topN: 3,
      maxMissing: 2,
      objectives: [
        {
          title: "Shelter",
          done: false,
          steps: [{ label: "Print Displacement Shield", done: false }],
        },
      ],
      recipes: [
        // Craftable now + feeds 2 downstream recipes -> very high ROI!
        {
          name: "Refine Alloy",
          facility: "Emergency Processor",
          kind: "refine",
          output_names: ["Refined Alloy"],
          inputs: [{ name: "Raw Ore", required: 50 }],
          missing_inputs: [],
        },
        // Active objective match, craftable now -> highest ROI!
        {
          name: "Print Displacement Shield",
          facility: "Emergency Printer",
          kind: "print",
          output_names: ["Displacement Shield"],
          inputs: [{ name: "Refined Alloy", required: 10 }],
          missing_inputs: [],
        },
        // Near-miss (2 missing + trait scarcity), no objective, no downstream -> lowest ROI
        {
          name: "Ornamental Plate",
          facility: "Emergency Printer",
          kind: "print",
          output_names: ["Ornamental Plate"],
          inputs: [
            { name: "Refined Alloy", required: 5 },
            { name: "Trait(exotic)", has_traits: true },
          ],
          missing_inputs: ["Refined Alloy", "Trait(exotic)"],
        },
        // Exceeds maxMissing=2 -> excluded
        {
          name: "Impossible Ship",
          facility: "Emergency Printer",
          kind: "print",
          output_names: ["Impossible Ship"],
          inputs: [],
          missing_inputs: ["A", "B", "C"],
        },
      ],
    });

    assert.equal(roi.fuel_excluded, true);
    assert.equal(roi.score_source, "estimate");
    assert.equal(roi.total_evaluated, 3);
    assert.deepEqual(
      roi.recommendations.map((r) => r.name),
      ["Print Displacement Shield", "Refine Alloy", "Ornamental Plate"],
    );
    assert.equal(roi.recommendations[0].craftable_now, true);
    assert.equal(roi.recommendations[0].near_miss, false);
    assert.equal(roi.recommendations[1].breakdown.downstream_usage_count, 2);
    assert.equal(roi.recommendations[2].near_miss, true);
    assert.equal(roi.recommendations[2].missing_count, 2);
    assert.ok(
      roi.recommendations[0].roi_score > roi.recommendations[1].roi_score &&
        roi.recommendations[1].roi_score > roi.recommendations[2].roi_score,
    );
  });

  it("return_trip produces accurate go / caution / return_now verdicts with margins, estimates, and missing telemetry honesty", () => {
    // 1. GO: plenty of fuel, cargo headroom, cool, healthy hull, shield active >= 8h, no hostiles
    const go = evaluateReturnTrip({
      ship: {
        hull_percent: 100,
        fuel: { current: 550, capacity: 600, estimated_minutes_remaining: 600 }, // 10 h
        cargo: { used_m3: 15, capacity_m3: 60 }, // 45 m3 free
        displacement_shield: { fitted: true, active: true, fuel_hours_remaining: 10 },
        temperature: { internal_k: 340, overheat_at_k: 500, state: "nominal" },
      },
      targets: { attacking_me: [], targeted_by: [] },
      runMinutes: 30,
      expectedCargoM3: 10,
      offlineHours: 8,
    });
    assert.equal(go.can_i_make_one_more_run, "go");
    assert.equal(go.assumptions.source, "estimate");
    assert.equal(go.margins.fuel_margin_minutes, 540);
    assert.equal(go.margins.cargo_margin_m3, 35);
    assert.deepEqual(go.blocking_factors, []);
    assert.deepEqual(go.missing_telemetry, []);

    // 2. CAUTION: missing temperature & targets + post-run shield endurance < 8h
    const caution = evaluateReturnTrip({
      ship: {
        hull_percent: 95,
        fuel: { current: 240, capacity: 600, estimated_minutes_remaining: 240 }, // 4 h
        cargo: { used_m3: 20, capacity_m3: 60 },
        displacement_shield: { fitted: true, active: false, fuel_hours_remaining: 4 },
        temperature: null,
      },
      targets: null,
      runMinutes: 30,
      expectedCargoM3: 10,
      offlineHours: 8,
    });
    assert.equal(caution.can_i_make_one_more_run, "caution");
    assert.ok(caution.caution_factors.length >= 2);
    assert.ok(caution.missing_telemetry.some((m) => m.includes("temperature")));
    assert.ok(caution.missing_telemetry.some((m) => m.includes("list_targets")));

    // 3. RETURN_NOW: hostile lock OR overheated OR insufficient cargo/fuel
    const returnNow = evaluateReturnTrip({
      ship: {
        hull_percent: 45,
        fuel: { current: 40, capacity: 600, estimated_minutes_remaining: 35 },
        cargo: { used_m3: 56, capacity_m3: 60 }, // only 4 m3 free < 10 m3 expected
        displacement_shield: { fitted: true, active: false, fuel_hours_remaining: 0.6 },
        temperature: { internal_k: 540, overheat_at_k: 500, state: "overheated" },
      },
      targets: { attacking_me: [], targeted_by: [888] },
      runMinutes: 30,
      expectedCargoM3: 10,
    });
    assert.equal(returnNow.can_i_make_one_more_run, "return_now");
    assert.ok(returnNow.blocking_factors.length >= 4);
    assert.match(returnNow.headline, /^RETURN NOW:/);
  });

  it("wires risk_forecast headline into both get_briefing and advise ranking (including hostile lock escalation)", async () => {
    const harness = await createMockDownstreamHarness({
      get_vitals: () => ({
        payload: {
          hull_hp: 2000,
          hull_damage: 0,
          fuel: 400,
          fuel_capacity: 600,
          fuel_burn_per_minute: 1.5,
          fuel_minutes_left: 260,
          cargo_used: 15,
          cargo_capacity: 60,
        },
      }),
      get_temperature: () => ({
        payload: { internal: 340, external: 330, overheat_at: 500, state: "nominal" },
      }),
      list_targets: () => ({
        payload: {
          active: null,
          attacking_me: [9001],
          health: [],
          locked: [],
          locking: [],
          targeted_by: [9001],
        },
      }),
      list_modules: () => ({
        payload: {
          modules: [
            {
              module_id: 1,
              type_name: "Displacement Shield",
              online: true,
              active: true,
              can_activate: true,
              power_switch: true,
            },
          ],
        },
      }),
      get_ship_stats: () => ({ payload: { sections: [] } }),
      list_sections: () => ({
        payload: { section_count: 1, interior_modules: 1, exterior_modules: 0, exterior_limit: 2, sections: [] },
      }),
      list_objectives: () => ({ payload: { completed: 0, total: 0, objectives: [] } }),
      list_industry: () => ({ payload: { modules: [] } }),
      list_cargo: () => ({ payload: { containers: [], items: [] } }),
    });

    try {
      const adviseRes = await harness.client.callTool({ name: "advise", arguments: {} });
      assert.notEqual(adviseRes.isError, true);
      const advice = JSON.parse(getTextContent(adviseRes)) as {
        actions: Array<{ rank: number; severity: string; tool_hint: string; why: string }>;
        risk_forecast: { score: number; band: string; headline: string; top_hazard: string };
      };
      assert.equal(advice.risk_forecast.top_hazard, "hostiles");
      assert.match(advice.risk_forecast.headline, /Session risk/);
      // Hostile attack from risk_forecast ranks #1 in advise!
      assert.equal(advice.actions[0].rank, 1);
      assert.equal(advice.actions[0].severity, "critical");
      assert.equal(advice.actions[0].tool_hint, "risk_forecast");

      const briefRes = await harness.client.callTool({ name: "get_briefing", arguments: {} });
      assert.notEqual(briefRes.isError, true);
      const briefing = JSON.parse(getTextContent(briefRes)) as {
        risk_forecast: { score: number; band: string; headline: string; top_hazard: string };
        talking_points: string[];
      };
      assert.equal(briefing.risk_forecast.top_hazard, "hostiles");
      assert.ok(
        briefing.talking_points.some((tp) => tp.includes(briefing.risk_forecast.headline)),
      );

      // Verify all four new tools obey allowlist over mocked downstream
      for (const toolCall of [
        { name: "risk_forecast", arguments: {} },
        { name: "loot_triage", arguments: { cargo_threshold_percent: 85 } },
        { name: "recipe_roi", arguments: { top_n: 5, max_missing: 2 } },
        { name: "return_trip", arguments: { run_minutes: 30 } },
      ]) {
        const res = await harness.client.callTool(toolCall);
        assert.notEqual(res.isError, true, toolCall.name);
      }

      assert.equal(
        harness.calledTools.every((t) => isAllowedDownstreamTool(t)),
        true,
      );
    } finally {
      await harness.close();
    }
  });
});

describe("Muad'Dib live-ops prep stride (validate --diff patch-day adapter)", () => {
  it("parseValidateArgs parses --diff alongside --mock and --json", () => {
    assert.deepEqual(parseValidateArgs([]), { mock: false, json: false, diff: false });
    assert.deepEqual(parseValidateArgs(["--diff"]), { mock: false, json: false, diff: true });
    assert.deepEqual(parseValidateArgs(["--diff", "--mock", "--json"]), {
      mock: true,
      json: true,
      diff: true,
    });
  });

  it("runValidateDiff --mock parses full docs/official-tools.md snapshot (301 tools) with zero drift", async () => {
    const report = await runValidateDiff({ mock: true });
    assert.equal(report.ok, true);
    assert.equal(report.drift_detected, false);
    assert.equal(report.connect_error, null);
    assert.equal(report.snapshot_tool_count, 301);
    assert.equal(report.downstream_tool_count, 301);
    assert.equal(report.compared_mcp_meta, true);
    assert.deepEqual(report.summary, {
      added: 0,
      removed: 0,
      scope_moves: 0,
      changed: 0,
      allowlist_impacted: 0,
      action_allowlist_impacted: 0,
    });
    const text = formatInventoryDiffReport(report);
    assert.match(text, /\[PASS\] Zero tool inventory drift/);
  });

  it("runValidateDiff detects added, removed, scope moves, and changed schemas, flags allowlist impact, and never writes snapshot", async () => {
    const sampleSnapshotMd = [
      "# Official Snapshot",
      "Snapshot generated on 2026-12-16.",
      "## Full Tool Inventory by Scope",
      "",
      "### Scope: `observe` (2 tools)",
      "",
      "#### `get_vitals`",
      "",
      "**Scope:** `observe` | **Group:** `ship`",
      "",
      "**Input Schema:**",
      "",
      "```json",
      JSON.stringify({
        type: "object",
        properties: { character: { type: "string" } },
      }),
      "```",
      "",
      "#### `get_temperature`",
      "",
      "**Scope:** `observe` | **Group:** `ship`",
      "",
      "**Input Schema:**",
      "",
      "```json",
      JSON.stringify({
        type: "object",
        properties: { character: { type: "string" } },
      }),
      "```",
      "",
      "### Scope: `industry` (1 tools)",
      "",
      "#### `start_job`",
      "",
      "**Scope:** `industry` | **Group:** `industry`",
      "",
      "**Input Schema:**",
      "",
      "```json",
      JSON.stringify({
        type: "object",
        properties: {
          module_id: { type: "integer" },
          recipe_id: { type: "integer" },
        },
        required: ["module_id", "recipe_id"],
      }),
      "```",
      "",
      "### Scope: `mcp-meta` (1 tools)",
      "",
      "#### `use_character`",
      "",
      "**Scope:** `mcp-meta`",
      "",
      "**Input Schema:**",
      "",
      "```json",
      JSON.stringify({
        type: "object",
        properties: { character: { type: "string" } },
      }),
      "```",
    ].join("\n");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "muaddib-diff-test-"));
    const snapFile = path.join(tmpDir, "official-tools.md");
    fs.writeFileSync(snapFile, sampleSnapshotMd, "utf8");

    const calledTools: string[] = [];
    const mockDownstream = {
      async connect() {},
      async callTool<T = unknown>(name: string): Promise<T> {
        calledTools.push(name);
        return {
          commands: [
            // get_vitals: parameter added + type changed
            { command: "get_vitals", scope: "observe", group: "ship", wallet_when: false },
            // get_temperature: REMOVED (missing from downstream!)
            // start_job: SCOPE MOVED from industry -> ship + wallet_when flipped!
            { command: "start_job", scope: "ship", group: "industry", wallet_when: true },
            // brand_new_tool: ADDED in observe
            { command: "brand_new_tool", scope: "observe", group: "scan", wallet_when: false },
          ],
        } as T;
      },
      async listTools() {
        return [
          {
            name: "get_vitals",
            inputSchema: {
              type: "object",
              properties: {
                character: { type: "integer" },
                include_thermal: { type: "boolean" },
              },
              required: ["include_thermal"],
            },
          },
          {
            name: "start_job",
            inputSchema: {
              type: "object",
              properties: {
                module_id: { type: "integer" },
                recipe_id: { type: "integer" },
              },
              required: ["module_id", "recipe_id"],
            },
          },
          {
            name: "brand_new_tool",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "use_character",
            inputSchema: {
              type: "object",
              properties: { character: { type: "string" } },
            },
          },
        ];
      },
      async close() {},
    };

    try {
      const report = await runValidateDiff({
        snapshotPath: snapFile,
        downstream: mockDownstream,
      });

      // Drift forces ok: false (CLI exits nonzero).
      assert.equal(report.ok, false);
      assert.equal(report.drift_detected, true);
      assert.equal(report.summary.added, 1);
      assert.equal(report.summary.removed, 1);
      assert.equal(report.summary.scope_moves, 1);
      assert.equal(report.summary.changed, 2); // get_vitals schema + start_job wallet_when
      assert.equal(report.summary.allowlist_impacted, 2); // get_vitals + get_temperature
      assert.equal(report.summary.action_allowlist_impacted, 1); // start_job

      assert.equal(report.added[0].name, "brand_new_tool");
      assert.equal(report.added[0].scope, "observe");

      assert.equal(report.removed[0].name, "get_temperature");
      assert.equal(report.removed[0].allowlisted, true);

      assert.equal(report.scope_moves[0].name, "start_job");
      assert.equal(report.scope_moves[0].from_scope, "industry");
      assert.equal(report.scope_moves[0].to_scope, "ship");
      assert.equal(report.scope_moves[0].action_allowlisted, true);

      const vitalsChange = report.changed.find((c) => c.name === "get_vitals");
      assert.ok(vitalsChange);
      assert.equal(vitalsChange.allowlisted, true);
      assert.ok(vitalsChange.changes.some((ch) => ch.includes("include_thermal")));
      assert.ok(vitalsChange.changes.some((ch) => ch.includes("type changed")));

      // Only allowlisted available_commands was invoked.
      assert.deepEqual(calledTools, ["available_commands"]);
      assert.equal(calledTools.every((t) => isAllowedDownstreamTool(t)), true);

      // Formatter reports drift and manual-only update command, and snapshot file is untouched.
      const formatted = formatInventoryDiffReport(report);
      assert.match(formatted, /Patch-Day Drift DETECTED/);
      assert.match(formatted, /READ-ALLOWLIST IMPACT/);
      assert.match(formatted, /ACTION-ALLOWLIST IMPACT/);
      assert.ok(formatted.includes(MANUAL_SNAPSHOT_UPDATE_COMMAND));
      assert.equal(fs.readFileSync(snapFile, "utf8"), sampleSnapshotMd);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("available_commands-only diff skips mcp-meta without false removals and parses object-map/split shapes", () => {
    const snap = parseOfficialToolsSnapshot(
      [
        "### Scope: `observe` (1 tools)",
        "#### `get_vitals`",
        "**Scope:** `observe` | **Group:** `ship`",
        "**Input Schema:**",
        "```json",
        '{"type":"object","properties":{}}',
        "```",
        "### Scope: `mcp-meta` (1 tools)",
        "#### `use_character`",
        "**Scope:** `mcp-meta`",
        "**Input Schema:**",
        "```json",
        '{"type":"object","properties":{}}',
        "```",
      ].join("\n"),
      "fixture.md",
    );

    const parsedMap = parseAvailableCommandsInventory({
      commands: {
        get_vitals: { scope: "observe", group: "ship" },
      },
    });
    assert.equal(parsedMap.size, 1);

    const splitParsed = parseAvailableCommandsInventory({
      available: [{ command: "get_vitals", scope: "observe", group: "ship" }],
      unavailable: [{ command: "warp_to", scope: "nav", group: "nav" }],
    });
    assert.equal(splitParsed.size, 2);

    const entries = new Map([
      [
        "get_vitals",
        {
          name: "get_vitals",
          scope: "observe",
          group: "ship",
          has_group: true,
          wallet_when: false,
          schema: null,
          source: "available_commands" as const,
        },
      ],
    ]);

    const report = diffOfficialInventories(snap, entries, {
      mode: "live",
      sourcesUsed: ["available_commands"],
      comparedMcpMeta: false,
    });
    assert.equal(report.ok, true);
    assert.equal(report.removed.length, 0);
  });

  it("DownstreamClient.listTools discovers tool schemas read-only over MCP without bypassing callTool allowlist", async () => {
    const mockServer = new McpServer({
      name: "mock-official-mcp",
      version: "1.0.0",
    });
    mockServer.registerTool(
      "get_vitals",
      {
        description: "Ship vitals",
        inputSchema: { character: z.string().optional() },
      },
      async () => ({ content: [{ type: "text", text: "{}" }] }),
    );
    mockServer.registerTool(
      "self_destruct",
      {
        description: "Destructive command",
        inputSchema: {},
      },
      async () => ({ content: [{ type: "text", text: "{}" }] }),
    );

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mockServer.connect(serverTransport);

    const downstream = new DownstreamClient({ transport: clientTransport });
    try {
      await downstream.connect();
      const listed = await downstream.listTools();
      assert.deepEqual(
        listed.map((t) => t.name).sort(),
        ["get_vitals", "self_destruct"],
      );
      const vitalsMeta = listed.find((t) => t.name === "get_vitals");
      assert.ok(vitalsMeta?.inputSchema);

      // Even though self_destruct appeared in listTools metadata, callTool still blocks it.
      await assert.rejects(
        () => downstream.callTool("self_destruct"),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "permission_denied" &&
          err.retryable === false,
      );
    } finally {
      await downstream.close();
      await mockServer.close();
    }
  });
});

describe("selectNonFuelItemIdsForStep qualifying_types stack selection", () => {
  const opticTraitInput = {
    name: "Any item carrying · Optical Transmission · Mineral Density",
    type_id: null,
    qualifying_types: [
      { type_id: 1001, type_name: "Clear Quartz" },
      { type_id: 1002, type_name: "Vitreous Silica" },
    ],
    required: 480,
    from_cargo: 480,
    produced: 0,
    to_gather: 0,
    unit: "kg",
  };

  it("trait input selects qualifying non-fuel stack with smallest sufficient stack first (and multi-stack same-type fallback)", () => {
    const cargo = [
      { item_id: "non-qual", type_id: 9999, type_name: "Iron Ore", quantity: 900, is_fuel: false },
      { item_id: "q-small-short", type_id: 1001, type_name: "Clear Quartz", quantity: 200, is_fuel: false },
      { item_id: "q-big", type_id: 1002, type_name: "Vitreous Silica", quantity: 1500, is_fuel: false },
      { item_id: "q-smallest-fit", type_id: 1001, type_name: "Clear Quartz", quantity: 520, is_fuel: false },
    ];

    const res = selectNonFuelItemIdsForStep(cargo, [opticTraitInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.itemIds, ["q-smallest-fit"]);
    }

    // Multi-stack same-type fallback when no single stack reaches 480:
    // type 1001 sums to 550 (250 + 300) < type 1002 sum 800 (400 + 400).
    const splitCargo = [
      { item_id: "b1", type_id: 1002, type_name: "Vitreous Silica", quantity: 400, is_fuel: false },
      { item_id: "b2", type_id: 1002, type_name: "Vitreous Silica", quantity: 400, is_fuel: false },
      { item_id: "a2", type_id: 1001, type_name: "Clear Quartz", quantity: 300, is_fuel: false },
      { item_id: "a1", type_id: 1001, type_name: "Clear Quartz", quantity: 250, is_fuel: false },
    ];
    const splitRes = selectNonFuelItemIdsForStep(splitCargo, [opticTraitInput]);
    assert.equal(splitRes.ok, true);
    if (splitRes.ok) {
      assert.deepEqual(splitRes.itemIds, ["a1", "a2"]);
    }
  });

  it("fuel stack in qualifying_types is strictly excluded (falls back to non-fuel or refuses)", () => {
    const cargoWithFuelAndNonFuel = [
      { item_id: "fuel-500", type_id: 1001, type_name: "Clear Quartz", quantity: 500, is_fuel: true },
      { item_id: "nonfuel-700", type_id: 1002, type_name: "Vitreous Silica", quantity: 700, is_fuel: false },
    ];

    const res = selectNonFuelItemIdsForStep(cargoWithFuelAndNonFuel, [opticTraitInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.itemIds, ["nonfuel-700"]);
    }

    const fuelOnlyCargo = [
      { item_id: "fuel-5000", type_id: 1001, type_name: "Clear Quartz", quantity: 5000, is_fuel: true },
    ];
    const refused = selectNonFuelItemIdsForStep(fuelOnlyCargo, [opticTraitInput]);
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.match(refused.reason, /fuel stacks are strictly excluded/i);
    }
  });

  it("refuses safely when no qualifying stack exists or quantity is short", () => {
    const shortCargo = [
      { item_id: "q-short", type_id: 1001, type_name: "Clear Quartz", quantity: 300, is_fuel: false },
    ];
    const shortRes = selectNonFuelItemIdsForStep(shortCargo, [opticTraitInput]);
    assert.equal(shortRes.ok, false);
    if (!shortRes.ok) {
      assert.match(shortRes.reason, /need 480/);
    }

    const noQualCargo = [
      { item_id: "other", type_id: 7777, type_name: "Common Rock", quantity: 2000, is_fuel: false },
    ];
    const noQualRes = selectNonFuelItemIdsForStep(noQualCargo, [opticTraitInput]);
    assert.equal(noQualRes.ok, false);

    // Separate qualifying types that individually fall short must not be mixed.
    const mixedShortCargo = [
      { item_id: "t1", type_id: 1001, type_name: "Clear Quartz", quantity: 300, is_fuel: false },
      { item_id: "t2", type_id: 1002, type_name: "Vitreous Silica", quantity: 250, is_fuel: false },
    ];
    const mixedRes = selectNonFuelItemIdsForStep(mixedShortCargo, [opticTraitInput]);
    assert.equal(mixedRes.ok, false);
  });

  it("exact type_id selection path remains unchanged (largest matching non-fuel stack first)", () => {
    const exactInput = {
      name: "Structural Plate",
      type_id: 98214,
      required: 500,
      from_cargo: 500,
      produced: 0,
      to_gather: 0,
      unit: "count",
    };
    const cargo = [
      { item_id: "plate-fuel", type_id: 98214, type_name: "Structural Plate", quantity: 9999, is_fuel: true },
      { item_id: "plate-small", type_id: 98214, type_name: "Structural Plate", quantity: 400, is_fuel: false },
      { item_id: "plate-large", type_id: 98214, type_name: "Structural Plate", quantity: 600, is_fuel: false },
    ];

    const res = selectNonFuelItemIdsForStep(cargo, [exactInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.itemIds, ["plate-large"]);
    }

    const shortExact = selectNonFuelItemIdsForStep(
      [{ item_id: "plate-small", type_id: 98214, type_name: "Structural Plate", quantity: 400, is_fuel: false }],
      [exactInput],
    );
    assert.equal(shortExact.ok, false);
  });

  it("buildCraftPlan propagates qualifying_types so confirmed runCraftAction executes trait recipe with smallest sufficient non-fuel stack", async () => {
    const catalog = {
      facilities: [
        {
          facility: { module_id: 700, name: "Emergency Printer", online: true },
          recipes: [
            {
              recipe_id: 70,
              name: "Optic",
              kind: "print",
              run_seconds: 10,
              inputs_per_run: [
                {
                  index: 0,
                  name: "Any item carrying · Optical Transmission · Mineral Density",
                  type_id: null,
                  qualifying_types: [
                    { type_id: 1001, type_name: "Clear Quartz" },
                    { type_id: 1002, type_name: "Vitreous Silica" },
                  ],
                  per_run: 480,
                  unit: "kg",
                },
              ],
              outputs_per_run: [
                { index: 0, name: "Optic", type_id: 98216, per_run: 12, unit: "units" },
              ],
            },
          ],
        },
      ],
      cargo: [
        { item_id: 901, type_id: 1001, type_name: "Clear Quartz", quantity: 500, unit: "kg", is_fuel: true },
        { item_id: 902, type_id: 1002, type_name: "Vitreous Silica", quantity: 1400, unit: "kg", is_fuel: false },
        { item_id: 903, type_id: 1001, type_name: "Clear Quartz", quantity: 600, unit: "kg", is_fuel: false },
      ],
    };

    const plan = await buildCraftPlan(catalog, "Optic", 1);
    assert.equal(plan.found, true);
    assert.equal(plan.steps.length, 1);
    assert.deepEqual(plan.steps[0].inputs[0].qualifying_types, [
      { type_id: 1001, type_name: "Clear Quartz" },
      { type_id: 1002, type_name: "Vitreous Silica" },
    ]);

    let industryPoll = 0;
    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan as T;
        throw new BridgeError("capability_unavailable", `Unexpected ${method}`);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return {
            hull_hp: 2000,
            hull_damage: 0,
            fuel: 1800,
            fuel_capacity: 2000,
            fuel_minutes_left: 4000,
          } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 10, external: 10, overheat_at: 500, state: "frozen" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [], locked: [], locking: [] } as T;
        }
        if (toolName === "list_industry") {
          industryPoll++;
          return {
            modules: [
              {
                module_id: 700,
                name: "Emergency Printer",
                online: true,
                job: industryPoll === 1 ? null : { state: "ready" },
              },
            ],
          } as T;
        }
        if (toolName === "list_cargo") {
          return { items: catalog.cargo } as T;
        }
        throw new BridgeError("capability_unavailable", `Unexpected ${toolName}`);
      },
    };

    const innerCaller = new MockActionCaller();
    const actionCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const actionCaller = {
      async connect() {
        await innerCaller.connect();
      },
      async close() {
        await innerCaller.close();
      },
      async callActionTool<T = unknown>(
        tool: string,
        args: Record<string, unknown> = {},
      ): Promise<T> {
        actionCalls.push({ tool, args });
        return innerCaller.callActionTool<T>(tool, args);
      },
    };

    const res = await runCraftAction(
      readBridge,
      actionCaller,
      { target: "Optic", quantity: 1, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, sleep: async () => {} },
    );

    assert.equal(res.mode, "executed");
    assert.equal(res.executed, true);
    assert.equal(res.fuel_stacks_consumed, 0);
    const startCall = actionCalls.find((c) => c.tool === "start_job");
    assert.ok(startCall);
    // Selects item_id 903 (non-fuel 600 kg) over fuel 901 (500 kg) and larger non-fuel 902 (1400 kg).
    assert.deepEqual(startCall.args.item_ids, [903]);
  });
});

describe("Downstream compact-mode auto-detection & pre-dispatch enforcement", () => {
  function createCompactServer(
    onDispatch: (name: string, params: Record<string, unknown>) => {
      payload?: unknown;
      isError?: boolean;
      errorText?: string;
    },
  ) {
    const server = new McpServer({
      name: "mock-compact-ghostprotocol",
      version: "1.0.0",
    });
    server.registerTool(
      "find_commands",
      { description: "Find commands", inputSchema: {} },
      async () => ({ content: [{ type: "text", text: "{}" }] }),
    );
    server.registerTool(
      "describe_command",
      { description: "Describe command", inputSchema: { name: z.string() } },
      async () => ({ content: [{ type: "text", text: "{}" }] }),
    );
    server.registerTool(
      "call_command",
      {
        description: "Run one command",
        inputSchema: {
          name: z.string(),
          params: z.record(z.unknown()).optional(),
        },
      },
      async ({ name, params }: { name: string; params?: Record<string, unknown> }) => {
        const res = onDispatch(name, params ?? {});
        if (res.isError) {
          return {
            isError: true,
            content: [{ type: "text", text: res.errorText ?? '{"code":"refused"}' }],
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res.payload ?? {}) }],
        };
      },
    );
    return server;
  }

  it("detectDispatchModeFromToolNames distinguishes compact vs direct and hybrid servers", () => {
    assert.equal(
      detectDispatchModeFromToolNames([
        "find_commands",
        "describe_command",
        "call_command",
        "wait_for_event",
        "use_character",
        "pilot_task",
        "pilot_task_status",
        "pilot_task_stop",
      ]),
      "compact",
    );
    assert.equal(detectDispatchModeFromToolNames(["call_command"]), "compact");
    assert.equal(
      detectDispatchModeFromToolNames(["call_command", "get_vitals"]),
      "direct",
    );
    assert.equal(
      detectDispatchModeFromToolNames(["get_vitals", "list_objectives"]),
      "direct",
    );
    assert.equal(detectDispatchModeFromToolNames([]), "direct");
  });

  it("compact dispatch routes allowlisted DownstreamClient and ActionDownstreamClient calls via call_command({name, params}) and caches mode per connection", async () => {
    const readDispatches: Array<{ name: string; params: Record<string, unknown> }> = [];
    const readServer = createCompactServer((name, params) => {
      readDispatches.push({ name, params });
      return { payload: { hull_hp: 1000, hull_damage: 0 } };
    });
    const [readClientTransport, readServerTransport] =
      InMemoryTransport.createLinkedPair();
    await readServer.connect(readServerTransport);

    const readClient = new DownstreamClient({ transport: readClientTransport });
    try {
      assert.equal(readClient.getDispatchMode(), null);
      await readClient.connect();
      assert.equal(readClient.getDispatchMode(), "compact");

      const vitals = await readClient.callTool<{ hull_hp: number }>("get_vitals", {
        character: "pilot",
      });
      assert.equal(vitals.hull_hp, 1000);
      assert.deepEqual(readDispatches, [
        { name: "get_vitals", params: { character: "pilot" } },
      ]);
    } finally {
      await readClient.close();
      assert.equal(readClient.getDispatchMode(), null);
      await readServer.close();
    }

    const actionDispatches: Array<{ name: string; params: Record<string, unknown> }> = [];
    const actionServer = createCompactServer((name, params) => {
      actionDispatches.push({ name, params });
      if (name === "available_commands") {
        return { payload: { commands: [] } };
      }
      return { payload: { started: true, runs: params.runs } };
    });
    const [actionClientTransport, actionServerTransport] =
      InMemoryTransport.createLinkedPair();
    await actionServer.connect(actionServerTransport);

    const actionClient = new ActionDownstreamClient({
      transport: actionClientTransport,
    });
    try {
      assert.equal(actionClient.getDispatchMode(), null);
      await actionClient.connect();
      assert.equal(actionClient.getDispatchMode(), "compact");

      await actionClient.probeActionPairing("available_commands", {
        only_available: true,
      });
      const started = await actionClient.callActionTool<{ started: boolean; runs: number }>(
        "start_job",
        { module_id: 700, recipe_id: 70, runs: 1, item_ids: [903] },
      );
      assert.equal(started.started, true);
      assert.equal(started.runs, 1);
      assert.deepEqual(actionDispatches, [
        { name: "available_commands", params: { only_available: true } },
        {
          name: "start_job",
          params: { module_id: 700, recipe_id: 70, runs: 1, item_ids: [903] },
        },
      ]);
    } finally {
      await actionClient.close();
      assert.equal(actionClient.getDispatchMode(), null);
      await actionServer.close();
    }
  });

  it("direct dispatch invokes direct game tools directly on both DownstreamClient and ActionDownstreamClient", async () => {
    const directCalls: string[] = [];
    const server = new McpServer({
      name: "mock-direct-ghostprotocol",
      version: "1.0.0",
    });
    server.registerTool(
      "get_vitals",
      { description: "Vitals", inputSchema: {} },
      async () => {
        directCalls.push("get_vitals");
        return { content: [{ type: "text", text: JSON.stringify({ hull_hp: 900 }) }] };
      },
    );
    server.registerTool(
      "start_job",
      {
        description: "Start job",
        inputSchema: {
          module_id: z.number(),
          recipe_id: z.number(),
          runs: z.number(),
        },
      },
      async () => {
        directCalls.push("start_job");
        return { content: [{ type: "text", text: JSON.stringify({ started: true }) }] };
      },
    );
    // Even if call_command is also present on a hybrid server, direct tools present => direct mode.
    server.registerTool(
      "call_command",
      { description: "Hybrid proxy", inputSchema: { name: z.string() } },
      async () => {
        directCalls.push("call_command");
        return { content: [{ type: "text", text: "{}" }] };
      },
    );

    const [c1, s1] = InMemoryTransport.createLinkedPair();
    await server.connect(s1);
    const readClient = new DownstreamClient({ transport: c1 });
    try {
      await readClient.connect();
      assert.equal(readClient.getDispatchMode(), "direct");
      const v = await readClient.callTool<{ hull_hp: number }>("get_vitals");
      assert.equal(v.hull_hp, 900);
      assert.deepEqual(directCalls, ["get_vitals"]);
    } finally {
      await readClient.close();
      await server.close();
    }

    const actionDirectCalls: string[] = [];
    const actionServer = new McpServer({
      name: "mock-direct-actions",
      version: "1.0.0",
    });
    actionServer.registerTool(
      "start_job",
      {
        description: "Start job",
        inputSchema: { module_id: z.number(), recipe_id: z.number(), runs: z.number() },
      },
      async () => {
        actionDirectCalls.push("start_job");
        return { content: [{ type: "text", text: JSON.stringify({ started: true }) }] };
      },
    );
    const [c2, s2] = InMemoryTransport.createLinkedPair();
    await actionServer.connect(s2);
    const actionClient = new ActionDownstreamClient({ transport: c2 });
    try {
      await actionClient.connect();
      assert.equal(actionClient.getDispatchMode(), "direct");
      const out = await actionClient.callActionTool<{ started: boolean }>("start_job", {
        module_id: 1,
        recipe_id: 2,
        runs: 1,
      });
      assert.equal(out.started, true);
      assert.deepEqual(actionDirectCalls, ["start_job"]);
    } finally {
      await actionClient.close();
      await actionServer.close();
    }
  });

  it("permanently banned tools are refused in compact mode WITHOUT dispatching to call_command", async () => {
    const readDispatches: string[] = [];
    const readServer = createCompactServer((name) => {
      readDispatches.push(name);
      return { payload: {} };
    });
    const [rc, rs] = InMemoryTransport.createLinkedPair();
    await readServer.connect(rs);
    const readClient = new DownstreamClient({ transport: rc });

    const actionDispatches: string[] = [];
    const actionServer = createCompactServer((name) => {
      actionDispatches.push(name);
      return { payload: {} };
    });
    const [ac, as] = InMemoryTransport.createLinkedPair();
    await actionServer.connect(as);
    const actionClient = new ActionDownstreamClient({ transport: ac });

    try {
      await readClient.connect();
      await actionClient.connect();
      assert.equal(readClient.getDispatchMode(), "compact");
      assert.equal(actionClient.getDispatchMode(), "compact");

      for (const banned of PERMANENTLY_BANNED_TOOLS) {
        await assert.rejects(
          () => readClient.callTool(banned, {}),
          (err: unknown) =>
            err instanceof BridgeError &&
            err.code === "permission_denied" &&
            err.retryable === false,
        );
        await assert.rejects(
          () => actionClient.callActionTool(banned, {}),
          (err: unknown) =>
            err instanceof BridgeError &&
            err.code === "permission_denied" &&
            err.retryable === false,
        );
      }

      assert.equal(readDispatches.length, 0);
      assert.equal(actionDispatches.length, 0);
    } finally {
      await readClient.close();
      await actionClient.close();
      await readServer.close();
      await actionServer.close();
    }
  });

  it("allowlist refusals behave identically in compact and direct modes with zero dispatch (including blocking direct call_command calls)", async () => {
    for (const mode of ["compact", "direct"] as const) {
      const dispatched: string[] = [];
      const server =
        mode === "compact"
          ? createCompactServer((name) => {
              dispatched.push(name);
              return { payload: {} };
            })
          : (() => {
              const s = new McpServer({ name: "direct-allowlist-test", version: "1.0.0" });
              for (const t of ["get_vitals", "warp_to", "give_money", "start_mining", "start_job"]) {
                s.registerTool(t, { description: t, inputSchema: {} }, async () => {
                  dispatched.push(t);
                  return { content: [{ type: "text", text: "{}" }] };
                });
              }
              return s;
            })();

      const [rc, rs] = InMemoryTransport.createLinkedPair();
      await server.connect(rs);
      const readClient = new DownstreamClient({ transport: rc });
      try {
        await readClient.connect();
        assert.equal(readClient.getDispatchMode(), mode);
        for (const blocked of ["warp_to", "give_money", "start_job", "call_command"]) {
          await assert.rejects(
            () => readClient.callTool(blocked, {}),
            (err: unknown) =>
              err instanceof BridgeError &&
              err.code === "permission_denied" &&
              err.retryable === false,
          );
        }
        assert.equal(dispatched.length, 0, `readClient(${mode}) must not dispatch blocked tools`);
      } finally {
        await readClient.close();
        await server.close();
      }

      const actionDispatched: string[] = [];
      const actionServer =
        mode === "compact"
          ? createCompactServer((name) => {
              actionDispatched.push(name);
              return { payload: {} };
            })
          : (() => {
              const s = new McpServer({ name: "direct-action-allowlist", version: "1.0.0" });
              for (const t of ["start_job", "warp_to", "give_money", "start_mining"]) {
                s.registerTool(t, { description: t, inputSchema: {} }, async () => {
                  actionDispatched.push(t);
                  return { content: [{ type: "text", text: "{}" }] };
                });
              }
              return s;
            })();
      const [ac, as] = InMemoryTransport.createLinkedPair();
      await actionServer.connect(as);
      const actionClient = new ActionDownstreamClient({ transport: ac });
      try {
        await actionClient.connect();
        assert.equal(actionClient.getDispatchMode(), mode);
        for (const blocked of ["warp_to", "give_money", "start_mining", "call_command"]) {
          await assert.rejects(
            () => actionClient.callActionTool(blocked, {}),
            (err: unknown) =>
              err instanceof BridgeError &&
              err.code === "permission_denied" &&
              err.retryable === false,
          );
        }
        assert.equal(
          actionDispatched.length,
          0,
          `actionClient(${mode}) must not dispatch blocked tools`,
        );
      } finally {
        await actionClient.close();
        await actionServer.close();
      }
    }
  });

  it("doctor exposes detected dispatch mode for both read-only and v2 action pairings", async () => {
    const readServer = createCompactServer((name) => {
      if (name === "available_commands") {
        return { payload: { situation: { not_in_game: false, ship: true } } };
      }
      if (name === "list_objectives") {
        return { payload: { objectives: [] } };
      }
      if (name === "get_vitals") {
        return { payload: { hull_hp: 1000, hull_damage: 0 } };
      }
      return { payload: {} };
    });
    const actionServer = createCompactServer((name) => {
      if (name === "available_commands") {
        return { payload: { commands: [] } };
      }
      return { payload: {} };
    });

    const [rc, rs] = InMemoryTransport.createLinkedPair();
    const [ac, as] = InMemoryTransport.createLinkedPair();
    await readServer.connect(rs);
    await actionServer.connect(as);

    try {
      const report = await runDoctor({
        binaryPath: "E:\\Mock\\ghostprotocol.exe",
        fileExists: () => true,
        createDownstream: () => new DownstreamClient({ transport: rc }),
        actions: {
          enabled: true,
          createActionClient: () => new ActionDownstreamClient({ transport: ac }),
        },
      });
      assert.equal(report.ok, true);
      assert.equal(report.dispatch_mode, "compact");
      assert.equal(report.actions.paired, true);
      assert.equal(report.actions.dispatch_mode, "compact");

      const text = formatDoctorReport(report);
      assert.match(text, /\[INFO\] Downstream dispatch mode: compact/);
      assert.match(text, /\[PASS\] Action pairing \(v2, program "muaddib-actions"\):.*\[dispatch: compact\]/);
    } finally {
      await readServer.close();
      await actionServer.close();
    }
  });
});

describe("Volume-based trait input resolution (per_run_m3 + qualifying_types)", () => {
  const printableVolumeInput = {
    name: "Any item carrying · Printable",
    type_id: null,
    qualifying_types: [
      { type_id: 2001, type_name: "Bitumen" },
      { type_id: 2002, type_name: "Polymer Resin" },
    ],
    per_run_m3: 0.2,
    required: 0.2,
    from_cargo: 0.2,
    produced: 0,
    to_gather: 0,
    unit: "m3",
  };

  it("volume input selects smallest sufficient non-fuel qualifying stacks via volume, unit_volume, or density", () => {
    assert.equal(resolveCargoStackVolumeM3({ quantity: 100, volume: 0.35 }), 0.35);
    assert.equal(resolveCargoStackVolumeM3({ quantity: 100, unit_volume: 0.004 }), 0.4);
    assert.equal(resolveCargoStackVolumeM3({ quantity: 500, density: 1000 }), 0.5);
    assert.equal(resolveCargoStackVolumeM3({ quantity: 500 }), null);

    const cargo = [
      { item_id: "non-qual", type_id: 9999, type_name: "Ore", quantity: 1000, volume: 2.0, is_fuel: false },
      { item_id: "short-vol", type_id: 2001, type_name: "Bitumen", quantity: 50, volume: 0.1, is_fuel: false },
      { item_id: "big-vol", type_id: 2002, type_name: "Polymer Resin", quantity: 600, volume: 1.2, is_fuel: false },
      { item_id: "best-fit", type_id: 2001, type_name: "Bitumen", quantity: 200, unit_volume: 0.00175, is_fuel: false }, // 0.35 m3
    ];

    const res = selectNonFuelItemIdsForStep(cargo, [printableVolumeInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.needsPreviewValidation, undefined);
      assert.deepEqual(res.itemIds, ["best-fit"]);
    }

    // Same-type_id multi-stack volume sum when no single stack reaches 0.5 m3:
    // type 2001 sums to 0.55 m3 (0.25 + 0.30 via density) < type 2002 sum 0.80 m3.
    const splitCargo = [
      { item_id: "p1", type_id: 2002, type_name: "Polymer Resin", quantity: 400, volume: 0.4, is_fuel: false },
      { item_id: "p2", type_id: 2002, type_name: "Polymer Resin", quantity: 400, volume: 0.4, is_fuel: false },
      { item_id: "b2", type_id: 2001, type_name: "Bitumen", quantity: 300, density: 1000, is_fuel: false }, // 0.30 m3
      { item_id: "b1", type_id: 2001, type_name: "Bitumen", quantity: 250, density: 1000, is_fuel: false }, // 0.25 m3
    ];
    const splitRes = selectNonFuelItemIdsForStep(splitCargo, [
      { ...printableVolumeInput, required: 0.5, from_cargo: 0.5 },
    ]);
    assert.equal(splitRes.ok, true);
    if (splitRes.ok) {
      assert.deepEqual(splitRes.itemIds, ["b1", "b2"]);
    }
  });

  it("insufficient volume refuses safely with specific reason (and never mixes different qualifying types)", () => {
    const shortCargo = [
      { item_id: "short-bit", type_id: 2001, type_name: "Bitumen", quantity: 60, volume: 0.12, is_fuel: false },
    ];
    const shortRes = selectNonFuelItemIdsForStep(shortCargo, [printableVolumeInput]);
    assert.equal(shortRes.ok, false);
    if (!shortRes.ok) {
      assert.match(shortRes.reason, /need 0\.2 m3, have 0\.12 m3/i);
    }

    const mixedShortCargo = [
      { item_id: "b-short", type_id: 2001, type_name: "Bitumen", quantity: 60, volume: 0.12, is_fuel: false },
      { item_id: "p-short", type_id: 2002, type_name: "Polymer Resin", quantity: 60, volume: 0.12, is_fuel: false },
    ];
    const mixedRes = selectNonFuelItemIdsForStep(mixedShortCargo, [printableVolumeInput]);
    assert.equal(mixedRes.ok, false);

    const noMatchCargo = [
      { item_id: "iron", type_id: 5555, type_name: "Iron", quantity: 1000, volume: 5.0, is_fuel: false },
    ];
    const noMatchRes = selectNonFuelItemIdsForStep(noMatchCargo, [printableVolumeInput]);
    assert.equal(noMatchRes.ok, false);
  });

  it("fuel stacks matching qualifying_types are strictly excluded for volume inputs", () => {
    const cargoWithFuelAndNonFuel = [
      { item_id: "fuel-vol", type_id: 2001, type_name: "Bitumen", quantity: 5000, volume: 5.0, is_fuel: true },
      { item_id: "nonfuel-vol", type_id: 2002, type_name: "Polymer Resin", quantity: 400, volume: 0.4, is_fuel: false },
    ];
    const res = selectNonFuelItemIdsForStep(cargoWithFuelAndNonFuel, [printableVolumeInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.itemIds, ["nonfuel-vol"]);
    }

    const fuelOnlyCargo = [
      { item_id: "fuel-only", type_id: 2001, type_name: "Bitumen", quantity: 5000, volume: 5.0, is_fuel: true },
    ];
    const refused = selectNonFuelItemIdsForStep(fuelOnlyCargo, [printableVolumeInput]);
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.match(refused.reason, /fuel stacks are strictly excluded/i);
    }
  });

  it("unknown cargo density validates via preview_recipe before start_job, executing when proven and refusing safely when unprovable", async () => {
    const catalog = {
      facilities: [
        {
          facility: { module_id: 800, name: "Emergency Printer", online: true },
          recipes: [
            {
              recipe_id: 173,
              name: "Building Foam",
              kind: "print",
              run_seconds: 1,
              inputs_per_run: [
                {
                  index: 0,
                  name: "Any item carrying · Printable",
                  type_id: null,
                  qualifying_types: [
                    { type_id: 2001, type_name: "Bitumen" },
                    { type_id: 2002, type_name: "Polymer Resin" },
                  ],
                  per_run_m3: 0.2,
                  unit: "m3",
                },
              ],
              outputs_per_run: [
                { index: 0, name: "Building Foam", type_id: 89089, per_run: 8, unit: "units" },
              ],
            },
          ],
        },
      ],
      // Density / volume intentionally omitted from cargo payload!
      cargo: [
        { item_id: 301, type_id: 2001, type_name: "Bitumen", quantity: 500, unit: "kg", is_fuel: true },
        { item_id: 302, type_id: 2002, type_name: "Polymer Resin", quantity: 250, unit: "kg", is_fuel: false },
      ],
    };

    // Case 1: preview_recipe proves volume covers 1 run -> buildCraftPlan succeeds and runCraftAction validates before start_job
    const previewCalls: Array<Record<string, unknown>> = [];
    const planOk = await buildCraftPlan(catalog, "Building Foam", 1, async (args) => ({
      runs: 1,
      max_runs: 2,
      seconds: 1,
      outputs: [{ type_id: 89089, name: "Building Foam", quantity: 8, unit: "units" }],
    }));
    assert.equal(planOk.found, true);
    assert.equal(planOk.blockers.length, 0);
    assert.equal(planOk.steps[0].inputs[0].per_run_m3, 0.2);

    let pollCount = 0;
    const okBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return planOk as T;
        throw new BridgeError("capability_unavailable", `Unexpected ${method}`);
      },
      async callAllowlistedDownstream<T>(
        toolName: string,
        args?: Record<string, unknown>,
      ): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 30, external: 20, overheat_at: 500, state: "frozen" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [], locked: [], locking: [] } as T;
        }
        if (toolName === "list_industry") {
          pollCount++;
          return {
            modules: [
              {
                module_id: 800,
                name: "Emergency Printer",
                online: true,
                job: pollCount === 1 ? null : { state: "ready" },
              },
            ],
          } as T;
        }
        if (toolName === "list_cargo") {
          return { items: catalog.cargo } as T;
        }
        if (toolName === "preview_recipe") {
          previewCalls.push(args ?? {});
          return { runs: 1, max_runs: 2, seconds: 1, outputs: [] } as T;
        }
        throw new BridgeError("capability_unavailable", `Unexpected ${toolName}`);
      },
    };

    const innerCaller = new MockActionCaller();
    const actionCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const spyActionCaller = {
      async connect() {},
      async close() {},
      async callActionTool<T = unknown>(
        tool: string,
        args: Record<string, unknown> = {},
      ): Promise<T> {
        actionCalls.push({ tool, args });
        return innerCaller.callActionTool<T>(tool, args);
      },
    };

    const execRes = await runCraftAction(
      okBridge,
      spyActionCaller,
      { target: "Building Foam", quantity: 1, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, sleep: async () => {} },
    );
    assert.equal(execRes.mode, "executed");
    assert.equal(execRes.executed, true);
    assert.equal(previewCalls.length, 1);
    assert.deepEqual(previewCalls[0].item_ids, [302]); // fuel stack 301 excluded!
    const startCall = actionCalls.find((c) => c.tool === "start_job");
    assert.ok(startCall);
    assert.deepEqual(startCall.args.item_ids, [302]);

    // Case 2: preview_recipe refuses (NotEnoughMaterial / max_runs: 0) -> aborts safely BEFORE start_job!
    const failActionCalls: string[] = [];
    const failBridge: Bridge = {
      ...okBridge,
      async callAllowlistedDownstream<T>(
        toolName: string,
        args?: Record<string, unknown>,
      ): Promise<T> {
        if (toolName === "preview_recipe") {
          return { runs: 0, max_runs: 0 } as T;
        }
        if (toolName === "list_industry") {
          return {
            modules: [{ module_id: 800, name: "Emergency Printer", online: true, job: null }],
          } as T;
        }
        return okBridge.callAllowlistedDownstream!(toolName, args);
      },
    };
    const failRes = await runCraftAction(
      failBridge,
      {
        async connect() {},
        async close() {},
        async callActionTool<T = unknown>(tool: string): Promise<T> {
          failActionCalls.push(tool);
          return {} as T;
        },
      },
      { target: "Building Foam", quantity: 1, confirm: true },
    );
    assert.equal(failRes.mode, "aborted");
    assert.equal(failRes.executed, false);
    assert.equal(failActionCalls.length, 0, "start_job must NEVER be called when volume cannot be proven");
    assert.match(String(failRes.abort_reason ?? ""), /Volume could not be proven via preview_recipe/i);

    // Direct resolveAndValidateStepItemIds refusal when preview_recipe throws no_run
    const throwBridge: Bridge = {
      ...okBridge,
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "preview_recipe") {
          throw new BridgeError("capability_unavailable", "no_run: NotEnoughMaterial");
        }
        return {} as T;
      },
    };
    const directRefusal = await resolveAndValidateStepItemIds(
      throwBridge,
      catalog.cargo,
      planOk.steps[0],
      800,
    );
    assert.equal(directRefusal.ok, false);
    if (!directRefusal.ok) {
      assert.match(directRefusal.reason, /NotEnoughMaterial/);
    }
  });

  it("exact type_id and kg trait selection paths remain unchanged", () => {
    const kgTraitInput = {
      name: "Any item carrying · Optical Transmission",
      type_id: null,
      qualifying_types: [{ type_id: 1001, type_name: "Clear Quartz" }],
      required: 480,
      from_cargo: 480,
      produced: 0,
      to_gather: 0,
      unit: "kg",
    };
    const exactInput = {
      name: "Structural Plate",
      type_id: 98214,
      required: 500,
      from_cargo: 500,
      produced: 0,
      to_gather: 0,
      unit: "count",
    };
    const cargo = [
      { item_id: "q-big", type_id: 1001, type_name: "Clear Quartz", quantity: 1000, is_fuel: false },
      { item_id: "q-fit", type_id: 1001, type_name: "Clear Quartz", quantity: 500, is_fuel: false },
      { item_id: "p-small", type_id: 98214, type_name: "Structural Plate", quantity: 400, is_fuel: false },
      { item_id: "p-large", type_id: 98214, type_name: "Structural Plate", quantity: 600, is_fuel: false },
    ];
    const res = selectNonFuelItemIdsForStep(cargo, [kgTraitInput, exactInput]);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.needsPreviewValidation, undefined);
      assert.deepEqual(res.itemIds, ["q-fit", "p-large"]);
    }
  });
});

describe("Downstream pipe resilience, reconnect retry, no double-execute, and call serialization", () => {
  it("pipe drop ('pipe to the client failed') clears latch, reconnects once, and retries read-only calls once (stopping after 1 retry)", async () => {
    assert.equal(isPipeClosedError(new Error("pipe to the client failed")), true);
    assert.equal(
      isPipeClosedError(new BridgeError("api_disabled", "API disabled")),
      false,
    );
    assert.equal(
      isPipeClosedError(new BridgeError("permission_denied", "not_paired")),
      false,
    );

    const servers: McpServer[] = [];
    let connectCount = 0;
    let vitalsCalls = 0;

    const downstream = new DownstreamClient({
      transportFactory: () => {
        connectCount++;
        const attemptNum = connectCount;
        const server = new McpServer({
          name: `pipe-read-server-${attemptNum}`,
          version: "1.0.0",
        });
        server.registerTool(
          "get_vitals",
          { description: "Vitals", inputSchema: {} },
          async () => {
            vitalsCalls++;
            if (attemptNum === 1) {
              return {
                isError: true,
                content: [{ type: "text", text: "pipe to the client failed" }],
              };
            }
            return {
              content: [{ type: "text", text: JSON.stringify({ hull_hp: 1500, hull_damage: 0 }) }],
            };
          },
        );
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        void server.connect(serverTransport);
        servers.push(server);
        return clientTransport;
      },
    });

    try {
      await downstream.connect();
      assert.equal(connectCount, 1);

      const vitals = await downstream.callTool<{ hull_hp: number }>("get_vitals");
      assert.equal(vitals.hull_hp, 1500);
      assert.equal(connectCount, 2, "must reconnect exactly once on pipe drop");
      assert.equal(vitalsCalls, 2, "must retry read call exactly once");
    } finally {
      await downstream.close();
      await Promise.all(servers.map((s) => s.close()));
    }

    // If BOTH initial call and single retry fail with pipe closed, stops after 1 retry (no loop).
    const failServers: McpServer[] = [];
    let failConnects = 0;
    let failCalls = 0;
    const alwaysBroken = new DownstreamClient({
      transportFactory: () => {
        failConnects++;
        const server = new McpServer({ name: `broken-${failConnects}`, version: "1.0.0" });
        server.registerTool(
          "get_vitals",
          { description: "Vitals", inputSchema: {} },
          async () => {
            failCalls++;
            return {
              isError: true,
              content: [{ type: "text", text: "pipe to the client failed" }],
            };
          },
        );
        const [c, s] = InMemoryTransport.createLinkedPair();
        void server.connect(s);
        failServers.push(server);
        return c;
      },
    });
    try {
      await alwaysBroken.connect();
      await assert.rejects(
        () => alwaysBroken.callTool("get_vitals"),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "not_connected" &&
          err.retryable === false,
      );
      assert.equal(failConnects, 2);
      assert.equal(failCalls, 2);
    } finally {
      await alwaysBroken.close();
      await Promise.all(failServers.map((s) => s.close()));
    }
  });

  it("action execution retries once if pipe drops BEFORE start_job is dispatched, and reports unknown outcome without double-executing if pipe drops AFTER dispatch", async () => {
    const plan = await buildCraftPlan(
      {
        facilities: [
          {
            facility: { module_id: 700, name: "Emergency Printer", online: true },
            recipes: [
              {
                recipe_id: 70,
                name: "Optic",
                kind: "print",
                run_seconds: 1,
                inputs_per_run: [
                  { index: 0, type_id: 98214, name: "Structural Plate", per_run: 100, unit: "count" },
                ],
                outputs_per_run: [
                  { index: 0, type_id: 98216, name: "Optic", per_run: 12, unit: "units" },
                ],
              },
            ],
          },
        ],
        cargo: [
          { item_id: 501, type_id: 98214, type_name: "Structural Plate", quantity: 500, unit: "count", is_fuel: false },
        ],
      },
      "Optic",
      1,
    );

    const makeReadBridge = (): Bridge => {
      let indPoll = 0;
      return {
        async connect() {},
        async capabilities() {
          return [];
        },
        async request<T>(method: string): Promise<T> {
          if (method === "plan_craft") return plan as T;
          throw new BridgeError("capability_unavailable", method);
        },
        async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
          if (toolName === "get_vitals") {
            return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 500 } as T;
          }
          if (toolName === "get_temperature") {
            return { internal: 20, external: 15, overheat_at: 500, state: "frozen" } as T;
          }
          if (toolName === "list_targets") {
            return { attacking_me: [], targeted_by: [], locked: [], locking: [] } as T;
          }
          if (toolName === "list_industry") {
            indPoll++;
            return {
              modules: [
                {
                  module_id: 700,
                  name: "Emergency Printer",
                  online: true,
                  job: indPoll === 1 ? null : { state: "ready" },
                },
              ],
            } as T;
          }
          if (toolName === "list_cargo") {
            return {
              items: [
                { item_id: 501, type_id: 98214, type_name: "Structural Plate", quantity: 500, unit: "count", is_fuel: false },
              ],
            } as T;
          }
          throw new BridgeError("capability_unavailable", toolName);
        },
      };
    };

    // Case A: Pipe drops BEFORE start_job is dispatched (during connect) -> reconnects once and executes ONCE!
    let preConnectAttempts = 0;
    let preStartJobCalls = 0;
    const preDropCaller = {
      async connect() {
        preConnectAttempts++;
        if (preConnectAttempts === 1) {
          throw new BridgeError("not_connected", "pipe to the client failed", {
            dispatched: false,
          });
        }
      },
      async close() {},
      async callActionTool<T = unknown>(name: string): Promise<T> {
        if (name === "start_job") preStartJobCalls++;
        return { ok: true } as T;
      },
    };
    const preRes = await runCraftAction(
      makeReadBridge(),
      preDropCaller,
      { target: "Optic", quantity: 1, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, sleep: async () => {} },
    );
    assert.equal(preRes.mode, "executed");
    assert.equal(preRes.executed, true);
    assert.equal(preConnectAttempts, 2);
    assert.equal(preStartJobCalls, 1);

    // Case B: Pipe drops AFTER start_job is dispatched (in-flight on real ActionDownstreamClient)
    // -> reports outcome_unknown: true and NEVER double-executes start_job!
    const actionServers: McpServer[] = [];
    let postStartJobCount = 0;
    const postDropActionClient = new ActionDownstreamClient({
      transportFactory: () => {
        const s = new McpServer({ name: "post-drop-actions", version: "1.0.0" });
        s.registerTool(
          "start_job",
          {
            description: "Start job",
            inputSchema: {
              module_id: z.union([z.number(), z.string()]),
              recipe_id: z.union([z.number(), z.string()]),
              runs: z.number(),
              item_ids: z.array(z.union([z.number(), z.string()])),
            },
          },
          async () => {
            postStartJobCount++;
            return {
              isError: true,
              content: [{ type: "text", text: "pipe to the client failed" }],
            };
          },
        );
        const [c, srvT] = InMemoryTransport.createLinkedPair();
        void s.connect(srvT);
        actionServers.push(s);
        return c;
      },
    });

    try {
      const postRes = await runCraftAction(
        makeReadBridge(),
        postDropActionClient,
        { target: "Optic", quantity: 1, confirm: true },
        { pollIntervalMs: 1, maxPollsPerStep: 5, sleep: async () => {} },
      );
      assert.equal(postRes.mode, "aborted");
      assert.equal(postRes.aborted, true);
      assert.equal(postRes.outcome_unknown, true);
      assert.equal(postRes.retryable, false);
      assert.match(String(postRes.abort_reason ?? ""), /outcome is unknown.*prevent double-execution/i);
      assert.equal(
        postStartJobCount,
        1,
        "start_job MUST be dispatched at most once when pipe drops after dispatch",
      );
    } finally {
      await postDropActionClient.close();
      await Promise.all(actionServers.map((s) => s.close()));
    }
  });

  it("serializes concurrent downstream calls per client so telemetry polls cannot interleave with craft polling", async () => {
    let activeRead = 0;
    let maxConcurrentRead = 0;
    const readOrder: string[] = [];

    const readServer = new McpServer({ name: "serial-read-server", version: "1.0.0" });
    const registerDelayed = (name: string, delayMs: number) => {
      readServer.registerTool(name, { description: name, inputSchema: {} }, async () => {
        activeRead++;
        maxConcurrentRead = Math.max(maxConcurrentRead, activeRead);
        readOrder.push(`start:${name}`);
        await new Promise((r) => setTimeout(r, delayMs));
        readOrder.push(`end:${name}`);
        activeRead--;
        return { content: [{ type: "text", text: JSON.stringify({ ok: name }) }] };
      });
    };
    registerDelayed("get_vitals", 25);
    registerDelayed("list_industry", 10);
    registerDelayed("get_temperature", 5);

    const [rc, rs] = InMemoryTransport.createLinkedPair();
    await readServer.connect(rs);
    const readClient = new DownstreamClient({ transport: rc });

    let activeAction = 0;
    let maxConcurrentAction = 0;
    const actionOrder: string[] = [];
    const actionServer = new McpServer({ name: "serial-action-server", version: "1.0.0" });
    for (const [name, delayMs] of [
      ["start_job", 20],
      ["collect_output", 5],
    ] as const) {
      actionServer.registerTool(name, { description: name, inputSchema: {} }, async () => {
        activeAction++;
        maxConcurrentAction = Math.max(maxConcurrentAction, activeAction);
        actionOrder.push(`start:${name}`);
        await new Promise((r) => setTimeout(r, delayMs));
        actionOrder.push(`end:${name}`);
        activeAction--;
        return { content: [{ type: "text", text: JSON.stringify({ ok: name }) }] };
      });
    }
    const [ac, as] = InMemoryTransport.createLinkedPair();
    await actionServer.connect(as);
    const actionClient = new ActionDownstreamClient({ transport: ac });

    try {
      await readClient.connect();
      await Promise.all([
        readClient.callTool("get_vitals"),
        readClient.callTool("list_industry"),
        readClient.callTool("get_temperature"),
      ]);
      assert.equal(maxConcurrentRead, 1, "DownstreamClient calls must never interleave");
      assert.deepEqual(readOrder, [
        "start:get_vitals",
        "end:get_vitals",
        "start:list_industry",
        "end:list_industry",
        "start:get_temperature",
        "end:get_temperature",
      ]);

      await actionClient.connect();
      await Promise.all([
        actionClient.callActionTool("start_job", {}),
        actionClient.callActionTool("collect_output", {}),
      ]);
      assert.equal(maxConcurrentAction, 1, "ActionDownstreamClient calls must never interleave");
      assert.deepEqual(actionOrder, [
        "start:start_job",
        "end:start_job",
        "start:collect_output",
        "end:collect_output",
      ]);
    } finally {
      await readClient.close();
      await actionClient.close();
      await readServer.close();
      await actionServer.close();
    }
  });
});

describe("Craft quantity & runs handling (23 Bloom scaling, multi-run, sequential fallback)", () => {
  const bloomCatalog = {
    facilities: [
      {
        facility: { module_id: 901, name: "Emergency Processor", online: true },
        recipes: [
          {
            recipe_id: 5023,
            name: "Process Bloom",
            kind: "refine",
            run_seconds: 15,
            inputs_per_run: [
              { index: 0, type_id: 7701, name: "Bloom", per_run: 2, unit: "kg" },
            ],
            outputs_per_run: [
              { index: 0, type_id: 7702, name: "Bloom Ash", per_run: 5, unit: "kg" },
              { index: 1, type_id: 7703, name: "Carbon", per_run: 3, unit: "kg" },
            ],
          },
        ],
      },
    ],
    cargo: [
      { item_id: "fuel-1", type_id: 7701, type_name: "Bloom", quantity: 500, unit: "kg", is_fuel: true },
      { item_id: "bloom-1", type_id: 7701, type_name: "Bloom", quantity: 60, unit: "kg", is_fuel: false },
    ],
  };

  it("scales plan_craft for quantity 23 and runs 23 (inputs, outputs, total time, and partial preview scaling)", async () => {
    // 1. quantity: 23 on refine recipe "Process Bloom" scales to exactly 23 runs (not divided by 5 kg output/run).
    const planByQty = await buildCraftPlan(bloomCatalog, "Bloom", 23);
    assert.equal(planByQty.found, true);
    assert.equal(planByQty.quantity, 23);
    assert.equal(planByQty.runs, 23);
    assert.equal(planByQty.total_runs, 23);
    assert.equal(planByQty.steps.length, 1);
    assert.equal(planByQty.steps[0].runs, 23);
    assert.equal(planByQty.steps[0].inputs[0].required, 46);
    assert.equal(planByQty.steps[0].inputs[0].from_cargo, 46);
    assert.equal(planByQty.steps[0].inputs[0].to_gather, 0);
    assert.equal(planByQty.steps[0].inputs[0].per_run, 2);
    assert.equal(planByQty.steps[0].outputs[0].quantity, 115);
    assert.equal(planByQty.steps[0].outputs[1].quantity, 69);
    assert.equal(planByQty.steps[0].time_seconds, 345);
    assert.equal(planByQty.total_time_seconds, 345);
    assert.equal(planByQty.shopping_list.length, 0);

    // 2. Explicit runs: 23 also scales identically even when facility preview_recipe caps at max_runs: 5.
    const planWithCappedPreview = await buildCraftPlan(
      bloomCatalog,
      "Bloom",
      1,
      async () => ({
        runs: 5,
        max_runs: 5,
        seconds: 75,
        outputs: [
          { type_id: 7702, type_name: "Bloom Ash", quantity: 25, unit: "kg" },
          { type_id: 7703, type_name: "Carbon", quantity: 15, unit: "kg" },
        ],
      }),
      { runs: 23 },
    );
    assert.equal(planWithCappedPreview.runs, 23);
    assert.equal(planWithCappedPreview.steps[0].runs, 23);
    assert.equal(planWithCappedPreview.steps[0].max_runs_per_job, 5);
    assert.equal(planWithCappedPreview.steps[0].outputs[0].quantity, 115);
    assert.equal(planWithCappedPreview.steps[0].outputs[1].quantity, 69);
    assert.equal(planWithCappedPreview.steps[0].time_seconds, 345);
    assert.equal(planWithCappedPreview.total_time_seconds, 345);
    assert.equal(planWithCappedPreview.steps[0].yield_source, "estimate");
    assert.match(planWithCappedPreview.steps[0].estimate_note ?? "", /Scaled from 5-run/);

    // 3. MCP plan_craft tool accepts runs: 23 directly end-to-end.
    const harness = await createMockDownstreamHarness({
      list_industry: {
        handler: () => ({
          payload: {
            modules: [{ module_id: 901, name: "Emergency Processor", online: true, job: null }],
          },
        }),
      },
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({
          payload: {
            module_id: 901,
            recipes: bloomCatalog.facilities[0].recipes,
          },
        }),
      },
      list_cargo: {
        handler: () => ({
          payload: { items: bloomCatalog.cargo },
        }),
      },
      preview_recipe: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          recipe_id: z.union([z.number(), z.string()]).optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
          runs: z.number().optional(),
        },
        handler: (args) => ({
          payload: {
            runs: Number(args.runs ?? 1),
            max_runs: 50,
            seconds: 15 * Number(args.runs ?? 1),
            outputs: [
              { type_id: 7702, type_name: "Bloom Ash", quantity: 5 * Number(args.runs ?? 1), unit: "kg" },
              { type_id: 7703, type_name: "Carbon", quantity: 3 * Number(args.runs ?? 1), unit: "kg" },
            ],
          },
        }),
      },
    });
    try {
      const mcpRes = await harness.client.callTool({
        name: "plan_craft",
        arguments: { target: "Bloom", runs: 23 },
      });
      assert.notEqual(mcpRes.isError, true);
      const parsed = JSON.parse(getTextContent(mcpRes)) as {
        runs: number;
        total_time_seconds: number;
        steps: Array<{
          runs: number;
          inputs: Array<{ required: number }>;
          outputs: Array<{ quantity: number }>;
        }>;
      };
      assert.equal(parsed.runs, 23);
      assert.equal(parsed.total_time_seconds, 345);
      assert.equal(parsed.steps[0].runs, 23);
      assert.equal(parsed.steps[0].inputs[0].required, 46);
      assert.equal(parsed.steps[0].outputs[0].quantity, 115);
      assert.equal(parsed.steps[0].outputs[1].quantity, 69);
    } finally {
      await harness.close();
    }
  });

  it("craft dry-run preview scales runs, inputs, expected outputs, and total time to 23 with zero mutations", async () => {
    const plan = await buildCraftPlan(bloomCatalog, "Bloom", 23);
    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === "plan_craft") {
          assert.equal(params?.runs ?? params?.quantity, 23);
          return plan as T;
        }
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 300, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const actionCalls: string[] = [];
    const actionCaller = {
      async connect() {},
      async callActionTool<T>(name: string): Promise<T> {
        actionCalls.push(name);
        return {} as T;
      },
    };

    const dryRun = (await runCraftAction(
      readBridge,
      actionCaller,
      { target: "Bloom", runs: 23, quantity: 23, confirm: false },
    )) as {
      mode: string;
      executed: boolean;
      can_execute_now: boolean;
      runs: number;
      total_runs: number;
      total_time_seconds: number;
      inputs_consumed: Array<{ name: string; required: number; is_fuel: boolean }>;
      outputs_expected: Array<{ name: string; quantity: number }>;
      what_would_happen: string[];
      fuel_impact: { fuel_stacks_consumed: number };
    };

    assert.equal(dryRun.mode, "dry_run");
    assert.equal(dryRun.executed, false);
    assert.equal(dryRun.can_execute_now, true);
    assert.equal(dryRun.runs, 23);
    assert.equal(dryRun.total_runs, 23);
    assert.equal(dryRun.total_time_seconds, 345);
    assert.equal(dryRun.inputs_consumed[0].name, "Bloom");
    assert.equal(dryRun.inputs_consumed[0].required, 46);
    assert.equal(dryRun.inputs_consumed[0].is_fuel, false);
    assert.equal(dryRun.outputs_expected[0].name, "Bloom Ash");
    assert.equal(dryRun.outputs_expected[0].quantity, 115);
    assert.equal(dryRun.outputs_expected[1].name, "Carbon");
    assert.equal(dryRun.outputs_expected[1].quantity, 69);
    assert.match(dryRun.what_would_happen[0], /23 run\(s\).*345s/);
    assert.equal(dryRun.fuel_impact.fuel_stacks_consumed, 0);
    assert.deepEqual(actionCalls, []);
  });

  it("confirmed craft executes all 23 runs in ONE multi-run start_job when facility supports multi-run", async () => {
    const plan = await buildCraftPlan(bloomCatalog, "Bloom", 23);
    let activeJob: Record<string, unknown> | null = null;
    let pollStep = 0;

    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan as T;
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 310, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        if (toolName === "list_industry") {
          if (activeJob) {
            pollStep++;
            if (pollStep >= 2) {
              activeJob = { state: "ready", seconds_left: 0 };
            }
          }
          return {
            modules: [{ module_id: 901, name: "Emergency Processor", online: true, job: activeJob }],
          } as T;
        }
        if (toolName === "list_cargo") {
          return { items: bloomCatalog.cargo } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const startJobCalls: Array<Record<string, unknown>> = [];
    let collectCount = 0;
    const actionCaller = {
      async connect() {},
      async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === "start_job") {
          startJobCalls.push(args);
          activeJob = { state: "running", seconds_left: 345 };
          pollStep = 0;
          return { runs: args.runs } as T;
        }
        if (name === "collect_output") {
          collectCount++;
          activeJob = null;
          return { collected: true } as T;
        }
        throw new BridgeError("capability_unavailable", name);
      },
    };

    const progressSeen: Array<{ runs_completed: number; runs_total: number; execution_mode: string }> = [];
    const res = (await runCraftAction(
      readBridge,
      actionCaller,
      { target: "Bloom", runs: 23, confirm: true },
      {
        pollIntervalMs: 1,
        maxPollsPerStep: 10,
        sleep: async () => {},
        onProgress: (p) => progressSeen.push(p),
      },
    )) as {
      mode: string;
      executed: boolean;
      runs: number;
      runs_completed: number;
      completed_steps: Array<{ runs: number; jobs_executed: number; execution_mode: string; item_ids_used: unknown[] }>;
      progress: Array<{ runs_completed: number; runs_total: number; execution_mode: string }>;
      fuel_stacks_consumed: number;
    };

    assert.equal(res.mode, "executed");
    assert.equal(res.executed, true);
    assert.equal(res.runs, 23);
    assert.equal(res.runs_completed, 23);
    assert.equal(startJobCalls.length, 1, "must execute all 23 runs in a single multi-run start_job");
    assert.equal(startJobCalls[0].runs, 23);
    assert.deepEqual(startJobCalls[0].item_ids, ["bloom-1"]);
    assert.equal(collectCount, 1);
    assert.equal(res.completed_steps[0].execution_mode, "multi_run");
    assert.equal(res.completed_steps[0].jobs_executed, 1);
    assert.equal(res.progress.length, 1);
    assert.equal(progressSeen.length, 1);
    assert.equal(progressSeen[0].runs_completed, 23);
    assert.equal(res.fuel_stacks_consumed, 0);
  });

  it("falls back to sequential jobs with progress reports and safety polling between runs when facility rejects multi-run or caps runs", async () => {
    const plan = await buildCraftPlan(bloomCatalog, "Bloom", 23);

    // Case A: start_job rejects runs: 23 with too_many_runs (max_runs: 1) -> executes 23 sequential jobs,
    // re-selecting depleting non-fuel cargo and polling safety stops before every job.
    let remainingBloomKg = 46; // exact non-fuel Bloom for 23 runs (2 kg/run)
    let activeJob: Record<string, unknown> | null = null;
    let safetyPollCount = 0;

    const seqBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan as T;
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          safetyPollCount++;
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 320, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        if (toolName === "list_industry") {
          if (activeJob) {
            activeJob = { state: "ready", seconds_left: 0 };
          }
          return {
            modules: [{ module_id: 901, name: "Emergency Processor", online: true, job: activeJob }],
          } as T;
        }
        if (toolName === "list_cargo") {
          return {
            items: [
              { item_id: "fuel-1", type_id: 7701, type_name: "Bloom", quantity: 500, unit: "kg", is_fuel: true },
              { item_id: "bloom-1", type_id: 7701, type_name: "Bloom", quantity: remainingBloomKg, unit: "kg", is_fuel: false },
            ],
          } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const startRunsLog: number[] = [];
    let collectCalls = 0;
    const seqCaller = {
      async connect() {},
      async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === "start_job") {
          const r = Number(args.runs ?? 1);
          startRunsLog.push(r);
          if (r > 1) {
            throw new BridgeError(
              "capability_unavailable",
              "Downstream tool \"start_job\" refused: too_many_runs (max_runs: 1)",
            );
          }
          assert.deepEqual(args.item_ids, ["bloom-1"], "must exclude fuel stack on every sequential job");
          remainingBloomKg -= 2;
          activeJob = { state: "running", seconds_left: 15 };
          return { runs: 1 } as T;
        }
        if (name === "collect_output") {
          collectCalls++;
          activeJob = null;
          return { collected: true } as T;
        }
        throw new BridgeError("capability_unavailable", name);
      },
    };

    const progressEvents: Array<{ job_index: number; runs_completed: number; runs_total: number; execution_mode: string }> = [];
    const seqRes = (await runCraftAction(
      seqBridge,
      seqCaller,
      { target: "Bloom", quantity: 23, confirm: true },
      {
        pollIntervalMs: 1,
        maxPollsPerStep: 5,
        sleep: async () => {},
        onProgress: (p) => progressEvents.push(p),
      },
    )) as {
      mode: string;
      executed: boolean;
      runs: number;
      runs_completed: number;
      completed_steps: Array<{ runs: number; jobs_executed: number; execution_mode: string }>;
      progress: Array<{ job_index: number; runs_completed: number; runs_total: number }>;
    };

    assert.equal(seqRes.mode, "executed");
    assert.equal(seqRes.runs, 23);
    assert.equal(seqRes.runs_completed, 23);
    assert.equal(remainingBloomKg, 0);
    assert.equal(startRunsLog[0], 23, "tries multi-run first");
    assert.equal(startRunsLog.length, 24, "1 probe + 23 sequential single-run jobs");
    assert.equal(startRunsLog.slice(1).every((r) => r === 1), true);
    assert.equal(collectCalls, 23);
    assert.equal(seqRes.completed_steps[0].execution_mode, "sequential");
    assert.equal(seqRes.completed_steps[0].jobs_executed, 23);
    assert.equal(progressEvents.length, 23);
    assert.equal(progressEvents[0].runs_completed, 1);
    assert.equal(progressEvents[22].runs_completed, 23);
    assert.equal(progressEvents.every((p) => p.execution_mode === "sequential"), true);
    // Safety polled pre-flight + before every sequential job + inside job wait loop + final.
    assert.ok(safetyPollCount >= 47, `Expected safety polling between every sequential job, got ${safetyPollCount}`);

    // Case B: Facility starts 5 of 23 runs, then overheat triggers BEFORE sequential job #2 -> aborts cleanly with 5/23 completed.
    let caseBJobs = 0;
    let caseBActive: Record<string, unknown> | null = null;
    const overheatBridge: Bridge = {
      ...seqBridge,
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_temperature") {
          return {
            internal: caseBJobs >= 1 && caseBActive === null ? 540 : 320,
            external: 280,
            overheat_at: 500,
            state: caseBJobs >= 1 && caseBActive === null ? "overheated" : "nominal",
          } as T;
        }
        if (toolName === "list_industry") {
          if (caseBActive) caseBActive = { state: "ready", seconds_left: 0 };
          return {
            modules: [{ module_id: 901, name: "Emergency Processor", online: true, job: caseBActive }],
          } as T;
        }
        if (toolName === "list_cargo") {
          return {
            items: [{ item_id: "bloom-1", type_id: 7701, type_name: "Bloom", quantity: 60, unit: "kg", is_fuel: false }],
          } as T;
        }
        return seqBridge.callAllowlistedDownstream!(toolName);
      },
    };
    const caseBStartCalls: number[] = [];
    const overheatCaller = {
      async connect() {},
      async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === "start_job") {
          caseBJobs++;
          caseBStartCalls.push(Number(args.runs ?? 1));
          caseBActive = { state: "running", seconds_left: 75 };
          return { runs: 5, runs_requested: 23, note: "capped to 5" } as T;
        }
        if (name === "collect_output") {
          caseBActive = null;
          return { collected: true } as T;
        }
        throw new BridgeError("capability_unavailable", name);
      },
    };

    const abortedRes = (await runCraftAction(
      overheatBridge,
      overheatCaller,
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, sleep: async () => {} },
    )) as {
      mode: string;
      aborted: boolean;
      runs_completed: number;
      safety_stops: Array<{ code: string }>;
      progress: Array<{ runs_completed: number; runs_total: number }>;
    };

    assert.equal(abortedRes.mode, "aborted");
    assert.equal(abortedRes.aborted, true);
    assert.equal(abortedRes.runs_completed, 5);
    assert.equal(abortedRes.safety_stops[0].code, "overheat");
    assert.equal(abortedRes.progress.length, 1);
    assert.equal(abortedRes.progress[0].runs_completed, 5);
    assert.deepEqual(caseBStartCalls, [23], "must stop before starting job #2 when overheat triggers between jobs");
  });
});

describe("Craft job sequencing & collect_output guard (live no-job_id shape + failure reporting)", () => {
  // Mirrors live Emergency Processor Bloom refine recipe (recipe_id: 22, max_runs: 25, run_seconds: 1).
  const liveBloomCatalog = {
    facilities: [
      {
        facility: { module_id: 1000000766095, name: "Emergency Processor", online: true },
        recipes: [
          {
            recipe_id: 22,
            name: "Bloom",
            kind: "refine",
            max_runs: 25,
            run_seconds: 1,
            inputs_per_run: [
              { index: 0, type_id: 97947, name: "Bloom", per_run: 1, unit: "units" },
            ],
            outputs_per_run: [
              { index: 0, type_id: 96710, name: "Nickel-iron", per_run: 6664, unit: "kg" },
              { index: 1, type_id: 96707, name: "Iron sulfide", per_run: 293, unit: "kg" },
              { index: 2, type_id: 96716, name: "Tetrataenite", per_run: 177, unit: "kg" },
              { index: 3, type_id: 96712, name: "Schreibersite", per_run: 287, unit: "kg" },
            ],
          },
        ],
      },
    ],
    cargo: [
      { item_id: "bloom-fuel", type_id: 97947, type_name: "Bloom", quantity: 100, unit: "units", is_fuel: true },
      { item_id: "bloom-live", type_id: 97947, type_name: "Bloom", quantity: 35, unit: "units", is_fuel: false },
    ],
  };

  it("handles live start_job shape with NO job_id: waits for active job in list_industry, never collects while null or still running, captures job_id, then collects on ready", async () => {
    const plan = await buildCraftPlan(liveBloomCatalog, "Bloom", 23);
    let postStartIndustryPolls = 0;
    let started = false;
    const callSequence: string[] = [];

    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan as T;
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 300, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        if (toolName === "list_cargo") {
          return { items: liveBloomCatalog.cargo } as T;
        }
        if (toolName === "list_industry") {
          if (!started) {
            return {
              modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: null }],
            } as T;
          }
          postStartIndustryPolls++;
          // Polls 1-2: live replication lag (job still null) -> MUST keep polling, NOT call collect_output!
          // Poll 3: job appears active ("running", 10/23 done) with job_id.
          // Poll 4: job still "running" even with seconds_left: 0 -> MUST NOT collect until state === "ready"!
          // Poll 5: job reaches state "ready" -> now safe to collect_output.
          let job: Record<string, unknown> | null = null;
          if (postStartIndustryPolls === 3) {
            job = { job_id: "job-bloom-23", recipe: "Bloom", state: "running", runs: 23, runs_done: 10, seconds_left: 13 };
          } else if (postStartIndustryPolls === 4) {
            job = { job_id: "job-bloom-23", recipe: "Bloom", state: "running", runs: 23, runs_done: 23, seconds_left: 0 };
          } else if (postStartIndustryPolls >= 5) {
            job = { job_id: "job-bloom-23", recipe: "Bloom", state: "ready", runs: 23, runs_done: 23, seconds_left: 0 };
          }
          callSequence.push(`list_industry:${job ? String(job.state) : "null"}`);
          return {
            modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job }],
          } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const actionCaller = {
      async connect() {},
      async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        callSequence.push(name);
        if (name === "start_job") {
          started = true;
          // Exact live Ghost Protocol preview-like response shape: NO job_id field!
          return {
            runs: args.runs,
            max_runs: 25,
            seconds: 23,
            inputs: [{ draws: [{ item_id: "bloom-live", takes: 23, holds: 35 }] }],
            outputs: [{ type_id: 96710, type_name: "Nickel-iron", quantity: 153272, unit: "kg" }],
          } as T;
        }
        if (name === "collect_output") {
          assert.equal(postStartIndustryPolls, 5, "collect_output must ONLY run after list_industry confirms state === ready");
          return { items: [{ type_name: "Nickel-iron", quantity: 153272 }] } as T;
        }
        throw new BridgeError("capability_unavailable", name);
      },
    };

    const res = (await runCraftAction(
      readBridge,
      actionCaller,
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 10, jobAppearMaxPolls: 5, sleep: async () => {} },
    )) as {
      mode: string;
      executed: boolean;
      runs_completed: number;
      completed_steps: Array<{ job_ids?: Array<number | string>; runs: number; collected: boolean }>;
      progress: Array<{ job_id?: number | string | null; runs_completed: number }>;
    };

    assert.equal(res.mode, "executed");
    assert.equal(res.executed, true);
    assert.equal(res.runs_completed, 23);
    assert.deepEqual(res.completed_steps[0].job_ids, ["job-bloom-23"]);
    assert.equal(res.progress[0].job_id, "job-bloom-23");
    assert.deepEqual(callSequence, [
      "start_job",
      "list_industry:null",
      "list_industry:null",
      "list_industry:running",
      "list_industry:running",
      "list_industry:ready",
      "collect_output",
    ]);
  });

  it("collect_output guard: never calls collect_output when start_job fails, returns no job, or job vanishes before ready; reports failure reason", async () => {
    const plan = await buildCraftPlan(liveBloomCatalog, "Bloom", 23);

    const makeBaseBridge = (industryJobFn: (poll: number) => Record<string, unknown> | null): Bridge => {
      let poll = 0;
      return {
        async connect() {},
        async capabilities() {
          return [];
        },
        async request<T>(method: string): Promise<T> {
          if (method === "plan_craft") return plan as T;
          throw new BridgeError("capability_unavailable", method);
        },
        async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
          if (toolName === "get_vitals") {
            return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
          }
          if (toolName === "get_temperature") {
            return { internal: 300, external: 280, overheat_at: 500, state: "nominal" } as T;
          }
          if (toolName === "list_targets") {
            return { attacking_me: [], targeted_by: [] } as T;
          }
          if (toolName === "list_cargo") {
            return { items: liveBloomCatalog.cargo } as T;
          }
          if (toolName === "list_industry") {
            const job = poll === 0 ? null : industryJobFn(poll);
            poll++;
            return {
              modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job }],
            } as T;
          }
          throw new BridgeError("capability_unavailable", toolName);
        },
      };
    };

    // Case 1: start_job returns non-throwing failure shape (not_started) -> never calls collect_output, reports reason.
    let collectCalls1 = 0;
    const res1 = (await runCraftAction(
      makeBaseBridge(() => null),
      {
        async connect() {},
        async callActionTool<T>(name: string): Promise<T> {
          if (name === "collect_output") collectCalls1++;
          return {
            game_error: "not_started",
            message: "the game answered without a job and none appeared: nothing was taken",
          } as T;
        },
      },
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, jobAppearMaxPolls: 3, sleep: async () => {} },
    )) as { mode: string; executed: boolean; start_job_failed: boolean; abort_reason: string };
    assert.equal(res1.mode, "aborted");
    assert.equal(res1.executed, false);
    assert.equal(res1.start_job_failed, true);
    assert.match(res1.abort_reason, /not_started/i);
    assert.equal(collectCalls1, 0, "must NEVER call collect_output when start_job fails");

    // Case 2: start_job throws a game refusal (missing_input) -> aborts cleanly with reason, never calls collect_output.
    let collectCalls2 = 0;
    const res2 = (await runCraftAction(
      makeBaseBridge(() => null),
      {
        async connect() {},
        async callActionTool<T>(name: string): Promise<T> {
          if (name === "collect_output") collectCalls2++;
          throw new BridgeError("capability_unavailable", 'Action tool "start_job" refused: missing_input (Bloom)');
        },
      },
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 5, jobAppearMaxPolls: 3, sleep: async () => {} },
    )) as { mode: string; executed: boolean; start_job_failed: boolean; abort_reason: string };
    assert.equal(res2.mode, "aborted");
    assert.equal(res2.executed, false);
    assert.equal(res2.start_job_failed, true);
    assert.match(res2.abort_reason, /missing_input/i);
    assert.equal(collectCalls2, 0);

    // Case 3: start_job returns without job_id AND list_industry stays job: null -> never calls collect_output!
    let collectCalls3 = 0;
    const res3 = (await runCraftAction(
      makeBaseBridge(() => null),
      {
        async connect() {},
        async callActionTool<T>(name: string): Promise<T> {
          if (name === "collect_output") collectCalls3++;
          return { runs: 23, seconds: 23, note: "queued silently" } as T;
        },
      },
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 8, jobAppearMaxPolls: 3, sleep: async () => {} },
    )) as { mode: string; executed: boolean; start_job_failed: boolean; abort_reason: string };
    assert.equal(res3.mode, "aborted");
    assert.equal(res3.executed, false);
    assert.equal(res3.start_job_failed, true);
    assert.match(res3.abort_reason, /no active job appeared in list_industry/i);
    assert.match(res3.abort_reason, /refusing to call collect_output/i);
    assert.equal(collectCalls3, 0);

    // Case 4: Job appears active (running), then vanishes (null) before ready -> never calls collect_output!
    let collectCalls4 = 0;
    const res4 = (await runCraftAction(
      makeBaseBridge((poll) => (poll === 1 ? { job_id: "j-vanish", state: "running", seconds_left: 20 } : null)),
      {
        async connect() {},
        async callActionTool<T>(name: string): Promise<T> {
          if (name === "collect_output") collectCalls4++;
          return { runs: 23, seconds: 23 } as T;
        },
      },
      { target: "Bloom", runs: 23, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 8, jobAppearMaxPolls: 3, sleep: async () => {} },
    )) as { mode: string; executed: boolean; abort_reason: string };
    assert.equal(res4.mode, "aborted");
    assert.equal(res4.executed, true);
    assert.match(res4.abort_reason, /disappeared from list_industry before reaching ready/i);
    assert.equal(collectCalls4, 0);

    // Case 5: Real ActionDownstreamClient detects non-isError JSON `{ game_error: "not_started" }` refusal.
    const actServer = new McpServer({ name: "mock-start-job-err", version: "1.0.0" });
    actServer.registerTool(
      "start_job",
      {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]),
          recipe_id: z.union([z.number(), z.string()]),
          runs: z.number().optional(),
          item_ids: z.array(z.union([z.number(), z.string()])).optional(),
        },
      },
      async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ game_error: "not_started", message: "nothing was taken" }),
          },
        ],
      }),
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await actServer.connect(serverTransport);
    const actClient = new ActionDownstreamClient({ transport: clientTransport });
    try {
      await actClient.connect();
      await assert.rejects(
        () =>
          actClient.callActionTool("start_job", {
            module_id: 1000000766095,
            recipe_id: 22,
            runs: 23,
            item_ids: ["bloom-live"],
          }),
        (err: unknown) =>
          err instanceof BridgeError &&
          err.code === "capability_unavailable" &&
          /not_started|nothing was taken/i.test(err.message),
      );
    } finally {
      await actClient.close();
      await actServer.close();
    }
  });

  it("multi-run refine sequence (live Bloom max_runs: 25 with 30 runs): executes 25 + 5 sequential multi-run batches with active-job confirmation and safety polling between", async () => {
    const plan30 = await buildCraftPlan(liveBloomCatalog, "Bloom", 30);
    assert.equal(plan30.runs, 30);
    assert.equal(plan30.steps[0].max_runs_per_job, 25);

    let remainingBloom = 35;
    let activeJob: Record<string, unknown> | null = null;
    let jobPollStage = 0;
    const timeline: string[] = [];

    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan30 as T;
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 310, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        if (toolName === "list_cargo") {
          return {
            items: [
              { item_id: "bloom-fuel", type_id: 97947, type_name: "Bloom", quantity: 100, unit: "units", is_fuel: true },
              { item_id: "bloom-live", type_id: 97947, type_name: "Bloom", quantity: remainingBloom, unit: "units", is_fuel: false },
            ],
          } as T;
        }
        if (toolName === "list_industry") {
          if (activeJob) {
            jobPollStage++;
            if (jobPollStage === 1) {
              return { modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: null }] } as T;
            }
            if (jobPollStage === 2) {
              return { modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: activeJob }] } as T;
            }
            activeJob = { ...activeJob, state: "ready", runs_done: activeJob.runs, seconds_left: 0 };
            return { modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: activeJob }] } as T;
          }
          return { modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: null }] } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const actionCaller = {
      async connect() {},
      async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (name === "start_job") {
          const r = Number(args.runs ?? 1);
          timeline.push(`start_job:${r}`);
          assert.deepEqual(args.item_ids, ["bloom-live"], "must exclude fuel Bloom stack");
          remainingBloom -= r;
          jobPollStage = 0;
          activeJob = { recipe: "Bloom", state: "running", runs: r, runs_done: 0, seconds_left: r };
          return { runs: r, max_runs: 25, seconds: r, outputs: [] } as T;
        }
        if (name === "collect_output") {
          assert.ok(activeJob && activeJob.state === "ready", "collect_output must only run when active job is ready");
          timeline.push(`collect_output:${String(activeJob.runs)}`);
          activeJob = null;
          return { collected: true } as T;
        }
        throw new BridgeError("capability_unavailable", name);
      },
    };

    const res = (await runCraftAction(
      readBridge,
      actionCaller,
      { target: "Bloom", runs: 30, confirm: true },
      { pollIntervalMs: 1, maxPollsPerStep: 10, jobAppearMaxPolls: 5, sleep: async () => {} },
    )) as {
      mode: string;
      executed: boolean;
      runs: number;
      runs_completed: number;
      completed_steps: Array<{ runs: number; jobs_executed: number; execution_mode: string }>;
      progress: Array<{ job_index: number; runs_in_job: number; runs_completed: number; runs_total: number }>;
    };

    assert.equal(res.mode, "executed");
    assert.equal(res.executed, true);
    assert.equal(res.runs, 30);
    assert.equal(res.runs_completed, 30);
    assert.equal(remainingBloom, 5);
    assert.deepEqual(timeline, [
      "start_job:25",
      "collect_output:25",
      "start_job:5",
      "collect_output:5",
    ]);
    assert.equal(res.completed_steps[0].execution_mode, "sequential");
    assert.equal(res.completed_steps[0].jobs_executed, 2);
    assert.deepEqual(
      res.progress.map((p) => ({
        job: p.job_index,
        batch: p.runs_in_job,
        done: p.runs_completed,
        total: p.runs_total,
      })),
      [
        { job: 1, batch: 25, done: 25, total: 30 },
        { job: 2, batch: 5, done: 30, total: 30 },
      ],
    );
  });

  it("streams keepalive progress heartbeats during slow craft polling and exposes facility job state on get_schemas", async () => {
    const plan = await buildCraftPlan(liveBloomCatalog, "Bloom", 2);
    let pollStage = 0;
    const keepalives: Array<{ phase: string; state?: string | null; runs_done: number; message: string }> = [];

    const readBridge: Bridge = {
      async connect() {},
      async capabilities() {
        return [];
      },
      async request<T>(method: string): Promise<T> {
        if (method === "plan_craft") return plan as T;
        throw new BridgeError("capability_unavailable", method);
      },
      async callAllowlistedDownstream<T>(toolName: string): Promise<T> {
        if (toolName === "get_vitals") {
          return { hull_hp: 2000, hull_damage: 0, fuel: 1500, fuel_capacity: 2000, fuel_minutes_left: 400 } as T;
        }
        if (toolName === "get_temperature") {
          return { internal: 300, external: 280, overheat_at: 500, state: "nominal" } as T;
        }
        if (toolName === "list_targets") {
          return { attacking_me: [], targeted_by: [] } as T;
        }
        if (toolName === "list_cargo") {
          return { items: liveBloomCatalog.cargo } as T;
        }
        if (toolName === "list_industry") {
          pollStage++;
          if (pollStage === 1) {
            return { modules: [{ module_id: 1000000766095, name: "Emergency Processor", online: true, job: null }] } as T;
          }
          if (pollStage === 2) {
            return {
              modules: [{
                module_id: 1000000766095,
                name: "Emergency Processor",
                online: true,
                job: { recipe: "Bloom", state: "running", runs: 2, runs_done: 1, seconds_left: 8 },
              }],
            } as T;
          }
          return {
            modules: [{
              module_id: 1000000766095,
              name: "Emergency Processor",
              online: true,
              job: { recipe: "Bloom", state: "ready", runs: 2, runs_done: 2, seconds_left: 0 },
            }],
          } as T;
        }
        throw new BridgeError("capability_unavailable", toolName);
      },
    };

    const res = (await runCraftAction(
      readBridge,
      {
        async connect() {},
        async callActionTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
          if (name === "start_job") return { runs: args.runs ?? 2, seconds: 10 } as T;
          if (name === "collect_output") return { collected: true } as T;
          throw new BridgeError("capability_unavailable", name);
        },
      },
      { target: "Bloom", runs: 2, confirm: true },
      {
        pollIntervalMs: 1,
        maxPollsPerStep: 5,
        sleep: async () => {},
        onKeepalive: (ev) => keepalives.push(ev),
      },
    )) as { mode: string; executed: boolean };

    assert.equal(res.mode, "executed");
    assert.equal(res.executed, true);
    assert.deepEqual(
      keepalives.map((k) => k.phase),
      ["starting", "polling", "collecting"],
    );
    assert.equal(keepalives[1].state, "running");
    assert.equal(keepalives[1].runs_done, 1);

    // Verify get_schemas exposes sanitized facilities[] with live job status from list_industry.
    const harness = await createMockDownstreamHarness({
      list_industry: {
        handler: () => ({
          payload: {
            modules: [
              {
                module_id: 1000000766101,
                name: "Emergency Printer",
                online: true,
                job: { job_id: "j-plate", recipe: "Structural Plate", state: "running", runs: 2, runs_done: 1, seconds_left: 5 },
              },
            ],
          },
        }),
      },
      list_recipes: {
        inputSchema: {
          module_id: z.union([z.number(), z.string()]).optional(),
          only_runnable: z.boolean().optional(),
        },
        handler: () => ({ payload: { module_id: 1000000766101, recipes: [] } }),
      },
      list_cargo: {
        handler: () => ({ payload: { items: [] } }),
      },
    });
    try {
      const schRes = await harness.client.callTool({
        name: "get_schemas",
        arguments: { max_missing: 0 },
      });
      assert.notEqual(schRes.isError, true);
      const parsed = JSON.parse(getTextContent(schRes)) as {
        facilities: Array<{ name: string; online: boolean; job: { state: string; runs: number } | null }>;
      };
      assert.equal(parsed.facilities.length, 1);
      assert.equal(parsed.facilities[0].name, "Emergency Printer");
      assert.equal(parsed.facilities[0].job?.state, "running");
      assert.equal(parsed.facilities[0].job?.runs, 2);
    } finally {
      await harness.close();
    }
  });
});
