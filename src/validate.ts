import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type Bridge,
  GhostProtocolBridge,
  MockBridge,
} from "./bridge.js";
import {
  type AllowedDownstreamTool,
  DownstreamClient,
  assertAllowedDownstreamTool,
  mapDownstreamError,
  resolveGhostProtocolPath,
  resolveProgramName,
} from "./downstream.js";
import type { JournalOptions } from "./journal.js";
import { registerTools } from "./tools.js";

export interface ValidateCliArgs {
  mock: boolean;
  json: boolean;
  diff: boolean;
}

export function parseValidateArgs(args: readonly string[]): ValidateCliArgs {
  return {
    mock: args.includes("--mock"),
    json: args.includes("--json"),
    diff: args.includes("--diff"),
  };
}

export interface DownstreamShapeExpectation {
  tool: AllowedDownstreamTool;
  requiredKeys: readonly string[];
  documentedKeys: readonly string[];
  arrayField?: string;
  itemRequiredKeys?: readonly string[];
  itemDocumentedKeys?: readonly string[];
}

/**
 * Confirmed live downstream shapes documented in `docs/official-tools.md`.
 * Every entry is strictly inside the 19-tool read-only DOWNSTREAM_ALLOWLIST.
 */
export const OFFICIAL_DOWNSTREAM_EXPECTATIONS: readonly DownstreamShapeExpectation[] =
  Object.freeze([
    {
      tool: "get_vitals",
      requiredKeys: [
        "hull_hp",
        "hull_damage",
        "fuel",
        "fuel_capacity",
        "fuel_minutes_left",
        "cargo_used",
        "cargo_capacity",
      ],
      documentedKeys: [
        "armor",
        "armor_max",
        "berth_host_id",
        "capacitor",
        "capacitor_capacity",
        "cargo_capacity",
        "cargo_used",
        "docked_point_id",
        "engine_output",
        "engine_output_max",
        "fuel",
        "fuel_burn_per_minute",
        "fuel_capacity",
        "fuel_energy_rating",
        "fuel_minutes_left",
        "fuel_offline",
        "fuel_offline_capacity",
        "fuel_tanks",
        "hull_damage",
        "hull_hp",
        "power_load",
        "power_output",
        "scrambler",
        "shield",
        "shield_max",
        "warp_burn_per_second",
        "warp_scrambled",
        "warping",
      ],
    },
    {
      tool: "get_temperature",
      requiredKeys: ["internal", "external", "overheat_at", "state"],
      documentedKeys: ["internal", "external", "overheat_at", "state"],
    },
    {
      tool: "list_modules",
      requiredKeys: ["modules"],
      documentedKeys: ["modules"],
      arrayField: "modules",
      itemRequiredKeys: [
        "module_id",
        "type_name",
        "online",
        "active",
        "can_activate",
        "power_switch",
      ],
      itemDocumentedKeys: [
        "active",
        "can_activate",
        "carried_by",
        "category_name",
        "charge",
        "group_name",
        "module_id",
        "offline_reason",
        "online",
        "placement",
        "power_draw",
        "power_switch",
        "ready",
        "reserve_fuel",
        "slot_online",
        "type_id",
        "type_name",
      ],
    },
    {
      tool: "list_industry",
      requiredKeys: ["modules"],
      documentedKeys: ["modules"],
      arrayField: "modules",
      itemRequiredKeys: ["module_id", "name", "online"],
      itemDocumentedKeys: ["job", "module_id", "name", "online"],
    },
    {
      tool: "list_cargo",
      requiredKeys: ["items"],
      documentedKeys: ["containers", "items"],
      arrayField: "items",
      itemRequiredKeys: ["item_id", "type_name", "quantity", "is_fuel"],
      itemDocumentedKeys: [
        "container_id",
        "is_fuel",
        "item_id",
        "quantity",
        "type_id",
        "type_name",
        "unit",
        "volume",
      ],
    },
    {
      tool: "list_targets",
      requiredKeys: [
        "active",
        "attacking_me",
        "health",
        "locked",
        "locking",
        "targeted_by",
      ],
      documentedKeys: [
        "active",
        "attacking_me",
        "health",
        "locked",
        "locking",
        "targeted_by",
      ],
    },
    {
      tool: "list_objectives",
      requiredKeys: ["objectives"],
      documentedKeys: ["completed", "objectives", "total"],
    },
  ]);

const EXPECTED_READ_TOOL_KEYS: Readonly<Record<string, readonly string[]>> = {
  get_ship_state: [
    "hull_percent",
    "fuel",
    "cargo",
    "modules",
    "displacement_shield",
  ],
  get_system_scan: ["system_id", "bodies"],
  get_inventory: ["items"],
  get_schemas: ["craftable", "near_miss"],
  get_objectives: ["objectives"],
  analyze_material: ["target"],
  get_status: ["alerts", "ship", "top_objectives", "near_miss_schemas"],
  plan_craft: ["target", "quantity", "found", "steps", "shopping_list", "blockers"],
  plan_session: ["goal", "matched", "current_alerts", "safety_notes"],
  safe_to_log_off: [
    "verdict",
    "offline_hours",
    "reasons",
    "checklist",
    "shield_endurance",
  ],
  advise: ["actions", "summary"],
  compare_materials: ["property", "entries", "ranking_note"],
  plan_route: [
    "destination",
    "matched",
    "cast_readiness",
    "fuel_estimate",
    "hazards",
    "checklist",
  ],
  get_briefing: [
    "headline",
    "narration_seconds_target",
    "ship_snapshot",
    "urgent_alerts",
    "top_actions",
    "objectives_summary",
    "near_miss_crafting",
    "journal_patterns",
    "history_7d",
    "anomalies",
    "risk_forecast",
    "talking_points",
  ],
  track_goals: ["mode", "journal_enabled", "total_goals", "goals", "note"],
  risk_forecast: [
    "score",
    "band",
    "confidence",
    "headline",
    "what_kills_you_first",
    "mitigations",
    "missing_telemetry",
  ],
  loot_triage: [
    "executed",
    "suggestion_only",
    "cargo_threshold_percent",
    "over_threshold",
    "fuel_stacks_protected",
    "ranked_stacks",
    "jettison_candidates",
  ],
  recipe_roi: [
    "top_n",
    "total_evaluated",
    "fuel_excluded",
    "recommendations",
    "score_source",
  ],
  return_trip: [
    "can_i_make_one_more_run",
    "headline",
    "assumptions",
    "margins",
    "blocking_factors",
    "caution_factors",
    "checklist",
  ],
};

const FORBIDDEN_OUTPUT_KEYS = new Set([
  "ship_name",
  "player_name",
  "character_name",
  "character_id",
  "pilot_name",
  "pilot_id",
  "owner",
  "owner_name",
  "owner_id",
  "position",
  "positions",
  "pos",
  "coords",
  "coordinates",
  "coordinate",
  "location",
  "velocity",
  "x",
  "y",
  "z",
  "tip_x",
  "tip_y",
  "world_direction",
  "bearing",
  "azimuth",
  "elevation",
  "marker",
  "markers",
]);

function collectForbiddenKeys(value: unknown, out = new Set<string>()): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectForbiddenKeys(item, out);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_OUTPUT_KEYS.has(k.toLowerCase())) {
        out.add(k);
      }
      collectForbiddenKeys(v, out);
    }
  }
  return [...out].sort();
}

export interface ToolValidationResult {
  name: string;
  passed: boolean;
  duration_ms: number;
  args: Record<string, unknown>;
  response_keys: string[];
  missing_expected_keys: string[];
  forbidden_keys_found: string[];
  error?: string;
}

export interface DownstreamDriftResult {
  tool: AllowedDownstreamTool;
  passed: boolean;
  present_keys: string[];
  missing_required_keys: string[];
  unexpected_keys: string[];
  item_present_keys?: string[];
  item_missing_required_keys: string[];
  item_unexpected_keys: string[];
  error?: string;
}

export interface ValidateReport {
  ok: boolean;
  mode: "mock" | "live";
  connect_error: string | null;
  tools: ToolValidationResult[];
  downstream_shapes: DownstreamDriftResult[];
  drift_notes: string[];
}

export interface ValidateOptions {
  mock?: boolean;
  bridge?: Bridge;
  binaryPath?: string;
  program?: string;
  env?: NodeJS.ProcessEnv;
  journal?: JournalOptions;
  expectations?: readonly DownstreamShapeExpectation[];
}

function extractText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  if ("content" in result && Array.isArray(result.content)) {
    const first = result.content.find(
      (c): c is { type: "text"; text: string } =>
        typeof c === "object" &&
        c !== null &&
        c.type === "text" &&
        typeof c.text === "string",
    );
    if (first) return first.text;
  }
  return "";
}

/**
 * Runs every registered read-only Muad'Dib tool once against live downstream
 * (or `--mock`), plus checks live downstream payload shapes against
 * `docs/official-tools.md` confirmed expectations.
 *
 * Strictly read-only: NEVER registers or calls action tools.
 */
export async function runValidate(
  options: ValidateOptions = {},
): Promise<ValidateReport> {
  const mode: "mock" | "live" = options.mock ? "mock" : "live";
  const ownsBridge = !options.bridge;
  const bridge: Bridge =
    options.bridge ??
    (options.mock
      ? new MockBridge()
      : new GhostProtocolBridge(
          new DownstreamClient({
            command: resolveGhostProtocolPath(options.binaryPath),
            program: resolveProgramName(options.program, options.env),
          }),
        ));

  const toolsResults: ToolValidationResult[] = [];
  const shapeResults: DownstreamDriftResult[] = [];
  const driftNotes: string[] = [];

  try {
    await bridge.connect();
  } catch (e) {
    const mapped = mapDownstreamError(e, "Failed to connect read-only bridge");
    if (ownsBridge) {
      await bridge.close?.();
    }
    return {
      ok: false,
      mode,
      connect_error: `${mapped.code}: ${mapped.message}`,
      tools: [],
      downstream_shapes: [],
      drift_notes: [],
    };
  }

  const server = new McpServer({
    name: "muaddib-validate",
    version: "1.0.0-rc.3",
  });
  registerTools(server, bridge, { journal: options.journal });

  const client = new Client({
    name: "muaddib-validate-client",
    version: "1.0.0-rc.3",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const listed = await client.listTools();
    const registeredNames = new Set(listed.tools.map((t) => t.name));

    // Dynamic context captured from early read-only tools so live boarded ships
    // exercise analyze_material, plan_craft, plan_session, compare_materials,
    // and plan_route with real in-game entities when present.
    let sampleItemName = "C-Salt";
    let sampleProperty = "entanglement";
    let sampleSchemaTarget = "Displacement Shield";
    let sampleObjectiveTitle: string | null = null;
    let sampleDestination = "Stargate";

    const orderedPlan: Array<{
      name: string;
      getArgs: () => Record<string, unknown>;
      onSuccess?: (parsed: Record<string, unknown>) => void;
    }> = [
      { name: "get_ship_state", getArgs: () => ({}) },
      {
        name: "get_system_scan",
        getArgs: () => ({ include_sites: true }),
        onSuccess: (parsed) => {
          const bodies = Array.isArray(parsed.bodies)
            ? (parsed.bodies as Array<{ name?: unknown }>)
            : [];
          const firstBody = bodies.find(
            (b) => typeof b?.name === "string" && b.name.trim().length > 0,
          );
          if (firstBody && typeof firstBody.name === "string") {
            sampleDestination = firstBody.name;
          }
        },
      },
      {
        name: "get_inventory",
        getArgs: () => ({}),
        onSuccess: (parsed) => {
          const items = Array.isArray(parsed.items)
            ? (parsed.items as Array<{
                name?: unknown;
                is_fuel?: unknown;
                properties?: Array<{ name?: unknown }>;
              }>)
            : [];
          const nonFuel =
            items.find(
              (i) =>
                i?.is_fuel !== true &&
                typeof i?.name === "string" &&
                i.name.trim().length > 0,
            ) ?? items.find((i) => typeof i?.name === "string" && i.name.trim().length > 0);
          if (nonFuel && typeof nonFuel.name === "string") {
            sampleItemName = nonFuel.name;
          }
          for (const item of items) {
            const props = Array.isArray(item?.properties) ? item.properties : [];
            const firstProp = props.find(
              (p) => typeof p?.name === "string" && p.name.trim().length > 0,
            );
            if (firstProp && typeof firstProp.name === "string") {
              sampleProperty = firstProp.name;
              break;
            }
          }
        },
      },
      {
        name: "get_schemas",
        getArgs: () => ({ max_missing: 2 }),
        onSuccess: (parsed) => {
          const craftable = Array.isArray(parsed.craftable)
            ? (parsed.craftable as Array<{ name?: unknown }>)
            : [];
          const nearMiss = Array.isArray(parsed.near_miss)
            ? (parsed.near_miss as Array<{ name?: unknown }>)
            : [];
          const pick = [...craftable, ...nearMiss].find(
            (s) => typeof s?.name === "string" && s.name.trim().length > 0,
          );
          if (pick && typeof pick.name === "string") {
            sampleSchemaTarget = pick.name;
          }
        },
      },
      {
        name: "get_objectives",
        getArgs: () => ({}),
        onSuccess: (parsed) => {
          const objs = Array.isArray(parsed.objectives)
            ? (parsed.objectives as Array<{ title?: unknown }>)
            : [];
          const first = objs.find(
            (o) => typeof o?.title === "string" && o.title.trim().length > 0,
          );
          if (first && typeof first.title === "string") {
            sampleObjectiveTitle = first.title;
          }
        },
      },
      {
        name: "analyze_material",
        getArgs: () => ({ target: sampleItemName }),
      },
      { name: "get_status", getArgs: () => ({}) },
      {
        name: "plan_craft",
        getArgs: () => ({ target: sampleSchemaTarget, quantity: 1 }),
      },
      {
        name: "plan_session",
        getArgs: () => ({ goal: sampleObjectiveTitle ?? sampleSchemaTarget }),
      },
      { name: "safe_to_log_off", getArgs: () => ({ offline_hours: 8 }) },
      { name: "advise", getArgs: () => ({}) },
      {
        name: "compare_materials",
        getArgs: () => ({ property: sampleProperty }),
      },
      {
        name: "plan_route",
        getArgs: () => ({ destination: sampleDestination }),
      },
      { name: "get_briefing", getArgs: () => ({}) },
      { name: "track_goals", getArgs: () => ({}) },
      { name: "risk_forecast", getArgs: () => ({}) },
      { name: "loot_triage", getArgs: () => ({ cargo_threshold_percent: 85 }) },
      { name: "recipe_roi", getArgs: () => ({ top_n: 5, max_missing: 2 }) },
      { name: "return_trip", getArgs: () => ({ run_minutes: 30 }) },
    ];

    // Append any registered read-only tool not explicitly listed above so none are missed.
    const plannedNames = new Set(orderedPlan.map((p) => p.name));
    for (const extraName of [...registeredNames].sort()) {
      if (!plannedNames.has(extraName)) {
        orderedPlan.push({ name: extraName, getArgs: () => ({}) });
      }
    }

    for (const step of orderedPlan) {
      const started = Date.now();
      const args = step.getArgs();
      try {
        const res = await client.callTool({ name: step.name, arguments: args });
        const duration = Date.now() - started;
        const text = extractText(res);
        if (res.isError) {
          toolsResults.push({
            name: step.name,
            passed: false,
            duration_ms: duration,
            args,
            response_keys: [],
            missing_expected_keys: [],
            forbidden_keys_found: [],
            error: text || "Tool returned isError: true",
          });
          continue;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          toolsResults.push({
            name: step.name,
            passed: false,
            duration_ms: duration,
            args,
            response_keys: [],
            missing_expected_keys: [],
            forbidden_keys_found: [],
            error: "Non-JSON tool response",
          });
          continue;
        }

        const responseKeys =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? Object.keys(parsed).sort()
            : [];
        const expected = EXPECTED_READ_TOOL_KEYS[step.name] ?? [];
        const missingExpected = expected.filter(
          (k) => !responseKeys.includes(k),
        );
        const forbiddenFound = collectForbiddenKeys(parsed);

        if (missingExpected.length > 0) {
          driftNotes.push(
            `Tool "${step.name}" missing expected key(s): ${missingExpected.join(", ")}`,
          );
        }
        if (forbiddenFound.length > 0) {
          driftNotes.push(
            `Tool "${step.name}" leaked forbidden key(s): ${forbiddenFound.join(", ")}`,
          );
        }

        const passed =
          missingExpected.length === 0 && forbiddenFound.length === 0;
        if (passed && step.onSuccess) {
          step.onSuccess(parsed);
        }

        toolsResults.push({
          name: step.name,
          passed,
          duration_ms: duration,
          args,
          response_keys: responseKeys,
          missing_expected_keys: missingExpected,
          forbidden_keys_found: forbiddenFound,
          ...(missingExpected.length > 0
            ? {
                error: `Missing expected keys: ${missingExpected.join(", ")}`,
              }
            : forbiddenFound.length > 0
              ? {
                  error: `Forbidden keys found: ${forbiddenFound.join(", ")}`,
                }
              : {}),
        });
      } catch (e) {
        toolsResults.push({
          name: step.name,
          passed: false,
          duration_ms: Date.now() - started,
          args,
          response_keys: [],
          missing_expected_keys: [],
          forbidden_keys_found: [],
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Check downstream official payload shapes against docs/official-tools.md expectations.
    const expectations = options.expectations ?? OFFICIAL_DOWNSTREAM_EXPECTATIONS;
    if (typeof bridge.callAllowlistedDownstream === "function") {
      for (const exp of expectations) {
        assertAllowedDownstreamTool(exp.tool);
        try {
          const payload =
            await bridge.callAllowlistedDownstream<Record<string, unknown>>(
              exp.tool,
            );
          const presentKeys =
            payload && typeof payload === "object" && !Array.isArray(payload)
              ? Object.keys(payload).sort()
              : [];
          const documentedSet = new Set(exp.documentedKeys);
          const missingRequired = exp.requiredKeys.filter(
            (k) => !presentKeys.includes(k),
          );
          const unexpected = presentKeys.filter((k) => !documentedSet.has(k));

          let itemPresentKeys: string[] | undefined;
          let itemMissingRequired: string[] = [];
          let itemUnexpected: string[] = [];

          if (exp.arrayField && payload && Array.isArray(payload[exp.arrayField])) {
            const arr = payload[exp.arrayField] as unknown[];
            const firstObj = arr.find(
              (entry): entry is Record<string, unknown> =>
                Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
            );
            if (firstObj) {
              itemPresentKeys = Object.keys(firstObj).sort();
              const itemDocSet = new Set(exp.itemDocumentedKeys ?? []);
              itemMissingRequired = (exp.itemRequiredKeys ?? []).filter(
                (k) => !itemPresentKeys!.includes(k),
              );
              itemUnexpected = itemPresentKeys.filter((k) => !itemDocSet.has(k));
            }
          }

          if (missingRequired.length > 0) {
            driftNotes.push(
              `Downstream "${exp.tool}" missing required key(s) vs docs/official-tools.md: ${missingRequired.join(", ")}`,
            );
          }
          if (unexpected.length > 0) {
            driftNotes.push(
              `Downstream "${exp.tool}" has new/undocumented key(s) vs docs/official-tools.md: ${unexpected.join(", ")}`,
            );
          }
          if (itemMissingRequired.length > 0) {
            driftNotes.push(
              `Downstream "${exp.tool}.${exp.arrayField}[]" missing required item key(s): ${itemMissingRequired.join(", ")}`,
            );
          }
          if (itemUnexpected.length > 0) {
            driftNotes.push(
              `Downstream "${exp.tool}.${exp.arrayField}[]" has new/undocumented item key(s): ${itemUnexpected.join(", ")}`,
            );
          }

          const passed =
            missingRequired.length === 0 && itemMissingRequired.length === 0;
          shapeResults.push({
            tool: exp.tool,
            passed,
            present_keys: presentKeys,
            missing_required_keys: missingRequired,
            unexpected_keys: unexpected,
            ...(itemPresentKeys ? { item_present_keys: itemPresentKeys } : {}),
            item_missing_required_keys: itemMissingRequired,
            item_unexpected_keys: itemUnexpected,
          });
        } catch (e) {
          const mapped = mapDownstreamError(e, `${exp.tool} probe failed`);
          driftNotes.push(
            `Downstream "${exp.tool}" probe failed (${mapped.code}): ${mapped.message}`,
          );
          shapeResults.push({
            tool: exp.tool,
            passed: false,
            present_keys: [],
            missing_required_keys: [...exp.requiredKeys],
            unexpected_keys: [],
            item_missing_required_keys: [],
            item_unexpected_keys: [],
            error: `${mapped.code}: ${mapped.message}`,
          });
        }
      }
    }
  } finally {
    await client.close();
    await server.close();
    if (ownsBridge) {
      await bridge.close?.();
    }
  }

  const allToolsPassed =
    toolsResults.length > 0 && toolsResults.every((t) => t.passed);
  const allShapesPassed = shapeResults.every((s) => s.passed);

  return {
    ok: allToolsPassed && allShapesPassed,
    mode,
    connect_error: null,
    tools: toolsResults,
    downstream_shapes: shapeResults,
    drift_notes: driftNotes,
  };
}

export function formatValidateReport(report: ValidateReport): string {
  const lines: string[] = [
    `Muad'Dib Validate — Boarded-Ship Checklist (mode: ${report.mode})`,
    "================================================================",
    "",
  ];

  if (report.connect_error) {
    lines.push(`[FAIL] Bridge connection: ${report.connect_error}`);
    lines.push("");
    lines.push("Validation FAILED: could not connect to Ghost Protocol.");
    return lines.join("\n");
  }

  lines.push("Read-Only MCP Tools:");
  for (const t of report.tools) {
    const tag = t.passed ? "[PASS]" : "[FAIL]";
    const keysSummary =
      t.response_keys.length > 0 ? t.response_keys.join(", ") : "<none>";
    lines.push(
      `  ${tag} ${t.name} (${t.duration_ms}ms) — keys: [${keysSummary}]`,
    );
    if (!t.passed && t.error) {
      lines.push(`         Error: ${t.error}`);
    }
  }

  if (report.downstream_shapes.length > 0) {
    lines.push("");
    lines.push("Downstream Shapes vs docs/official-tools.md:");
    for (const s of report.downstream_shapes) {
      const hasInfoDrift =
        s.unexpected_keys.length > 0 || s.item_unexpected_keys.length > 0;
      const tag = !s.passed ? "[FAIL]" : hasInfoDrift ? "[DRIFT]" : "[PASS]";
      const keysSummary =
        s.present_keys.length > 0 ? s.present_keys.join(", ") : "<none>";
      lines.push(`  ${tag} ${s.tool} — keys: [${keysSummary}]`);
      if (s.error) {
        lines.push(`         Error: ${s.error}`);
      }
      if (s.missing_required_keys.length > 0) {
        lines.push(
          `         Missing required: ${s.missing_required_keys.join(", ")}`,
        );
      }
      if (s.item_missing_required_keys.length > 0) {
        lines.push(
          `         Missing item keys: ${s.item_missing_required_keys.join(", ")}`,
        );
      }
      if (s.unexpected_keys.length > 0) {
        lines.push(
          `         New/undocumented keys: ${s.unexpected_keys.join(", ")}`,
        );
      }
      if (s.item_unexpected_keys.length > 0) {
        lines.push(
          `         New/undocumented item keys: ${s.item_unexpected_keys.join(", ")}`,
        );
      }
    }
  }

  lines.push("");
  if (report.drift_notes.length > 0) {
    lines.push("Shape Drift Notes:");
    for (const note of report.drift_notes) {
      lines.push(`  - ${note}`);
    }
    lines.push("");
  }

  const passedTools = report.tools.filter((t) => t.passed).length;
  const passedShapes = report.downstream_shapes.filter((s) => s.passed).length;
  lines.push(
    report.ok
      ? `Validation PASSED: ${passedTools}/${report.tools.length} read-only tools and ${passedShapes}/${report.downstream_shapes.length} downstream shapes OK.`
      : `Validation FAILED: ${passedTools}/${report.tools.length} read-only tools and ${passedShapes}/${report.downstream_shapes.length} downstream shapes passed.`,
  );

  return lines.join("\n");
}
