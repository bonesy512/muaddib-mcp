import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripForbiddenFields } from "./bridge.js";
import type { CraftPlan, SessionPlan } from "./planner.js";
import type { WatchAlert, WatchSample } from "./watch.js";

export const JOURNAL_ENV_VAR = "MUADDIB_JOURNAL";
export const DEFAULT_JOURNAL_TAIL = 20;

export type JournalEventType =
  | "watch_alert"
  | "plan_craft"
  | "plan_session"
  | "session_start"
  | "session_end"
  | "goal_track";

export interface JournalEntry {
  timestamp: string;
  event: JournalEventType;
  [key: string]: unknown;
}

export interface JournalOptions {
  /** Override enablement check (defaults to env[MUADDIB_JOURNAL] === "1"). */
  enabled?: boolean;
  /** Override environment object for testing. */
  env?: NodeJS.ProcessEnv;
  /** Override ~/.muaddib/journal.jsonl path (e.g. temp file in tests). */
  filePath?: string;
  /** Override timestamp generator for deterministic tests. */
  now?: () => Date;
}

export interface JournalStatus {
  enabled: boolean;
  path: string;
  exists: boolean;
}

export interface JournalCliArgs {
  tail: number;
  off: boolean;
}

/**
 * Additional privacy keys stripped specifically for on-disk journal entries
 * beyond `stripForbiddenFields` (which already removes ship_name, player/character/
 * pilot/owner identifiers, coordinates/positions/velocities, and HUD markers).
 */
const EXTRA_JOURNAL_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  "other_players",
  "nearby",
  "ships",
  "beacons",
  "contacts",
  "tribe",
  "tribe_members",
  "fleet",
  "fleet_members",
  "visible_structures",
  "player_structures",
  "kill_reports",
  "wallet",
  "chain_account",
  "pairing_key",
]);

function stripJournalForbidden<T>(value: T): T {
  const base = stripForbiddenFields(value);
  if (Array.isArray(base)) {
    return base.map((item) => stripJournalForbidden(item)) as T;
  }
  if (typeof base === "object" && base !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(base as Record<string, unknown>)) {
      if (EXTRA_JOURNAL_FORBIDDEN_KEYS.has(k.toLowerCase())) {
        continue;
      }
      out[k] = stripJournalForbidden(v);
    }
    return out as T;
  }
  return base;
}

/**
 * Local journal is opt-in and OFF by default.
 * Enabled only when MUADDIB_JOURNAL=1 (or explicitly overridden in options).
 */
export function isJournalEnabled(options: JournalOptions = {}): boolean {
  if (typeof options.enabled === "boolean") {
    return options.enabled;
  }
  const env = options.env ?? process.env;
  const raw = env[JOURNAL_ENV_VAR];
  return typeof raw === "string" && raw.trim() === "1";
}

export function resolveJournalPath(overridePath?: string): string {
  if (overridePath && overridePath.trim()) {
    return path.resolve(overridePath.trim());
  }
  return path.join(os.homedir(), ".muaddib", "journal.jsonl");
}

export function getJournalStatus(options: JournalOptions = {}): JournalStatus {
  const filePath = resolveJournalPath(options.filePath);
  return {
    enabled: isJournalEnabled(options),
    path: filePath,
    exists: fs.existsSync(filePath),
  };
}

/**
 * Appends a sanitized JSONL entry to ~/.muaddib/journal.jsonl when opted in.
 * Never creates directories or files while disabled.
 */
export function appendJournalEntry(
  event: JournalEventType,
  payload: Record<string, unknown>,
  options: JournalOptions = {},
): { written: boolean; path: string; entry?: JournalEntry } {
  const filePath = resolveJournalPath(options.filePath);
  if (!isJournalEnabled(options)) {
    return { written: false, path: filePath };
  }

  const now = options.now ?? (() => new Date());
  const sanitizedPayload = stripJournalForbidden(payload);
  const entry: JournalEntry = {
    timestamp: now().toISOString(),
    event,
    ...sanitizedPayload,
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
  return { written: true, path: filePath, entry };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function computeHullPercent(
  hullHp: number | null | undefined,
  hullDamage: number | null | undefined,
): number | null {
  if (typeof hullHp === "number" && hullHp > 0) {
    const damage = typeof hullDamage === "number" ? hullDamage : 0;
    const pct = ((hullHp - damage) / hullHp) * 100;
    return Math.max(0, Math.min(100, round1(pct)));
  }
  if (hullHp === 0) return 0;
  return null;
}

/**
 * Records a sanitized status snapshot when `watch` fires alerts.
 * No-op when journal is disabled or alerts is empty.
 */
export function recordWatchAlert(
  sample: WatchSample,
  alerts: WatchAlert[],
  mode: "live" | "mock",
  options: JournalOptions = {},
): boolean {
  if (alerts.length === 0 || !isJournalEnabled(options)) {
    return false;
  }

  const vitals = sample.vitals ?? {};
  const temp = sample.temperature ?? {};
  const cargoUsed =
    typeof vitals.cargo_used === "number" ? round1(vitals.cargo_used) : null;
  const cargoCap =
    typeof vitals.cargo_capacity === "number" ? round1(vitals.cargo_capacity) : null;
  const cargoFillPct =
    cargoUsed !== null && cargoCap !== null && cargoCap > 0
      ? round1((cargoUsed / cargoCap) * 100)
      : null;

  try {
    const result = appendJournalEntry(
      "watch_alert",
      {
        mode,
        alerts: alerts.map((a) => ({
          code: a.code,
          severity: a.severity,
          message: a.message,
        })),
        status_snapshot: {
          hull_percent: computeHullPercent(vitals.hull_hp, vitals.hull_damage),
          fuel: typeof vitals.fuel === "number" ? round1(vitals.fuel) : null,
          fuel_capacity:
            typeof vitals.fuel_capacity === "number"
              ? round1(vitals.fuel_capacity)
              : null,
          fuel_burn_per_minute:
            typeof (vitals as { fuel_burn_per_minute?: unknown }).fuel_burn_per_minute ===
            "number"
              ? round1(
                  (vitals as { fuel_burn_per_minute: number }).fuel_burn_per_minute,
                )
              : null,
          fuel_minutes_left:
            typeof vitals.fuel_minutes_left === "number"
              ? Math.round(vitals.fuel_minutes_left)
              : null,
          cargo_used_m3: cargoUsed,
          cargo_capacity_m3: cargoCap,
          cargo_fill_percent: cargoFillPct,
          internal_k:
            typeof temp.internal === "number" ? round1(temp.internal) : null,
          overheat_at_k:
            typeof temp.overheat_at === "number" ? round1(temp.overheat_at) : null,
          temperature_state:
            typeof temp.state === "string" ? temp.state : null,
        },
      },
      options,
    );
    return result.written;
  } catch {
    return false;
  }
}

/**
 * Records a sanitized plan_craft target summary.
 */
export function recordPlanCraft(
  plan: CraftPlan,
  options: JournalOptions = {},
): boolean {
  if (!isJournalEnabled(options)) {
    return false;
  }

  try {
    const result = appendJournalEntry(
      "plan_craft",
      {
        target: plan.target,
        quantity: plan.quantity,
        found: plan.found,
        selected_recipe: plan.selected_recipe?.recipe ?? null,
        facility: plan.selected_recipe?.facility ?? null,
        steps_count: plan.steps.length,
        shopping_list_count: plan.shopping_list.length,
        total_time_seconds: plan.total_time_seconds,
        blockers_count: plan.blockers.length,
      },
      options,
    );
    return result.written;
  } catch {
    return false;
  }
}

/**
 * Records a sanitized plan_session goal summary.
 */
export function recordPlanSession(
  plan: SessionPlan,
  options: JournalOptions = {},
): boolean {
  if (!isJournalEnabled(options)) {
    return false;
  }

  try {
    const result = appendJournalEntry(
      "plan_session",
      {
        goal: plan.goal,
        matched: plan.matched,
        matched_recipe: plan.goal_state?.matched_recipe ?? null,
        matched_objectives:
          plan.goal_state?.matched_objectives.map((o) => o.title) ?? [],
        alerts_count: plan.current_alerts.length,
        next_steps_count: plan.ordered_next_steps.length,
        blockers_count: plan.goal_state?.blockers.length ?? 0,
      },
      options,
    );
    return result.written;
  } catch {
    return false;
  }
}

export type SessionSource = "server" | "watch";

/**
 * Records a sanitized `session_start` event (server or watch start).
 * Strictly opt-in: no-op when MUADDIB_JOURNAL is not enabled.
 */
export function recordSessionStart(
  source: SessionSource,
  mode: "live" | "mock",
  sessionId: string,
  options: JournalOptions = {},
): boolean {
  if (!isJournalEnabled(options)) {
    return false;
  }
  try {
    const result = appendJournalEntry(
      "session_start",
      {
        source,
        mode,
        session_id: sessionId,
      },
      options,
    );
    return result.written;
  } catch {
    return false;
  }
}

/**
 * Records a sanitized `session_end` event (server or watch stop).
 * Strictly opt-in: no-op when MUADDIB_JOURNAL is not enabled.
 */
export function recordSessionEnd(
  source: SessionSource,
  mode: "live" | "mock",
  sessionId: string,
  durationSeconds: number,
  extra: {
    polls?: number;
    alerts_count?: number;
    reason?: string;
    fuel_burn_per_minute?: number | null;
  } = {},
  options: JournalOptions = {},
): boolean {
  if (!isJournalEnabled(options)) {
    return false;
  }
  try {
    const safeDuration =
      Number.isFinite(durationSeconds) && durationSeconds >= 0
        ? Math.round(durationSeconds)
        : 0;
    const result = appendJournalEntry(
      "session_end",
      {
        source,
        mode,
        session_id: sessionId,
        duration_seconds: safeDuration,
        ...(typeof extra.polls === "number" ? { polls: extra.polls } : {}),
        ...(typeof extra.alerts_count === "number"
          ? { alerts_count: extra.alerts_count }
          : {}),
        ...(extra.reason ? { reason: extra.reason } : {}),
        ...(typeof extra.fuel_burn_per_minute === "number" &&
        Number.isFinite(extra.fuel_burn_per_minute)
          ? { fuel_burn_per_minute: round1(extra.fuel_burn_per_minute) }
          : {}),
      },
      options,
    );
    return result.written;
  } catch {
    return false;
  }
}

/**
 * Records a sanitized explicit goal intent (`track_goals`).
 * Strictly opt-in: returns `{ written: false }` without creating files when disabled.
 */
export function recordGoalTrack(
  goal: string,
  matchedObjectives: string[] = [],
  options: JournalOptions = {},
): { written: boolean; path: string; entry?: JournalEntry } {
  const filePath = resolveJournalPath(options.filePath);
  if (!isJournalEnabled(options)) {
    return { written: false, path: filePath };
  }
  try {
    return appendJournalEntry(
      "goal_track",
      {
        goal: goal.trim(),
        matched_objectives: matchedObjectives,
      },
      options,
    );
  } catch {
    return { written: false, path: filePath };
  }
}

/**
 * Reads all sanitized journal entries (up to maxEntries most recent) for local
 * 7-day history, goal tracking, and anomaly detection. Never creates files.
 */
export function readJournalEntries(
  options: JournalOptions = {},
  maxEntries = 5000,
): { path: string; exists: boolean; total: number; entries: JournalEntry[] } {
  return readJournalTail(maxEntries, options);
}

export function readJournalTail(
  tail = DEFAULT_JOURNAL_TAIL,
  options: JournalOptions = {},
): { path: string; exists: boolean; total: number; entries: JournalEntry[] } {
  const filePath = resolveJournalPath(options.filePath);
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false, total: 0, entries: [] };
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const parsed: JournalEntry[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as JournalEntry;
      if (obj && typeof obj === "object") {
        parsed.push(stripJournalForbidden(obj));
      }
    } catch {
      // Skip malformed JSONL lines gracefully without crashing CLI output.
    }
  }

  const count = Math.max(1, Math.floor(tail));
  return {
    path: filePath,
    exists: true,
    total: parsed.length,
    entries: parsed.slice(-count),
  };
}

export function parseJournalArgs(args: readonly string[]): JournalCliArgs {
  let tail = DEFAULT_JOURNAL_TAIL;
  let off = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--off") {
      off = true;
    } else if (arg === "--tail") {
      const next = args[i + 1];
      if (next !== undefined) {
        const parsed = Number(next);
        if (Number.isInteger(parsed) && parsed > 0) {
          tail = parsed;
        }
        i++;
      }
    } else if (arg.startsWith("--tail=")) {
      const parsed = Number(arg.slice("--tail=".length));
      if (Number.isInteger(parsed) && parsed > 0) {
        tail = parsed;
      }
    }
  }

  return { tail, off };
}

export function formatJournalOffGuide(options: JournalOptions = {}): string {
  const status = getJournalStatus(options);
  const lines = [
    "Muad'Dib Local Journal — How to Disable",
    "",
    `Current status: ${status.enabled ? "ENABLED (MUADDIB_JOURNAL=1)" : "DISABLED (default)"}`,
    `Journal file:   ${status.path} (${status.exists ? "exists on disk" : "not created"})`,
    "",
    "The local journal is opt-in and off by default. It only writes when MUADDIB_JOURNAL=1.",
    "",
    "To disable it:",
    "  - PowerShell (current session):  Remove-Item Env:MUADDIB_JOURNAL -ErrorAction SilentlyContinue",
    "  - Bash / zsh (current session):  unset MUADDIB_JOURNAL",
    '  - MCP client config (JSON):      remove "MUADDIB_JOURNAL": "1" from the server "env" block (or set it to "0") and restart your MCP client.',
    "",
    "To remove existing journal data, delete the file above directly on disk.",
    "Muad'Dib never syncs, uploads, or transmits journal entries anywhere.",
  ];
  return lines.join("\n");
}

function summarizeEntry(entry: JournalEntry): string {
  if (entry.event === "watch_alert") {
    const alerts = Array.isArray(entry.alerts)
      ? (entry.alerts as Array<{ code?: string; severity?: string; message?: string }>)
      : [];
    const summary = alerts
      .map((a) => `${a.code ?? "alert"}(${a.severity ?? "info"}): ${a.message ?? ""}`)
      .join("; ");
    return summary || "watch alert";
  }
  if (entry.event === "plan_craft") {
    const target = String(entry.target ?? "unknown");
    const qty = entry.quantity ?? 1;
    const found = entry.found ? "found" : "not found";
    const steps = entry.steps_count ?? 0;
    const shopping = entry.shopping_list_count ?? 0;
    return `target="${target}" x${qty} (${found}, ${steps} step(s), ${shopping} shopping item(s))`;
  }
  if (entry.event === "plan_session") {
    const goal = String(entry.goal ?? "");
    const matched = entry.matched ? "matched" : "unmatched";
    const steps = entry.next_steps_count ?? 0;
    return `goal="${goal}" (${matched}, ${steps} next step(s))`;
  }
  if (entry.event === "session_start") {
    return `source=${String(entry.source ?? "unknown")} mode=${String(entry.mode ?? "live")} id=${String(entry.session_id ?? "")}`;
  }
  if (entry.event === "session_end") {
    const dur = typeof entry.duration_seconds === "number" ? `${entry.duration_seconds}s` : "?s";
    return `source=${String(entry.source ?? "unknown")} mode=${String(entry.mode ?? "live")} duration=${dur} reason=${String(entry.reason ?? "stopped")}`;
  }
  if (entry.event === "goal_track") {
    return `goal="${String(entry.goal ?? "")}"`;
  }
  return JSON.stringify(entry);
}

export function formatJournalTail(
  tail = DEFAULT_JOURNAL_TAIL,
  options: JournalOptions = {},
): string {
  const status = getJournalStatus(options);
  const data = readJournalTail(tail, options);

  const lines = [
    "Muad'Dib Local Journal",
    `Status: ${status.enabled ? "enabled (MUADDIB_JOURNAL=1)" : "disabled (default; set MUADDIB_JOURNAL=1 to opt in)"}`,
    `File:   ${data.path}`,
    "",
  ];

  if (!data.exists || data.entries.length === 0) {
    lines.push("No journal entries recorded yet.");
    if (!status.enabled) {
      lines.push("Set MUADDIB_JOURNAL=1 to record sanitized watch alerts, plan_craft targets, and session goals locally.");
    }
    return lines.join("\n");
  }

  lines.push(`Showing last ${data.entries.length} of ${data.total} entry/entries:`);
  for (const entry of data.entries) {
    lines.push(`[${entry.timestamp}] [${entry.event}] ${summarizeEntry(entry)}`);
  }
  return lines.join("\n");
}
