/**
 * Catalogue hydration for equipment operations.
 *
 * A DeviceAsset catalogue device (`GET /device-asset/v2/devices/:id`) carries its datasheet
 * values in `attributes.specs`: `dimensions` as "W x D x H mm", electrical ratings under
 * `capability` with unit-suffixed keys (`power_rated_W`, `voltage_nominal_V`, `rated_current_A`),
 * as `VoltraStudio.Catalogue.Facts` reads them. `extractEquipmentSpecs` projects one device into
 * the fields an equipment operation takes; `hydrateEquipmentOperations` fills those fields as
 * defaults on every equipment op that names a `catalog_id`, so a caller's explicit value always wins.
 * `size` is a plain number in the unit of the op's equipment class (kVA for transformer/ups, kWh for
 * bess, kW for inverter/ev-charger/generator), and is set only when the catalogue states that unit.
 */
import { ApiError, dataOf } from "../client/http.js";
import type { Clients } from "../client/http.js";

export const HYDRATED_OPS: readonly string[] = ["place_equipment", "update_equipment", "move_equipment", "place_equipment_row"];

export type SizeUnit = "kVA" | "kWh" | "kW";

export interface EquipmentDimensions {
  width_m: number;
  depth_m: number;
  height_m: number;
}

export interface ParsedDimensions {
  width_m: number;
  depth_m: number;
  height_m?: number;
}

export interface EquipmentSpecs {
  id?: string;
  category?: string;
  manufacturer?: string;
  model?: string;
  sku?: string;
  rated_power_kw?: number;
  dimensions?: EquipmentDimensions;
  properties: Record<string, string | number | boolean>;
  model_url?: string;
}

export interface CatalogueHit {
  id: string;
  category?: string;
  manufacturer?: string;
  model?: string;
  sku?: string;
  rated_kw?: number;
  rating_kva?: number;
  energy_kwh?: number;
  voltage_v?: number;
  dimensions_m?: { width: number; depth: number; height: number };
  dcs_profile_id?: string;
}

export interface HydrationScope {
  orgId?: string | undefined;
}

export interface HydrationContext {
  clients: { assets: Pick<Clients["assets"], "get"> };
}

export interface HydrationResult<T> {
  operations: T[];
  warnings: string[];
  hydrated: number;
}

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function first<T>(values: (T | undefined)[]): T | undefined {
  return values.find((v) => v !== undefined);
}

function round(v: number, places = 4): number {
  const f = 10 ** places;
  return Math.round(v * f) / f;
}

function positive(v: number | undefined): number | undefined {
  return v !== undefined && v > 0 ? v : undefined;
}

const UNIT_TO_M: Record<string, number> = { mm: 0.001, cm: 0.01, m: 1, in: 0.0254, inch: 0.0254, inches: 0.0254, '"': 0.0254, ft: 0.3048, feet: 0.3048, "'": 0.3048 };

/** A unitless length: above 20 it cannot be metres of a single piece of equipment, so it is millimetres. */
function unitlessToM(values: number[]): number {
  return Math.max(...values) > 20 ? 0.001 : 1;
}

function dimsOf(metres: (number | undefined)[]): ParsedDimensions | undefined {
  const [w, d, h] = metres.map((v) => (v === undefined ? undefined : positive(round(v))));
  if (!w || !d) return undefined;
  return { width_m: w, depth_m: d, ...(h ? { height_m: h } : {}) };
}

function complete(d: ParsedDimensions | undefined): EquipmentDimensions | undefined {
  return d && d.height_m !== undefined ? { width_m: d.width_m, depth_m: d.depth_m, height_m: d.height_m } : undefined;
}

/**
 * "8800 x 1650 x 2785 mm", "71.7 x 40.0 x 1.2 in", "2 ft x 12 in x 1 m" (width x depth x height).
 * Each axis keeps its own unit; an axis without one takes the string's last stated unit, then
 * `defaultFactor` (from a `dimensions_mm`/`dimensions_m` key), then the unitless heuristic.
 */
export function parseDimensionString(raw: string, defaultFactor?: number): ParsedDimensions | undefined {
  const parts = raw.trim().toLowerCase().split(/\s*[x×*]\s*/);
  if (parts.length < 2 || parts.length > 3) return undefined;
  const matches = parts.map((part) => /^(\d+(?:\.\d+)?)\s*(mm|cm|m|in|inch|inches|ft|feet|"|')?$/.exec(part.trim()));
  if (matches.some((m) => !m)) return undefined;
  const values = matches.map((m) => Number(m![1]));
  const units = matches.map((m) => m![2]);
  const lastUnit = units.findLast((u) => u !== undefined);
  const fallback = lastUnit ? UNIT_TO_M[lastUnit]! : (defaultFactor ?? unitlessToM(values));
  return dimsOf(values.map((v, i) => v * (units[i] ? UNIT_TO_M[units[i]!]! : fallback)));
}

const SUFFIX_TO_M: [string, number][] = [["_mm", 0.001], ["_cm", 0.01], ["_m", 1], ["_in", 0.0254], ["_ft", 0.3048]];

/**
 * `{width_mm, depth_mm, height_mm}`, `{width_m, ...}` or `{width, depth, height, unit?}`; `bare` allows
 * unsuffixed and one-letter keys. A suffixed key keeps its unit; unsuffixed values take `unit`, then
 * `defaultFactor`, then the unitless heuristic.
 */
function dimsFromRecord(r: Rec, bare: boolean, defaultFactor?: number): ParsedDimensions | undefined {
  const axes = [
    ["width", "length", ...(bare ? ["w", "l"] : [])],
    ["depth", ...(bare ? ["d"] : [])],
    ["height", ...(bare ? ["h"] : [])],
  ];
  const metres: (number | undefined)[] = [];
  const unitless: (number | undefined)[] = [];
  for (const names of axes) {
    let m: number | undefined;
    let u: number | undefined;
    for (const n of names) {
      for (const [suffix, factor] of SUFFIX_TO_M) {
        const v = num(r[`${n}${suffix}`]);
        if (m === undefined && v !== undefined) m = v * factor;
      }
      if (bare && u === undefined) u = num(r[n]);
    }
    metres.push(m);
    unitless.push(m === undefined ? u : undefined);
  }
  const loose = unitless.filter((v): v is number => v !== undefined);
  const unit = str(r.unit)?.toLowerCase();
  const factor = unit && UNIT_TO_M[unit] ? UNIT_TO_M[unit]! : (defaultFactor ?? (loose.length > 0 ? unitlessToM(loose) : 1));
  return dimsOf(metres.map((m, i) => m ?? (unitless[i] !== undefined ? unitless[i]! * factor : undefined)));
}

const DIMENSION_KEYS: [string, number | undefined][] = [["dimensions", undefined], ["dimensions_mm", 0.001], ["dimensions_m", 1]];

/** Only a full width x depth x height is returned: Studio's layout needs all three axes. */
function extractDimensions(specs: Rec): EquipmentDimensions | undefined {
  const found = DIMENSION_KEYS.find(([k]) => specs[k] !== undefined && specs[k] !== null);
  if (!found) return complete(dimsFromRecord(specs, false));
  const [key, factor] = found;
  const raw = specs[key];
  if (typeof raw === "string") return complete(parseDimensionString(raw, factor));
  if (Array.isArray(raw)) {
    const values = raw.map(num);
    if (values.some((v) => v === undefined)) return undefined;
    const f = factor ?? unitlessToM(values as number[]);
    return complete(dimsOf((values as number[]).map((v) => v * f)));
  }
  if (raw && typeof raw === "object") return complete(dimsFromRecord(raw as Rec, true, factor));
  return undefined;
}

const MODEL_URL_KEYS = ["model_url", "model_3d_url", "gltf_url", "glb_url", "model_gltf_url", "three_d_model_url"];

function extractModelUrl(attrs: Rec, specs: Rec): string | undefined {
  for (const source of [attrs, specs, rec(specs.assets), rec(specs.model_3d)]) {
    for (const k of MODEL_URL_KEYS) {
      const v = str(source[k]);
      if (v) return v;
    }
    const url = str(source.url);
    if (url && /\.(glb|gltf)(\?|$)/i.test(url)) return url;
  }
  return undefined;
}

/**
 * The fields an equipment operation takes, from one catalogue device (a JSON:API resource or its
 * attributes). Only values the catalogue states are returned; nothing is defaulted.
 */
export function extractEquipmentSpecs(device: unknown): EquipmentSpecs {
  const resource = rec(device);
  const attrs = resource.attributes ? rec(resource.attributes) : resource;
  const specs = rec(attrs.specs);
  const cap = rec(specs.capability);
  const ac = rec(cap.ac);
  const dc = rec(cap.dc);
  const storage = rec(cap.storage);
  const category = str(attrs.category_slug) ?? str(attrs.category) ?? str(specs.device_type);

  const ratingKva = positive(
    first([num(cap.rating_kva), num(cap.rated_power_kva), num(specs.rating_kva), num(specs.rated_power_kva), num(cap.rated_power_va) !== undefined ? num(cap.rated_power_va)! / 1000 : undefined]),
  );
  const powerFactor = num(cap.power_factor);
  const ratedKw = positive(
    first([
      num(attrs.rated_power_kw),
      num(cap.rated_power_kw),
      num(ac.power_rated_W) !== undefined ? num(ac.power_rated_W)! / 1000 : undefined,
      num(cap.max_power_kw),
      num(cap.rated_power_input_kw),
      num(storage.max_discharge_rate_kw),
      num(cap.max_discharge_rate_kw),
      ratingKva !== undefined && powerFactor !== undefined && powerFactor > 0 && powerFactor <= 1 ? ratingKva * powerFactor : undefined,
    ]),
  );
  const energyKwh = positive(first([num(cap.usable_energy_kwh), num(storage.usable_energy_kwh), num(cap.energy_capacity_kwh), num(specs.energy_kwh), num(cap.energy_wh) !== undefined ? num(cap.energy_wh)! / 1000 : undefined]));
  const acVoltage = first([num(cap.ac_voltage_v), num(cap.ac_voltage_nominal_V), num(ac.voltage_nominal_V)]);
  const voltage = first([num(cap.voltage_v), acVoltage, num(cap.nominal_voltage_v), num(cap.nominal_voltage_V), num(cap.voltage_nominal_V), num(cap.rated_voltage_v), num(cap.rated_voltage_V), num(cap.voltage_rating_V)]);
  const ratingA = first([num(cap.rated_current_A), num(cap.bus_rating_A), num(cap.main_breaker_rating_A), num(cap.max_current_A), num(specs.rated_current_a)]);
  const phases = first([num(cap.phases), num(cap.ac_phases), num(ac.phases), num(specs.phases)]);
  const maxDcV = first([num(dc.voltage_absolute_max_V), num(dc.voltage_max_V), num(cap.max_system_voltage_V), num(storage.battery_voltage_range_max_V), num(cap.dc_voltage_rating_V)]);

  const properties: Record<string, string | number | boolean> = {};
  const put = (key: string, v: string | number | boolean | undefined): void => {
    if (v !== undefined) properties[key] = typeof v === "number" ? round(v, 4) : v;
  };
  put("rating_kva", ratingKva);
  put("primary_voltage_v", num(cap.primary_voltage_v) ?? num(cap.primary_voltage_V));
  put("secondary_voltage_v", num(cap.secondary_voltage_v) ?? num(cap.secondary_voltage_V));
  put("impedance_pct", num(cap.impedance_pct));
  put("vector_group", str(cap.vector_group));
  put("energy_kwh", energyKwh);
  put("voltage_v", voltage);
  put("ac_voltage_v", acVoltage);
  put("rating_a", ratingA);
  put("phases", phases);
  put("frequency_hz", num(cap.frequency_hz) ?? num(ac.frequency_hz));
  put("max_dc_voltage_v", maxDcV);
  put("mppt_count", num(dc.mppt_count));
  put("max_charge_kw", num(storage.max_charge_rate_kw) ?? num(cap.max_charge_rate_kw));
  put("max_discharge_kw", num(storage.max_discharge_rate_kw) ?? num(cap.max_discharge_rate_kw));
  put("interrupting_capacity_kaic", num(cap.interrupting_capacity_kaic) ?? num(cap.short_circuit_rating_kaic));
  put("efficiency_peak_pct", num(cap.efficiency_peak_pct));
  put("module_power_w", num(cap.pmax_stc_W));
  put("weight_kg", num(specs.weight_kg));
  put("enclosure_rating", str(specs.enclosure_rating));

  const dimensions = extractDimensions(specs);
  const modelUrl = extractModelUrl(attrs, specs);
  return {
    ...(str(resource.id) ? { id: str(resource.id)! } : {}),
    ...(category ? { category } : {}),
    ...(str(attrs.manufacturer_name) ?? str(attrs.manufacturer) ? { manufacturer: (str(attrs.manufacturer_name) ?? str(attrs.manufacturer))! } : {}),
    ...(str(attrs.name) ?? str(attrs.model) ? { model: (str(attrs.name) ?? str(attrs.model))! } : {}),
    ...(str(attrs.stock_keeping_unit) ? { sku: str(attrs.stock_keeping_unit)! } : {}),
    ...(ratedKw !== undefined ? { rated_power_kw: round(ratedKw, 3) } : {}),
    ...(dimensions ? { dimensions } : {}),
    properties,
    ...(modelUrl ? { model_url: modelUrl } : {}),
  };
}

/** One catalogue search hit: identity plus the sizing an agent needs before placing it. */
export function compactCatalogueHit(device: unknown): CatalogueHit {
  const resource = rec(device);
  const attrs = resource.attributes ? rec(resource.attributes) : resource;
  const s = extractEquipmentSpecs(device);
  const p = s.properties;
  const hit: CatalogueHit = { id: String(resource.id ?? "") };
  if (s.category) hit.category = s.category;
  if (s.manufacturer) hit.manufacturer = s.manufacturer;
  if (s.model) hit.model = s.model;
  if (s.sku) hit.sku = s.sku;
  if (s.rated_power_kw !== undefined) hit.rated_kw = s.rated_power_kw;
  if (typeof p.rating_kva === "number") hit.rating_kva = p.rating_kva;
  if (typeof p.energy_kwh === "number") hit.energy_kwh = p.energy_kwh;
  const voltage = typeof p.voltage_v === "number" ? p.voltage_v : typeof p.primary_voltage_v === "number" ? p.primary_voltage_v : undefined;
  if (voltage !== undefined) hit.voltage_v = voltage;
  if (s.dimensions) hit.dimensions_m = { width: s.dimensions.width_m, depth: s.dimensions.depth_m, height: s.dimensions.height_m };
  if (str(attrs.dcs_profile_id)) hit.dcs_profile_id = str(attrs.dcs_profile_id)!;
  return hit;
}

function catalogIdOf(op: Rec): string | undefined {
  return str(op.catalog_id) ?? str(op.catalogId) ?? str(op.device_id);
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

/** Studio's category -> equipment class (Lane A's `classOfCategory`), with the MCP's category aliases. */
const CLASS_BY_CATEGORY: Record<string, string> = {
  transformer: "transformer",
  solid_state_transformer: "transformer",
  ups: "ups",
  battery: "bess",
  bess: "bess",
  ess: "bess",
  solar_inverter: "inverter",
  battery_inverter: "inverter",
  inverter: "inverter",
  pv_inverter: "inverter",
  pcs: "inverter",
  ev_charger: "ev-charger",
  generator: "generator",
};

/** The unit each class reads `size` in (Lane A's `ratedSizeOf`); classes sized in sections, amps or rack units get none. */
const SIZE_UNIT_BY_CLASS: Record<string, SizeUnit> = {
  transformer: "kVA",
  ups: "kVA",
  bess: "kWh",
  inverter: "kW",
  "ev-charger": "kW",
  generator: "kW",
};

const PLACING_OPS = ["place_equipment", "place_equipment_row"];

/**
 * The size unit of the class the op places: its explicit `equipment_class`/`class`, else its category.
 * An update or move without either names no class here, so it gets no size (Studio re-derives it from
 * the ratings the op sets).
 */
function sizeUnitOf(op: Rec): SizeUnit | undefined {
  const cls = str(op.equipment_class) ?? str(op.class) ?? CLASS_BY_CATEGORY[(str(op.category) ?? "").toLowerCase()];
  return cls ? SIZE_UNIT_BY_CLASS[cls] : undefined;
}

/** Reads each unit's keys in the order Studio's `ratedSizeOf` does, so `size` matches the rating it keeps. */
function sizeOf(op: Rec, unit: SizeUnit): number | undefined {
  const p = rec(op.properties);
  if (unit === "kW") return positive(first([num(op.rated_power_kw), num(p.rated_power_kw), num(p.rated_kw)]));
  if (unit === "kWh") return positive(first([num(op.energy_kwh), num(op.energyKwh), num(p.capacity_kwh), num(p.energy_kwh)]));
  return positive(first([num(p.kva), num(p.rating_kva), num(p.rated_power_kva)]));
}

/** Keys that state one rating: `properties` keys, and the op fields that set the same value. */
const RATING_ALIASES: readonly { properties: readonly string[]; fields: readonly string[] }[] = [
  { properties: ["capacity_kwh", "energy_kwh"], fields: ["energy_kwh", "energyKwh"] },
  { properties: ["kva", "rating_kva", "rated_power_kva"], fields: [] },
  { properties: ["rated_power_kw", "rated_kw"], fields: ["rated_power_kw"] },
];

/** The `properties` keys of every rating the op states under any of its aliases. */
export function statedRatingKeys(op: Record<string, unknown>): Set<string> {
  const p = rec(op.properties);
  const stated = RATING_ALIASES.filter((g) => g.properties.some((k) => !isEmpty(p[k])) || g.fields.some((k) => !isEmpty(op[k])));
  return new Set(stated.flatMap((g) => g.properties));
}

const CATALOGUE_PROPERTIES_ONLY = Symbol("catalogueProperties");

/** True when the op's `properties` are catalogue defaults alone: the caller passed none, so an entity it re-places keeps its stored properties under them. */
export function hasCatalogueOnlyProperties(op: object): boolean {
  return (op as Record<symbol, unknown>)[CATALOGUE_PROPERTIES_ONLY] === true;
}

/** `to` with `from`'s catalogue-only mark, for ops derived from another (a row's units). */
export function carryCatalogueMark<T extends object>(from: object, to: T): T {
  if (hasCatalogueOnlyProperties(from)) (to as Record<symbol, unknown>)[CATALOGUE_PROPERTIES_ONLY] = true;
  return to;
}

const CAMEL_DIMENSION_KEYS: Record<string, string> = { widthM: "width_m", depthM: "depth_m", heightM: "height_m" };

/** Catalogue dimensions under the caller's per-axis values; an explicit `null` (clear) or non-object is kept as given. */
function mergeDimensions(given: unknown, catalogue: EquipmentDimensions): unknown {
  if (given === null) return null;
  if (given !== undefined && (typeof given !== "object" || Array.isArray(given))) return given;
  const merged: Rec = { ...catalogue };
  for (const [k, v] of Object.entries(rec(given))) if (!isEmpty(v)) merged[CAMEL_DIMENSION_KEYS[k] ?? k] = v;
  return merged;
}

/** Catalogue values under the caller's: the caller's explicit fields win, nested objects merge per key. */
function mergeDefaults(op: Rec, specs: EquipmentSpecs, catalogId: string): Rec {
  const out: Rec = { ...op };
  if (isEmpty(out.catalog_id)) out.catalog_id = catalogId;
  const callerRatings = statedRatingKeys(op);
  const scalar: [string, unknown, boolean][] = [
    ["manufacturer", specs.manufacturer, isEmpty(op.manufacturer)],
    ["model", specs.model, isEmpty(op.model)],
    ["rated_power_kw", specs.rated_power_kw, !callerRatings.has("rated_power_kw")],
    ["model_url", specs.model_url, isEmpty(op.model_url) && isEmpty(op.modelUrl)],
  ];
  for (const [k, v, fill] of scalar) if (v !== undefined && fill) out[k] = v;
  if (isEmpty(out.category) && PLACING_OPS.includes(String(op.op)) && specs.category) out.category = specs.category;
  if (specs.dimensions) out.dimensions = mergeDimensions(op.dimensions, specs.dimensions);
  const defaults = Object.entries(specs.properties).filter(([k]) => !callerRatings.has(k));
  if (defaults.length > 0) {
    const merged: Rec = Object.fromEntries(defaults);
    for (const [k, v] of Object.entries(rec(op.properties))) if (!isEmpty(v)) merged[k] = v;
    out.properties = merged;
    if (op.properties === undefined) (out as Record<symbol, unknown>)[CATALOGUE_PROPERTIES_ONLY] = true;
  }
  if (out.size === undefined) {
    const unit = sizeUnitOf(out);
    const size = unit ? sizeOf(out, unit) : undefined;
    if (size !== undefined) out.size = round(size, 2);
  }
  return out;
}

function describeFailure(id: string, err: unknown, indices: number[]): string {
  const where = `operations[${indices.join(", ")}]`;
  if (err instanceof ApiError && err.status === 404) {
    return `catalog_id '${id}' was not found in the DeviceAsset catalogue; ${where} kept only the fields you passed. Find the device with studio_search(scope: "catalog", query: "<manufacturer model>") and use its id, or pass manufacturer/model/rated_power_kw/dimensions explicitly.`;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return `catalog_id '${id}' could not be looked up (${msg}); ${where} kept only the fields you passed. Retry, or pass manufacturer/model/rated_power_kw/dimensions explicitly.`;
}

/**
 * Fills catalogue specs as defaults on every equipment op that names a catalog_id
 * (`catalog_id`, `catalogId` or `device_id`). Each id is fetched once per batch, and once per
 * `cache` when one is passed. A lookup that fails leaves the op as given and adds a warning.
 */
export async function hydrateEquipmentOperations<T extends object>(
  ctx: HydrationContext,
  scope: HydrationScope,
  operations: T[],
  cache: Map<string, Promise<EquipmentSpecs>> = new Map(),
): Promise<HydrationResult<T>> {
  const targets = new Map<string, number[]>();
  operations.forEach((raw, i) => {
    const op = raw as Rec;
    if (typeof op.op !== "string" || !HYDRATED_OPS.includes(op.op)) return;
    const id = catalogIdOf(op);
    if (id) targets.set(id, [...(targets.get(id) ?? []), i]);
  });
  if (targets.size === 0) return { operations, warnings: [], hydrated: 0 };

  for (const id of targets.keys()) {
    if (!cache.has(id)) {
      cache.set(
        id,
        ctx.clients.assets.get(`/v2/devices/${encodeURIComponent(id)}`, { orgId: scope.orgId }).then((res) => extractEquipmentSpecs(dataOf(res))),
      );
    }
  }
  const settled = await Promise.allSettled([...targets.keys()].map((id) => cache.get(id)!));
  const specsById = new Map<string, EquipmentSpecs>();
  const warnings: string[] = [];
  [...targets.entries()].forEach(([id, indices], k) => {
    const r = settled[k]!;
    if (r.status === "fulfilled") specsById.set(id, r.value);
    else {
      cache.delete(id);
      warnings.push(describeFailure(id, r.reason, indices));
    }
  });

  let hydrated = 0;
  const out = operations.map((raw) => {
    const op = raw as Rec;
    if (typeof op.op !== "string" || !HYDRATED_OPS.includes(op.op)) return raw;
    const id = catalogIdOf(op);
    const specs = id ? specsById.get(id) : undefined;
    if (!id || !specs) return raw;
    hydrated++;
    return mergeDefaults(op, specs, id) as T;
  });
  return { operations: out, warnings, hydrated };
}
