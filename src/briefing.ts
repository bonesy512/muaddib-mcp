import {
  type AdviceObjectivesInput,
  type AdviceResult,
  RECURRING_ALERT_MIN_COUNT,
  evaluateAdvice,
} from "./advise.js";
import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type AnomalyDetectionReport,
  type SevenDayHistorySummary,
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
import { type StatusBriefing, composeStatus } from "./status.js";

export interface BriefingJournalPattern {
  code: string;
  count: number;
  latest_timestamp: string;
}

export interface DailyBriefing {
  headline: string;
  narration_seconds_target: 30;
  goal?: string;
  ship_snapshot: {
    hull_percent: number | null;
    fuel_hours_estimate: number | null;
    fuel_source: "estimate" | "unknown";
    cargo_fill_percent: number | null;
    internal_k: number | null;
    temperature_state: string | null;
    shield_fitted: boolean;
    shield_active: boolean;
    logoff_verdict: "safe" | "risky" | "unsafe";
  };
  urgent_alerts: Array<{
    severity: "critical" | "warning";
    action: string;
    why: string;
  }>;
  top_actions: Array<{
    rank: number;
    severity: string;
    action: string;
    tool_hint: string;
  }>;
  objectives_summary: {
    active_count: number;
    next_steps: Array<{
      objective: string;
      next_step: string;
      progress: string;
    }>;
  };
  near_miss_crafting: Array<{
    name: string;
    facility: string;
    missing_count: number;
    missing_inputs: string[];
  }>;
  journal_patterns: {
    enabled: boolean;
    recurring_alerts: BriefingJournalPattern[];
  };
  history_7d: SevenDayHistorySummary;
  anomalies: AnomalyDetectionReport;
  risk_forecast: {
    score: number;
    band: RiskBand;
    confidence: RiskConfidence;
    headline: string;
    top_hazard: string | null;
    missing_telemetry: string[];
  };
  talking_points: string[];
}

export interface ComposeBriefingOptions {
  goal?: string;
  offlineHours?: number;
  journal?: JournalOptions;
  now?: () => Date;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function extractRecurringJournalPatterns(
  entries: readonly JournalEntry[],
): BriefingJournalPattern[] {
  const counts = new Map<string, { count: number; latest: string }>();
  for (const entry of entries) {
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

  return [...counts.entries()]
    .filter(([, info]) => info.count >= RECURRING_ALERT_MIN_COUNT)
    .map(([code, info]) => ({
      code,
      count: info.count,
      latest_timestamp: info.latest,
    }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/**
 * Pure deterministic composer for `get_briefing`.
 * Produces a short structured daily briefing an AI can narrate in ~30 seconds,
 * tracing every fact strictly to telemetry (fuel labeled estimate, fuel never
 * counted as a crafting ingredient, zero fabricated yields).
 */
export function evaluateBriefing(input: {
  status: StatusBriefing;
  logoff: SafeToLogOffReport;
  objectives: AdviceObjectivesInput;
  advice: AdviceResult;
  journalEnabled: boolean;
  journalEntries?: JournalEntry[];
  riskForecast?: RiskForecastResult | null;
  now?: Date;
  goal?: string;
}): DailyBriefing {
  const {
    status,
    logoff,
    objectives,
    advice,
    journalEnabled,
    journalEntries = [],
    riskForecast: providedRisk,
    now,
    goal,
  } = input;

  const fuelMins = status.ship.fuel.estimated_minutes_remaining;
  const fuelHours =
    typeof fuelMins === "number" && Number.isFinite(fuelMins)
      ? round1(fuelMins / 60)
      : null;

  const shipSnapshot: DailyBriefing["ship_snapshot"] = {
    hull_percent: status.ship.hull_percent,
    fuel_hours_estimate: fuelHours,
    fuel_source: fuelHours !== null ? "estimate" : "unknown",
    cargo_fill_percent: status.ship.cargo.fill_percent,
    internal_k: status.ship.temperature?.internal_k ?? null,
    temperature_state: status.ship.temperature?.state ?? null,
    shield_fitted: logoff.shield_endurance.fitted,
    shield_active: logoff.shield_endurance.active,
    logoff_verdict: logoff.verdict,
  };

  const urgentAlerts = advice.actions
    .filter(
      (a): a is typeof a & { severity: "critical" | "warning" } =>
        a.severity === "critical" || a.severity === "warning",
    )
    .slice(0, 4)
    .map((a) => ({
      severity: a.severity,
      action: a.action,
      why: a.why,
    }));

  const topActions = advice.actions.slice(0, 4).map((a) => ({
    rank: a.rank,
    severity: a.severity,
    action: a.action,
    tool_hint: a.tool_hint,
  }));

  const rawObjectives = Array.isArray(objectives.objectives)
    ? objectives.objectives
    : [];
  const activeObjectives = rawObjectives.filter((o) => o.done !== true);
  const nextSteps: DailyBriefing["objectives_summary"]["next_steps"] = [];
  for (const obj of activeObjectives) {
    const steps = Array.isArray(obj.steps) ? obj.steps : [];
    const next = steps.find((s) => s.done !== true);
    if (!next) continue;
    const doneCount = steps.filter((s) => s.done === true).length;
    nextSteps.push({
      objective: obj.title,
      next_step: next.label,
      progress: `${doneCount}/${steps.length}`,
    });
    if (nextSteps.length >= 3) break;
  }

  const nearMissCrafting = [...status.near_miss_schemas]
    .sort((a, b) => a.missing_count - b.missing_count || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map((s) => ({
      name: s.name,
      facility: s.facility,
      missing_count: s.missing_count,
      missing_inputs: s.missing.map((m) =>
        m.producible && m.produced_by
          ? `${m.name} (producible via ${m.produced_by.facility})`
          : m.name,
      ),
    }));

  const recurringAlerts = journalEnabled
    ? extractRecurringJournalPatterns(journalEntries)
    : [];

  const history7d = analyzeSevenDayHistory(
    journalEnabled ? journalEntries : [],
    rawObjectives,
    { enabled: journalEnabled, now },
  );

  const anomalies = detectJournalAnomalies(
    journalEnabled ? journalEntries : [],
    {
      now,
      currentFuelBurnPerMin: status.ship.fuel.burn_rate_per_min,
    },
  );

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
      recurringTrends: history7d.recurring_alerts,
      journalEnabled,
    });

  const criticalAlerts = urgentAlerts.filter((a) => a.severity === "critical");
  const warningAlerts = urgentAlerts.filter((a) => a.severity === "warning");

  let headline: string;
  if (criticalAlerts.length > 0) {
    headline = `${criticalAlerts.length} critical alert${criticalAlerts.length === 1 ? "" : "s"}: ${criticalAlerts[0].action}`;
  } else if (warningAlerts.length > 0) {
    headline = `No critical emergencies; ${warningAlerts.length} warning${warningAlerts.length === 1 ? "" : "s"} to review (${warningAlerts[0].action})`;
  } else if (nearMissCrafting.length > 0) {
    headline = `Ship nominal; closest crafting opportunity is "${nearMissCrafting[0].name}" on ${nearMissCrafting[0].facility} (missing ${nearMissCrafting[0].missing_count}).`;
  } else if (nextSteps.length > 0) {
    headline = `Ship nominal; next objective step is "${nextSteps[0].next_step}" (${nextSteps[0].objective}).`;
  } else {
    headline = "Ship nominal with no urgent alerts or pending crafting opportunities.";
  }

  const talkingPoints: string[] = [];
  const vitalsParts: string[] = [];
  if (shipSnapshot.hull_percent !== null) {
    vitalsParts.push(`hull ${shipSnapshot.hull_percent}%`);
  }
  if (shipSnapshot.fuel_hours_estimate !== null) {
    vitalsParts.push(`~${shipSnapshot.fuel_hours_estimate} h fuel [estimate]`);
  }
  if (shipSnapshot.cargo_fill_percent !== null) {
    vitalsParts.push(`cargo ${shipSnapshot.cargo_fill_percent}% full`);
  }
  if (shipSnapshot.internal_k !== null) {
    vitalsParts.push(`temp ${shipSnapshot.internal_k} K`);
  }
  talkingPoints.push(
    vitalsParts.length > 0
      ? `Ship status: ${vitalsParts.join(", ")}; log-off verdict is ${shipSnapshot.logoff_verdict}.`
      : `Log-off verdict is ${shipSnapshot.logoff_verdict}.`,
  );

  if (urgentAlerts.length > 0) {
    talkingPoints.push(
      `Priority ${urgentAlerts[0].severity}: ${urgentAlerts[0].action}`,
    );
  }
  talkingPoints.push(riskForecast.headline);
  if (nextSteps.length > 0) {
    talkingPoints.push(
      `Top objective (${nextSteps[0].objective}, ${nextSteps[0].progress}): ${nextSteps[0].next_step}.`,
    );
  }
  if (nearMissCrafting.length > 0) {
    const first = nearMissCrafting[0];
    talkingPoints.push(
      `Closest craft: "${first.name}" on ${first.facility} needs ${first.missing_inputs.join(", ") || `${first.missing_count} input(s)`} (non-fuel cargo only).`,
    );
  }
  if (anomalies.anomalies.length > 0) {
    talkingPoints.push(`Anomaly: ${anomalies.anomalies[0].summary}`);
  } else if (recurringAlerts.length > 0) {
    const top = recurringAlerts[0];
    const trendEntry = history7d.recurring_alerts.find((r) => r.code === top.code);
    const trendNote = trendEntry ? `, trend ${trendEntry.trend} [estimate]` : "";
    talkingPoints.push(
      `Journal pattern: "${top.code}" fired ${top.count} times recently${trendNote} (latest ${top.latest_timestamp}).`,
    );
  } else if (journalEnabled && history7d.sessions_count > 0) {
    talkingPoints.push(
      `7-day history: ${history7d.sessions_count} session(s), ${history7d.total_watch_time_minutes} min watched (${history7d.watch_time_source}).`,
    );
  }

  return stripForbiddenFields({
    headline,
    narration_seconds_target: 30 as const,
    ...(goal && goal.trim() ? { goal: goal.trim() } : {}),
    ship_snapshot: shipSnapshot,
    urgent_alerts: urgentAlerts,
    top_actions: topActions,
    objectives_summary: {
      active_count: activeObjectives.length,
      next_steps: nextSteps,
    },
    near_miss_crafting: nearMissCrafting,
    journal_patterns: {
      enabled: journalEnabled,
      recurring_alerts: recurringAlerts,
    },
    history_7d: history7d,
    anomalies,
    risk_forecast: {
      score: riskForecast.score,
      band: riskForecast.band,
      confidence: riskForecast.confidence,
      headline: riskForecast.headline,
      top_hazard: riskForecast.what_kills_you_first[0]?.hazard ?? null,
      missing_telemetry: riskForecast.missing_telemetry,
    },
    talking_points: talkingPoints.slice(0, 5),
  });
}

export async function composeBriefing(
  bridge: Bridge,
  options: ComposeBriefingOptions = {},
): Promise<DailyBriefing> {
  const trimmedGoal =
    typeof options.goal === "string" ? options.goal.trim() : "";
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

  const sessionPlan: SessionPlan | null = trimmedGoal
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
  const historyPreview = analyzeSevenDayHistory(
    journalEnabled ? journalEntries : [],
    [],
    { enabled: journalEnabled, now: nowDate },
  );
  const riskForecast = evaluateRiskForecast({
    ship: {
      hull_percent: status.ship.hull_percent,
      fuel: status.ship.fuel,
      cargo: status.ship.cargo,
      displacement_shield: status.ship.displacement_shield,
      temperature: status.ship.temperature,
    },
    targets,
    recurringTrends: historyPreview.recurring_alerts,
    journalEnabled,
  });

  const advice = evaluateAdvice({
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

  return evaluateBriefing({
    status,
    logoff,
    objectives,
    advice,
    journalEnabled,
    journalEntries,
    riskForecast,
    now: nowDate,
    goal: trimmedGoal || undefined,
  });
}
