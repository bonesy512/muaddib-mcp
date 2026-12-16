import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import { ALERT_THRESHOLDS } from "./status.js";

export const DEFAULT_OFFLINE_HOURS = 8;

export type LogoffVerdict = "safe" | "risky" | "unsafe";

export interface LogoffShipStateInput {
  hull_percent?: number | null;
  fuel?: {
    current?: number | null;
    capacity?: number | null;
    burn_rate_per_min?: number | null;
    estimated_minutes_remaining?: number | null;
  };
  cargo?: {
    used_m3?: number | null;
    capacity_m3?: number | null;
  };
  displacement_shield?: {
    fitted?: boolean;
    active?: boolean;
    fuel_hours_remaining?: number | null;
  };
  temperature?: {
    internal_k?: number | null;
    external_k?: number | null;
    overheat_at_k?: number | null;
    state?: string | null;
  } | null;
}

export interface LogoffCargoSummaryInput {
  items?: Array<{
    name?: string;
    quantity?: number;
    unit?: string;
    volume_m3?: number;
    is_fuel?: boolean;
  }>;
}

export interface SafeToLogOffReport {
  verdict: LogoffVerdict;
  offline_hours: number;
  reasons: string[];
  checklist: string[];
  shield_endurance: {
    fitted: boolean;
    active: boolean;
    estimated_hours: number | null;
    endurance_source: "estimate" | "unknown";
    estimate_note: string;
    meets_offline_hours: boolean | null;
  };
  heat_risk: {
    level: "nominal" | "elevated" | "critical" | "unknown";
    internal_k: number | null;
    external_k: number | null;
    overheat_at_k: number;
    state: string | null;
    note: string;
  };
  hull_state: {
    hull_percent: number | null;
    status: "healthy" | "damaged" | "critical" | "unknown";
  };
  cargo_at_risk: {
    used_m3: number | null;
    capacity_m3: number | null;
    fill_percent: number | null;
    non_fuel_stacks: number;
    fuel_stacks: number;
    notable_items: Array<{ name: string; quantity: number; unit: string }>;
    note: string;
  };
  uncertainty_note: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Pure deterministic evaluator for `safe_to_log_off`.
 * Never claims certainty the underlying telemetry does not support: missing
 * temperature, hull, or fuel endurance degrades the verdict to at least "risky".
 */
export function evaluateSafeToLogOff(
  ship: LogoffShipStateInput,
  cargoSummary: LogoffCargoSummaryInput | null,
  offlineHours = DEFAULT_OFFLINE_HOURS,
): SafeToLogOffReport {
  const reasons: string[] = [];
  const checklistSet = new Set<string>();
  const addChecklist = (item: string) => checklistSet.add(item);

  let hasUnsafe = false;
  let hasRisky = false;

  // 1. Displacement Shield & fuel endurance (estimate from fuel_minutes_left)
  const fitted = Boolean(ship.displacement_shield?.fitted);
  const active = Boolean(ship.displacement_shield?.active);
  const fuelCurrent = finiteNumber(ship.fuel?.current);
  const fuelCap = finiteNumber(ship.fuel?.capacity);
  const fuelMins = finiteNumber(ship.fuel?.estimated_minutes_remaining);

  let estimatedHours: number | null = null;
  let enduranceSource: "estimate" | "unknown" = "unknown";
  let estimateNote =
    "Fuel endurance could not be estimated because fuel_minutes_left is unavailable in current telemetry; verify Fuel Bays manually in-game.";

  if (fuelMins !== null) {
    estimatedHours = round1(fuelMins / 60);
    enduranceSource = "estimate";
    estimateNote =
      "Estimate derived from current fuel_minutes_left at current burn rate; actual offline displacement shield burn may differ.";
  } else if (fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0) {
    estimatedHours = 0;
    enduranceSource = "estimate";
    estimateNote =
      "Estimate derived from empty Fuel Bays (0 remaining); shield cannot stay powered.";
  } else {
    const shieldHours = finiteNumber(ship.displacement_shield?.fuel_hours_remaining);
    if (active && shieldHours !== null) {
      estimatedHours = round1(shieldHours);
      enduranceSource = "estimate";
      estimateNote =
        "Estimate derived from active displacement shield fuel_hours_remaining; actual offline burn may differ.";
    }
  }

  const meetsOfflineHours =
    estimatedHours !== null ? estimatedHours >= offlineHours : null;

  if (!fitted) {
    hasUnsafe = true;
    reasons.push("No Displacement Shield is fitted on this ship.");
    addChecklist(
      "Dock at a safe structure or fit and raise a Displacement Shield before logging off.",
    );
  } else if (!active) {
    hasUnsafe = true;
    reasons.push("Displacement Shield is fitted but currently inactive.");
    addChecklist("Raise (activate) your Displacement Shield before logging off, or dock.");
  }

  if (estimatedHours !== null) {
    if (estimatedHours < offlineHours) {
      hasUnsafe = true;
      reasons.push(
        `Estimated fuel endurance (${estimatedHours} h [estimate]) is shorter than your planned ${offlineHours} h offline.`,
      );
      addChecklist(
        "Refuel your Fuel Bays before logging off, shorten your offline window, or dock.",
      );
    } else if (estimatedHours < offlineHours * 1.25) {
      hasRisky = true;
      reasons.push(
        `Estimated fuel endurance (${estimatedHours} h [estimate]) leaves less than a 25% margin above your planned ${offlineHours} h offline.`,
      );
      addChecklist("Top up fuel for a safer endurance margin before logging off.");
    }
  } else {
    hasRisky = true;
    reasons.push(
      "Fuel endurance is unknown from current telemetry (missing fuel_minutes_left); cannot confirm shield will last the offline window.",
    );
    addChecklist("Verify Fuel Bay reserves and shield burn rate in-game before logging off.");
  }

  // 2. Heat trend risk (internal & external temp vs overheat threshold)
  const temp = ship.temperature ?? null;
  const overheatAt =
    finiteNumber(temp?.overheat_at_k) && (temp?.overheat_at_k ?? 0) > 0
      ? (temp!.overheat_at_k as number)
      : ALERT_THRESHOLDS.defaultOverheatK;
  const internalK = finiteNumber(temp?.internal_k);
  const externalK = finiteNumber(temp?.external_k);
  const tempState = typeof temp?.state === "string" ? temp.state : null;
  const tempStateLower = (tempState ?? "").toLowerCase();

  let heatLevel: "nominal" | "elevated" | "critical" | "unknown";
  let heatNote: string;

  if (!temp || (internalK === null && tempState === null)) {
    heatLevel = "unknown";
    heatNote =
      "Temperature telemetry is unavailable in current data; cannot confirm thermal trend or star proximity.";
    hasRisky = true;
    reasons.push(heatNote);
    addChecklist(
      "Move away from the local star if nearby and confirm ship temperature is nominal in-game.",
    );
  } else if (
    tempStateLower === "overheated" ||
    tempStateLower === "critical" ||
    (internalK !== null && internalK > overheatAt)
  ) {
    heatLevel = "critical";
    heatNote =
      internalK !== null
        ? `Internal temperature ${round1(internalK)} K exceeds overheat threshold (${overheatAt} K; state: ${tempState ?? "overheated"}).`
        : `Ship temperature state is ${tempState}.`;
    hasUnsafe = true;
    reasons.push(`Thermal hazard: ${heatNote}`);
    addChecklist(
      "Move away from the star, shut down heat-generating modules, and let the ship cool below overheat threshold before logging off.",
    );
  } else if (
    (internalK !== null && internalK >= overheatAt * 0.8) ||
    (externalK !== null && externalK >= overheatAt * 0.8) ||
    (internalK !== null &&
      externalK !== null &&
      externalK > internalK &&
      externalK >= overheatAt * 0.7)
  ) {
    heatLevel = "elevated";
    heatNote =
      externalK !== null && internalK !== null && externalK > internalK
        ? `Ambient heat (${round1(externalK)} K) exceeds internal temperature (${round1(internalK)} K) near the ${overheatAt} K threshold—ship may be warming near a star or heat source.`
        : `Ship heat (${internalK !== null ? `${round1(internalK)} K` : "elevated"} vs ${overheatAt} K threshold) is within 20% of overheating.`;
    hasRisky = true;
    reasons.push(`Heat trend risk: ${heatNote}`);
    addChecklist(
      "Move further from the star or heat source and verify temperature is cooling before logging off.",
    );
  } else {
    heatLevel = "nominal";
    heatNote =
      internalK !== null
        ? `Internal temperature (${round1(internalK)} K) is within nominal bounds (< ${overheatAt} K); single snapshot cannot predict future ambient changes.`
        : `Temperature state reported as ${tempState}.`;
  }

  // 3. Hull state
  const hullPct = finiteNumber(ship.hull_percent);
  let hullStatus: "healthy" | "damaged" | "critical" | "unknown";

  if (hullPct === null) {
    hullStatus = "unknown";
    hasRisky = true;
    reasons.push("Hull integrity is missing from current telemetry.");
    addChecklist("Check hull integrity in-game and dock to repair if damaged.");
  } else if (hullPct < ALERT_THRESHOLDS.hullMinPercent) {
    hullStatus = "critical";
    hasUnsafe = true;
    reasons.push(
      `Hull integrity is critically low (${round1(hullPct)}%, below 50%).`,
    );
    addChecklist("Dock and repair your hull before logging off.");
  } else if (hullPct < 90) {
    hullStatus = "damaged";
    hasRisky = true;
    reasons.push(`Hull is damaged (${round1(hullPct)}%, below 90%).`);
    addChecklist("Dock or repair hull damage before leaving the ship unattended.");
  } else {
    hullStatus = "healthy";
  }

  // 4. Cargo at risk summary (non-fuel vs fuel stacks tracked separately)
  const usedM3 = finiteNumber(ship.cargo?.used_m3);
  const capM3 = finiteNumber(ship.cargo?.capacity_m3);
  const fillPercent =
    usedM3 !== null && capM3 !== null && capM3 > 0
      ? round1((usedM3 / capM3) * 100)
      : null;

  const rawItems = Array.isArray(cargoSummary?.items) ? cargoSummary.items : [];
  const fuelItems = rawItems.filter((item) => item.is_fuel === true);
  const nonFuelItems = rawItems.filter((item) => item.is_fuel !== true);
  const notableItems = nonFuelItems.slice(0, 10).map((item) => ({
    name: typeof item.name === "string" && item.name ? item.name : "unknown",
    quantity: typeof item.quantity === "number" ? item.quantity : 0,
    unit: typeof item.unit === "string" && item.unit ? item.unit : "units",
  }));

  if (fillPercent !== null && fillPercent > ALERT_THRESHOLDS.cargoMaxPercent) {
    hasRisky = true;
    reasons.push(
      `Cargo hold is ${fillPercent}% full (${usedM3} / ${capM3} m³), over 90% capacity.`,
    );
    addChecklist("Dock and offload cargo before logging off.");
  }

  const verdict: LogoffVerdict = hasUnsafe
    ? "unsafe"
    : hasRisky
      ? "risky"
      : "safe";

  if (verdict !== "safe" && nonFuelItems.length > 0) {
    addChecklist(
      `Dock to protect ${nonFuelItems.length} non-fuel cargo stack(s) currently aboard.`,
    );
  }

  const cargoNote =
    nonFuelItems.length > 0
      ? `${nonFuelItems.length} non-fuel stack(s) aboard${fillPercent !== null ? ` (${fillPercent}% hold full)` : ""} would be at risk if the ship is destroyed while offline; ${fuelItems.length} fuel stack(s) tracked separately.`
      : `No non-fuel cargo stacks reported aboard (${fuelItems.length} fuel stack(s) tracked separately).`;

  if (verdict === "safe" && reasons.length === 0) {
    reasons.push(
      `Displacement Shield is active with ~${estimatedHours} h [estimate] fuel endurance (>= ${offlineHours} h planned), thermal readings are nominal, and hull is ${round1(hullPct!)}%.`,
    );
  }

  return stripForbiddenFields({
    verdict,
    offline_hours: offlineHours,
    reasons,
    checklist: [...checklistSet],
    shield_endurance: {
      fitted,
      active,
      estimated_hours: estimatedHours,
      endurance_source: enduranceSource,
      estimate_note: estimateNote,
      meets_offline_hours: meetsOfflineHours,
    },
    heat_risk: {
      level: heatLevel,
      internal_k: internalK !== null ? round1(internalK) : null,
      external_k: externalK !== null ? round1(externalK) : null,
      overheat_at_k: overheatAt,
      state: tempState,
      note: heatNote,
    },
    hull_state: {
      hull_percent: hullPct !== null ? round1(hullPct) : null,
      status: hullStatus,
    },
    cargo_at_risk: {
      used_m3: usedM3 !== null ? round1(usedM3) : null,
      capacity_m3: capM3 !== null ? round1(capM3) : null,
      fill_percent: fillPercent,
      non_fuel_stacks: nonFuelItems.length,
      fuel_stacks: fuelItems.length,
      notable_items: notableItems,
      note: cargoNote,
    },
    uncertainty_note:
      "Read-only snapshot only: fuel endurance is an estimate from fuel_minutes_left, and Muad'Dib intentionally excludes other players and ships so it cannot confirm nearby hostiles or future environmental changes.",
  });
}

export async function composeSafeToLogOff(
  bridge: Bridge,
  offlineHours = DEFAULT_OFFLINE_HOURS,
): Promise<SafeToLogOffReport> {
  const ship = await bridge.request<LogoffShipStateInput>("ship_state");

  let cargoSummary: LogoffCargoSummaryInput | null = null;
  try {
    cargoSummary = await bridge.request<LogoffCargoSummaryInput>("cargo_summary");
  } catch (e) {
    // Propagate terminal/connection errors; fall back to inventory only if a custom
    // bridge does not implement lightweight cargo_summary.
    if (
      typeof e === "object" &&
      e !== null &&
      "code" in e &&
      ["api_disabled", "permission_denied", "not_connected"].includes(
        String((e as { code: unknown }).code),
      )
    ) {
      throw e;
    }
    try {
      cargoSummary = await bridge.request<LogoffCargoSummaryInput>("inventory");
    } catch {
      cargoSummary = null;
    }
  }

  return evaluateSafeToLogOff(ship, cargoSummary, offlineHours);
}
