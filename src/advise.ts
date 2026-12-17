import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type AnomalyDetectionReport,
  analyzeSevenDayHistory,
  detectJournalAnomalies,
} from "./history.js";
import {
  type JournalEntry,
  type JournalOptions,
  isJournalEnabled,
  readJournalEntries,
} from "./journal.js";
import {
  DEFAULT_OFFLINE_HOURS,
  type SafeToLogOffReport,
  composeSafeToLogOff,
} from "./logoff.js";
import { type SessionPlan, composeSessionPlan } from "./planner.js";
import {
  type RiskBand,
  type RiskConfidence,
  type RiskForecastResult,
  evaluateRiskForecast,
} from "./risk.js";
import {
  ALERT_THRESHOLDS,
  type StatusBriefing,
  composeStatus,
} from "./status.js";
import { FUEL_CRITICAL_MINUTES } from "./watch.js";

export const RECURRING_ALERT_MIN_COUNT = 2;

export type AdviceSeverity = "critical" | "warning" | "opportunity" | "info";

export interface AdviceAction {
  rank: number;
  severity: AdviceSeverity;
  action: string;
  why: string;
  tool_hint: string;
}

export interface AdviceRiskSummary {
  score: number;
  band: RiskBand;
  confidence: RiskConfidence;
  headline: string;
  top_hazard: string | null;
}

export interface AdviceResult {
  goal?: string;
  actions: AdviceAction[];
  summary: string;
  anomalies?: AnomalyDetectionReport;
  risk_forecast?: AdviceRiskSummary;
}

export interface AdviceObjectivesInput {
  objectives?: Array<{
    title: string;
    done?: boolean;
    steps?: Array<{
      label: string;
      done?: boolean;
    }>;
  }>;
}

export interface ComposeAdviceOptions {
  journal?: JournalOptions;
  offlineHours?: number;
  now?: () => Date;
}

interface CandidateAction {
  priority: number;
  severity: AdviceSeverity;
  action: string;
  why: string;
  tool_hint: string;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function patternActionForCode(
  code: string,
  count: number,
  latestTimestamp: string,
): CandidateAction {
  const suffix = `Local journal recorded ${count} past watch_alert "${code}" event(s) (most recent: ${latestTimestamp}).`;
  switch (code) {
    case "overheat":
      return {
        priority: 30,
        severity: "warning",
        action:
          "Address recurring overheat pattern: review high-heat modules and keep greater distance from stars before extended runs.",
        why: suffix,
        tool_hint: "get_ship_state",
      };
    case "low_fuel_30m":
    case "low_fuel_2h":
      return {
        priority: 31,
        severity: "warning",
        action:
          "Address recurring low-fuel pattern: plan earlier refuel stops and keep extra fuel margin in Fuel Bays.",
        why: suffix,
        tool_hint: "get_ship_state",
      };
    case "hull_drop":
      return {
        priority: 32,
        severity: "warning",
        action:
          "Address recurring hull-damage pattern: repair before undocking and inspect thermal or hazard exposure.",
        why: suffix,
        tool_hint: "get_ship_state",
      };
    case "cargo_nearly_full":
      return {
        priority: 33,
        severity: "warning",
        action:
          "Address recurring full-cargo pattern: offload or refine materials before heading out on gathering runs.",
        why: suffix,
        tool_hint: "get_inventory",
      };
    default:
      return {
        priority: 34,
        severity: "warning",
        action: `Review recurring "${code}" alert pattern from recent sessions.`,
        why: suffix,
        tool_hint: "get_status",
      };
  }
}

/**
 * Pure deterministic rules engine for `advise(goal?)`.
 * Priority order:
 *   1. Critical alerts (overheat, fuel < 30 min, hull < 50%) -> severity "critical"
 *   2. Warnings: non-critical alerts, log-off risk (shield endurance < 8h or inactive),
 *      and recurring journal watch_alert patterns -> severity "warning"
 *   3. Crafting opportunities: near-miss schemas (1-2 missing inputs) and matched
 *      goal craft/session steps -> severity "opportunity"
 *   4. Active objective next steps -> severity "info"
 *
 * Every action traces directly to a returned datum; no game facts are invented.
 */
export function evaluateAdvice(input: {
  status: StatusBriefing;
  logoff: SafeToLogOffReport;
  objectives: AdviceObjectivesInput;
  sessionPlan?: SessionPlan | null;
  journalEntries?: JournalEntry[];
  journalEnabled?: boolean;
  riskForecast?: RiskForecastResult | null;
  now?: Date;
  goal?: string;
}): AdviceResult {
  const {
    status,
    logoff,
    objectives,
    sessionPlan,
    journalEntries,
    journalEnabled,
    riskForecast: providedRisk,
    now,
    goal,
  } = input;
  const candidates: CandidateAction[] = [];

  const riskForecast =
    providedRisk ??
    evaluateRiskForecast({
      ship: {
        hull_percent: status.ship.hull_percent,
        fuel: status.ship.fuel,
        cargo: status.ship.cargo,
        displacement_shield: status.ship.displacement_shield,
        temperature: status.ship.temperature,
      },
      targets: null,
      recurringTrends:
        journalEnabled && Array.isArray(journalEntries)
          ? analyzeSevenDayHistory(journalEntries, [], {
              enabled: true,
              now,
            }).recurring_alerts
          : [],
      journalEnabled: journalEnabled === true,
    });

  // Wire high/critical session risk (and any active hostile lock/attack) at the top of advise ranking.
  const topHazard = riskForecast.what_kills_you_first[0] ?? null;
  if (topHazard && topHazard.hazard === "hostiles") {
    candidates.push({
      priority: 5,
      severity: topHazard.points >= 25 ? "critical" : "warning",
      action: topHazard.mitigation,
      why: riskForecast.headline,
      tool_hint: "risk_forecast",
    });
  } else if (riskForecast.band === "critical" || riskForecast.band === "high") {
    candidates.push({
      priority: riskForecast.band === "critical" ? 9 : 19,
      severity: riskForecast.band === "critical" ? "critical" : "warning",
      action:
        topHazard?.mitigation ??
        "Reduce session risk exposure before continuing.",
      why: riskForecast.headline,
      tool_hint: "risk_forecast",
    });
  }

  // Track which critical conditions already fired so we do not duplicate them as warnings.
  let hasCriticalHeat = false;
  let hasCriticalFuel = false;
  let hasCriticalHull = false;

  // --- Tier 1: Critical alerts (heat, fuel < 30 min, hull < 50%) ---
  const temp = status.ship.temperature;
  const overheatAlert = status.alerts.find((a) => a.code === "overheat");
  if (overheatAlert) {
    hasCriticalHeat = true;
    candidates.push({
      priority: 10,
      severity: "critical",
      action:
        "Cool ship immediately: move away from the star and shut down heat-generating modules.",
      why: overheatAlert.message,
      tool_hint: "get_ship_state",
    });
  } else if (
    temp &&
    ((typeof temp.internal_k === "number" &&
      temp.internal_k > (temp.overheat_at_k ?? ALERT_THRESHOLDS.defaultOverheatK)) ||
      (typeof temp.state === "string" &&
        ["overheated", "critical"].includes(temp.state.toLowerCase())))
  ) {
    hasCriticalHeat = true;
    candidates.push({
      priority: 10,
      severity: "critical",
      action:
        "Cool ship immediately: move away from the star and shut down heat-generating modules.",
      why:
        typeof temp.internal_k === "number"
          ? `Internal temperature ${round1(temp.internal_k)} K exceeds overheat threshold (${temp.overheat_at_k ?? ALERT_THRESHOLDS.defaultOverheatK} K).`
          : `Ship temperature state is ${temp.state}.`,
      tool_hint: "get_ship_state",
    });
  }

  const fuelMins = status.ship.fuel.estimated_minutes_remaining;
  const fuelCurrent = status.ship.fuel.current;
  const fuelCap = status.ship.fuel.capacity;
  const fuelDepleted =
    typeof fuelCurrent === "number" &&
    typeof fuelCap === "number" &&
    fuelCap > 0 &&
    fuelCurrent <= 0;

  if (
    fuelDepleted ||
    (typeof fuelMins === "number" && fuelMins < FUEL_CRITICAL_MINUTES)
  ) {
    hasCriticalFuel = true;
    candidates.push({
      priority: 11,
      severity: "critical",
      action: "Refuel immediately or dock before ship power and shields drop.",
      why: fuelDepleted
        ? `Fuel tanks are depleted (0 / ${fuelCap} remaining).`
        : `Estimated fuel remaining is ${Math.round(fuelMins!)} min (${round1(fuelMins! / 60)} h), under the ${FUEL_CRITICAL_MINUTES} min critical threshold.`,
      tool_hint: "get_ship_state",
    });
  }

  const hullPct = status.ship.hull_percent;
  const hullAlert = status.alerts.find((a) => a.code === "low_hull");
  if (
    hullAlert ||
    (typeof hullPct === "number" && hullPct < ALERT_THRESHOLDS.hullMinPercent)
  ) {
    hasCriticalHull = true;
    candidates.push({
      priority: 12,
      severity: "critical",
      action: "Dock and repair your hull before taking additional risk.",
      why:
        hullAlert?.message ??
        `Hull integrity is ${round1(hullPct!)}%, below the ${ALERT_THRESHOLDS.hullMinPercent}% threshold.`,
      tool_hint: "get_ship_state",
    });
  }

  // --- Tier 2: Warnings (non-critical alerts & log-off risk) ---
  const lowFuelAlert = status.alerts.find((a) => a.code === "low_fuel");
  if (lowFuelAlert && !hasCriticalFuel) {
    candidates.push({
      priority: 20,
      severity: "warning",
      action: "Refuel Fuel Bays soon before runway drops into critical range.",
      why: lowFuelAlert.message,
      tool_hint: "get_ship_state",
    });
  }

  const cargoAlert = status.alerts.find((a) => a.code === "cargo_nearly_full");
  if (cargoAlert) {
    candidates.push({
      priority: 21,
      severity: "warning",
      action: "Offload or refine cargo to free hold space.",
      why: cargoAlert.message,
      tool_hint: "get_inventory",
    });
  }

  // Log-off risk if displacement shield endurance < offline_hours (8h default) or shield inactive/unfitted
  const shieldEnd = logoff.shield_endurance;
  if (!shieldEnd.fitted) {
    candidates.push({
      priority: 22,
      severity: "warning",
      action:
        "Dock at a safe structure or fit a Displacement Shield before logging off.",
      why: `safe_to_log_off verdict is "${logoff.verdict}": no Displacement Shield is fitted.`,
      tool_hint: "safe_to_log_off",
    });
  } else if (!shieldEnd.active) {
    candidates.push({
      priority: 22,
      severity: "warning",
      action:
        "Raise (activate) your Displacement Shield or dock before logging off.",
      why: `safe_to_log_off verdict is "${logoff.verdict}": Displacement Shield is fitted but inactive.`,
      tool_hint: "safe_to_log_off",
    });
  }

  if (
    shieldEnd.estimated_hours !== null &&
    shieldEnd.estimated_hours < logoff.offline_hours &&
    !hasCriticalFuel
  ) {
    candidates.push({
      priority: 23,
      severity: "warning",
      action: `Refuel or dock before logging off for ${logoff.offline_hours} h: shield fuel endurance is below ${logoff.offline_hours} h.`,
      why: `safe_to_log_off estimates ${shieldEnd.estimated_hours} h [estimate] fuel endurance (< ${logoff.offline_hours} h target).`,
      tool_hint: "safe_to_log_off",
    });
  } else if (
    logoff.verdict === "risky" &&
    !hasCriticalHeat &&
    !hasCriticalHull &&
    logoff.reasons.length > 0
  ) {
    candidates.push({
      priority: 24,
      severity: "warning",
      action:
        logoff.checklist[0] ??
        "Review pre-logoff checklist before leaving ship unattended.",
      why: `safe_to_log_off verdict is "risky": ${logoff.reasons[0]}`,
      tool_hint: "safe_to_log_off",
    });
  }

  // --- Tier 2b: Journal-aware recurring risk patterns (only when journal entries provided) ---
  if (Array.isArray(journalEntries) && journalEntries.length > 0) {
    const counts = new Map<string, { count: number; latest: string }>();
    for (const entry of journalEntries) {
      if (entry.event !== "watch_alert" || !Array.isArray(entry.alerts)) {
        continue;
      }
      const ts = typeof entry.timestamp === "string" ? entry.timestamp : "unknown";
      for (const a of entry.alerts as Array<{ code?: unknown }>) {
        if (typeof a?.code !== "string" || !a.code) continue;
        const prev = counts.get(a.code);
        counts.set(a.code, {
          count: (prev?.count ?? 0) + 1,
          latest: ts,
        });
      }
    }

    for (const [code, info] of counts.entries()) {
      if (info.count >= RECURRING_ALERT_MIN_COUNT) {
        candidates.push(patternActionForCode(code, info.count, info.latest));
      }
    }
  }

  // --- Tier 2c: Statistical anomaly detection over journal history (quiet if < 3 sessions) ---
  const hasJournalContext =
    journalEnabled === true ||
    (Array.isArray(journalEntries) && journalEntries.length > 0);
  const anomalyReport = hasJournalContext
    ? detectJournalAnomalies(journalEntries ?? [], {
        now,
        currentFuelBurnPerMin: status.ship.fuel.burn_rate_per_min,
      })
    : detectJournalAnomalies([], { now });

  for (let i = 0; i < anomalyReport.anomalies.length; i++) {
    const anomaly = anomalyReport.anomalies[i];
    candidates.push({
      priority: 35 + i,
      severity: anomaly.severity === "critical" ? "warning" : "warning",
      action:
        anomaly.code === "fuel_burn_rate_change"
          ? "Investigate fuel burn rate outlier: verify active modules, engine load, or thermal stress."
          : anomaly.code === "heat_event_clustering"
            ? "Investigate clustered overheat events: review star proximity and sustained thermal load."
            : "Investigate alert frequency spike relative to your 7-day journal baseline.",
      why: anomaly.summary,
      tool_hint: "get_briefing",
    });
  }

  // --- Tier 3: Opportunities (near-miss schemas missing 1-2 inputs + matched goal craft steps) ---
  if (sessionPlan) {
    if (sessionPlan.matched && sessionPlan.ordered_next_steps.length > 0) {
      const topSteps = sessionPlan.ordered_next_steps
        .filter((s) => s.action !== "objective")
        .slice(0, 3);
      for (let i = 0; i < topSteps.length; i++) {
        const step = topSteps[i];
        candidates.push({
          priority: 40 + i,
          severity: "opportunity",
          action: step.description,
          why: `Goal "${sessionPlan.goal}" matched ${sessionPlan.goal_state?.matched_recipe ? `recipe "${sessionPlan.goal_state.matched_recipe}"` : "active objectives"}.`,
          tool_hint: step.action === "resolve_blocker" ? "plan_craft" : "plan_session",
        });
      }
    } else if (!sessionPlan.matched) {
      const closest = [
        ...(sessionPlan.closest_matches?.schemas ?? []),
        ...(sessionPlan.closest_matches?.objectives ?? []),
      ].slice(0, 4);
      candidates.push({
        priority: 49,
        severity: "info",
        action:
          closest.length > 0
            ? `Clarify goal "${sessionPlan.goal}" — closest known targets: ${closest.join(", ")}.`
            : `No objective or schema matched goal "${sessionPlan.goal}"; inspect objectives or craftable schemas directly.`,
        why:
          sessionPlan.message ??
          `plan_session found no match for "${sessionPlan.goal}" and did not fabricate a plan.`,
        tool_hint: "plan_session",
      });
    }
  }

  const nearMiss = status.near_miss_schemas.filter(
    (s) => s.missing_count >= 1 && s.missing_count <= 2,
  );
  const sortedNearMiss = [...nearMiss].sort(
    (a, b) => a.missing_count - b.missing_count || a.name.localeCompare(b.name),
  );
  for (let i = 0; i < sortedNearMiss.length; i++) {
    const schema = sortedNearMiss[i];
    const missingSummary = schema.missing
      .map((m) =>
        m.producible && m.produced_by
          ? `${m.name} (producible via ${m.produced_by.facility})`
          : m.name,
      )
      .join(", ");
    candidates.push({
      priority: 50 + i,
      severity: "opportunity",
      action: `Plan and craft "${schema.name}" on ${schema.facility} (missing ${schema.missing_count} input${schema.missing_count === 1 ? "" : "s"}).`,
      why: `Near-miss schema needs: ${missingSummary || `${schema.missing_count} input(s)`} (non-fuel cargo only).`,
      tool_hint: "plan_craft",
    });
  }

  // --- Tier 4: Objective next steps ---
  const rawObjectives = Array.isArray(objectives.objectives)
    ? objectives.objectives
    : [];
  let objIndex = 0;
  for (const obj of rawObjectives) {
    if (obj.done === true) continue;
    const steps = Array.isArray(obj.steps) ? obj.steps : [];
    const nextStep = steps.find((s) => s.done !== true);
    if (!nextStep) continue;
    candidates.push({
      priority: 60 + objIndex,
      severity: "info",
      action: `Advance objective "${obj.title}": ${nextStep.label}.`,
      why: `Active incomplete objective step from get_objectives (${steps.filter((s) => s.done === true).length}/${steps.length} done).`,
      tool_hint: "get_objectives",
    });
    objIndex++;
    if (objIndex >= 3) break;
  }

  // Stable deterministic sort by priority
  candidates.sort((a, b) => a.priority - b.priority);

  const actions: AdviceAction[] = candidates.map((c, idx) => ({
    rank: idx + 1,
    severity: c.severity,
    action: c.action,
    why: c.why,
    tool_hint: c.tool_hint,
  }));

  const criticalCount = actions.filter((a) => a.severity === "critical").length;
  const warningCount = actions.filter((a) => a.severity === "warning").length;
  const oppCount = actions.filter((a) => a.severity === "opportunity").length;
  const infoCount = actions.filter((a) => a.severity === "info").length;

  let summary: string;
  if (actions.length === 0) {
    summary =
      "No active alerts, log-off risks, near-miss opportunities, or incomplete objective steps detected from current read-only telemetry.";
  } else {
    const parts: string[] = [];
    if (criticalCount > 0) parts.push(`${criticalCount} critical`);
    if (warningCount > 0) parts.push(`${warningCount} warning`);
    if (oppCount > 0) parts.push(`${oppCount} opportunity`);
    if (infoCount > 0) parts.push(`${infoCount} objective/info`);
    summary = `${actions.length} ranked action(s) (${parts.join(", ")}). Top priority: ${actions[0].action}`;
  }

  return stripForbiddenFields({
    ...(goal && goal.trim() ? { goal: goal.trim() } : {}),
    actions,
    summary,
    anomalies: anomalyReport,
    risk_forecast: {
      score: riskForecast.score,
      band: riskForecast.band,
      confidence: riskForecast.confidence,
      headline: riskForecast.headline,
      top_hazard: topHazard ? topHazard.hazard : null,
    },
  });
}

export async function composeAdvice(
  bridge: Bridge,
  goal?: string,
  options: ComposeAdviceOptions = {},
): Promise<AdviceResult> {
  const trimmedGoal = typeof goal === "string" ? goal.trim() : "";
  const offlineHours = options.offlineHours ?? DEFAULT_OFFLINE_HOURS;
  const nowFn = options.now ?? options.journal?.now ?? (() => new Date());

  const [status, logoff, objectives] = await Promise.all([
    composeStatus(bridge),
    composeSafeToLogOff(bridge, offlineHours),
    bridge.request<AdviceObjectivesInput>("objectives"),
  ]);

  let targets: { attacking_me?: unknown[]; targeted_by?: unknown[] } | null =
    null;
  if (typeof bridge.callAllowlistedDownstream === "function") {
    try {
      targets = await bridge.callAllowlistedDownstream<{
        attacking_me?: unknown[];
        targeted_by?: unknown[];
      }>("list_targets");
    } catch {
      targets = null;
    }
  }

  const sessionPlan = trimmedGoal
    ? await composeSessionPlan(bridge, trimmedGoal)
    : null;

  const journalEnabled = isJournalEnabled(options.journal);
  let journalEntries: JournalEntry[] = [];
  if (journalEnabled) {
    try {
      journalEntries = readJournalEntries(options.journal).entries;
    } catch {
      journalEntries = [];
    }
  }

  const nowDate = nowFn();
  const recurringTrends = journalEnabled
    ? analyzeSevenDayHistory(journalEntries, [], {
        enabled: true,
        now: nowDate,
      }).recurring_alerts
    : [];

  const riskForecast = evaluateRiskForecast({
    ship: {
      hull_percent: status.ship.hull_percent,
      fuel: status.ship.fuel,
      cargo: status.ship.cargo,
      displacement_shield: status.ship.displacement_shield,
      temperature: status.ship.temperature,
    },
    targets,
    recurringTrends,
    journalEnabled,
  });

  return evaluateAdvice({
    status,
    logoff,
    objectives,
    sessionPlan,
    journalEntries,
    journalEnabled,
    riskForecast,
    now: nowDate,
    goal: trimmedGoal || undefined,
  });
}
