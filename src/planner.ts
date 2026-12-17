import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";
import { composeStatus, type StatusAlert, type StatusBriefing } from "./status.js";

export const PLAN_CRAFT_MAX_DEPTH = 4;

export interface PlannerFacility {
  module_id: number | string;
  name: string;
  online: boolean;
}

export interface PlannerQualifyingType {
  type_id: number;
  type_name: string;
}

export interface PlannerRecipeInput {
  index?: number;
  name?: string | null;
  per_run?: number | null;
  per_run_m3?: number | null;
  qualifying_types?: PlannerQualifyingType[];
  traits?: string[];
  type_id?: number | null;
  unit?: string;
}

export interface PlannerRecipeOutput {
  index?: number;
  name?: string | null;
  per_run?: number;
  type_id?: number | null;
  unit?: string;
}

export interface PlannerRecipe {
  recipe_id: number | string;
  name: string;
  kind?: string;
  run_seconds?: number;
  max_runs?: number;
  inputs_per_run?: PlannerRecipeInput[];
  outputs_per_run?: PlannerRecipeOutput[];
}

export interface PlannerCargoItem {
  item_id: number | string;
  type_id?: number;
  type_name: string;
  quantity: number;
  unit: string;
  volume?: number;
  volume_m3?: number;
  unit_volume?: number;
  volume_per_unit?: number;
  density?: number;
  density_kg_per_m3?: number;
  is_fuel?: boolean;
}

/**
 * Computes total stack volume in m³ strictly from volume/density fields present
 * on a cargo stack payload. Returns `null` when volume/density cannot be proven
 * (never invents or guesses density).
 */
export function resolveCargoStackVolumeM3(item: {
  quantity?: unknown;
  volume?: unknown;
  volume_m3?: unknown;
  unit_volume?: unknown;
  volume_per_unit?: unknown;
  density?: unknown;
  density_kg_per_m3?: unknown;
}): number | null {
  const directVol =
    typeof item.volume === "number" && Number.isFinite(item.volume) && item.volume > 0
      ? item.volume
      : typeof item.volume_m3 === "number" &&
          Number.isFinite(item.volume_m3) &&
          item.volume_m3 > 0
        ? item.volume_m3
        : null;
  if (directVol !== null) {
    return directVol;
  }

  const qty =
    typeof item.quantity === "number" && Number.isFinite(item.quantity) && item.quantity > 0
      ? item.quantity
      : null;
  if (qty === null) return null;

  const perUnitVol =
    typeof item.unit_volume === "number" &&
    Number.isFinite(item.unit_volume) &&
    item.unit_volume > 0
      ? item.unit_volume
      : typeof item.volume_per_unit === "number" &&
          Number.isFinite(item.volume_per_unit) &&
          item.volume_per_unit > 0
        ? item.volume_per_unit
        : null;
  if (perUnitVol !== null) {
    return qty * perUnitVol;
  }

  const density =
    typeof item.density === "number" && Number.isFinite(item.density) && item.density > 0
      ? item.density
      : typeof item.density_kg_per_m3 === "number" &&
          Number.isFinite(item.density_kg_per_m3) &&
          item.density_kg_per_m3 > 0
        ? item.density_kg_per_m3
        : null;
  if (density !== null) {
    return qty / density;
  }

  return null;
}

export interface PlannerCatalog {
  facilities: Array<{
    facility: PlannerFacility;
    recipes: PlannerRecipe[];
  }>;
  cargo: PlannerCargoItem[];
}

export interface PlannerPreviewResult {
  runs?: number;
  max_runs?: number;
  seconds?: number;
  outputs?: Array<{
    type_id?: number | null;
    type_name?: string | null;
    name?: string | null;
    quantity?: number;
    unit?: string;
    yield?: number;
    skipped?: boolean;
  }>;
  skipped_outputs?: string[];
}

export type PlannerPreviewFn = (args: {
  module_id: number | string;
  recipe_id: number | string;
  item_ids: Array<number | string>;
  runs: number;
}) => Promise<PlannerPreviewResult | null>;

export interface PlanBlocker {
  kind:
    | "offline_facility"
    | "unknown_input_shape"
    | "cycle_detected"
    | "depth_limit"
    | "unknown_target";
  message: string;
  facility?: string;
  recipe?: string;
  item?: string;
}

export interface CraftStepInput {
  name: string;
  type_id: number | null;
  qualifying_types?: PlannerQualifyingType[];
  per_run?: number;
  per_run_m3?: number;
  required: number | null;
  from_cargo: number;
  produced: number;
  to_gather: number;
  unit: string;
  note?: string;
}

export interface CraftStepOutput {
  name: string;
  type_id: number | null;
  quantity: number;
  unit: string;
  yield_source: "preview" | "estimate";
}

export interface CraftStep {
  depth: number;
  facility: string;
  facility_online: boolean;
  recipe_id: number | string;
  recipe: string;
  kind: string;
  runs: number;
  max_runs_per_job?: number | null;
  time_seconds: number | null;
  yield_source: "preview" | "estimate";
  estimate_note?: string;
  inputs: CraftStepInput[];
  outputs: CraftStepOutput[];
}

export interface ShoppingListItem {
  name: string;
  type_id: number | null;
  quantity_needed: number;
  unit: string;
  have_in_cargo: number;
  reason?: string;
}

export interface AlternativeRecipe {
  recipe_id: number | string;
  recipe: string;
  facility: string;
  facility_online: boolean;
  missing_inputs: number;
}

export interface CraftPlan {
  found: boolean;
  target: string;
  quantity: number;
  runs: number;
  total_runs: number;
  selected_recipe?: {
    recipe_id: number | string;
    recipe: string;
    facility: string;
    facility_online: boolean;
  };
  alternatives: AlternativeRecipe[];
  steps: CraftStep[];
  shopping_list: ShoppingListItem[];
  total_time_seconds: number;
  blockers: PlanBlocker[];
  closest_matches?: string[];
}

export interface BuildCraftPlanOptions {
  /**
   * Explicit run count for the root target recipe (e.g. `runs: 23` for
   * "process 23 Bloom"). When provided, scales the root recipe to exactly
   * `runs` runs without dividing by output-per-run.
   */
  runs?: number;
}

interface IndexedRecipe {
  facility: PlannerFacility;
  recipe: PlannerRecipe;
}

interface NonFuelPoolEntry {
  type_id?: number;
  name: string;
  initial_quantity: number;
  remaining_quantity: number;
  volume_m3: number;
  has_volume: boolean;
  unit: string;
  item_ids: Array<number | string>;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "my",
  "to",
  "for",
  "of",
  "in",
  "on",
  "and",
  "or",
  "build",
  "craft",
  "make",
  "get",
  "print",
  "refine",
  "install",
]);

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function trigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const out = new Set<string>();
  if (clean.length < 3) {
    if (clean) out.add(clean);
    return out;
  }
  for (let i = 0; i <= clean.length - 3; i++) {
    out.add(clean.slice(i, i + 3));
  }
  return out;
}

export function similarityScore(query: string, candidate: string): number {
  const q = query.trim().toLowerCase();
  const c = candidate.trim().toLowerCase();
  if (!q || !c) return 0;
  if (q === c) return 1.0;
  if (c.includes(q) || q.includes(c)) return 0.85;

  const qTokens = tokenize(q);
  const cTokens = new Set(tokenize(c));
  let tokenOverlap = 0;
  if (qTokens.length > 0 && cTokens.size > 0) {
    let hits = 0;
    for (const t of qTokens) {
      if (cTokens.has(t)) {
        hits++;
      } else {
        for (const ct of cTokens) {
          if (ct.includes(t) || t.includes(ct)) {
            hits += 0.6;
            break;
          }
        }
      }
    }
    tokenOverlap = Math.min(1, hits / Math.max(qTokens.length, cTokens.size));
  }

  const qTri = trigrams(q);
  const cTri = trigrams(c);
  let triHits = 0;
  for (const t of qTri) {
    if (cTri.has(t)) triHits++;
  }
  const dice =
    qTri.size + cTri.size > 0 ? (2 * triHits) / (qTri.size + cTri.size) : 0;

  return Math.max(tokenOverlap * 0.8, dice * 0.75);
}

function buildNonFuelPool(cargo: PlannerCargoItem[]) {
  const byTypeId = new Map<number, NonFuelPoolEntry>();
  const byName = new Map<string, NonFuelPoolEntry>();

  for (const item of cargo) {
    // Trust invariant: fuel is NEVER an available crafting ingredient.
    if (item.is_fuel === true) continue;
    const qty =
      typeof item.quantity === "number" && Number.isFinite(item.quantity)
        ? item.quantity
        : 0;
    const resolvedVol = resolveCargoStackVolumeM3(item);
    const vol = resolvedVol ?? 0;
    const hasVol = resolvedVol !== null;

    const existingById =
      typeof item.type_id === "number" ? byTypeId.get(item.type_id) : undefined;
    const nameKey = (item.type_name ?? "").trim().toLowerCase();
    const existingByName = nameKey ? byName.get(nameKey) : undefined;
    const existing = existingById ?? existingByName;

    if (existing) {
      existing.initial_quantity = round3(existing.initial_quantity + qty);
      existing.remaining_quantity = round3(existing.remaining_quantity + qty);
      existing.volume_m3 = round3(existing.volume_m3 + vol);
      existing.has_volume = existing.has_volume && hasVol;
      existing.item_ids.push(item.item_id);
      if (typeof item.type_id === "number" && !byTypeId.has(item.type_id)) {
        byTypeId.set(item.type_id, existing);
      }
      if (nameKey && !byName.has(nameKey)) {
        byName.set(nameKey, existing);
      }
    } else {
      const entry: NonFuelPoolEntry = {
        type_id: typeof item.type_id === "number" ? item.type_id : undefined,
        name: item.type_name,
        initial_quantity: round3(qty),
        remaining_quantity: round3(qty),
        volume_m3: round3(vol),
        has_volume: hasVol,
        unit: item.unit ?? "units",
        item_ids: [item.item_id],
      };
      if (typeof item.type_id === "number") {
        byTypeId.set(item.type_id, entry);
      }
      if (nameKey) {
        byName.set(nameKey, entry);
      }
    }
  }

  return { byTypeId, byName };
}

function countMissingInputsSnapshot(
  recipe: PlannerRecipe,
  runs: number,
  pool: ReturnType<typeof buildNonFuelPool>,
): number {
  const inputs = Array.isArray(recipe.inputs_per_run)
    ? recipe.inputs_per_run
    : [];
  let missing = 0;

  for (const inp of inputs) {
    if (!inp || typeof inp !== "object") {
      missing++;
      continue;
    }
    const perRunM3 =
      typeof inp.per_run_m3 === "number" &&
      Number.isFinite(inp.per_run_m3) &&
      inp.per_run_m3 > 0
        ? inp.per_run_m3
        : null;
    if (perRunM3 !== null) {
      const neededM3 = perRunM3 * runs;
      if (typeof inp.type_id === "number") {
        const holding = pool.byTypeId.get(inp.type_id);
        if (!holding || !holding.has_volume || holding.volume_m3 < neededM3) {
          missing++;
        }
      } else if (
        Array.isArray(inp.qualifying_types) &&
        inp.qualifying_types.length > 0
      ) {
        const ok = inp.qualifying_types.some((qt) => {
          const h = pool.byTypeId.get(qt.type_id);
          return Boolean(h && h.has_volume && h.volume_m3 >= neededM3);
        });
        if (!ok) missing++;
      } else {
        missing++;
      }
      continue;
    }

    const perRun =
      typeof inp.per_run === "number" &&
      Number.isFinite(inp.per_run) &&
      inp.per_run > 0
        ? inp.per_run
        : null;
    if (perRun === null) {
      missing++;
      continue;
    }
    const needed = perRun * runs;

    if (typeof inp.type_id === "number") {
      const h =
        pool.byTypeId.get(inp.type_id) ??
        (inp.name ? pool.byName.get(inp.name.trim().toLowerCase()) : undefined);
      if (!h || h.remaining_quantity < needed) missing++;
    } else if (Array.isArray(inp.qualifying_types) && inp.qualifying_types.length > 0) {
      const ok = inp.qualifying_types.some((qt) => {
        const h = pool.byTypeId.get(qt.type_id);
        return Boolean(h && h.remaining_quantity >= needed);
      });
      if (!ok) missing++;
    } else {
      missing++;
    }
  }

  return missing;
}

function getOutputPerRunForTarget(
  recipe: PlannerRecipe,
  targetTypeId: number | null,
  targetName: string | null,
): number {
  const outputs = Array.isArray(recipe.outputs_per_run)
    ? recipe.outputs_per_run
    : [];
  const targetLower = targetName ? targetName.trim().toLowerCase() : null;

  const match =
    outputs.find(
      (o) =>
        (targetTypeId !== null && o.type_id === targetTypeId) ||
        (targetLower !== null &&
          (o.name ?? "").trim().toLowerCase() === targetLower),
    ) ??
    outputs.find(
      (o) =>
        targetLower !== null &&
        (o.name ?? "").trim().toLowerCase().includes(targetLower),
    ) ??
    outputs[0];

  if (match && typeof match.per_run === "number" && match.per_run > 0) {
    return match.per_run;
  }
  return 1;
}

function computeStepRuns(
  recipe: PlannerRecipe,
  neededQty: number,
  targetTypeId: number | null,
  targetName: string | null,
  explicitRuns?: number | null,
): number {
  if (
    typeof explicitRuns === "number" &&
    Number.isFinite(explicitRuns) &&
    explicitRuns >= 1
  ) {
    return Math.floor(explicitRuns);
  }
  const targetLower = targetName ? targetName.trim().toLowerCase() : null;
  const outputs = Array.isArray(recipe.outputs_per_run)
    ? recipe.outputs_per_run
    : [];
  const inputs = Array.isArray(recipe.inputs_per_run)
    ? recipe.inputs_per_run
    : [];

  // For refine/process recipes where the user asked to process N of an input
  // or recipe by name (e.g. "process 23 Bloom") rather than requesting N units
  // of a distinct multi-unit output, treat quantity as exact run count.
  if (targetTypeId === null && targetLower && (recipe.kind ?? "").toLowerCase() === "refine") {
    const exactOutputMatch = outputs.some(
      (o) => (o.name ?? "").trim().toLowerCase() === targetLower,
    );
    const inputMatch = inputs.some((inp) => {
      const n = (inp.name ?? "").trim().toLowerCase();
      if (n === targetLower || (n && n.includes(targetLower))) return true;
      return (
        Array.isArray(inp.qualifying_types) &&
        inp.qualifying_types.some(
          (qt) => (qt.type_name ?? "").trim().toLowerCase() === targetLower,
        )
      );
    });
    const recipeNameMatches = (recipe.name ?? "").trim().toLowerCase().includes(targetLower);
    if (!exactOutputMatch && (inputMatch || recipeNameMatches)) {
      return Math.max(1, Math.floor(neededQty));
    }
  }

  const perRunOut = getOutputPerRunForTarget(recipe, targetTypeId, targetName);
  return Math.max(1, Math.ceil(neededQty / perRunOut));
}

function isTooManyRunsError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /\btoo_many_runs\b|\bmax_runs\b|multi[- ]?run.*not\s+supported/i.test(msg);
}

export async function buildCraftPlan(
  catalog: PlannerCatalog,
  rawTarget: string,
  rawQuantity = 1,
  previewFn?: PlannerPreviewFn,
  planOptions?: BuildCraftPlanOptions,
): Promise<CraftPlan> {
  const target = rawTarget.trim();
  const explicitRuns =
    typeof planOptions?.runs === "number" &&
    Number.isFinite(planOptions.runs) &&
    planOptions.runs >= 1
      ? Math.floor(planOptions.runs)
      : null;
  const quantity =
    typeof rawQuantity === "number" && Number.isFinite(rawQuantity) && rawQuantity >= 1
      ? Math.floor(rawQuantity)
      : explicitRuns ?? 1;

  const pool = buildNonFuelPool(catalog.cargo);

  const allEntries: IndexedRecipe[] = [];
  const producersByTypeId = new Map<number, IndexedRecipe[]>();
  const producersByName = new Map<string, IndexedRecipe[]>();
  const candidateNames = new Set<string>();

  for (const { facility, recipes } of catalog.facilities) {
    for (const recipe of recipes) {
      const indexed: IndexedRecipe = { facility, recipe };
      allEntries.push(indexed);
      if (recipe.name) candidateNames.add(recipe.name);
      const outputs = Array.isArray(recipe.outputs_per_run)
        ? recipe.outputs_per_run
        : [];
      for (const out of outputs) {
        if (out.name) candidateNames.add(out.name);
        if (typeof out.type_id === "number") {
          const list = producersByTypeId.get(out.type_id) ?? [];
          list.push(indexed);
          producersByTypeId.set(out.type_id, list);
        }
        const outName = (out.name ?? "").trim().toLowerCase();
        if (outName) {
          const list = producersByName.get(outName) ?? [];
          list.push(indexed);
          producersByName.set(outName, list);
        }
      }
    }
  }

  // Resolve matching target recipes: exact output/recipe name first, then substring,
  // then refine recipes whose input matches the target (e.g. "process 23 Bloom").
  const targetLower = target.toLowerCase();
  const exactMatches = targetLower
    ? allEntries.filter(({ recipe }) => {
        if ((recipe.name ?? "").trim().toLowerCase() === targetLower) return true;
        const outputs = Array.isArray(recipe.outputs_per_run)
          ? recipe.outputs_per_run
          : [];
        return outputs.some(
          (o) => (o.name ?? "").trim().toLowerCase() === targetLower,
        );
      })
    : [];

  const substringMatches =
    exactMatches.length > 0
      ? exactMatches
      : targetLower
        ? allEntries.filter(({ recipe }) => {
            if ((recipe.name ?? "").toLowerCase().includes(targetLower)) {
              return true;
            }
            const outputs = Array.isArray(recipe.outputs_per_run)
              ? recipe.outputs_per_run
              : [];
            return outputs.some((o) =>
              (o.name ?? "").toLowerCase().includes(targetLower),
            );
          })
        : [];

  const targetMatches =
    substringMatches.length > 0
      ? substringMatches
      : targetLower
        ? allEntries.filter(({ recipe }) => {
            if ((recipe.kind ?? "").toLowerCase() !== "refine") return false;
            const inputs = Array.isArray(recipe.inputs_per_run)
              ? recipe.inputs_per_run
              : [];
            return inputs.some((inp) => {
              const n = (inp.name ?? "").trim().toLowerCase();
              if (n === targetLower || (n && n.includes(targetLower))) return true;
              return (
                Array.isArray(inp.qualifying_types) &&
                inp.qualifying_types.some((qt) =>
                  (qt.type_name ?? "").trim().toLowerCase().includes(targetLower),
                )
              );
            });
          })
        : [];

  if (targetMatches.length === 0) {
    const ranked = [...candidateNames]
      .map((name) => ({ name, score: similarityScore(target, name) }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    const close = ranked.filter((r) => r.score >= 0.25).slice(0, 5);
    const suggestions = (close.length > 0 ? close : ranked.slice(0, 5)).map(
      (r) => r.name,
    );

    return stripForbiddenFields({
      found: false,
      target,
      quantity,
      runs: explicitRuns ?? 0,
      total_runs: 0,
      alternatives: [],
      steps: [],
      shopping_list: [],
      total_time_seconds: 0,
      blockers: [
        {
          kind: "unknown_target",
          item: target,
          message: `No known recipe produces "${target}".`,
        },
      ],
      closest_matches: suggestions,
    });
  }

  const pickBestRecipe = (
    candidates: IndexedRecipe[],
    neededQty: number,
    targetTypeId: number | null,
    targetName: string | null,
    forcedRuns?: number | null,
  ) => {
    const scored = candidates.map((entry) => {
      const runs = computeStepRuns(
        entry.recipe,
        neededQty,
        targetTypeId,
        targetName,
        forcedRuns,
      );
      const missingCount = countMissingInputsSnapshot(entry.recipe, runs, pool);
      return { entry, missingCount, runs };
    });

    scored.sort((a, b) => {
      if (a.missingCount !== b.missingCount) {
        return a.missingCount - b.missingCount;
      }
      if (a.entry.facility.online !== b.entry.facility.online) {
        return a.entry.facility.online ? -1 : 1;
      }
      const aInputs = (a.entry.recipe.inputs_per_run ?? []).length;
      const bInputs = (b.entry.recipe.inputs_per_run ?? []).length;
      if (aInputs !== bInputs) return aInputs - bInputs;
      return a.entry.recipe.name.localeCompare(b.entry.recipe.name);
    });

    return scored;
  };

  const rankedTargets = pickBestRecipe(
    targetMatches,
    quantity,
    null,
    target,
    explicitRuns,
  );
  const selected = rankedTargets[0].entry;
  const alternatives: AlternativeRecipe[] = rankedTargets.slice(1).map((s) => ({
    recipe_id: s.entry.recipe.recipe_id,
    recipe: s.entry.recipe.name,
    facility: s.entry.facility.name,
    facility_online: s.entry.facility.online,
    missing_inputs: s.missingCount,
  }));

  const steps: CraftStep[] = [];
  const blockers: PlanBlocker[] = [];
  const blockerKeys = new Set<string>();
  const shoppingMap = new Map<string, ShoppingListItem>();

  const addBlocker = (blocker: PlanBlocker) => {
    const key = `${blocker.kind}|${blocker.facility ?? ""}|${blocker.recipe ?? ""}|${blocker.item ?? ""}|${blocker.message}`;
    if (!blockerKeys.has(key)) {
      blockerKeys.add(key);
      blockers.push(blocker);
    }
  };

  const addToShoppingList = (
    name: string,
    typeId: number | null,
    needed: number,
    unit: string,
    haveInCargo: number,
    reason?: string,
  ) => {
    const key =
      typeId !== null ? `type:${typeId}` : `name:${name.trim().toLowerCase()}`;
    const existing = shoppingMap.get(key);
    if (existing) {
      existing.quantity_needed = round3(existing.quantity_needed + needed);
      if (reason && !existing.reason) existing.reason = reason;
    } else {
      shoppingMap.set(key, {
        name,
        type_id: typeId,
        quantity_needed: round3(needed),
        unit,
        have_in_cargo: round3(haveInCargo),
        ...(reason ? { reason } : {}),
      });
    }
  };

  const findProducerCandidates = (
    typeId: number | null,
    name: string | null,
    qualifyingTypes?: PlannerQualifyingType[],
  ): IndexedRecipe[] => {
    if (typeId !== null) {
      const list = producersByTypeId.get(typeId);
      if (list && list.length > 0) return list;
    }
    if (name) {
      const list = producersByName.get(name.trim().toLowerCase());
      if (list && list.length > 0) return list;
    }
    if (Array.isArray(qualifyingTypes)) {
      const combined: IndexedRecipe[] = [];
      for (const qt of qualifyingTypes) {
        const byId = producersByTypeId.get(qt.type_id);
        if (byId) combined.push(...byId);
        else {
          const byN = producersByName.get(qt.type_name.trim().toLowerCase());
          if (byN) combined.push(...byN);
        }
      }
      if (combined.length > 0) return combined;
    }
    return [];
  };

  const expandRecipe = async (
    entry: IndexedRecipe,
    neededQty: number,
    targetTypeId: number | null,
    targetName: string | null,
    depth: number,
    ancestors: ReadonlySet<string>,
    forcedRuns?: number | null,
  ): Promise<void> => {
    const { facility, recipe } = entry;
    const runs = computeStepRuns(
      recipe,
      neededQty,
      targetTypeId,
      targetName,
      forcedRuns,
    );

    const nextAncestors = new Set(ancestors);
    nextAncestors.add(`recipe:${recipe.recipe_id}`);
    for (const out of recipe.outputs_per_run ?? []) {
      if (typeof out.type_id === "number") {
        nextAncestors.add(`type:${out.type_id}`);
      }
      if (out.name) {
        nextAncestors.add(`name:${out.name.trim().toLowerCase()}`);
      }
    }

    if (!facility.online) {
      addBlocker({
        kind: "offline_facility",
        facility: facility.name,
        recipe: recipe.name,
        message: `Facility "${facility.name}" is offline; bring it online before running "${recipe.name}".`,
      });
    }

    const stepInputs: CraftStepInput[] = [];
    const matchedItemIds = new Set<number | string>();
    let allInputsFromCargo = true;

    for (const rawInput of recipe.inputs_per_run ?? []) {
      if (!rawInput || typeof rawInput !== "object") {
        allInputsFromCargo = false;
        const reason = "Unknown or malformed recipe input shape.";
        addBlocker({
          kind: "unknown_input_shape",
          recipe: recipe.name,
          item: "unknown_input",
          message: `${recipe.name}: ${reason}`,
        });
        stepInputs.push({
          name: "unknown_input",
          type_id: null,
          required: null,
          from_cargo: 0,
          produced: 0,
          to_gather: 0,
          unit: "units",
          note: reason,
        });
        continue;
      }

      const inputTypeId =
        typeof rawInput.type_id === "number" ? rawInput.type_id : null;
      const inputName =
        rawInput.name ??
        (inputTypeId !== null
          ? `type:${inputTypeId}`
          : Array.isArray(rawInput.qualifying_types) &&
              rawInput.qualifying_types.length > 0
            ? rawInput.qualifying_types
                .map((qt) => qt.type_name)
                .slice(0, 3)
                .join(" / ")
            : "unknown_input");
      const unit = rawInput.unit ?? "units";
      const perRun =
        typeof rawInput.per_run === "number" &&
        Number.isFinite(rawInput.per_run) &&
        rawInput.per_run > 0
          ? rawInput.per_run
          : null;
      const perRunM3 =
        typeof rawInput.per_run_m3 === "number" &&
        Number.isFinite(rawInput.per_run_m3) &&
        rawInput.per_run_m3 > 0
          ? rawInput.per_run_m3
          : null;

      // Volume-based density-dependent input (per_run_m3)
      if (perRunM3 !== null) {
        const requiredM3 = round3(perRunM3 * runs);
        const volQualifyingTypes =
          inputTypeId === null &&
          Array.isArray(rawInput.qualifying_types) &&
          rawInput.qualifying_types.length > 0
            ? rawInput.qualifying_types.map((qt) => ({
                type_id: qt.type_id,
                type_name: qt.type_name,
              }))
            : undefined;

        if (inputTypeId !== null) {
          const holding = pool.byTypeId.get(inputTypeId);
          if (holding && holding.has_volume && holding.volume_m3 >= requiredM3) {
            holding.volume_m3 = round3(holding.volume_m3 - requiredM3);
            for (const id of holding.item_ids) matchedItemIds.add(id);
            stepInputs.push({
              name: inputName,
              type_id: inputTypeId,
              per_run_m3: perRunM3,
              required: requiredM3,
              from_cargo: requiredM3,
              produced: 0,
              to_gather: 0,
              unit: "m3",
            });
            continue;
          }
          allInputsFromCargo = false;
          const haveVol = holding && holding.has_volume ? holding.volume_m3 : 0;
          const reason =
            holding && holding.has_volume
              ? `Insufficient non-fuel volume for "${inputName}" (need ${requiredM3} m3, have ${haveVol} m3).`
              : "Volume-based input (per_run_m3) is density-dependent and cannot be resolved automatically from non-fuel cargo.";
          addBlocker({
            kind: "unknown_input_shape",
            recipe: recipe.name,
            item: inputName,
            message: `${recipe.name} (${inputName}): ${reason}`,
          });
          addToShoppingList(inputName, inputTypeId, requiredM3, "m3", haveVol, reason);
          stepInputs.push({
            name: inputName,
            type_id: inputTypeId,
            per_run_m3: perRunM3,
            required: requiredM3,
            from_cargo: haveVol,
            produced: 0,
            to_gather: round3(Math.max(0, requiredM3 - haveVol)),
            unit: "m3",
            note: reason,
          });
          continue;
        }

        // Trait-based volume input (type_id: null + qualifying_types + per_run_m3)
        if (volQualifyingTypes) {
          const matchingHoldings: NonFuelPoolEntry[] = [];
          for (const qt of volQualifyingTypes) {
            const h = pool.byTypeId.get(qt.type_id);
            if (h && !matchingHoldings.includes(h)) {
              matchingHoldings.push(h);
            }
          }

          // 1. Resolve from known non-fuel cargo volume/density (smallest sufficient first)
          const sufficientKnown = matchingHoldings
            .filter((h) => h.has_volume && h.volume_m3 >= requiredM3)
            .sort((a, b) => a.volume_m3 - b.volume_m3);

          if (sufficientKnown.length > 0) {
            const chosen = sufficientKnown[0];
            chosen.volume_m3 = round3(chosen.volume_m3 - requiredM3);
            for (const id of chosen.item_ids) matchedItemIds.add(id);
            stepInputs.push({
              name: inputName,
              type_id: null,
              qualifying_types: volQualifyingTypes,
              per_run_m3: perRunM3,
              required: requiredM3,
              from_cargo: requiredM3,
              produced: 0,
              to_gather: 0,
              unit: "m3",
            });
            continue;
          }

          // 2. If density/volume is unknown in cargo for qualifying non-fuel stacks,
          // validate via preview_recipe when facility is online.
          const unknownVolHoldings = matchingHoldings
            .filter((h) => !h.has_volume && h.item_ids.length > 0)
            .sort((a, b) => a.remaining_quantity - b.remaining_quantity);

          let previewValidatedHolding: NonFuelPoolEntry | null = null;
          if (unknownVolHoldings.length > 0 && previewFn && facility.online) {
            for (const candidate of unknownVolHoldings) {
              try {
                const candidatePreview = await previewFn({
                  module_id: facility.module_id,
                  recipe_id: recipe.recipe_id,
                  item_ids: [...matchedItemIds, ...candidate.item_ids],
                  runs,
                });
                const maxRuns =
                  typeof candidatePreview?.max_runs === "number"
                    ? candidatePreview.max_runs
                    : null;
                const prevRuns =
                  typeof candidatePreview?.runs === "number"
                    ? candidatePreview.runs
                    : null;
                const provedSufficient =
                  candidatePreview !== null &&
                  ((maxRuns !== null && maxRuns >= runs && (prevRuns === null || prevRuns >= runs)) ||
                    (maxRuns === null && prevRuns !== null && prevRuns >= runs));
                if (provedSufficient) {
                  previewValidatedHolding = candidate;
                  break;
                }
              } catch (e) {
                if (
                  typeof e === "object" &&
                  e !== null &&
                  "code" in e &&
                  ["api_disabled", "permission_denied", "not_connected"].includes(
                    String((e as { code: unknown }).code),
                  )
                ) {
                  throw e;
                }
              }
            }
          }

          if (previewValidatedHolding) {
            for (const id of previewValidatedHolding.item_ids) {
              matchedItemIds.add(id);
            }
            stepInputs.push({
              name: inputName,
              type_id: null,
              qualifying_types: volQualifyingTypes,
              per_run_m3: perRunM3,
              required: requiredM3,
              from_cargo: requiredM3,
              produced: 0,
              to_gather: 0,
              unit: "m3",
              note: "Volume validated via preview_recipe (cargo density omitted).",
            });
            continue;
          }

          // 3. Could not prove sufficient non-fuel volume -> refuse safely with specific reason.
          allInputsFromCargo = false;
          const bestKnownVol = matchingHoldings
            .filter((h) => h.has_volume)
            .reduce((best, h) => Math.max(best, h.volume_m3), 0);
          const reason =
            unknownVolHoldings.length > 0
              ? `Volume-based trait input "${inputName}" (${requiredM3} m3) has unknown cargo density and could not be proven via preview_recipe.`
              : bestKnownVol > 0
                ? `Insufficient non-fuel qualifying volume for "${inputName}" (need ${requiredM3} m3, have ${bestKnownVol} m3).`
                : `No non-fuel qualifying cargo stack satisfies volume input "${inputName}" (need ${requiredM3} m3).`;
          addBlocker({
            kind: "unknown_input_shape",
            recipe: recipe.name,
            item: inputName,
            message: `${recipe.name} (${inputName}): ${reason}`,
          });
          addToShoppingList(
            inputName,
            null,
            round3(Math.max(0, requiredM3 - bestKnownVol)),
            "m3",
            bestKnownVol,
            reason,
          );
          stepInputs.push({
            name: inputName,
            type_id: null,
            qualifying_types: volQualifyingTypes,
            per_run_m3: perRunM3,
            required: requiredM3,
            from_cargo: bestKnownVol,
            produced: 0,
            to_gather: round3(Math.max(0, requiredM3 - bestKnownVol)),
            unit: "m3",
            note: reason,
          });
          continue;
        }

        // Volume input with type_id: null and no qualifying_types
        allInputsFromCargo = false;
        const reason =
          "Volume-based input (per_run_m3) is density-dependent and cannot be resolved automatically from non-fuel cargo.";
        addBlocker({
          kind: "unknown_input_shape",
          recipe: recipe.name,
          item: inputName,
          message: `${recipe.name} (${inputName}): ${reason}`,
        });
        addToShoppingList(inputName, null, requiredM3, "m3", 0, reason);
        stepInputs.push({
          name: inputName,
          type_id: null,
          per_run_m3: perRunM3,
          required: requiredM3,
          from_cargo: 0,
          produced: 0,
          to_gather: requiredM3,
          unit: "m3",
          note: reason,
        });
        continue;
      }

      // Missing / invalid per_run
      if (perRun === null) {
        allInputsFromCargo = false;
        const reason = "Unknown input shape: missing positive per_run quantity.";
        addBlocker({
          kind: "unknown_input_shape",
          recipe: recipe.name,
          item: inputName,
          message: `${recipe.name} (${inputName}): ${reason}`,
        });
        stepInputs.push({
          name: inputName,
          type_id: inputTypeId,
          required: null,
          from_cargo: 0,
          produced: 0,
          to_gather: 0,
          unit,
          note: reason,
        });
        continue;
      }

      const requiredTotal = round3(perRun * runs);
      const qualifyingTypes =
        inputTypeId === null &&
        Array.isArray(rawInput.qualifying_types) &&
        rawInput.qualifying_types.length > 0
          ? rawInput.qualifying_types.map((qt) => ({
              type_id: qt.type_id,
              type_name: qt.type_name,
            }))
          : undefined;

      // Resolve non-fuel holding (either exact type_id or best qualifying_type)
      let holding: NonFuelPoolEntry | undefined;
      if (inputTypeId !== null) {
        holding =
          pool.byTypeId.get(inputTypeId) ??
          (rawInput.name
            ? pool.byName.get(rawInput.name.trim().toLowerCase())
            : undefined);
      } else if (
        Array.isArray(rawInput.qualifying_types) &&
        rawInput.qualifying_types.length > 0
      ) {
        for (const qt of rawInput.qualifying_types) {
          const h = pool.byTypeId.get(qt.type_id);
          if (h && (!holding || h.remaining_quantity > holding.remaining_quantity)) {
            holding = h;
          }
        }
      } else {
        allInputsFromCargo = false;
        const reason =
          "Trait-based or unknown input shape without resolvable qualifying_types.";
        addBlocker({
          kind: "unknown_input_shape",
          recipe: recipe.name,
          item: inputName,
          message: `${recipe.name} (${inputName}): ${reason}`,
        });
        addToShoppingList(inputName, null, requiredTotal, unit, 0, reason);
        stepInputs.push({
          name: inputName,
          type_id: null,
          required: requiredTotal,
          from_cargo: 0,
          produced: 0,
          to_gather: requiredTotal,
          unit,
          note: reason,
        });
        continue;
      }

      const available = holding ? holding.remaining_quantity : 0;
      const fromCargo = round3(Math.min(available, requiredTotal));
      if (holding && fromCargo > 0) {
        holding.remaining_quantity = round3(holding.remaining_quantity - fromCargo);
        for (const id of holding.item_ids) matchedItemIds.add(id);
      }

      const shortfall = round3(requiredTotal - fromCargo);
      if (shortfall <= 0) {
        stepInputs.push({
          name: inputName,
          type_id: inputTypeId,
          ...(qualifyingTypes ? { qualifying_types: qualifyingTypes } : {}),
          per_run: perRun,
          required: requiredTotal,
          from_cargo: fromCargo,
          produced: 0,
          to_gather: 0,
          unit,
        });
        continue;
      }

      allInputsFromCargo = false;

      // Check if shortfall is producible by another recipe
      const producerCandidates = findProducerCandidates(
        inputTypeId,
        rawInput.name ?? null,
        rawInput.qualifying_types,
      );

      if (producerCandidates.length === 0) {
        addToShoppingList(
          inputName,
          inputTypeId,
          shortfall,
          unit,
          holding?.initial_quantity ?? 0,
        );
        stepInputs.push({
          name: inputName,
          type_id: inputTypeId,
          ...(qualifyingTypes ? { qualifying_types: qualifyingTypes } : {}),
          per_run: perRun,
          required: requiredTotal,
          from_cargo: fromCargo,
          produced: 0,
          to_gather: shortfall,
          unit,
        });
        continue;
      }

      // Cycle detection check
      const inputTypeKey = inputTypeId !== null ? `type:${inputTypeId}` : null;
      const inputNameKey = `name:${inputName.trim().toLowerCase()}`;
      const nonCyclicCandidates = producerCandidates.filter((cand) => {
        if (nextAncestors.has(`recipe:${cand.recipe.recipe_id}`)) return false;
        if (inputTypeKey && nextAncestors.has(inputTypeKey)) return false;
        if (nextAncestors.has(inputNameKey)) return false;
        return true;
      });

      if (nonCyclicCandidates.length === 0) {
        const msg = `Dependency cycle detected while expanding "${inputName}"; stopped recursion and added to shopping_list.`;
        addBlocker({
          kind: "cycle_detected",
          recipe: recipe.name,
          item: inputName,
          message: msg,
        });
        addToShoppingList(
          inputName,
          inputTypeId,
          shortfall,
          unit,
          holding?.initial_quantity ?? 0,
          "Cycle detected in recipes",
        );
        stepInputs.push({
          name: inputName,
          type_id: inputTypeId,
          required: requiredTotal,
          from_cargo: fromCargo,
          produced: 0,
          to_gather: shortfall,
          unit,
          note: "Cycle detected",
        });
        continue;
      }

      // Depth cap check (max depth = PLAN_CRAFT_MAX_DEPTH = 4)
      if (depth >= PLAN_CRAFT_MAX_DEPTH) {
        const msg = `Max expansion depth (${PLAN_CRAFT_MAX_DEPTH}) reached for "${inputName}"; treated as leaf input to gather.`;
        addBlocker({
          kind: "depth_limit",
          recipe: recipe.name,
          item: inputName,
          message: msg,
        });
        addToShoppingList(
          inputName,
          inputTypeId,
          shortfall,
          unit,
          holding?.initial_quantity ?? 0,
          `Depth limit (${PLAN_CRAFT_MAX_DEPTH}) reached`,
        );
        stepInputs.push({
          name: inputName,
          type_id: inputTypeId,
          required: requiredTotal,
          from_cargo: fromCargo,
          produced: 0,
          to_gather: shortfall,
          unit,
          note: `Depth cap (${PLAN_CRAFT_MAX_DEPTH}) reached`,
        });
        continue;
      }

      // Expand the best non-cyclic producer recursively (dependency runs BEFORE this step).
      const bestSub = pickBestRecipe(
        nonCyclicCandidates,
        shortfall,
        inputTypeId,
        rawInput.name ?? null,
      )[0].entry;

      await expandRecipe(
        bestSub,
        shortfall,
        inputTypeId,
        rawInput.name ?? null,
        depth + 1,
        nextAncestors,
      );

      stepInputs.push({
        name: inputName,
        type_id: inputTypeId,
        ...(qualifyingTypes ? { qualifying_types: qualifyingTypes } : {}),
        per_run: perRun,
        required: requiredTotal,
        from_cargo: fromCargo,
        produced: shortfall,
        to_gather: 0,
        unit,
      });
    }

    // Attempt preview_recipe ONLY when facility is online and all inputs are currently in non-fuel cargo.
    // If preview_recipe rejects multi-run (`too_many_runs`), fall back to a 1-run preview and scale cleanly.
    let preview: PlannerPreviewResult | null = null;
    let previewNote: string | undefined;
    let previewRejectedMultiRun = false;
    if (previewFn && facility.online && allInputsFromCargo && matchedItemIds.size > 0) {
      const requestedPreviewRuns =
        typeof recipe.max_runs === "number" &&
        Number.isFinite(recipe.max_runs) &&
        recipe.max_runs >= 1 &&
        recipe.max_runs < runs
          ? Math.floor(recipe.max_runs)
          : runs;
      try {
        preview = await previewFn({
          module_id: facility.module_id,
          recipe_id: recipe.recipe_id,
          item_ids: [...matchedItemIds],
          runs: requestedPreviewRuns,
        });
      } catch (e) {
        if (
          typeof e === "object" &&
          e !== null &&
          "code" in e &&
          ["api_disabled", "permission_denied", "not_connected"].includes(
            String((e as { code: unknown }).code),
          )
        ) {
          throw e;
        }
        if (requestedPreviewRuns > 1 && isTooManyRunsError(e)) {
          previewRejectedMultiRun = true;
          try {
            preview = await previewFn({
              module_id: facility.module_id,
              recipe_id: recipe.recipe_id,
              item_ids: [...matchedItemIds],
              runs: 1,
            });
          } catch (singleErr) {
            if (
              typeof singleErr === "object" &&
              singleErr !== null &&
              "code" in singleErr &&
              ["api_disabled", "permission_denied", "not_connected"].includes(
                String((singleErr as { code: unknown }).code),
              )
            ) {
              throw singleErr;
            }
            previewNote =
              singleErr instanceof Error ? singleErr.message : String(singleErr);
          }
        } else {
          previewNote = e instanceof Error ? e.message : String(e);
        }
      }
    }

    const previewRuns =
      typeof preview?.runs === "number" &&
      Number.isFinite(preview.runs) &&
      preview.runs >= 1
        ? Math.floor(preview.runs)
        : null;
    const previewMaxRuns =
      typeof preview?.max_runs === "number" &&
      Number.isFinite(preview.max_runs) &&
      preview.max_runs >= 1
        ? Math.floor(preview.max_runs)
        : null;
    const recipeMaxRuns =
      typeof recipe.max_runs === "number" &&
      Number.isFinite(recipe.max_runs) &&
      recipe.max_runs >= 1
        ? Math.floor(recipe.max_runs)
        : null;
    const maxRunsPerJob =
      previewMaxRuns ??
      recipeMaxRuns ??
      (previewRejectedMultiRun ? 1 : null);

    // If preview covered fewer runs than requested (e.g. facility caps per-job runs at 1 or max_runs),
    // scale outputs & duration proportionally to all `runs` and mark honestly as estimate.
    const previewScale =
      preview && previewRuns !== null && previewRuns < runs
        ? runs / previewRuns
        : 1;
    const scaledFromPartialPreview = preview !== null && previewScale !== 1;
    const yieldSource: "preview" | "estimate" =
      preview && !scaledFromPartialPreview ? "preview" : "estimate";

    const stepOutputs: CraftStepOutput[] = preview?.outputs
      ? preview.outputs.map((o) => ({
          name:
            o.type_name ??
            o.name ??
            (o.type_id != null ? `type:${o.type_id}` : "unknown"),
          type_id: typeof o.type_id === "number" ? o.type_id : null,
          quantity: round3((o.quantity ?? 0) * previewScale),
          unit: o.unit ?? "units",
          yield_source: yieldSource,
        }))
      : (recipe.outputs_per_run ?? []).map((o) => ({
          name:
            o.name ??
            (o.type_id != null ? `type:${o.type_id}` : "unknown"),
          type_id: typeof o.type_id === "number" ? o.type_id : null,
          quantity: round3((typeof o.per_run === "number" ? o.per_run : 1) * runs),
          unit: o.unit ?? "units",
          yield_source: "estimate",
        }));

    const timeSeconds =
      typeof preview?.seconds === "number"
        ? round1(preview.seconds * previewScale)
        : typeof recipe.run_seconds === "number"
          ? round1(recipe.run_seconds * runs)
          : null;

    const estimateNote =
      yieldSource === "estimate"
        ? scaledFromPartialPreview
          ? `Scaled from ${previewRuns}-run preview_recipe output to ${runs} total run(s) (facility per-job cap: ${maxRunsPerJob ?? previewRuns}).`
          : previewNote
            ? `Estimated from nominal per-run output (preview unavailable: ${previewNote}).`
            : !facility.online
              ? "Estimated from nominal per-run output (facility is offline)."
              : "Estimated from nominal per-run output (inputs not all in hold yet; actual Digital Chemistry yield requires preview_recipe)."
        : undefined;

    steps.push({
      depth,
      facility: facility.name,
      facility_online: facility.online,
      recipe_id: recipe.recipe_id,
      recipe: recipe.name,
      kind: recipe.kind ?? "print",
      runs,
      ...(maxRunsPerJob !== null ? { max_runs_per_job: maxRunsPerJob } : {}),
      time_seconds: timeSeconds,
      yield_source: yieldSource,
      ...(estimateNote ? { estimate_note: estimateNote } : {}),
      inputs: stepInputs,
      outputs: stepOutputs,
    });
  };

  await expandRecipe(
    selected,
    quantity,
    null,
    target,
    0,
    new Set<string>(),
    explicitRuns,
  );

  const totalTimeSeconds = round1(
    steps.reduce((acc, s) => acc + (s.time_seconds ?? 0), 0),
  );
  const rootRuns = steps.length > 0 ? steps[steps.length - 1].runs : 0;
  const totalRuns = steps.reduce((acc, s) => acc + s.runs, 0);

  const shoppingList = [...shoppingMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  return stripForbiddenFields({
    found: true,
    target,
    quantity,
    runs: rootRuns,
    total_runs: totalRuns,
    selected_recipe: {
      recipe_id: selected.recipe.recipe_id,
      recipe: selected.recipe.name,
      facility: selected.facility.name,
      facility_online: selected.facility.online,
    },
    alternatives,
    steps,
    shopping_list: shoppingList,
    total_time_seconds: totalTimeSeconds,
    blockers,
  });
}

interface ObjectivesPayload {
  objectives?: Array<{
    key?: string;
    title: string;
    description?: string;
    done?: boolean;
    steps?: Array<{
      label: string;
      done?: boolean;
    }>;
  }>;
}

export interface SessionPlan {
  goal: string;
  matched: boolean;
  current_alerts: StatusAlert[];
  goal_state: {
    matched_objectives: Array<{
      title: string;
      done: boolean;
      remaining_steps: string[];
    }>;
    matched_recipe: string | null;
    have: Array<{ name: string; quantity: number; unit: string }>;
    missing: ShoppingListItem[];
    producible: Array<{
      recipe: string;
      facility: string;
      facility_online: boolean;
      runs: number;
      kind: string;
    }>;
    blockers: PlanBlocker[];
  } | null;
  ordered_next_steps: Array<{
    order: number;
    action: "resolve_blocker" | "gather" | "refine" | "print" | "objective";
    description: string;
  }>;
  safety_notes: string[];
  closest_matches?: {
    objectives: string[];
    schemas: string[];
  };
  message?: string;
}

function buildSafetyNotes(status: StatusBriefing): string[] {
  const notes: string[] = [];
  const { ship } = status;

  if (ship.temperature) {
    const internal = ship.temperature.internal_k;
    const limit = ship.temperature.overheat_at_k ?? 500;
    const state = ship.temperature.state ?? "unknown";
    if (
      (typeof internal === "number" && internal > limit) ||
      state.toLowerCase() === "overheated" ||
      state.toLowerCase() === "critical"
    ) {
      notes.push(
        `Heat warning: internal temperature ${internal ?? "?"} K exceeds ${limit} K threshold (${state}); cool down before running beams or casts.`,
      );
    } else if (typeof internal === "number") {
      notes.push(
        `Heat nominal: ${internal} K (${round1(limit - internal)} K below ${limit} K overheat threshold).`,
      );
    }
  } else {
    notes.push("Heat: temperature telemetry not reported in current mode.");
  }

  if (ship.fuel.estimated_hours_remaining !== null) {
    const hours = ship.fuel.estimated_hours_remaining;
    notes.push(
      hours < 2
        ? `Fuel warning: ${hours} h (${ship.fuel.estimated_minutes_remaining} min) remaining—refuel soon (fuel is never planned as a crafting ingredient).`
        : `Fuel runway: ${hours} h (${ship.fuel.estimated_minutes_remaining} min) remaining (fuel is never planned as a crafting ingredient).`,
    );
  } else if (ship.fuel.current > 0) {
    notes.push(
      `Fuel: ${ship.fuel.current} / ${ship.fuel.capacity} units in tanks (burn rate idle/null; fuel excluded from crafting plans).`,
    );
  } else {
    notes.push("Fuel warning: tanks report 0 fuel remaining.");
  }

  const freeM3 = round1(Math.max(0, ship.cargo.capacity_m3 - ship.cargo.used_m3));
  if (ship.cargo.fill_percent !== null && ship.cargo.fill_percent > 90) {
    notes.push(
      `Cargo warning: hold is ${ship.cargo.fill_percent}% full (${freeM3} m³ free)—unload before gathering more materials.`,
    );
  } else {
    notes.push(
      `Cargo space: ${freeM3} m³ free (${round1(ship.cargo.used_m3)} / ${round1(ship.cargo.capacity_m3)} m³ used).`,
    );
  }

  return notes;
}

export async function composeSessionPlan(
  bridge: Bridge,
  rawGoal: string,
): Promise<SessionPlan> {
  const goal = rawGoal.trim();
  const [status, objectivesRes, initialCraftPlan] = await Promise.all([
    composeStatus(bridge),
    bridge.request<ObjectivesPayload>("objectives"),
    bridge.request<CraftPlan>("plan_craft", { target: goal, quantity: 1 }),
  ]);

  const safetyNotes = buildSafetyNotes(status);
  const allObjectives = objectivesRes.objectives ?? [];
  const goalLower = goal.toLowerCase();

  // Match goal against objectives (title, description, or step labels)
  const matchedObjectives = goalLower
    ? allObjectives.filter((obj) => {
        if ((obj.title ?? "").toLowerCase().includes(goalLower)) return true;
        if ((obj.description ?? "").toLowerCase().includes(goalLower)) return true;
        return (obj.steps ?? []).some((s) =>
          (s.label ?? "").toLowerCase().includes(goalLower),
        );
      })
    : [];

  // If goal matched an objective (e.g. "Shelter") but not a recipe directly,
  // check if an incomplete step names a known recipe target.
  let craftPlan = initialCraftPlan;
  if (!craftPlan.found && matchedObjectives.length > 0) {
    for (const obj of matchedObjectives) {
      for (const step of obj.steps ?? []) {
        if (step.done) continue;
        const cleaned = step.label
          .replace(/^(print|craft|install|build|refine)\s+(the\s+|a\s+|an\s+)?/i, "")
          .trim();
        if (cleaned && cleaned.toLowerCase() !== goalLower) {
          const probe = await bridge.request<CraftPlan>("plan_craft", {
            target: cleaned,
            quantity: 1,
          });
          if (probe.found) {
            craftPlan = probe;
            break;
          }
        }
      }
      if (craftPlan.found) break;
    }
  }

  // Nothing matched -> return closest matches, NEVER fabricate a plan.
  if (!craftPlan.found && matchedObjectives.length === 0) {
    const scoredObjectives = allObjectives
      .map((o) => ({
        title: o.title,
        score: Math.max(
          similarityScore(goal, o.title),
          ...(o.steps ?? []).map((s) => similarityScore(goal, s.label)),
        ),
      }))
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    const closeObj = scoredObjectives.filter((o) => o.score >= 0.2).slice(0, 5);
    const closestObjectives = (
      closeObj.length > 0 ? closeObj : scoredObjectives.slice(0, 5)
    ).map((o) => o.title);

    return stripForbiddenFields({
      goal,
      matched: false,
      current_alerts: status.alerts,
      goal_state: null,
      ordered_next_steps: [],
      safety_notes: safetyNotes,
      closest_matches: {
        objectives: closestObjectives,
        schemas: initialCraftPlan.closest_matches ?? [],
      },
      message: `Goal "${goal}" did not match any active objective or known recipe. No plan fabricated; see closest_matches.`,
    });
  }

  // Build goal_state (have / missing / producible)
  const haveMap = new Map<string, { name: string; quantity: number; unit: string }>();
  if (craftPlan.found) {
    for (const step of craftPlan.steps) {
      for (const inp of step.inputs) {
        if (inp.from_cargo > 0) {
          const key = `${inp.name.toLowerCase()}|${inp.unit}`;
          const prev = haveMap.get(key);
          if (prev) {
            prev.quantity = round3(prev.quantity + inp.from_cargo);
          } else {
            haveMap.set(key, {
              name: inp.name,
              quantity: round3(inp.from_cargo),
              unit: inp.unit,
            });
          }
        }
      }
    }
  }

  const producible = craftPlan.found
    ? craftPlan.steps.map((s) => ({
        recipe: s.recipe,
        facility: s.facility,
        facility_online: s.facility_online,
        runs: s.runs,
        kind: s.kind,
      }))
    : [];

  const orderedNextSteps: SessionPlan["ordered_next_steps"] = [];
  let order = 1;

  // 1. Offline facility blockers first
  if (craftPlan.found) {
    for (const b of craftPlan.blockers) {
      if (b.kind === "offline_facility") {
        orderedNextSteps.push({
          order: order++,
          action: "resolve_blocker",
          description: b.message,
        });
      }
    }

    // 2. Gather raw materials (shopping list, fuel excluded)
    for (const item of craftPlan.shopping_list) {
      orderedNextSteps.push({
        order: order++,
        action: "gather",
        description: `Gather ${item.quantity_needed} ${item.unit} of ${item.name}${item.reason ? ` (${item.reason})` : ""}.`,
      });
    }

    // 3. Refine / print steps in topological order
    for (const step of craftPlan.steps) {
      const action: "refine" | "print" =
        step.kind.toLowerCase() === "refine" ? "refine" : "print";
      const verb = action === "refine" ? "Refine" : "Print";
      const timeNote =
        step.time_seconds !== null ? ` (~${step.time_seconds}s)` : "";
      const estTag =
        step.yield_source === "estimate" ? " [estimate]" : " [previewed]";
      orderedNextSteps.push({
        order: order++,
        action,
        description: `${verb} ${step.runs} run(s) of ${step.recipe} on ${step.facility}${timeNote}${estTag}.`,
      });
    }
  }

  // 4. Remaining objective steps
  for (const obj of matchedObjectives) {
    for (const step of obj.steps ?? []) {
      if (step.done) continue;
      orderedNextSteps.push({
        order: order++,
        action: "objective",
        description: `Objective "${obj.title}": ${step.label}.`,
      });
    }
  }

  return stripForbiddenFields({
    goal,
    matched: true,
    current_alerts: status.alerts,
    goal_state: {
      matched_objectives: matchedObjectives.map((o) => ({
        title: o.title,
        done: Boolean(o.done),
        remaining_steps: (o.steps ?? [])
          .filter((s) => !s.done)
          .map((s) => s.label),
      })),
      matched_recipe: craftPlan.found
        ? (craftPlan.selected_recipe?.recipe ?? null)
        : null,
      have: [...haveMap.values()],
      missing: craftPlan.found ? craftPlan.shopping_list : [],
      producible,
      blockers: craftPlan.found ? craftPlan.blockers : [],
    },
    ordered_next_steps: orderedNextSteps,
    safety_notes: safetyNotes,
  });
}
