/**
 * Interior layout edits on a design document (`data.layout`, matching
 * `voltra.layout/1` in `Web/Libraries/LayoutModel/src/model.ts`).
 *
 * Coordinates for levels, rooms, yards, placements, and routes are in local
 * site-plan metres relative to `layout.geo`. Building footprints and massing
 * blocks from map entities (`data.entities`) are projected to match Studio's
 * `designLayout()` / `toMassing()` so edits survive Studio web saves cleanly.
 */
import {
  bbox,
  centroid,
  type LngLat,
  metresPerDegree,
  pointInRing,
  pointInsideOrOn,
  RAD_PER_DEG,
  selfIntersects,
  signedArea,
  type XY,
} from "../geometry/polygon.js";
import { ToolInputError } from "../types.js";
import {
  absoluteRing,
  CANONICAL_EQUIPMENT_CATEGORIES,
  type CanonicalEquipmentCategory,
  derivedEquipment,
  MAX_SAWTOOTH_BAYS,
  type StoredEntity,
  type StoredPolygon,
  worldAnchor,
} from "./entities.js";

export const LAYOUT_SCHEMA = "voltra.layout/1" as const;

export const ROOM_USES = [
  "electrical",
  "mechanical",
  "corridor",
  "classroom",
  "office",
  "storage",
  "gym",
  "stair",
  "data-hall",
  "other",
] as const;
export type RoomUse = (typeof ROOM_USES)[number];

export const YARD_USES = ["yard", "parking", "pad", "other"] as const;
export type YardUse = (typeof YARD_USES)[number];

export const ROUTE_KINDS = ["cable-tray", "conduit", "busway", "underground"] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];

const BUILDING_USES = new Set([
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
]);

const ROOF_OBSTRUCTION_KINDS = new Set(["hvac", "skylight", "vent", "other"]);
const HEIGHT_SOURCES = new Set(["map", "google-solar", "measured", "assumed"]);
const TYPE_SOURCES = new Set(["map", "user", "assumed"]);

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Ring = Vec2[];

export interface GeoReference {
  originLat: number;
  originLng: number;
  trueNorthBearingDeg: number;
}

export type Provenance =
  | { kind: "traced"; underlay: string; by?: string; snappedVertices: number }
  | { kind: "imported"; source: string }
  | { kind: "generated"; by: string; inputsHash: string };

export interface LayoutRoofObstruction {
  id: string;
  kind: "hvac" | "skylight" | "vent" | "other";
  outline: Ring;
  heightM: number;
  status: "suggested" | "confirmed";
}

export interface LayoutMassingBlock {
  id: string;
  outline: Ring;
  holes?: Ring[];
  baseM: number;
  heightM: number;
  roof: Record<string, unknown>;
  parapetM?: number;
  storeys?: number;
  heightSource?: Record<string, unknown>;
  facade?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface LayoutBuilding {
  id: string;
  name: string;
  footprint: Ring;
  holes?: Ring[];
  massing: LayoutMassingBlock[];
  use?: string;
  typeSource?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface LayoutLevel {
  id: string;
  buildingId: string;
  name: string;
  elevationM: number;
  heightM: number;
  outline: Ring;
  holes?: Ring[];
  provenance: Provenance;
  index?: number;
  [k: string]: unknown;
}

export interface LayoutDoor {
  id: string;
  at: Vec2;
  widthM: number;
  heightM: number;
}

export interface LayoutRoom {
  id: string;
  levelId: string;
  name: string;
  use: RoomUse;
  outline: Ring;
  heightM?: number;
  doors: LayoutDoor[];
  provenance: Provenance;
  [k: string]: unknown;
}

export interface LayoutYard {
  id: string;
  name: string;
  use: YardUse;
  outline: Ring;
  provenance: Provenance;
  [k: string]: unknown;
}

export interface LayoutElectrical {
  voltsToGround: number;
  condition: 1 | 2 | 3;
  ratedAmps?: number;
}

export interface LayoutPlacement {
  id: string;
  registerItemId: string;
  sldNodeId: string;
  tag: string;
  name?: string;
  levelId: string | null;
  roomId: string | null;
  yardId?: string;
  roofBuildingId?: string;
  footprintBuildingId?: string;
  cls: string;
  envelope: {
    depthM: number;
    widthM: number;
    heightM: number;
  };
  at: Vec2;
  baseM: number;
  facingDeg: number;
  module: { generatorId: string; params: Record<string, unknown> } | { profileRef: string };
  electrical: LayoutElectrical | null;
  [k: string]: unknown;
}

export interface LayoutRoute {
  id: string;
  kind: RouteKind;
  levelId: string | null;
  sectionM: {
    width: number;
    depth: number;
  };
  path: Vec3[];
  carries: string[];
  from: { placementId: string };
  to: { placementId: string };
  penetrations: { at: Vec2; between: [string, string] }[];
  provenance: Provenance;
  [k: string]: unknown;
}

export interface LayoutModel {
  schema: typeof LAYOUT_SCHEMA;
  siteId: string;
  geo: GeoReference;
  buildings: LayoutBuilding[];
  levels: LayoutLevel[];
  rooms: LayoutRoom[];
  yards: LayoutYard[];
  placements: LayoutPlacement[];
  routes: LayoutRoute[];
  [k: string]: unknown;
}

export interface InteriorChange {
  op: string;
  id: string;
  kind: "level" | "room" | "yard" | "placement" | "route";
  action: "created" | "updated" | "deleted";
  name?: string | undefined;
  building_id?: string | undefined;
  level_id?: string | undefined;
  room_id?: string | undefined;
  use?: string | undefined;
  area_m2?: number | undefined;
  length_m?: number | undefined;
  doors?: number | undefined;
  placements_unassigned?: number | undefined;
  equipment_id?: string | undefined;
  entity_action?: "created" | "updated" | undefined;
  renamed_from?: string | undefined;
  clearance_status?: "checked" | "unrated" | undefined;
  warnings?: string[] | undefined;
}

export interface InteriorTouched {
  buildingId?: string | undefined;
  levelId?: string | undefined;
  roomId?: string | undefined;
  equipmentId?: string | undefined;
}

export interface ApplyInteriorOptions {
  siteId?: string | undefined;
  siteLocation?: { lat: number; lng: number } | undefined;
  now?: (() => number) | undefined;
}

export interface ApplyInteriorResult {
  data: Record<string, unknown>;
  layout: LayoutModel;
  changes: InteriorChange[];
  touched: InteriorTouched;
  /** True when `data.entities` (and the derived `data.equipment`) changed and must be saved before `data.layout`. */
  entitiesChanged: boolean;
}

// --- Constants matching Web/Libraries/LayoutModel/src/{model,nec,units}.ts ---
const FT = 0.3048;
const IN = 0.0254;
export const MAX_ID_LENGTH = 200;
export const ROOM_OVERLAP_TOLERANCE_M2 = 0.01;
const MIN_RING_AREA_M2 = 0.25;
const NEC_110_26_MAX_VOLTS = 1000;
const MIN_WIDTH_M = 30 * IN;
const MIN_WIDTH_OVER_1000_V_M = 3 * FT;
const MIN_HEIGHT_M = 6.5 * FT;
const LARGE_AMPS = 1200;
const LARGE_WIDTH_M = 6 * FT;
const ENTRANCE_WIDTH_M = 24 * IN;
const ENTRANCE_HEIGHT_M = MIN_HEIGHT_M;
const DEFAULT_DOOR_WIDTH_M = 0.92;
const DEFAULT_DOOR_HEIGHT_M = 2.13;
const DEFAULT_LEVEL_HEIGHT_M = 4.0;
const DEFAULT_WALL_HEIGHT_M = 8.0;
const DEFAULT_ENVELOPE = { widthM: 1.0, depthM: 0.8, heightM: 2.0 };
const DEFAULT_VOLTS_TO_GROUND = 277;

const NEC_DEPTH_FT: readonly [number, readonly [number, number, number]][] = [
  [150, [3, 3, 3]],
  [600, [3, 3.5, 4]],
  [1000, [3, 4, 5]],
  [2500, [3, 4, 5]],
  [9000, [4, 5, 6]],
  [25000, [5, 6, 9]],
  [75000, [6, 8, 10]],
  [Number.POSITIVE_INFINITY, [8, 10, 12]],
];

const CANONICAL_CATEGORY_SET = new Set<string>(CANONICAL_EQUIPMENT_CATEGORIES);

/** Placement classes and SLD node types onto the map's canonical equipment categories (`entities.ts`). */
const CATEGORY_ALIASES: Record<string, CanonicalEquipmentCategory> = {
  inverter: "solar_inverter",
  pv_inverter: "solar_inverter",
  switchboard: "switchgear",
  panelboard: "switchgear",
  panel: "switchgear",
  main_switchboard: "switchgear",
  mcc: "switchgear",
  bess: "battery",
  ess: "battery",
  battery_rack: "battery",
  pcs: "battery_inverter",
  circuit_breaker: "breaker",
  power_meter: "meter",
  service_entrance: "meter",
  ats_switch: "ats",
  transfer_switch: "ats",
  dc_ev_charger: "ev_charger",
};

/** Studio's `EQUIPMENT_CLASSES` (`Web/Applications/Studio/src/lib/equipment/geometry/envelopes.ts`). */
const STUDIO_CLASSES = new Set([
  "transformer",
  "switchgear",
  "switchboard",
  "panelboard",
  "bess",
  "inverter",
  "ev-charger",
  "service-entrance",
  "transfer-switch",
  "ups",
  "generator",
  "gateway",
  "rack",
  "generic",
]);

const STUDIO_CLASS_ALIASES: Record<string, string> = {
  mcc: "switchgear",
  battery: "bess",
  battery_rack: "bess",
  ess: "bess",
  solar_inverter: "inverter",
  battery_inverter: "inverter",
  hybrid_inverter: "inverter",
  pv_inverter: "inverter",
  pcs: "inverter",
  ev_charger: "ev-charger",
  dc_ev_charger: "ev-charger",
  ats: "transfer-switch",
  ats_switch: "transfer-switch",
  meter: "service-entrance",
  power_meter: "service-entrance",
  solid_state_transformer: "transformer",
};

const snakeKey = (raw: string): string => raw.trim().toLowerCase().replace(/[\s-]+/g, "_");

export function canonicalCategoryOf(raw: string): CanonicalEquipmentCategory | undefined {
  const key = snakeKey(raw);
  return CANONICAL_CATEGORY_SET.has(key) ? (key as CanonicalEquipmentCategory) : CATEGORY_ALIASES[key];
}

/** The Studio model class a placement class draws as, or undefined to let Studio derive it from the category. */
export function studioClassOf(cls: string): string | undefined {
  const key = snakeKey(cls);
  const hyphen = key.replace(/_/g, "-");
  return STUDIO_CLASSES.has(hyphen) ? hyphen : STUDIO_CLASS_ALIASES[key];
}

function entityDimensionsOf(v: unknown): { widthM: number; depthM: number; heightM: number } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const d = v as Record<string, unknown>;
  const [w, de, h] = [optNumber(d.widthM), optNumber(d.depthM), optNumber(d.heightM)];
  return w !== undefined && w > 0 && de !== undefined && de > 0 && h !== undefined && h > 0 ? { widthM: w, depthM: de, heightM: h } : undefined;
}

let idCounter = 0;
function newInteriorId(prefix: string, now: () => number = Date.now): string {
  idCounter = (idCounter + 1) % 10_000;
  return `${prefix}_${now()}_${idCounter}`;
}

/**
 * Use `imported` provenance for MCP-authored interior objects so Studio's
 * `designLayout()` (`floorsOf`) never discards them as auto-generated floors.
 * Preserve existing non-generated provenance (e.g. `traced`) on updates.
 */
function authoredProvenance(existing?: Provenance): Provenance {
  if (existing && existing.kind !== "generated") return existing;
  return { kind: "imported", source: "voltra-studio-mcp" };
}

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function validateId(value: string, label: string): string {
  if (value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw new ToolInputError(`${label} must be between 1 and ${MAX_ID_LENGTH} characters (got ${value.length})`);
  }
  return value;
}

function optId(v: unknown, label: string): string | undefined {
  const s = optString(v);
  return s !== undefined ? validateId(s, label) : undefined;
}

function optNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function optInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) ? v : undefined;
}

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function wrapDeg(deg: number): number {
  const v = ((deg % 360) + 360) % 360;
  return v === 360 ? 0 : v;
}

function parseVec2(v: unknown, label: string): Vec2 {
  if (!Array.isArray(v) || v.length < 2 || typeof v[0] !== "number" || typeof v[1] !== "number" || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) {
    throw new ToolInputError(`${label} must be a finite [x, y] pair in site-plan metres`);
  }
  return [v[0], v[1]];
}

function parseVec3(v: unknown, label: string): Vec3 {
  if (
    !Array.isArray(v) ||
    v.length < 3 ||
    typeof v[0] !== "number" ||
    typeof v[1] !== "number" ||
    typeof v[2] !== "number" ||
    !Number.isFinite(v[0]) ||
    !Number.isFinite(v[1]) ||
    !Number.isFinite(v[2])
  ) {
    throw new ToolInputError(`${label} must be a finite [x, y, z] triple in site-plan metres`);
  }
  return [v[0], v[1], v[2]];
}

export function validateLocalRing(raw: unknown, label: string): Ring {
  if (!Array.isArray(raw)) throw new ToolInputError(`${label} must be an array of [x, y] points`);
  const pts: Vec2[] = raw.map((p, i) => parseVec2(p, `${label}[${i}]`));
  if (pts.length >= 2) {
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    if (first[0] === last[0] && first[1] === last[1]) pts.pop();
  }
  if (pts.length < 3) throw new ToolInputError(`${label} needs at least 3 distinct vertices (got ${pts.length})`);
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    if (a[0] === b[0] && a[1] === b[1]) throw new ToolInputError(`${label}[${i}] repeats the next vertex`);
  }
  if (Math.abs(signedArea(pts)) < MIN_RING_AREA_M2) {
    throw new ToolInputError(`${label} encloses less than ${MIN_RING_AREA_M2} m²`);
  }
  if (selfIntersects(pts)) {
    throw new ToolInputError(`${label} crosses itself`);
  }
  return pts;
}

export function ringAreaM2(ring: readonly XY[]): number {
  return ring.length >= 3 ? Math.abs(signedArea(ring as XY[])) : 0;
}

export function ringBoundsM(ring: readonly XY[]): { min_x: number; min_y: number; max_x: number; max_y: number } | undefined {
  if (ring.length === 0) return undefined;
  const b = bbox(ring as XY[]);
  return { min_x: round(b.minX, 2), min_y: round(b.minY, 2), max_x: round(b.maxX, 2), max_y: round(b.maxY, 2) };
}

// Published independently with only dist/ and no Web workspace dependencies. Keep
// this tuple adapter in sync with @voltra/layout-model/geo via tests/geo.test.ts.
export function geoToSitePlan(ref: GeoReference, lngLat: LngLat): Vec2 {
  const k = metresPerDegree(ref.originLat);
  const east = (lngLat[0] - ref.originLng) * k.east;
  const north = (lngLat[1] - ref.originLat) * k.north;
  const rad = ref.trueNorthBearingDeg * RAD_PER_DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [east * c - north * s + 0, east * s + north * c + 0];
}

// Preserve the v1 layout writer's precision without quantizing frame conversions.
function layoutPoint(ref: GeoReference, lngLat: LngLat): Vec2 {
  const [x, y] = geoToSitePlan(ref, lngLat);
  return [round(x, 4), round(y, 4)];
}

/** Inverse of `geoToSitePlan`: Web/Libraries/LayoutModel/src/geo.ts `sitePlanToGeo` (plan → true north → WGS84). */
export function sitePlanToGeo(ref: GeoReference, [x, y]: Vec2): LngLat {
  const k = metresPerDegree(ref.originLat);
  const rad = ref.trueNorthBearingDeg * RAD_PER_DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [ref.originLng + (x * c + y * s) / k.east, ref.originLat + (-x * s + y * c) / k.north];
}

// --- Polygon overlap & NEC geometry helpers ---

function boxesOverlap(a: Ring, b: Ring): boolean {
  const ba = bbox(a);
  const bb = bbox(b);
  return ba.minX < bb.maxX && bb.minX < ba.maxX && ba.minY < bb.maxY && bb.minY < ba.maxY;
}

function isConvexRing(ring: Ring): boolean {
  if (ring.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const c = ring[(i + 2) % ring.length]!;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) < 1e-9) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return sign !== 0;
}

/** Sutherland-Hodgman clip of subject polygon against a convex clip polygon. */
function clipAgainstConvex(subject: Ring, clip: Ring): Ring {
  const clipCcw = signedArea(clip) < 0 ? [...clip].reverse() : clip;
  let output: Vec2[] = subject.map((p) => [p[0], p[1]]);
  for (let i = 0; i < clipCcw.length && output.length > 0; i++) {
    const a = clipCcw[i]!;
    const b = clipCcw[(i + 1) % clipCcw.length]!;
    const input = output;
    output = [];
    const inside = (p: Vec2): boolean => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) >= -1e-9;
    const intersect = (p1: Vec2, p2: Vec2): Vec2 => {
      const dx1 = p2[0] - p1[0];
      const dy1 = p2[1] - p1[1];
      const dx2 = b[0] - a[0];
      const dy2 = b[1] - a[1];
      const denom = dx1 * dy2 - dy1 * dx2;
      if (Math.abs(denom) < 1e-12) return p2;
      const t = ((a[0] - p1[0]) * dy2 - (a[1] - p1[1]) * dx2) / denom;
      return [p1[0] + t * dx1, p1[1] + t * dy1];
    };
    for (let j = 0; j < input.length; j++) {
      const curr = input[j]!;
      const prev = input[(j + input.length - 1) % input.length]!;
      const currIn = inside(curr);
      const prevIn = inside(prev);
      if (currIn) {
        if (!prevIn) output.push(intersect(prev, curr));
        output.push(curr);
      } else if (prevIn) {
        output.push(intersect(prev, curr));
      }
    }
  }
  return output;
}

function sampledOverlapM2(a: Ring, b: Ring): number {
  const ba = bbox(a);
  const bb = bbox(b);
  const minX = Math.max(ba.minX, bb.minX);
  const maxX = Math.min(ba.maxX, bb.maxX);
  const minY = Math.max(ba.minY, bb.minY);
  const maxY = Math.min(ba.maxY, bb.maxY);
  const w = maxX - minX;
  const h = maxY - minY;
  if (w <= 0 || h <= 0) return 0;
  const maxCells = 10_000;
  const step = Math.max(0.05, Math.sqrt((w * h) / maxCells));
  const nx = Math.max(1, Math.ceil(w / step));
  const ny = Math.max(1, Math.ceil(h / step));
  const dx = w / nx;
  const dy = h / ny;
  let hits = 0;
  for (let ix = 0; ix < nx; ix++) {
    const x = minX + (ix + 0.5) * dx;
    for (let iy = 0; iy < ny; iy++) {
      const y = minY + (iy + 0.5) * dy;
      if (pointInRing([x, y], a) && pointInRing([x, y], b)) hits++;
    }
  }
  return hits * dx * dy;
}

export function polygonOverlapM2(a: Ring, b: Ring): number {
  if (!boxesOverlap(a, b)) return 0;
  if (isConvexRing(b)) {
    const clipped = clipAgainstConvex(a, b);
    const area = ringAreaM2(clipped);
    return area > 1e-6 ? area : 0;
  }
  if (isConvexRing(a)) {
    const clipped = clipAgainstConvex(b, a);
    const area = ringAreaM2(clipped);
    return area > 1e-6 ? area : 0;
  }
  return sampledOverlapM2(a, b);
}

function segmentsCrossStrict(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o = (p: Vec2, q: Vec2, r: Vec2): number => {
    const v = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    return Math.abs(v) < 1e-9 ? 0 : v > 0 ? 1 : -1;
  };
  const o1 = o(a, b, c);
  const o2 = o(a, b, d);
  const o3 = o(c, d, a);
  const o4 = o(c, d, b);
  return o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4;
}

function ringsCrossStrict(a: Ring, b: Ring): boolean {
  for (let i = 0; i < a.length; i++) {
    const a1 = a[i]!;
    const a2 = a[(i + 1) % a.length]!;
    for (let j = 0; j < b.length; j++) {
      if (segmentsCrossStrict(a1, a2, b[j]!, b[(j + 1) % b.length]!)) return true;
    }
  }
  return false;
}

function rectOf(at: Vec2, facingDeg: number, depth: number, width: number, ahead = 0): Ring {
  const rad = facingDeg * RAD_PER_DEG;
  const fx = Math.cos(rad);
  const fy = Math.sin(rad);
  const cx = at[0] + fx * ahead;
  const cy = at[1] + fy * ahead;
  const pt = (s: number, t: number): Vec2 => [cx + fx * s - fy * t, cy + fy * s + fx * t];
  const hd = depth / 2;
  const hw = width / 2;
  return [pt(-hd, -hw), pt(hd, -hw), pt(hd, hw), pt(-hd, hw)];
}

export function workingDepthM(voltsToGround: number, condition: 1 | 2 | 3): number {
  const entry = NEC_DEPTH_FT.find(([upTo]) => voltsToGround <= upTo)!;
  return entry[1][condition - 1]! * FT;
}

function workingSpaceFor(placement: LayoutPlacement): { ring: Ring; depthM: number; widthM: number; heightM: number; rule: string } | null {
  const elec = placement.electrical;
  if (!elec) return null;
  const volts = elec.voltsToGround;
  const condition = elec.condition;
  const rule = volts > NEC_110_26_MAX_VOLTS ? "NEC 110.34(A)" : "NEC 110.26(A)";
  const depthM = workingDepthM(volts, condition);
  const minWidth = volts > NEC_110_26_MAX_VOLTS ? MIN_WIDTH_OVER_1000_V_M : MIN_WIDTH_M;
  const widthM = Math.max(minWidth, placement.envelope.widthM);
  const heightM = Math.max(MIN_HEIGHT_M, placement.baseM + placement.envelope.heightM);
  const ring = rectOf(placement.at, placement.facingDeg, depthM, widthM, placement.envelope.depthM / 2 + depthM / 2);
  return { ring, depthM, widthM, heightM, rule };
}

function convexWithinRing(rect: Ring, outer: Ring): boolean {
  return rect.every((pt) => pointInsideOrOn(pt, outer)) && !ringsCrossStrict(rect, outer);
}

function verticalRangesOverlap(a: LayoutPlacement, b: LayoutPlacement): boolean {
  const aTop = a.baseM + a.envelope.heightM;
  const bTop = b.baseM + b.envelope.heightM;
  return a.baseM < bTop - 1e-6 && b.baseM < aTop - 1e-6;
}

/** Run the same physical and working-space checks on proposed and saved placements. */
export function placementChecks(placement: LayoutPlacement, placements: LayoutPlacement[], room?: LayoutRoom, level?: LayoutLevel) {
  const { id, tag, facingDeg, electrical } = placement;
  const warnings: string[] = [];

  const myFootprint = rectOf(placement.at, placement.facingDeg, placement.envelope.depthM, placement.envelope.widthM);
  const ws = workingSpaceFor(placement);

  for (const other of placements) {
    if (other.id === id || other.levelId !== placement.levelId) continue;
    if (!verticalRangesOverlap(placement, other)) continue;
    const otherFootprint = rectOf(other.at, other.facingDeg, other.envelope.depthM, other.envelope.widthM);
    if (polygonOverlapM2(myFootprint, otherFootprint) > 1e-4) {
      warnings.push(`Equipment '${tag}' overlaps '${other.tag}' (${other.id})`);
    } else if (ws && polygonOverlapM2(ws.ring, otherFootprint) > 1e-4) {
      warnings.push(
        `${ws.rule} working clearance warning: front working space of '${tag}' (${ws.depthM.toFixed(2)} m × ${ws.widthM.toFixed(2)} m) is obstructed by '${other.tag}' (${other.id})`,
      );
    }
  }

  if (room) {
    if (!convexWithinRing(myFootprint, room.outline)) {
      warnings.push(`Equipment '${tag}' footprint extends outside room '${room.name}' (${room.id})`);
    } else if (ws && !convexWithinRing(ws.ring, room.outline)) {
      warnings.push(
        `${ws.rule} working clearance warning: '${tag}' requires ${ws.depthM.toFixed(2)} m × ${ws.widthM.toFixed(2)} m clear space in front of face (facing ${facingDeg}°), which encroaches on a wall of room '${room.name}'`,
      );
    }
    if (ws) {
      const ceilingM = room.heightM ?? level?.heightM;
      if (ceilingM !== undefined && ceilingM < ws.heightM - 1e-6) {
        warnings.push(
          `NEC 110.26(A)(3) headroom warning: room '${room.name}' ceiling (${ceilingM.toFixed(2)} m) is below required ${ws.heightM.toFixed(2)} m for '${tag}'`,
        );
      }
    }
    if (electrical?.ratedAmps !== undefined && electrical.ratedAmps >= LARGE_AMPS && placement.envelope.widthM > LARGE_WIDTH_M) {
      const qualifyingDoors = (room.doors ?? []).filter((d) => d.widthM >= ENTRANCE_WIDTH_M && d.heightM >= ENTRANCE_HEIGHT_M).length;
      if (qualifyingDoors < 2) {
        warnings.push(
          `NEC 110.26(C)(2) egress warning: '${tag}' (${electrical.ratedAmps} A, ${placement.envelope.widthM.toFixed(2)} m wide) requires 2 entrances ≥ 0.61 m × 1.98 m; room '${room.name}' has ${qualifyingDoors}`,
        );
      }
    }
  }
  return { warnings, ws };
}

// --- Geo & building massing derivation matching Web/Applications/Studio/src/lib/design/design-layout.ts ---

export function deriveGeoReference(data: Record<string, unknown>, opts: ApplyInteriorOptions = {}): GeoReference {
  const entities = (Array.isArray(data.entities) ? data.entities : []) as StoredEntity[];
  const boundary = entities.find((e) => e.kind === "site-boundary" && e.anchor);
  if (boundary) {
    const ring = absoluteRing(boundary, entities);
    const pt = ring && ring.length >= 3 ? centroid(ring) : worldAnchor(boundary, entities);
    if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      return { originLat: pt[1], originLng: pt[0], trueNorthBearingDeg: 0 };
    }
  }
  const building = entities.find((e) => e.kind === "building" && e.anchor);
  if (building) {
    const ring = absoluteRing(building, entities);
    const pt = ring && ring.length >= 3 ? centroid(ring) : worldAnchor(building, entities);
    if (Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      return { originLat: pt[1], originLng: pt[0], trueNorthBearingDeg: 0 };
    }
  }
  const project = data.project as { latitude?: unknown; longitude?: unknown } | undefined;
  const pLat = optNumber(project?.latitude);
  const pLng = optNumber(project?.longitude);
  if (pLat !== undefined && pLng !== undefined) {
    return { originLat: pLat, originLng: pLng, trueNorthBearingDeg: 0 };
  }
  if (opts.siteLocation && Number.isFinite(opts.siteLocation.lat) && Number.isFinite(opts.siteLocation.lng)) {
    return { originLat: opts.siteLocation.lat, originLng: opts.siteLocation.lng, trueNorthBearingDeg: 0 };
  }
  return { originLat: 0, originLng: 0, trueNorthBearingDeg: 0 };
}

function absoluteElevationM(entity: StoredEntity, entities: StoredEntity[]): number {
  let elev = optNumber(entity.anchor?.elevationM) ?? 0;
  const seen = new Set([entity.id]);
  let parentId = entity.parent;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = entities.find((e) => e.id === parentId);
    if (!parent) break;
    elev += optNumber(parent.anchor?.elevationM) ?? 0;
    parentId = parent.parent;
  }
  return elev;
}

function holesFromEntity(entity: StoredEntity, entities: StoredEntity[], outline: Ring, geo: GeoReference): Ring[] {
  const geom = entity.geometry as StoredPolygon | undefined;
  if (!geom || !Array.isArray(geom.holes) || geom.holes.length === 0) return [];
  const anchor = worldAnchor(entity, entities);
  const kept: Ring[] = [];
  for (const hole of geom.holes) {
    if (!Array.isArray(hole) || hole.length < 3) continue;
    const planHole = hole.map((v) => layoutPoint(geo, [v.position[0] + anchor[0], v.position[1] + anchor[1]]));
    if (
      planHole.every((p) => pointInsideOrOn(p, outline)) &&
      !ringsCrossStrict(planHole, outline) &&
      !kept.some((k) => ringsCrossStrict(planHole, k))
    ) {
      kept.push(planHole);
    }
  }
  return kept;
}

function localAngleToPlan(geo: GeoReference, at: LngLat, deg: number): number {
  const step = 1e-6;
  const rad = deg * RAD_PER_DEG;
  const a = geoToSitePlan(geo, at);
  const b = geoToSitePlan(geo, [at[0] + step * Math.cos(rad), at[1] + step * Math.sin(rad)]);
  return wrapDeg((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI);
}

function shedBaseAngleDeg(localRing: [number, number][]): number {
  let longest = -1;
  let angle = 0;
  for (let i = 0; i < localRing.length; i++) {
    const a = localRing[i]!;
    const b = localRing[(i + 1) % localRing.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > longest) {
      longest = len;
      angle = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
    }
  }
  return wrapDeg(angle + 90);
}

function roofFromBlock(block: StoredEntity, at: LngLat, geo: GeoReference): Record<string, unknown> {
  const planning: Record<string, unknown> = {};
  const setbackM = optNumber(block.setbackM);
  if (setbackM !== undefined && setbackM >= 0) planning.setbackM = setbackM;

  if (Array.isArray(block.roofObstructions)) {
    const seen = new Set<string>();
    const obstructions: LayoutRoofObstruction[] = [];
    for (const rawObs of block.roofObstructions) {
      if (!rawObs || typeof rawObs !== "object") continue;
      const obs = rawObs as Record<string, unknown>;
      const id = optString(obs.id);
      const kind = optString(obs.kind);
      const status = optString(obs.status);
      const heightM = optNumber(obs.heightM);
      if (
        !id ||
        id.length > MAX_ID_LENGTH ||
        seen.has(id) ||
        !kind ||
        !ROOF_OBSTRUCTION_KINDS.has(kind) ||
        (status !== "suggested" && status !== "confirmed") ||
        heightM === undefined ||
        heightM < 0 ||
        !Array.isArray(obs.outline) ||
        obs.outline.length < 3
      ) {
        continue;
      }
      const outline: Ring = [];
      let valid = true;
      for (const p of obs.outline) {
        if (!Array.isArray(p) || p.length < 2 || typeof p[0] !== "number" || typeof p[1] !== "number" || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
          valid = false;
          break;
        }
        outline.push(layoutPoint(geo, [p[0], p[1]]));
      }
      if (!valid) continue;
      seen.add(id);
      obstructions.push({
        id,
        kind: kind as LayoutRoofObstruction["kind"],
        outline,
        heightM,
        status,
      });
    }
    if (obstructions.length > 0) planning.obstructions = obstructions;
  }

  const roof = block.roof as Record<string, unknown> | undefined;
  const roofType = optString(roof?.type);
  if (!roof || !roofType || roofType === "flat") return { kind: "flat", ...planning };
  if (roofType === "imported_mesh" || roofType === "imported-mesh") {
    return { kind: "imported-mesh", ...planning };
  }
  const ridgeM = optNumber(roof.ridgeHeight);
  if (ridgeM === undefined || ridgeM <= 0) return { kind: "flat", ...planning };
  if (roofType === "hip") return { kind: "hip", ridgeM, ...planning };
  if (roofType === "gable" || roofType === "barrel") {
    const angle = optNumber(roof.ridgeAngleDeg);
    const ridgeDeg = angle === undefined ? undefined : localAngleToPlan(geo, at, angle);
    return { kind: roofType, ridgeM, ...(ridgeDeg !== undefined ? { ridgeDeg } : {}), ...planning };
  }
  if (roofType === "sawtooth") {
    const bays = optInt(roof.bays);
    const angle = optNumber(roof.orientationDeg);
    return {
      kind: "sawtooth",
      ridgeM,
      ...(bays !== undefined && bays >= 1 && bays <= MAX_SAWTOOTH_BAYS ? { bays } : {}),
      ...(angle !== undefined ? { orientationDeg: localAngleToPlan(geo, at, angle) } : {}),
      ...planning,
    };
  }
  if (roofType === "shed") {
    const slopeAngleDeg = optNumber(roof.slopeAngleDeg) ?? 0;
    const geom = block.geometry as StoredPolygon | undefined;
    const localRing = Array.isArray(geom?.outerRing) ? geom.outerRing.map((v) => v.position) : [];
    const base = localRing.length >= 3 ? shedBaseAngleDeg(localRing) : 0;
    const riseDeg = localAngleToPlan(geo, at, base + slopeAngleDeg);
    return { kind: "shed", ridgeM, riseDeg, ...planning };
  }
  return { kind: "flat", ...planning };
}

function validHeightSource(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const hs = raw as Record<string, unknown>;
  const kind = optString(hs.kind);
  if (!kind || !HEIGHT_SOURCES.has(kind)) return undefined;
  const out: Record<string, unknown> = { kind };
  const conf = optString(hs.confidence);
  if (conf === "high" || conf === "medium" || conf === "low") out.confidence = conf;
  const img = optString(hs.imageryDate);
  if (img) out.imageryDate = img;
  return out;
}

function validTypeSource(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ts = raw as Record<string, unknown>;
  const kind = optString(ts.kind);
  if (!kind || !TYPE_SOURCES.has(kind)) return undefined;
  const out: Record<string, unknown> = { kind };
  const conf = optString(ts.confidence);
  if (conf === "high" || conf === "medium" || conf === "low") out.confidence = conf;
  const tag = optString(ts.tag);
  if (tag && tag.length <= 100) out.tag = tag;
  return out;
}

/**
 * Projects a map `building` entity (and its child `block` entities) into a
 * `LayoutBuilding` matching Studio's `toMassing()` (`design-layout.ts:146-162`).
 */
export function buildLayoutBuildingFromEntity(entity: StoredEntity, entities: StoredEntity[], geo: GeoReference): LayoutBuilding | undefined {
  const ring = absoluteRing(entity, entities);
  if (!ring || ring.length < 3) return undefined;
  const footprint = ring.map((pt) => layoutPoint(geo, pt));
  const footprintHoles = holesFromEntity(entity, entities, footprint, geo);
  const childBlocks = entities.filter((e) => e.kind === "block" && e.parent === entity.id);
  const storeyHeightM = optNumber(entity.storeyHeightM);
  const massing: LayoutMassingBlock[] = [];

  for (const blk of childBlocks) {
    const blkWorld = absoluteRing(blk, entities);
    if (!blkWorld || blkWorld.length < 3) continue;
    const outline = blkWorld.map((pt) => layoutPoint(geo, pt));
    const holes = holesFromEntity(blk, entities, outline, geo);
    const heightM = optNumber(blk.wallHeight) ?? optNumber(blk.heightM) ?? optNumber(entity.wallHeight) ?? optNumber(entity.wallHeightM) ?? DEFAULT_WALL_HEIGHT_M;
    const baseM = absoluteElevationM(blk, entities);
    const parapetM = optNumber(blk.parapetM);
    const storeys = optInt(blk.storeys);
    const heightSource = validHeightSource(blk.heightSource);
    const facade = storeyHeightM !== undefined && storeyHeightM > 0 ? { storeyM: storeyHeightM } : undefined;
    massing.push({
      id: blk.id,
      outline,
      ...(holes.length > 0 ? { holes } : {}),
      baseM,
      heightM: heightM > 0 ? heightM : DEFAULT_WALL_HEIGHT_M,
      roof: roofFromBlock(blk, blkWorld[0]!, geo),
      ...(parapetM !== undefined && parapetM >= 0 ? { parapetM } : {}),
      ...(storeys !== undefined && storeys >= 1 ? { storeys } : {}),
      ...(heightSource ? { heightSource } : {}),
      ...(facade ? { facade } : {}),
    });
  }

  if (massing.length === 0) {
    const heightM = optNumber(entity.wallHeight) ?? optNumber(entity.wallHeightM) ?? DEFAULT_WALL_HEIGHT_M;
    const facade = storeyHeightM !== undefined && storeyHeightM > 0 ? { storeyM: storeyHeightM } : undefined;
    massing.push({
      id: `${entity.id}:block-0`,
      outline: footprint,
      ...(footprintHoles.length > 0 ? { holes: footprintHoles } : {}),
      baseM: absoluteElevationM(entity, entities),
      heightM: heightM > 0 ? heightM : DEFAULT_WALL_HEIGHT_M,
      roof: { kind: "flat" },
      ...(facade ? { facade } : {}),
    });
  }

  const use = optString(entity.use);
  const typeSource = validTypeSource(entity.typeSource);

  return {
    id: entity.id,
    name: optString(entity.label) ?? optString(entity.name) ?? entity.id,
    footprint,
    ...(footprintHoles.length > 0 ? { holes: footprintHoles } : {}),
    massing,
    ...(use && BUILDING_USES.has(use) ? { use } : {}),
    ...(typeSource ? { typeSource } : {}),
  };
}

function isGeoReference(value: unknown): value is GeoReference {
  if (!value || typeof value !== "object") return false;
  const { originLat, originLng, trueNorthBearingDeg } = value as Partial<GeoReference>;
  return typeof originLat === "number" && Math.abs(originLat) <= 90 &&
    typeof originLng === "number" && Math.abs(originLng) <= 180 &&
    Number.isFinite(trueNorthBearingDeg);
}

function cloneLayout(data: Record<string, unknown>, opts: ApplyInteriorOptions): LayoutModel {
  const raw = data.layout;
  const existing = raw && typeof raw === "object" && !Array.isArray(raw) ? (structuredClone(raw) as Record<string, unknown>) : {};
  const geo = raw == null ? deriveGeoReference(data, opts) : existing.geo;
  if (!isGeoReference(geo)) {
    throw new ToolInputError("Invalid layout.geo. Check originLat, originLng and trueNorthBearingDeg before editing the layout.");
  }

  const siteId = optString(existing.siteId) ?? optString(opts.siteId) ?? optString(data.siteId) ?? "site_default";

  const layout: LayoutModel = {
    ...existing,
    schema: LAYOUT_SCHEMA,
    siteId: validateId(siteId, "siteId"),
    geo,
    buildings: Array.isArray(existing.buildings) ? (existing.buildings as LayoutBuilding[]) : [],
    levels: Array.isArray(existing.levels) ? (existing.levels as LayoutLevel[]) : [],
    rooms: Array.isArray(existing.rooms) ? (existing.rooms as LayoutRoom[]) : [],
    yards: Array.isArray(existing.yards) ? (existing.yards as LayoutYard[]) : [],
    placements: Array.isArray(existing.placements) ? (existing.placements as LayoutPlacement[]) : [],
    routes: Array.isArray(existing.routes) ? (existing.routes as LayoutRoute[]) : [],
  };

  // Sync any map-tab building entities not yet represented in layout.buildings.
  const entities = (Array.isArray(data.entities) ? data.entities : []) as StoredEntity[];
  const knownBuildingIds = new Set(layout.buildings.map((b) => b.id));
  for (const entity of entities) {
    if (entity.kind !== "building" || knownBuildingIds.has(entity.id)) continue;
    const synced = buildLayoutBuildingFromEntity(entity, entities, geo);
    if (synced) {
      layout.buildings.push(synced);
      knownBuildingIds.add(synced.id);
    }
  }

  return layout;
}

// --- Route wall penetration detection ---

function detectPenetrations(path: Vec3[], rooms: LayoutRoom[]): { at: Vec2; between: [string, string] }[] {
  const out: { at: Vec2; between: [string, string] }[] = [];
  if (rooms.length === 0 || path.length < 2) return out;
  for (let i = 0; i < path.length - 1; i++) {
    const p1: Vec2 = [path[i]![0], path[i]![1]];
    const p2: Vec2 = [path[i + 1]![0], path[i + 1]![1]];
    const r1 = rooms.find((r) => pointInRing(p1, r.outline));
    const r2 = rooms.find((r) => pointInRing(p2, r.outline));
    if (r1 && r2 && r1.id !== r2.id) {
      out.push({ at: [round((p1[0] + p2[0]) / 2, 3), round((p1[1] + p2[1]) / 2, 3)], between: [r1.id, r2.id] });
    }
  }
  return out;
}

function pathLengthM(path: Vec3[]): number {
  let len = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    len += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  }
  return len;
}

function allMassingIds(buildings: readonly LayoutBuilding[]): Set<string> {
  const ids = new Set<string>();
  for (const b of buildings) {
    for (const m of b.massing) ids.add(m.id);
  }
  return ids;
}

// --- Main pure operation applier ---

export function applyInteriorOperations(
  data: Record<string, unknown>,
  operations: Record<string, unknown>[],
  opts: ApplyInteriorOptions = {},
): ApplyInteriorResult {
  const now = opts.now ?? Date.now;
  const entities = (Array.isArray(data.entities) ? data.entities : []) as StoredEntity[];
  let entitiesOut: StoredEntity[] | undefined;
  const currentEntities = (): StoredEntity[] => entitiesOut ?? entities;
  const buildingEntitiesById = new Map(entities.filter((e) => e.kind === "building").map((e) => [e.id, e]));
  const layout = cloneLayout(data, opts);
  const changes: InteriorChange[] = [];
  let touched: InteriorTouched = {};

  // Always maintain a coherent (building, level, room, equipment) focus tuple.
  const recordTouch = (next: InteriorTouched): void => {
    if (next.buildingId !== undefined && next.buildingId !== touched.buildingId) {
      touched = { buildingId: next.buildingId, levelId: next.levelId, roomId: next.roomId, equipmentId: next.equipmentId };
      return;
    }
    if (next.levelId !== undefined && next.levelId !== touched.levelId) {
      touched = {
        buildingId: next.buildingId ?? touched.buildingId,
        levelId: next.levelId,
        roomId: next.roomId,
        equipmentId: next.equipmentId,
      };
      return;
    }
    touched = {
      buildingId: next.buildingId ?? touched.buildingId,
      levelId: next.levelId ?? touched.levelId,
      roomId: next.roomId ?? touched.roomId,
      equipmentId: next.equipmentId ?? touched.equipmentId,
    };
  };

  for (const [opIndex, raw] of operations.entries()) {
    const op = optString(raw.op);
    if (!op) throw new ToolInputError(`operations[${opIndex}]: missing 'op'`);
    const label = `operations[${opIndex}] (${op})`;

    switch (op) {
      case "upsert_level": {
        const buildingId = optId(raw.building_id ?? raw.buildingId, `${label}.building_id`);
        if (!buildingId) throw new ToolInputError(`${label}: building_id is required`);
        const building = layout.buildings.find((b) => b.id === buildingId);
        if (!building) {
          throw new ToolInputError(
            `${label}: building '${buildingId}' not found in layout or map entities; create it first with studio_mutate(tab: "map", operations: [{ op: "upsert_building", ... }])`,
          );
        }

        const requestedId = optId(raw.id, `${label}.id`);
        const existingIdx = requestedId ? layout.levels.findIndex((l) => l.id === requestedId) : -1;
        const existing = existingIdx >= 0 ? layout.levels[existingIdx] : undefined;
        const id = requestedId ?? newInteriorId("lvl", now);

        if (allMassingIds(layout.buildings).has(id)) {
          throw new ToolInputError(`${label}: level id '${id}' collides with a building massing block id`);
        }

        const outline =
          raw.outline !== undefined
            ? validateLocalRing(raw.outline, `${label}.outline`)
            : existing
              ? existing.outline
              : building.footprint.map((p): Vec2 => [p[0], p[1]]);

        const buildingEntity = buildingEntitiesById.get(buildingId);
        const defaultStoreyHeight = optNumber(buildingEntity?.storeyHeightM) ?? DEFAULT_LEVEL_HEIGHT_M;
        const heightM = optNumber(raw.height_m ?? raw.heightM) ?? existing?.heightM ?? (defaultStoreyHeight > 0 ? defaultStoreyHeight : DEFAULT_LEVEL_HEIGHT_M);
        if (heightM <= 0) throw new ToolInputError(`${label}: height_m must be positive`);

        const existingForBuilding = layout.levels.filter((l) => l.buildingId === buildingId && l.id !== id).length;
        const index = optInt(raw.index) ?? existing?.index ?? existingForBuilding;
        const elevationM = optNumber(raw.elevation_m ?? raw.elevationM) ?? existing?.elevationM ?? round(index * heightM, 3);
        const name = optString(raw.name) ?? existing?.name ?? `Level ${index + 1}`;

        const level: LayoutLevel = {
          ...(existing ?? {}),
          id,
          buildingId,
          name,
          index,
          elevationM,
          heightM,
          outline,
          provenance: authoredProvenance(existing?.provenance),
        };

        if (existingIdx >= 0) layout.levels[existingIdx] = level;
        else layout.levels.push(level);

        if (existing) {
          const baseOf = new Map(layout.placements.filter((p) => p.levelId === id).map((p) => [p.registerItemId, p.baseM]));
          const synced = currentEntities().map((e) => {
            const baseM = e.kind === "equipment" ? baseOf.get(e.id) : undefined;
            if (baseM === undefined) return e;
            const prevLayout = e.layout && typeof e.layout === "object" ? (e.layout as Record<string, unknown>) : {};
            const targetM = round(elevationM + baseM, 3);
            const shiftM = round(targetM - (optNumber(prevLayout.elevationM) ?? existing.elevationM + baseM), 3);
            if (shiftM === 0 && prevLayout.elevationM === targetM) return e;
            return {
              ...e,
              ...(e.anchor ? { anchor: { ...e.anchor, elevationM: round((optNumber(e.anchor.elevationM) ?? 0) + shiftM, 3) } } : {}),
              layout: { ...prevLayout, elevationM: targetM },
            };
          });
          if (synced.some((e, i) => e !== currentEntities()[i])) entitiesOut = synced;
        }

        recordTouch({ buildingId, levelId: id });
        changes.push({
          op,
          id,
          kind: "level",
          action: existing ? "updated" : "created",
          name,
          building_id: buildingId,
          level_id: id,
          area_m2: round(ringAreaM2(outline), 1),
        });
        break;
      }

      case "upsert_room": {
        const levelId = optId(raw.level_id ?? raw.levelId, `${label}.level_id`);
        if (!levelId) throw new ToolInputError(`${label}: level_id is required`);
        const level = layout.levels.find((l) => l.id === levelId);
        if (!level) throw new ToolInputError(`${label}: level '${levelId}' not found; create it with upsert_level first`);

        const requestedId = optId(raw.id, `${label}.id`);
        const existingIdx = requestedId ? layout.rooms.findIndex((r) => r.id === requestedId) : -1;
        const existing = existingIdx >= 0 ? layout.rooms[existingIdx] : undefined;
        const id = requestedId ?? newInteriorId("rm", now);

        const name = optString(raw.name) ?? existing?.name;
        if (!name) throw new ToolInputError(`${label}: name is required`);

        const rawUse = optString(raw.use) ?? existing?.use;
        if (!rawUse || !(ROOM_USES as readonly string[]).includes(rawUse)) {
          throw new ToolInputError(`${label}: use must be one of ${ROOM_USES.join(", ")} (got ${JSON.stringify(raw.use)})`);
        }
        const use = rawUse as RoomUse;

        const outline = raw.outline !== undefined ? validateLocalRing(raw.outline, `${label}.outline`) : existing?.outline;
        if (!outline) throw new ToolInputError(`${label}: outline is required`);

        const heightM = raw.height_m !== undefined || raw.heightM !== undefined ? optNumber(raw.height_m ?? raw.heightM) : existing?.heightM;
        if (heightM !== undefined && heightM <= 0) throw new ToolInputError(`${label}: height_m must be positive`);

        let doors: LayoutDoor[] = existing?.doors ?? [];
        if (raw.doors !== undefined) {
          if (!Array.isArray(raw.doors)) throw new ToolInputError(`${label}: doors must be an array`);
          doors = raw.doors.map((d, di) => {
            if (!d || typeof d !== "object") throw new ToolInputError(`${label}.doors[${di}] must be an object`);
            const door = d as Record<string, unknown>;
            const doorId = optId(door.id, `${label}.doors[${di}].id`) ?? validateId(`${id}:door:${di}`, `${label}.doors[${di}].id`);
            const at = parseVec2(door.at, `${label}.doors[${di}].at`);
            const widthM = optNumber(door.width_m ?? door.widthM) ?? DEFAULT_DOOR_WIDTH_M;
            const dHeightM = optNumber(door.height_m ?? door.heightM) ?? DEFAULT_DOOR_HEIGHT_M;
            if (widthM <= 0 || dHeightM <= 0) throw new ToolInputError(`${label}.doors[${di}]: width_m and height_m must be positive`);
            return { id: doorId, at, widthM, heightM: dHeightM };
          });
        }

        // Strict room-overlap enforcement matching LayoutModelSchema (`ROOM_OVERLAP_TOLERANCE_M2`).
        for (const other of layout.rooms) {
          if (other.levelId !== levelId || other.id === id) continue;
          const overlap = polygonOverlapM2(outline, other.outline);
          if (overlap > ROOM_OVERLAP_TOLERANCE_M2) {
            throw new ToolInputError(
              `${label}: room '${name}' overlaps room '${other.name}' (${other.id}) by ${overlap.toFixed(2)} m² (max allowed is ${ROOM_OVERLAP_TOLERANCE_M2} m²)`,
            );
          }
        }

        const warnings: string[] = [];
        if (outline.some((pt) => !pointInsideOrOn(pt, level.outline))) {
          warnings.push(`Room '${name}' extends outside level '${level.name}' (${level.id}) outline`);
        }

        // Keep child placements coherent if a room is moved onto a different level.
        if (existing && existing.levelId !== levelId) {
          let movedPlacements = 0;
          for (const p of layout.placements) {
            if (p.roomId === id) {
              p.levelId = levelId;
              movedPlacements++;
            }
          }
          if (movedPlacements > 0) {
            warnings.push(`Moved ${movedPlacements} placement(s) in room '${name}' from level '${existing.levelId}' to '${levelId}'`);
          }
        }

        const room: LayoutRoom = {
          ...(existing ?? {}),
          id,
          levelId,
          name,
          use,
          outline,
          ...(heightM !== undefined ? { heightM } : {}),
          doors,
          provenance: authoredProvenance(existing?.provenance),
        };

        if (existingIdx >= 0) layout.rooms[existingIdx] = room;
        else layout.rooms.push(room);

        recordTouch({ buildingId: level.buildingId, levelId, roomId: id });
        changes.push({
          op,
          id,
          kind: "room",
          action: existing ? "updated" : "created",
          name,
          building_id: level.buildingId,
          level_id: levelId,
          room_id: id,
          use,
          area_m2: round(ringAreaM2(outline), 1),
          doors: doors.length,
          ...(warnings.length ? { warnings } : {}),
        });
        break;
      }

      case "delete_room": {
        const id = optId(raw.id, `${label}.id`);
        if (!id) throw new ToolInputError(`${label}: id is required`);
        const idx = layout.rooms.findIndex((r) => r.id === id);
        if (idx < 0) throw new ToolInputError(`${label}: room '${id}' not found`);
        const removed = layout.rooms.splice(idx, 1)[0]!;
        let unassigned = 0;
        for (const p of layout.placements) {
          if (p.roomId === id) {
            p.roomId = null;
            unassigned++;
          }
        }
        const level = layout.levels.find((l) => l.id === removed.levelId);
        recordTouch({ buildingId: level?.buildingId, levelId: removed.levelId });
        if (touched.roomId === id) touched.roomId = undefined;
        changes.push({
          op,
          id,
          kind: "room",
          action: "deleted",
          name: removed.name,
          building_id: level?.buildingId,
          level_id: removed.levelId,
          ...(unassigned > 0 ? { placements_unassigned: unassigned } : {}),
        });
        break;
      }

      case "upsert_yard": {
        const requestedId = optId(raw.id, `${label}.id`);
        const existingIdx = requestedId ? layout.yards.findIndex((y) => y.id === requestedId) : -1;
        const existing = existingIdx >= 0 ? layout.yards[existingIdx] : undefined;
        const id = requestedId ?? newInteriorId("yard", now);

        const name = optString(raw.name) ?? existing?.name;
        if (!name) throw new ToolInputError(`${label}: name is required`);
        if (name.length > 200) throw new ToolInputError(`${label}: name must be <= 200 characters`);

        const rawUse = optString(raw.use) ?? existing?.use ?? "yard";
        if (!(YARD_USES as readonly string[]).includes(rawUse)) {
          throw new ToolInputError(`${label}: use must be one of ${YARD_USES.join(", ")} (got ${JSON.stringify(raw.use)})`);
        }
        const use = rawUse as YardUse;

        const outline = raw.outline !== undefined ? validateLocalRing(raw.outline, `${label}.outline`) : existing?.outline;
        if (!outline) throw new ToolInputError(`${label}: outline is required`);

        const yard: LayoutYard = {
          ...(existing ?? {}),
          id,
          name,
          use,
          outline,
          provenance: authoredProvenance(existing?.provenance),
        };

        if (existingIdx >= 0) layout.yards[existingIdx] = yard;
        else layout.yards.push(yard);

        changes.push({
          op,
          id,
          kind: "yard",
          action: existing ? "updated" : "created",
          name,
          use,
          area_m2: round(ringAreaM2(outline), 1),
        });
        break;
      }

      case "place_interior_equipment": {
        const requestedId = optId(raw.id, `${label}.id`);
        const requestedRegisterId = optId(raw.register_item_id ?? raw.registerItemId, `${label}.register_item_id`);

        let existingIdx = requestedId ? layout.placements.findIndex((p) => p.id === requestedId) : -1;
        if (existingIdx < 0 && requestedRegisterId) {
          existingIdx = layout.placements.findIndex((p) => p.registerItemId === requestedRegisterId || p.id === requestedRegisterId);
        }
        const existing = existingIdx >= 0 ? layout.placements[existingIdx] : undefined;

        const entityKey = requestedRegisterId ?? existing?.registerItemId ?? requestedId;
        const sameId = entityKey ? currentEntities().find((e) => e.id === entityKey) : undefined;
        if (sameId && sameId.kind !== "equipment") {
          throw new ToolInputError(`${label}: entity '${entityKey}' is a ${sameId.kind}, not equipment`);
        }
        const matchedEntity = sameId ?? (entityKey ? currentEntities().find((e) => e.kind === "equipment" && e.equipmentId === entityKey) : undefined);
        const entityId = matchedEntity?.id ?? entityKey ?? newInteriorId("equipment", now);
        const id = requestedId ?? existing?.id ?? entityId;
        const prevLayout = matchedEntity?.layout && typeof matchedEntity.layout === "object" ? (matchedEntity.layout as Record<string, unknown>) : {};
        const prevDims = entityDimensionsOf(prevLayout.dimensions);

        const tag = optString(raw.tag) ?? existing?.tag;
        if (!tag) throw new ToolInputError(`${label}: tag is required`);
        const rawCls = optString(raw.cls);
        const cls = rawCls ?? existing?.cls ?? optString(prevLayout.class);
        if (!cls) throw new ToolInputError(`${label}: cls is required`);
        const at = raw.at !== undefined ? parseVec2(raw.at, `${label}.at`) : existing?.at;
        if (!at) throw new ToolInputError(`${label}: at ([x, y]) is required`);

        let roomId: string | null =
          raw.room_id === null || raw.roomId === null ? null : optId(raw.room_id ?? raw.roomId, `${label}.room_id`) ?? existing?.roomId ?? null;
        let levelId: string | null =
          raw.level_id === null || raw.levelId === null ? null : optId(raw.level_id ?? raw.levelId, `${label}.level_id`) ?? existing?.levelId ?? null;
        const yardId = optId(raw.yard_id ?? raw.yardId, `${label}.yard_id`) ?? existing?.yardId;

        let room: LayoutRoom | undefined;
        if (roomId !== null) {
          room = layout.rooms.find((r) => r.id === roomId);
          if (!room) throw new ToolInputError(`${label}: room '${roomId}' not found`);
          if (levelId !== null && levelId !== room.levelId) {
            throw new ToolInputError(`${label}: room '${roomId}' belongs to level '${room.levelId}', not '${levelId}'`);
          }
          levelId = room.levelId;
        }
        let level: LayoutLevel | undefined;
        if (levelId !== null) {
          level = layout.levels.find((l) => l.id === levelId);
          if (!level) throw new ToolInputError(`${label}: level '${levelId}' not found`);
          if (!room && raw.room_id === undefined && raw.roomId === undefined) {
            const holding = layout.rooms
              .filter((r) => r.levelId === levelId && pointInsideOrOn(at, r.outline))
              .sort((a, b) => ringAreaM2(a.outline) - ringAreaM2(b.outline));
            if (holding[0]) {
              room = holding[0];
              roomId = room.id;
            }
          }
        }
        if (yardId !== undefined && !layout.yards.some((y) => y.id === yardId)) {
          throw new ToolInputError(`${label}: yard '${yardId}' not found`);
        }

        const rawWidthM = optNumber(raw.width_m ?? raw.widthM);
        const rawDepthM = optNumber(raw.depth_m ?? raw.depthM);
        const rawHeightM = optNumber(raw.height_m ?? raw.heightM);
        const widthM = rawWidthM ?? prevDims?.widthM ?? existing?.envelope.widthM ?? DEFAULT_ENVELOPE.widthM;
        const depthM = rawDepthM ?? prevDims?.depthM ?? existing?.envelope.depthM ?? DEFAULT_ENVELOPE.depthM;
        const heightM = rawHeightM ?? prevDims?.heightM ?? existing?.envelope.heightM ?? DEFAULT_ENVELOPE.heightM;
        const keepClassEnvelope = matchedEntity !== undefined && !prevDims && !existing && rawWidthM === undefined && rawDepthM === undefined && rawHeightM === undefined;
        if (widthM <= 0 || depthM <= 0 || heightM <= 0) {
          throw new ToolInputError(`${label}: width_m, depth_m, and height_m must be positive`);
        }

        const facingDeg = optNumber(raw.facing_deg ?? raw.facingDeg) ?? optNumber(prevLayout.facingDeg) ?? existing?.facingDeg ?? 0;
        const baseM = optNumber(raw.base_m ?? raw.baseM) ?? existing?.baseM ?? 0;
        if (baseM < 0) throw new ToolInputError(`${label}: base_m must be >= 0`);

        const voltsIn = optNumber(raw.volts_to_ground ?? raw.voltsToGround);
        const condIn = optInt(raw.condition);
        const ampsIn = optNumber(raw.rated_amps ?? raw.ratedAmps);
        if (voltsIn !== undefined && voltsIn <= 0) throw new ToolInputError(`${label}: volts_to_ground must be positive`);
        if (condIn !== undefined && condIn !== 1 && condIn !== 2 && condIn !== 3) {
          throw new ToolInputError(`${label}: condition must be 1, 2, or 3`);
        }
        if (ampsIn !== undefined && ampsIn <= 0) throw new ToolInputError(`${label}: rated_amps must be positive`);

        let electrical: LayoutElectrical | null = existing?.electrical ?? null;
        if (voltsIn !== undefined || condIn !== undefined || ampsIn !== undefined) {
          const voltsToGround = voltsIn ?? electrical?.voltsToGround ?? DEFAULT_VOLTS_TO_GROUND;
          const condition = (condIn ?? electrical?.condition ?? 2) as 1 | 2 | 3;
          const ratedAmps = ampsIn ?? electrical?.ratedAmps;
          electrical = { voltsToGround, condition, ...(ratedAmps !== undefined ? { ratedAmps } : {}) };
        }

        const registerItemId = entityId;
        const sldNodeId = optId(raw.sld_node_id ?? raw.sldNodeId, `${label}.sld_node_id`) ?? existing?.sldNodeId ?? id;
        const placementName = optString(raw.name) ?? existing?.name;

        const placement: LayoutPlacement = {
          ...(existing ?? {}),
          id,
          registerItemId,
          sldNodeId,
          tag,
          ...(placementName !== undefined ? { name: placementName } : {}),
          levelId,
          roomId,
          ...(yardId !== undefined ? { yardId } : {}),
          cls,
          envelope: { widthM, depthM, heightM },
          at,
          baseM,
          facingDeg,
          module: existing?.module ?? { generatorId: "box", params: {} },
          electrical,
        };

        const { warnings, ws } = placementChecks(placement, layout.placements, room, level);

        const renamedFrom = existing && existing.id !== id ? existing.id : undefined;
        if (renamedFrom) {
          for (const r of layout.routes) {
            if (r.from.placementId === renamedFrom) r.from = { ...r.from, placementId: id };
            if (r.to.placementId === renamedFrom) r.to = { ...r.to, placementId: id };
          }
        }
        if (existingIdx >= 0) layout.placements[existingIdx] = placement;
        else layout.placements.push(placement);

        const rawCategory = optString(raw.category);
        let category: string | undefined;
        if (rawCategory !== undefined) {
          category = canonicalCategoryOf(rawCategory);
          if (!category) {
            throw new ToolInputError(`${label}: category '${rawCategory}' is not an equipment category (valid: ${CANONICAL_EQUIPMENT_CATEGORIES.join(", ")})`);
          }
        } else {
          category = optString(matchedEntity?.category) ?? canonicalCategoryOf(cls);
          if (!category) {
            category = "load";
            warnings.push(`cls '${cls}' names no equipment category; stored the map entity as 'load' (pass category to choose one)`);
          }
        }

        const pos = sitePlanToGeo(layout.geo, at);
        const elevationM = round((level?.elevationM ?? 0) + baseM, 3);
        const parentEntity = level ? buildingEntitiesById.get(level.buildingId) : undefined;
        const origin = parentEntity ? worldAnchor(parentEntity, currentEntities()) : ([0, 0] as LngLat);
        const originElevationM = parentEntity ? absoluteElevationM(parentEntity, currentEntities()) : 0;
        const studioClass = rawCls !== undefined ? (studioClassOf(rawCls) ?? optString(prevLayout.class)) : (optString(prevLayout.class) ?? studioClassOf(cls));
        const wasIndoors = matchedEntity?.parent !== undefined && buildingEntitiesById.has(matchedEntity.parent);
        const chosenSetting = (prevLayout.setting === "indoor" || prevLayout.setting === "outdoor") && prevLayout.setting !== (wasIndoors ? "indoor" : "outdoor") ? prevLayout.setting : undefined;
        const prevProperties = matchedEntity?.properties && typeof matchedEntity.properties === "object" ? (matchedEntity.properties as Record<string, unknown>) : {};
        const name = placementName ?? optString(matchedEntity?.name) ?? tag;
        const entity: StoredEntity = {
          catalogId: "",
          manufacturer: "",
          model: "",
          ...matchedEntity,
          id: entityId,
          kind: "equipment",
          label: placementName ?? optString(matchedEntity?.label) ?? name,
          name,
          category,
          parent: parentEntity?.id,
          anchor: { lng: pos[0] - origin[0], lat: pos[1] - origin[1], elevationM: round(elevationM - originElevationM, 3) },
          geometry: { kind: "point" },
          properties: electrical?.ratedAmps !== undefined ? { ...prevProperties, rated_current_a: electrical.ratedAmps } : prevProperties,
          layout: {
            ...prevLayout,
            ...(studioClass ? { class: studioClass } : {}),
            setting: chosenSetting ?? (level ? "indoor" : "outdoor"),
            facingDeg,
            ...(keepClassEnvelope ? {} : { dimensions: { widthM, depthM, heightM } }),
            elevationM,
            ...(electrical ? { workingSpace: { voltsToGround: electrical.voltsToGround, condition: electrical.condition } } : {}),
          },
        };
        if (!parentEntity) delete entity.parent;
        entitiesOut ??= [...entities];
        const list = entitiesOut;
        const entityIdx = list.findIndex((e) => e.id === entityId);
        if (entityIdx >= 0) list[entityIdx] = entity;
        else list.push(entity);

        recordTouch({
          buildingId: level?.buildingId,
          levelId: levelId ?? undefined,
          roomId: roomId ?? undefined,
          equipmentId: entityId,
        });
        changes.push({
          op,
          id,
          kind: "placement",
          action: existing ? "updated" : "created",
          name: placement.name ?? placement.tag,
          building_id: level?.buildingId,
          level_id: levelId ?? undefined,
          room_id: roomId ?? undefined,
          equipment_id: entityId,
          entity_action: entityIdx >= 0 ? "updated" : "created",
          ...(renamedFrom ? { renamed_from: renamedFrom } : {}),
          clearance_status: ws ? "checked" : "unrated",
          ...(warnings.length ? { warnings } : {}),
        });
        break;
      }

      case "upsert_route": {
        const requestedId = optId(raw.id, `${label}.id`);
        const existingIdx = requestedId ? layout.routes.findIndex((r) => r.id === requestedId) : -1;
        const existing = existingIdx >= 0 ? layout.routes[existingIdx] : undefined;
        const id = requestedId ?? newInteriorId("rte", now);

        const rawKind = optString(raw.kind) ?? existing?.kind;
        if (!rawKind || !(ROUTE_KINDS as readonly string[]).includes(rawKind)) {
          throw new ToolInputError(`${label}: kind must be one of ${ROUTE_KINDS.join(", ")} (got ${JSON.stringify(raw.kind)})`);
        }
        const kind = rawKind as RouteKind;

        const fromId = optId(raw.from_placement_id ?? raw.fromPlacementId, `${label}.from_placement_id`) ?? existing?.from.placementId;
        if (!fromId) throw new ToolInputError(`${label}: from_placement_id is required`);
        if (!layout.placements.some((p) => p.id === fromId)) {
          throw new ToolInputError(`${label}: from_placement_id '${fromId}' not found in layout placements`);
        }

        const rawToId = optId(raw.to_placement_id ?? raw.toPlacementId, `${label}.to_placement_id`) ?? existing?.to.placementId;
        const warnings: string[] = [];
        let toId = rawToId ?? fromId;
        if (rawToId !== undefined && !layout.placements.some((p) => p.id === rawToId)) {
          throw new ToolInputError(`${label}: to_placement_id '${rawToId}' not found in layout placements`);
        }
        if (rawToId === undefined) {
          toId = fromId;
          warnings.push(`to_placement_id omitted; defaulted destination endpoint to '${fromId}'`);
        }

        const levelId =
          raw.level_id === null || raw.levelId === null
            ? null
            : optId(raw.level_id ?? raw.levelId, `${label}.level_id`) ?? existing?.levelId ?? layout.placements.find((p) => p.id === fromId)?.levelId ?? null;
        if (levelId !== null && !layout.levels.some((l) => l.id === levelId)) {
          throw new ToolInputError(`${label}: level '${levelId}' not found`);
        }

        let path: Vec3[];
        if (raw.path !== undefined) {
          if (!Array.isArray(raw.path) || raw.path.length < 2) {
            throw new ToolInputError(`${label}: path must contain at least 2 [x, y, z] points`);
          }
          path = raw.path.map((pt, pi) => parseVec3(pt, `${label}.path[${pi}]`));
        } else if (existing) {
          path = existing.path;
        } else {
          throw new ToolInputError(`${label}: path is required`);
        }

        const width = optNumber(raw.width_m ?? raw.widthM) ?? existing?.sectionM.width ?? 0.3;
        const depth = optNumber(raw.depth_m ?? raw.depthM) ?? existing?.sectionM.depth ?? 0.1;
        if (width <= 0 || depth <= 0) throw new ToolInputError(`${label}: width_m and depth_m must be positive`);

        let carries: string[] = existing?.carries ?? [];
        if (raw.carries !== undefined) {
          if (!Array.isArray(raw.carries) || !raw.carries.every((c) => typeof c === "string" && c.trim().length > 0)) {
            throw new ToolInputError(`${label}: carries must be an array of non-empty strings`);
          }
          carries = raw.carries.map((c, ci) => validateId(c.trim(), `${label}.carries[${ci}]`));
        }

        const levelRooms = levelId !== null ? layout.rooms.filter((r) => r.levelId === levelId) : [];
        const penetrations = detectPenetrations(path, levelRooms);

        const route: LayoutRoute = {
          ...(existing ?? {}),
          id,
          kind,
          levelId,
          sectionM: { ...existing?.sectionM, width, depth },
          path,
          carries,
          from: existing?.from.placementId === fromId ? existing.from : { placementId: fromId },
          to: existing?.to.placementId === toId ? existing.to : { placementId: toId },
          penetrations,
          provenance: authoredProvenance(existing?.provenance),
        };

        if (existingIdx >= 0) layout.routes[existingIdx] = route;
        else layout.routes.push(route);

        const level = levelId !== null ? layout.levels.find((l) => l.id === levelId) : undefined;
        recordTouch({ buildingId: level?.buildingId, levelId: levelId ?? undefined });
        changes.push({
          op,
          id,
          kind: "route",
          action: existing ? "updated" : "created",
          building_id: level?.buildingId,
          level_id: levelId ?? undefined,
          length_m: round(pathLengthM(path), 2),
          ...(warnings.length ? { warnings } : {}),
        });
        break;
      }

      default:
        throw new ToolInputError(
          `Unknown interior operation '${op}'. Expected one of: upsert_level, upsert_room, delete_room, upsert_yard, place_interior_equipment, upsert_route.`,
        );
    }
  }

  return {
    data: { ...data, ...(entitiesOut ? { entities: entitiesOut, equipment: derivedEquipment(entitiesOut) } : {}), layout },
    layout,
    changes,
    touched,
    entitiesChanged: entitiesOut !== undefined,
  };
}
