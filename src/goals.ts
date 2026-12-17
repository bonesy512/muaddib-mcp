import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type ObjectiveSnapshot,
  isObjectiveCompleted,
  matchObjectiveForGoal,
} from "./history.js";
import {
  JOURNAL_ENV_VAR,
  type JournalEntry,
  type JournalOptions,
  isJournalEnabled,
  readJournalEntries,
  recordGoalTrack,
} from "./journal.js";

export interface RelatedObjectiveState {
  title: string;
  done: boolean;
  steps_done: number;
  steps_total: number;
  next_step: string | null;
}

export interface TrackedGoalItem {
  goal: string;
  first_seen: string;
  last_seen: string;
  days_active: number;
  mentions: number;
  sources: Array<"track_goals" | "plan_session">;
  related_objective: RelatedObjectiveState | null;
  progress_note: string;
}

export interface TrackGoalsRecordResult {
  mode: "record";
  goal: string;
  recorded: boolean;
  status: "recorded" | "not_recorded";
  timestamp?: string;
  reason?: string;
  how_to_enable?: string;
  related_objective: RelatedObjectiveState | null;
  progress_note: string;
}

export interface TrackGoalsListResult {
  mode: "list";
  journal_enabled: boolean;
  total_goals: number;
  goals: TrackedGoalItem[];
  note: string;
}

export type TrackGoalsResult = TrackGoalsRecordResult | TrackGoalsListResult;

export interface TrackGoalsOptions {
  journal?: JournalOptions;
  now?: () => Date;
}

interface ObjectivesPayload {
  objectives?: ObjectiveSnapshot[];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function summarizeObjective(
  obj: ObjectiveSnapshot | null,
): RelatedObjectiveState | null {
  if (!obj) return null;
  const steps = Array.isArray(obj.steps) ? obj.steps : [];
  const doneCount = steps.filter((s) => s.done === true).length;
  const next = steps.find((s) => s.done !== true);
  return {
    title: obj.title,
    done: isObjectiveCompleted(obj),
    steps_done: doneCount,
    steps_total: steps.length,
    next_step: next ? next.label : null,
  };
}

function buildProgressNote(related: RelatedObjectiveState | null): string {
  if (!related) {
    return "No matching in-game objective found in get_objectives; progress is not fabricated.";
  }
  if (related.done) {
    return `Matched objective "${related.title}" reports complete (${related.steps_done}/${related.steps_total} steps done).`;
  }
  return `Matched objective "${related.title}" is active (${related.steps_done}/${related.steps_total} steps done${related.next_step ? `; next: ${related.next_step}` : ""}).`;
}

/**
 * Pure deterministic aggregator for `track_goals()` list mode over local journal
 * entries (`goal_track` and `plan_session`) joined with live objectives.
 * Never fabricates progress.
 */
export function buildTrackedGoalsList(
  entries: readonly JournalEntry[],
  objectives: readonly ObjectiveSnapshot[],
  options: { journalEnabled: boolean; now?: Date },
): TrackGoalsListResult {
  const nowMs = (options.now ?? new Date()).getTime();
  const dayMs = 24 * 60 * 60 * 1000;

  const map = new Map<
    string,
    {
      goal: string;
      firstSeen: string;
      firstMs: number;
      lastSeen: string;
      lastMs: number;
      mentions: number;
      sources: Set<"track_goals" | "plan_session">;
      hints: Set<string>;
    }
  >();

  for (const entry of entries) {
    if (entry.event !== "goal_track" && entry.event !== "plan_session") {
      continue;
    }
    const rawGoal = typeof entry.goal === "string" ? entry.goal.trim() : "";
    if (!rawGoal) continue;
    const ms = Date.parse(entry.timestamp);
    if (!Number.isFinite(ms)) continue;

    const key = normalizeKey(rawGoal);
    const source: "track_goals" | "plan_session" =
      entry.event === "goal_track" ? "track_goals" : "plan_session";

    const cur = map.get(key) ?? {
      goal: rawGoal,
      firstSeen: entry.timestamp,
      firstMs: ms,
      lastSeen: entry.timestamp,
      lastMs: ms,
      mentions: 0,
      sources: new Set<"track_goals" | "plan_session">(),
      hints: new Set<string>(),
    };

    cur.mentions++;
    cur.sources.add(source);
    if (ms < cur.firstMs) {
      cur.firstMs = ms;
      cur.firstSeen = entry.timestamp;
    }
    if (ms >= cur.lastMs) {
      cur.lastMs = ms;
      cur.lastSeen = entry.timestamp;
    }
    if (Array.isArray(entry.matched_objectives)) {
      for (const title of entry.matched_objectives) {
        if (typeof title === "string" && title.trim()) {
          cur.hints.add(title.trim());
        }
      }
    }
    map.set(key, cur);
  }

  const goals: TrackedGoalItem[] = [...map.values()]
    .sort((a, b) => b.lastMs - a.lastMs)
    .map((item) => {
      const matched = matchObjectiveForGoal(item.goal, objectives, [
        ...item.hints,
      ]);
      const related = summarizeObjective(matched);
      const daysActive = Math.max(0, round1((nowMs - item.firstMs) / dayMs));
      return {
        goal: item.goal,
        first_seen: item.firstSeen,
        last_seen: item.lastSeen,
        days_active: daysActive,
        mentions: item.mentions,
        sources: [...item.sources].sort(),
        related_objective: related,
        progress_note: buildProgressNote(related),
      };
    });

  let note: string;
  if (!options.journalEnabled && goals.length === 0) {
    note = `Local journal is disabled (${JOURNAL_ENV_VAR} is not '1') and no prior goals exist on disk. Set ${JOURNAL_ENV_VAR}=1 to record and track goals locally.`;
  } else if (goals.length === 0) {
    note =
      "No tracked goals recorded in ~/.muaddib/journal.jsonl yet. Call track_goals({ goal: '...' }) or plan_session({ goal: '...' }) with MUADDIB_JOURNAL=1.";
  } else {
    note =
      "Tracked goals aggregated locally from ~/.muaddib/journal.jsonl and cross-referenced with live get_objectives; no progress is fabricated.";
  }

  return stripForbiddenFields({
    mode: "list",
    journal_enabled: options.journalEnabled,
    total_goals: goals.length,
    goals,
    note,
  });
}

/**
 * Composes `track_goals(goal?)`:
 * - With `goal`: records explicit goal intent to `~/.muaddib/journal.jsonl` ONLY
 *   when `MUADDIB_JOURNAL=1`; otherwise returns `status: "not_recorded"` with
 *   a clear explanation and creates no files.
 * - Without `goal`: lists tracked goals from local journal joined with live
 *   objectives (`first_seen`, `last_seen`, `related_objective`, `days_active`).
 */
export async function composeTrackGoals(
  bridge: Bridge,
  goal?: string,
  options: TrackGoalsOptions = {},
): Promise<TrackGoalsResult> {
  const nowFn = options.now ?? options.journal?.now ?? (() => new Date());
  const journalOpts: JournalOptions = { ...options.journal, now: nowFn };
  const journalEnabled = isJournalEnabled(journalOpts);

  let objectives: ObjectiveSnapshot[] = [];
  try {
    const objRes = await bridge.request<ObjectivesPayload>("objectives");
    objectives = Array.isArray(objRes?.objectives) ? objRes.objectives : [];
  } catch {
    // Allow listing/recording local goals cleanly even if objectives are momentarily unavailable,
    // while strictly reporting related_objective: null (never fabricating progress).
    objectives = [];
  }

  const trimmed = typeof goal === "string" ? goal.trim() : "";
  if (trimmed) {
    const matched = matchObjectiveForGoal(trimmed, objectives);
    const related = summarizeObjective(matched);
    const progressNote = buildProgressNote(related);

    if (!journalEnabled) {
      return stripForbiddenFields({
        mode: "record",
        goal: trimmed,
        recorded: false,
        status: "not_recorded",
        reason: `Local journal is disabled (${JOURNAL_ENV_VAR} is not set to '1'). Muad'Dib never creates or writes journal files unless you explicitly opt in.`,
        how_to_enable: `Set ${JOURNAL_ENV_VAR}=1 in your MCP client config env block (or shell environment) to record goals locally in ~/.muaddib/journal.jsonl.`,
        related_objective: related,
        progress_note: progressNote,
      });
    }

    const writeRes = recordGoalTrack(
      trimmed,
      related ? [related.title] : [],
      journalOpts,
    );
    if (!writeRes.written) {
      return stripForbiddenFields({
        mode: "record",
        goal: trimmed,
        recorded: false,
        status: "not_recorded",
        reason: "Failed to append goal entry to local journal.",
        related_objective: related,
        progress_note: progressNote,
      });
    }

    return stripForbiddenFields({
      mode: "record",
      goal: trimmed,
      recorded: true,
      status: "recorded",
      timestamp: writeRes.entry?.timestamp ?? nowFn().toISOString(),
      related_objective: related,
      progress_note: progressNote,
    });
  }

  // List mode: read existing local journal entries (never creates a file).
  let entries: JournalEntry[] = [];
  if (journalEnabled) {
    try {
      entries = readJournalEntries(journalOpts).entries;
    } catch {
      entries = [];
    }
  }

  return buildTrackedGoalsList(entries, objectives, {
    journalEnabled,
    now: nowFn(),
  });
}
