import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type ObjectiveSnapshot,
  isObjectiveCompleted,
  matchObjectiveForGoal,
} from "./history.js";
import type { ShipStateLike } from "./status.js";

export const DEFAULT_TRIAGE_CARGO_THRESHOLD_PERCENT = 85;

/**
 * Deterministic value-density weights for `loot_triage`:
 * - chemistry_value_per_unit_multiplier: 10 pts per unit of positive property value (capped at 40)
 * - chemistry_distinct_property_bonus:   5 pts per distinct property (capped at 10) -> max 50 chemistry pts
 * - objective_active_bonus:              30 pts when stack name matches an active incomplete objective/step
 * - objective_completed_bonus:           5 pts when matched to a completed objective
 * - recipe_demand_per_schema:            15 pts per craftable/near-miss schema using the item (+5 if missing), max 30
 * - base_floor:                          1 pt (keeps non-zero tie-breaker inversely proportional to volume)
 */
export const TRIAGE_WEIGHTS = Object.freeze({
  chemistryValueMultiplier: 10,
  chemistryValueCap: 40,
  chemistryPropertyBonus: 5,
  chemistryPropertyCap: 10,
  objectiveActiveBonus: 30,
  objectiveCompletedBonus: 5,
  recipeDemandPerSchema: 15,
  recipeMissingBonus: 5,
  recipeDemandCap: 30,
  baseFloor: 1,
} as const);

export interface TriageCargoStackInput {
  item_id?: number | string;
  name: string;
  quantity: number;
  unit?: string;
  volume_m3?: number | null;
  is_fuel?: boolean;
  properties?: Array<{ name: string; value_per_unit?: number; value?: number }>;
}

export interface TriageSchemaHint {
  name: string;
  missing?: Array<{ name: string }>;
  inputs?: Array<{ name: string }>;
}

export interface RankedLootStack {
  rank: number;
  name: string;
  quantity: number;
  unit: string;
  volume_m3: number;
  volume_source: "cargo" | "estimate";
  value_score: number;
  value_density_per_m3: number;
  breakdown: {
    chemistry_score: number;
    objective_relevance_score: number;
    recipe_scarcity_score: number;
  };
  properties: string[];
  is_fuel: false;
}

export interface JettisonCandidate {
  order: number;
  name: string;
  quantity: number;
  unit: string;
  volume_m3: number;
  value_density_per_m3: number;
  cumulative_freed_m3: number;
  why_candidate: string;
  is_fuel: false;
}

export interface LootTriageResult {
  executed: false;
  suggestion_only: true;
  cargo_threshold_percent: number;
  cargo_used_m3: number | null;
  cargo_capacity_m3: number | null;
  cargo_fill_percent: number | null;
  over_threshold: boolean;
  fuel_stacks_protected: number;
  fuel_volume_protected_m3: number;
  ranked_stacks: RankedLootStack[];
  jettison_candidates: JettisonCandidate[];
  total_freed_m3: number;
  projected_fill_percent: number | null;
  density_source: "estimate";
  note: string;
}

export interface LootTriageInput {
  stacks: readonly TriageCargoStackInput[];
  cargoUsedM3?: number | null;
  cargoCapacityM3?: number | null;
  objectives?: readonly ObjectiveSnapshot[];
  schemas?: readonly TriageSchemaHint[];
  thresholdPercent?: number;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function norm(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Pure deterministic evaluator for `loot_triage`.
 * Ranks non-fuel stacks descending by value density per m3, NEVER includes
 * `is_fuel: true` stacks in ranked outputs or jettison candidates, and always
 * returns `executed: false` (suggestion only).
 */
export function evaluateLootTriage(input: LootTriageInput): LootTriageResult {
  const threshold =
    typeof input.thresholdPercent === "number" &&
    Number.isFinite(input.thresholdPercent) &&
    input.thresholdPercent > 0 &&
    input.thresholdPercent <= 100
      ? input.thresholdPercent
      : DEFAULT_TRIAGE_CARGO_THRESHOLD_PERCENT;

  const objectives = input.objectives ?? [];
  const schemas = input.schemas ?? [];

  let fuelProtectedCount = 0;
  let fuelProtectedVolume = 0;
  const nonFuel: TriageCargoStackInput[] = [];

  for (const s of input.stacks) {
    if (s.is_fuel === true) {
      fuelProtectedCount++;
      const vol = finiteNum(s.volume_m3);
      if (vol !== null && vol > 0) fuelProtectedVolume += vol;
      continue;
    }
    nonFuel.push(s);
  }

  // Precompute recipe input demand counts (case-insensitive by item name)
  const schemaRefs = new Map<string, { total: number; missing: number }>();
  for (const sch of schemas) {
    const seenInSchema = new Set<string>();
    for (const m of sch.missing ?? []) {
      const key = norm(m.name);
      if (!key) continue;
      const cur = schemaRefs.get(key) ?? { total: 0, missing: 0 };
      if (!seenInSchema.has(key)) {
        cur.total++;
        seenInSchema.add(key);
      }
      cur.missing++;
      schemaRefs.set(key, cur);
    }
    for (const inp of sch.inputs ?? []) {
      const key = norm(inp.name);
      if (!key || seenInSchema.has(key)) continue;
      const cur = schemaRefs.get(key) ?? { total: 0, missing: 0 };
      cur.total++;
      seenInSchema.add(key);
      schemaRefs.set(key, cur);
    }
  }

  const scored = nonFuel.map((stack) => {
    const props = Array.isArray(stack.properties) ? stack.properties : [];
    const propNames = props
      .map((p) => (typeof p?.name === "string" ? p.name.trim() : ""))
      .filter(Boolean);
    const propValSum = props.reduce((sum, p) => {
      const v = finiteNum(p?.value_per_unit ?? p?.value);
      return v !== null && v > 0 ? sum + v : sum;
    }, 0);

    const chemistryScore = round2(
      Math.min(
        TRIAGE_WEIGHTS.chemistryValueCap,
        propValSum * TRIAGE_WEIGHTS.chemistryValueMultiplier,
      ) +
        Math.min(
          TRIAGE_WEIGHTS.chemistryPropertyCap,
          propNames.length * TRIAGE_WEIGHTS.chemistryPropertyBonus,
        ),
    );

    const matchedObj = matchObjectiveForGoal(stack.name, objectives);
    const objectiveScore = matchedObj
      ? isObjectiveCompleted(matchedObj)
        ? TRIAGE_WEIGHTS.objectiveCompletedBonus
        : TRIAGE_WEIGHTS.objectiveActiveBonus
      : 0;

    const demand = schemaRefs.get(norm(stack.name));
    const recipeScore = demand
      ? Math.min(
          TRIAGE_WEIGHTS.recipeDemandCap,
          demand.total * TRIAGE_WEIGHTS.recipeDemandPerSchema +
            demand.missing * TRIAGE_WEIGHTS.recipeMissingBonus,
        )
      : 0;

    const totalValueScore = round2(
      TRIAGE_WEIGHTS.baseFloor + chemistryScore + objectiveScore + recipeScore,
    );

    const rawVol = finiteNum(stack.volume_m3);
    const hasCargoVol = rawVol !== null && rawVol > 0;
    const qty = finiteNum(stack.quantity) ?? 0;
    const volumeM3 = hasCargoVol
      ? round2(rawVol!)
      : Math.max(0.1, round2(qty > 0 ? qty : 1));
    const density = round2(totalValueScore / volumeM3);

    return {
      name: stack.name,
      quantity: qty,
      unit: stack.unit ?? "units",
      volume_m3: volumeM3,
      volume_source: (hasCargoVol ? "cargo" : "estimate") as "cargo" | "estimate",
      value_score: totalValueScore,
      value_density_per_m3: density,
      breakdown: {
        chemistry_score: chemistryScore,
        objective_relevance_score: objectiveScore,
        recipe_scarcity_score: recipeScore,
      },
      properties: propNames,
      is_fuel: false as const,
    };
  });

  // Sort descending by value density per m3 (highest value density kept first)
  scored.sort(
    (a, b) =>
      b.value_density_per_m3 - a.value_density_per_m3 ||
      b.value_score - a.value_score ||
      a.name.localeCompare(b.name),
  );

  const rankedStacks: RankedLootStack[] = scored.map((item, idx) => ({
    rank: idx + 1,
    ...item,
  }));

  const usedM3 = finiteNum(input.cargoUsedM3);
  const capM3 = finiteNum(input.cargoCapacityM3);
  const fillPct =
    usedM3 !== null && capM3 !== null && capM3 > 0
      ? round1((usedM3 / capM3) * 100)
      : null;
  const overThreshold = fillPct !== null && fillPct > threshold;

  const jettisonCandidates: JettisonCandidate[] = [];
  let totalFreed = 0;

  if (overThreshold && usedM3 !== null && capM3 !== null) {
    const targetUsedM3 = (capM3 * threshold) / 100;
    const neededToFree = Math.max(0, usedM3 - targetUsedM3);

    // Lowest density first; fuel stacks were already excluded above.
    const lowestFirst = [...rankedStacks].sort(
      (a, b) =>
        a.value_density_per_m3 - b.value_density_per_m3 ||
        b.volume_m3 - a.volume_m3 ||
        a.name.localeCompare(b.name),
    );

    for (const candidate of lowestFirst) {
      totalFreed = round2(totalFreed + candidate.volume_m3);
      const reasons: string[] = [
        `lowest value density (${candidate.value_density_per_m3}/m³)`,
      ];
      if (candidate.breakdown.chemistry_score === 0) {
        reasons.push("no Digital Chemistry properties");
      }
      if (candidate.breakdown.objective_relevance_score === 0) {
        reasons.push("not tied to an active objective");
      }
      if (candidate.breakdown.recipe_scarcity_score === 0) {
        reasons.push("not needed by near-miss recipes");
      }

      jettisonCandidates.push({
        order: jettisonCandidates.length + 1,
        name: candidate.name,
        quantity: candidate.quantity,
        unit: candidate.unit,
        volume_m3: candidate.volume_m3,
        value_density_per_m3: candidate.value_density_per_m3,
        cumulative_freed_m3: totalFreed,
        why_candidate: reasons.join("; "),
        is_fuel: false,
      });

      if (totalFreed >= neededToFree) break;
    }
  }

  const projectedFill =
    overThreshold && usedM3 !== null && capM3 !== null && capM3 > 0
      ? round1((Math.max(0, usedM3 - totalFreed) / capM3) * 100)
      : fillPct;

  const note = overThreshold
    ? `Cargo (${fillPct}%) exceeds ${threshold}% threshold: suggesting ${jettisonCandidates.length} lowest-density non-fuel stack(s) freeing ~${totalFreed} m³ [estimate]. Fuel stacks (${fuelProtectedCount}) are strictly protected and never suggested. Suggestion only — Muad'Dib never jettisons cargo.`
    : `Cargo (${fillPct ?? "unknown"}%) is within the ${threshold}% threshold; no jettison candidates suggested. ${fuelProtectedCount} fuel stack(s) strictly protected. Suggestion only — Muad'Dib never jettisons cargo.`;

  return stripForbiddenFields({
    executed: false as const,
    suggestion_only: true as const,
    cargo_threshold_percent: threshold,
    cargo_used_m3: usedM3 !== null ? round1(usedM3) : null,
    cargo_capacity_m3: capM3 !== null ? round1(capM3) : null,
    cargo_fill_percent: fillPct,
    over_threshold: overThreshold,
    fuel_stacks_protected: fuelProtectedCount,
    fuel_volume_protected_m3: round2(fuelProtectedVolume),
    ranked_stacks: rankedStacks,
    jettison_candidates: jettisonCandidates,
    total_freed_m3: round2(totalFreed),
    projected_fill_percent: projectedFill,
    density_source: "estimate" as const,
    note,
  });
}

interface RawCargoResponse {
  items?: Array<{
    item_id?: number | string;
    type_name?: string;
    quantity?: number;
    unit?: string;
    volume?: number;
    is_fuel?: boolean;
  }>;
}

interface InventoryPayload {
  items?: Array<{
    name: string;
    quantity: number;
    unit?: string;
    is_fuel?: boolean;
    volume_m3?: number;
    properties?: Array<{ name: string; value_per_unit?: number }>;
  }>;
}

interface ObjectivesPayload {
  objectives?: ObjectiveSnapshot[];
}

interface SchemasPayload {
  craftable?: TriageSchemaHint[];
  near_miss?: TriageSchemaHint[];
}

export async function composeLootTriage(
  bridge: Bridge,
  cargoThresholdPercent = DEFAULT_TRIAGE_CARGO_THRESHOLD_PERCENT,
): Promise<LootTriageResult> {
  const [ship, inv, objectivesRes, schemasRes] = await Promise.all([
    bridge.request<ShipStateLike>("ship_state"),
    bridge.request<InventoryPayload>("inventory"),
    bridge.request<ObjectivesPayload>("objectives"),
    bridge.request<SchemasPayload>("schemas", { max_missing: 2 }),
  ]);

  // Also read lightweight list_cargo when supported to recover exact stack volumes and is_fuel flags.
  let rawCargoItems: RawCargoResponse["items"] = [];
  if (typeof bridge.callAllowlistedDownstream === "function") {
    try {
      const cargo =
        await bridge.callAllowlistedDownstream<RawCargoResponse>("list_cargo");
      rawCargoItems = Array.isArray(cargo?.items) ? cargo.items : [];
    } catch {
      rawCargoItems = [];
    }
  }

  const invItems = Array.isArray(inv?.items) ? inv.items : [];
  const propsByName = new Map<
    string,
    Array<{ name: string; value_per_unit?: number }>
  >();
  for (const it of invItems) {
    if (it.name && Array.isArray(it.properties)) {
      propsByName.set(norm(it.name), it.properties);
    }
  }

  const stacks: TriageCargoStackInput[] = [];
  if (rawCargoItems.length > 0 && invItems.length <= rawCargoItems.length) {
    // Prefer rawCargoItems when it covers the hold (gives exact volume + is_fuel)
    const seenNames = new Set<string>();
    for (const raw of rawCargoItems) {
      const name = String(raw.type_name ?? "Unknown item");
      seenNames.add(norm(name));
      stacks.push({
        item_id: raw.item_id,
        name,
        quantity: typeof raw.quantity === "number" ? raw.quantity : 0,
        unit: raw.unit ?? "units",
        volume_m3: typeof raw.volume === "number" ? raw.volume : null,
        is_fuel: raw.is_fuel === true,
        properties: propsByName.get(norm(name)) ?? [],
      });
    }
    // Include any MockBridge inventory items absent from rawCargoItems
    for (const it of invItems) {
      if (!seenNames.has(norm(it.name))) {
        stacks.push({
          name: it.name,
          quantity: it.quantity,
          unit: it.unit ?? "units",
          volume_m3: it.volume_m3 ?? null,
          is_fuel: it.is_fuel === true,
          properties: it.properties ?? [],
        });
      }
    }
  } else {
    for (const it of invItems) {
      const matchingRaw = rawCargoItems.find(
        (r) => norm(String(r.type_name ?? "")) === norm(it.name),
      );
      stacks.push({
        item_id: matchingRaw?.item_id,
        name: it.name,
        quantity: it.quantity,
        unit: it.unit ?? matchingRaw?.unit ?? "units",
        volume_m3:
          it.volume_m3 ??
          (typeof matchingRaw?.volume === "number" ? matchingRaw.volume : null),
        is_fuel: it.is_fuel === true || matchingRaw?.is_fuel === true,
        properties: it.properties ?? [],
      });
    }
  }

  const allSchemas: TriageSchemaHint[] = [
    ...(Array.isArray(schemasRes?.craftable) ? schemasRes.craftable : []),
    ...(Array.isArray(schemasRes?.near_miss) ? schemasRes.near_miss : []),
  ];

  return evaluateLootTriage({
    stacks,
    cargoUsedM3: ship?.cargo?.used_m3 ?? null,
    cargoCapacityM3: ship?.cargo?.capacity_m3 ?? null,
    objectives: Array.isArray(objectivesRes?.objectives)
      ? objectivesRes.objectives
      : [],
    schemas: allSchemas,
    thresholdPercent: cargoThresholdPercent,
  });
}
