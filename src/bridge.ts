import {
  BridgeError,
  type BridgeErrorCode,
  DownstreamClient,
  type DownstreamCaller,
  assertAllowedDownstreamTool,
  isPipeClosedError,
  mapDownstreamError,
} from "./downstream.js";
import {
  buildCraftPlan,
  resolveCargoStackVolumeM3,
  type PlannerCatalog,
} from "./planner.js";

export { BridgeError, type BridgeErrorCode };

export const INVENTORY_PROPERTY_FANOUT_CAP = 100;

/**
 * Bridge layer: talks to the EVE Frontier client via Ghost Protocol.
 *
 * Design rules:
 * - Local only. Nothing leaves the player's machine.
 * - Strict read-only allowlist enforced before every downstream call.
 * - Never transmit player name, ship_name, position/coordinates, or
 *   other-player data.
 * - Kill-switch resilience: if Fenris disables the API server-side,
 *   surface `api_disabled` and stop. No retry loops.
 * - Permission: the game shows an Allow/Deny popup per program.
 *   Deny means stop asking for the session.
 */

export interface Bridge {
  connect(): Promise<void>;
  request<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  capabilities(): Promise<string[]>;
  callAllowlistedDownstream?<T = unknown>(
    toolName: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  close?(): Promise<void>;
}

const FORBIDDEN_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  "ship_name",
  "shipname",
  "player_name",
  "playername",
  "character_name",
  "charactername",
  "character_id",
  "characterid",
  "pilot_name",
  "pilotname",
  "pilot_id",
  "pilotid",
  "owner",
  "owner_name",
  "ownername",
  "owner_id",
  "ownerid",
  "position",
  "positions",
  "pos",
  "coords",
  "coordinates",
  "coordinate",
  "location",
  "velocity",
  "x",
  "y",
  "z",
  "tip_x",
  "tip_y",
  "world_direction",
  "bearing",
  "azimuth",
  "elevation",
  "marker",
  "markers",
]);

/**
 * Recursively strips forbidden identity, coordinate, and marker fields from
 * outgoing payloads as a defense-in-depth trust boundary.
 */
export function stripForbiddenFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenFields(item)) as T;
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_OUTPUT_KEYS.has(k.toLowerCase())) {
        continue;
      }
      out[k] = stripForbiddenFields(v);
    }
    return out as T;
  }
  return value;
}

interface DownstreamVitals {
  hull_hp?: number | null;
  hull_damage?: number | null;
  fuel?: number | null;
  fuel_capacity?: number | null;
  fuel_burn_per_minute?: number | null;
  fuel_minutes_left?: number | null;
  cargo_used?: number | null;
  cargo_capacity?: number | null;
  power_load?: number | null;
  power_output?: number | null;
  capacitor?: number | null;
  capacitor_capacity?: number | null;
}

interface DownstreamModule {
  type_name: string;
  online?: boolean;
  active?: boolean;
  power_draw?: number | null;
  placement?: Record<string, unknown> | null;
}

interface DownstreamModulesResponse {
  modules?: DownstreamModule[];
}

interface DownstreamShipStatsResponse {
  sections?: Array<{
    title: string;
    stats?: Array<{
      label: string;
      value: number | null;
      max: number | null;
      text: string;
    }>;
  }>;
}

interface DownstreamSectionsResponse {
  section_count?: number;
  interior_modules?: number;
  exterior_modules?: number;
  exterior_limit?: number | null;
  sections?: Array<{
    type_name: string;
    root?: boolean;
    load_t?: number | null;
    limit_t?: number | null;
    load_mark?: string;
    interior_modules?: number;
    exterior_modules?: number;
  }>;
}

interface DownstreamTemperatureResponse {
  internal?: number | null;
  external?: number | null;
  overheat_at?: number | null;
  state?: string | null;
}

interface DownstreamObjectivesResponse {
  completed?: number;
  total?: number;
  objectives?: Array<{
    key?: string;
    title: string;
    description?: string;
    completed?: boolean;
    tasks?: Array<{
      title: string;
      completed?: boolean;
      kind?: string;
      active?: boolean;
      progress?: string;
      value?: string;
      marker?: boolean;
    }>;
  }>;
}

interface DownstreamCargoItem {
  item_id: number | string;
  type_id?: number;
  type_name: string;
  quantity: number;
  unit: string;
  volume?: number;
  is_fuel?: boolean;
  container_id?: number | string;
}

interface DownstreamCargoResponse {
  containers?: Array<{
    container_id: number | string;
    capacity?: number;
    used?: number;
    free?: number;
    dedicated?: boolean;
  }>;
  items?: DownstreamCargoItem[];
}

interface DownstreamShowInfoResponse {
  item_id?: number | string | null;
  type_id?: number;
  title?: string;
  description?: string;
  properties?: Array<{
    name: string;
    value: number;
  }>;
}

interface DownstreamLandmark {
  ball_id?: number | string;
  distance?: number | null;
  kind?: string;
  name?: string;
  position?: unknown;
  owner?: unknown;
  owner_id?: unknown;
  pilot_id?: unknown;
}

interface DownstreamLandmarksResponse {
  solar_system_id?: number | string;
  solar_system_name?: string;
  count?: number;
  landmarks?: DownstreamLandmark[];
  untrusted?: string[];
}

interface DownstreamMapCelestial {
  item_id?: number | string;
  kind?: string;
  name?: string;
  warpable?: boolean;
  owner?: unknown;
  owner_id?: unknown;
  pilot_id?: unknown;
}

interface DownstreamMapInfoResponse {
  system_id?: number | string;
  title?: string;
  body?: Array<{ caption?: string; text?: string }>;
  header?: Array<{ caption?: string; text?: string }>;
  celestials?: DownstreamMapCelestial[];
}

interface DownstreamSite {
  site_id?: number | string;
  kind?: string;
  name?: string;
  distance?: number | null;
  position?: unknown;
  owner?: unknown;
  owner_id?: unknown;
  pilot_id?: unknown;
}

interface DownstreamSitesResponse {
  solar_system_id?: number | string;
  count?: number;
  sites?: DownstreamSite[];
}

interface DownstreamFacility {
  module_id: number | string;
  name?: string;
  online?: boolean;
  job?: unknown;
}

interface DownstreamIndustryResponse {
  modules?: DownstreamFacility[];
}

interface DownstreamQualifyingType {
  type_id: number;
  type_name: string;
}

interface DownstreamRecipeInput {
  index?: number;
  name?: string | null;
  per_run?: number | null;
  per_run_m3?: number | null;
  qualifying_types?: DownstreamQualifyingType[];
  traits?: string[];
  type_id?: number | null;
  unit?: string;
  you_have?: number;
}

interface DownstreamRecipeOutput {
  index?: number;
  name?: string | null;
  per_run?: number;
  type_id?: number | null;
  unit?: string;
}

interface DownstreamRecipe {
  recipe_id: number | string;
  name: string;
  kind?: string;
  run_seconds?: number;
  max_runs?: number;
  runs_covered?: number;
  inputs_per_run?: DownstreamRecipeInput[];
  outputs_per_run?: DownstreamRecipeOutput[];
}

interface DownstreamRecipesResponse {
  module_id?: number | string;
  recipes?: DownstreamRecipe[];
}

interface DownstreamPreviewOutput {
  type_id?: number | null;
  type_name?: string | null;
  name?: string | null;
  quantity?: number;
  unit?: string;
  yield?: number;
  skipped?: boolean;
  changes?: Array<{
    kind?: string;
    name?: string;
    change?: string | number;
    better?: boolean;
  }>;
}

interface DownstreamPreviewRecipeResponse {
  runs?: number;
  max_runs?: number;
  seconds?: number;
  outputs?: DownstreamPreviewOutput[];
  skipped_outputs?: string[];
}

interface DownstreamRockBand {
  property_id?: number;
  name: string;
  low: number;
  high: number;
}

interface DownstreamRockMaterial {
  material?: string;
  type_id?: number | null;
  type_name?: string | null;
  voxels?: number;
  share?: number;
  variant?: {
    variant_id?: number | string;
    properties?: DownstreamRockBand[];
    bands?: DownstreamRockBand[];
    property_bands?: DownstreamRockBand[];
    ruled_out?: number;
  } | null;
}

interface DownstreamRockAnalysisResponse {
  ball_id?: string | number;
  analyzed?: number;
  solid?: number;
  analyzed_share?: number;
  dwell_s?: number;
  snr?: number;
  lost?: boolean;
  materials?: DownstreamRockMaterial[];
}

interface NonFuelHolding {
  type_id?: number;
  type_name: string;
  quantity: number;
  volume_m3: number;
  has_volume: boolean;
  unit: string;
  item_ids: Array<number | string>;
}

interface ProducerInfo {
  recipe_id: number | string;
  recipe_name: string;
  kind: string;
  facility_name: string;
  facility_module_id: number | string;
  facility_online: boolean;
}

interface MissingInputEntry {
  name: string;
  type_id: number | null;
  required: number | null;
  have: number;
  unit: string;
  reason: string;
  producible: boolean;
  produced_by?: {
    recipe_id: number | string;
    recipe: string;
    facility: string;
    kind: string;
  };
}

const CELESTIAL_KIND_MAP: Readonly<Record<string, string>> = {
  sun: "star",
  star: "star",
  stellar_object: "star",
  planet: "planet",
  moon: "moon",
  "lagrange point": "lagrange_point",
  lagrange_point: "lagrange_point",
  stargate: "gate",
  "asteroid belt": "asteroid_belt",
  asteroid_belt: "asteroid_belt",
  asteroid_belt_cluster: "asteroid_belt_cluster",
  "asteroid belt cluster": "asteroid_belt_cluster",
  trojan: "trojan",
};

const EXCLUDED_SCAN_KIND_PATTERN =
  /\b(structure|station|dock|docking|port|refuge|cairn|smart|turret|storage|network|node|beacon|ship|vessel|assembly|creation|deployable|relay|player|citadel|outpost|pod|shell)\b/i;

function matchesExcludedScanKind(kind: string | undefined): boolean {
  if (!kind) return false;
  return EXCLUDED_SCAN_KIND_PATTERN.test(kind.replace(/[_-]+/g, " "));
}

function normalizeCelestialKind(kind: string | undefined): string | null {
  if (!kind) return null;
  const normalized = kind.trim().toLowerCase();
  if (matchesExcludedScanKind(normalized)) {
    return null;
  }
  return CELESTIAL_KIND_MAP[normalized] ?? null;
}

function isExcludedScanEntity(entity: {
  kind?: string;
  owner?: unknown;
  owner_id?: unknown;
  pilot_id?: unknown;
}): boolean {
  if (
    entity.owner !== undefined &&
    entity.owner !== null &&
    entity.owner !== ""
  ) {
    return true;
  }
  if (
    entity.owner_id !== undefined &&
    entity.owner_id !== null &&
    entity.owner_id !== 0
  ) {
    return true;
  }
  if (
    entity.pilot_id !== undefined &&
    entity.pilot_id !== null &&
    entity.pilot_id !== 0
  ) {
    return true;
  }
  if (matchesExcludedScanKind(entity.kind)) {
    return true;
  }
  return false;
}

function metersToKm(meters: number | null | undefined): number | null {
  if (typeof meters !== "number" || !Number.isFinite(meters)) {
    return null;
  }
  return Math.round((meters / 1000) * 1000) / 1000;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await fn(items[current], current);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

function inferModuleSlot(
  placement: Record<string, unknown> | null | undefined,
): "exterior" | "interior" | "unknown" {
  if (!placement || typeof placement !== "object") {
    return "unknown";
  }
  if ("facing" in placement || "port" in placement) {
    return "exterior";
  }
  if ("rotation" in placement) {
    return "interior";
  }
  return "unknown";
}

function computeHullPercent(
  hullHp: number | null | undefined,
  hullDamage: number | null | undefined,
): number | null {
  if (typeof hullHp === "number" && hullHp > 0) {
    const damage = typeof hullDamage === "number" ? hullDamage : 0;
    const pct = ((hullHp - damage) / hullHp) * 100;
    return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
  }
  if (hullHp === 0) {
    return 0;
  }
  return null;
}

function extractFacilities(
  res: DownstreamIndustryResponse | null | undefined,
): DownstreamFacility[] {
  if (!res || !Array.isArray(res.modules)) return [];
  return res.modules;
}

function extractRecipes(
  res: DownstreamRecipesResponse | null | undefined,
): DownstreamRecipe[] {
  if (!res || !Array.isArray(res.recipes)) return [];
  return res.recipes;
}

function getFacilityName(fac: DownstreamFacility): string {
  return fac.name || `Facility ${fac.module_id}`;
}

function parseRockBallId(raw: string): number | string {
  const big = BigInt(raw);
  if (big <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(raw);
  }
  return raw;
}

function isTerminalOrConnectionError(err: unknown): boolean {
  return (
    err instanceof BridgeError &&
    (err.code === "api_disabled" ||
      err.code === "permission_denied" ||
      err.code === "not_connected")
  );
}

export class GhostProtocolBridge implements Bridge {
  private readonly downstream: DownstreamCaller;
  private connected = false;
  private terminalError: BridgeError | null = null;

  constructor(downstream?: DownstreamCaller) {
    this.downstream = downstream ?? new DownstreamClient();
  }

  async connect(): Promise<void> {
    if (this.terminalError) {
      throw this.terminalError;
    }
    try {
      await this.downstream.connect();
      this.connected = true;
    } catch (e) {
      const mapped = mapDownstreamError(e);
      if (mapped.code === "permission_denied" || mapped.code === "api_disabled") {
        this.terminalError = mapped;
      }
      this.connected = false;
      throw mapped;
    }
  }

  async close(): Promise<void> {
    this.connected = false;
    await this.downstream.close?.();
  }

  async capabilities(): Promise<string[]> {
    return [
      "ship_state",
      "system_scan",
      "inventory",
      "schemas",
      "objectives",
      "analyze",
      "plan_craft",
    ];
  }

  private async callDownstream<T>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    assertAllowedDownstreamTool(name);
    if (this.terminalError) {
      if (isPipeClosedError(this.terminalError)) {
        this.terminalError = null;
      } else {
        throw this.terminalError;
      }
    }
    if (!this.connected) {
      throw new BridgeError(
        "not_connected",
        "Bridge is not connected to the game client.",
      );
    }
    try {
      return await this.downstream.callTool<T>(name, args);
    } catch (e) {
      const mapped = mapDownstreamError(e);
      if (mapped.code === "api_disabled") {
        this.terminalError = mapped;
        this.connected = false;
        throw mapped;
      }
      // If a custom/non-DownstreamClient caller dropped the pipe, clear latch,
      // reconnect once, and retry this read-only call once.
      if (isPipeClosedError(e) && !(this.downstream instanceof DownstreamClient)) {
        this.connected = false;
        await this.downstream.close?.();
        await this.connect();
        return await this.downstream.callTool<T>(name, args);
      }
      throw mapped;
    }
  }

  private async getShipState() {
    const [vitals, modulesRes, statsRes, sectionsRes, tempRes] =
      await Promise.all([
        this.callDownstream<DownstreamVitals>("get_vitals"),
        this.callDownstream<DownstreamModulesResponse>("list_modules"),
        this.callDownstream<DownstreamShipStatsResponse>("get_ship_stats"),
        this.callDownstream<DownstreamSectionsResponse>("list_sections"),
        this.callDownstream<DownstreamTemperatureResponse>("get_temperature"),
      ]);

    const rawModules = modulesRes.modules ?? [];
    const modules = rawModules.map((m) => ({
      name: m.type_name,
      slot: inferModuleSlot(m.placement),
      powered: Boolean(m.online),
      power_draw: typeof m.power_draw === "number" ? m.power_draw : 0,
      active: Boolean(m.active),
    }));

    const shieldModule = rawModules.find(
      (m) =>
        typeof m.type_name === "string" &&
        m.type_name.toLowerCase().includes("displacement shield"),
    );
    const shieldFitted = Boolean(shieldModule);
    const shieldActive = Boolean(
      shieldModule && (shieldModule.active || shieldModule.online),
    );
    const fuelHoursRemaining =
      shieldFitted &&
      shieldActive &&
      typeof vitals.fuel_minutes_left === "number"
        ? Math.round((vitals.fuel_minutes_left / 60) * 10) / 10
        : null;

    const payload = {
      hull_percent: computeHullPercent(vitals.hull_hp, vitals.hull_damage),
      fuel: {
        current: vitals.fuel ?? 0,
        capacity: vitals.fuel_capacity ?? 0,
        burn_rate_per_min: vitals.fuel_burn_per_minute ?? null,
        estimated_minutes_remaining: vitals.fuel_minutes_left ?? null,
      },
      cargo: {
        used_m3: vitals.cargo_used ?? 0,
        capacity_m3: vitals.cargo_capacity ?? 0,
      },
      modules,
      displacement_shield: {
        fitted: shieldFitted,
        active: shieldActive,
        fuel_hours_remaining: fuelHoursRemaining,
      },
      power: {
        load: vitals.power_load ?? 0,
        output: vitals.power_output ?? 0,
        capacitor: vitals.capacitor ?? 0,
        capacitor_capacity: vitals.capacitor_capacity ?? 0,
      },
      temperature: {
        internal_k: tempRes.internal ?? null,
        external_k: tempRes.external ?? null,
        overheat_at_k: tempRes.overheat_at ?? null,
        state: tempRes.state ?? null,
      },
      sections: {
        count: sectionsRes.section_count ?? (sectionsRes.sections?.length ?? 0),
        interior_modules: sectionsRes.interior_modules ?? 0,
        exterior_modules: sectionsRes.exterior_modules ?? 0,
        exterior_limit: sectionsRes.exterior_limit ?? null,
        items: (sectionsRes.sections ?? []).map((s) => ({
          type: s.type_name,
          root: Boolean(s.root),
          load_t: s.load_t ?? null,
          limit_t: s.limit_t ?? null,
          load_mark: s.load_mark ?? "",
          interior_modules: s.interior_modules ?? 0,
          exterior_modules: s.exterior_modules ?? 0,
        })),
      },
      stats: (statsRes.sections ?? []).map((sec) => ({
        title: sec.title,
        stats: (sec.stats ?? []).map((row) => ({
          label: row.label,
          value: row.value,
          max: row.max,
          text: row.text,
        })),
      })),
    };

    return stripForbiddenFields(payload);
  }

  private async getInventory(params?: Record<string, unknown>) {
    const cargo = await this.callDownstream<DownstreamCargoResponse>("list_cargo");
    const rawItems = cargo.items ?? [];
    const truncated = rawItems.length > INVENTORY_PROPERTY_FANOUT_CAP;
    const toEnrich = rawItems.slice(0, INVENTORY_PROPERTY_FANOUT_CAP);

    const enrichedInfos = await mapWithConcurrency(
      toEnrich,
      10,
      async (item) =>
        this.callDownstream<DownstreamShowInfoResponse>("show_info", {
          item_id: item.item_id,
        }),
    );

    let items = rawItems.map((item, idx) => {
      const info = idx < enrichedInfos.length ? enrichedInfos[idx] : undefined;
      return {
        name: item.type_name,
        quantity: item.quantity,
        unit: item.unit,
        ...(typeof item.volume === "number" ? { volume_m3: item.volume } : {}),
        ...(typeof item.is_fuel === "boolean" ? { is_fuel: item.is_fuel } : {}),
        properties: (info?.properties ?? []).map((prop) => ({
          name: prop.name,
          value_per_unit: prop.value,
        })),
      };
    });

    const propertyFilter =
      typeof params?.property_filter === "string" && params.property_filter
        ? params.property_filter.toLowerCase()
        : null;
    if (propertyFilter) {
      items = items.filter((item) =>
        item.properties.some((p) => p.name.toLowerCase() === propertyFilter),
      );
    }

    return stripForbiddenFields({
      items,
      truncated,
    });
  }

  private async getSystemScan(params?: Record<string, unknown>) {
    const includeSites = params?.include_sites !== false;

    const [landmarksRes, mapInfoRes, sitesRes] = await Promise.all([
      this.callDownstream<DownstreamLandmarksResponse>("list_landmarks"),
      this.callDownstream<DownstreamMapInfoResponse>("get_map_info"),
      includeSites
        ? this.callDownstream<DownstreamSitesResponse>("list_sites")
        : Promise.resolve<DownstreamSitesResponse | null>(null),
    ]);

    const systemId =
      landmarksRes.solar_system_name ||
      mapInfoRes.title ||
      (landmarksRes.solar_system_id !== undefined
        ? String(landmarksRes.solar_system_id)
        : mapInfoRes.system_id !== undefined
          ? String(mapInfoRes.system_id)
          : "");

    const bodies: Array<{
      type: string;
      name: string;
      distance_km: number | null;
    }> = [];
    const seenBodyKeys = new Set<string>();

    for (const lm of landmarksRes.landmarks ?? []) {
      if (isExcludedScanEntity(lm)) continue;
      const bodyType = normalizeCelestialKind(lm.kind);
      if (!bodyType) continue;
      const name = typeof lm.name === "string" ? lm.name : "";
      bodies.push({
        type: bodyType,
        name,
        distance_km: metersToKm(lm.distance),
      });
      if (name) {
        seenBodyKeys.add(`${bodyType}:${name.toLowerCase()}`);
      }
    }

    const mapSiteNameById = new Map<string, string>();
    const mapNamedSites: Array<{
      id: string | null;
      kind: string;
      name: string;
    }> = [];

    for (const cel of mapInfoRes.celestials ?? []) {
      if (isExcludedScanEntity(cel)) continue;
      const rawKind = (cel.kind ?? "").trim().toLowerCase();
      const name = typeof cel.name === "string" ? cel.name : "";

      if (rawKind === "dungeon" || rawKind === "site") {
        const idStr =
          cel.item_id !== undefined && cel.item_id !== null
            ? String(cel.item_id)
            : null;
        if (idStr && name) {
          mapSiteNameById.set(idStr, name);
        }
        if (rawKind === "site") {
          mapNamedSites.push({ id: idStr, kind: rawKind, name });
        }
        continue;
      }

      const bodyType = normalizeCelestialKind(cel.kind);
      if (!bodyType) continue;

      const dedupeKey = name ? `${bodyType}:${name.toLowerCase()}` : "";
      if (dedupeKey && seenBodyKeys.has(dedupeKey)) {
        continue;
      }
      if (bodyType === "gate" && bodies.some((b) => b.type === "gate")) {
        continue;
      }

      bodies.push({
        type: bodyType,
        name,
        distance_km: null,
      });
      if (dedupeKey) {
        seenBodyKeys.add(dedupeKey);
      }
    }

    const sites: Array<{
      type: "site";
      kind: string;
      name: string;
      distance_km: number | null;
    }> = [];

    if (includeSites) {
      const seenSiteIds = new Set<string>();
      for (const site of sitesRes?.sites ?? []) {
        if (isExcludedScanEntity(site)) continue;
        const idStr =
          site.site_id !== undefined && site.site_id !== null
            ? String(site.site_id)
            : null;
        if (idStr) seenSiteIds.add(idStr);
        const kind = typeof site.kind === "string" ? site.kind : "site";
        const name =
          (idStr ? mapSiteNameById.get(idStr) : undefined) ??
          (typeof site.name === "string" && site.name ? site.name : kind);
        sites.push({
          type: "site",
          kind,
          name,
          distance_km: metersToKm(site.distance),
        });
      }

      for (const mapSite of mapNamedSites) {
        if (mapSite.id && seenSiteIds.has(mapSite.id)) continue;
        sites.push({
          type: "site",
          kind: mapSite.kind,
          name: mapSite.name || mapSite.kind,
          distance_km: null,
        });
      }
    }

    const systemInfo = [
      ...(mapInfoRes.header ?? []),
      ...(mapInfoRes.body ?? []),
    ]
      .filter((entry) => typeof entry.text === "string" && entry.text.length > 0)
      .map((entry) => ({
        ...(entry.caption ? { label: entry.caption } : {}),
        value: entry.text as string,
      }));

    return stripForbiddenFields({
      system_id: systemId,
      bodies,
      sites,
      ...(systemInfo.length > 0 ? { system_info: systemInfo } : {}),
    });
  }

  private async getSchemas(params?: Record<string, unknown>) {
    const targetQuery =
      typeof params?.target === "string" && params.target.trim()
        ? params.target.trim().toLowerCase()
        : null;
    const maxMissing =
      typeof params?.max_missing === "number" &&
      Number.isFinite(params.max_missing) &&
      params.max_missing >= 0
        ? Math.floor(params.max_missing)
        : 0;

    const [industryRes, cargoRes] = await Promise.all([
      this.callDownstream<DownstreamIndustryResponse>("list_industry"),
      this.callDownstream<DownstreamCargoResponse>("list_cargo"),
    ]);

    // Strictly exclude all is_fuel stacks — fuel is never planned as an ingredient.
    const nonFuelByTypeId = new Map<number, NonFuelHolding>();
    const nonFuelByName = new Map<string, NonFuelHolding>();

    for (const item of cargoRes.items ?? []) {
      if (item.is_fuel === true) continue;
      const qty = typeof item.quantity === "number" ? item.quantity : 0;
      const resolvedVol = resolveCargoStackVolumeM3(item);
      const vol = resolvedVol ?? 0;
      const hasVol = resolvedVol !== null;

      if (typeof item.type_id === "number") {
        const existing = nonFuelByTypeId.get(item.type_id);
        if (existing) {
          existing.quantity += qty;
          existing.volume_m3 += vol;
          existing.has_volume = existing.has_volume && hasVol;
          existing.item_ids.push(item.item_id);
        } else {
          nonFuelByTypeId.set(item.type_id, {
            type_id: item.type_id,
            type_name: item.type_name,
            quantity: qty,
            volume_m3: vol,
            has_volume: hasVol,
            unit: item.unit,
            item_ids: [item.item_id],
          });
        }
      }

      const nameKey = (item.type_name ?? "").trim().toLowerCase();
      if (nameKey) {
        const existing = nonFuelByName.get(nameKey);
        if (existing) {
          existing.quantity += qty;
          existing.volume_m3 += vol;
          existing.has_volume = existing.has_volume && hasVol;
          existing.item_ids.push(item.item_id);
        } else {
          nonFuelByName.set(nameKey, {
            type_id: item.type_id,
            type_name: item.type_name,
            quantity: qty,
            volume_m3: vol,
            has_volume: hasVol,
            unit: item.unit,
            item_ids: [item.item_id],
          });
        }
      }
    }

    const facilities = extractFacilities(industryRes);
    const facilityRecipes = await mapWithConcurrency(
      facilities,
      5,
      async (facility) => {
        const res = await this.callDownstream<DownstreamRecipesResponse>(
          "list_recipes",
          {
            module_id: facility.module_id,
            only_runnable: false,
          },
        );
        return { facility, recipes: extractRecipes(res) };
      },
    );

    // Index all producible outputs across every facility (for 1-level multi-step chains).
    const producersByTypeId = new Map<number, ProducerInfo[]>();
    const producersByName = new Map<string, ProducerInfo[]>();

    for (const { facility, recipes } of facilityRecipes) {
      const facilityName = getFacilityName(facility);
      const facilityOnline = facility.online !== false;
      for (const recipe of recipes) {
        const outputs = Array.isArray(recipe.outputs_per_run)
          ? recipe.outputs_per_run
          : [];
        const info: ProducerInfo = {
          recipe_id: recipe.recipe_id,
          recipe_name: recipe.name,
          kind: recipe.kind ?? "print",
          facility_name: facilityName,
          facility_module_id: facility.module_id,
          facility_online: facilityOnline,
        };
        for (const out of outputs) {
          if (typeof out.type_id === "number") {
            const list = producersByTypeId.get(out.type_id) ?? [];
            list.push(info);
            producersByTypeId.set(out.type_id, list);
          }
          const outName = (out.name ?? "").trim().toLowerCase();
          if (outName) {
            const list = producersByName.get(outName) ?? [];
            list.push(info);
            producersByName.set(outName, list);
          }
        }
      }
    }

    const findProducer = (
      currentRecipeId: number | string,
      typeId: number | null,
      name: string | null,
      qualifyingTypes?: DownstreamQualifyingType[],
    ): ProducerInfo | undefined => {
      const pick = (list: ProducerInfo[] | undefined) => {
        if (!list) return undefined;
        const candidates = list.filter(
          (p) => String(p.recipe_id) !== String(currentRecipeId),
        );
        return (
          candidates.find((p) => p.facility_online) ?? candidates[0]
        );
      };

      if (typeId !== null) {
        const match = pick(producersByTypeId.get(typeId));
        if (match) return match;
      }
      if (name) {
        const match = pick(producersByName.get(name.trim().toLowerCase()));
        if (match) return match;
      }
      if (Array.isArray(qualifyingTypes)) {
        for (const qt of qualifyingTypes) {
          const match =
            pick(producersByTypeId.get(qt.type_id)) ??
            pick(producersByName.get(qt.type_name.trim().toLowerCase()));
          if (match) return match;
        }
      }
      return undefined;
    };

    const matchesTargetStatic = (recipe: DownstreamRecipe): boolean => {
      if (!targetQuery) return true;
      if ((recipe.name ?? "").toLowerCase().includes(targetQuery)) return true;
      const outputs = Array.isArray(recipe.outputs_per_run)
        ? recipe.outputs_per_run
        : [];
      for (const out of outputs) {
        const outName = (out.name ?? "").toLowerCase();
        if (outName.includes(targetQuery)) return true;
      }
      return false;
    };

    interface EvaluatedSchema {
      recipe_id: number | string;
      name: string;
      kind: string;
      facility: string;
      facility_online: boolean;
      run_seconds: number | null;
      outputs: Array<{
        name: string;
        type_id: number | null;
        per_run: number | null;
        unit: string;
      }>;
      missing: MissingInputEntry[];
      matched_non_fuel_item_ids: Array<number | string>;
      staticTargetMatch: boolean;
      facility_module_id: number | string;
      preview?: Record<string, unknown>;
      preview_reason?: string;
    }

    const evaluated: EvaluatedSchema[] = [];

    for (const { facility, recipes } of facilityRecipes) {
      const facilityName = getFacilityName(facility);
      const facilityOnline = facility.online !== false;

      for (const recipe of recipes) {
        const inputs = Array.isArray(recipe.inputs_per_run)
          ? recipe.inputs_per_run
          : [];
        const outputs = (
          Array.isArray(recipe.outputs_per_run) ? recipe.outputs_per_run : []
        ).map((out) => ({
          name:
            out.name ??
            (out.type_id != null ? `type:${out.type_id}` : "unknown"),
          type_id: typeof out.type_id === "number" ? out.type_id : null,
          per_run: typeof out.per_run === "number" ? out.per_run : null,
          unit: out.unit ?? "units",
        }));

        const missing: MissingInputEntry[] = [];
        const matchedItemIdSet = new Set<number | string>();

        for (const rawInput of inputs) {
          if (!rawInput || typeof rawInput !== "object") {
            missing.push({
              name: "unknown_input",
              type_id: null,
              required: null,
              have: 0,
              unit: "units",
              reason: "Unknown or malformed recipe input shape.",
              producible: false,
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
                : "trait_material");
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

          const recordMissing = (
            required: number | null,
            have: number,
            missingUnit: string,
            reason: string,
          ) => {
            const producer = findProducer(
              recipe.recipe_id,
              inputTypeId,
              rawInput.name ?? null,
              rawInput.qualifying_types,
            );
            missing.push({
              name: inputName,
              type_id: inputTypeId,
              required,
              have,
              unit: missingUnit,
              reason,
              producible: Boolean(producer),
              ...(producer
                ? {
                    produced_by: {
                      recipe_id: producer.recipe_id,
                      recipe: producer.recipe_name,
                      facility: producer.facility_name,
                      kind: producer.kind,
                    },
                  }
                : {}),
            });
          };

          // Volume-based inputs (per_run_m3): resolve from non-fuel cargo volume/density
          // for exact type_id or qualifying_types; otherwise treat as missing with reason.
          if (perRunM3 !== null) {
            if (inputTypeId !== null) {
              const holding = nonFuelByTypeId.get(inputTypeId);
              if (holding && holding.has_volume && holding.volume_m3 >= perRunM3) {
                for (const id of holding.item_ids) matchedItemIdSet.add(id);
                continue;
              }
              recordMissing(
                perRunM3,
                holding && holding.has_volume ? holding.volume_m3 : 0,
                "m3",
                "Volume-based input (per_run_m3) is density-dependent and not satisfied by non-fuel cargo.",
              );
              continue;
            }
            const volQTypes = Array.isArray(rawInput.qualifying_types)
              ? rawInput.qualifying_types.filter(
                  (qt): qt is DownstreamQualifyingType =>
                    Boolean(qt) &&
                    typeof qt.type_id === "number" &&
                    typeof qt.type_name === "string",
                )
              : [];
            if (volQTypes.length > 0) {
              const sufficient = volQTypes
                .map((qt) => nonFuelByTypeId.get(qt.type_id))
                .filter(
                  (h): h is NonNullable<typeof h> =>
                    Boolean(h && h.has_volume && h.volume_m3 >= perRunM3),
                )
                .sort((a, b) => a.volume_m3 - b.volume_m3);
              if (sufficient.length > 0) {
                for (const id of sufficient[0].item_ids) matchedItemIdSet.add(id);
                continue;
              }
              const bestVol = volQTypes
                .map((qt) => nonFuelByTypeId.get(qt.type_id))
                .filter((h): h is NonNullable<typeof h> => Boolean(h && h.has_volume))
                .reduce((best, h) => Math.max(best, h.volume_m3), 0);
              recordMissing(
                perRunM3,
                bestVol,
                "m3",
                bestVol > 0
                  ? `No non-fuel qualifying material meets ${perRunM3} m3 (best: ${bestVol} m3).`
                  : "Volume-based trait input (per_run_m3) cannot be resolved without density-matched material.",
              );
              continue;
            }
            recordMissing(
              perRunM3,
              0,
              "m3",
              "Volume-based trait input (per_run_m3) cannot be resolved without density-matched material.",
            );
            continue;
          }

          // Trait-based input (type_id is null, uses qualifying_types).
          if (inputTypeId === null) {
            const qTypes = Array.isArray(rawInput.qualifying_types)
              ? rawInput.qualifying_types.filter(
                  (qt): qt is DownstreamQualifyingType =>
                    Boolean(qt) &&
                    typeof qt.type_id === "number" &&
                    typeof qt.type_name === "string",
                )
              : [];
            if (qTypes.length === 0 || perRun === null) {
              recordMissing(
                perRun,
                0,
                unit,
                "Trait-based or unknown input shape without resolvable qualifying_types or per_run quantity.",
              );
              continue;
            }

            let bestHolding: NonFuelHolding | undefined;
            for (const qt of qTypes) {
              const h = nonFuelByTypeId.get(qt.type_id);
              if (h && (!bestHolding || h.quantity > bestHolding.quantity)) {
                bestHolding = h;
              }
            }

            if (bestHolding && bestHolding.quantity >= perRun) {
              for (const id of bestHolding.item_ids) matchedItemIdSet.add(id);
            } else {
              recordMissing(
                perRun,
                bestHolding?.quantity ?? 0,
                unit,
                `No non-fuel qualifying material meets ${perRun} ${unit}.`,
              );
            }
            continue;
          }

          // Standard typed input.
          if (perRun === null) {
            recordMissing(
              null,
              0,
              unit,
              "Unknown input shape: missing positive per_run requirement.",
            );
            continue;
          }

          const holding =
            nonFuelByTypeId.get(inputTypeId) ??
            (rawInput.name
              ? nonFuelByName.get(rawInput.name.trim().toLowerCase())
              : undefined);
          const haveQty = holding?.quantity ?? 0;

          if (holding && haveQty >= perRun) {
            for (const id of holding.item_ids) matchedItemIdSet.add(id);
          } else {
            recordMissing(
              perRun,
              haveQty,
              unit,
              haveQty > 0
                ? `Short by ${Math.round((perRun - haveQty) * 1000) / 1000} ${unit} (excluding fuel).`
                : "Not in non-fuel cargo.",
            );
          }
        }

        evaluated.push({
          recipe_id: recipe.recipe_id,
          name: recipe.name,
          kind: recipe.kind ?? "print",
          facility: facilityName,
          facility_online: facilityOnline,
          run_seconds:
            typeof recipe.run_seconds === "number" ? recipe.run_seconds : null,
          outputs,
          missing,
          matched_non_fuel_item_ids: [...matchedItemIdSet],
          staticTargetMatch: matchesTargetStatic(recipe),
          facility_module_id: facility.module_id,
        });
      }
    }

    // Preview craftable candidates (either matching target, or all craftable when checking property targets).
    const anyStaticMatch = targetQuery
      ? evaluated.some((e) => e.staticTargetMatch)
      : true;

    const previewCandidates = evaluated.filter(
      (e) =>
        e.missing.length === 0 &&
        e.facility_online &&
        (e.staticTargetMatch || (targetQuery !== null && !anyStaticMatch)),
    );

    await mapWithConcurrency(previewCandidates, 5, async (entry) => {
      try {
        const preview =
          await this.callDownstream<DownstreamPreviewRecipeResponse>(
            "preview_recipe",
            {
              module_id: entry.facility_module_id,
              recipe_id: entry.recipe_id,
              item_ids: entry.matched_non_fuel_item_ids,
            },
          );
        entry.preview = {
          runs: preview.runs ?? null,
          max_runs: preview.max_runs ?? null,
          seconds: preview.seconds ?? null,
          outputs: (preview.outputs ?? []).map((o) => ({
            name:
              o.type_name ??
              o.name ??
              (o.type_id != null ? `type:${o.type_id}` : "unknown"),
            type_id: typeof o.type_id === "number" ? o.type_id : null,
            quantity: o.quantity ?? 0,
            ...(o.unit !== undefined ? { unit: o.unit } : {}),
            ...(o.yield !== undefined ? { yield: o.yield } : {}),
            ...(o.skipped !== undefined ? { skipped: Boolean(o.skipped) } : {}),
            ...(Array.isArray(o.changes) ? { changes: o.changes } : {}),
          })),
          ...(Array.isArray(preview.skipped_outputs)
            ? { skipped_outputs: preview.skipped_outputs }
            : {}),
        };
      } catch (e) {
        if (isTerminalOrConnectionError(e)) {
          throw e;
        }
        entry.preview_reason = e instanceof Error ? e.message : String(e);
      }
    });

    const matchesTargetFinal = (entry: EvaluatedSchema): boolean => {
      if (!targetQuery) return true;
      if (entry.staticTargetMatch) return true;
      const previewOutputs = entry.preview?.outputs as
        | Array<{
            name?: string;
            changes?: Array<{ name?: string }>;
          }>
        | undefined;
      if (Array.isArray(previewOutputs)) {
        for (const out of previewOutputs) {
          if ((out.name ?? "").toLowerCase().includes(targetQuery)) return true;
          if (
            Array.isArray(out.changes) &&
            out.changes.some((c) =>
              (c.name ?? "").toLowerCase().includes(targetQuery),
            )
          ) {
            return true;
          }
        }
      }
      return false;
    };

    const formatSchema = (entry: EvaluatedSchema) => ({
      recipe_id: entry.recipe_id,
      name: entry.name,
      kind: entry.kind,
      facility: entry.facility,
      facility_online: entry.facility_online,
      run_seconds: entry.run_seconds,
      outputs: entry.outputs,
      missing: entry.missing,
      ...(entry.preview ? { preview: entry.preview } : {}),
      ...(entry.preview_reason ? { preview_reason: entry.preview_reason } : {}),
    });

    const filtered = evaluated.filter(matchesTargetFinal);

    const craftable = filtered
      .filter((e) => e.missing.length === 0)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(formatSchema);

    const nearMiss = filtered
      .filter((e) => e.missing.length > 0 && e.missing.length <= maxMissing)
      .sort((a, b) => {
        if (a.missing.length !== b.missing.length) {
          return a.missing.length - b.missing.length;
        }
        const aProducible = a.missing.filter((m) => m.producible).length;
        const bProducible = b.missing.filter((m) => m.producible).length;
        if (aProducible !== bProducible) {
          return bProducible - aProducible;
        }
        return a.name.localeCompare(b.name);
      })
      .map(formatSchema);

function summarizeFacilityJob(rawJob: unknown): Record<string, unknown> | null {
  if (!rawJob || typeof rawJob !== "object" || Array.isArray(rawJob)) {
    return null;
  }
  const j = rawJob as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof j.job_id === "number" || typeof j.job_id === "string") out.job_id = j.job_id;
  if (typeof j.recipe === "string") out.recipe = j.recipe;
  if (typeof j.recipe_id === "number" || typeof j.recipe_id === "string") out.recipe_id = j.recipe_id;
  if (typeof j.state === "string") out.state = j.state;
  else if (typeof j.status === "string") out.state = j.status;
  if (typeof j.runs === "number") out.runs = j.runs;
  if (typeof j.runs_done === "number") out.runs_done = j.runs_done;
  if (typeof j.runs_produced === "number") out.runs_produced = j.runs_produced;
  if (typeof j.seconds_left === "number") out.seconds_left = j.seconds_left;
  else if (typeof j.remaining_seconds === "number") out.seconds_left = j.remaining_seconds;
  return out;
}

function summarizeIndustryFacilities(facilities: DownstreamFacility[]) {
  return facilities.map((f) => ({
    name: getFacilityName(f),
    online: f.online !== false,
    job: summarizeFacilityJob(f.job),
  }));
}

    return stripForbiddenFields({
      craftable,
      near_miss: nearMiss,
      facilities: summarizeIndustryFacilities(facilities),
    });
  }

  private async analyzeMaterial(params?: Record<string, unknown>) {
    const rawTarget =
      typeof params?.target === "string" ? params.target.trim() : "";
    if (!rawTarget) {
      throw new BridgeError(
        "capability_unavailable",
        "analyze_material requires a non-empty target.",
      );
    }

    // Mode 1: Rock by numeric target/ball id.
    if (/^\d+$/.test(rawTarget)) {
      const rock = await this.callDownstream<DownstreamRockAnalysisResponse>(
        "get_rock_analysis",
        { ball_id: parseRockBallId(rawTarget) },
      );

      const analyzed = typeof rock.analyzed === "number" ? rock.analyzed : 0;
      const materials = Array.isArray(rock.materials) ? rock.materials : [];
      const isUnscanned = analyzed === 0 || Boolean(rock.lost);

      if (isUnscanned) {
        return stripForbiddenFields({
          mode: "rock",
          target: rawTarget,
          scanned: false,
          analyzed,
          solid: typeof rock.solid === "number" ? rock.solid : null,
          analyzed_share:
            typeof rock.analyzed_share === "number" ? rock.analyzed_share : 0,
          dwell_s: typeof rock.dwell_s === "number" ? rock.dwell_s : 0,
          snr: typeof rock.snr === "number" ? rock.snr : 0,
          lost: Boolean(rock.lost),
          composition: [],
          yields: null,
          uncertainty_note: rock.lost
            ? "Rock analysis was lost by the server. Rescan with a Material Analyzer beam; no values fabricated."
            : "Rock is unscanned (analyzed: 0). Hold a Material Analyzer beam on the rock to measure composition; no values fabricated.",
        });
      }

      const composition = materials.map((mat) => {
        const rawBands =
          mat.variant?.properties ??
          mat.variant?.bands ??
          mat.variant?.property_bands ??
          [];
        const propertyBands = rawBands.map((b) => ({
          ...(b.property_id !== undefined ? { property_id: b.property_id } : {}),
          name: b.name,
          low: b.low,
          high: b.high,
        }));

        return {
          material: mat.material ?? mat.type_name ?? "unknown",
          ...(mat.type_id !== undefined ? { type_id: mat.type_id } : {}),
          ...(mat.type_name !== undefined ? { type_name: mat.type_name } : {}),
          voxels: typeof mat.voxels === "number" ? mat.voxels : null,
          share: typeof mat.share === "number" ? mat.share : null,
          ...(mat.variant
            ? {
                variant: {
                  ...(mat.variant.variant_id !== undefined
                    ? { variant_id: mat.variant.variant_id }
                    : {}),
                  property_bands: propertyBands,
                  ...(typeof mat.variant.ruled_out === "number"
                    ? { ruled_out: mat.variant.ruled_out }
                    : {}),
                },
              }
            : {}),
        };
      });

      return stripForbiddenFields({
        mode: "rock",
        target: rawTarget,
        scanned: true,
        analyzed,
        solid: typeof rock.solid === "number" ? rock.solid : null,
        analyzed_share:
          typeof rock.analyzed_share === "number" ? rock.analyzed_share : null,
        dwell_s: typeof rock.dwell_s === "number" ? rock.dwell_s : null,
        snr: typeof rock.snr === "number" ? rock.snr : null,
        lost: false,
        composition,
        yields: null,
        uncertainty_note:
          "Property bands (low/high) are SNR-bounded estimates from the Material Analyzer, never exact true values. Mining yields cannot be predicted until ore stacks are in cargo and previewed in a Processor.",
      });
    }

    // Mode 2: Hold item by name.
    const cargo = await this.callDownstream<DownstreamCargoResponse>("list_cargo");
    const targetLower = rawTarget.toLowerCase();
    const cargoItems = cargo.items ?? [];
    const matched =
      cargoItems.find(
        (item) => (item.type_name ?? "").toLowerCase() === targetLower,
      ) ??
      cargoItems.find((item) =>
        (item.type_name ?? "").toLowerCase().includes(targetLower),
      );

    if (!matched) {
      throw new BridgeError(
        "capability_unavailable",
        `Hold item "${rawTarget}" not found in cargo.`,
      );
    }

    const info = await this.callDownstream<DownstreamShowInfoResponse>(
      "show_info",
      { item_id: matched.item_id },
    );
    const properties = (info.properties ?? []).map((p) => ({
      name: p.name,
      value_per_unit: p.value,
    }));

    let yields: Record<string, unknown> | null = null;
    let reason: string | null = null;

    if (matched.is_fuel === true) {
      reason = "Fuel stacks are excluded from refining yield plans.";
    } else {
      const industryRes =
        await this.callDownstream<DownstreamIndustryResponse>("list_industry");
      const facilities = extractFacilities(industryRes);
      const processors = facilities.filter((fac) =>
        /processor|refin/i.test(getFacilityName(fac)),
      );
      const onlineProcessors = processors.filter((fac) => fac.online === true);

      if (onlineProcessors.length === 0) {
        reason =
          processors.length > 0
            ? "Processor is offline; cannot preview refining yields."
            : "No online Processor facility available to preview refining yields.";
      } else {
        let matchedRecipe: {
          facility: DownstreamFacility;
          recipe: DownstreamRecipe;
        } | null = null;

        for (const proc of onlineProcessors) {
          const recipesRes =
            await this.callDownstream<DownstreamRecipesResponse>(
              "list_recipes",
              { module_id: proc.module_id, only_runnable: false },
            );
          const recipes = extractRecipes(recipesRes);
          const refineRecipe = recipes.find((r) => {
            if (r.kind && r.kind.toLowerCase() !== "refine") return false;
            const inputs = Array.isArray(r.inputs_per_run)
              ? r.inputs_per_run
              : [];
            return inputs.some((inp) => {
              if (!inp) return false;
              if (
                typeof matched.type_id === "number" &&
                inp.type_id === matched.type_id
              ) {
                return true;
              }
              if (
                inp.type_id == null &&
                typeof matched.type_id === "number" &&
                Array.isArray(inp.qualifying_types) &&
                inp.qualifying_types.some(
                  (qt) => qt.type_id === matched.type_id,
                )
              ) {
                return true;
              }
              const inpName = (inp.name ?? "").toLowerCase();
              return Boolean(
                inpName && inpName === matched.type_name.toLowerCase(),
              );
            });
          });
          if (refineRecipe) {
            matchedRecipe = { facility: proc, recipe: refineRecipe };
            break;
          }
        }

        if (!matchedRecipe) {
          reason =
            "No refine recipe found for this item on an online Processor.";
        } else {
          try {
            const preview =
              await this.callDownstream<DownstreamPreviewRecipeResponse>(
                "preview_recipe",
                {
                  module_id: matchedRecipe.facility.module_id,
                  recipe_id: matchedRecipe.recipe.recipe_id,
                  item_ids: [matched.item_id],
                },
              );
            yields = {
              facility: getFacilityName(matchedRecipe.facility),
              recipe_id: matchedRecipe.recipe.recipe_id,
              recipe: matchedRecipe.recipe.name,
              runs: preview.runs ?? null,
              max_runs: preview.max_runs ?? null,
              seconds: preview.seconds ?? null,
              outputs: (preview.outputs ?? []).map((o) => ({
                name:
                  o.type_name ??
                  o.name ??
                  (o.type_id != null ? `type:${o.type_id}` : "unknown"),
                type_id: typeof o.type_id === "number" ? o.type_id : null,
                quantity: o.quantity ?? 0,
                ...(o.unit !== undefined ? { unit: o.unit } : {}),
                ...(o.yield !== undefined ? { yield: o.yield } : {}),
                ...(o.skipped !== undefined
                  ? { skipped: Boolean(o.skipped) }
                  : {}),
                ...(Array.isArray(o.changes) ? { changes: o.changes } : {}),
              })),
              ...(Array.isArray(preview.skipped_outputs)
                ? { skipped_outputs: preview.skipped_outputs }
                : {}),
            };
          } catch (e) {
            if (isTerminalOrConnectionError(e)) {
              throw e;
            }
            reason = e instanceof Error ? e.message : String(e);
          }
        }
      }
    }

    return stripForbiddenFields({
      mode: "hold_item",
      target: matched.type_name,
      quantity: matched.quantity,
      unit: matched.unit,
      ...(typeof matched.is_fuel === "boolean"
        ? { is_fuel: matched.is_fuel }
        : {}),
      properties,
      composition: properties,
      yields,
      ...(yields === null && reason ? { reason } : {}),
    });
  }

  private async planCraft(params?: Record<string, unknown>) {
    const target = typeof params?.target === "string" ? params.target : "";
    const runs =
      typeof params?.runs === "number" && Number.isFinite(params.runs) && params.runs >= 1
        ? Math.floor(params.runs)
        : undefined;
    const quantity =
      typeof params?.quantity === "number" &&
      Number.isFinite(params.quantity) &&
      params.quantity >= 1
        ? Math.floor(params.quantity)
        : runs ?? 1;

    const [industryRes, cargoRes] = await Promise.all([
      this.callDownstream<DownstreamIndustryResponse>("list_industry"),
      this.callDownstream<DownstreamCargoResponse>("list_cargo"),
    ]);

    const facilities = extractFacilities(industryRes);
    const facilityRecipes = await mapWithConcurrency(
      facilities,
      5,
      async (facility) => {
        const res = await this.callDownstream<DownstreamRecipesResponse>(
          "list_recipes",
          {
            module_id: facility.module_id,
            only_runnable: false,
          },
        );
        return {
          facility: {
            module_id: facility.module_id,
            name: getFacilityName(facility),
            online: facility.online !== false,
          },
          recipes: extractRecipes(res),
        };
      },
    );

    const catalog: PlannerCatalog = {
      facilities: facilityRecipes,
      cargo: cargoRes.items ?? [],
    };

    return buildCraftPlan(
      catalog,
      target,
      quantity,
      async (args) =>
        this.callDownstream<DownstreamPreviewRecipeResponse>("preview_recipe", {
          module_id: args.module_id,
          recipe_id: args.recipe_id,
          item_ids: args.item_ids,
          runs: args.runs,
        }),
      runs !== undefined ? { runs } : undefined,
    );
  }

  private async getObjectives() {
    const raw =
      await this.callDownstream<DownstreamObjectivesResponse>(
        "list_objectives",
      );

    const objectives = (raw.objectives ?? []).map((obj) => ({
      ...(obj.key !== undefined ? { key: obj.key } : {}),
      title: obj.title,
      ...(obj.description !== undefined ? { description: obj.description } : {}),
      done: Boolean(obj.completed),
      steps: (obj.tasks ?? []).map((task) => ({
        label: task.title,
        done: Boolean(task.completed),
        ...(task.kind !== undefined ? { kind: task.kind } : {}),
        ...(task.active !== undefined ? { active: Boolean(task.active) } : {}),
        ...(task.progress ? { progress: task.progress } : {}),
        ...(task.value ? { value: task.value } : {}),
      })),
    }));

    return stripForbiddenFields({
      completed_count: typeof raw.completed === "number" ? raw.completed : 0,
      total: typeof raw.total === "number" ? raw.total : objectives.length,
      objectives,
    });
  }

  private async getCargoSummary() {
    const raw =
      await this.callDownstream<DownstreamCargoResponse>("list_cargo");
    const items = (raw.items ?? []).map((item) => ({
      name: item.type_name,
      quantity: item.quantity,
      unit: item.unit,
      ...(typeof item.volume === "number" ? { volume_m3: item.volume } : {}),
      is_fuel: item.is_fuel === true,
    }));
    return stripForbiddenFields({ items });
  }

  private async getTargets() {
    const raw = await this.callDownstream<Record<string, unknown>>("list_targets");
    const targets: Array<{ target_id: string; distance_km: number | null }> = [];
    const seen = new Set<string>();

    const pushTarget = (entry: unknown) => {
      if (typeof entry === "number" || typeof entry === "string") {
        const id = String(entry).trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          targets.push({ target_id: id, distance_km: null });
        }
        return;
      }
      if (typeof entry === "object" && entry !== null) {
        const rec = entry as Record<string, unknown>;
        const rawId = rec.ball_id ?? rec.target_id ?? rec.id;
        if (typeof rawId === "number" || typeof rawId === "string") {
          const id = String(rawId).trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            const distM =
              typeof rec.distance === "number" && Number.isFinite(rec.distance)
                ? Math.round((rec.distance / 1000) * 1000) / 1000
                : null;
            targets.push({ target_id: id, distance_km: distM });
          }
        }
      }
    };

    // Only collect the player's own locked/active targets (never targeted_by / attacking_me ships).
    if (raw && typeof raw === "object") {
      if (raw.active !== undefined && raw.active !== null) {
        pushTarget(raw.active);
      }
      if (Array.isArray(raw.locked)) {
        for (const item of raw.locked) pushTarget(item);
      }
      if (Array.isArray(raw.targets)) {
        for (const item of raw.targets) pushTarget(item);
      }
    }

    return stripForbiddenFields({ targets });
  }

  /**
   * Strictly allowlisted downstream escape hatch exposed only via the frozen
   * PluginContext. Enforces DOWNSTREAM_ALLOWLIST and sanitizes all output.
   */
  async callAllowlistedDownstream<T = unknown>(
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    assertAllowedDownstreamTool(toolName);
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (!this.connected) {
      throw new BridgeError(
        "not_connected",
        "Bridge is not connected to the game client.",
      );
    }
    const raw = await this.callDownstream<T>(toolName, args);
    return stripForbiddenFields(raw);
  }

  async request<T>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (this.terminalError) {
      throw this.terminalError;
    }
    if (!this.connected) {
      throw new BridgeError(
        "not_connected",
        "Bridge is not connected to the game client.",
      );
    }

    switch (method) {
      case "ship_state":
        return (await this.getShipState()) as T;
      case "system_scan":
        return (await this.getSystemScan(params)) as T;
      case "inventory":
        return (await this.getInventory(params)) as T;
      case "cargo_summary":
        return (await this.getCargoSummary()) as T;
      case "targets":
        return (await this.getTargets()) as T;
      case "schemas":
        return (await this.getSchemas(params)) as T;
      case "objectives":
        return (await this.getObjectives()) as T;
      case "analyze":
        return (await this.analyzeMaterial(params)) as T;
      case "plan_craft":
        return (await this.planCraft(params)) as T;
      default:
        throw new BridgeError(
          "capability_unavailable",
          `Unknown bridge method: ${method}`,
        );
    }
  }
}

/** Mock bridge for developing tools without the game running. */
export class MockBridge implements Bridge {
  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async capabilities(): Promise<string[]> {
    return [
      "ship_state",
      "system_scan",
      "inventory",
      "schemas",
      "objectives",
      "analyze",
      "plan_craft",
    ];
  }
  async callAllowlistedDownstream<T = unknown>(
    toolName: string,
    args?: Record<string, unknown>,
  ): Promise<T> {
    assertAllowedDownstreamTool(toolName);
    if (toolName === "list_recipes") {
      const modId = Number(args?.module_id);
      if (modId === 1001) {
        return stripForbiddenFields({
          module_id: 1001,
          recipes: [
            {
              recipe_id: 3001,
              name: "Refine Alloy",
              kind: "refine",
              run_seconds: 30,
              inputs_per_run: [
                { index: 0, type_id: 100, name: "Raw Ore", per_run: 50, unit: "kg" },
              ],
              outputs_per_run: [
                { index: 0, type_id: 201, name: "Refined Alloy", per_run: 10, unit: "kg" },
              ],
            },
          ],
        }) as T;
      }
      if (modId === 1002) {
        return stripForbiddenFields({
          module_id: 1002,
          recipes: [
            {
              recipe_id: 4001,
              name: "Mass Displacement Shield",
              kind: "print",
              run_seconds: 40,
              inputs_per_run: [
                { index: 0, type_id: 98214, name: "Structural Plate", per_run: 500, unit: "count" },
                { index: 1, type_id: 83839, name: "C-Salt", per_run: 5, unit: "kg" },
                { index: 2, type_id: 201, name: "Refined Alloy", per_run: 20, unit: "kg" },
              ],
              outputs_per_run: [
                { index: 0, type_id: 99034, name: "Displacement Shield", per_run: 1, unit: "units" },
              ],
            },
          ],
        }) as T;
      }
      return { module_id: args?.module_id ?? 0, recipes: [] } as T;
    }
    const mockMap: Record<string, unknown> = {
      get_vitals: {
        hull_hp: 2100,
        hull_damage: 0,
        fuel: 420,
        fuel_capacity: 600,
        fuel_burn_per_minute: 2.1,
        fuel_minutes_left: 200,
        cargo_used: 18.4,
        cargo_capacity: 60,
      },
      get_temperature: {
        internal: 350,
        external: 340,
        overheat_at: 500,
        state: "nominal",
      },
      list_objectives: {
        completed: 1,
        total: 1,
        objectives: [
          {
            title: "Shelter",
            completed: false,
            tasks: [{ title: "Print Displacement Shield", completed: true }],
          },
        ],
      },
      list_targets: {
        active: null,
        attacking_me: [],
        health: [],
        locked: [],
        locking: [],
        targeted_by: [],
      },
      list_modules: {
        modules: [
          {
            module_id: 2001,
            type_id: 80001,
            type_name: "Cutting Laser",
            group_name: "Mining Laser",
            category_name: "Module",
            online: true,
            active: false,
            can_activate: true,
            ready: true,
            power_switch: true,
            slot_online: true,
            offline_reason: null,
            carried_by: null,
            charge: null,
            reserve_fuel: null,
            placement: null,
            power_draw: 12,
          },
          {
            module_id: 2002,
            type_id: 99034,
            type_name: "Displacement Shield",
            group_name: "Displacement Shield",
            category_name: "Module",
            online: false,
            active: false,
            can_activate: true,
            ready: false,
            power_switch: true,
            slot_online: false,
            offline_reason: null,
            carried_by: null,
            charge: null,
            reserve_fuel: null,
            placement: null,
            power_draw: 0,
          },
        ],
      },
      list_industry: {
        modules: [
          { module_id: 1001, name: "Emergency Processor", online: true, job: null },
          { module_id: 1002, name: "Emergency Printer", online: true, job: null },
        ],
      },
      list_cargo: {
        containers: [],
        items: [
          {
            item_id: 1,
            type_id: 83839,
            type_name: "C-Salt",
            quantity: 9.2,
            unit: "kg",
            volume: 4.6,
            is_fuel: false,
          },
          {
            item_id: 2,
            type_id: 98214,
            type_name: "Structural Plate",
            quantity: 740,
            unit: "count",
            volume: 13.8,
            is_fuel: false,
          },
        ],
      },
    };
    return stripForbiddenFields((mockMap[toolName] ?? {}) as T);
  }
  async request<T>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (method === "plan_craft") {
      const target = typeof params?.target === "string" ? params.target : "";
      const runs =
        typeof params?.runs === "number" && Number.isFinite(params.runs) && params.runs >= 1
          ? Math.floor(params.runs)
          : undefined;
      const quantity =
        typeof params?.quantity === "number" &&
        Number.isFinite(params.quantity) &&
        params.quantity >= 1
          ? Math.floor(params.quantity)
          : runs ?? 1;
      const mockCatalog: PlannerCatalog = {
        facilities: [
          {
            facility: {
              module_id: 1001,
              name: "Emergency Processor",
              online: true,
            },
            recipes: [
              {
                recipe_id: 3001,
                name: "Refine Alloy",
                kind: "refine",
                run_seconds: 30,
                inputs_per_run: [
                  {
                    index: 0,
                    type_id: 100,
                    name: "Raw Ore",
                    per_run: 50,
                    unit: "kg",
                  },
                ],
                outputs_per_run: [
                  {
                    index: 0,
                    type_id: 201,
                    name: "Refined Alloy",
                    per_run: 10,
                    unit: "kg",
                  },
                ],
              },
            ],
          },
          {
            facility: {
              module_id: 1002,
              name: "Emergency Printer",
              online: true,
            },
            recipes: [
              {
                recipe_id: 4001,
                name: "Mass Displacement Shield",
                kind: "print",
                run_seconds: 40,
                inputs_per_run: [
                  {
                    index: 0,
                    type_id: 98214,
                    name: "Structural Plate",
                    per_run: 500,
                    unit: "count",
                  },
                  {
                    index: 1,
                    type_id: 83839,
                    name: "C-Salt",
                    per_run: 5,
                    unit: "kg",
                  },
                  {
                    index: 2,
                    type_id: 201,
                    name: "Refined Alloy",
                    per_run: 20,
                    unit: "kg",
                  },
                ],
                outputs_per_run: [
                  {
                    index: 0,
                    type_id: 99034,
                    name: "Displacement Shield",
                    per_run: 1,
                    unit: "units",
                  },
                ],
              },
            ],
          },
        ],
        cargo: [
          {
            item_id: 1,
            type_id: 83839,
            type_name: "C-Salt",
            quantity: 9.2,
            unit: "kg",
            is_fuel: false,
          },
          {
            item_id: 2,
            type_id: 98214,
            type_name: "Structural Plate",
            quantity: 740,
            unit: "count",
            is_fuel: false,
          },
        ],
      };
      return (await buildCraftPlan(
        mockCatalog,
        target,
        quantity,
        undefined,
        runs !== undefined ? { runs } : undefined,
      )) as T;
    }
    const fixtures: Record<string, unknown> = {
      ship_state: {
        hull_percent: 100,
        fuel: {
          current: 420,
          capacity: 600,
          burn_rate_per_min: 2.1,
          estimated_minutes_remaining: 200,
        },
        cargo: { used_m3: 18.4, capacity_m3: 60 },
        modules: [
          {
            name: "Cutting Laser",
            slot: "exterior",
            powered: true,
            power_draw: 12,
          },
          {
            name: "Displacement Shield",
            slot: "interior",
            powered: false,
            power_draw: 0,
          },
        ],
        displacement_shield: {
          fitted: true,
          active: false,
          fuel_hours_remaining: 9.5,
        },
      },
      system_scan: {
        system_id: "G48|L11",
        bodies: [
          { type: "star", name: "G48|L11", distance_km: 0 },
          { type: "planet", name: "G48|L11 I", distance_km: 42_000_000 },
          { type: "gate", name: "Stargate", distance_km: 18_500_000 },
        ],
      },
      inventory: {
        items: [
          {
            name: "C-Salt",
            quantity: 9.2,
            unit: "kg",
            properties: [{ name: "entanglement", value_per_unit: 1 }],
          },
          {
            name: "Structural Plate",
            quantity: 740,
            unit: "count",
            properties: [],
          },
        ],
      },
      cargo_summary: {
        items: [
          { name: "C-Salt", quantity: 9.2, unit: "kg", is_fuel: false },
          { name: "Structural Plate", quantity: 740, unit: "count", is_fuel: false },
        ],
      },
      targets: { targets: [] },
      schemas: {
        craftable: [],
        near_miss: [],
        facilities: [
          { name: "Emergency Processor", online: true, job: null },
          { name: "Emergency Printer", online: true, job: null },
        ],
      },
      objectives: {
        objectives: [
          {
            title: "Shelter",
            steps: [{ label: "Print Displacement Shield", done: true }],
          },
        ],
      },
      analyze: { target: "unknown", composition: [] },
    };
    if (!(method in fixtures)) {
      throw new BridgeError(
        "capability_unavailable",
        `Unknown method: ${method}`,
      );
    }
    return fixtures[method] as T;
  }
}
