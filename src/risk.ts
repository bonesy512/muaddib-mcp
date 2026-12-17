import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type RecurringAlertTrend,
  analyzeSevenDayHistory,
} from "./history.js";
import {
  type JournalEntry,
  type JournalOptions,
  isJournalEnabled,
  readJournalEntries,
} from "./journal.js";
import { ALERT_THRESHOLDS, type ShipStateLike } from "./status.js";

/**
 * Deterministic risk-score weights for `risk_forecast` (total max = 100):
 * - hostiles:       30 pts (attacking_me: 30, targeted_by: 18)
 * - heat:           25 pts (critical/>=1500K: 25, overheated/>overheat_at: 20, >=85%: 12, >=70%: 5)
 * - fuel:           22 pts (depleted: 22, <30m: 20, <60m: 14, <120m: 8, <240m: 3)
 * - hull:           15 pts (<25%: 15, <50%: 12, <75%: 6, <90%: 2)
 * - cargo:           4 pts (>=98%: 4, >90%: 3, >=85%: 1)
 * - journal_trends:  4 pts (+2 per increasing 7d alert trend, capped at 4)
 */
export const RISK_WEIGHTS = Object.freeze({
  hostiles: 30,
  heat: 25,
  fuel: 22,
  hull: 15,
  cargo: 4,
  journal_trends: 4,
} as const);

export const RISK_BAND_THRESHOLDS = Object.freeze({
  lowMax: 24,
  moderateMax: 49,
  highMax: 74,
} as const);

export type RiskBand = "low" | "moderate" | "high" | "critical";
export type RiskConfidence = "high" | "medium" | "low";
export type RiskHazardCode =
  | "hostiles"
  | "heat"
  | "fuel"
  | "hull"
  | "cargo"
  | "journal_trends";

export interface RiskHazardEntry {
  rank: number;
  hazard: RiskHazardCode;
  points: number;
  max_points: number;
  datum: string;
  time_to_critical_estimate: string | null;
  time_source: "immediate" | "estimate" | "unknown";
  mitigation: string;
}

export interface RiskForecastResult {
  score: number;
  band: RiskBand;
  confidence: RiskConfidence;
  confidence_note: string;
  observed_weight: number;
  max_weight: number;
  headline: string;
  what_kills_you_first: RiskHazardEntry[];
  mitigations: string[];
  missing_telemetry: string[];
  weights_used: typeof RISK_WEIGHTS;
}

export interface RiskForecastInput {
  ship?: ShipStateLike | null;
  targets?: {
    attacking_me?: unknown[];
    targeted_by?: unknown[];
  } | null;
  recurringTrends?: readonly RecurringAlertTrend[];
  journalEnabled?: boolean;
}

export interface ComposeRiskForecastOptions {
  journal?: JournalOptions;
  now?: () => Date;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function classifyRiskBand(score: number): RiskBand {
  if (score <= RISK_BAND_THRESHOLDS.lowMax) return "low";
  if (score <= RISK_BAND_THRESHOLDS.moderateMax) return "moderate";
  if (score <= RISK_BAND_THRESHOLDS.highMax) return "high";
  return "critical";
}

interface CandidateHazard {
  hazard: RiskHazardCode;
  points: number;
  max_points: number;
  urgencyOrder: number;
  datum: string;
  time_to_critical_estimate: string | null;
  time_source: "immediate" | "estimate" | "unknown";
  mitigation: string;
}

/**
 * Pure deterministic risk-forecast evaluator.
 * Computes 0-100 score strictly from available telemetry signals, lists every
 * missing signal explicitly, degrades `confidence` honestly when signals are
 * absent, and ranks `what_kills_you_first` by risk points and immediacy.
 */
export function evaluateRiskForecast(
  input: RiskForecastInput,
): RiskForecastResult {
  const ship = input.ship ?? null;
  const targets = input.targets ?? null;
  const trends = input.recurringTrends ?? [];

  const maxWeight =
    RISK_WEIGHTS.hostiles +
    RISK_WEIGHTS.heat +
    RISK_WEIGHTS.fuel +
    RISK_WEIGHTS.hull +
    RISK_WEIGHTS.cargo +
    RISK_WEIGHTS.journal_trends;

  let observedWeight = 0;
  let totalPoints = 0;
  const missing: string[] = [];
  const hazards: CandidateHazard[] = [];

  // 1. Hostiles (list_targets: attacking_me / targeted_by counts only)
  if (
    targets &&
    (Array.isArray(targets.attacking_me) || Array.isArray(targets.targeted_by))
  ) {
    observedWeight += RISK_WEIGHTS.hostiles;
    const attacking = Array.isArray(targets.attacking_me)
      ? targets.attacking_me.length
      : 0;
    const lockedBy = Array.isArray(targets.targeted_by)
      ? targets.targeted_by.length
      : 0;

    if (attacking > 0) {
      totalPoints += RISK_WEIGHTS.hostiles;
      hazards.push({
        hazard: "hostiles",
        points: RISK_WEIGHTS.hostiles,
        max_points: RISK_WEIGHTS.hostiles,
        urgencyOrder: 1,
        datum: `${attacking} entity/entities attacking ship (list_targets.attacking_me)`,
        time_to_critical_estimate: "immediate (under active attack)",
        time_source: "immediate",
        mitigation:
          "Evade, raise shields, or disengage to a safe structure immediately.",
      });
    } else if (lockedBy > 0) {
      const pts = 18;
      totalPoints += pts;
      hazards.push({
        hazard: "hostiles",
        points: pts,
        max_points: RISK_WEIGHTS.hostiles,
        urgencyOrder: 2,
        datum: `${lockedBy} entity/entities target-locking ship (list_targets.targeted_by)`,
        time_to_critical_estimate: "< 1 min if attacker opens fire [estimate]",
        time_source: "estimate",
        mitigation:
          "Prepare to warp or dock immediately; monitor incoming lock state.",
      });
    }
  } else {
    missing.push("list_targets (hostile lock/attack state)");
  }

  // 2. Heat (get_temperature)
  const temp = ship?.temperature ?? null;
  const internalK = finiteNum(temp?.internal_k);
  const overheatAt =
    finiteNum(temp?.overheat_at_k) && (temp!.overheat_at_k as number) > 0
      ? (temp!.overheat_at_k as number)
      : ALERT_THRESHOLDS.defaultOverheatK;
  const tempState = typeof temp?.state === "string" ? temp.state : null;
  const tempStateLower = (tempState ?? "").toLowerCase();

  if (internalK !== null || tempState !== null) {
    observedWeight += RISK_WEIGHTS.heat;
    let pts = 0;
    let timeEst: string | null = null;
    let timeSrc: "immediate" | "estimate" | "unknown" = "unknown";
    let mitigation =
      "Monitor heat gauge and keep clear of stellar coronae during heavy module load.";

    if (tempStateLower === "critical" || (internalK !== null && internalK >= 1500)) {
      pts = RISK_WEIGHTS.heat;
      timeEst = "immediate (critical thermal damage band)";
      timeSrc = "immediate";
      mitigation =
        "Shut down high-heat modules and move away from the star immediately.";
    } else if (
      tempStateLower === "overheated" ||
      (internalK !== null && internalK > overheatAt)
    ) {
      pts = 20;
      timeEst = "immediate (heat building above overheat_at threshold)";
      timeSrc = "immediate";
      mitigation =
        "Move away from the star and reduce active module thermal load now.";
    } else if (internalK !== null && internalK >= overheatAt * 0.85) {
      pts = 12;
      const marginK = round1(overheatAt - internalK);
      timeEst = `${marginK} K thermal margin below ${overheatAt} K overheat threshold [estimate]`;
      timeSrc = "estimate";
      mitigation =
        "Avoid activating additional high-heat modules or casting until temperature drops.";
    } else if (internalK !== null && internalK >= overheatAt * 0.7) {
      pts = 5;
      const marginK = round1(overheatAt - internalK);
      timeEst = `${marginK} K below ${overheatAt} K threshold [estimate]`;
      timeSrc = "estimate";
    }

    if (pts > 0) {
      totalPoints += pts;
      hazards.push({
        hazard: "heat",
        points: pts,
        max_points: RISK_WEIGHTS.heat,
        urgencyOrder: pts >= 20 ? 2 : 5,
        datum:
          internalK !== null
            ? `Internal temperature ${round1(internalK)} K vs ${overheatAt} K overheat_at (state: ${tempState ?? "unknown"})`
            : `Temperature state: ${tempState}`,
        time_to_critical_estimate: timeEst,
        time_source: timeSrc,
        mitigation,
      });
    }
  } else {
    missing.push("temperature (internal_k / state)");
  }

  // 3. Fuel (get_vitals)
  const fuelMins = finiteNum(ship?.fuel?.estimated_minutes_remaining);
  const fuelCurrent = finiteNum(ship?.fuel?.current);
  const fuelCap = finiteNum(ship?.fuel?.capacity);
  const fuelDepleted =
    fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0;

  if (fuelMins !== null || fuelDepleted) {
    observedWeight += RISK_WEIGHTS.fuel;
    let pts = 0;
    let timeEst: string | null = null;
    let timeSrc: "immediate" | "estimate" | "unknown" = "estimate";
    let datum = "";
    let mitigation = "Top up Fuel Bays before extending the session.";

    if (fuelDepleted) {
      pts = RISK_WEIGHTS.fuel;
      timeEst = "immediate (0 fuel remaining)";
      timeSrc = "immediate";
      datum = `Fuel tanks depleted (0 / ${fuelCap})`;
      mitigation =
        "Refuel immediately or dock before powergrid and shields drop completely.";
    } else if (fuelMins !== null) {
      const roundedMins = Math.round(fuelMins);
      const hours = round1(fuelMins / 60);
      datum = `Estimated fuel remaining: ${roundedMins} min (${hours} h) [estimate]`;
      if (fuelMins < 30) {
        pts = 20;
        timeEst = `~${roundedMins} min until fuel depletion [estimate]`;
        mitigation =
          "Abort extra runs and refuel or dock immediately (under 30 min reserve).";
      } else if (fuelMins < 60) {
        pts = 14;
        timeEst = `~${roundedMins} min (${hours} h) until depletion [estimate]`;
        mitigation = "Return to refuel soon before crossing the 30 min critical mark.";
      } else if (fuelMins < 120) {
        pts = 8;
        timeEst = `~${hours} h (${roundedMins} min) until depletion [estimate]`;
        mitigation = "Plan a refuel stop before starting long runs or logging off.";
      } else if (fuelMins < 240) {
        pts = 3;
        timeEst = `~${hours} h remaining at current burn [estimate]`;
      }
    }

    if (pts > 0) {
      totalPoints += pts;
      hazards.push({
        hazard: "fuel",
        points: pts,
        max_points: RISK_WEIGHTS.fuel,
        urgencyOrder: pts >= 20 ? 3 : 6,
        datum,
        time_to_critical_estimate: timeEst,
        time_source: timeSrc,
        mitigation,
      });
    }
  } else {
    missing.push("fuel_minutes_left");
  }

  // 4. Hull integrity
  const hullPct = finiteNum(ship?.hull_percent);
  if (hullPct !== null) {
    observedWeight += RISK_WEIGHTS.hull;
    let pts = 0;
    let mitigation = "Repair hull at a safe dock before taking further risk.";
    if (hullPct < 25) {
      pts = RISK_WEIGHTS.hull;
      mitigation = "Hull critically damaged (<25%): dock and repair immediately.";
    } else if (hullPct < ALERT_THRESHOLDS.hullMinPercent) {
      pts = 12;
      mitigation = "Hull below 50%: dock and repair before continuing risky runs.";
    } else if (hullPct < 75) {
      pts = 6;
    } else if (hullPct < 90) {
      pts = 2;
    }

    if (pts > 0) {
      totalPoints += pts;
      hazards.push({
        hazard: "hull",
        points: pts,
        max_points: RISK_WEIGHTS.hull,
        urgencyOrder: pts >= 12 ? 3 : 7,
        datum: `Hull integrity at ${round1(hullPct)}%`,
        time_to_critical_estimate:
          pts >= 12
            ? "already below 50% safety floor (depends on incoming damage)"
            : null,
        time_source: pts >= 12 ? "immediate" : "unknown",
        mitigation,
      });
    }
  } else {
    missing.push("hull_percent");
  }

  // 5. Cargo saturation
  const cargoUsed = finiteNum(ship?.cargo?.used_m3);
  const cargoCap = finiteNum(ship?.cargo?.capacity_m3);
  if (cargoUsed !== null && cargoCap !== null && cargoCap > 0) {
    observedWeight += RISK_WEIGHTS.cargo;
    const fillPct = round1((cargoUsed / cargoCap) * 100);
    let pts = 0;
    if (fillPct >= 98) pts = RISK_WEIGHTS.cargo;
    else if (fillPct > ALERT_THRESHOLDS.cargoMaxPercent) pts = 3;
    else if (fillPct >= 85) pts = 1;

    if (pts > 0) {
      totalPoints += pts;
      hazards.push({
        hazard: "cargo",
        points: pts,
        max_points: RISK_WEIGHTS.cargo,
        urgencyOrder: 8,
        datum: `Cargo hold ${fillPct}% full (${round1(cargoUsed)} / ${round1(cargoCap)} m³)`,
        time_to_critical_estimate:
          fillPct >= 98 ? "immediate (hold virtually full)" : null,
        time_source: fillPct >= 98 ? "immediate" : "unknown",
        mitigation:
          "Offload, refine, or run loot_triage to identify low-density non-fuel cargo.",
      });
    }
  } else {
    missing.push("cargo_capacity");
  }

  // 6. Opt-in journal trends (increasing 7-day recurring alerts)
  if (input.journalEnabled === true) {
    observedWeight += RISK_WEIGHTS.journal_trends;
    const increasing = trends.filter((t) => t.trend === "increasing");
    if (increasing.length > 0) {
      const pts = Math.min(RISK_WEIGHTS.journal_trends, increasing.length * 2);
      totalPoints += pts;
      hazards.push({
        hazard: "journal_trends",
        points: pts,
        max_points: RISK_WEIGHTS.journal_trends,
        urgencyOrder: 9,
        datum: `Increasing 7-day alert trend(s) in local journal: ${increasing.map((t) => `${t.code} (${t.first_half_count}->${t.second_half_count})`).join(", ")}`,
        time_to_critical_estimate: "multi-session upward trend [estimate]",
        time_source: "estimate",
        mitigation:
          "Review recurring hazard causes in get_briefing or the offline dashboard before longer runs.",
      });
    }
  } else {
    missing.push("journal_history (opt-in MUADDIB_JOURNAL=1 off)");
  }

  const score = Math.max(0, Math.min(100, Math.round(totalPoints)));
  const band = classifyRiskBand(score);
  const coverageRatio = maxWeight > 0 ? observedWeight / maxWeight : 0;

  let confidence: RiskConfidence;
  if (coverageRatio >= 0.8) {
    confidence = "high";
  } else if (coverageRatio >= 0.5) {
    confidence = "medium";
  } else {
    confidence = "low";
  }

  const confidenceNote =
    missing.length === 0
      ? `All telemetry signals observed (${observedWeight}/${maxWeight} weight).`
      : `Score computed strictly from available signals (${observedWeight}/${maxWeight} weight); missing: ${missing.join(", ")}.`;

  hazards.sort(
    (a, b) =>
      b.points - a.points ||
      a.urgencyOrder - b.urgencyOrder ||
      a.hazard.localeCompare(b.hazard),
  );

  const rankedHazards: RiskHazardEntry[] = hazards.map((h, idx) => ({
    rank: idx + 1,
    hazard: h.hazard,
    points: h.points,
    max_points: h.max_points,
    datum: h.datum,
    time_to_critical_estimate: h.time_to_critical_estimate,
    time_source: h.time_source,
    mitigation: h.mitigation,
  }));

  const mitigations = [...new Set(rankedHazards.map((h) => h.mitigation))];

  const headline =
    rankedHazards.length > 0
      ? `Session risk ${score}/100 (${band}, ${confidence} confidence) — top threat: ${rankedHazards[0].datum}.`
      : `Session risk ${score}/100 (${band}, ${confidence} confidence) — no active hazards detected in observed telemetry.`;

  return stripForbiddenFields({
    score,
    band,
    confidence,
    confidence_note: confidenceNote,
    observed_weight: observedWeight,
    max_weight: maxWeight,
    headline,
    what_kills_you_first: rankedHazards,
    mitigations,
    missing_telemetry: missing,
    weights_used: RISK_WEIGHTS,
  });
}

export async function composeRiskForecast(
  bridge: Bridge,
  options: ComposeRiskForecastOptions = {},
): Promise<RiskForecastResult> {
  const nowFn = options.now ?? options.journal?.now ?? (() => new Date());

  const ship = await bridge.request<ShipStateLike>("ship_state");

  let targets: RiskForecastInput["targets"] = null;
  if (typeof bridge.callAllowlistedDownstream === "function") {
    try {
      targets = await bridge.callAllowlistedDownstream<
        RiskForecastInput["targets"]
      >("list_targets");
    } catch {
      targets = null;
    }
  }

  const journalEnabled = isJournalEnabled(options.journal);
  let recurringTrends: RecurringAlertTrend[] = [];
  if (journalEnabled) {
    try {
      const entries: JournalEntry[] = readJournalEntries(options.journal).entries;
      recurringTrends = analyzeSevenDayHistory(entries, [], {
        enabled: true,
        now: nowFn(),
      }).recurring_alerts;
    } catch {
      recurringTrends = [];
    }
  }

  return evaluateRiskForecast({
    ship,
    targets,
    recurringTrends,
    journalEnabled,
  });
}
