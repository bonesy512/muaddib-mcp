import { stripForbiddenFields } from "./bridge.js";
import type { JournalEntry } from "./journal.js";

export const HISTORY_WINDOW_DAYS = 7;
export const ANOMALY_MIN_SESSIONS = 3;
export const ALERT_SPIKE_RATIO_THRESHOLD = 2.0;
export const ALERT_SPIKE_MIN_RECENT_COUNT = 3;
export const FUEL_BURN_CHANGE_PCT_THRESHOLD = 35;
export const HEAT_CLUSTER_MIN_EVENTS = 3;
export const HEAT_CLUSTER_WINDOW_MINUTES = 30;

export type AlertTrend = "increasing" | "decreasing" | "stable";

export interface ObjectiveSnapshot {
  title: string;
  done?: boolean;
  steps?: Array<{ label: string; done?: boolean }>;
}

export interface RecurringAlertTrend {
  code: string;
  count: number;
  first_half_count: number;
  second_half_count: number;
  trend: AlertTrend;
  trend_source: "estimate";
  latest_timestamp: string;
}

export interface SessionGoalHistoryItem {
  goal: string;
  mentions: number;
  first_seen: string;
  last_seen: string;
  matched_objectives: string[];
  completion_signal: "completed" | "in_progress" | "unmatched";
  signal_source: "estimate";
  signal_detail: string;
}

export interface SevenDayHistorySummary {
  enabled: boolean;
  window_days: number;
  sessions_count: number;
  watch_sessions_count: number;
  server_sessions_count: number;
  total_watch_time_seconds: number;
  total_watch_time_minutes: number;
  watch_time_source: "recorded" | "estimate";
  recurring_alerts: RecurringAlertTrend[];
  goals_from_plan_session: SessionGoalHistoryItem[];
  estimate_note: string;
}

export type AnomalyCode =
  | "alert_frequency_spike"
  | "fuel_burn_rate_change"
  | "heat_event_clustering";

export interface JournalAnomaly {
  code: AnomalyCode;
  severity: "warning" | "critical";
  summary: string;
  source: "estimate";
  data: Record<string, number | string | null>;
}

export interface AnomalyDetectionReport {
  status: "quiet" | "active" | "clear";
  session_count: number;
  min_sessions_required: number;
  message: string;
  anomalies: JournalAnomaly[];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseTs(ts: unknown): number | null {
  if (typeof ts !== "string" || !ts.trim()) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function tokensFor(value: string): string[] {
  return normalizeText(value)
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3);
}

/**
 * Finds the best-matching in-game objective for a goal string without ever
 * fabricating completion or progress.
 */
export function matchObjectiveForGoal(
  goal: string,
  objectives: readonly ObjectiveSnapshot[],
  hintTitles: readonly string[] = [],
): ObjectiveSnapshot | null {
  if (objectives.length === 0) return null;
  const normalizedHints = new Set(hintTitles.map(normalizeText).filter(Boolean));
  for (const obj of objectives) {
    if (normalizedHints.has(normalizeText(obj.title))) {
      return obj;
    }
  }

  const normGoal = normalizeText(goal);
  if (!normGoal) return null;
  for (const obj of objectives) {
    const normTitle = normalizeText(obj.title);
    if (
      normTitle &&
      (normTitle === normGoal ||
        normTitle.includes(normGoal) ||
        normGoal.includes(normTitle))
    ) {
      return obj;
    }
  }

  const goalTokens = tokensFor(goal);
  if (goalTokens.length === 0) return null;
  let best: { obj: ObjectiveSnapshot; hits: number } | null = null;
  for (const obj of objectives) {
    const stepText = (obj.steps ?? []).map((s) => s.label).join(" ");
    const hay = normalizeText(`${obj.title} ${stepText}`);
    const hits = goalTokens.filter((t) => hay.includes(t)).length;
    if (hits > 0 && (!best || hits > best.hits)) {
      best = { obj, hits };
    }
  }
  return best ? best.obj : null;
}

export function isObjectiveCompleted(obj: ObjectiveSnapshot): boolean {
  if (obj.done === true) return true;
  if (Array.isArray(obj.steps) && obj.steps.length > 0) {
    return obj.steps.every((s) => s.done === true);
  }
  return false;
}

/**
 * Counts distinct recorded sessions across journal entries (session_start / session_end).
 */
export function countRecordedSessions(entries: readonly JournalEntry[]): number {
  const seenIds = new Set<string>();
  let anonymousCount = 0;
  for (const entry of entries) {
    if (entry.event !== "session_start" && entry.event !== "session_end") {
      continue;
    }
    const id =
      typeof entry.session_id === "string" && entry.session_id.trim()
        ? entry.session_id.trim()
        : null;
    if (id) {
      seenIds.add(id);
    } else if (entry.event === "session_start") {
      anonymousCount++;
    }
  }
  return seenIds.size + anonymousCount;
}

/**
 * Derives a strictly local 7-day history summary from `~/.muaddib/journal.jsonl`:
 * - sessions count (watch + server)
 * - total watch time
 * - recurring alerts with deterministic trend (increasing / decreasing / stable)
 * - goals mentioned in plan_session history with completion signals from objectives
 *
 * Inferred values are explicitly labeled `estimate`.
 */
export function analyzeSevenDayHistory(
  entries: readonly JournalEntry[],
  objectives: readonly ObjectiveSnapshot[],
  options: {
    enabled: boolean;
    now?: Date;
    windowDays?: number;
  },
): SevenDayHistorySummary {
  const windowDays = options.windowDays ?? HISTORY_WINDOW_DAYS;
  const nowMs = (options.now ?? new Date()).getTime();
  const windowMs = windowDays * 24 * 60 * 60 * 1000;
  const startMs = nowMs - windowMs;
  const midpointMs = startMs + windowMs / 2;

  if (!options.enabled || entries.length === 0) {
    return stripForbiddenFields({
      enabled: options.enabled,
      window_days: windowDays,
      sessions_count: 0,
      watch_sessions_count: 0,
      server_sessions_count: 0,
      total_watch_time_seconds: 0,
      total_watch_time_minutes: 0,
      watch_time_source: "recorded",
      recurring_alerts: [],
      goals_from_plan_session: [],
      estimate_note: options.enabled
        ? "No local journal entries recorded within the last 7 days."
        : "Local journal is disabled (default; set MUADDIB_JOURNAL=1 to opt in).",
    });
  }

  const inWindow = entries.filter((e) => {
    const ms = parseTs(e.timestamp);
    return ms !== null && ms >= startMs && ms <= nowMs;
  });

  // 1. Sessions & total watch time
  const sessions = new Map<
    string,
    {
      source: "watch" | "server" | "unknown";
      startMs?: number;
      endMs?: number;
      recordedDurationSec?: number;
    }
  >();
  let anonIdx = 0;

  for (const e of inWindow) {
    if (e.event !== "session_start" && e.event !== "session_end") continue;
    const ms = parseTs(e.timestamp)!;
    const source =
      e.source === "watch" || e.source === "server" ? e.source : "unknown";
    const id =
      typeof e.session_id === "string" && e.session_id.trim()
        ? e.session_id.trim()
        : `anon-${source}-${e.event === "session_start" ? ++anonIdx : anonIdx}`;
    const rec = sessions.get(id) ?? { source };
    if (rec.source === "unknown" && source !== "unknown") {
      rec.source = source;
    }
    if (e.event === "session_start") {
      rec.startMs = rec.startMs !== undefined ? Math.min(rec.startMs, ms) : ms;
    } else {
      rec.endMs = rec.endMs !== undefined ? Math.max(rec.endMs, ms) : ms;
      if (
        typeof e.duration_seconds === "number" &&
        Number.isFinite(e.duration_seconds) &&
        e.duration_seconds >= 0
      ) {
        rec.recordedDurationSec = e.duration_seconds;
      }
    }
    sessions.set(id, rec);
  }

  let watchSessionsCount = 0;
  let serverSessionsCount = 0;
  let totalWatchSec = 0;
  let inferredWatchTime = false;

  for (const s of sessions.values()) {
    if (s.source === "watch") {
      watchSessionsCount++;
      if (typeof s.recordedDurationSec === "number") {
        totalWatchSec += s.recordedDurationSec;
      } else if (
        typeof s.startMs === "number" &&
        typeof s.endMs === "number" &&
        s.endMs >= s.startMs
      ) {
        totalWatchSec += Math.round((s.endMs - s.startMs) / 1000);
        inferredWatchTime = true;
      }
    } else if (s.source === "server") {
      serverSessionsCount++;
    }
  }

  // 2. Recurring alerts + first-half vs second-half trend
  const alertStats = new Map<
    string,
    { total: number; firstHalf: number; secondHalf: number; latest: string; latestMs: number }
  >();
  for (const e of inWindow) {
    if (e.event !== "watch_alert" || !Array.isArray(e.alerts)) continue;
    const ms = parseTs(e.timestamp)!;
    for (const a of e.alerts as Array<{ code?: unknown }>) {
      if (typeof a?.code !== "string" || !a.code) continue;
      const cur = alertStats.get(a.code) ?? {
        total: 0,
        firstHalf: 0,
        secondHalf: 0,
        latest: e.timestamp,
        latestMs: ms,
      };
      cur.total++;
      if (ms < midpointMs) {
        cur.firstHalf++;
      } else {
        cur.secondHalf++;
      }
      if (ms >= cur.latestMs) {
        cur.latestMs = ms;
        cur.latest = e.timestamp;
      }
      alertStats.set(a.code, cur);
    }
  }

  const recurringAlerts: RecurringAlertTrend[] = [...alertStats.entries()]
    .filter(([, info]) => info.total >= 2)
    .map(([code, info]) => {
      const trend: AlertTrend =
        info.secondHalf > info.firstHalf
          ? "increasing"
          : info.secondHalf < info.firstHalf
            ? "decreasing"
            : "stable";
      return {
        code,
        count: info.total,
        first_half_count: info.firstHalf,
        second_half_count: info.secondHalf,
        trend,
        trend_source: "estimate" as const,
        latest_timestamp: info.latest,
      };
    })
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));

  // 3. Goals mentioned in plan_session history with completion signals from objectives
  const goalMap = new Map<
    string,
    {
      goal: string;
      mentions: number;
      firstSeen: string;
      firstMs: number;
      lastSeen: string;
      lastMs: number;
      matchedObjectives: Set<string>;
    }
  >();

  for (const e of inWindow) {
    if (e.event !== "plan_session") continue;
    const rawGoal = typeof e.goal === "string" ? e.goal.trim() : "";
    if (!rawGoal) continue;
    const key = normalizeText(rawGoal);
    const ms = parseTs(e.timestamp)!;
    const cur = goalMap.get(key) ?? {
      goal: rawGoal,
      mentions: 0,
      firstSeen: e.timestamp,
      firstMs: ms,
      lastSeen: e.timestamp,
      lastMs: ms,
      matchedObjectives: new Set<string>(),
    };
    cur.mentions++;
    if (ms < cur.firstMs) {
      cur.firstMs = ms;
      cur.firstSeen = e.timestamp;
    }
    if (ms >= cur.lastMs) {
      cur.lastMs = ms;
      cur.lastSeen = e.timestamp;
    }
    if (Array.isArray(e.matched_objectives)) {
      for (const title of e.matched_objectives) {
        if (typeof title === "string" && title.trim()) {
          cur.matchedObjectives.add(title.trim());
        }
      }
    }
    goalMap.set(key, cur);
  }

  const goalsFromPlanSession: SessionGoalHistoryItem[] = [...goalMap.values()]
    .sort((a, b) => b.lastMs - a.lastMs)
    .map((g) => {
      const hintTitles = [...g.matchedObjectives];
      const matched = matchObjectiveForGoal(g.goal, objectives, hintTitles);
      if (!matched) {
        return {
          goal: g.goal,
          mentions: g.mentions,
          first_seen: g.firstSeen,
          last_seen: g.lastSeen,
          matched_objectives: hintTitles,
          completion_signal: "unmatched" as const,
          signal_source: "estimate" as const,
          signal_detail:
            "No matching current objective found in get_objectives; completion cannot be verified.",
        };
      }
      const steps = Array.isArray(matched.steps) ? matched.steps : [];
      const doneSteps = steps.filter((s) => s.done === true).length;
      const completed = isObjectiveCompleted(matched);
      return {
        goal: g.goal,
        mentions: g.mentions,
        first_seen: g.firstSeen,
        last_seen: g.lastSeen,
        matched_objectives: [...new Set([...hintTitles, matched.title])],
        completion_signal: completed
          ? ("completed" as const)
          : ("in_progress" as const),
        signal_source: "estimate" as const,
        signal_detail: completed
          ? `Matched objective "${matched.title}" reports complete (${doneSteps}/${steps.length} steps done) [estimate].`
          : `Matched objective "${matched.title}" is active (${doneSteps}/${steps.length} steps done) [estimate].`,
      };
    });

  return stripForbiddenFields({
    enabled: true,
    window_days: windowDays,
    sessions_count: sessions.size,
    watch_sessions_count: watchSessionsCount,
    server_sessions_count: serverSessionsCount,
    total_watch_time_seconds: totalWatchSec,
    total_watch_time_minutes: round1(totalWatchSec / 60),
    watch_time_source: inferredWatchTime ? "estimate" : "recorded",
    recurring_alerts: recurringAlerts,
    goals_from_plan_session: goalsFromPlanSession,
    estimate_note:
      "Derived locally from ~/.muaddib/journal.jsonl over the last 7 days; alert trends (recent 3.5d vs prior 3.5d) and objective completion signals are labeled estimate.",
  });
}

/**
 * Deterministic statistical outlier detector over local journal history.
 * Quiet when fewer than 3 recorded sessions exist (explicitly stated).
 *
 * Checks:
 * 1. Alert frequency spike: recent 24h alert count >= 3 AND >= 2.0x the prior 6-day daily baseline.
 * 2. Fuel consumption rate change: latest burn rate deviates >= 35% from baseline mean (min 3 baseline samples).
 * 3. Heat event clustering: >= 3 overheat alerts within any rolling 30-minute window.
 */
export function detectJournalAnomalies(
  entries: readonly JournalEntry[],
  options: {
    now?: Date;
    currentFuelBurnPerMin?: number | null;
  } = {},
): AnomalyDetectionReport {
  const nowMs = (options.now ?? new Date()).getTime();
  const sessionCount = countRecordedSessions(entries);

  if (sessionCount < ANOMALY_MIN_SESSIONS) {
    return stripForbiddenFields({
      status: "quiet",
      session_count: sessionCount,
      min_sessions_required: ANOMALY_MIN_SESSIONS,
      message: `Anomaly detection quiet: insufficient history (${sessionCount}/${ANOMALY_MIN_SESSIONS} recorded sessions). Run with MUADDIB_JOURNAL=1 across at least ${ANOMALY_MIN_SESSIONS} sessions to establish a baseline.`,
      anomalies: [],
    });
  }

  const anomalies: JournalAnomaly[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  const window7Start = nowMs - HISTORY_WINDOW_DAYS * dayMs;
  const recent24Start = nowMs - dayMs;

  // 1. Alert frequency spike vs 7-day baseline (recent 24h vs prior 6-day daily mean)
  let recent24Alerts = 0;
  let prior6dAlerts = 0;
  const overheatEvents: Array<{ ms: number; ts: string }> = [];

  for (const e of entries) {
    if (e.event !== "watch_alert" || !Array.isArray(e.alerts)) continue;
    const ms = parseTs(e.timestamp);
    if (ms === null || ms < window7Start || ms > nowMs) continue;
    const count = e.alerts.length;
    if (ms >= recent24Start) {
      recent24Alerts += count;
    } else {
      prior6dAlerts += count;
    }

    for (const a of e.alerts as Array<{ code?: unknown }>) {
      if (a?.code === "overheat") {
        overheatEvents.push({ ms, ts: e.timestamp });
      }
    }
  }

  const baselineDailyAvg = prior6dAlerts / (HISTORY_WINDOW_DAYS - 1);
  const ratio =
    baselineDailyAvg > 0
      ? recent24Alerts / baselineDailyAvg
      : recent24Alerts >= ALERT_SPIKE_MIN_RECENT_COUNT + 1
        ? recent24Alerts
        : 0;

  if (
    recent24Alerts >= ALERT_SPIKE_MIN_RECENT_COUNT &&
    ((baselineDailyAvg > 0 && ratio >= ALERT_SPIKE_RATIO_THRESHOLD) ||
      (baselineDailyAvg === 0 &&
        recent24Alerts >= ALERT_SPIKE_MIN_RECENT_COUNT + 1))
  ) {
    anomalies.push({
      code: "alert_frequency_spike",
      severity: ratio >= 3.0 ? "critical" : "warning",
      summary:
        baselineDailyAvg > 0
          ? `Alert frequency spiked to ${recent24Alerts} alert(s) in the last 24h vs ${round2(baselineDailyAvg)}/day prior 6-day baseline (${round1(ratio)}x, threshold >= ${ALERT_SPIKE_RATIO_THRESHOLD}x).`
          : `Alert frequency spiked to ${recent24Alerts} alert(s) in the last 24h vs 0/day across the prior 6 days.`,
      source: "estimate",
      data: {
        recent_24h_alerts: recent24Alerts,
        prior_6d_alerts: prior6dAlerts,
        baseline_daily_avg: round2(baselineDailyAvg),
        ratio: round2(ratio),
        threshold: `${ALERT_SPIKE_RATIO_THRESHOLD}x baseline (min ${ALERT_SPIKE_MIN_RECENT_COUNT} alerts)`,
      },
    });
  }

  // 2. Fuel consumption rate change vs journal baseline
  const burnSamples: number[] = [];
  for (const e of entries) {
    const ms = parseTs(e.timestamp);
    if (ms === null || ms < window7Start || ms > nowMs) continue;
    let rate: unknown = null;
    if (e.event === "session_end") {
      rate = e.fuel_burn_per_minute;
    } else if (
      e.event === "watch_alert" &&
      e.status_snapshot &&
      typeof e.status_snapshot === "object"
    ) {
      rate = (e.status_snapshot as Record<string, unknown>).fuel_burn_per_minute;
    }
    if (typeof rate === "number" && Number.isFinite(rate) && rate > 0) {
      burnSamples.push(rate);
    }
  }

  let latestBurn: number | null = null;
  let baselineBurns: number[] = [];
  if (
    typeof options.currentFuelBurnPerMin === "number" &&
    Number.isFinite(options.currentFuelBurnPerMin) &&
    options.currentFuelBurnPerMin > 0
  ) {
    latestBurn = options.currentFuelBurnPerMin;
    baselineBurns = burnSamples;
  } else if (burnSamples.length >= 4) {
    latestBurn = burnSamples[burnSamples.length - 1];
    baselineBurns = burnSamples.slice(0, -1);
  }

  if (latestBurn !== null && baselineBurns.length >= 3) {
    const mean =
      baselineBurns.reduce((acc, v) => acc + v, 0) / baselineBurns.length;
    if (mean > 0) {
      const pctChange = ((latestBurn - mean) / mean) * 100;
      if (Math.abs(pctChange) >= FUEL_BURN_CHANGE_PCT_THRESHOLD) {
        const direction = pctChange > 0 ? "increase" : "decrease";
        anomalies.push({
          code: "fuel_burn_rate_change",
          severity: pctChange >= 75 ? "critical" : "warning",
          summary: `Fuel burn rate ${direction}d by ${round1(Math.abs(pctChange))}% (${round2(latestBurn)}/min vs ${round2(mean)}/min baseline across ${baselineBurns.length} samples; threshold +/-${FUEL_BURN_CHANGE_PCT_THRESHOLD}%).`,
          source: "estimate",
          data: {
            latest_burn_per_min: round2(latestBurn),
            baseline_mean_per_min: round2(mean),
            percent_change: round1(pctChange),
            baseline_samples: baselineBurns.length,
            threshold: `+/-${FUEL_BURN_CHANGE_PCT_THRESHOLD}%`,
          },
        });
      }
    }
  }

  // 3. Heat event clustering (>= 3 overheat events within any rolling 30-minute window)
  overheatEvents.sort((a, b) => a.ms - b.ms);
  const clusterWindowMs = HEAT_CLUSTER_WINDOW_MINUTES * 60 * 1000;
  let bestCluster: { count: number; firstTs: string; lastTs: string } | null = null;
  let left = 0;
  for (let right = 0; right < overheatEvents.length; right++) {
    while (overheatEvents[right].ms - overheatEvents[left].ms > clusterWindowMs) {
      left++;
    }
    const count = right - left + 1;
    if (
      count >= HEAT_CLUSTER_MIN_EVENTS &&
      (!bestCluster || count >= bestCluster.count)
    ) {
      bestCluster = {
        count,
        firstTs: overheatEvents[left].ts,
        lastTs: overheatEvents[right].ts,
      };
    }
  }

  if (bestCluster) {
    anomalies.push({
      code: "heat_event_clustering",
      severity: bestCluster.count >= 5 ? "critical" : "warning",
      summary: `Heat event cluster detected: ${bestCluster.count} overheat alert(s) within ${HEAT_CLUSTER_WINDOW_MINUTES} minutes (${bestCluster.firstTs} to ${bestCluster.lastTs}; threshold >= ${HEAT_CLUSTER_MIN_EVENTS}).`,
      source: "estimate",
      data: {
        cluster_count: bestCluster.count,
        window_minutes: HEAT_CLUSTER_WINDOW_MINUTES,
        first_event: bestCluster.firstTs,
        last_event: bestCluster.lastTs,
        threshold: `>=${HEAT_CLUSTER_MIN_EVENTS} overheat alerts in ${HEAT_CLUSTER_WINDOW_MINUTES}m`,
      },
    });
  }

  return stripForbiddenFields({
    status: anomalies.length > 0 ? "active" : "clear",
    session_count: sessionCount,
    min_sessions_required: ANOMALY_MIN_SESSIONS,
    message:
      anomalies.length > 0
        ? `${anomalies.length} statistical anomaly/anomalies detected across ${sessionCount} recorded sessions.`
        : `No statistical anomalies detected across ${sessionCount} recorded sessions.`,
    anomalies,
  });
}
