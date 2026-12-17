/**
 * Muad'Dib Example Plugin: fuel-margin
 *
 * Conformance-safe read-only plugin using ONLY allowlisted observe commands
 * (`get_vitals`, `get_temperature`) through `ctx.callDownstream`.
 * Registers as `plugin_fuel_margin_check` when MUADDIB_PLUGINS=1.
 */

function round1(value) {
  return Math.round(value * 10) / 10;
}

export default {
  name: "fuel_margin",
  tools: [
    {
      name: "check",
      description:
        "Compute Fuel Bay fill percentage, estimated runway hours (labeled estimate), and margin against a target hour threshold alongside ship heat state.",
      inputSchema: {
        target_hours: {
          type: "number",
          optional: true,
          description: "Target fuel runway in hours (default: 4).",
        },
      },
      async handler(ctx, args) {
        const targetHours =
          typeof args?.target_hours === "number" &&
          Number.isFinite(args.target_hours) &&
          args.target_hours > 0
            ? args.target_hours
            : 4;

        const [vitals, temperature] = await Promise.all([
          ctx.callDownstream("get_vitals"),
          ctx.callDownstream("get_temperature").catch(() => null),
        ]);

        const fuel = typeof vitals?.fuel === "number" ? vitals.fuel : null;
        const capacity =
          typeof vitals?.fuel_capacity === "number"
            ? vitals.fuel_capacity
            : null;
        const minsLeft =
          typeof vitals?.fuel_minutes_left === "number"
            ? vitals.fuel_minutes_left
            : null;
        const burnRate =
          typeof vitals?.fuel_burn_per_minute === "number"
            ? vitals.fuel_burn_per_minute
            : null;

        const fillPercent =
          fuel !== null && capacity !== null && capacity > 0
            ? round1((fuel / capacity) * 100)
            : null;
        const estimatedHours =
          minsLeft !== null ? round1(minsLeft / 60) : null;
        const marginHours =
          estimatedHours !== null ? round1(estimatedHours - targetHours) : null;

        const status =
          estimatedHours === null
            ? "unknown"
            : estimatedHours < 0.5
              ? "critical"
              : estimatedHours < targetHours
                ? "below_target"
                : "healthy";

        return ctx.stripForbiddenFields({
          target_hours: targetHours,
          status,
          fuel_fill_percent: fillPercent,
          burn_rate_per_min: burnRate !== null ? round1(burnRate) : null,
          estimated_hours_remaining: estimatedHours,
          margin_hours: marginHours,
          source: estimatedHours !== null ? "estimate" : "unknown",
          temperature_state:
            typeof temperature?.state === "string" ? temperature.state : null,
          estimate_note:
            "Runway hours are estimated from get_vitals.fuel_minutes_left at the current burn rate; module changes or warping alter actual burn.",
        });
      },
    },
  ],
};
