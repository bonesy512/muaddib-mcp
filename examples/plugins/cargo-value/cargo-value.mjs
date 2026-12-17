/**
 * Muad'Dib Example Plugin: cargo-value
 *
 * Conformance-safe read-only plugin using ONLY allowlisted `list_cargo` and
 * capped `show_info({ item_id })` calls through `ctx.callDownstream`.
 * Strictly separates `is_fuel: true` stacks so fuel is never ranked for offload
 * or crafting consumption, and never fabricates market prices.
 * Registers as `plugin_cargo_value_summary` when MUADDIB_PLUGINS=1.
 */

const HARD_STACK_CAP = 25;

function round2(value) {
  return Math.round(value * 100) / 100;
}

export default {
  name: "cargo_value",
  tools: [
    {
      name: "summary",
      description:
        "Rank non-fuel cargo stacks by observed Digital Chemistry property richness (capped show_info fan-out, fuel stacks excluded and counted separately; never invents market prices).",
      inputSchema: {
        property_filter: {
          type: "string",
          optional: true,
          description: "Optional Digital Chemistry property name to filter by (case-insensitive).",
        },
        max_stacks: {
          type: "integer",
          optional: true,
          description: "Maximum non-fuel stacks to inspect with show_info (default: 15, max: 25).",
        },
      },
      async handler(ctx, args) {
        const filter =
          typeof args?.property_filter === "string" && args.property_filter.trim()
            ? args.property_filter.trim().toLowerCase()
            : null;
        const maxStacks =
          typeof args?.max_stacks === "number" &&
          Number.isInteger(args.max_stacks) &&
          args.max_stacks > 0
            ? Math.min(args.max_stacks, HARD_STACK_CAP)
            : 15;

        const cargo = await ctx.callDownstream("list_cargo");
        const items = Array.isArray(cargo?.items) ? cargo.items : [];

        const fuelStacks = items.filter((i) => i?.is_fuel === true);
        const nonFuelStacks = items.filter((i) => i?.is_fuel !== true);
        const truncated = nonFuelStacks.length > maxStacks;
        const inspectSlice = nonFuelStacks.slice(0, maxStacks);

        const ranked = [];
        for (const stack of inspectSlice) {
          let props = [];
          if (stack?.item_id !== undefined && stack?.item_id !== null) {
            try {
              const info = await ctx.callDownstream("show_info", {
                item_id: stack.item_id,
              });
              if (Array.isArray(info?.properties)) {
                props = info.properties
                  .filter(
                    (p) =>
                      p &&
                      typeof p.name === "string" &&
                      typeof p.value === "number" &&
                      Number.isFinite(p.value),
                  )
                  .map((p) => ({ name: p.name, value: p.value }));
              }
            } catch {
              // Ignore per-stack show_info misses without failing the summary.
            }
          }

          if (filter && !props.some((p) => p.name.toLowerCase() === filter)) {
            continue;
          }

          const relevantProps = filter
            ? props.filter((p) => p.name.toLowerCase() === filter)
            : props;
          const propertyScorePerUnit = relevantProps.reduce(
            (sum, p) => sum + Math.max(0, p.value),
            0,
          );
          const qty =
            typeof stack?.quantity === "number" && Number.isFinite(stack.quantity)
              ? stack.quantity
              : 0;
          const totalChemistryScore = round2(propertyScorePerUnit * qty);

          ranked.push({
            name: String(stack?.type_name ?? "Unknown item"),
            quantity: qty,
            unit: String(stack?.unit ?? "units"),
            property_count: relevantProps.length,
            properties: relevantProps,
            chemistry_score: totalChemistryScore,
            is_fuel: false,
          });
        }

        ranked.sort(
          (a, b) =>
            b.chemistry_score - a.chemistry_score ||
            b.property_count - a.property_count ||
            a.name.localeCompare(b.name),
        );

        return ctx.stripForbiddenFields({
          property_filter: filter,
          non_fuel_stacks_inspected: inspectSlice.length,
          fuel_stacks_excluded: fuelStacks.length,
          truncated,
          valuation_source: "estimate",
          valuation_note:
            "Ranked strictly by observed Digital Chemistry property_value * quantity (no market prices invented). Fuel stacks (is_fuel: true) are excluded.",
          ranked_stacks: ranked,
        });
      },
    },
  ],
};
