import { z } from "zod";
import {
  type ActionCaller,
  type ActionsGateOptions,
  isActionsEnabled,
} from "./actions-downstream.js";
import {
  type ActionExecutionOptions,
  runCraftAction,
  runMinePreview,
  runRaiseShieldAction,
} from "./actions.js";
import { composeAdvice } from "./advise.js";
import { composeBriefing } from "./briefing.js";
import type { Bridge } from "./bridge.js";
import { BridgeError } from "./bridge.js";
import { composeTrackGoals } from "./goals.js";
import {
  type JournalOptions,
  recordPlanCraft,
  recordPlanSession,
} from "./journal.js";
import { composeSafeToLogOff } from "./logoff.js";
import { composeCompareMaterials } from "./materials.js";
import { composeSessionPlan, type CraftPlan } from "./planner.js";
import { composeRoutePlan } from "./route.js";
import { composeStatus } from "./status.js";

export interface RegisterToolsOptions {
  journal?: JournalOptions;
}

export interface RegisterActionToolsOptions
  extends ActionsGateOptions,
    ActionExecutionOptions {}

const actionAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/**
 * Registers v2 design-gated action tools (`craft`, `raise_shield`, `mine`) ONLY
 * when `MUADDIB_ACTIONS=1` (or `options.enabled === true`).
 *
 * When disabled (the default), NO action tools are registered at all, leaving
 * the read-only 15-tool surface completely untouched.
 */
export function registerActionTools(
  server: any,
  readBridge: Bridge,
  actionCaller: ActionCaller,
  options: RegisterActionToolsOptions = {},
): boolean {
  if (!isActionsEnabled(options)) {
    return false;
  }

  server.registerTool(
    "craft",
    {
      title: "Craft item (confirmation gated)",
      description:
        "V2 opt-in crafting tool (requires MUADDIB_ACTIONS=1 and separate muaddib-actions industry pairing). Defaults to dry-run preview (confirm: false) showing plan, non-fuel inputs consumed, fuel impact, and safety stops. Pass confirm: true to execute one job at a time with continuous safety stops. Fuel stacks are never consumed.",
      inputSchema: {
        target: z.string().min(1),
        quantity: z.number().int().min(1).default(1),
        confirm: z.boolean().default(false),
      },
      annotations: actionAnnotations,
    },
    async ({
      target,
      quantity,
      confirm,
    }: {
      target: string;
      quantity: number;
      confirm: boolean;
    }) => {
      try {
        return ok(
          await runCraftAction(
            readBridge,
            actionCaller,
            { target, quantity, confirm },
            options,
          ),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "raise_shield",
    {
      title: "Raise displacement shield (confirmation gated)",
      description:
        "V2 opt-in displacement shield activation tool (requires MUADDIB_ACTIONS=1 and separate muaddib-actions ship pairing). Defaults to dry-run preview (confirm: false) with fuel endurance estimate and safety check. Pass confirm: true to bring the shield module online/active via ship scope, or returns capability_unavailable if no official activation path exists.",
      inputSchema: {
        confirm: z.boolean().default(false),
      },
      annotations: actionAnnotations,
    },
    async ({ confirm }: { confirm: boolean }) => {
      try {
        return ok(
          await runRaiseShieldAction(
            readBridge,
            actionCaller,
            { confirm },
            options,
          ),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "mine",
    {
      title: "Mine preview (preview-only in v2)",
      description:
        "Preview-only mining readiness check in Muad'Dib v2. Automated mining execution is intentionally disabled because EF Helper-style beam-collision and turret-heat stops cannot be observed inside the frozen 19-tool read-only allowlist.",
      inputSchema: {
        confirm: z.boolean().default(false),
      },
      annotations: readOnly,
    },
    async ({ confirm }: { confirm: boolean }) => {
      try {
        return ok(await runMinePreview(readBridge, { confirm }, options));
      } catch (e) {
        return err(e);
      }
    },
  );

  return true;
}

/**
 * v1 read-only tool surface. Schemas mirror
 * Ghost_Protocol_MCP_Tool_Schemas.md — keep them in sync.
 * Every tool is read-only, non-destructive, idempotent.
 */

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function err(e: unknown) {
  const code = e instanceof BridgeError ? e.code : "capability_unavailable";
  const message = e instanceof Error ? e.message : String(e);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: { code, message, retryable: false } }),
      },
    ],
  };
}

export function registerTools(
  server: any,
  bridge: Bridge,
  options: RegisterToolsOptions = {},
) {
  server.registerTool(
    "get_ship_state",
    {
      title: "Get ship state",
      description:
        "Current ship state: hull integrity, fuel level and burn rate, cargo hold usage, fitted modules and power draw, displacement shield status.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      try {
        return ok(await bridge.request("ship_state"));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_system_scan",
    {
      title: "Get system scan",
      description:
        "Known celestial bodies and sites in the current system with distances. Excludes other players entirely.",
      inputSchema: { include_sites: z.boolean().default(true) },
      annotations: readOnly,
    },
    async ({ include_sites }: { include_sites: boolean }) => {
      try {
        return ok(await bridge.request("system_scan", { include_sites }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_inventory",
    {
      title: "Get inventory",
      description:
        "Cargo hold contents with quantities and Digital Chemistry properties. Optionally filter by property, e.g. 'entanglement'.",
      inputSchema: { property_filter: z.string().optional() },
      annotations: readOnly,
    },
    async ({ property_filter }: { property_filter?: string }) => {
      try {
        const data: any = await bridge.request("inventory");
        if (property_filter && Array.isArray(data?.items)) {
          data.items = data.items.filter((item: any) =>
            item.properties?.some(
              (p: any) => p.name.toLowerCase() === property_filter.toLowerCase(),
            ),
          );
        }
        return ok(data);
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_schemas",
    {
      title: "Get craftable schemas",
      description:
        "What the current hold can craft across ship facilities, including multi-step chains and near-miss schemas with missing inputs. Never plans fuel as an ingredient.",
      inputSchema: {
        target: z.string().optional(),
        max_missing: z.number().int().min(0).default(0),
      },
      annotations: readOnly,
    },
    async (args: { target?: string; max_missing: number }) => {
      try {
        return ok(await bridge.request("schemas", { ...args }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_objectives",
    {
      title: "Get objectives",
      description: "Active objectives with step-by-step progress.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      try {
        return ok(await bridge.request("objectives"));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "analyze_material",
    {
      title: "Analyze material",
      description:
        "Material composition of a targeted object or hold item, with Digital Chemistry properties and likely yields.",
      inputSchema: { target: z.string() },
      annotations: readOnly,
    },
    async ({ target }: { target: string }) => {
      try {
        return ok(await bridge.request("analyze", { target }));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_status",
    {
      title: "Get ship and mission status briefing",
      description:
        "Combined read-only briefing composing ship state, active objectives, and near-miss craftable schemas (up to 2 missing inputs) with deterministic in-code alerts (overheat, low fuel under 2h, hull under 50%, cargo over 90% full).",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      try {
        return ok(await composeStatus(bridge));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "plan_craft",
    {
      title: "Plan multi-step craft",
      description:
        "Build a cycle-safe, multi-step crafting plan (up to depth 4) for a target item and quantity across ship facilities, subtracting non-fuel cargo (fuel never counted), reporting ordered steps, raw shopping list, total time, alternatives, and blockers.",
      inputSchema: {
        target: z.string(),
        quantity: z.number().int().min(1).default(1),
      },
      annotations: readOnly,
    },
    async ({ target, quantity }: { target: string; quantity: number }) => {
      try {
        const plan = await bridge.request<CraftPlan>("plan_craft", {
          target,
          quantity,
        });
        recordPlanCraft(plan, options.journal);
        return ok(plan);
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "plan_session",
    {
      title: "Plan session for a goal",
      description:
        "Match a free-text goal against active objectives and known craftable schemas, composing status alerts, goal state (have/missing/producible), ordered next steps, and safety notes (heat, fuel hours, cargo space). Never fabricates a plan when unmatched.",
      inputSchema: {
        goal: z.string(),
      },
      annotations: readOnly,
    },
    async ({ goal }: { goal: string }) => {
      try {
        const plan = await composeSessionPlan(bridge, goal);
        recordPlanSession(plan, options.journal);
        return ok(plan);
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "safe_to_log_off",
    {
      title: "Check if safe to log off",
      description:
        "Assess pre-logoff safety for a planned offline duration (default 8 hours) across displacement shield fuel endurance (estimate from fuel_minutes_left), heat trend risk, hull integrity, and cargo at risk. Returns verdict (safe | risky | unsafe), reasons, and an actionable checklist without claiming certainty telemetry cannot support.",
      inputSchema: {
        offline_hours: z.number().positive().default(8),
      },
      annotations: readOnly,
    },
    async ({ offline_hours }: { offline_hours: number }) => {
      try {
        return ok(await composeSafeToLogOff(bridge, offline_hours));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "advise",
    {
      title: "Get ranked next actions",
      description:
        "Deterministic read-only rules engine composing get_status, safe_to_log_off, get_objectives, optional plan_session(goal), and opt-in local journal alert patterns into ranked actions (critical alerts first, log-off risk, recurring risk patterns, crafting opportunities, objective next steps). Every action traces directly to returned data.",
      inputSchema: {
        goal: z.string().optional(),
      },
      annotations: readOnly,
    },
    async ({ goal }: { goal?: string }) => {
      try {
        return ok(
          await composeAdvice(bridge, goal, { journal: options.journal }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "compare_materials",
    {
      title: "Compare materials by property",
      description:
        "Compare a Digital Chemistry property across cargo stacks (capped show_info fan-out) and optionally nearby analyzed rocks (get_rock_analysis bands). Ranks verified cargo values ahead of uncertain rock SNR bands and always labels bands as uncertain.",
      inputSchema: {
        property: z.string().min(1),
        candidates: z.array(z.string()).optional(),
      },
      annotations: readOnly,
    },
    async ({
      property,
      candidates,
    }: {
      property: string;
      candidates?: string[];
    }) => {
      try {
        return ok(await composeCompareMaterials(bridge, property, candidates));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "plan_route",
    {
      title: "Plan read-only local route",
      description:
        "Read-only local navigation advisor composing system scan landmarks/sites with ship fuel, heat, and Torch/Cast module readiness. Reports destination match or closest local matches, distance_km (or null honestly), fuel estimate labeled estimate, hazards, and checklist with zero coordinates.",
      inputSchema: {
        destination: z.string().min(1),
      },
      annotations: readOnly,
    },
    async ({ destination }: { destination: string }) => {
      try {
        return ok(await composeRoutePlan(bridge, destination));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "get_briefing",
    {
      title: "Get 30-second daily briefing",
      description:
        "One-call daily briefing composing advise, active objectives, near-miss crafting schemas (fuel excluded), 7-day local journal history trends, and anomaly detection into a compact structured summary an AI can narrate in 30 seconds.",
      inputSchema: {
        goal: z.string().optional(),
        offline_hours: z.number().positive().default(8),
      },
      annotations: readOnly,
    },
    async ({
      goal,
      offline_hours,
    }: {
      goal?: string;
      offline_hours: number;
    }) => {
      try {
        return ok(
          await composeBriefing(bridge, {
            goal,
            offlineHours: offline_hours,
            journal: options.journal,
          }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "track_goals",
    {
      title: "Track and list local pilot goals",
      description:
        "Read-only goal tracker over the opt-in local journal (MUADDIB_JOURNAL=1). With goal: records intent locally when journal is enabled (or returns not_recorded with explanation when off). Without goal: lists tracked goals with first_seen, last_seen, days_active, and live related_objective state without fabricating progress.",
      inputSchema: {
        goal: z.string().optional(),
      },
      annotations: readOnly,
    },
    async ({ goal }: { goal?: string }) => {
      try {
        return ok(
          await composeTrackGoals(bridge, goal, { journal: options.journal }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );
}
