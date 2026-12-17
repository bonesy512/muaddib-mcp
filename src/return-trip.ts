import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  DEFAULT_OFFLINE_HOURS,
  type SafeToLogOffReport,
  composeSafeToLogOff,
} from "./logoff.js";
import { ALERT_THRESHOLDS, type ShipStateLike } from "./status.js";

export const DEFAULT_RUN_MINUTES = 30;
export const DEFAULT_EXPECTED_CARGO_M3 = 10;
export const DEFAULT_RETURN_FUEL_RESERVE_MINUTES = 30;

export type ReturnTripVerdict = "go" | "caution" | "return_now";

export interface ReturnTripResult {
  can_i_make_one_more_run: ReturnTripVerdict;
  headline: string;
  assumptions: {
    run_minutes: number;
    expected_cargo_m3: number;
    fuel_reserve_minutes: number;
    offline_hours: number;
    source: "estimate";
    note: string;
  };
  margins: {
    fuel_minutes_left: number | null;
    fuel_margin_minutes: number | null;
    fuel_source: "estimate" | "unknown";
    cargo_free_m3: number | null;
    cargo_margin_m3: number | null;
    cargo_fill_percent: number | null;
    shield_hours_estimate: number | null;
    shield_margin_hours: number | null;
    shield_fitted: boolean;
    shield_active: boolean;
    heat_margin_k: number | null;
    temperature_state: string | null;
    hull_percent: number | null;
    locked_by_count: number | null;
    attacking_count: number | null;
  };
  blocking_factors: string[];
  caution_factors: string[];
  checklist: string[];
  missing_telemetry: string[];
}

export interface ReturnTripInput {
  ship?: ShipStateLike | null;
  logoff?: SafeToLogOffReport | null;
  targets?: {
    attacking_me?: unknown[];
    targeted_by?: unknown[];
  } | null;
  runMinutes?: number;
  expectedCargoM3?: number;
  offlineHours?: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Pure deterministic evaluator for `return_trip`.
 * Decides `go` | `caution` | `return_now` from fuel hours, cargo headroom,
 * shield endurance estimate, heat state, hull integrity, and hostile presence,
 * explicitly labeling assumptions as `estimate` and listing missing telemetry.
 */
export function evaluateReturnTrip(input: ReturnTripInput): ReturnTripResult {
  const ship = input.ship ?? null;
  const logoff = input.logoff ?? null;
  const targets = input.targets ?? null;
  const runMinutes =
    typeof input.runMinutes === "number" &&
    Number.isFinite(input.runMinutes) &&
    input.runMinutes > 0
      ? input.runMinutes
      : DEFAULT_RUN_MINUTES;
  const expectedCargoM3 =
    typeof input.expectedCargoM3 === "number" &&
    Number.isFinite(input.expectedCargoM3) &&
    input.expectedCargoM3 >= 0
      ? input.expectedCargoM3
      : DEFAULT_EXPECTED_CARGO_M3;
  const offlineHours =
    typeof input.offlineHours === "number" &&
    Number.isFinite(input.offlineHours) &&
    input.offlineHours > 0
      ? input.offlineHours
      : DEFAULT_OFFLINE_HOURS;

  const fuelReserve = DEFAULT_RETURN_FUEL_RESERVE_MINUTES;
  const blocking: string[] = [];
  const cautions: string[] = [];
  const checklist: string[] = [];
  const missing: string[] = [];

  // 1. Hostile presence (live-confirmed attacking_me / targeted_by counts)
  let attackingCount: number | null = null;
  let lockedByCount: number | null = null;
  if (
    targets &&
    (Array.isArray(targets.attacking_me) || Array.isArray(targets.targeted_by))
  ) {
    attackingCount = Array.isArray(targets.attacking_me)
      ? targets.attacking_me.length
      : 0;
    lockedByCount = Array.isArray(targets.targeted_by)
      ? targets.targeted_by.length
      : 0;
    if (attackingCount > 0) {
      blocking.push(
        `Ship is under attack (${attackingCount} attacking entity/entities observed via list_targets).`,
      );
      checklist.push("Disengage and return to a safe dock immediately.");
    } else if (lockedByCount > 0) {
      blocking.push(
        `Ship is target-locked (${lockedByCount} locking entity/entities observed via list_targets).`,
      );
      checklist.push("Break lock or return to safety before starting another run.");
    }
  } else {
    missing.push("list_targets (hostile lock/attack presence)");
    cautions.push(
      "Hostile target telemetry unavailable; verify local overview manually before staying out.",
    );
  }

  // 2. Heat state
  const temp = ship?.temperature ?? null;
  const internalK = finiteNum(temp?.internal_k);
  const overheatAt =
    finiteNum(temp?.overheat_at_k) && (temp!.overheat_at_k as number) > 0
      ? (temp!.overheat_at_k as number)
      : ALERT_THRESHOLDS.defaultOverheatK;
  const tempState = typeof temp?.state === "string" ? temp.state : null;
  const tempStateLower = (tempState ?? "").toLowerCase();
  const heatMarginK =
    internalK !== null ? round1(overheatAt - internalK) : null;

  if (internalK !== null || tempState !== null) {
    if (
      tempStateLower === "critical" ||
      tempStateLower === "overheated" ||
      (internalK !== null && internalK > overheatAt)
    ) {
      blocking.push(
        internalK !== null
          ? `Ship is overheated (${round1(internalK)} K > ${overheatAt} K overheat threshold).`
          : `Ship thermal state is "${tempState}".`,
      );
      checklist.push("Cool down away from the star before attempting another run.");
    } else if (internalK !== null && internalK >= overheatAt * 0.85) {
      cautions.push(
        `Tight thermal margin: ${heatMarginK} K below ${overheatAt} K overheat threshold [estimate].`,
      );
      checklist.push("Monitor temperature closely and avoid stacking high-heat modules.");
    }
  } else {
    missing.push("temperature (internal_k / state)");
    cautions.push("Temperature telemetry unavailable; verify HUD heat gauge manually.");
  }

  // 3. Hull integrity
  const hullPct = finiteNum(ship?.hull_percent);
  if (hullPct !== null) {
    if (hullPct < ALERT_THRESHOLDS.hullMinPercent) {
      blocking.push(
        `Hull integrity (${round1(hullPct)}%) is below the ${ALERT_THRESHOLDS.hullMinPercent}% safety floor.`,
      );
      checklist.push("Return and repair hull before heading back out.");
    } else if (hullPct < 75) {
      cautions.push(`Hull integrity is worn (${round1(hullPct)}%).`);
      checklist.push("Plan a hull repair soon after this run.");
    }
  } else {
    missing.push("hull_percent");
  }

  // 4. Fuel margin (run_minutes + return leg + 30m reserve)
  const fuelMins = finiteNum(ship?.fuel?.estimated_minutes_remaining);
  const fuelCurrent = finiteNum(ship?.fuel?.current);
  const fuelCap = finiteNum(ship?.fuel?.capacity);
  const fuelDepleted =
    fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0;
  const minimumSafeMins = runMinutes + fuelReserve;
  const comfortableMins = runMinutes * 2 + fuelReserve;
  const fuelMarginMins =
    fuelMins !== null ? Math.round(fuelMins - minimumSafeMins) : null;

  if (fuelDepleted) {
    blocking.push("Fuel tanks are depleted (0 remaining).");
    checklist.push("Refuel immediately before moving or activating modules.");
  } else if (fuelMins !== null) {
    if (fuelMins < minimumSafeMins) {
      blocking.push(
        `Estimated fuel (${Math.round(fuelMins)} min [estimate]) is below the ${minimumSafeMins} min minimum (${runMinutes}m run + ${fuelReserve}m reserve).`,
      );
      checklist.push("Return and refuel before attempting another run.");
    } else if (fuelMins < comfortableMins) {
      cautions.push(
        `Moderate fuel margin: ~${Math.round(fuelMins)} min remaining [estimate] covers ${minimumSafeMins}m minimum but is under ${comfortableMins}m round-trip buffer.`,
      );
      checklist.push("Keep the next run short and refuel right after returning.");
    }
  } else {
    missing.push("fuel_minutes_left");
    cautions.push("Fuel runway estimate unavailable; verify Fuel Bays manually.");
  }

  // 5. Cargo headroom
  const usedM3 = finiteNum(ship?.cargo?.used_m3);
  const capM3 = finiteNum(ship?.cargo?.capacity_m3);
  const cargoFreeM3 =
    usedM3 !== null && capM3 !== null
      ? round1(Math.max(0, capM3 - usedM3))
      : null;
  const cargoFillPct =
    usedM3 !== null && capM3 !== null && capM3 > 0
      ? round1((usedM3 / capM3) * 100)
      : null;
  const cargoMarginM3 =
    cargoFreeM3 !== null ? round1(cargoFreeM3 - expectedCargoM3) : null;

  if (cargoFreeM3 !== null && cargoFillPct !== null) {
    if (cargoFreeM3 < expectedCargoM3 || cargoFillPct > ALERT_THRESHOLDS.cargoMaxPercent) {
      blocking.push(
        `Insufficient cargo headroom: ${cargoFreeM3} m³ free (${cargoFillPct}% full) vs ${expectedCargoM3} m³ expected loot.`,
      );
      checklist.push(
        "Offload cargo at base or run loot_triage before going back out.",
      );
    } else if (cargoFreeM3 < expectedCargoM3 * 1.5 || cargoFillPct >= 80) {
      cautions.push(
        `Tight cargo headroom: ${cargoFreeM3} m³ free (${cargoFillPct}% full) leaves only ${cargoMarginM3} m³ spare after ${expectedCargoM3} m³ expected run.`,
      );
    }
  } else {
    missing.push("cargo_capacity");
  }

  // 6. Shield endurance estimate (if logging off afterward)
  const shieldFitted =
    logoff?.shield_endurance.fitted ??
    Boolean(ship?.displacement_shield?.fitted);
  const shieldActive =
    logoff?.shield_endurance.active ??
    Boolean(ship?.displacement_shield?.active);
  const shieldHours =
    logoff?.shield_endurance.estimated_hours ??
    (fuelMins !== null ? round1(fuelMins / 60) : null);
  const postRunShieldHours =
    shieldHours !== null
      ? round1(Math.max(0, shieldHours - runMinutes / 60))
      : null;
  const shieldMarginHours =
    postRunShieldHours !== null
      ? round1(postRunShieldHours - offlineHours)
      : null;

  if (!shieldFitted) {
    cautions.push(
      "No Displacement Shield fitted; plan to dock safely after this run rather than logging off in space.",
    );
  } else if (postRunShieldHours !== null && postRunShieldHours < offlineHours) {
    cautions.push(
      `Post-run shield fuel endurance (~${postRunShieldHours} h [estimate]) would fall below ${offlineHours} h offline target; refuel or dock afterward.`,
    );
    checklist.push(`Refuel or dock after returning if logging off for ${offlineHours} h.`);
  }

  let verdict: ReturnTripVerdict;
  if (blocking.length > 0) {
    verdict = "return_now";
  } else if (cautions.length > 0) {
    verdict = "caution";
  } else {
    verdict = "go";
    checklist.push(
      `Margins support a ~${runMinutes}m run (+${expectedCargoM3} m³ loot) [estimate]; keep watching heat and fuel.`,
    );
  }

  const headline =
    verdict === "return_now"
      ? `RETURN NOW: ${blocking[0]}`
      : verdict === "caution"
        ? `CAUTION: One more ~${runMinutes}m run is possible with caveats — ${cautions[0]}`
        : `GO: Margins clear for one more ~${runMinutes}m run (~${fuelMarginMins ?? "?"}m fuel margin, ${cargoFreeM3 ?? "?"} m³ free cargo) [estimate].`;

  return stripForbiddenFields({
    can_i_make_one_more_run: verdict,
    headline,
    assumptions: {
      run_minutes: runMinutes,
      expected_cargo_m3: expectedCargoM3,
      fuel_reserve_minutes: fuelReserve,
      offline_hours: offlineHours,
      source: "estimate",
      note: "Fuel runway, round-trip buffer, and post-run shield endurance are estimates from current burn rate; warping, combat, or activating extra modules increases burn.",
    },
    margins: {
      fuel_minutes_left: fuelMins !== null ? Math.round(fuelMins) : null,
      fuel_margin_minutes: fuelMarginMins,
      fuel_source: fuelMins !== null ? "estimate" : "unknown",
      cargo_free_m3: cargoFreeM3,
      cargo_margin_m3: cargoMarginM3,
      cargo_fill_percent: cargoFillPct,
      shield_hours_estimate: postRunShieldHours,
      shield_margin_hours: shieldMarginHours,
      shield_fitted: shieldFitted,
      shield_active: shieldActive,
      heat_margin_k: heatMarginK,
      temperature_state: tempState,
      hull_percent: hullPct !== null ? round1(hullPct) : null,
      locked_by_count: lockedByCount,
      attacking_count: attackingCount,
    },
    blocking_factors: blocking,
    caution_factors: cautions,
    checklist: [...new Set(checklist)],
    missing_telemetry: missing,
  });
}

export async function composeReturnTrip(
  bridge: Bridge,
  options: {
    runMinutes?: number;
    expectedCargoM3?: number;
    offlineHours?: number;
  } = {},
): Promise<ReturnTripResult> {
  const offlineHours = options.offlineHours ?? DEFAULT_OFFLINE_HOURS;
  const [ship, logoff] = await Promise.all([
    bridge.request<ShipStateLike>("ship_state"),
    composeSafeToLogOff(bridge, offlineHours),
  ]);

  let targets: ReturnTripInput["targets"] = null;
  if (typeof bridge.callAllowlistedDownstream === "function") {
    try {
      targets = await bridge.callAllowlistedDownstream<ReturnTripInput["targets"]>(
        "list_targets",
      );
    } catch {
      targets = null;
    }
  }

  return evaluateReturnTrip({
    ship,
    logoff,
    targets,
    runMinutes: options.runMinutes,
    expectedCargoM3: options.expectedCargoM3,
    offlineHours,
  });
}
