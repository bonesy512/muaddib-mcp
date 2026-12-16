import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Muad'Dib v0.4 read-only MCP prompts.
 * Every prompt returns a templated user message instructing the AI which
 * Muad'Dib read-only tools to call and how to answer (alerts first, never
 * invent yields or telemetry, fuel is never an ingredient).
 */

export const PROMPT_NAMES = [
  "morning-briefing",
  "safe-to-log-off",
  "crafting-plan",
  "material-hunt",
] as const;

function parsePositiveIntOrDefault(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "morning-briefing",
    {
      title: "Morning briefing",
      description:
        "Read-only ship, mission, and crafting briefing with ranked next actions and alerts first.",
    },
    () => ({
      description:
        "Muad'Dib morning briefing workflow using advise and get_status.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Give me a concise EVE Frontier morning briefing using Muad'Dib's read-only tools.",
              "",
              "Tools to call:",
              "1. Call `advise` to get deterministic ranked next actions (critical alerts, log-off risk, journal recurring patterns if enabled, crafting opportunities, and active objective next steps).",
              "2. Call `get_status` for full ship summary metrics (hull, fuel hours, cargo space, displacement shield, modules) and near-miss schema details.",
              "3. Optionally call `get_system_scan` with `{ include_sites: true }` only if you need local celestial context.",
              "",
              "How to answer:",
              "- Put critical `alerts` and top-ranked `actions` FIRST (heat over threshold, fuel under 30 min, hull under 50%, then warnings and log-off risks). Cite each action's `why` datum directly.",
              "- Summarize hull integrity, fuel runway in hours, cargo fill and free m³, displacement shield status, and powered vs offline modules.",
              "- Highlight near-miss crafting opportunities (1–2 missing inputs) and active objective next steps.",
              "",
              "Non-negotiable rules:",
              "- Never invent game facts, yields, telemetry, or missing values—report nulls or `estimate` labels honestly.",
              "- Fuel (`is_fuel: true`) is never an ingredient in crafting or refining suggestions.",
              "- Muad'Dib is strictly read-only and never flies the ship or executes game actions.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "safe-to-log-off",
    {
      title: "Safe to log off check",
      description:
        "Pre-logoff read-only safety check covering alerts, displacement shield, heat, hull, and fuel runway.",
      argsSchema: {
        offline_hours: z
          .string()
          .optional()
          .describe(
            "Optional planned hours offline to compare against fuel and displacement shield runway.",
          ),
      },
    },
    (args) => {
      const offlineHoursRaw = args?.offline_hours?.trim();
      const parsedHours = offlineHoursRaw ? Number(offlineHoursRaw) : NaN;
      const effectiveHours =
        Number.isFinite(parsedHours) && parsedHours > 0 ? parsedHours : 8;
      const durationClause = offlineHoursRaw
        ? `Compare displacement shield and fuel endurance explicitly against my planned ${offlineHoursRaw} hour(s) offline.`
        : "Use the default 8-hour offline window and report displacement shield fuel endurance in hours so I can judge how long I can safely stay offline.";

      return {
        description:
          "Muad'Dib pre-logoff safety checklist using safe_to_log_off and get_status.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                "Check whether my ship is safe to log off using Muad'Dib's read-only tools.",
                "",
                "Tools to call:",
                `1. Call \`safe_to_log_off\` with \`{ "offline_hours": ${effectiveHours} }\` to compute the verdict (\`safe\` | \`risky\` | \`unsafe\`), displacement shield endurance estimate, heat trend risk, hull state, cargo at risk, and checklist.`,
                "2. Call `get_status` to check deterministic in-code alerts alongside overall ship state.",
                "",
                "How to answer:",
                "- Lead with the `verdict` and any active `alerts` FIRST (overheat, low fuel, low hull, cargo nearly full).",
                `- Present \`reasons\` and the concrete \`checklist\` (raise shield, move away from star, refuel, or dock). ${durationClause}`,
                "- Summarize cargo at risk (non-fuel stacks) and include the `uncertainty_note` honestly.",
                "",
                "Non-negotiable rules:",
                "- Never invent yields, shield duration, or telemetry when a field is `null` or `unknown`; always preserve the `estimate` label on fuel endurance.",
                "- Never claim certainty the telemetry does not support (Muad'Dib cannot see other players or predict future hazards).",
                "- Fuel (`is_fuel: true`) is never an ingredient.",
                "- Muad'Dib is strictly read-only—remind me of manual in-game steps if anything needs toggling; never claim to toggle shields or modules.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "crafting-plan",
    {
      title: "Multi-step crafting plan",
      description:
        "Build a cycle-safe multi-step crafting plan and non-fuel shopping list for a target item or module.",
      argsSchema: {
        target: z
          .string()
          .min(1)
          .describe("Target item or module name to plan, e.g. 'Displacement Shield'."),
        quantity: z
          .string()
          .optional()
          .describe("Optional desired output quantity (positive integer, default '1')."),
      },
    },
    ({ target, quantity }) => {
      const qty = parsePositiveIntOrDefault(quantity, 1);
      return {
        description: `Muad'Dib multi-step crafting plan for ${qty}x ${target}.`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Build a multi-step crafting plan for ${qty}x "${target}" using Muad'Dib's read-only tools.`,
                "",
                "Tools to call:",
                `1. Call \`plan_craft\` with \`{ "target": ${JSON.stringify(target)}, "quantity": ${qty} }\`.`,
                "2. Call `get_status` to check active ship alerts, fuel runway, and free cargo space before gathering.",
                "",
                "How to answer:",
                "- Report active ship `alerts` and any craft `blockers` (`offline_facility`, `unknown_input_shape`, `cycle_detected`, `depth_limit`, `unknown_target`) FIRST.",
                "- If `found` is `false`, list `closest_matches` and stop—never fabricate a crafting plan.",
                "- Otherwise present the selected recipe (and any `alternatives`), the dependency-ordered `steps` (deepest prerequisite first) with facility, runs, and time, the raw `shopping_list` after subtracting non-fuel cargo, and `total_time_seconds`.",
                "",
                "Non-negotiable rules:",
                "- Never invent yields: explicitly preserve `yield_source` (`preview` vs `estimate`) and any `estimate_note`.",
                "- Fuel (`is_fuel: true`) is never an ingredient and is excluded from cargo subtraction.",
                "- Muad'Dib is strictly read-only and never starts or modifies industry jobs.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "material-hunt",
    {
      title: "Material and rock hunt",
      description:
        "Filter cargo by Digital Chemistry property and analyze hold items or targeted rocks.",
      argsSchema: {
        property: z
          .string()
          .optional()
          .describe(
            "Optional Digital Chemistry property name to filter cargo by, e.g. 'entanglement'.",
          ),
        target: z
          .string()
          .optional()
          .describe("Optional hold item name or numeric rock target ID to analyze."),
      },
    },
    (args) => {
      const property = args?.property?.trim();
      const target = args?.target?.trim();

      const inventoryCall = property
        ? `Call \`get_inventory\` with \`{ "property_filter": ${JSON.stringify(property)} }\` to find hold stacks carrying the "${property}" property.`
        : "Call `get_inventory` to inspect current cargo stacks and Digital Chemistry properties.";

      const analyzeCall = target
        ? `Call \`analyze_material\` with \`{ "target": ${JSON.stringify(target)} }\` to inspect properties, rock property bands, or online Processor refining yields.`
        : "Call `analyze_material` on the highest-priority matching hold item (by name) or a targeted rock (by numeric target ID) if one is specified.";

      return {
        description: property
          ? `Muad'Dib material hunt filtering for "${property}".`
          : "Muad'Dib material hunt workflow.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                property
                  ? `Run a read-only material hunt focused on the Digital Chemistry property "${property}" using Muad'Dib.`
                  : "Run a read-only material and rock analysis hunt using Muad'Dib.",
                "",
                "Tools to call:",
                "1. Call `get_status` first to check for ship alerts (heat, low fuel, hull, or cargo over 90% full).",
                `2. ${inventoryCall}`,
                `3. ${analyzeCall}`,
                "4. Optionally call `get_system_scan` with `{ include_sites: true }` to list natural celestial belts and sites in the current system.",
                "",
                "How to answer:",
                "- Report any active ship `alerts` and any inventory `truncated: true` cap (100 stacks) FIRST.",
                "- List matching non-fuel cargo stacks with quantities and Digital Chemistry properties.",
                "- For targeted rocks, report raw `low`/`high` property bands verbatim with their `uncertainty_note`; if `analyzed` is `0`, state clearly that the rock is unscanned.",
                "- For hold items, report Processor refining yields only when returned; if `yields` is `null`, report the `reason` directly.",
                "",
                "Non-negotiable rules:",
                "- Never invent yields, exact rock compositions, or missing Digital Chemistry properties.",
                "- Fuel (`is_fuel: true`) is never an ingredient.",
                "- Muad'Dib is strictly read-only and never mines, refines, or excludes safety boundaries.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
