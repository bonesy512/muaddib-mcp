import type { Bridge } from "./bridge.js";
import { stripForbiddenFields } from "./bridge.js";

export const COMPARE_ROCK_FANOUT_CAP = 20;

export interface CompareCargoItemInput {
  name: string;
  quantity: number;
  unit: string;
  is_fuel?: boolean;
  properties?: Array<{ name: string; value_per_unit: number }>;
}

export interface CompareInventoryInput {
  items?: CompareCargoItemInput[];
  truncated?: boolean;
}

export interface CompareRockTargetInput {
  target_id: string;
  distance_km?: number | null;
}

export interface CompareRockAnalysisInput {
  mode?: string;
  target?: string;
  scanned?: boolean;
  analyzed?: number;
  lost?: boolean;
  uncertainty_note?: string;
  composition?: Array<{
    material?: string;
    type_name?: string | null;
    share?: number | null;
    variant?: {
      property_bands?: Array<{
        name: string;
        low: number | null;
        high: number | null;
      }>;
    } | null;
  }>;
}

export interface CompareMaterialEntry {
  rank: number;
  name: string;
  source: "cargo" | "rock";
  value: number | null;
  band: { low: number; high: number } | null;
  uncertain: boolean;
  uncertainty_note?: string;
  quantity?: number | null;
  unit?: string | null;
  is_fuel?: boolean;
  distance_km?: number | null;
}

export interface CompareMaterialsResult {
  property: string;
  truncated: boolean;
  entries: CompareMaterialEntry[];
  unscanned_rocks: Array<{ target_id: string; note: string }>;
  skipped_candidates?: Array<{ candidate: string; reason: string }>;
  ranking_note: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isNumericTargetId(value: string): boolean {
  return /^\d+$/.test(value.trim());
}

function bandMidpoint(band: { low: number; high: number }): number {
  return (band.low + band.high) / 2;
}

/**
 * Pure deterministic ranking for `compare_materials`.
 * Known exact cargo values ALWAYS sort before uncertain rock SNR bands so an
 * uncertain band is never silently ranked above a verified value. If any rock
 * band's upper bound exceeds the top known cargo value, `ranking_note` calls
 * that out explicitly.
 */
export function rankMaterialComparisons(input: {
  property: string;
  cargoItems: CompareCargoItemInput[];
  cargoTruncated?: boolean;
  rockAnalyses: Array<{
    target_id: string;
    distance_km?: number | null;
    analysis: CompareRockAnalysisInput;
  }>;
  candidates?: string[];
  skippedCandidates?: Array<{ candidate: string; reason: string }>;
}): CompareMaterialsResult {
  const propLower = input.property.trim().toLowerCase();
  const nameCandidates = (input.candidates ?? [])
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && !isNumericTargetId(c))
    .map((c) => c.toLowerCase());

  const knownEntries: Array<Omit<CompareMaterialEntry, "rank">> = [];
  const uncertainEntries: Array<Omit<CompareMaterialEntry, "rank">> = [];
  const unscannedRocks: Array<{ target_id: string; note: string }> = [];

  for (const item of input.cargoItems) {
    if (nameCandidates.length > 0) {
      const itemLower = item.name.toLowerCase();
      const matchedName = nameCandidates.some(
        (c) => itemLower === c || itemLower.includes(c) || c.includes(itemLower),
      );
      if (!matchedName) continue;
    }

    const prop = (item.properties ?? []).find(
      (p) => typeof p.name === "string" && p.name.toLowerCase() === propLower,
    );
    if (!prop || typeof prop.value_per_unit !== "number" || !Number.isFinite(prop.value_per_unit)) {
      continue;
    }

    knownEntries.push({
      name: item.name,
      source: "cargo",
      value: round3(prop.value_per_unit),
      band: null,
      uncertain: false,
      quantity: typeof item.quantity === "number" ? round3(item.quantity) : null,
      unit: typeof item.unit === "string" ? item.unit : null,
      is_fuel: item.is_fuel === true,
    });
  }

  for (const rock of input.rockAnalyses) {
    const a = rock.analysis;
    const isUnscanned =
      a.scanned === false ||
      a.lost === true ||
      (typeof a.analyzed === "number" && a.analyzed <= 0);
    if (isUnscanned) {
      unscannedRocks.push({
        target_id: rock.target_id,
        note:
          a.uncertainty_note ??
          "Rock has analyzed: 0 (unscanned); no property bands available and no values invented.",
      });
      continue;
    }

    for (const comp of a.composition ?? []) {
      const bands = comp.variant?.property_bands ?? [];
      const matchingBand = bands.find(
        (b) => typeof b.name === "string" && b.name.toLowerCase() === propLower,
      );
      if (
        !matchingBand ||
        typeof matchingBand.low !== "number" ||
        typeof matchingBand.high !== "number" ||
        !Number.isFinite(matchingBand.low) ||
        !Number.isFinite(matchingBand.high)
      ) {
        continue;
      }

      const low = round3(Math.min(matchingBand.low, matchingBand.high));
      const high = round3(Math.max(matchingBand.low, matchingBand.high));
      const matLabel = comp.type_name ?? comp.material ?? "unknown material";

      uncertainEntries.push({
        name: `Rock ${rock.target_id} (${matLabel})`,
        source: "rock",
        value: null,
        band: { low, high },
        uncertain: true,
        uncertainty_note:
          `Uncertain SNR property band [${low}..${high}] from get_rock_analysis; exact value is unknown until mined and refined.`,
        distance_km:
          typeof rock.distance_km === "number" && Number.isFinite(rock.distance_km)
            ? round3(rock.distance_km)
            : null,
      });
    }
  }

  // Known exact cargo values sort descending by value, then name.
  knownEntries.sort(
    (a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity) || a.name.localeCompare(b.name),
  );

  // Uncertain rock bands ALWAYS sort after known exact values, descending by midpoint then high.
  uncertainEntries.sort((a, b) => {
    const midDiff = bandMidpoint(b.band!) - bandMidpoint(a.band!);
    if (midDiff !== 0) return midDiff;
    const highDiff = b.band!.high - a.band!.high;
    if (highDiff !== 0) return highDiff;
    return a.name.localeCompare(b.name);
  });

  const combined: CompareMaterialEntry[] = [
    ...knownEntries,
    ...uncertainEntries,
  ].map((entry, idx) => ({
    rank: idx + 1,
    ...entry,
  }));

  let rankingNote: string;
  if (combined.length === 0) {
    rankingNote = `No cargo stacks or analyzed rocks matched Digital Chemistry property "${input.property}".`;
  } else if (knownEntries.length > 0 && uncertainEntries.length > 0) {
    const topKnown = knownEntries[0].value!;
    const higherBand = uncertainEntries.some((u) => (u.band?.high ?? -Infinity) > topKnown);
    rankingNote = higherBand
      ? `Known cargo values are ranked ahead of uncertain rock SNR bands so no band is ranked above a verified value; note that one or more rock bands have an upper bound above ${topKnown} and may yield higher once mined and refined.`
      : "Known cargo values are ranked ahead of uncertain rock SNR bands; all rock entries are labeled uncertain.";
  } else if (uncertainEntries.length > 0) {
    rankingNote =
      "All entries are uncertain SNR property bands from get_rock_analysis ranked by band midpoint; exact values are unknown until mined and refined.";
  } else {
    rankingNote =
      "Ranked descending by exact cargo Digital Chemistry value_per_unit (is_fuel stacks flagged and never planned as crafting ingredients).";
  }

  return stripForbiddenFields({
    property: input.property.trim(),
    truncated: Boolean(input.cargoTruncated),
    entries: combined,
    unscanned_rocks: unscannedRocks,
    ...(input.skippedCandidates && input.skippedCandidates.length > 0
      ? { skipped_candidates: input.skippedCandidates }
      : {}),
    ranking_note: rankingNote,
  });
}

export async function composeCompareMaterials(
  bridge: Bridge,
  property: string,
  candidates?: string[],
): Promise<CompareMaterialsResult> {
  const inventory = await bridge.request<CompareInventoryInput>("inventory");
  const cargoItems = Array.isArray(inventory?.items) ? inventory.items : [];

  const explicitCandidates = Array.isArray(candidates)
    ? candidates.map((c) => c.trim()).filter(Boolean)
    : [];
  const explicitRockIds = explicitCandidates.filter(isNumericTargetId);
  const skippedCandidates: Array<{ candidate: string; reason: string }> = [];

  // Build rock target list: explicit numeric IDs, OR locked targets from allowlisted list_targets when no candidates filter given.
  const rockTargets: CompareRockTargetInput[] = [];
  const seenRockIds = new Set<string>();

  if (explicitRockIds.length > 0) {
    for (const id of explicitRockIds.slice(0, COMPARE_ROCK_FANOUT_CAP)) {
      if (!seenRockIds.has(id)) {
        seenRockIds.add(id);
        rockTargets.push({ target_id: id, distance_km: null });
      }
    }
  } else if (explicitCandidates.length === 0) {
    try {
      const targetResp = await bridge.request<{
        targets?: CompareRockTargetInput[];
      }>("targets");
      for (const t of (targetResp?.targets ?? []).slice(0, COMPARE_ROCK_FANOUT_CAP)) {
        if (t.target_id && !seenRockIds.has(t.target_id)) {
          seenRockIds.add(t.target_id);
          rockTargets.push(t);
        }
      }
    } catch (e) {
      // Propagate terminal/connection errors; ignore if custom/mock bridge has no targets capability.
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

  const rockAnalyses: Array<{
    target_id: string;
    distance_km?: number | null;
    analysis: CompareRockAnalysisInput;
  }> = [];

  for (const rt of rockTargets) {
    try {
      const analysis = await bridge.request<CompareRockAnalysisInput>("analyze", {
        target: rt.target_id,
      });
      rockAnalyses.push({
        target_id: rt.target_id,
        distance_km: rt.distance_km ?? null,
        analysis,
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
      if (explicitRockIds.includes(rt.target_id)) {
        skippedCandidates.push({
          candidate: rt.target_id,
          reason: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  return rankMaterialComparisons({
    property,
    cargoItems,
    cargoTruncated: Boolean(inventory?.truncated),
    rockAnalyses,
    candidates: explicitCandidates.length > 0 ? explicitCandidates : undefined,
    skippedCandidates,
  });
}
