import {
  type ActionCaller,
  resolveFuelReserveMinutes,
} from "./actions-downstream.js";
import { BridgeError, type Bridge, stripForbiddenFields } from "./bridge.js";
import { isPipeClosedError } from "./downstream.js";
import type { CraftPlan } from "./planner.js";
import { resolveCargoStackVolumeM3 } from "./planner.js";
import { ALERT_THRESHOLDS } from "./status.js";

export type SafetyStopCode =
  | "overheat"
  | "low_hull"
  | "fuel_below_reserve"
  | "hostile_lock"
  | "under_attack";

export interface SafetyStopTrigger {
  code: SafetyStopCode;
  reason: string;
  value: number | string | null;
  threshold: number | string;
}

export interface SafetyCheckResult {
  safe: boolean;
  stops: SafetyStopTrigger[];
  fuel_reserve_minutes: number;
  snapshot: {
    hull_percent: number | null;
    fuel_minutes_left: number | null;
    fuel_current: number | null;
    fuel_capacity: number | null;
    internal_k: number | null;
    overheat_at_k: number;
    temperature_state: string | null;
    locked_by_count: number;
    attacking_count: number;
  };
}

export interface SafetyStopTelemetry {
  vitals?: {
    hull_hp?: number | null;
    hull_damage?: number | null;
    fuel?: number | null;
    fuel_capacity?: number | null;
    fuel_minutes_left?: number | null;
    cargo_used?: number | null;
    cargo_capacity?: number | null;
  } | null;
  temperature?: {
    internal?: number | null;
    external?: number | null;
    overheat_at?: number | null;
    state?: string | null;
  } | null;
  /** Live-confirmed list_targets shape: { active, attacking_me, health, locked, locking, targeted_by }. */
  targets?: {
    active?: number | string | null;
    attacking_me?: unknown[];
    health?: unknown[];
    locked?: unknown[];
    locking?: unknown[];
    targeted_by?: unknown[];
  } | null;
}

export interface ActionExecutionOptions {
  /** Override fuel reserve stop threshold in minutes (default MUADDIB_FUEL_RESERVE_MIN or 30). */
  fuelReserveMinutes?: number;
  /** Override environment for fuel reserve config. */
  env?: NodeJS.ProcessEnv;
  /** Poll interval while waiting for an industry job to complete (ms, default 2000). */
  pollIntervalMs?: number;
  /** Max polls per craft step to prevent runaway wait loops (default 180). */
  maxPollsPerStep?: number;
  /** Injectable sleep function for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function computeHullPercent(
  hullHp: number | null | undefined,
  hullDamage: number | null | undefined,
): number | null {
  const hp = finiteNum(hullHp);
  if (hp !== null && hp > 0) {
    const dmg = finiteNum(hullDamage) ?? 0;
    return Math.max(0, Math.min(100, round1(((hp - dmg) / hp) * 100)));
  }
  if (hp === 0) return 0;
  return null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pure deterministic safety stop evaluator checked BEFORE every v2 action and
 * DURING every job wait loop. Any stop aborts immediately with no retry.
 */
export function evaluateSafetyStops(
  telemetry: SafetyStopTelemetry,
  fuelReserveMinutes = resolveFuelReserveMinutes(),
): SafetyCheckResult {
  const stops: SafetyStopTrigger[] = [];

  const vitals = telemetry.vitals ?? {};
  const temp = telemetry.temperature ?? {};
  const targets = telemetry.targets ?? {};

  // 1. Heat over threshold
  const overheatAt =
    finiteNum(temp.overheat_at) && (temp.overheat_at as number) > 0
      ? (temp.overheat_at as number)
      : ALERT_THRESHOLDS.defaultOverheatK;
  const internalK = finiteNum(temp.internal);
  const tempState = typeof temp.state === "string" ? temp.state : null;
  const tempStateLower = (tempState ?? "").toLowerCase();

  if (
    (internalK !== null && internalK > overheatAt) ||
    tempStateLower === "overheated" ||
    tempStateLower === "critical"
  ) {
    stops.push({
      code: "overheat",
      reason:
        internalK !== null
          ? `Ship internal temperature (${round1(internalK)} K) exceeds overheat threshold (${overheatAt} K).`
          : `Ship thermal state is ${tempState}.`,
      value: internalK ?? tempState,
      threshold: overheatAt,
    });
  }

  // 2. Hull under 50%
  const hullPct = computeHullPercent(vitals.hull_hp, vitals.hull_damage);
  if (hullPct !== null && hullPct < ALERT_THRESHOLDS.hullMinPercent) {
    stops.push({
      code: "low_hull",
      reason: `Hull integrity (${hullPct}%) is below the ${ALERT_THRESHOLDS.hullMinPercent}% safety stop threshold.`,
      value: hullPct,
      threshold: ALERT_THRESHOLDS.hullMinPercent,
    });
  }

  // 3. Fuel under configurable reserve (default 30 min) or depleted
  const fuelMins = finiteNum(vitals.fuel_minutes_left);
  const fuelCurrent = finiteNum(vitals.fuel);
  const fuelCap = finiteNum(vitals.fuel_capacity);
  const fuelDepleted =
    fuelCurrent !== null && fuelCap !== null && fuelCap > 0 && fuelCurrent <= 0;

  if (fuelDepleted) {
    stops.push({
      code: "fuel_below_reserve",
      reason: `Fuel tanks are depleted (0 / ${fuelCap} remaining).`,
      value: 0,
      threshold: fuelReserveMinutes,
    });
  } else if (fuelMins !== null && fuelMins < fuelReserveMinutes) {
    stops.push({
      code: "fuel_below_reserve",
      reason: `Estimated fuel runway (${Math.round(fuelMins)} min) is below the ${fuelReserveMinutes} min safety reserve.`,
      value: Math.round(fuelMins),
      threshold: fuelReserveMinutes,
    });
  }

  // 4. Hostile lock / attack (observable read-only via list_targets; counts only, never ship IDs)
  // Live-validated list_targets keys: { active, attacking_me, health, locked, locking, targeted_by }.
  const attackingCount = Array.isArray(targets.attacking_me)
    ? targets.attacking_me.length
    : 0;
  const lockedByCount = Array.isArray(targets.targeted_by)
    ? targets.targeted_by.length
    : 0;

  if (attackingCount > 0) {
    stops.push({
      code: "under_attack",
      reason: `Ship is currently under attack (${attackingCount} attacking entity/entities observed via list_targets).`,
      value: attackingCount,
      threshold: 0,
    });
  } else if (lockedByCount > 0) {
    stops.push({
      code: "hostile_lock",
      reason: `Ship is target-locked (${lockedByCount} entity/entities locking ship observed via list_targets).`,
      value: lockedByCount,
      threshold: 0,
    });
  }

  return stripForbiddenFields({
    safe: stops.length === 0,
    stops,
    fuel_reserve_minutes: fuelReserveMinutes,
    snapshot: {
      hull_percent: hullPct,
      fuel_minutes_left: fuelMins !== null ? Math.round(fuelMins) : null,
      fuel_current: fuelCurrent !== null ? round1(fuelCurrent) : null,
      fuel_capacity: fuelCap !== null ? round1(fuelCap) : null,
      internal_k: internalK !== null ? round1(internalK) : null,
      overheat_at_k: overheatAt,
      temperature_state: tempState,
      locked_by_count: lockedByCount,
      attacking_count: attackingCount,
    },
  });
}

async function readSafetyTelemetry(
  readBridge: Bridge,
): Promise<SafetyStopTelemetry> {
  if (typeof readBridge.callAllowlistedDownstream !== "function") {
    throw new BridgeError(
      "capability_unavailable",
      "Read bridge does not support allowlisted safety telemetry reads.",
    );
  }

  const vitals = await readBridge.callAllowlistedDownstream<
    SafetyStopTelemetry["vitals"]
  >("get_vitals");

  let temperature: SafetyStopTelemetry["temperature"] = null;
  try {
    temperature = await readBridge.callAllowlistedDownstream<
      SafetyStopTelemetry["temperature"]
    >("get_temperature");
  } catch (e) {
    if (
      e instanceof BridgeError &&
      ["api_disabled", "permission_denied", "not_connected"].includes(e.code)
    ) {
      throw e;
    }
  }

  let targets: SafetyStopTelemetry["targets"] = null;
  try {
    targets = await readBridge.callAllowlistedDownstream<
      SafetyStopTelemetry["targets"]
    >("list_targets");
  } catch (e) {
    if (
      e instanceof BridgeError &&
      ["api_disabled", "permission_denied", "not_connected"].includes(e.code)
    ) {
      throw e;
    }
  }

  return { vitals, temperature, targets };
}

export async function checkSafetyStops(
  readBridge: Bridge,
  options: ActionExecutionOptions = {},
): Promise<SafetyCheckResult> {
  const reserve = resolveFuelReserveMinutes(
    options.fuelReserveMinutes,
    options.env,
  );
  const telemetry = await readSafetyTelemetry(readBridge);
  return evaluateSafetyStops(telemetry, reserve);
}

interface RawIndustryModule {
  module_id: number | string;
  name: string;
  online: boolean;
  job?: Record<string, unknown> | null;
}

interface RawIndustryResponse {
  modules?: RawIndustryModule[];
}

export interface RawCargoItem {
  item_id: number | string;
  type_id?: number;
  type_name: string;
  quantity: number;
  unit?: string;
  volume?: number;
  volume_m3?: number;
  unit_volume?: number;
  volume_per_unit?: number;
  density?: number;
  density_kg_per_m3?: number;
  is_fuel?: boolean;
}

export type StepItemSelectionResult =
  | {
      ok: true;
      itemIds: Array<number | string>;
      /**
       * True when one or more volume-based trait inputs had non-fuel qualifying
       * stacks whose cargo volume/density was absent; caller MUST validate via
       * `preview_recipe` before calling `start_job` and refuse if unprovable.
       */
      needsPreviewValidation?: boolean;
      unverifiedVolumeInputs?: string[];
      /** Alternative non-fuel item_id sets to try with `preview_recipe` when density is unknown. */
      previewCandidateSets?: Array<Array<number | string>>;
    }
  | { ok: false; reason: string };

interface RawCargoResponse {
  items?: RawCargoItem[];
}

/** Live-confirmed list_modules item shape (docs/official-tools.md). */
interface RawModule {
  module_id?: number | string;
  type_id?: number;
  type_name?: string;
  group_name?: string;
  category_name?: string;
  online?: boolean;
  active?: boolean;
  can_activate?: boolean;
  ready?: boolean;
  power_switch?: boolean;
  slot_online?: boolean | null;
  offline_reason?: string | null;
  power_draw?: number | null;
}

interface RawModulesResponse {
  modules?: RawModule[];
}

function readJobState(job: Record<string, unknown>): string {
  // Official list_industry job uses `state` ("running", "ready", "discontinuing",
  // "completing", "paused"); keep `status` only as defensive fallback.
  if (typeof job.state === "string") return job.state.toLowerCase();
  if (typeof job.status === "string") return job.status.toLowerCase();
  return "";
}

function isJobFinished(job: Record<string, unknown> | null | undefined): boolean {
  if (!job) return true;
  const state = readJobState(job);
  if (state === "completing" || state === "discontinuing") {
    return false;
  }
  if (["ready", "finished", "completed", "done", "awaiting_collection"].includes(state)) {
    return true;
  }
  if (job.finished === true || job.ready === true || job.completed === true) {
    return true;
  }
  const secsLeft = finiteNum(job.seconds_left ?? job.remaining_seconds);
  if (secsLeft !== null && secsLeft <= 0) {
    return true;
  }
  return false;
}

function isJobFailed(job: Record<string, unknown> | null | undefined): string | null {
  if (!job) return null;
  const state = readJobState(job);
  if (["paused", "failed", "cancelled", "canceled", "stopped"].includes(state)) {
    return state;
  }
  return null;
}

/**
 * Selects ONLY non-fuel (`is_fuel !== true`) cargo stack IDs that satisfy a
 * craft step's inputs. Guarantees fuel stacks are NEVER passed to `start_job`.
 *
 * - Exact `type_id` (non-null) path: matches stacks with that `type_id`,
 *   selecting largest stacks first (unchanged).
 * - Trait-based kg/count (`type_id === null` with `qualifying_types`): matches
 *   non-fuel stacks whose `type_id` is in `qualifying_types`, preferring the
 *   smallest single sufficient stack first, then the smallest sufficient
 *   same-`type_id` stack group (unchanged).
 * - Trait-based volume (`per_run_m3` / `unit === "m3"` with `qualifying_types`):
 *   computes stack volume in m³ from cargo `volume` / `unit_volume` / `density`
 *   on non-fuel qualifying stacks, picking smallest sufficient stack(s) first.
 *   Refuses immediately when known volume is short; if density/volume is omitted
 *   on qualifying non-fuel stacks, marks `needsPreviewValidation: true` so the
 *   executor validates via `preview_recipe` before `start_job` and refuses if
 *   volume cannot be proven.
 */
export function selectNonFuelItemIdsForStep(
  cargoItems: RawCargoItem[],
  stepInputs: CraftPlan["steps"][number]["inputs"],
): StepItemSelectionResult {
  const nonFuel = cargoItems.filter((item) => item.is_fuel !== true);
  const selectedIds: Array<number | string> = [];
  const seenIds = new Set<string>();
  const remainingByItemId = new Map<string, number>();
  const remainingVolByItemId = new Map<string, number | null>();
  for (const item of nonFuel) {
    const key = String(item.item_id);
    remainingByItemId.set(key, finiteNum(item.quantity) ?? 0);
    remainingVolByItemId.set(key, resolveCargoStackVolumeM3(item));
  }

  let needsPreviewValidation = false;
  const unverifiedVolumeInputs: string[] = [];
  const previewExtraGroups: Array<Array<Array<number | string>>> = [];

  for (const input of stepInputs) {
    const req = input.required;
    if (req === null || !Number.isFinite(req) || req <= 0) {
      return {
        ok: false,
        reason: `Step input "${input.name}" has unknown required quantity; refusing to execute.`,
      };
    }

    const qualifyingTypes =
      input.type_id === null &&
      Array.isArray(input.qualifying_types) &&
      input.qualifying_types.length > 0
        ? input.qualifying_types
        : null;

    const isVolumeInput =
      input.unit.toLowerCase() === "m3" ||
      (typeof input.per_run_m3 === "number" &&
        Number.isFinite(input.per_run_m3) &&
        input.per_run_m3 > 0);

    if (qualifyingTypes && isVolumeInput) {
      const qualifyingIds = new Set<number>();
      for (const qt of qualifyingTypes) {
        if (typeof qt.type_id === "number" && Number.isFinite(qt.type_id)) {
          qualifyingIds.add(qt.type_id);
        }
      }
      if (qualifyingIds.size === 0) {
        return {
          ok: false,
          reason: `Volume step input "${input.name}" has no valid qualifying_types type_id entries; refusing to execute.`,
        };
      }

      const qualifyingStacks = nonFuel
        .map((stack) => {
          const key = String(stack.item_id);
          return {
            stack,
            qty: remainingByItemId.get(key) ?? 0,
            vol: remainingVolByItemId.get(key) ?? null,
          };
        })
        .filter(
          (entry) =>
            typeof entry.stack.type_id === "number" &&
            qualifyingIds.has(entry.stack.type_id) &&
            entry.qty > 0,
        );

      const hasFuelQualifying = cargoItems.some(
        (c) =>
          c.is_fuel === true &&
          typeof c.type_id === "number" &&
          qualifyingIds.has(c.type_id),
      );

      if (qualifyingStacks.length === 0) {
        return {
          ok: false,
          reason: hasFuelQualifying
            ? `No non-fuel qualifying cargo stack for volume input "${input.name}" (need ${req} m3). Qualifying fuel stacks are strictly excluded and never consumed.`
            : `No non-fuel qualifying cargo stack for volume input "${input.name}" (need ${req} m3).`,
        };
      }

      const knownVolCandidates = qualifyingStacks.filter(
        (e): e is { stack: RawCargoItem; qty: number; vol: number } =>
          e.vol !== null && e.vol > 0,
      );
      const unknownVolCandidates = qualifyingStacks.filter((e) => e.vol === null);

      // 1. Prefer smallest single non-fuel qualifying stack whose known volume >= req.
      const singleSufficientVol = knownVolCandidates
        .filter((e) => e.vol >= req)
        .sort((a, b) => {
          if (a.vol !== b.vol) return a.vol - b.vol;
          return String(a.stack.item_id).localeCompare(String(b.stack.item_id));
        });

      if (singleSufficientVol.length > 0) {
        const chosen = singleSufficientVol[0];
        const key = String(chosen.stack.item_id);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          selectedIds.push(chosen.stack.item_id);
        }
        remainingVolByItemId.set(key, Math.max(0, chosen.vol - req));
        continue;
      }

      // 2. Otherwise check same-type_id non-fuel stacks whose known volumes sum >= req.
      const knownByTypeId = new Map<number, typeof knownVolCandidates>();
      for (const entry of knownVolCandidates) {
        const tid = entry.stack.type_id as number;
        const list = knownByTypeId.get(tid) ?? [];
        list.push(entry);
        knownByTypeId.set(tid, list);
      }

      const sufficientVolGroups = [...knownByTypeId.entries()]
        .map(([typeId, list]) => ({
          typeId,
          list,
          totalVol: list.reduce((sum, e) => sum + e.vol, 0),
        }))
        .filter((g) => g.totalVol >= req)
        .sort((a, b) => {
          if (a.totalVol !== b.totalVol) return a.totalVol - b.totalVol;
          return a.typeId - b.typeId;
        });

      if (sufficientVolGroups.length > 0) {
        const group = sufficientVolGroups[0];
        const ordered = [...group.list].sort((a, b) => {
          if (a.vol !== b.vol) return a.vol - b.vol;
          return String(a.stack.item_id).localeCompare(String(b.stack.item_id));
        });
        let remainingM3 = req;
        for (const entry of ordered) {
          if (remainingM3 <= 0) break;
          const key = String(entry.stack.item_id);
          if (!seenIds.has(key)) {
            seenIds.add(key);
            selectedIds.push(entry.stack.item_id);
          }
          const take = Math.min(entry.vol, remainingM3);
          remainingVolByItemId.set(key, Math.max(0, entry.vol - take));
          remainingM3 -= take;
        }
        continue;
      }

      // 3. If ALL qualifying non-fuel stacks had known volume/density, refuse immediately.
      if (unknownVolCandidates.length === 0) {
        let bestKnownVol = 0;
        for (const list of knownByTypeId.values()) {
          const sum = list.reduce((acc, e) => acc + e.vol, 0);
          if (sum > bestKnownVol) bestKnownVol = sum;
        }
        const bestVolDisplay = Math.round(bestKnownVol * 1000) / 1000;
        return {
          ok: false,
          reason: hasFuelQualifying
            ? `Insufficient non-fuel qualifying volume for "${input.name}" (need ${req} m3, have ${bestVolDisplay} m3 non-fuel). Qualifying fuel stacks are strictly excluded and never consumed.`
            : `Insufficient non-fuel qualifying volume for "${input.name}" in cargo (need ${req} m3, have ${bestVolDisplay} m3).`,
        };
      }

      // 4. Density/volume omitted in cargo for one or more qualifying non-fuel stacks:
      // select candidate non-fuel groups by type_id and require preview_recipe proof before start_job.
      const unknownByTypeId = new Map<number, typeof qualifyingStacks>();
      for (const entry of qualifyingStacks) {
        const tid = entry.stack.type_id as number;
        const list = unknownByTypeId.get(tid) ?? [];
        list.push(entry);
        unknownByTypeId.set(tid, list);
      }
      const candidateGroups = [...unknownByTypeId.entries()]
        .filter(([, list]) => list.some((e) => e.vol === null))
        .map(([typeId, list]) => ({
          typeId,
          itemIds: [...list]
            .sort((a, b) => a.qty - b.qty)
            .map((e) => e.stack.item_id),
          totalQty: list.reduce((sum, e) => sum + e.qty, 0),
        }))
        .sort((a, b) => {
          if (a.totalQty !== b.totalQty) return a.totalQty - b.totalQty;
          return a.typeId - b.typeId;
        });

      needsPreviewValidation = true;
      unverifiedVolumeInputs.push(input.name);
      previewExtraGroups.push(candidateGroups.map((g) => g.itemIds));
      for (const id of candidateGroups[0].itemIds) {
        const key = String(id);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          selectedIds.push(id);
        }
      }
      continue;
    }

    if (qualifyingTypes) {
      const qualifyingIds = new Set<number>();
      for (const qt of qualifyingTypes) {
        if (typeof qt.type_id === "number" && Number.isFinite(qt.type_id)) {
          qualifyingIds.add(qt.type_id);
        }
      }

      if (qualifyingIds.size === 0) {
        return {
          ok: false,
          reason: `Step input "${input.name}" has no valid qualifying_types type_id entries; refusing to execute.`,
        };
      }

      const candidates = nonFuel
        .map((stack) => ({
          stack,
          avail: remainingByItemId.get(String(stack.item_id)) ?? 0,
        }))
        .filter(
          (entry) =>
            typeof entry.stack.type_id === "number" &&
            qualifyingIds.has(entry.stack.type_id) &&
            entry.avail > 0,
        );

      // 1. Prefer the smallest single non-fuel stack that alone covers `req`.
      const singleSufficient = candidates
        .filter((entry) => entry.avail >= req)
        .sort((a, b) => {
          if (a.avail !== b.avail) return a.avail - b.avail;
          return String(a.stack.item_id).localeCompare(String(b.stack.item_id));
        });

      if (singleSufficient.length > 0) {
        const chosen = singleSufficient[0];
        const key = String(chosen.stack.item_id);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          selectedIds.push(chosen.stack.item_id);
        }
        remainingByItemId.set(key, Math.max(0, chosen.avail - req));
        continue;
      }

      // 2. Otherwise, check same-type_id non-fuel groups that sum to >= req,
      // picking the smallest sufficient group and its smallest stacks first.
      const byTypeId = new Map<number, typeof candidates>();
      for (const entry of candidates) {
        const tid = entry.stack.type_id as number;
        const list = byTypeId.get(tid) ?? [];
        list.push(entry);
        byTypeId.set(tid, list);
      }

      const sufficientGroups = [...byTypeId.entries()]
        .map(([typeId, list]) => ({
          typeId,
          list,
          total: list.reduce((sum, e) => sum + e.avail, 0),
        }))
        .filter((g) => g.total >= req)
        .sort((a, b) => {
          if (a.total !== b.total) return a.total - b.total;
          return a.typeId - b.typeId;
        });

      if (sufficientGroups.length > 0) {
        const group = sufficientGroups[0];
        const ordered = [...group.list].sort((a, b) => {
          if (a.avail !== b.avail) return a.avail - b.avail;
          return String(a.stack.item_id).localeCompare(String(b.stack.item_id));
        });
        let remaining = req;
        for (const entry of ordered) {
          if (remaining <= 0) break;
          const key = String(entry.stack.item_id);
          if (!seenIds.has(key)) {
            seenIds.add(key);
            selectedIds.push(entry.stack.item_id);
          }
          const take = Math.min(entry.avail, remaining);
          remainingByItemId.set(key, Math.max(0, entry.avail - take));
          remaining -= take;
        }
        continue;
      }

      // 3. Refuse safely: no qualifying non-fuel stack(s) satisfy `req`.
      let bestNonFuelTotal = 0;
      for (const list of byTypeId.values()) {
        const total = list.reduce((sum, e) => sum + e.avail, 0);
        if (total > bestNonFuelTotal) bestNonFuelTotal = total;
      }
      const hasFuelQualifying = cargoItems.some(
        (c) =>
          c.is_fuel === true &&
          typeof c.type_id === "number" &&
          qualifyingIds.has(c.type_id),
      );
      return {
        ok: false,
        reason: hasFuelQualifying
          ? `Insufficient non-fuel qualifying material for "${input.name}" (need ${req}, have ${round1(bestNonFuelTotal)} non-fuel). Qualifying fuel stacks are strictly excluded and never consumed.`
          : `Insufficient non-fuel qualifying material for "${input.name}" in cargo (need ${req}, have ${round1(bestNonFuelTotal)}).`,
      };
    }

    // Exact type_id / name path (unchanged).
    const matching = nonFuel
      .filter((c) => {
        if (input.type_id !== null && typeof c.type_id === "number") {
          return c.type_id === input.type_id;
        }
        return c.type_name.toLowerCase() === input.name.toLowerCase();
      })
      .sort((a, b) => (b.quantity ?? 0) - (a.quantity ?? 0));

    let accumulated = 0;
    for (const stack of matching) {
      const key = String(stack.item_id);
      if (!seenIds.has(key)) {
        seenIds.add(key);
        selectedIds.push(stack.item_id);
      }
      accumulated += finiteNum(stack.quantity) ?? 0;
      if (accumulated >= req) break;
    }

    if (accumulated < req) {
      const hasFuelMatch = cargoItems.some(
        (c) =>
          c.is_fuel === true &&
          ((input.type_id !== null && c.type_id === input.type_id) ||
            c.type_name.toLowerCase() === input.name.toLowerCase()),
      );
      return {
        ok: false,
        reason: hasFuelMatch
          ? `Insufficient non-fuel "${input.name}" (need ${req}, have ${round1(accumulated)} non-fuel). Matching fuel stacks are strictly excluded and never consumed.`
          : `Insufficient non-fuel "${input.name}" in cargo (need ${req}, have ${round1(accumulated)}).`,
      };
    }
  }

  if (needsPreviewValidation) {
    // Build deduplicated candidate item_id sets for preview_recipe validation.
    const baseFixedIds = selectedIds.filter(
      (id) => !previewExtraGroups.some((groups) => groups[0]?.includes(id)),
    );
    const candidateSets: Array<Array<number | string>> = [];
    const combine = (idx: number, acc: Array<number | string>) => {
      if (candidateSets.length >= 16) return;
      if (idx >= previewExtraGroups.length) {
        const dedup: Array<number | string> = [];
        const seen = new Set<string>();
        for (const id of [...baseFixedIds, ...acc]) {
          const k = String(id);
          if (!seen.has(k)) {
            seen.add(k);
            dedup.push(id);
          }
        }
        candidateSets.push(dedup);
        return;
      }
      for (const groupIds of previewExtraGroups[idx]) {
        combine(idx + 1, [...acc, ...groupIds]);
      }
    };
    combine(0, []);

    return {
      ok: true,
      itemIds: candidateSets[0] ?? selectedIds,
      needsPreviewValidation: true,
      unverifiedVolumeInputs,
      previewCandidateSets: candidateSets.length > 0 ? candidateSets : [selectedIds],
    };
  }

  return { ok: true, itemIds: selectedIds };
}

interface RawPreviewRecipeValidationResponse {
  runs?: number;
  max_runs?: number;
  seconds?: number;
  error?: unknown;
  outputs?: unknown[];
}

/**
 * Resolves non-fuel cargo item_ids for a craft step and — whenever a volume-based
 * trait input lacked cargo density/volume data — strictly validates the chosen
 * non-fuel stacks through allowlisted read-only `preview_recipe` BEFORE `start_job`.
 * Refuses safely with a specific reason if volume cannot be proven.
 */
export async function resolveAndValidateStepItemIds(
  readBridge: Bridge,
  cargoItems: RawCargoItem[],
  step: CraftPlan["steps"][number],
  facilityModuleId: number | string,
): Promise<{ ok: true; itemIds: Array<number | string>; validatedViaPreview?: boolean } | { ok: false; reason: string }> {
  const selection = selectNonFuelItemIdsForStep(cargoItems, step.inputs);
  if (!selection.ok) {
    return selection;
  }

  if (!selection.needsPreviewValidation) {
    return { ok: true, itemIds: selection.itemIds };
  }

  const unverifiedLabel = (selection.unverifiedVolumeInputs ?? []).join(", ");
  if (typeof readBridge.callAllowlistedDownstream !== "function") {
    return {
      ok: false,
      reason: `Cannot prove volume for "${unverifiedLabel}": cargo density/volume is unknown and preview_recipe validation is unavailable; refusing start_job.`,
    };
  }

  const candidateSets = selection.previewCandidateSets ?? [selection.itemIds];
  let lastRefusal = "preview_recipe did not confirm sufficient volume";

  for (const candidateIds of candidateSets) {
    try {
      const preview =
        await readBridge.callAllowlistedDownstream<RawPreviewRecipeValidationResponse>(
          "preview_recipe",
          {
            module_id: facilityModuleId,
            recipe_id: step.recipe_id,
            item_ids: candidateIds,
            runs: step.runs,
          },
        );

      if (!preview || typeof preview !== "object" || preview.error) {
        lastRefusal = `preview_recipe returned an invalid or error response`;
        continue;
      }

      const maxRuns = finiteNum(preview.max_runs);
      const runsVal = finiteNum(preview.runs);

      if (maxRuns !== null && maxRuns < step.runs) {
        lastRefusal = `preview_recipe reported max_runs=${maxRuns} (need ${step.runs} run(s))`;
        continue;
      }
      if (runsVal !== null && runsVal < step.runs) {
        lastRefusal = `preview_recipe reported runs=${runsVal} (need ${step.runs} run(s))`;
        continue;
      }
      if (maxRuns === null && runsVal === null) {
        lastRefusal = `preview_recipe omitted both runs and max_runs; cannot prove volume covers ${step.runs} run(s)`;
        continue;
      }

      return {
        ok: true,
        itemIds: candidateIds,
        validatedViaPreview: true,
      };
    } catch (e) {
      if (
        e instanceof BridgeError &&
        ["api_disabled", "permission_denied", "not_connected"].includes(e.code)
      ) {
        throw e;
      }
      lastRefusal = e instanceof Error ? e.message : String(e);
    }
  }

  return {
    ok: false,
    reason: `Volume could not be proven via preview_recipe for "${unverifiedLabel}" (${step.runs} run(s) on ${step.facility}): ${lastRefusal}. Refusing to execute start_job.`,
  };
}

/**
 * Tool 5: `craft(target, quantity = 1, confirm = false)`
 * Dry-run by default (returns full plan, non-fuel inputs consumed, fuel impact,
 * and safety check). When confirm: true, executes plan steps one job at a time
 * via `muaddib-actions` (`industry` scope: start_job, collect_output, stop_job),
 * polling safety stops continuously and never consuming fuel stacks.
 */
export async function runCraftAction(
  readBridge: Bridge,
  actionCaller: ActionCaller,
  args: { target: string; quantity: number; confirm: boolean },
  options: ActionExecutionOptions = {},
): Promise<Record<string, unknown>> {
  const { target, quantity, confirm } = args;
  const plan = await readBridge.request<CraftPlan>("plan_craft", {
    target,
    quantity,
  });
  const safety = await checkSafetyStops(readBridge, options);

  const inputsConsumed = plan.steps.flatMap((step) =>
    step.inputs.map((inp) => ({
      step_recipe: step.recipe,
      facility: step.facility,
      name: inp.name,
      required: inp.required,
      from_cargo: inp.from_cargo,
      produced_by_prior_step: inp.produced,
      to_gather: inp.to_gather,
      unit: inp.unit,
      is_fuel: false,
    })),
  );

  const whatWouldHappen = plan.steps.map(
    (s, i) =>
      `Step ${i + 1}: start_job "${s.recipe}" (${s.runs} run(s)) on ${s.facility}, wait for completion while checking safety stops, then collect_output into cargo.`,
  );

  const fuelImpact = {
    fuel_stacks_consumed: 0,
    estimated_fuel_minutes_remaining: safety.snapshot.fuel_minutes_left,
    fuel_reserve_minutes: safety.fuel_reserve_minutes,
    source:
      safety.snapshot.fuel_minutes_left !== null ? "estimate" : "unknown",
    note: "Cargo stacks marked is_fuel: true are strictly excluded from start_job item_ids and never consumed as ingredients; ship facilities consume normal power/fuel while running.",
  };

  const blockingReasons: string[] = [];
  if (!plan.found) {
    blockingReasons.push(`No recipe found matching target "${target}".`);
  }
  for (const b of plan.blockers) {
    blockingReasons.push(b.message);
  }
  if (plan.shopping_list.length > 0) {
    blockingReasons.push(
      `Missing raw non-fuel materials to gather first: ${plan.shopping_list.map((s) => `${s.quantity_needed} ${s.unit} ${s.name}`).join(", ")}.`,
    );
  }
  if (!safety.safe) {
    for (const s of safety.stops) {
      blockingReasons.push(`Safety stop (${s.code}): ${s.reason}`);
    }
  }

  // Confirmation gate: absent or false ALWAYS returns dry-run preview, never mutating.
  if (confirm !== true) {
    return stripForbiddenFields({
      tool: "craft",
      mode: "dry_run",
      executed: false,
      confirm_required: true,
      can_execute_now: blockingReasons.length === 0 && plan.steps.length > 0,
      blocking_reasons: blockingReasons,
      what_would_happen: whatWouldHappen,
      inputs_consumed: inputsConsumed,
      fuel_impact: fuelImpact,
      safety_check: safety,
      plan,
      message:
        "Dry-run preview only (confirm was not true). Re-run with confirm: true to execute one job at a time via muaddib-actions (industry scope).",
    });
  }

  // Confirmed execution — refuse immediately on any pre-flight safety stop or unrunnable plan.
  if (!safety.safe) {
    return stripForbiddenFields({
      tool: "craft",
      mode: "aborted",
      executed: false,
      aborted: true,
      abort_reason: `Safety stop triggered before starting craft: ${safety.stops.map((s) => s.reason).join(" ")}`,
      safety_stops: safety.stops,
      completed_steps: [],
      fuel_stacks_consumed: 0,
      retryable: false,
    });
  }

  if (blockingReasons.length > 0 || plan.steps.length === 0) {
    return stripForbiddenFields({
      tool: "craft",
      mode: "aborted",
      executed: false,
      aborted: true,
      abort_reason: blockingReasons.join(" ") || "Craft plan has no executable steps.",
      completed_steps: [],
      fuel_stacks_consumed: 0,
      plan,
      retryable: false,
    });
  }

  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxPollsPerStep = options.maxPollsPerStep ?? 180;
  const sleep = options.sleep ?? defaultSleep;

  const completedSteps: Array<{
    step: number;
    facility: string;
    recipe: string;
    runs: number;
    item_ids_used: Array<number | string>;
    collected: boolean;
  }> = [];

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];

    // Safety stop re-check before EVERY step.
    const preStepSafety = await checkSafetyStops(readBridge, options);
    if (!preStepSafety.safe) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: completedSteps.length > 0,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: `Safety stop triggered before step ${i + 1} ("${step.recipe}"): ${preStepSafety.stops.map((s) => s.reason).join(" ")}`,
        safety_stops: preStepSafety.stops,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }

    // Resolve live facility module_id and verify facility is online & idle.
    const industry =
      await readBridge.callAllowlistedDownstream!<RawIndustryResponse>(
        "list_industry",
      );
    const facility = (industry.modules ?? []).find(
      (m) => m.name.toLowerCase() === step.facility.toLowerCase(),
    );
    if (!facility) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: completedSteps.length > 0,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: `Facility "${step.facility}" not found in list_industry.`,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }
    if (!facility.online) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: completedSteps.length > 0,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: `Facility "${step.facility}" went offline before step ${i + 1}.`,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }
    if (facility.job) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: completedSteps.length > 0,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: `Facility "${step.facility}" is busy with an existing job; Muad'Dib runs one job at a time and will not overwrite active jobs.`,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }

    // Re-read cargo and pick ONLY non-fuel item_ids (hard fuel protection +
    // preview_recipe validation whenever a volume-based trait input lacks density data).
    const cargo =
      await readBridge.callAllowlistedDownstream!<RawCargoResponse>("list_cargo");
    const selection = await resolveAndValidateStepItemIds(
      readBridge,
      cargo.items ?? [],
      step,
      facility.module_id,
    );
    if (!selection.ok) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: completedSteps.length > 0,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: selection.reason,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }

    // Ensure action client is connected BEFORE dispatching start_job.
    // If pipe drops BEFORE start_job is dispatched, reconnect once safely.
    try {
      await actionCaller.connect();
    } catch (e) {
      if (isPipeClosedError(e)) {
        await actionCaller.close?.();
        await actionCaller.connect();
      } else {
        throw e;
      }
    }

    // Start the single job via separate `muaddib-actions` client (`industry` scope).
    // If pipe drops BEFORE dispatch (explicit dispatched === false), reconnect & retry once.
    // If pipe drops AFTER dispatch (in-flight), NEVER double-execute — report unknown outcome!
    const startJobArgs = {
      module_id: facility.module_id,
      recipe_id: step.recipe_id,
      runs: step.runs,
      item_ids: selection.itemIds,
    };
    try {
      await actionCaller.callActionTool("start_job", startJobArgs);
    } catch (e) {
      if (isPipeClosedError(e)) {
        const failedBeforeDispatch =
          e instanceof BridgeError && e.dispatched === false;
        if (failedBeforeDispatch) {
          await actionCaller.close?.();
          await actionCaller.connect();
          try {
            await actionCaller.callActionTool("start_job", startJobArgs);
          } catch (retryErr) {
            if (isPipeClosedError(retryErr)) {
              const postDispatch =
                !(retryErr instanceof BridgeError && retryErr.dispatched === false);
              return stripForbiddenFields({
                tool: "craft",
                mode: "aborted",
                executed: postDispatch || completedSteps.length > 0,
                outcome_unknown: postDispatch,
                aborted: true,
                aborted_at_step: i + 1,
                abort_reason: postDispatch
                  ? `Downstream pipe closed after start_job was dispatched for step ${i + 1} ("${step.recipe}") — outcome is unknown; refusing to retry to prevent double-execution. Check ${step.facility} in-game.`
                  : `Downstream pipe closed before start_job could be dispatched for step ${i + 1} ("${step.recipe}") even after reconnecting once.`,
                completed_steps: completedSteps,
                fuel_stacks_consumed: 0,
                retryable: false,
              });
            }
            throw retryErr;
          }
        } else {
          // Pipe dropped during/after start_job dispatch -> NEVER retry / double-execute!
          return stripForbiddenFields({
            tool: "craft",
            mode: "aborted",
            executed: true,
            outcome_unknown: true,
            aborted: true,
            aborted_at_step: i + 1,
            abort_reason: `Downstream pipe closed after start_job was dispatched for step ${i + 1} ("${step.recipe}") — outcome is unknown; refusing to retry to prevent double-execution. Check ${step.facility} in-game.`,
            completed_steps: completedSteps,
            fuel_stacks_consumed: 0,
            retryable: false,
          });
        }
      } else {
        throw e;
      }
    }

    // Wait for completion, checking safety stops on every poll.
    let finished = false;
    for (let poll = 0; poll < maxPollsPerStep; poll++) {
      let loopSafety: SafetyCheckResult;
      let indPoll: RawIndustryResponse;
      try {
        loopSafety = await checkSafetyStops(readBridge, options);
      } catch (e) {
        if (isPipeClosedError(e)) {
          return stripForbiddenFields({
            tool: "craft",
            mode: "aborted",
            executed: true,
            outcome_unknown: true,
            aborted: true,
            aborted_at_step: i + 1,
            abort_reason: `Downstream pipe closed during post-dispatch safety poll for step ${i + 1} ("${step.recipe}") — job was already dispatched; outcome is unknown (will not re-execute). Check ${step.facility} in-game.`,
            completed_steps: completedSteps,
            fuel_stacks_consumed: 0,
            retryable: false,
          });
        }
        throw e;
      }
      if (!loopSafety.safe) {
        // Best-effort safe stop of running job before aborting.
        let stopIssued = false;
        try {
          await actionCaller.callActionTool("stop_job", {
            module_id: facility.module_id,
            now: false,
          });
          stopIssued = true;
        } catch {
          // Do not mask the safety stop reason if stop_job fails.
        }
        return stripForbiddenFields({
          tool: "craft",
          mode: "aborted",
          executed: true,
          aborted: true,
          aborted_at_step: i + 1,
          stop_job_issued: stopIssued,
          abort_reason: `Safety stop triggered mid-craft during step ${i + 1} ("${step.recipe}"): ${loopSafety.stops.map((s) => s.reason).join(" ")}`,
          safety_stops: loopSafety.stops,
          completed_steps: completedSteps,
          fuel_stacks_consumed: 0,
          retryable: false,
        });
      }

      try {
        indPoll =
          await readBridge.callAllowlistedDownstream!<RawIndustryResponse>(
            "list_industry",
          );
      } catch (e) {
        if (isPipeClosedError(e)) {
          return stripForbiddenFields({
            tool: "craft",
            mode: "aborted",
            executed: true,
            outcome_unknown: true,
            aborted: true,
            aborted_at_step: i + 1,
            abort_reason: `Downstream pipe closed while polling ${step.facility} for step ${i + 1} ("${step.recipe}") — job was already dispatched; outcome is unknown (will not re-execute). Check ${step.facility} in-game.`,
            completed_steps: completedSteps,
            fuel_stacks_consumed: 0,
            retryable: false,
          });
        }
        throw e;
      }
      const liveFac = (indPoll.modules ?? []).find(
        (m) => String(m.module_id) === String(facility.module_id),
      );
      const job = liveFac?.job ?? null;

      const failedStatus = isJobFailed(job);
      if (failedStatus) {
        return stripForbiddenFields({
          tool: "craft",
          mode: "aborted",
          executed: true,
          aborted: true,
          aborted_at_step: i + 1,
          abort_reason: `Job for "${step.recipe}" on ${step.facility} entered status "${failedStatus}"; stopping with no retry.`,
          completed_steps: completedSteps,
          fuel_stacks_consumed: 0,
          retryable: false,
        });
      }

      if (isJobFinished(job)) {
        finished = true;
        break;
      }

      await sleep(pollIntervalMs);
    }

    if (!finished) {
      return stripForbiddenFields({
        tool: "craft",
        mode: "aborted",
        executed: true,
        aborted: true,
        aborted_at_step: i + 1,
        abort_reason: `Timed out waiting for step ${i + 1} ("${step.recipe}") after ${maxPollsPerStep} polls; check the facility in-game.`,
        completed_steps: completedSteps,
        fuel_stacks_consumed: 0,
        retryable: false,
      });
    }

    // Collect output into ship cargo (destination_id: 0) before the next dependent step.
    try {
      await actionCaller.callActionTool("collect_output", {
        module_id: facility.module_id,
        destination_id: 0,
      });
    } catch (e) {
      if (isPipeClosedError(e)) {
        return stripForbiddenFields({
          tool: "craft",
          mode: "aborted",
          executed: true,
          outcome_unknown: true,
          aborted: true,
          aborted_at_step: i + 1,
          abort_reason: `Downstream pipe closed during collect_output for step ${i + 1} ("${step.recipe}") — job completed on ${step.facility}; outcome of collection is unknown (will not re-execute). Check ${step.facility} in-game.`,
          completed_steps: completedSteps,
          fuel_stacks_consumed: 0,
          retryable: false,
        });
      }
      throw e;
    }

    completedSteps.push({
      step: i + 1,
      facility: step.facility,
      recipe: step.recipe,
      runs: step.runs,
      item_ids_used: selection.itemIds,
      collected: true,
    });
  }

  const finalSafety = await checkSafetyStops(readBridge, options);
  return stripForbiddenFields({
    tool: "craft",
    mode: "executed",
    executed: true,
    aborted: false,
    target,
    quantity,
    completed_steps: completedSteps,
    fuel_stacks_consumed: 0,
    safety_check: finalSafety,
  });
}

/**
 * Tool 6: `raise_shield(confirm = false)`
 * Dry-run preview shows Displacement Shield status, fuel endurance estimate
 * (labeled estimate), safety check, and exact `ship`-scope commands that would
 * run (`set_module_online` / `activate_module`). If no Displacement Shield is
 * fitted or the official surface provides no activation switch/slot for it,
 * returns `capability_unavailable` cleanly—never hacks around via UI/keys.
 */
export async function runRaiseShieldAction(
  readBridge: Bridge,
  actionCaller: ActionCaller,
  args: { confirm: boolean },
  options: ActionExecutionOptions = {},
): Promise<Record<string, unknown>> {
  if (typeof readBridge.callAllowlistedDownstream !== "function") {
    throw new BridgeError(
      "capability_unavailable",
      "Read bridge does not support allowlisted module reads.",
    );
  }

  const [modulesResp, safety] = await Promise.all([
    readBridge.callAllowlistedDownstream<RawModulesResponse>("list_modules"),
    checkSafetyStops(readBridge, options),
  ]);

  const shieldMod = (modulesResp.modules ?? []).find(
    (m) =>
      typeof m.type_name === "string" &&
      /displacement\s*shield/i.test(m.type_name),
  );

  const fuelMins = safety.snapshot.fuel_minutes_left;
  const fuelHours = fuelMins !== null ? round1(fuelMins / 60) : null;
  const fuelImpact = {
    estimated_hours_remaining: fuelHours,
    estimated_minutes_remaining: fuelMins,
    source: fuelHours !== null ? "estimate" : "unknown",
    estimate_note:
      fuelHours !== null
        ? "Estimate derived from get_vitals.fuel_minutes_left at current burn rate; actual displacement shield fuel burn once active may differ."
        : "Fuel endurance cannot be estimated from current telemetry (fuel_minutes_left unavailable).",
  };

  if (!shieldMod || shieldMod.module_id === undefined) {
    throw new BridgeError(
      "capability_unavailable",
      "No Displacement Shield module with a controllable module_id was found in list_modules (official Ghost Protocol has no dedicated raise_displacement_shield tool). Fit a Displacement Shield or raise it manually in-game.",
    );
  }

  const isOnline = shieldMod.online === true;
  const isActive = shieldMod.active === true;
  const hasSwitch = shieldMod.power_switch !== false;
  const canActivate = shieldMod.can_activate === true;
  const isReady = shieldMod.ready === true;
  const slotOnline =
    typeof shieldMod.slot_online === "boolean" ? shieldMod.slot_online : null;
  const offlineReason =
    typeof shieldMod.offline_reason === "string" && shieldMod.offline_reason.trim()
      ? shieldMod.offline_reason.trim()
      : null;

  const needsOnline = !isOnline && hasSwitch;
  const needsActivate = canActivate && !isActive;
  const alreadyActive = isOnline && (isActive || !canActivate);
  const unsupportedByOfficialApi =
    !alreadyActive && !needsOnline && !needsActivate;

  const plannedCalls: string[] = [];
  if (offlineReason) {
    plannedCalls.push(
      `Note: game currently reports offline_reason "${offlineReason}" — resolve before bringing the module online.`,
    );
  }
  if (isOnline && canActivate && !isActive && slotOnline === false) {
    plannedCalls.push(
      `Note: HUD slot lags behind online=true (slot_online=false); toggle set_module_online off/on if activate_module refuses.`,
    );
  }
  if (needsOnline) {
    plannedCalls.push(
      `set_module_online({ module_id: ${shieldMod.module_id}, online: true }) [ship scope]`,
    );
  }
  if (needsActivate) {
    plannedCalls.push(
      `activate_module({ module_id: ${shieldMod.module_id} }) [ship scope]`,
    );
  }

  if (args.confirm !== true) {
    return stripForbiddenFields({
      tool: "raise_shield",
      mode: "dry_run",
      executed: false,
      confirm_required: true,
      official_activation_supported: !unsupportedByOfficialApi,
      already_active: alreadyActive,
      module: {
        name: shieldMod.type_name,
        online: isOnline,
        active: isActive,
        can_activate: canActivate,
        ready: isReady,
        power_switch: hasSwitch,
        slot_online: slotOnline,
        offline_reason: offlineReason,
      },
      what_would_happen: alreadyActive
        ? ["Displacement Shield is already online/active; no mutation needed."]
        : unsupportedByOfficialApi
          ? [
              "No official ship-scope activation path available for this module (power_switch=false and can_activate=false); calling with confirm: true will return capability_unavailable.",
            ]
          : plannedCalls,
      inputs_consumed: [],
      fuel_impact: fuelImpact,
      safety_check: safety,
      message:
        "Dry-run preview only (confirm was not true). Re-run with confirm: true to execute via muaddib-actions (ship scope).",
    });
  }

  if (!safety.safe) {
    return stripForbiddenFields({
      tool: "raise_shield",
      mode: "aborted",
      executed: false,
      aborted: true,
      abort_reason: `Safety stop triggered before raising shield: ${safety.stops.map((s) => s.reason).join(" ")}`,
      safety_stops: safety.stops,
      fuel_impact: fuelImpact,
      retryable: false,
    });
  }

  if (alreadyActive) {
    return stripForbiddenFields({
      tool: "raise_shield",
      mode: "executed",
      executed: false,
      already_active: true,
      module: { name: shieldMod.type_name, online: isOnline, active: isActive },
      fuel_impact: fuelImpact,
      safety_check: safety,
      message: "Displacement Shield is already online/active.",
    });
  }

  if (unsupportedByOfficialApi) {
    throw new BridgeError(
      "capability_unavailable",
      "Official Ghost Protocol exposes no dedicated displacement shield activation tool and this fitted module reports power_switch=false and can_activate=false. Muad'Dib will not hack around UI/keybinds; raise the shield manually in-game.",
    );
  }

  const actionsTaken: string[] = [];
  if (needsOnline) {
    await actionCaller.callActionTool("set_module_online", {
      module_id: shieldMod.module_id,
      online: true,
    });
    actionsTaken.push("set_module_online");
  }
  if (needsActivate) {
    await actionCaller.callActionTool("activate_module", {
      module_id: shieldMod.module_id,
    });
    actionsTaken.push("activate_module");
  }

  return stripForbiddenFields({
    tool: "raise_shield",
    mode: "executed",
    executed: true,
    aborted: false,
    module: { name: shieldMod.type_name },
    actions_taken: actionsTaken,
    fuel_impact: fuelImpact,
    safety_check: safety,
  });
}

/**
 * Tool 7: `mine(confirm = false)` — PREVIEW-ONLY in v2.
 *
 * Honest architectural decision (verified against docs/official-tools.md):
 * Safe EF Helper-style mining requires observing beam collision/hit state
 * (`get_beam_state`, `get_beam_end`), turret heat (separate from ship heat),
 * physical collision shapes (`list_collision_objects`, `get_collision_shapes`),
 * and mineable target ball_ids (`list_nearby`). None of those tools are in
 * Muad'Dib's frozen 19-tool read-only allowlist (and `list_nearby` exposes
 * other-player ships/positions, violating our privacy boundary). Therefore
 * `mine` never executes mutations (even when confirm: true) and ships strictly
 * as preview-only with an honest explanation.
 */
export async function runMinePreview(
  readBridge: Bridge,
  args: { confirm: boolean },
  options: ActionExecutionOptions = {},
): Promise<Record<string, unknown>> {
  const [ship, safety] = await Promise.all([
    readBridge.request<{
      cargo?: { used_m3?: number; capacity_m3?: number };
      modules?: Array<{ name: string; slot?: string; powered?: boolean; active?: boolean }>;
    }>("ship_state"),
    checkSafetyStops(readBridge, options),
  ]);

  const miningModules = (ship.modules ?? []).filter((m) =>
    /\b(cutting|mining|laser|miner|extractor)\b/i.test(m.name),
  );
  const usedM3 = finiteNum(ship.cargo?.used_m3);
  const capM3 = finiteNum(ship.cargo?.capacity_m3);
  const freeM3 =
    usedM3 !== null && capM3 !== null ? round1(Math.max(0, capM3 - usedM3)) : null;
  const fillPct =
    usedM3 !== null && capM3 !== null && capM3 > 0
      ? round1((usedM3 / capM3) * 100)
      : null;

  const fuelMins = safety.snapshot.fuel_minutes_left;
  const fuelHours = fuelMins !== null ? round1(fuelMins / 60) : null;

  return stripForbiddenFields({
    tool: "mine",
    mode: "preview_only",
    executed: false,
    execution_supported: false,
    confirm_received: args.confirm === true,
    reason:
      "Automated mining execution is intentionally not implemented in Muad'Dib v2; preview-only.",
    why_preview_only:
      "Safe EF Helper-style unattended mining requires continuous beam collision and turret-heat stops (`get_beam_state`, `get_beam_end`, `list_collision_objects`, `get_collision_shapes`) plus mineable target discovery via `list_nearby`. None of those commands are in Muad'Dib's frozen 19-tool read-only allowlist (`list_nearby` also exposes other-player ships and positions). Rather than weakening the read-only boundary or mining without complete beam-collision stops, `mine` stays strictly preview-only in v2.",
    what_would_happen: [],
    inputs_consumed: [],
    mining_readiness: {
      mining_modules: miningModules,
      cargo_used_m3: usedM3,
      cargo_capacity_m3: capM3,
      cargo_free_m3: freeM3,
      cargo_fill_percent: fillPct,
      hold_full: fillPct !== null ? fillPct >= 98 : null,
    },
    fuel_impact: {
      estimated_minutes_remaining: fuelMins,
      estimated_hours_remaining: fuelHours,
      source: fuelMins !== null ? "estimate" : "unknown",
    },
    safety_check: safety,
    manual_checklist: [
      ...(safety.safe
        ? []
        : safety.stops.map((s) => `Resolve safety stop (${s.code}): ${s.reason}`)),
      ...(miningModules.length === 0
        ? ["Fit and power a Cutting Laser / mining beam before mining manually."]
        : []),
      ...(fillPct !== null && fillPct > 90
        ? [`Cargo hold is ${fillPct}% full; offload before mining.`]
        : []),
      "Mine manually in EVE Frontier while monitoring heat, turret heat, hold capacity, and incoming locks.",
    ],
  });
}
