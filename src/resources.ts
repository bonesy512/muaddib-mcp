import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ACTIONS_ENABLED_ENV,
  ACTION_ALLOWLIST,
  ALLOWED_V2_ACTION_SCOPES,
  type ActionsGateOptions,
  FORBIDDEN_V2_SCOPES,
  PERMANENTLY_BANNED_TOOLS,
  isActionsEnabled,
  resolveActionProgramName,
} from "./actions-downstream.js";
import { BridgeError, type Bridge, stripForbiddenFields } from "./bridge.js";
import {
  DOWNSTREAM_ALLOWLIST,
  MUADDIB_PROGRAM_ENV,
  resolveProgramName,
} from "./downstream.js";
import {
  JOURNAL_ENV_VAR,
  type JournalOptions,
  isJournalEnabled,
} from "./journal.js";
import {
  PLUGINS_ENV_VAR,
  type PluginLoadOptions,
  isPluginsEnabled,
} from "./plugin.js";
import { PROMPT_NAMES } from "./prompts.js";
import { composeStatus } from "./status.js";

/**
 * Muad'Dib v0.4 read-only MCP resources:
 * - muaddib://status  — live sanitized get_status JSON
 * - muaddib://tools   — static read-only catalog of tools, prompts, resources, and allowlist
 * - muaddib://safety  — static trust model, sanitization, and opt-in journal policy
 */

export const RESOURCE_URIS = [
  "muaddib://status",
  "muaddib://tools",
  "muaddib://safety",
] as const;

export interface RegisterResourcesOptions {
  journal?: JournalOptions;
  plugins?: PluginLoadOptions;
  actions?: ActionsGateOptions;
}

export const TOOL_CATALOG = [
  {
    name: "get_ship_state",
    title: "Get ship state",
    read_only: true,
    description:
      "Current ship state: hull integrity, fuel level and burn rate, cargo hold usage, fitted modules and power draw, displacement shield status, plus live powergrid, temperature, sections, and stats.",
    arguments: {},
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
    ],
  },
  {
    name: "get_system_scan",
    title: "Get system scan",
    read_only: true,
    description:
      "Known celestial bodies and optional sites in the current system with distances in km. Excludes other players, ships, player structures, and beacons.",
    arguments: { include_sites: "boolean (default: true)" },
    composes_downstream: ["list_landmarks", "get_map_info", "list_sites"],
  },
  {
    name: "get_inventory",
    title: "Get inventory",
    read_only: true,
    description:
      "Cargo hold contents with quantities and Digital Chemistry properties (100-stack fan-out cap with truncated flag) and optional client-side property_filter.",
    arguments: { property_filter: "string (optional)" },
    composes_downstream: ["list_cargo", "show_info"],
  },
  {
    name: "get_schemas",
    title: "Get craftable schemas",
    read_only: true,
    description:
      "Craftable and max_missing near-miss schemas across ship facilities with 1-level producible chain notes and target filter. Fuel stacks strictly excluded.",
    arguments: {
      target: "string (optional)",
      max_missing: "integer >= 0 (default: 0)",
    },
    composes_downstream: [
      "list_industry",
      "list_recipes",
      "list_cargo",
      "preview_recipe",
    ],
  },
  {
    name: "get_objectives",
    title: "Get objectives",
    read_only: true,
    description:
      "Active objectives with step-by-step progress (label and done), omitting HUD markers and spatial coordinates.",
    arguments: {},
    composes_downstream: ["list_objectives"],
  },
  {
    name: "analyze_material",
    title: "Analyze material",
    read_only: true,
    description:
      "Material composition of a targeted rock (numeric target ID) with raw low/high uncertainty bands or a hold item (by name) with Digital Chemistry properties and online Processor yields.",
    arguments: { target: "string (required)" },
    composes_downstream: [
      "get_rock_analysis",
      "list_cargo",
      "show_info",
      "list_industry",
      "list_recipes",
      "preview_recipe",
    ],
  },
  {
    name: "get_status",
    title: "Get ship and mission status briefing",
    read_only: true,
    description:
      "Combined briefing composing ship state, top objectives, and near-miss schemas (max_missing: 2) with deterministic in-code alerts.",
    arguments: {},
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_objectives",
      "list_industry",
      "list_cargo",
      "list_recipes",
      "preview_recipe",
    ],
  },
  {
    name: "plan_craft",
    title: "Plan multi-step craft",
    read_only: true,
    description:
      "Cycle-safe multi-step crafting planner (up to depth 4) across ship facilities returning ordered steps, non-fuel raw shopping list, total time, alternatives, and explicit blockers without inventing yields.",
    arguments: {
      target: "string (required)",
      quantity: "integer >= 1 (default: 1)",
    },
    composes_downstream: [
      "list_industry",
      "list_recipes",
      "list_cargo",
      "preview_recipe",
    ],
  },
  {
    name: "plan_session",
    title: "Plan session for a goal",
    read_only: true,
    description:
      "Matches a free-text goal against active objectives and known schemas, composing alerts, goal state, ordered next steps, and safety notes (returns closest_matches without fabricating when unmatched).",
    arguments: { goal: "string (required)" },
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_objectives",
      "list_industry",
      "list_cargo",
      "list_recipes",
      "preview_recipe",
    ],
  },
  {
    name: "safe_to_log_off",
    title: "Check if safe to log off",
    read_only: true,
    description:
      "Pre-logoff safety evaluation across displacement shield fuel endurance (estimate from fuel_minutes_left vs offline_hours), heat trend risk, hull integrity, and cargo at risk, returning verdict (safe | risky | unsafe), reasons, and checklist.",
    arguments: { offline_hours: "number > 0 (default: 8)" },
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_cargo",
    ],
  },
  {
    name: "advise",
    title: "Get ranked next actions",
    read_only: true,
    description:
      "Deterministic ranked next actions composing get_status, safe_to_log_off, get_objectives, optional plan_session(goal), and opt-in local journal recurring watch_alert patterns.",
    arguments: { goal: "string (optional)" },
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_objectives",
      "list_industry",
      "list_cargo",
      "list_recipes",
      "preview_recipe",
    ],
  },
  {
    name: "compare_materials",
    title: "Compare materials by property",
    read_only: true,
    description:
      "Compare a Digital Chemistry property across cargo stacks and optionally analyzed rock targets, ranking exact cargo values ahead of uncertain rock SNR bands.",
    arguments: {
      property: "string (required)",
      candidates: "string[] (optional item names or numeric rock target IDs)",
    },
    composes_downstream: [
      "list_cargo",
      "show_info",
      "list_targets",
      "get_rock_analysis",
    ],
  },
  {
    name: "plan_route",
    title: "Plan read-only local route",
    read_only: true,
    description:
      "Read-only local system navigation advisor reporting destination match or closest matches, distance_km (or null honestly), Torch/Cast readiness, fuel estimate, hazards, and checklist with zero coordinates.",
    arguments: { destination: "string (required)" },
    composes_downstream: [
      "list_landmarks",
      "get_map_info",
      "list_sites",
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
    ],
  },
  {
    name: "get_briefing",
    title: "Get 30-second daily briefing",
    read_only: true,
    description:
      "One-call daily briefing composing advise, active objectives, near-miss crafting schemas (fuel excluded), 7-day local journal trends, and anomaly detection into a concise 30-second narratable summary.",
    arguments: {
      goal: "string (optional)",
      offline_hours: "number > 0 (default: 8)",
    },
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_objectives",
      "list_industry",
      "list_cargo",
      "list_recipes",
      "preview_recipe",
    ],
  },
  {
    name: "track_goals",
    title: "Track and list local pilot goals",
    read_only: true,
    description:
      "Records goal intent to the opt-in local journal (or returns not_recorded when journal is off) and lists tracked goals with first_seen, last_seen, days_active, and live related_objective state without fabricating progress.",
    arguments: {
      goal: "string (optional — omit to list tracked goals)",
    },
    composes_downstream: ["list_objectives"],
  },
  {
    name: "risk_forecast",
    title: "Forecast session risk",
    read_only: true,
    description:
      "Deterministic 0-100 session risk score (low/moderate/high/critical) with what_kills_you_first ranking, time-to-critical estimates, mitigations, missing telemetry disclosure, and confidence.",
    arguments: {},
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_targets",
    ],
  },
  {
    name: "loot_triage",
    title: "Rank cargo value density and triage overflow",
    read_only: true,
    description:
      "Suggestion-only (executed: false always) cargo value-density ranker per m3 with lowest-density non-fuel jettison candidates when cargo exceeds threshold (fuel stacks strictly protected).",
    arguments: {
      cargo_threshold_percent: "number 0<x<=100 (default: 85)",
    },
    composes_downstream: [
      "get_vitals",
      "list_cargo",
      "show_info",
      "list_objectives",
      "list_industry",
      "list_recipes",
    ],
  },
  {
    name: "recipe_roi",
    title: "Rank crafting schemas by ROI",
    read_only: true,
    description:
      "Ranks craftable and near-miss schemas by objective relevance and downstream recipe usage vs input scarcity (non-fuel cargo only), returning top_n with score breakdowns.",
    arguments: {
      top_n: "integer 1..25 (default: 5)",
      max_missing: "integer >= 0 (default: 2)",
    },
    composes_downstream: [
      "list_industry",
      "list_recipes",
      "list_cargo",
      "list_objectives",
      "show_info",
    ],
  },
  {
    name: "return_trip",
    title: "Check if one more run is safe",
    read_only: true,
    description:
      "Read-only go / caution / return_now verdict (can_i_make_one_more_run) evaluating fuel hours, cargo headroom, shield endurance estimate, heat, hull, and hostile presence with margins and checklist.",
    arguments: {
      run_minutes: "number > 0 (default: 30)",
      expected_cargo_m3: "number >= 0 (default: 10)",
      offline_hours: "number > 0 (default: 8)",
    },
    composes_downstream: [
      "get_vitals",
      "list_modules",
      "get_ship_stats",
      "list_sections",
      "get_temperature",
      "list_cargo",
      "list_targets",
    ],
  },
] as const;

function jsonResourceResult(uri: URL, payload: unknown) {
  const sanitized = stripForbiddenFields(payload);
  return {
    contents: [
      {
        uri: uri.toString(),
        mimeType: "application/json",
        text: JSON.stringify(sanitized, null, 2),
      },
    ],
  };
}

export function registerResources(
  server: McpServer,
  bridge: Bridge,
  options: RegisterResourcesOptions = {},
): void {
  server.registerResource(
    "status",
    "muaddib://status",
    {
      title: "Live ship and mission status",
      description:
        "Live sanitized get_status JSON briefing (in-code alerts, ship summary, top objectives, near-miss schemas).",
      mimeType: "application/json",
    },
    async (uri) => {
      try {
        const briefing = await composeStatus(bridge);
        return jsonResourceResult(uri, briefing);
      } catch (e) {
        const code = e instanceof BridgeError ? e.code : "capability_unavailable";
        const message = e instanceof Error ? e.message : String(e);
        return jsonResourceResult(uri, {
          error: { code, message, retryable: false },
        });
      }
    },
  );

  server.registerResource(
    "tools",
    "muaddib://tools",
    {
      title: "Muad'Dib tool catalog",
      description:
        "Read-only catalog of all 19 Muad'Dib tools, 4 prompts, 3 resources, and the 19-tool observe allowlist.",
      mimeType: "application/json",
    },
    async (uri) =>
      jsonResourceResult(uri, {
        server: "Muad'Dib (muaddib-mcp)",
        tagline: "It sees. It warns. It never flies your ship.",
        read_only: true,
        tool_count: TOOL_CATALOG.length,
        tools: TOOL_CATALOG,
        prompts: [...PROMPT_NAMES],
        resources: [...RESOURCE_URIS],
        downstream_allowlist_count: DOWNSTREAM_ALLOWLIST.length,
        downstream_allowlist: [...DOWNSTREAM_ALLOWLIST],
      }),
  );

  server.registerResource(
    "safety",
    "muaddib://safety",
    {
      title: "Muad'Dib trust model and safety boundaries",
      description:
        "Summary of Muad'Dib's local-only, observe-only trust boundary, allowlist enforcement, sanitization, and opt-in journal policy.",
      mimeType: "application/json",
    },
    async (uri) =>
      jsonResourceResult(uri, {
        name: "Muad'Dib (muaddib-mcp)",
        tagline: "It sees. It warns. It never flies your ship.",
        local_only: true,
        read_only: true,
        no_gateway: true,
        no_telemetry: true,
        no_payment_rails_or_wallet_keys: true,
        pairing: {
          program: resolveProgramName(),
          program_env_override: MUADDIB_PROGRAM_ENV,
          required_scope: "observe",
          revocable_in_game: true,
        },
        downstream_allowlist: {
          count: DOWNSTREAM_ALLOWLIST.length,
          tools: [...DOWNSTREAM_ALLOWLIST],
          blocked_categories: [
            "All action and destructive scopes (nav, ship, cargo, industry, character, build, combat, fleet, social, wallet, ui, player)",
            "UI and tutorial mutators inside observe (answer_prompt, dismiss_keeper_message, restart_tutorial, skip_objective, skip_tutorial)",
            "Window-opening commands inside observe (get_trader, list_container)",
            "Wallet, chain, and identity tools inside observe (get_wallet, get_chain_account, get_character_sheet, list_characters)",
            "Other-player and spatial surveillance tools inside observe (list_ships, list_nearby, list_overview, list_beacons, list_visible_structures, list_markers, official get_ship_state)",
            "Built-in pilot automation (pilot_task, pilot_task_status, pilot_task_stop)",
          ],
        },
        sanitization: {
          stripped_fields: [
            "ship_name",
            "player_name / character_name / character_id / pilot_name / owner",
            "position / coords / coordinates / velocity / x / y / z / bearing / azimuth / elevation",
            "marker / markers",
          ],
          excluded_entities: [
            "other players",
            "ships",
            "player structures / stations / docking ports / smart gates / refuges / cairns",
            "beacons",
          ],
        },
        planning_guarantees: {
          fuel_never_an_ingredient: true,
          never_invent_yields_or_scans: true,
          retryable_errors: false,
          session_latch_on_deny_and_kill_switch: true,
        },
        local_journal: {
          opt_in_env: `${JOURNAL_ENV_VAR}=1`,
          default_enabled: false,
          currently_enabled: isJournalEnabled(options.journal),
          file_location: "~/.muaddib/journal.jsonl",
          local_disk_only: true,
          never_records: [
            "coordinates / positions",
            "character_name / player identity / ship_name",
            "other-player data",
          ],
        },
        plugins: {
          opt_in_env: `${PLUGINS_ENV_VAR}=1`,
          default_enabled: false,
          currently_enabled: isPluginsEnabled(options.plugins),
          directory: "~/.muaddib/plugins/",
          tool_prefix: "plugin_<name>_<tool>",
          forced_read_only_annotations: true,
          allowlist_enforced_in_ctx: true,
          cannot_expand_allowlist_or_read_pairing_keys: true,
          per_plugin_error_isolation: true,
        },
        v2_actions: {
          opt_in_env: `${ACTIONS_ENABLED_ENV}=1`,
          default_enabled: false,
          currently_enabled: isActionsEnabled(options.actions),
          separate_program: resolveActionProgramName(),
          allowed_scopes: [...ALLOWED_V2_ACTION_SCOPES],
          forbidden_scopes: [...FORBIDDEN_V2_SCOPES],
          action_allowlist: [...ACTION_ALLOWLIST],
          permanently_banned: [...PERMANENTLY_BANNED_TOOLS],
          confirmation_gate:
            "Every v2 action tool defaults to dry-run preview and requires explicit confirm: true to execute.",
          mine_execution:
            "preview-only in v2 (beam-collision and turret-heat stops cannot be observed inside the 19-tool read-only allowlist).",
        },
      }),
  );
}
