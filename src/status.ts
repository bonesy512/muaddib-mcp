import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";

export const ALERT_THRESHOLDS = {
  defaultOverheatK: 500,
  fuelMinHours: 2,
  fuelMinMinutes: 120,
  hullMinPercent: 50,
  cargoMaxPercent: 90,
} as const;

export type StatusAlertCode =
  | "overheat"
  | "low_fuel"
  | "low_hull"
  | "cargo_nearly_full";

export interface StatusAlert {
  code: StatusAlertCode;
  severity: "warning" | "critical";
  message: string;
  value: number;
  threshold: number;
}

export interface ShipStateLike {
  hull_percent?: number | null;
  fuel?: {
    current?: number | null;
    capacity?: number | null;
    burn_rate_per_min?: number | null;
    estimated_minutes_remaining?: number | null;
  } | null;
  cargo?: {
    used_m3?: number | null;
    capacity_m3?: number | null;
  } | null;
  modules?: Array<{
    name: string;
    slot?: string;
    powered?: boolean;
    power_draw?: number;
    active?: boolean;
  }>;
  displacement_shield?: {
    fitted?: boolean;
    active?: boolean;
    fuel_hours_remaining?: number | null;
  } | null;
  temperature?: {
    internal_k?: number | null;
    external_k?: number | null;
    overheat_at_k?: number | null;
    state?: string | null;
  } | null;
}

interface ObjectivesLike {
  completed_count?: number;
  total?: number;
  objectives?: Array<{
    title: string;
    done?: boolean;
    steps?: Array<{
      label: string;
      done?: boolean;
    }>;
  }>;
}

interface SchemasLike {
  craftable?: Array<{
    name: string;
    facility?: string;
  }>;
  near_miss?: Array<{
    name: string;
    facility?: string;
    missing?: Array<{
      name: string;
      producible?: boolean;
      produced_by?: {
        recipe: string;
        facility: string;
      };
    }>;
  }>;
}

export interface StatusBriefing {
  alerts: StatusAlert[];
  ship: {
    hull_percent: number | null;
    fuel: {
      current: number;
      capacity: number;
      burn_rate_per_min: number | null;
      estimated_minutes_remaining: number | null;
      estimated_hours_remaining: number | null;
    };
    cargo: {
      used_m3: number;
      capacity_m3: number;
      fill_percent: number | null;
    };
    displacement_shield: {
      fitted: boolean;
      active: boolean;
      fuel_hours_remaining: number | null;
    };
    modules_summary: {
      total: number;
      powered: number;
      offline: number;
    };
    temperature: {
      internal_k: number | null;
      external_k: number | null;
      overheat_at_k: number | null;
      state: string | null;
    } | null;
  };
  top_objectives: Array<{
    title: string;
    done: boolean;
    next_step: string | null;
    steps_done: number;
    steps_total: number;
  }>;
  near_miss_schemas: Array<{
    name: string;
    facility: string;
    missing_count: number;
    missing: Array<{
      name: string;
      producible: boolean;
      produced_by?: {
        recipe: string;
        facility: string;
      };
    }>;
  }>;
  craftable_count: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Deterministic in-code alert computation.
 * Thresholds:
 * - overheat: internal_k > overheat_at_k (or state overheated/critical)
 * - low_fuel: estimated_minutes_remaining < 120 (2 hours), or fuel depleted (current <= 0 with capacity > 0)
 * - low_hull: hull_percent < 50
 * - cargo_nearly_full: cargo fill percentage > 90%
 */
export function computeStatusAlerts(ship: ShipStateLike): StatusAlert[] {
  const alerts: StatusAlert[] = [];

  // 1. Heat over threshold
  const temp = ship.temperature;
  if (temp) {
    const threshold =
      typeof temp.overheat_at_k === "number" && temp.overheat_at_k > 0
        ? temp.overheat_at_k
        : ALERT_THRESHOLDS.defaultOverheatK;
    const internal =
      typeof temp.internal_k === "number" ? temp.internal_k : null;
    const state = (temp.state ?? "").toLowerCase();
    const isOverheated =
      (internal !== null && internal > threshold) ||
      state === "overheated" ||
      state === "critical";

    if (isOverheated) {
      const value = internal !== null ? round1(internal) : threshold;
      const severity =
        state === "critical" || (internal !== null && internal >= 1500)
          ? "critical"
          : "warning";
      alerts.push({
        code: "overheat",
        severity,
        message:
          internal !== null
            ? `Ship temperature ${round1(internal)} K exceeds overheat threshold (${threshold} K).`
            : `Ship temperature state is ${temp.state}.`,
        value,
        threshold,
      });
    }
  }

  // 2. Fuel under 2 hours
  const fuel = ship.fuel;
  if (fuel) {
    const mins =
      typeof fuel.estimated_minutes_remaining === "number" &&
      Number.isFinite(fuel.estimated_minutes_remaining)
        ? fuel.estimated_minutes_remaining
        : null;
    const current = typeof fuel.current === "number" ? fuel.current : null;
    const capacity = typeof fuel.capacity === "number" ? fuel.capacity : null;

    if (mins !== null && mins < ALERT_THRESHOLDS.fuelMinMinutes) {
      const hours = round1(mins / 60);
      alerts.push({
        code: "low_fuel",
        severity: mins < 30 ? "critical" : "warning",
        message: `Estimated fuel remaining is ${hours} h (${Math.round(mins)} min), under the ${ALERT_THRESHOLDS.fuelMinHours} h threshold.`,
        value: hours,
        threshold: ALERT_THRESHOLDS.fuelMinHours,
      });
    } else if (
      mins === null &&
      current !== null &&
      capacity !== null &&
      capacity > 0 &&
      current <= 0
    ) {
      alerts.push({
        code: "low_fuel",
        severity: "critical",
        message: "Fuel tanks are empty (0 remaining).",
        value: 0,
        threshold: ALERT_THRESHOLDS.fuelMinHours,
      });
    }
  }

  // 3. Hull under 50%
  if (
    typeof ship.hull_percent === "number" &&
    Number.isFinite(ship.hull_percent) &&
    ship.hull_percent < ALERT_THRESHOLDS.hullMinPercent
  ) {
    const hull = round1(ship.hull_percent);
    alerts.push({
      code: "low_hull",
      severity: hull < 25 ? "critical" : "warning",
      message: `Hull integrity is ${hull}%, below the ${ALERT_THRESHOLDS.hullMinPercent}% threshold.`,
      value: hull,
      threshold: ALERT_THRESHOLDS.hullMinPercent,
    });
  }

  // 4. Cargo over 90% full
  const cargo = ship.cargo;
  if (
    cargo &&
    typeof cargo.used_m3 === "number" &&
    typeof cargo.capacity_m3 === "number" &&
    cargo.capacity_m3 > 0
  ) {
    const fillPct = (cargo.used_m3 / cargo.capacity_m3) * 100;
    if (fillPct > ALERT_THRESHOLDS.cargoMaxPercent) {
      const rounded = round1(fillPct);
      alerts.push({
        code: "cargo_nearly_full",
        severity: rounded >= 98 ? "critical" : "warning",
        message: `Cargo hold is ${rounded}% full (${round1(cargo.used_m3)} / ${round1(cargo.capacity_m3)} m³), over the ${ALERT_THRESHOLDS.cargoMaxPercent}% threshold.`,
        value: rounded,
        threshold: ALERT_THRESHOLDS.cargoMaxPercent,
      });
    }
  }

  return alerts;
}

export async function composeStatus(bridge: Bridge): Promise<StatusBriefing> {
  const [ship, objectivesRes, schemasRes] = await Promise.all([
    bridge.request<ShipStateLike>("ship_state"),
    bridge.request<ObjectivesLike>("objectives"),
    bridge.request<SchemasLike>("schemas", { max_missing: 2 }),
  ]);

  const alerts = computeStatusAlerts(ship);

  const fuelMins =
    typeof ship.fuel?.estimated_minutes_remaining === "number"
      ? ship.fuel.estimated_minutes_remaining
      : null;
  const cargoUsed = ship.cargo?.used_m3 ?? 0;
  const cargoCap = ship.cargo?.capacity_m3 ?? 0;
  const cargoFillPct =
    cargoCap > 0 ? round1((cargoUsed / cargoCap) * 100) : null;

  const mods = ship.modules ?? [];
  const poweredCount = mods.filter((m) => Boolean(m.powered)).length;

  const rawObjectives = objectivesRes.objectives ?? [];
  const activeFirst = [
    ...rawObjectives.filter((o) => !o.done),
    ...rawObjectives.filter((o) => Boolean(o.done)),
  ];
  const topObjectives = activeFirst.slice(0, 5).map((obj) => {
    const steps = obj.steps ?? [];
    const stepsDone = steps.filter((s) => Boolean(s.done)).length;
    const nextStep = steps.find((s) => !s.done)?.label ?? null;
    return {
      title: obj.title,
      done: Boolean(obj.done),
      next_step: nextStep,
      steps_done: stepsDone,
      steps_total: steps.length,
    };
  });

  const nearMissSchemas = (schemasRes.near_miss ?? []).slice(0, 5).map((s) => {
    const missing = (s.missing ?? []).map((m) => ({
      name: m.name,
      producible: Boolean(m.producible),
      ...(m.produced_by
        ? {
            produced_by: {
              recipe: m.produced_by.recipe,
              facility: m.produced_by.facility,
            },
          }
        : {}),
    }));
    return {
      name: s.name,
      facility: s.facility ?? "Unknown",
      missing_count: missing.length,
      missing,
    };
  });

  const briefing: StatusBriefing = {
    alerts,
    ship: {
      hull_percent:
        typeof ship.hull_percent === "number" ? ship.hull_percent : null,
      fuel: {
        current: ship.fuel?.current ?? 0,
        capacity: ship.fuel?.capacity ?? 0,
        burn_rate_per_min: ship.fuel?.burn_rate_per_min ?? null,
        estimated_minutes_remaining: fuelMins,
        estimated_hours_remaining:
          fuelMins !== null ? round1(fuelMins / 60) : null,
      },
      cargo: {
        used_m3: cargoUsed,
        capacity_m3: cargoCap,
        fill_percent: cargoFillPct,
      },
      displacement_shield: {
        fitted: Boolean(ship.displacement_shield?.fitted),
        active: Boolean(ship.displacement_shield?.active),
        fuel_hours_remaining:
          ship.displacement_shield?.fuel_hours_remaining ?? null,
      },
      modules_summary: {
        total: mods.length,
        powered: poweredCount,
        offline: mods.length - poweredCount,
      },
      temperature: ship.temperature
        ? {
            internal_k: ship.temperature.internal_k ?? null,
            external_k: ship.temperature.external_k ?? null,
            overheat_at_k: ship.temperature.overheat_at_k ?? null,
            state: ship.temperature.state ?? null,
          }
        : null,
    },
    top_objectives: topObjectives,
    near_miss_schemas: nearMissSchemas,
    craftable_count: (schemasRes.craftable ?? []).length,
  };

  return stripForbiddenFields(briefing);
}
