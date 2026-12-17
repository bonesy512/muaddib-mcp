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
import { composeReturnTrip } from "./return-trip.js";
import { composeRiskForecast } from "./risk.js";
import { composeRecipeRoi } from "./roi.js";
import { composeRoutePlan } from "./route.js";
import { composeStatus } from "./status.js";
import { composeLootTriage } from "./triage.js";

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
 * the read-only 19-tool surface completely untouched.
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
        "V2 opt-in crafting tool (requires MUADDIB_ACTIONS=1 and separate muaddib-actions industry pairing). Accepts quantity or explicit runs (e.g. quantity: 23 / runs: 23). Defaults to dry-run preview (confirm: false) showing scaled runs, inputs, expected outputs, total time, fuel impact, and safety stops. Pass confirm: true to execute in one multi-run start_job when supported or fall back to sequential jobs with progress reports and safety polling between runs. Fuel stacks are never consumed.",
      inputSchema: {
        target: z.string().min(1),
        quantity: z.number().int().min(1).optional(),
        runs: z.number().int().min(1).optional(),
        confirm: z.boolean().default(false),
      },
      annotations: actionAnnotations,
    },
    async (
      {
        target,
        quantity,
        runs,
        confirm,
      }: {
        target: string;
        quantity?: number;
        runs?: number;
        confirm: boolean;
      },
      extra?: {
        _meta?: { progressToken?: string | number };
        sendNotification?: (notification: Record<string, unknown>) => Promise<void>;
      },
    ) => {
      try {
        const progressToken = extra?._meta?.progressToken;
        const sendNotification = extra?.sendNotification;
        const execOptions: ActionExecutionOptions = {
          ...options,
          onProgress: (report) => {
            options.onProgress?.(report);
            if (progressToken !== undefined && typeof sendNotification === "function") {
              void sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: report.runs_completed,
                  total: report.runs_total,
                  message: report.message,
                },
              }).catch(() => {});
            }
          },
          onKeepalive: (ev) => {
            options.onKeepalive?.(ev);
            if (progressToken !== undefined && typeof sendNotification === "function") {
              void sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: ev.runs_done,
                  total: ev.runs_total,
                  message: ev.message,
                },
              }).catch(() => {});
            }
          },
        };
        return ok(
          await runCraftAction(
            readBridge,
            actionCaller,
            {
              target,
              quantity: quantity ?? runs ?? 1,
              ...(runs !== undefined ? { runs } : {}),
              confirm,
            },
            execOptions,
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
        "Build a cycle-safe, multi-step crafting plan (up to depth 4) for a target item and quantity or explicit runs across ship facilities, scaling inputs, outputs, and total time, subtracting non-fuel cargo (fuel never counted), and reporting ordered steps, raw shopping list, alternatives, and blockers.",
      inputSchema: {
        target: z.string(),
        quantity: z.number().int().min(1).optional(),
        runs: z.number().int().min(1).optional(),
      },
      annotations: readOnly,
    },
    async ({
      target,
      quantity,
      runs,
    }: {
      target: string;
      quantity?: number;
      runs?: number;
    }) => {
      try {
        const plan = await bridge.request<CraftPlan>("plan_craft", {
          target,
          quantity: quantity ?? runs ?? 1,
          ...(runs !== undefined ? { runs } : {}),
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

  server.registerTool(
    "risk_forecast",
    {
      title: "Forecast session risk",
      description:
        "Deterministic 0-100 session risk score (low/moderate/high/critical) combining hostile targets, heat, fuel hours, hull integrity, cargo fill, and opt-in 7-day journal trends into a ranked what_kills_you_first list with time-to-critical estimates, mitigations, missing telemetry disclosure, and confidence.",
      inputSchema: {},
      annotations: readOnly,
    },
    async () => {
      try {
        return ok(
          await composeRiskForecast(bridge, { journal: options.journal }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "loot_triage",
    {
      title: "Rank cargo value density and triage overflow",
      description:
        "Suggestion-only (executed: false always) cargo ranker ordering non-fuel stacks by value density per m3 (Digital Chemistry richness, objective relevance, recipe scarcity). When cargo exceeds cargo_threshold_percent (default 85), suggests lowest-density non-fuel jettison candidates with freed volume. Fuel stacks are never suggested.",
      inputSchema: {
        cargo_threshold_percent: z.number().positive().max(100).default(85),
      },
      annotations: readOnly,
    },
    async ({ cargo_threshold_percent }: { cargo_threshold_percent: number }) => {
      try {
        return ok(await composeLootTriage(bridge, cargo_threshold_percent));
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "recipe_roi",
    {
      title: "Rank crafting schemas by ROI",
      description:
        "Rank craftable and near-miss schemas by value (objective relevance, downstream recipe usage count) divided by input scarcity (missing count, rare/trait properties) using non-fuel cargo only. Returns top_n with score breakdown and near-miss flags.",
      inputSchema: {
        top_n: z.number().int().min(1).max(25).default(5),
        max_missing: z.number().int().min(0).default(2),
      },
      annotations: readOnly,
    },
    async ({
      top_n,
      max_missing,
    }: {
      top_n: number;
      max_missing: number;
    }) => {
      try {
        return ok(
          await composeRecipeRoi(bridge, {
            topN: top_n,
            maxMissing: max_missing,
          }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );

  server.registerTool(
    "return_trip",
    {
      title: "Check if one more run is safe",
      description:
        "Read-only go / caution / return_now verdict (can_i_make_one_more_run) evaluating fuel hours, cargo headroom, shield endurance estimate, heat state, hull integrity, and hostile presence with explicit margins, assumptions labeled estimate, missing telemetry, and a checklist.",
      inputSchema: {
        run_minutes: z.number().positive().default(30),
        expected_cargo_m3: z.number().min(0).default(10),
        offline_hours: z.number().positive().default(8),
      },
      annotations: readOnly,
    },
    async ({
      run_minutes,
      expected_cargo_m3,
      offline_hours,
    }: {
      run_minutes: number;
      expected_cargo_m3: number;
      offline_hours: number;
    }) => {
      try {
        return ok(
          await composeReturnTrip(bridge, {
            runMinutes: run_minutes,
            expectedCargoM3: expected_cargo_m3,
            offlineHours: offline_hours,
          }),
        );
      } catch (e) {
        return err(e);
      }
    },
  );
}
