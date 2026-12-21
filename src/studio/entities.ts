/**
 * Map-tab entity edits on a design document, in Studio's storage shape:
 * polygon rings are stored as degree offsets from an `anchor` at the
 * closed-ring vertex mean, vertices carry ids, and solar arrays carry their computed
 * module count and kWdc. `data.equipment` (the derived records Studio
 * writes beside the entities) is regenerated after every edit.
 */
import { z } from "zod";
import { areaSqM, centroid, fromLocalMetres, haversineKm, type LngLat, metresPerDegree, RAD_PER_DEG, rotate, validateRing, type XY } from "../geometry/polygon.js";
import { DEFAULT_MODULE, DEFAULT_ROW_SPACING_M, DEFAULT_SETBACK_M, defaultRacking, fillSolarArray } from "../geometry/solar.js";
import { ToolInputError } from "../types.js";
import { carryCatalogueMark, hasCatalogueOnlyProperties, statedRatingKeys } from "./catalogue.js";
import {
  checkEquipmentClearances,
  type EquipmentLayout,
  hasPlacedAnchor,
  mergeEquipmentLayout,
  normalizeDeg,
  parseEquipmentLayout,
  RATING_PROPERTY_KEYS,
  resolveEquipmentLayout,
  wrapLng,
} from "./equipment-layout.js";

export interface Vertex {
  id: string;
  position: [number, number];
}

export interface StoredPolygon {
  outerRing: Vertex[];
  holes: Vertex[][];
}

export interface StoredEntity {
  id: string;
  kind: string;
  label?: string | undefined;
  parent?: string | undefined;
  anchor: { lng: number; lat: number; elevationM: number };
  geometry?: StoredPolygon | { kind: "point" } | { kind: "line"; [k: string]: unknown } | undefined;
  siteId?: string | undefined;
  [k: string]: unknown;
}

export interface EntityChange {
  op: string;
  id: string;
  kind: string;
  action: "created" | "updated" | "deleted";
  label?: string | undefined;
  area_m2?: number | undefined;
  modules?: number | undefined;
  kwdc?: number | undefined;
  children_deleted?: number | undefined;
  warnings?: string[] | undefined;
}

let counter = 0;
export function newEntityId(prefix: string, now: () => number = Date.now): string {
  counter = (counter + 1) % 10_000;
  return `${prefix}_${now()}_${counter}`;
}

export function toStoredPolygon(entityId: string, ring: LngLat[], anchor: LngLat): StoredPolygon {
  return {
    outerRing: ring.map(([lng, lat], i) => ({ id: `${entityId}:outer:${i}`, position: [lng - anchor[0], lat - anchor[1]] })),
    holes: [],
  };
}

export function absoluteRing(entity: StoredEntity, entities: StoredEntity[] = []): LngLat[] | undefined {
  const g = entity.geometry as StoredPolygon | undefined;
  if (!g || !Array.isArray(g.outerRing)) return undefined;
  const anchor = worldAnchor(entity, entities);
  return g.outerRing.map((v) => [v.position[0] + anchor[0], v.position[1] + anchor[1]]);
}

const PAD_CLEARANCE_M = 1;

/** LayoutModel solar-layout-input.ts padRing uses width along plan X and facing as the plan bearing. */
export function equipmentPad(entity: StoredEntity): LngLat[] | null {
  if (!hasPlacedAnchor(entity)) return null;
  const layout = resolveEquipmentLayout(entity);
  if (!layout) return null;
  const hw = layout.envelope.widthM / 2 + PAD_CLEARANCE_M;
  const hd = layout.envelope.depthM / 2 + PAD_CLEARANCE_M;
  const corners: XY[] = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  const bearing = layout.facingDeg * RAD_PER_DEG;
  return fromLocalMetres(corners.map((p) => rotate(p, [0, 0], -bearing)), [entity.anchor.lng, entity.anchor.lat]);
}

/** Match LayoutModel's polygonAnchorOf and relativeAnchor (5101d90b77).
 * Input rings from validateRing are open. Studio includes the closing vertex. */
function polygonAnchor(ring: LngLat[]): LngLat {
  return centroid([...ring, ring[0]!]);
}

function absoluteAnchor(entity: StoredEntity, entities: StoredEntity[]): StoredEntity["anchor"] {
  const world = { ...entity.anchor };
  const seen = new Set([entity.id]);
  let id = entity.parent;
  while (id) {
    const parent = entities.find(e => e.id === id);
    if (!parent || seen.has(id)) throw new ToolInputError("Missing or cyclic parent: " + id);
    seen.add(id);
    world.lng += parent.anchor.lng;
    world.lat += parent.anchor.lat;
    world.elevationM += parent.anchor.elevationM;
    id = parent.parent;
  }
  return world;
}

export function worldAnchor(entity: StoredEntity, entities: StoredEntity[]): LngLat {
  const { lng, lat } = absoluteAnchor(entity, entities);
  return [lng, lat];
}

function placementOf(op: Record<string, unknown>, kind: string, point: LngLat, existing: StoredEntity | undefined, entities: StoredEntity[]) {
  const parent = op.parent_id ?? op.parentId ?? op.parent ?? existing?.parent;
  const [lng, lat] = point;
  const elevationM = optNumber(op.elevation_m ?? op.elevationM) ?? (existing ? absoluteAnchor(existing, entities).elevationM : 0);
  if (parent === undefined) return { anchor: { lng, lat, elevationM } };
  const target = entities.find(e => e.id === parent);
  const allowed = kind === "equipment" ? ["building", "block"] : kind === "building" ? ["site-boundary"]
    : kind === "site-boundary" ? [] : ["building", "site-boundary"];
  if (!target || !allowed.includes(target.kind)) throw new ToolInputError(`Invalid parentId for ${kind}: ${parent}`);
  const origin = absoluteAnchor(target, entities);
  return { parent: target.id, anchor: { lng: lng - origin.lng, lat: lat - origin.lat, elevationM: elevationM - origin.elevationM } };
}

function requireRing(op: Record<string, unknown>, label: string): LngLat[] {
  const raw = op.ring ?? op.coordinates ?? op.polygon ?? op.outer_ring ?? op.outerRing;
  const { ring, problems } = validateRing(raw, `${label}.ring`);
  if (problems.length > 0) throw new ToolInputError(`${label}: invalid geometry: ${problems.map((p) => p.message).join("; ")}`, { problems });
  return ring;
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function optNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function requireLngLat(raw: unknown, field: string, ctx: string): LngLat {
  const pair = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? [(raw as Record<string, unknown>).lng, (raw as Record<string, unknown>).lat] : [];
  const [lng, lat] = pair.map(optNumber);
  if (pair.length !== 2 || lng === undefined || lat === undefined || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
    throw new ToolInputError(`${ctx}: ${field} must be [lng, lat] with finite coordinates within range`);
  }
  return [lng, lat];
}

/**
 * Keep a battery's two capacity keys (`energy_kwh`, `capacity_kwh`) on the value the edit gave:
 * Studio reads `capacity_kwh` first, so a stale alias would win over the new rating.
 */
function syncCapacityAliases(properties: Record<string, unknown>, given: Record<string, unknown> | undefined): void {
  if (!given) return;
  const keys = ["capacity_kwh", "energy_kwh"] as const;
  const set = keys.filter((k) => given[k] !== undefined);
  if (set.length !== 1) return;
  const value = given[set[0]!];
  for (const k of keys) if (k !== set[0] && properties[k] !== undefined) properties[k] = value;
}

const MAX_ROW_UNITS = 50;
/** Clear gap between adjacent units of a row when spacing_m is omitted, metres. */
const ROW_CLEARANCE_M = 1.0;
const ROW_ONLY_KEYS = new Set(["op", "count", "start", "end", "spacing_m", "spacingM", "id_prefix", "idPrefix", "name_prefix", "namePrefix", "facing_deg", "facingDeg", "id", "name", "label"]);

/** Canonical equipment categories matching VoltraStudioService `@category_types` (excluding `solar_array`, which uses `upsert_solar_array`). */
export const CANONICAL_EQUIPMENT_CATEGORIES = [
  "ats",
  "battery",
  "battery_inverter",
  "breaker",
  "current_transformer",
  "disconnect",
  "ev_charger",
  "generator",
  "hvac",
  "hybrid_inverter",
  "load",
  "meter",
  "motor",
  "potential_transformer",
  "solar_inverter",
  "solid_state_transformer",
  "supercapacitor",
  "switchgear",
  "transformer",
  "ups",
  "vfd",
] as const;

export type CanonicalEquipmentCategory = (typeof CANONICAL_EQUIPMENT_CATEGORIES)[number];

const CANONICAL_CATEGORY_SET = new Set<string>(CANONICAL_EQUIPMENT_CATEGORIES);

const EQUIPMENT_CATEGORY_ALIASES: Record<string, { canonical: CanonicalEquipmentCategory; hint?: string }> = {
  inverter: { canonical: "solar_inverter", hint: "use solar_inverter, battery_inverter, or hybrid_inverter explicitly" },
  pv_inverter: { canonical: "solar_inverter", hint: "use solar_inverter, battery_inverter, or hybrid_inverter explicitly" },
  switchboard: { canonical: "switchgear" },
  panelboard: { canonical: "switchgear" },
  panel: { canonical: "switchgear" },
  main_switchboard: { canonical: "switchgear" },
  bess: { canonical: "battery" },
  ess: { canonical: "battery" },
  pcs: { canonical: "battery_inverter" },
  circuit_breaker: { canonical: "breaker" },
  power_meter: { canonical: "meter" },
  ats_switch: { canonical: "ats" },
};

const DISTANT_WARNING_KM = 2;

/** LayoutModel BUILDING_USES. */
export const CANONICAL_BUILDING_USES = [
  "school",
  "office",
  "warehouse",
  "depot",
  "data-center",
  "retail",
  "hospital",
  "industrial",
  "residential",
  "parking",
  "carport",
  "generic",
  "cold-storage",
  "agricultural",
  "ev-hub",
  "substation",
  "manufacturing",
] as const;

export type CanonicalBuildingUse = (typeof CANONICAL_BUILDING_USES)[number];

const CANONICAL_BUILDING_USE_SET = new Set<string>(CANONICAL_BUILDING_USES);

// Keep the standalone MCP package in sync with LayoutModel's building finishes.
const BUILDING_FINISHES = {
  facade_material: ["brick", "masonry", "metal-panel", "precast", "glass", "tilt-up", "cmu", "stucco", "wood", "concrete"],
  roof_finish: ["metal", "tile", "flat"],
};

function buildingFinish(op: Record<string, unknown>, field: keyof typeof BUILDING_FINISHES): string | undefined {
  const value = op[field];
  if (value === undefined) return undefined;
  const choices = BUILDING_FINISHES[field];
  if (typeof value !== "string" || !choices.includes(value)) {
    throw new ToolInputError(`upsert_building: ${field} must be one of ${choices.join(", ")}`);
  }
  return value;
}

export const MAX_SAWTOOTH_BAYS = 32;

const point = z.tuple([z.number(), z.number()]);
const importedMesh = z.object({
  revision: z.union([z.string(), z.number()]).optional(),
  faces: z.array(z.object({
    id: z.string().min(1),
    footprintPolygon: z.array(point).min(3),
    vertices: z.array(z.object({ position: point, height: z.number() })).optional(),
    planeNormal: z.tuple([z.number(), z.number(), z.number()]),
    tiltDeg: z.number(),
    azimuthDeg: z.number(),
    areaSqM: z.number().positive(),
    elevationM: z.number().optional(),
  })),
});

export type RoofStyle =
  | ({ type: "imported_mesh" } & z.infer<typeof importedMesh>)
  | { type: "flat" }
  | { type: "hip"; ridgeHeight: number }
  | { type: "shed"; ridgeHeight: number; slopeAngleDeg: number }
  | { type: "gable"; ridgeHeight: number; ridgeAngleDeg?: number }
  | { type: "barrel"; ridgeHeight: number; ridgeAngleDeg?: number }
  | { type: "sawtooth"; ridgeHeight: number; bays?: number; orientationDeg?: number };

function normalizeHyphenToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function resolveBuildingUse(raw: unknown, opName: string): CanonicalBuildingUse | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new ToolInputError(`${opName}: building use must be a non-empty string. Valid uses: ${CANONICAL_BUILDING_USES.join(", ")}`);
  }
  const normalized = normalizeHyphenToken(raw);
  if (!CANONICAL_BUILDING_USE_SET.has(normalized)) {
    throw new ToolInputError(`${opName}: unknown building use '${raw}'. Valid uses: ${CANONICAL_BUILDING_USES.join(", ")}`);
  }
  return normalized as CanonicalBuildingUse;
}

function requirePositiveFinite(raw: unknown, field: string, ctx: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new ToolInputError(`${ctx}: ${field} must be a positive finite number`);
  }
  return raw;
}

function requireAngleDeg(raw: unknown, field: string, ctx: string): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw >= 360) {
    throw new ToolInputError(`${ctx}: ${field} must be a finite number in [0, 360)`);
  }
  return raw;
}

function parseParapetM(obj: Record<string, unknown>, ctx: string): number | undefined {
  const raw = obj.parapet_m ?? obj.parapetM;
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new ToolInputError(`${ctx}: parapet_m must be a non-negative finite number`);
  }
  return raw;
}

function parseRoof(raw: unknown, ctx: string): RoofStyle | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolInputError(`${ctx}: roof must be an object with a valid type (flat, hip, shed, gable, barrel, sawtooth, imported_mesh)`);
  }
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  switch (type) {
    case "imported-mesh":
    case "imported_mesh": {
      const mesh = importedMesh.safeParse(obj);
      if (!mesh.success) throw new ToolInputError(`${ctx}: invalid imported_mesh roof`, mesh.error.issues);
      return { type: "imported_mesh", ...mesh.data };
    }
    case "flat":
      return { type: "flat" };
    case "hip": {
      const ridgeHeight = requirePositiveFinite(obj.ridge_height_m ?? obj.ridgeHeight, "roof.ridge_height_m", ctx);
      return { type: "hip", ridgeHeight };
    }
    case "shed": {
      const ridgeHeight = requirePositiveFinite(obj.ridge_height_m ?? obj.ridgeHeight, "roof.ridge_height_m", ctx);
      const slopeAngleDeg = requireAngleDeg(obj.slope_angle_deg ?? obj.slopeAngleDeg, "roof.slope_angle_deg", ctx);
      return { type: "shed", ridgeHeight, slopeAngleDeg };
    }
    case "gable":
    case "barrel": {
      const ridgeHeight = requirePositiveFinite(obj.ridge_height_m ?? obj.ridgeHeight, "roof.ridge_height_m", ctx);
      const rawAngle = obj.ridge_angle_deg ?? obj.ridgeAngleDeg;
      const ridgeAngleDeg = rawAngle !== undefined ? requireAngleDeg(rawAngle, "roof.ridge_angle_deg", ctx) : undefined;
      return { type, ridgeHeight, ...(ridgeAngleDeg !== undefined ? { ridgeAngleDeg } : {}) };
    }
    case "sawtooth": {
      const ridgeHeight = requirePositiveFinite(obj.ridge_height_m ?? obj.ridgeHeight, "roof.ridge_height_m", ctx);
      let bays: number | undefined;
      if (obj.bays !== undefined) {
        if (typeof obj.bays !== "number" || !Number.isInteger(obj.bays) || obj.bays < 1 || obj.bays > MAX_SAWTOOTH_BAYS) {
          throw new ToolInputError(`${ctx}: roof.bays must be a positive integer up to ${MAX_SAWTOOTH_BAYS}`);
        }
        bays = obj.bays;
      }
      const rawOrient = obj.orientation_deg ?? obj.orientationDeg;
      const orientationDeg = rawOrient !== undefined ? requireAngleDeg(rawOrient, "roof.orientation_deg", ctx) : undefined;
      return {
        type: "sawtooth",
        ridgeHeight,
        ...(bays !== undefined ? { bays } : {}),
        ...(orientationDeg !== undefined ? { orientationDeg } : {}),
      };
    }
    default:
      throw new ToolInputError(`${ctx}: unknown roof type '${String(obj.type ?? "")}'. Valid types: flat, hip, shed, gable, barrel, sawtooth, imported_mesh`);
  }
}

function resolveEquipmentCategory(raw: string, opName: string): { category: CanonicalEquipmentCategory; warning?: string } {
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (CANONICAL_CATEGORY_SET.has(normalized)) {
    const category = normalized as CanonicalEquipmentCategory;
    if (normalized === raw) return { category };
    return { category, warning: `normalized category '${raw}' to '${category}'` };
  }
  const alias = EQUIPMENT_CATEGORY_ALIASES[normalized];
  if (alias) {
    const suffix = alias.hint ? ` (${alias.hint})` : "";
    return { category: alias.canonical, warning: `normalized category '${raw}' to '${alias.canonical}'${suffix}` };
  }
  const solarHint = normalized === "solar_array" || normalized === "pv_array" ? " (use upsert_solar_array for solar arrays)" : "";
  throw new ToolInputError(
    `${opName}: unknown category '${raw}'${solarHint}. Valid categories: ${CANONICAL_EQUIPMENT_CATEGORIES.join(", ")}`,
  );
}

function addWarning(change: EntityChange, warning: string | undefined): void {
  if (!warning) return;
  change.warnings = change.warnings ? [...change.warnings, warning] : [warning];
}

function extractSiteLocation(data: Record<string, unknown>, opts: ApplyOptions): LngLat | undefined {
  if (opts.siteLocation && Number.isFinite(opts.siteLocation.lat) && Number.isFinite(opts.siteLocation.lng)) {
    return [opts.siteLocation.lng, opts.siteLocation.lat];
  }
  const project = data.project as { latitude?: unknown; longitude?: unknown } | undefined;
  const lat = optNumber(project?.latitude);
  const lng = optNumber(project?.longitude);
  if (lat !== undefined && lng !== undefined) return [lng, lat];
  return undefined;
}

function distanceWarning(point: LngLat, kind: string, siteRef: LngLat | undefined, entities: StoredEntity[]): string | undefined {
  if (siteRef) {
    const km = haversineKm(point, siteRef);
    if (km > DISTANT_WARNING_KM) {
      return `placed ${km.toFixed(1)} km from site coordinates (${siteRef[1].toFixed(4)}, ${siteRef[0].toFixed(4)}); verify [lng, lat] order and location`;
    }
  }
  if (kind !== "site-boundary") {
    const boundary = entities.find((e) => e.kind === "site-boundary");
    if (boundary) {
      const ref = worldAnchor(boundary, entities);
      const km = haversineKm(point, ref);
      if (km > DISTANT_WARNING_KM) {
        return `placed ${km.toFixed(1)} km from site boundary (${ref[1].toFixed(4)}, ${ref[0].toFixed(4)}); verify [lng, lat] order and location`;
      }
    }
  }
  return undefined;
}

export interface ApplyOptions {
  now?: () => number;
  latitudeHint?: number;
  siteLocation?: { lat: number; lng: number };
}

const mapLabel = z.strictObject({
  op: z.literal("patch"), id: z.string().regex(/\S/), label: z.string().regex(/\S/),
});

export function applyMapOperations(data: Record<string, unknown>, operations: Record<string, unknown>[], opts: ApplyOptions = {}): { data: Record<string, unknown>; changes: EntityChange[] } {
  const entities: StoredEntity[] = Array.isArray(data.entities) ? (structuredClone(data.entities) as StoredEntity[]) : [];
  const changes: EntityChange[] = [];
  if (operations.some(op => op.op === "patch")) {
    const seen = new Set<string>();
    for (const op of operations) {
      const parsed = mapLabel.safeParse(op);
      if (!parsed.success) throw new ToolInputError("Use a separate batch of map patch operations with only id and label");
      const { id, label } = parsed.data;
      const matches = entities.filter(e => e.id === id);
      const entity = matches[0];
      if (!entity || matches.length !== 1 || seen.has(id)) throw new ToolInputError("Missing or duplicate map target " + id);
      seen.add(id);
      entity.label = label;
      changes.push({ op: "patch", id, label, kind: entity.kind, action: "updated" });
    }
    return { data: { ...data, entities }, changes };
  }
  const now = opts.now ?? Date.now;
  const siteRef = extractSiteLocation(data, opts);

  const upsertPolygon = (
    op: Record<string, unknown>,
    kind: string,
    prefix: string,
    label: string,
    extra: (
      ring: LngLat[],
      id: string,
      existing: StoredEntity | undefined,
      parent: StoredEntity | undefined,
      position: ReturnType<typeof placementOf>,
    ) => Record<string, unknown>,
  ): StoredEntity => {
    const ring = requireRing(op, label);
    const existingIdx = typeof op.id === "string" ? entities.findIndex((e) => e.id === op.id) : -1;
    const existing = existingIdx >= 0 ? entities[existingIdx] : undefined;
    if (existing && existing.kind !== kind) throw new ToolInputError(`${label}: entity ${existing.id} is a ${existing.kind}, not a ${kind}`);
    const id = existing?.id ?? (typeof op.id === "string" && op.id.length > 0 ? op.id : newEntityId(prefix, now));
    const anchor = polygonAnchor(ring);
    const position = placementOf(op, kind, anchor, existing, entities);
    const entity: StoredEntity = {
      ...(existing ?? {}),
      id,
      kind,
      label: optString(op.label) ?? existing?.label ?? defaultLabel(kind, entities),
      ...position,
      geometry: toStoredPolygon(id, ring, anchor),
      ...(optString(op.site_id) ? { siteId: optString(op.site_id) } : {}),
      ...extra(ring, id, existing, entities.find(e => e.id === position.parent), position),
    };
    if (existing) entities[existingIdx] = entity;
    else entities.push(entity);
    const change: EntityChange = { op: String(op.op), id, kind, action: existing ? "updated" : "created", label: entity.label, area_m2: Math.round(areaSqM(ring)) };
    if (kind === "solar-array") {
      change.modules = entity.moduleCount as number;
      change.kwdc = entity.totalCapacityKw as number;
      if ((entity.moduleCount as number) === 0) addWarning(change, "no module fits inside the ring after the setback; enlarge it or lower setback_m");
    }
    addWarning(change, distanceWarning(anchor, kind, siteRef, entities));
    changes.push(change);
    return entity;
  };

  const kindOf = (id: string | undefined) => (id ? entities.find((e) => e.id === id)?.kind : undefined);

  type BuiltEquipment = { entity: StoredEntity; change: EntityChange; existingIdx: number };

  /** The equipment entity an op makes, not yet written to `entities`. */
  const buildEquipment = (op: Record<string, unknown>, opName: string, mode: "place" | "update"): BuiltEquipment => {
    const requestedId = optString(op.id);
    const existingIdx = requestedId ? entities.findIndex((e) => e.id === requestedId) : -1;
    const existing = existingIdx >= 0 ? entities[existingIdx] : undefined;
    if (mode === "update" && !requestedId) throw new ToolInputError(`${opName}: id of an existing equipment entity is required`);
    if (mode === "update" && !existing) {
      throw new ToolInputError(`${opName}: no equipment with id ${requestedId}; create it with place_equipment`, {
        known_ids: entities.filter((e) => e.kind === "equipment").slice(0, 50).map((e) => e.id),
      });
    }
    if (existing && existing.kind !== "equipment") throw new ToolInputError(`${opName}: entity ${existing.id} is a ${existing.kind}, not equipment`);
    const patch = parseEquipmentLayout(op, opName);

    const rawLng = op.lng ?? op.longitude;
    const rawLat = op.lat ?? op.latitude;
    const placed = existing !== undefined && hasPlacedAnchor(existing);
    const world = mode === "update" && placed ? worldAnchor(existing!, entities) : undefined;
    const lng = rawLng === undefined && world ? world[0] : optNumber(rawLng);
    const lat = rawLat === undefined && world ? world[1] : optNumber(rawLat);
    if (lng === undefined || lat === undefined || lng < -180 || lng > 180 || lat < -90 || lat > 90) throw new ToolInputError(`${opName}: needs finite lng/lat within range`);

    const rawCategory = optString(op.category) ?? (mode === "place" ? optString(existing?.category) : undefined);
    if (!rawCategory && mode === "place") {
      throw new ToolInputError(`${opName}: category is required (valid: ${CANONICAL_EQUIPMENT_CATEGORIES.join(", ")})`);
    }
    const resolved = rawCategory ? resolveEquipmentCategory(rawCategory, opName) : undefined;
    const category = resolved?.category ?? String(existing!.category ?? "");

    const rawEnergy = op.energy_kwh ?? op.energyKwh;
    if (rawEnergy !== undefined) requirePositiveFinite(rawEnergy, "energy_kwh", opName);
    const opProperties = op.properties && typeof op.properties === "object" && !Array.isArray(op.properties) ? (op.properties as Record<string, unknown>) : undefined;
    const baseProperties = (existing?.properties ?? {}) as Record<string, unknown>;
    const catalogueOnly = opProperties !== undefined && hasCatalogueOnlyProperties(op);
    const restated = catalogueOnly ? statedRatingKeys(op) : new Set<string>();
    const kept = Object.fromEntries(Object.entries(baseProperties).filter(([k]) => !restated.has(k)));
    const properties: Record<string, unknown> = {
      ...kept,
      ...opProperties,
      ...(rawEnergy !== undefined ? { energy_kwh: rawEnergy } : {}),
    };
    syncCapacityAliases(properties, rawEnergy !== undefined ? { ...(opProperties ?? {}), energy_kwh: rawEnergy } : opProperties);

    const detach = mode === "update" && ["parent_id", "parentId", "parent"].some((k) => op[k] === null);
    const elevationM = patch.elevationM ?? (placed ? absoluteAnchor(existing!, entities).elevationM : 0);
    const placeOp = detach ? { elevation_m: elevationM } : { ...op, elevation_m: elevationM };
    const placement = placementOf(placeOp, "equipment", [lng, lat], detach ? undefined : existing, entities);

    const ratedPowerKw = optNumber(op.rated_power_kw) ?? (existing?.ratedPowerKw as number | undefined);
    const layout = mergeEquipmentLayout({
      existing: existing?.layout as EquipmentLayout | undefined,
      patch,
      previousCategory: existing ? String(existing.category ?? "") : undefined,
      category,
      previousParentKind: kindOf(existing?.parent),
      parentKind: kindOf(placement.parent),
      ratingTouched:
        ["rated_power_kw", "energy_kwh", "energyKwh"].some((k) => op[k] !== undefined) ||
        (opProperties !== undefined && RATING_PROPERTY_KEYS.some((k) => opProperties[k] !== undefined)),
      rating: { ratedPowerKw, properties },
    });

    const id = existing?.id ?? requestedId ?? newEntityId("equipment", now);
    const entity: StoredEntity = {
      catalogId: "", manufacturer: "", model: "",
      ...(existing ?? {}),
      id,
      kind: "equipment",
      label: optString(op.label) ?? optString(op.name) ?? existing?.label ?? category,
      ...placement,
      geometry: { kind: "point" },
      category,
      name: optString(op.name) ?? existing?.name ?? optString(op.label) ?? category,
      ...(optString(op.catalog_id) ? { catalogId: op.catalog_id } : {}),
      ...(optString(op.manufacturer) ? { manufacturer: op.manufacturer } : {}),
      ...(optString(op.model) ? { model: op.model } : {}),
      ...(ratedPowerKw !== undefined ? { ratedPowerKw } : {}),
      properties,
      layout,
    };
    if (!placement.parent) delete entity.parent;
    const change: EntityChange = { op: opName, id, kind: "equipment", action: existing ? "updated" : "created", label: entity.label };
    addWarning(change, resolved?.warning);
    addWarning(change, distanceWarning([lng, lat], "equipment", siteRef, entities));
    return { entity, change, existingIdx };
  };

  const upsertEquipment = (op: Record<string, unknown>, opName: string, mode: "place" | "update"): BuiltEquipment => {
    const built = buildEquipment(op, opName, mode);
    if (built.existingIdx >= 0) entities[built.existingIdx] = built.entity;
    else entities.push(built.entity);
    return built;
  };

  const placeEquipmentRow = (op: Record<string, unknown>, opName: string): void => {
    const count = op.count;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > MAX_ROW_UNITS) {
      throw new ToolInputError(`${opName}: count must be an integer from 1 to ${MAX_ROW_UNITS}`);
    }
    const start = requireLngLat(op.start, "start", opName);
    const end = op.end === undefined ? undefined : requireLngLat(op.end, "end", opName);
    const rawSpacing = op.spacing_m ?? op.spacingM;
    const spacingM = rawSpacing === undefined ? undefined : requirePositiveFinite(rawSpacing, "spacing_m", opName);
    const rawCategory = optString(op.category);
    if (!rawCategory) throw new ToolInputError(`${opName}: category is required (valid: ${CANONICAL_EQUIPMENT_CATEGORIES.join(", ")})`);
    const { category } = resolveEquipmentCategory(rawCategory, opName);
    const patch = parseEquipmentLayout(op, opName);
    const idPrefix = optString(op.id_prefix ?? op.idPrefix);
    const namePrefix = optString(op.name_prefix ?? op.namePrefix) ?? category;
    const shared = Object.fromEntries(Object.entries(op).filter(([k]) => !ROW_ONLY_KEYS.has(k)));
    const ids = Array.from({ length: count }, (_, i) => (idPrefix ? `${idPrefix}-${i + 1}` : newEntityId("equipment", now)));
    const unitOp = (i: number, [lng, lat]: LngLat, facingDeg: number) =>
      carryCatalogueMark(op, { ...shared, op: opName, id: ids[i], name: `${namePrefix}-${i + 1}`, lng, lat, facing_deg: facingDeg });
    const m = metresPerDegree(start[1]);
    const rowWarnings: string[] = [];
    let facingDeg: number;
    let points: LngLat[];
    if (end) {
      const dLng = wrapLng(end[0] - start[0]);
      const dx = dLng * m.east;
      const dy = (end[1] - start[1]) * m.north;
      const length = Math.hypot(dx, dy);
      if (length < 0.01) throw new ToolInputError(`${opName}: start and end coincide; give a distinct end or omit it and use spacing_m`);
      facingDeg = patch.facingDeg ?? normalizeDeg((Math.atan2(dy, dx) * 180) / Math.PI - 90);
      points = Array.from({ length: count }, (_, i) => {
        const t = count === 1 ? 0 : i / (count - 1);
        return [wrapLng(start[0] + dLng * t), start[1] + (end[1] - start[1]) * t] as LngLat;
      });
      if (spacingM !== undefined) rowWarnings.push(`spacing_m ignored: with end given the ${count} units are spaced evenly from start to end (${count > 1 ? (length / (count - 1)).toFixed(2) : "0"} m apart)`);
    } else {
      facingDeg = patch.facingDeg ?? 0;
      // Each unit's width as it will stand, merged over any unit the row re-places, so a re-applied row keeps its gaps.
      const widths = ids.map((_, i) => resolveEquipmentLayout(buildEquipment(unitOp(i, start, facingDeg), opName, "place").entity)?.envelope.widthM ?? 1);
      const offsets = widths.reduce<number[]>((acc, w, i) => [...acc, i === 0 ? 0 : acc[i - 1]! + (spacingM ?? (widths[i - 1]! + w) / 2 + ROW_CLEARANCE_M)], []);
      const a = ((facingDeg + 90) * Math.PI) / 180;
      points = fromLocalMetres(offsets.map((d) => [Math.cos(a) * d, Math.sin(a) * d] as XY), start).map(([lng, lat]) => [wrapLng(lng), lat] as LngLat);
    }
    const placed = points.map((point, i) => upsertEquipment(unitOp(i, point, facingDeg), opName, "place"));
    const order = new Map(placed.map(({ entity }, i) => [entity.id, i]));
    placed.forEach(({ entity, change }, i) => {
      for (const w of rowWarnings) addWarning(change, w);
      for (const w of checkEquipmentClearances(entity, entities, (other) => (order.get(other.id) ?? -1) < i)) addWarning(change, w);
      changes.push(change);
    });
  };

  for (const op of operations) {
    const name = String(op.op ?? "");
    switch (name) {
      case "upsert_site_boundary": {
        const existingBoundary = entities.find((e) => e.kind === "site-boundary");
        const boundary = existingBoundary && typeof op.id !== "string" ? { ...op, id: existingBoundary.id } : op;
        upsertPolygon(boundary, "site-boundary", "boundary", name, () => ({}));
        break;
      }
      case "upsert_building": {
        const use = resolveBuildingUse(op.use, name);
        const facadeMaterial = buildingFinish(op, "facade_material");
        const roofFinish = buildingFinish(op, "roof_finish");
        const opRoof = parseRoof(op.roof, name);
        const opParapetM = parseParapetM(op, name);
        const rawOpWallHeight = op.wall_height_m ?? op.wallHeight;
        const opWallHeight = rawOpWallHeight !== undefined ? requirePositiveFinite(rawOpWallHeight, "wall_height_m", name) : undefined;
        let opStoreys: number | undefined;
        if (op.storeys !== undefined) {
          if (typeof op.storeys !== "number" || !Number.isInteger(op.storeys) || op.storeys < 1) {
            throw new ToolInputError(`${name}: storeys must be a positive integer`);
          }
          opStoreys = op.storeys;
        }
        const rawOpSetback = op.setback_m ?? op.setbackM;
        let opSetbackM: number | undefined;
        if (rawOpSetback !== undefined) {
          if (typeof rawOpSetback !== "number" || !Number.isFinite(rawOpSetback) || rawOpSetback < 0) {
            throw new ToolInputError(`${name}: setback_m must be a non-negative finite number`);
          }
          opSetbackM = rawOpSetback;
        }
        const rawBlocks = op.blocks;
        let parsedBlocks: Array<{
          id?: string | undefined;
          label?: string | undefined;
          ring: LngLat[];
          wallHeight?: number | undefined;
          storeys?: number | undefined;
          parapetM?: number | undefined;
          setbackM?: number | undefined;
          elevationM?: number | undefined;
          roof?: RoofStyle | undefined;
        }> | undefined;
        if (rawBlocks !== undefined) {
          if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
            throw new ToolInputError(`${name}: blocks must be a non-empty array when provided`);
          }
          parsedBlocks = rawBlocks.map((entry, i) => {
            const blockCtx = `${name}.blocks[${i}]`;
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              throw new ToolInputError(`${blockCtx}: block entry must be an object`);
            }
            const b = entry as Record<string, unknown>;
            const blockRing = requireRing(b, blockCtx);
            const rawWallHeight = b.wall_height_m ?? b.wallHeight;
            const wallHeight = rawWallHeight !== undefined ? requirePositiveFinite(rawWallHeight, "wall_height_m", blockCtx) : undefined;
            let storeys: number | undefined;
            if (b.storeys !== undefined) {
              if (typeof b.storeys !== "number" || !Number.isInteger(b.storeys) || b.storeys < 1) {
                throw new ToolInputError(`${blockCtx}: storeys must be a positive integer`);
              }
              storeys = b.storeys;
            }
            const rawSetback = b.setback_m ?? b.setbackM;
            let setbackM: number | undefined;
            if (rawSetback !== undefined) {
              if (typeof rawSetback !== "number" || !Number.isFinite(rawSetback) || rawSetback < 0) {
                throw new ToolInputError(`${blockCtx}: setback_m must be a non-negative finite number`);
              }
              setbackM = rawSetback;
            }
            const rawElev = b.elevation_m ?? b.elevationM;
            let elevationM: number | undefined;
            if (rawElev !== undefined) {
              if (typeof rawElev !== "number" || !Number.isFinite(rawElev)) {
                throw new ToolInputError(`${blockCtx}: elevation_m must be a finite number`);
              }
              elevationM = rawElev;
            }
            return {
              id: optString(b.id),
              label: optString(b.label),
              ring: blockRing,
              wallHeight,
              storeys,
              parapetM: parseParapetM(b, blockCtx),
              setbackM,
              elevationM,
              roof: parseRoof(b.roof, blockCtx),
            };
          });
        }
        // Pre-validate block ids and orphan dependencies before mutating entities.
        const existingBuilding = typeof op.id === "string" ? entities.find((e) => e.id === op.id) : undefined;
        if (existingBuilding && existingBuilding.kind !== "building") {
          throw new ToolInputError(`${name}: entity ${existingBuilding.id} is a ${existingBuilding.kind}, not a building`);
        }
        const previewBuildingId = existingBuilding?.id ?? (typeof op.id === "string" && op.id.length > 0 ? op.id : undefined);
        if (parsedBlocks) {
          const seenIds = new Set<string>();
          for (let i = 0; i < parsedBlocks.length; i++) {
            const blockId = parsedBlocks[i]!.id ?? (previewBuildingId ? `${previewBuildingId}:block-${i}` : `__auto_${i}`);
            if (seenIds.has(blockId)) {
              throw new ToolInputError(`${name}: duplicate block id '${blockId}'`);
            }
            seenIds.add(blockId);
            if (parsedBlocks[i]!.id || previewBuildingId) {
              const existingBlock = entities.find((e) => e.id === blockId);
              if (existingBlock && (existingBlock.kind !== "block" || existingBlock.parent !== previewBuildingId)) {
                throw new ToolInputError(`${name}: entity ${existingBlock.id} is not a block of building ${previewBuildingId ?? "(new)"}`);
              }
            }
          }
        }
        let staleBlockIds: Set<string> | undefined;
        if (existingBuilding) {
          const nextBlockIds = parsedBlocks
            ? new Set(parsedBlocks.map((b, i) => b.id ?? `${existingBuilding.id}:block-${i}`))
            : new Set([`${existingBuilding.id}:block-0`]);
          staleBlockIds = new Set(
            entities.filter((e) => e.kind === "block" && e.parent === existingBuilding.id && !nextBlockIds.has(e.id)).map((e) => e.id),
          );
          if (staleBlockIds.size > 0) {
            if (!parsedBlocks && op.replace_blocks !== true) {
              throw new ToolInputError("Omitting blocks would remove " + [...staleBlockIds].join(", ") +
                ". Supply the retained blocks or use replace_blocks:true to switch to one block.");
            }
            const referencedBlocks = new Set<string>();
            const dependents: StoredEntity[] = [];
            for (const e of entities) {
              if (staleBlockIds.has(e.id)) continue;
              const parentHit = e.parent !== undefined && staleBlockIds.has(e.parent);
              const faceHit = typeof e.parentFaceId === "string" && staleBlockIds.has(e.parentFaceId);
              if (parentHit || faceHit) {
                dependents.push(e);
                if (parentHit && e.parent) referencedBlocks.add(e.parent);
                if (faceHit && typeof e.parentFaceId === "string") referencedBlocks.add(e.parentFaceId);
              }
            }
            if (dependents.length > 0) {
              throw new ToolInputError(
                `${name}: cannot remove block(s) [${[...referencedBlocks].join(", ")}] while dependent entities reference them: [${dependents.map((d) => d.id).join(", ")}]. Reassign or delete those entities first.`,
                { blocked_by: dependents.map((d) => ({ id: d.id, kind: d.kind, parent: d.parent, parentFaceId: d.parentFaceId })) },
              );
            }
          }
        }
        const building = upsertPolygon(op, "building", "building", name, (_ring, _id, existing) => ({
          ...(use !== undefined ? { use } : {}),
          ...(facadeMaterial !== undefined ? { facadeMaterial } : {}),
          ...(roofFinish !== undefined ? { roofFinish } : {}),
          ...(optNumber(op.storey_height_m) !== undefined ? { storeyHeightM: op.storey_height_m } : {}),
          ...(!existing || (use !== undefined && typeof existing.typeSource !== "object")
            ? { typeSource: { kind: "user", confidence: "high" } }
            : {}),
        }));
        if (parsedBlocks) {
          const buildingWorld = worldAnchor(building, entities);
          const keepIds = new Set<string>();
          for (let i = 0; i < parsedBlocks.length; i++) {
            const spec = parsedBlocks[i]!;
            const blockId = spec.id ?? `${building.id}:block-${i}`;
            keepIds.add(blockId);
            const blockIdx = entities.findIndex((e) => e.id === blockId);
            const existingBlock = blockIdx >= 0 ? entities[blockIdx]! : undefined;
            const storeys = spec.storeys ?? opStoreys;
            const parapetM = spec.parapetM ?? opParapetM;
            const setbackM = spec.setbackM ?? opSetbackM;
            const roof = spec.roof ?? opRoof;
            // Studio's Scene renders every child block relative to its building's world anchor
            // (ignoring horizontal child anchor offsets), so store outerRing vertices relative
            // to buildingWorld with a zero horizontal child anchor.
            const block: StoredEntity = {
              ...(existingBlock ?? {}),
              id: blockId,
              kind: "block",
              parent: building.id,
              label: spec.label ?? existingBlock?.label ?? `Block ${i + 1}`,
              anchor: {
                lng: 0,
                lat: 0,
                elevationM: spec.elevationM ?? existingBlock?.anchor.elevationM ?? 0,
              },
              geometry: toStoredPolygon(blockId, spec.ring, buildingWorld),
              ...(building.siteId ? { siteId: building.siteId } : {}),
              wallHeight: spec.wallHeight ?? opWallHeight ?? (existingBlock ? (existingBlock.wallHeight as number) : 8),
              ...(storeys !== undefined ? { storeys } : {}),
              ...(parapetM !== undefined ? { parapetM } : {}),
              ...(setbackM !== undefined ? { setbackM } : {}),
              ...(roof !== undefined ? { roof } : {}),
            };
            if (blockIdx >= 0) entities[blockIdx] = block;
            else entities.push(block);
          }
          for (let i = entities.length - 1; i >= 0; i--) {
            const e = entities[i]!;
            if (e.kind === "block" && e.parent === building.id && !keepIds.has(e.id)) {
              entities.splice(i, 1);
            }
          }
        } else {
          const blockId = `${building.id}:block-0`;
          const blockIdx = entities.findIndex((e) => e.id === blockId);
          const block: StoredEntity = {
            ...(blockIdx >= 0 ? entities[blockIdx]! : {}),
            id: blockId,
            kind: "block",
            parent: building.id,
            label: entities[blockIdx]?.label ?? "Block 1",
            anchor: { lng: 0, lat: 0, elevationM: 0 },
            geometry: building.geometry,
            ...(building.siteId ? { siteId: building.siteId } : {}),
            wallHeight: opWallHeight ?? (blockIdx >= 0 ? (entities[blockIdx]!.wallHeight as number) : 8),
            ...(opStoreys !== undefined ? { storeys: opStoreys } : {}),
            ...(opParapetM !== undefined ? { parapetM: opParapetM } : {}),
            ...(opSetbackM !== undefined ? { setbackM: opSetbackM } : {}),
            ...(opRoof !== undefined ? { roof: opRoof } : {}),
          };
          if (blockIdx >= 0) entities[blockIdx] = block;
          else entities.push(block);
          if (staleBlockIds && staleBlockIds.size > 0) {
            for (let i = entities.length - 1; i >= 0; i--) {
              if (staleBlockIds.has(entities[i]!.id)) entities.splice(i, 1);
            }
          }
        }
        break;
      }
      case "upsert_solar_array": {
        let multiBlockWarning: string | undefined;
        upsertPolygon(op, "solar-array", "solar", name, (ring, _id, existing, parent, position) => {
          const explicitFaceId = op.parent_face_id ?? op.parentFaceId ?? existing?.parentFaceId;
          let face: StoredEntity | undefined;
          let autoBoundFace = false;
          if (explicitFaceId !== undefined) {
            face = entities.find(e => e.id === explicitFaceId);
            if (parent?.kind !== "building" || face?.kind !== "block" || face.parent !== parent.id) {
              throw new ToolInputError("parentFaceId requires a building parentId and a block of that building");
            }
            if (face.roof && (face.roof as { type: string }).type !== "flat") {
              throw new ToolInputError("Pitched roof needs a resolved roofSurface");
            }
          } else if (parent?.kind === "building") {
            const blocks = entities.filter(e => e.kind === "block" && e.parent === parent.id);
            if (blocks.length === 1) {
              const candidate = blocks[0]!;
              const roofType = typeof candidate.roof === "object" && candidate.roof !== null ? (candidate.roof as { type?: string }).type : undefined;
              if (!candidate.roof || roofType === "flat") {
                face = candidate;
                autoBoundFace = true;
              }
            } else if (blocks.length > 1) {
              multiBlockWarning = `building '${parent.id}' has multiple blocks (${blocks.map((b) => b.id).join(", ")}); specify parent_face_id to bind rooftop elevation and setback`;
            }
          }
          const explicitElevation = optNumber(op.elevation_m ?? op.elevationM);
          const existingHasElevation = existing !== undefined && optNumber(existing.anchor?.elevationM) !== undefined;
          const blockWallHeight = autoBoundFace ? optNumber(face?.wallHeight) : undefined;
          const anchorOverride =
            autoBoundFace && explicitElevation === undefined && !existingHasElevation && blockWallHeight !== undefined
              ? { anchor: { ...position.anchor, elevationM: (optNumber(face?.anchor?.elevationM) ?? 0) + blockWallHeight } }
              : {};
          const placement = (optString(op.placement) ?? existing?.placement ?? (parent?.kind === "building" ? "roof" : "ground")) as "roof" | "ground" | "carport";
          for (const key of ["module_wattage", "moduleWattage", "module_width_m", "moduleWidth", "module_height_m", "moduleHeight",
            "tilt_deg", "tiltDeg", "azimuth_deg", "azimuthDeg", "row_spacing_m", "rowSpacing", "setback_m", "setbackM", "layout_rotation_deg", "layoutRotationDeg"]) {
            if (op[key] !== undefined && !Number.isFinite(op[key])) throw new ToolInputError(key + " must be a finite number");
          }
          const moduleWattage = optNumber(op.module_wattage ?? op.moduleWattage) ?? (existing?.moduleWattage as number | undefined) ?? DEFAULT_MODULE.moduleWattage;
          const moduleWidth = optNumber(op.module_width_m ?? op.moduleWidth) ?? (existing?.moduleWidth as number | undefined) ?? DEFAULT_MODULE.moduleWidth;
          const moduleHeight = optNumber(op.module_height_m ?? op.moduleHeight) ?? (existing?.moduleHeight as number | undefined) ?? DEFAULT_MODULE.moduleHeight;
          const racking = defaultRacking(placement, opts.latitudeHint ?? polygonAnchor(ring)[1]);
          const tiltDeg = optNumber(op.tilt_deg ?? op.tiltDeg) ?? (existing?.tiltDeg as number | undefined) ?? racking.tiltDeg;
          const azimuthDeg = optNumber(op.azimuth_deg ?? op.azimuthDeg) ?? (existing?.azimuthDeg as number | undefined) ?? racking.azimuthDeg;
          const rowSpacing = optNumber(op.row_spacing_m ?? op.rowSpacing) ?? (existing?.rowSpacing as number | undefined) ?? DEFAULT_ROW_SPACING_M;
          const setbackM = optNumber(op.setback_m ?? op.setbackM) ?? (existing?.setbackM as number | undefined) ?? DEFAULT_SETBACK_M;
          const orientation = (optString(op.orientation) ?? existing?.orientation ?? "portrait") as "portrait" | "landscape";
          if (!["roof", "ground", "carport"].includes(placement) || !["portrait", "landscape"].includes(orientation) || setbackM < 0) {
            throw new ToolInputError("Invalid solar placement, orientation or setback");
          }
          const onRoof = parent?.kind === "building";
          const keepouts: LngLat[][] = [];
          for (const e of entities) {
            if (e.kind === "keepout" || (!onRoof && e.kind === "building")) {
              const outline = absoluteRing(e, entities);
              if (outline) keepouts.push(outline);
            } else if (e.kind === "block" && Array.isArray(e.roofObstructions)) {
              for (const obstruction of e.roofObstructions) if (obstruction.status === "confirmed") keepouts.push(obstruction.outline);
            } else if (!onRoof && e.kind === "equipment" && !e.parent) {
              const pad = equipmentPad(e);
              if (pad) keepouts.push(pad);
            }
          }
          const layoutRotationDeg = optNumber(op.layout_rotation_deg ?? op.layoutRotationDeg ?? existing?.layoutRotationDeg);
          let fill;
          try {
            fill = fillSolarArray({
              ring: [...ring, ring[0]!], keepouts, placement, moduleWattage, moduleWidth, moduleHeight, orientation,
              tiltDeg, azimuthDeg, rowSpacing, setbackM: Math.max(setbackM, optNumber(face?.setbackM) ?? 0),
              parentFaceId: face?.id, layoutRotationDeg: layoutRotationDeg ?? 0,
            });
          } catch (err) {
            if (err instanceof RangeError) throw new ToolInputError(err.message);
            throw err;
          }
          const rackingKind = placement === "carport" ? "carport" : "fixed-tilt";
          return {
            ...anchorOverride,
            placement,
            ...(face ? { parentFaceId: face.id } : {}),
            ...(layoutRotationDeg !== undefined ? { layoutRotationDeg } : {}),
            moduleId: optString(op.module_id) ?? existing?.moduleId ?? DEFAULT_MODULE.moduleId,
            moduleWattage,
            moduleWidth,
            moduleHeight,
            racking: { kind: rackingKind, tiltDeg, azimuthDeg },
            tiltDeg,
            azimuthDeg,
            rackingType: rackingKind === "carport" ? "carport" : "fixed_tilt",
            rowSpacing,
            orientation,
            setbackM,
            moduleCount: fill.moduleCount,
            totalCapacityKw: fill.totalCapacityKw,
            areaSqM: fill.areaSqM,
          };
        });
        if (multiBlockWarning) addWarning(changes.at(-1)!, multiBlockWarning);
        break;
      }
      case "upsert_keepout": {
        upsertPolygon(op, "keepout", "keepout", name, () => ({ ...(optString(op.reason) ? { reason: op.reason } : {}) }));
        break;
      }
      case "place_equipment": {
        const { entity, change } = upsertEquipment(op, name, "place");
        for (const w of checkEquipmentClearances(entity, entities)) addWarning(change, w);
        changes.push(change);
        break;
      }
      case "update_equipment":
      case "move_equipment": {
        const { entity, change } = upsertEquipment(op, name, "update");
        for (const w of checkEquipmentClearances(entity, entities)) addWarning(change, w);
        changes.push(change);
        break;
      }
      case "place_equipment_row": {
        placeEquipmentRow(op, name);
        break;
      }
      case "delete_entity": {
        const id = optString(op.id);
        if (!id) throw new ToolInputError(`${name}: id is required`);
        const idx = entities.findIndex((e) => e.id === id);
        if (idx < 0) throw new ToolInputError(`${name}: no entity with id ${id}`, { known_ids: entities.slice(0, 50).map((e) => e.id) });
        const removed = entities[idx]!;
        const drop = new Set([id]);
        for (const parent of drop) {
          for (const child of entities) if (child.parent === parent) drop.add(child.id);
        }
        for (let i = entities.length - 1; i >= 0; i--) if (drop.has(entities[i]!.id)) entities.splice(i, 1);
        changes.push({ op: name, id, kind: removed.kind, action: "deleted", label: removed.label, children_deleted: drop.size - 1 });
        break;
      }
      default:
        throw new ToolInputError(`map: unknown op '${name}'. Known: patch, upsert_site_boundary, upsert_building, upsert_solar_array, upsert_keepout, place_equipment, update_equipment, move_equipment, place_equipment_row, delete_entity`);
    }
  }

  // persistedEntity: hydrated arrays may have panels or an empty pending list.
  // Keep nameplate stats even when the document has no computed panel list.
  const touched = new Set(changes.map(change => change.id));
  for (const entity of entities) if (entity.kind === "solar-array" && touched.has(entity.id)) delete entity.panels;
  const next: Record<string, unknown> = { ...data, entities, equipment: derivedEquipment(entities) };
  if (typeof next.schemaVersion !== "number") next.schemaVersion = 6;
  return { data: next, changes };
}

function defaultLabel(kind: string, entities: StoredEntity[]): string {
  const n = entities.filter((e) => e.kind === kind).length + 1;
  const names: Record<string, string> = { "site-boundary": "Site boundary", building: "Building", "solar-array": "Solar array", keepout: "Keepout", equipment: "Equipment" };
  return `${names[kind] ?? kind} ${n}`;
}

export function derivedEquipment(entities: StoredEntity[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const e of entities) {
    if (e.kind === "equipment") {
      const category = String(e.category ?? "equipment");
      out.push({ id: e.id, kind: category.replace(/-/g, "_"), category, name: e.name ?? e.label, manufacturer: e.manufacturer, model: e.model, rated_power_kw: e.ratedPowerKw, properties: e.properties ?? {} });
    } else if (e.kind === "solar-array") {
      out.push({ id: e.id, kind: "solar_array", category: "solar_array", name: e.label, rated_power_kw: e.totalCapacityKw, properties: { module_id: e.moduleId, module_count: e.moduleCount, module_wattage: e.moduleWattage, placement: e.placement } });
    }
  }
  return out;
}
