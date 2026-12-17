import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import {
  type ObjectiveSnapshot,
  isObjectiveCompleted,
  matchObjectiveForGoal,
} from "./history.js";

export const DEFAULT_ROI_TOP_N = 5;
export const DEFAULT_ROI_MAX_MISSING = 2;

/**
 * Deterministic Recipe ROI weights (`roi_score = value_score / scarcity_score`):
 * Value side:
 * - objective_active_bonus:      +40 pts when recipe or output matches active incomplete objective/step
 * - objective_completed_bonus:   +10 pts when matched to a completed objective
 * - downstream_usage_per_recipe: +20 pts per other recipe that consumes this output (capped at +60)
 * - base_craft_value:            +15 (print) | +10 (refine) | +12 (other)
 *
 * Scarcity denominator (input friction; fuel stacks NEVER counted as available):
 * - base:                        1.0
 * - per_missing_input:           +1.5
 * - per_rare_property_input:     +0.5 (trait/qualifying_types input or scarce Digital Chemistry property)
 * - per_unknown_shape_input:     +1.0
 */
export const ROI_WEIGHTS = Object.freeze({
  objectiveActiveBonus: 40,
  objectiveCompletedBonus: 10,
  downstreamUsagePerRecipe: 20,
  downstreamUsageCap: 60,
  basePrintValue: 15,
  baseRefineValue: 10,
  baseOtherValue: 12,
  scarcityBase: 1.0,
  missingInputPenalty: 1.5,
  rarePropertyPenalty: 0.5,
  unknownShapePenalty: 1.0,
} as const);

export interface RoiRecipeCandidate {
  recipe_id?: number | string;
  name: string;
  facility: string;
  facility_online?: boolean;
  kind?: string;
  output_names: string[];
  output_type_ids?: Array<number | null>;
  inputs: Array<{
    name: string;
    type_id?: number | null;
    required?: number | null;
    has_traits?: boolean;
    unknown_shape?: boolean;
  }>;
  missing_inputs: string[];
  rare_property_inputs?: number;
}

export interface RecipeRoiEntry {
  rank: number;
  name: string;
  facility: string;
  facility_online: boolean;
  kind: string;
  craftable_now: boolean;
  near_miss: boolean;
  missing_count: number;
  missing_inputs: string[];
  roi_score: number;
  breakdown: {
    value_score: number;
    objective_relevance: number;
    downstream_usage_count: number;
    downstream_usage_score: number;
    base_craft_value: number;
    scarcity_score: number;
    rare_property_inputs: number;
    unknown_shape_inputs: number;
  };
  why: string;
}

export interface RecipeRoiResult {
  top_n: number;
  max_missing: number;
  total_evaluated: number;
  fuel_excluded: true;
  score_source: "estimate";
  recommendations: RecipeRoiEntry[];
  note: string;
}

export interface RecipeRoiInput {
  recipes: readonly RoiRecipeCandidate[];
  objectives?: readonly ObjectiveSnapshot[];
  rareMaterialNames?: ReadonlySet<string>;
  topN?: number;
  maxMissing?: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function norm(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Pure deterministic Recipe ROI ranker.
 * Ranks eligible recipes (missing <= maxMissing) descending by `roi_score`
 * (value / scarcity), flagging near-misses explicitly and excluding fuel stacks.
 */
export function evaluateRecipeRoi(input: RecipeRoiInput): RecipeRoiResult {
  const topN =
    typeof input.topN === "number" && Number.isInteger(input.topN) && input.topN > 0
      ? Math.min(input.topN, 25)
      : DEFAULT_ROI_TOP_N;
  const maxMissing =
    typeof input.maxMissing === "number" &&
    Number.isInteger(input.maxMissing) &&
    input.maxMissing >= 0
      ? input.maxMissing
      : DEFAULT_ROI_MAX_MISSING;

  const objectives = input.objectives ?? [];
  const rareNames = input.rareMaterialNames ?? new Set<string>();

  // Count how many OTHER recipes consume each item (by type_id or normalized name)
  const downstreamConsumersByName = new Map<string, Set<string>>();
  const downstreamConsumersByType = new Map<number, Set<string>>();

  for (const r of input.recipes) {
    const consumerKey = `${r.facility}:${r.name}`;
    for (const inp of r.inputs) {
      const nKey = norm(inp.name);
      if (nKey) {
        const set = downstreamConsumersByName.get(nKey) ?? new Set<string>();
        set.add(consumerKey);
        downstreamConsumersByName.set(nKey, set);
      }
      if (typeof inp.type_id === "number") {
        const set = downstreamConsumersByType.get(inp.type_id) ?? new Set<string>();
        set.add(consumerKey);
        downstreamConsumersByType.set(inp.type_id, set);
      }
    }
  }

  const eligible = input.recipes.filter(
    (r) => r.missing_inputs.length <= maxMissing,
  );

  const scored = eligible.map((r) => {
    const selfKey = `${r.facility}:${r.name}`;
    const candidateNames = [r.name, ...r.output_names].filter(Boolean);
    let bestObjectiveScore = 0;
    let matchedObjectiveTitle: string | null = null;
    for (const cname of candidateNames) {
      const m = matchObjectiveForGoal(cname, objectives);
      if (m) {
        const score = isObjectiveCompleted(m)
          ? ROI_WEIGHTS.objectiveCompletedBonus
          : ROI_WEIGHTS.objectiveActiveBonus;
        if (score > bestObjectiveScore) {
          bestObjectiveScore = score;
          matchedObjectiveTitle = m.title;
        }
      }
    }

    const consumerSet = new Set<string>();
    for (const outName of r.output_names) {
      for (const c of downstreamConsumersByName.get(norm(outName)) ?? []) {
        if (c !== selfKey) consumerSet.add(c);
      }
    }
    for (const outType of r.output_type_ids ?? []) {
      if (typeof outType === "number") {
        for (const c of downstreamConsumersByType.get(outType) ?? []) {
          if (c !== selfKey) consumerSet.add(c);
        }
      }
    }
    const downstreamUsageCount = consumerSet.size;
    const downstreamUsageScore = Math.min(
      ROI_WEIGHTS.downstreamUsageCap,
      downstreamUsageCount * ROI_WEIGHTS.downstreamUsagePerRecipe,
    );

    const kindLower = (r.kind ?? "unknown").toLowerCase();
    const baseCraftValue =
      kindLower === "print"
        ? ROI_WEIGHTS.basePrintValue
        : kindLower === "refine"
          ? ROI_WEIGHTS.baseRefineValue
          : ROI_WEIGHTS.baseOtherValue;

    const valueScore = round2(
      bestObjectiveScore + downstreamUsageScore + baseCraftValue,
    );

    const missingCount = r.missing_inputs.length;
    const computedRareInputs =
      typeof r.rare_property_inputs === "number"
        ? r.rare_property_inputs
        : r.inputs.filter(
            (inp) => inp.has_traits === true || rareNames.has(norm(inp.name)),
          ).length;
    const unknownShapeInputs = r.inputs.filter(
      (inp) => inp.unknown_shape === true,
    ).length;

    const scarcityScore = round2(
      ROI_WEIGHTS.scarcityBase +
        missingCount * ROI_WEIGHTS.missingInputPenalty +
        computedRareInputs * ROI_WEIGHTS.rarePropertyPenalty +
        unknownShapeInputs * ROI_WEIGHTS.unknownShapePenalty,
    );

    const roiScore = round2(valueScore / scarcityScore);
    const craftableNow = missingCount === 0 && r.facility_online !== false;
    const nearMiss = missingCount > 0;

    const whyParts: string[] = [];
    if (matchedObjectiveTitle) {
      whyParts.push(`matches objective "${matchedObjectiveTitle}" (+${bestObjectiveScore})`);
    }
    if (downstreamUsageCount > 0) {
      whyParts.push(`feeds ${downstreamUsageCount} downstream recipe(s) (+${downstreamUsageScore})`);
    }
    if (craftableNow) {
      whyParts.push("craftable now with non-fuel cargo");
    } else if (nearMiss) {
      whyParts.push(`near-miss: missing ${missingCount} input(s) (${r.missing_inputs.join(", ")})`);
    } else if (r.facility_online === false) {
      whyParts.push(`facility "${r.facility}" is offline`);
    }
    if (computedRareInputs > 0) {
      whyParts.push(`${computedRareInputs} rare/trait input(s)`);
    }

    return {
      name: r.name,
      facility: r.facility,
      facility_online: r.facility_online !== false,
      kind: kindLower,
      craftable_now: craftableNow,
      near_miss: nearMiss,
      missing_count: missingCount,
      missing_inputs: [...r.missing_inputs],
      roi_score: roiScore,
      breakdown: {
        value_score: valueScore,
        objective_relevance: bestObjectiveScore,
        downstream_usage_count: downstreamUsageCount,
        downstream_usage_score: downstreamUsageScore,
        base_craft_value: baseCraftValue,
        scarcity_score: scarcityScore,
        rare_property_inputs: computedRareInputs,
        unknown_shape_inputs: unknownShapeInputs,
      },
      why: whyParts.join("; ") || `${kindLower} schema evaluated on ${r.facility}.`,
    };
  });

  scored.sort(
    (a, b) =>
      b.roi_score - a.roi_score ||
      a.missing_count - b.missing_count ||
      b.breakdown.value_score - a.breakdown.value_score ||
      a.name.localeCompare(b.name),
  );

  const recommendations: RecipeRoiEntry[] = scored
    .slice(0, topN)
    .map((entry, idx) => ({ rank: idx + 1, ...entry }));

  return stripForbiddenFields({
    top_n: topN,
    max_missing: maxMissing,
    total_evaluated: eligible.length,
    fuel_excluded: true as const,
    score_source: "estimate" as const,
    recommendations,
    note:
      recommendations.length > 0
        ? `Ranked top ${recommendations.length} of ${eligible.length} schema(s) (missing <= ${maxMissing}) by value/scarcity ROI [estimate]. Cargo stacks marked is_fuel: true are strictly excluded.`
        : `No craftable or near-miss schemas found within max_missing=${maxMissing} (non-fuel cargo only).`,
  });
}

interface RawIndustryResp {
  modules?: Array<{ module_id: number | string; name: string; online: boolean }>;
}

interface RawRecipesResp {
  recipes?: Array<{
    recipe_id: number | string;
    name: string;
    kind?: string;
    inputs_per_run?: Array<{
      name?: string | null;
      type_id?: number | null;
      per_run?: number | null;
      per_run_m3?: number | null;
      traits?: string[];
      qualifying_types?: Array<{ type_id: number; type_name: string }>;
    }>;
    outputs_per_run?: Array<{
      name?: string | null;
      type_id?: number | null;
    }>;
  }>;
}

interface RawCargoResp {
  items?: Array<{
    type_id?: number;
    type_name: string;
    quantity: number;
    is_fuel?: boolean;
  }>;
}

interface ObjectivesResp {
  objectives?: ObjectiveSnapshot[];
}

interface InventoryResp {
  items?: Array<{
    name: string;
    properties?: Array<{ name: string }>;
  }>;
}

interface SchemasResp {
  craftable?: Array<{
    name: string;
    facility?: string;
    kind?: string;
  }>;
  near_miss?: Array<{
    name: string;
    facility?: string;
    kind?: string;
    missing?: Array<{ name: string }>;
  }>;
}

export async function composeRecipeRoi(
  bridge: Bridge,
  options: { topN?: number; maxMissing?: number } = {},
): Promise<RecipeRoiResult> {
  const topN = options.topN ?? DEFAULT_ROI_TOP_N;
  const maxMissing = options.maxMissing ?? DEFAULT_ROI_MAX_MISSING;

  const [objectivesRes, invRes] = await Promise.all([
    bridge.request<ObjectivesResp>("objectives"),
    bridge.request<InventoryResp>("inventory").catch(() => ({ items: [] })),
  ]);

  const rareMaterialNames = new Set<string>();
  for (const item of invRes?.items ?? []) {
    if (Array.isArray(item.properties) && item.properties.length > 0) {
      rareMaterialNames.add(norm(item.name));
    }
  }

  const candidates: RoiRecipeCandidate[] = [];

  if (typeof bridge.callAllowlistedDownstream === "function") {
    try {
      const [industry, cargo] = await Promise.all([
        bridge.callAllowlistedDownstream<RawIndustryResp>("list_industry"),
        bridge.callAllowlistedDownstream<RawCargoResp>("list_cargo"),
      ]);

      // Build non-fuel holdings map (STRICT fuel exclusion)
      const nonFuelByType = new Map<number, number>();
      const nonFuelByName = new Map<string, number>();
      for (const stack of cargo?.items ?? []) {
        if (stack.is_fuel === true) continue;
        const qty = typeof stack.quantity === "number" ? stack.quantity : 0;
        if (typeof stack.type_id === "number") {
          nonFuelByType.set(
            stack.type_id,
            (nonFuelByType.get(stack.type_id) ?? 0) + qty,
          );
        }
        if (stack.type_name) {
          const k = norm(stack.type_name);
          nonFuelByName.set(k, (nonFuelByName.get(k) ?? 0) + qty);
        }
      }

      for (const fac of industry?.modules ?? []) {
        const recipesResp =
          await bridge.callAllowlistedDownstream<RawRecipesResp>("list_recipes", {
            module_id: fac.module_id,
            only_runnable: false,
          });
        for (const rec of recipesResp?.recipes ?? []) {
          const inputs: RoiRecipeCandidate["inputs"] = [];
          const missing: string[] = [];

          for (const inp of rec.inputs_per_run ?? []) {
            const label =
              inp.name ||
              (Array.isArray(inp.traits) && inp.traits.length > 0
                ? `Trait(${inp.traits.join(",")})`
                : "Unknown input");
            const hasTraits =
              (Array.isArray(inp.traits) && inp.traits.length > 0) ||
              (Array.isArray(inp.qualifying_types) &&
                inp.qualifying_types.length > 0);
            const req =
              typeof inp.per_run === "number" && inp.per_run > 0
                ? inp.per_run
                : null;
            const unknownShape =
              req === null || (hasTraits && inp.type_id === null);

            inputs.push({
              name: label,
              type_id: inp.type_id ?? null,
              required: req,
              has_traits: hasTraits,
              unknown_shape: unknownShape,
            });

            if (unknownShape) {
              missing.push(label);
            } else {
              const have =
                typeof inp.type_id === "number"
                  ? (nonFuelByType.get(inp.type_id) ?? 0)
                  : (nonFuelByName.get(norm(label)) ?? 0);
              if (have < req!) {
                missing.push(label);
              }
            }
          }

          const outNames = (rec.outputs_per_run ?? [])
            .map((o) => o.name)
            .filter((n): n is string => typeof n === "string" && n.length > 0);
          const outTypes = (rec.outputs_per_run ?? []).map(
            (o) => o.type_id ?? null,
          );

          candidates.push({
            recipe_id: rec.recipe_id,
            name: rec.name,
            facility: fac.name,
            facility_online: fac.online !== false,
            kind: rec.kind ?? "unknown",
            output_names: outNames.length > 0 ? outNames : [rec.name],
            output_type_ids: outTypes,
            inputs,
            missing_inputs: missing,
          });
        }
      }
    } catch {
      // Fallback below to bridge.request("schemas")
    }
  }

  if (candidates.length === 0) {
    const schemas = await bridge.request<SchemasResp>("schemas", {
      max_missing: maxMissing,
    });
    for (const c of schemas?.craftable ?? []) {
      candidates.push({
        name: c.name,
        facility: c.facility ?? "Ship Facility",
        kind: c.kind ?? "print",
        output_names: [c.name],
        inputs: [],
        missing_inputs: [],
      });
    }
    for (const nm of schemas?.near_miss ?? []) {
      const missNames = (nm.missing ?? []).map((m) => m.name);
      candidates.push({
        name: nm.name,
        facility: nm.facility ?? "Ship Facility",
        kind: nm.kind ?? "print",
        output_names: [nm.name],
        inputs: missNames.map((n) => ({ name: n })),
        missing_inputs: missNames,
      });
    }
  }

  return evaluateRecipeRoi({
    recipes: candidates,
    objectives: Array.isArray(objectivesRes?.objectives)
      ? objectivesRes.objectives
      : [],
    rareMaterialNames,
    topN,
    maxMissing,
  });
}
