import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import { similarityScore } from "./planner.js";
import { ALERT_THRESHOLDS } from "./status.js";
import { FUEL_CRITICAL_MINUTES } from "./watch.js";

export interface RouteSystemScanInput {
  system_id?: string;
  bodies?: Array<{
    type: string;
    name: string;
    distance_km: number | null;
  }>;
  sites?: Array<{
    type?: string;
    kind?: string;
    name: string;
    distance_km: number | null;
  }>;
}

export interface RouteShipStateInput {
  hull_percent?: number | null;
  fuel?: {
    current?: number | null;
    capacity?: number | null;
    burn_rate_per_min?: number | null;
    estimated_minutes_remaining?: number | null;
  };
  modules?: Array<{
    name: string;
    slot?: string;
    powered?: boolean;
    active?: boolean;
    power_draw?: number | null;
  }>;
  temperature?: {
    internal_k?: number | null;
    external_k?: number | null;
    overheat_at_k?: number | null;
    state?: string | null;
  } | null;
}

export interface RouteHazard {
  code:
    | "overheat"
    | "elevated_heat"
    | "unknown_heat"
    | "star_proximity"
    | "fuel_depleted"
    | "fuel_critical"
    | "low_fuel"
    | "unknown_fuel"
    | "low_hull"
    | "unknown_distance";
  severity: "warning" | "critical" | "info";
  message: string;
}

export interface RoutePlanResult {
  destination: string;
  system_id: string | null;
  matched: boolean;
  destination_match: {
    name: string;
    type: string;
    kind?: string;
    distance_km: number | null;
  } | null;
  closest_matches?: string[];
  distance_km: number | null;
  distance_note: string;
  cast_readiness: {
    torch_fitted: boolean;
    torch_online: boolean;
    torch_modules: Array<{
      name: string;
      slot: string;
      powered: boolean;
      active?: boolean;
    }>;
    ready_for_cast: boolean | null;
    note: string;
  };
  fuel_estimate: {
    source: "estimate" | "unknown";
    current: number | null;
    capacity: number | null;
    estimated_minutes_remaining: number | null;
    estimated_hours_remaining: number | null;
    estimate_note: string;
  };
  hazards: RouteHazard[];
  checklist: string[];
  note: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const MATCH_THRESHOLD = 0.45;

/**
 * Pure deterministic read-only navigation advisor for `plan_route(destination)`.
 * Never invents routes outside known current-system scan data and never outputs
 * spatial coordinates.
 */
export function evaluateRoutePlan(
  destination: string,
  scan: RouteSystemScanInput,
  ship: RouteShipStateInput,
): RoutePlanResult {
  const query = destination.trim();
  const candidates: Array<{
    name: string;
    type: string;
    kind?: string;
    distance_km: number | null;
    score: number;
  }> = [];

  for (const body of scan.bodies ?? []) {
    if (!body?.name) continue;
    const score = Math.max(
      similarityScore(query, body.name),
      similarityScore(query, `${body.type} ${body.name}`),
    );
    candidates.push({
      name: body.name,
      type: body.type,
      distance_km: finiteNumber(body.distance_km),
      score,
    });
  }

  for (const site of scan.sites ?? []) {
    if (!site?.name) continue;
    const score = Math.max(
      similarityScore(query, site.name),
      site.kind ? similarityScore(query, `${site.kind} ${site.name}`) : 0,
    );
    candidates.push({
      name: site.name,
      type: site.type ?? "site",
      ...(site.kind ? { kind: site.kind } : {}),
      distance_km: finiteNumber(site.distance_km),
      score,
    });
  }

  candidates.sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name),
  );

  const best = candidates[0];
  const matched = Boolean(best && best.score >= MATCH_THRESHOLD);
  const destinationMatch = matched
    ? {
        name: best.name,
        type: best.type,
        ...(best.kind ? { kind: best.kind } : {}),
        distance_km: best.distance_km,
      }
    : null;

  const closestMatches = !matched
    ? candidates.slice(0, 5).map((c) => c.name)
    : undefined;

  const distanceKm = destinationMatch ? destinationMatch.distance_km : null;
  const distanceNote = !matched
    ? `Destination "${query}" was not found in the current system scan; distance is unknown.`
    : distanceKm !== null
      ? `Current scan reports ${distanceKm.toLocaleString("en-US")} km to "${destinationMatch!.name}".`
      : `Current scan matched "${destinationMatch!.name}", but the game returned distance: null (unloaded or not directly measurable).`;

  // Cast readiness from list_modules (torch / cast modules)
  const modules = Array.isArray(ship.modules) ? ship.modules : [];
  const torchModules = modules
    .filter((m) => /\b(torch|cast)\b/i.test(m.name))
    .map((m) => ({
      name: m.name,
      slot: m.slot ?? "unknown",
      powered: Boolean(m.powered),
      ...(m.active !== undefined ? { active: Boolean(m.active) } : {}),
    }));
  const torchFitted = torchModules.length > 0;
  const torchOnline = torchModules.some((m) => m.powered);

  // Fuel estimate (always labeled estimate or unknown)
  const fuelCurrent = finiteNumber(ship.fuel?.current);
  const fuelCap = finiteNumber(ship.fuel?.capacity);
  const fuelMins = finiteNumber(ship.fuel?.estimated_minutes_remaining);
  const fuelHours = fuelMins !== null ? round1(fuelMins / 60) : null;
  const fuelDepleted =
    fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0;

  const fuelSource: "estimate" | "unknown" =
    fuelMins !== null || fuelDepleted ? "estimate" : "unknown";
  const fuelEstimateNote =
    fuelSource === "estimate"
      ? "Estimate from current fuel_minutes_left at current burn rate; actual warp or cast fuel cost depends on mass, distance, and drive burn and is not guaranteed by read-only telemetry."
      : "Fuel burn estimate is unavailable from current telemetry (missing fuel_minutes_left); verify Fuel Bays in-game before departure.";

  // Hazards & checklist
  const hazards: RouteHazard[] = [];
  const checklistSet = new Set<string>();
  const addChecklist = (item: string) => checklistSet.add(item);

  // Heat hazards
  const temp = ship.temperature ?? null;
  const overheatAt =
    finiteNumber(temp?.overheat_at_k) && (temp?.overheat_at_k ?? 0) > 0
      ? (temp!.overheat_at_k as number)
      : ALERT_THRESHOLDS.defaultOverheatK;
  const internalK = finiteNumber(temp?.internal_k);
  const tempState = typeof temp?.state === "string" ? temp.state : null;
  const isOverheated =
    (internalK !== null && internalK > overheatAt) ||
    (tempState !== null &&
      ["overheated", "critical"].includes(tempState.toLowerCase()));

  if (!temp || (internalK === null && tempState === null)) {
    hazards.push({
      code: "unknown_heat",
      severity: "info",
      message:
        "Temperature telemetry unavailable in current data; check heat gauge before warping or casting.",
    });
    addChecklist("Check ship temperature in-game before initiating warp or cast.");
  } else if (isOverheated) {
    hazards.push({
      code: "overheat",
      severity: "critical",
      message:
        internalK !== null
          ? `Ship is overheated (${round1(internalK)} K > ${overheatAt} K threshold).`
          : `Ship thermal state is ${tempState}.`,
    });
    addChecklist(
      "Cool ship below overheat threshold before warping or activating a cast/torch.",
    );
  } else if (internalK !== null && internalK >= overheatAt * 0.8) {
    hazards.push({
      code: "elevated_heat",
      severity: "warning",
      message: `Internal temperature (${round1(internalK)} K) is within 20% of overheat threshold (${overheatAt} K).`,
    });
    addChecklist("Allow ship temperature to stabilize before high-heat casts.");
  }

  // Fuel hazards
  if (fuelDepleted) {
    hazards.push({
      code: "fuel_depleted",
      severity: "critical",
      message: `Fuel tanks are depleted (0 / ${fuelCap} remaining).`,
    });
    addChecklist("Refuel Fuel Bays before attempting departure or cast.");
  } else if (fuelMins !== null && fuelMins < FUEL_CRITICAL_MINUTES) {
    hazards.push({
      code: "fuel_critical",
      severity: "critical",
      message: `Estimated fuel runway is critical (${Math.round(fuelMins)} min [estimate], under 30 min).`,
    });
    addChecklist("Refuel immediately before departing.");
  } else if (fuelMins !== null && fuelMins < ALERT_THRESHOLDS.fuelMinMinutes) {
    hazards.push({
      code: "low_fuel",
      severity: "warning",
      message: `Estimated fuel runway is low (${fuelHours} h / ${Math.round(fuelMins)} min [estimate], under 2 h).`,
    });
    addChecklist("Top up fuel before long warps or casts.");
  } else if (fuelMins === null) {
    hazards.push({
      code: "unknown_fuel",
      severity: "info",
      message: "Fuel runway could not be estimated from current telemetry.",
    });
    addChecklist("Verify fuel reserves in Fuel Bays manually before departing.");
  }

  // Hull hazard
  const hullPct = finiteNumber(ship.hull_percent);
  if (hullPct !== null && hullPct < ALERT_THRESHOLDS.hullMinPercent) {
    hazards.push({
      code: "low_hull",
      severity: "critical",
      message: `Hull integrity is critically low (${round1(hullPct)}%, below 50%).`,
    });
    addChecklist("Dock and repair hull before departing.");
  }

  // Destination-specific hazards
  if (destinationMatch?.type === "star") {
    hazards.push({
      code: "star_proximity",
      severity: "warning",
      message:
        "Destination is a star—expect elevated ambient heat and thermal risk on approach.",
    });
    addChecklist("Monitor heat continuously when approaching the star.");
  }
  if (matched && distanceKm === null) {
    hazards.push({
      code: "unknown_distance",
      severity: "info",
      message: `Distance to "${destinationMatch!.name}" is null in current scan; verify warp distance on the in-game map.`,
    });
  }

  // Cast readiness evaluation
  let readyForCast: boolean | null;
  let castNote: string;
  if (!torchFitted) {
    readyForCast = false;
    castNote = "No Torch or Cast module is fitted according to list_modules.";
    addChecklist("Fit and power a Torch/Cast module if you plan to cast.");
  } else if (!torchOnline) {
    readyForCast = false;
    castNote = `Torch/Cast module(s) fitted (${torchModules.map((m) => m.name).join(", ")}) but currently offline.`;
    addChecklist("Power on your Torch/Cast module before casting.");
  } else if (isOverheated || fuelDepleted) {
    readyForCast = false;
    castNote =
      "Torch/Cast module is online, but active heat or depleted fuel blocks safe casting.";
  } else if (fuelSource === "unknown") {
    readyForCast = null;
    castNote =
      "Torch/Cast module is online, but fuel runway is unknown from telemetry—verify fuel in-game before casting.";
  } else {
    readyForCast = true;
    castNote = `Torch/Cast module(s) online (${torchModules.filter((m) => m.powered).map((m) => m.name).join(", ")}); read-only check cannot guarantee on-chain/network cast quote.`;
  }

  if (!matched) {
    addChecklist(
      closestMatches && closestMatches.length > 0
        ? `Confirm destination name in-game (closest local system matches: ${closestMatches.join(", ")}).`
        : "Confirm destination on the in-game star map (no matching landmark or site in current system scan).",
    );
  } else {
    addChecklist(
      `Verify "${destinationMatch!.name}" on your in-game navigation overview before warping manually (Muad'Dib is strictly read-only).`,
    );
  }

  const note = matched
    ? `Read-only local system navigation advice for "${destinationMatch!.name}" in system ${scan.system_id ?? "unknown"}. No spatial coordinates are returned, and Muad'Dib never initiates warp or jump commands.`
    : `Destination "${query}" was not found in current system ${scan.system_id ?? "unknown"}. Returning closest local matches rather than inventing a route; Muad'Dib cannot compute multi-system routes from read-only local scan data.`;

  return stripForbiddenFields({
    destination: query,
    system_id: scan.system_id ?? null,
    matched,
    destination_match: destinationMatch,
    ...(closestMatches !== undefined ? { closest_matches: closestMatches } : {}),
    distance_km: distanceKm,
    distance_note: distanceNote,
    cast_readiness: {
      torch_fitted: torchFitted,
      torch_online: torchOnline,
      torch_modules: torchModules,
      ready_for_cast: readyForCast,
      note: castNote,
    },
    fuel_estimate: {
      source: fuelSource,
      current: fuelCurrent,
      capacity: fuelCap,
      estimated_minutes_remaining: fuelMins,
      estimated_hours_remaining: fuelHours,
      estimate_note: fuelEstimateNote,
    },
    hazards,
    checklist: [...checklistSet],
    note,
  });
}

export async function composeRoutePlan(
  bridge: Bridge,
  destination: string,
): Promise<RoutePlanResult> {
  const [scan, ship] = await Promise.all([
    bridge.request<RouteSystemScanInput>("system_scan", { include_sites: true }),
    bridge.request<RouteShipStateInput>("ship_state"),
  ]);
  return evaluateRoutePlan(destination, scan, ship);
}
