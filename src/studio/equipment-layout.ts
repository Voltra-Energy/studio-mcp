/**
 * Equipment `layout` on a map entity, in Studio's storage shape
 * (`Web/Applications/Studio/src/lib/equipment/geometry/layout.ts` `EquipmentLayout`), with the typical
 * class envelopes of `envelopes.ts` and the NEC 110.26 / 110.34 working-space box of
 * `Web/Libraries/LayoutModel/src/nec.ts`. The clearance check mirrors LayoutModel's footprint and
 * working-space rectangles: the face is the front of the envelope, centred on the position, turned
 * `facingDeg` counter-clockwise from east.
 */
import { metresPerDegree, type LngLat, type XY } from "../geometry/polygon.js";
import { ToolInputError } from "../types.js";

export type EquipmentClass =
  | "transformer"
  | "switchgear"
  | "switchboard"
  | "panelboard"
  | "bess"
  | "inverter"
  | "ev-charger"
  | "service-entrance"
  | "transfer-switch"
  | "ups"
  | "generator"
  | "gateway"
  | "rack"
  | "generic";

export const EQUIPMENT_CLASSES: readonly EquipmentClass[] = [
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
];

export type EquipmentSetting = "indoor" | "outdoor";
export type WorkingSpaceCondition = 1 | 2 | 3;

export interface Envelope {
  widthM: number;
  depthM: number;
  heightM: number;
}

export interface EquipmentWorkingSpace {
  voltsToGround?: number;
  condition: WorkingSpaceCondition;
}

export interface EquipmentLayout {
  class?: EquipmentClass;
  size?: number;
  facingDeg?: number;
  workingSpace?: EquipmentWorkingSpace | null;
  setting?: EquipmentSetting;
  modelUrl?: string;
  dimensions?: Envelope;
  elevationM?: number;
  sceneType?: string;
}

/** A parsed op's layout fields: only the keys the op set. `dimensions: null` clears stored dimensions. */
export type EquipmentLayoutPatch = Omit<EquipmentLayout, "dimensions"> & { dimensions?: Envelope | null };

const SECTION_M = 0.914;
const RACK_UNIT_M = 0.04445;
const RACK_FRAME_M = 0.13;
const BESS_KWH_PER_CABINET = 250;
export const BESS_CONTAINER_KWH = 1000;
const BESS_20FT_MAX_KWH = 3000;
export const INVERTER_SKID_KW = 250;
export const DC_DISPENSER_KW = 50;
export const PAD_MOUNT_MAX_KVA = 5000;

const TRANSFORMER_KVA: readonly (readonly [number, Envelope])[] = [
  [150, { depthM: 1.35, widthM: 1.45, heightM: 1.3 }],
  [300, { depthM: 1.6, widthM: 1.7, heightM: 1.45 }],
  [500, { depthM: 1.7, widthM: 1.9, heightM: 1.6 }],
  [750, { depthM: 1.9, widthM: 2.0, heightM: 1.7 }],
  [1000, { depthM: 2.0, widthM: 2.1, heightM: 1.8 }],
  [1500, { depthM: 2.2, widthM: 2.3, heightM: 2.0 }],
  [2500, { depthM: 2.4, widthM: 2.5, heightM: 2.2 }],
  [5000, { depthM: 3.6, widthM: 4.2, heightM: 3.4 }],
];

const GENERATOR_KW: readonly (readonly [number, Envelope])[] = [
  [150, { depthM: 1.1, widthM: 2.6, heightM: 1.6 }],
  [500, { depthM: 1.6, widthM: 4.5, heightM: 2.2 }],
  [Number.POSITIVE_INFINITY, { depthM: 2.4, widthM: 7.5, heightM: 2.9 }],
];

const tableOf = (table: readonly (readonly [number, Envelope])[], size: number): Envelope =>
  (table.find(([upTo]) => upTo >= size) ?? table[table.length - 1]!)[1];

function sectionsOf(cls: EquipmentClass, size: number): number {
  if (cls === "bess") return Math.max(1, Math.ceil(size / BESS_KWH_PER_CABINET));
  return Math.max(1, Math.round(size));
}

/** Studio's `envelopeOf`: a class's typical envelope for a size and setting. */
export function envelopeOf(cls: EquipmentClass, size: number, setting: EquipmentSetting = "outdoor"): Envelope {
  switch (cls) {
    case "transformer":
      return tableOf(TRANSFORMER_KVA, size);
    case "switchboard":
      return { depthM: 0.61, widthM: SECTION_M * sectionsOf(cls, size), heightM: 2.29 };
    case "switchgear":
      return { depthM: 1.6, widthM: SECTION_M * sectionsOf(cls, size), heightM: 2.4 };
    case "panelboard":
      return { depthM: 0.146, widthM: 0.508, heightM: 1.52 };
    case "bess":
      if (setting === "outdoor" && size >= BESS_CONTAINER_KWH) {
        return size <= BESS_20FT_MAX_KWH ? { depthM: 2.44, widthM: 6.06, heightM: 2.9 } : { depthM: 2.44, widthM: 12.19, heightM: 2.9 };
      }
      return { depthM: 1.4, widthM: 1.3 * sectionsOf(cls, size), heightM: 2.3 };
    case "inverter":
      return size > INVERTER_SKID_KW ? { depthM: 2.5, widthM: 6.0, heightM: 2.6 } : { depthM: 0.3, widthM: 0.7, heightM: 0.95 };
    case "ev-charger":
      return size >= DC_DISPENSER_KW ? { depthM: 0.6, widthM: 0.8, heightM: 2.2 } : { depthM: 0.3, widthM: 0.35, heightM: 1.6 };
    case "service-entrance":
      return { depthM: 0.3, widthM: 1.2, heightM: 1.9 };
    case "transfer-switch":
      return { depthM: 0.75, widthM: 0.9, heightM: 2.0 };
    case "ups":
      return size <= 100 ? { depthM: 0.9, widthM: 0.6, heightM: 1.9 } : { depthM: 0.9, widthM: 1.6, heightM: 2.0 };
    case "generator":
      return tableOf(GENERATOR_KW, size);
    case "gateway":
      return { depthM: 0.12, widthM: 0.3, heightM: 0.4 };
    case "rack":
      return { depthM: 1.2, widthM: 0.6, heightM: Number((size * RACK_UNIT_M + RACK_FRAME_M).toFixed(3)) };
    case "generic":
      return { depthM: 1, widthM: 1, heightM: 1 };
  }
}

const CLASS_BY_CATEGORY: Record<string, EquipmentClass> = {
  transformer: "transformer",
  solid_state_transformer: "transformer",
  switchgear: "switchgear",
  battery: "bess",
  solar_inverter: "inverter",
  battery_inverter: "inverter",
  ev_charger: "ev-charger",
  meter: "service-entrance",
  ats: "transfer-switch",
  ups: "ups",
  generator: "generator",
  gateway: "gateway",
  rtu: "gateway",
  plc: "gateway",
};

/** Studio's `classOfCategory`: the class a category draws as, or null for one still drawn as a marker. */
export function classOfCategory(category: string | undefined): EquipmentClass | null {
  return (category && CLASS_BY_CATEGORY[category]) || null;
}

export const isEquipmentClass = (v: unknown): v is EquipmentClass => EQUIPMENT_CLASSES.includes(v as EquipmentClass);

const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** The property keys `ratedSizeOf` reads: an edit that sets one restates the rating. */
export const RATING_PROPERTY_KEYS: readonly string[] = [
  "kva", "rating_kva", "rated_power_kva", "capacity_kwh", "energy_kwh", "sections", "rating_a", "amps", "rack_units",
];

/**
 * The size a piece's ratings give its class (Studio's `ratedSizeOf`): kVA for a transformer or UPS
 * (never its kW), kWh for storage. Undefined when nothing states one.
 */
export function ratedSizeOf(
  cls: EquipmentClass,
  item: { ratedPowerKw?: unknown; properties?: Readonly<Record<string, unknown>> | undefined },
): number | undefined {
  const p = item.properties ?? {};
  switch (cls) {
    case "transformer":
    case "ups":
      return positive(p.kva) ?? positive(p.rating_kva) ?? positive(p.rated_power_kva);
    case "bess":
      return positive(p.capacity_kwh) ?? positive(p.energy_kwh);
    case "switchgear":
    case "switchboard":
      return positive(p.sections);
    case "inverter":
    case "ev-charger":
    case "generator":
      return positive(item.ratedPowerKw);
    case "service-entrance":
    case "transfer-switch":
      return positive(p.rating_a) ?? positive(p.amps);
    case "rack":
      return positive(p.rack_units);
    case "panelboard":
    case "gateway":
    case "generic":
      return undefined;
  }
}

const TYPICAL_SIZE: Record<EquipmentClass, number> = {
  transformer: 500,
  bess: 500,
  switchgear: 3,
  switchboard: 3,
  inverter: 100,
  "ev-charger": 11.5,
  generator: 500,
  ups: 100,
  "service-entrance": 400,
  "transfer-switch": 800,
  rack: 42,
  panelboard: 1,
  gateway: 1,
  generic: 1,
};

/** Studio's `DEFAULT_WORKING_SPACE`: the NEC 110.26(A)(1) condition each class is assumed to stand in outdoors. */
export const DEFAULT_WORKING_SPACE: Record<EquipmentClass, EquipmentWorkingSpace | null> = {
  transformer: null,
  switchgear: { condition: 1 },
  switchboard: { condition: 2 },
  panelboard: { condition: 2 },
  bess: { condition: 1 },
  inverter: { condition: 1 },
  "ev-charger": { condition: 1 },
  "service-entrance": { condition: 1 },
  "transfer-switch": { condition: 2 },
  ups: { condition: 2 },
  generator: null,
  gateway: null,
  rack: null,
  generic: null,
};

/** Studio's `defaultWorkingSpaceOf`: indoors, condition 1 becomes condition 2 (a wall across the space). */
export function defaultWorkingSpaceOf(cls: EquipmentClass, setting: EquipmentSetting): EquipmentWorkingSpace | null {
  const base = DEFAULT_WORKING_SPACE[cls];
  if (!base || setting !== "indoor" || base.condition !== 1) return base;
  return { ...base, condition: 2 };
}

const METRES_PER_FOOT = 0.3048;
const METRES_PER_INCH = 0.0254;
const NEC_110_26_MAX_VOLTS = 1000;
const MIN_WIDTH_M = 30 * METRES_PER_INCH;
const MIN_WIDTH_OVER_1000_V_M = 3 * METRES_PER_FOOT;
const MIN_HEIGHT_M = 6.5 * METRES_PER_FOOT;
const VOLTAGE_PROPERTY_KEYS = ["voltage_v", "nominal_voltage_v", "ac_voltage_v"] as const;

/**
 * The nominal voltage to ground a piece's own properties state: its line-to-line voltage over √3
 * (a 480 V wye is 277 V to ground). Undefined when none states one; the working space then goes
 * unchecked with a warning, as Studio does with no SLD voltage.
 */
export function voltsToGroundOfProperties(properties: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const p = properties ?? {};
  const v = VOLTAGE_PROPERTY_KEYS.map((k) => positive(p[k])).find((x) => x !== undefined);
  return v === undefined ? undefined : Math.round(v / Math.sqrt(3));
}

const DEPTH_FT: readonly (readonly [number, readonly [number, number, number]])[] = [
  [150, [3, 3, 3]],
  [600, [3, 3.5, 4]],
  [1000, [3, 4, 5]],
  [2500, [3, 4, 5]],
  [9000, [4, 5, 6]],
  [25000, [5, 6, 9]],
  [75000, [6, 8, 10]],
  [Number.POSITIVE_INFINITY, [8, 10, 12]],
];

/** NEC Table 110.26(A)(1) / 110.34(A): the depth of working space, metres. */
export function workingDepthM(volts: number, condition: WorkingSpaceCondition): number {
  const [, ft] = DEPTH_FT.find(([upTo]) => volts <= upTo)!;
  return ft[condition - 1]! * METRES_PER_FOOT;
}

/** Degrees normalized to [0, 360). */
export function normalizeDeg(deg: number): number {
  const d = deg % 360;
  const n = d < 0 ? d + 360 : d;
  return n === 360 || Object.is(n, -0) ? 0 : n;
}

function requirePositive(raw: unknown, field: string, ctx: string): number {
  const v = positive(raw);
  if (v === undefined) throw new ToolInputError(`${ctx}: ${field} must be a positive finite number (metres)`);
  return v;
}

function parseDimensions(raw: unknown, ctx: string): Envelope | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolInputError(`${ctx}: dimensions must be an object { width_m, depth_m, height_m } in metres (width across the front), or null to clear`);
  }
  const d = raw as Record<string, unknown>;
  return {
    widthM: requirePositive(d.width_m ?? d.widthM, "dimensions.width_m", ctx),
    depthM: requirePositive(d.depth_m ?? d.depthM, "dimensions.depth_m", ctx),
    heightM: requirePositive(d.height_m ?? d.heightM, "dimensions.height_m", ctx),
  };
}

function parseWorkingSpace(raw: unknown, ctx: string): EquipmentWorkingSpace | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ToolInputError(`${ctx}: working_space must be { condition: 1 | 2 | 3, volts_to_ground? } or null (no NEC working space applies)`);
  }
  const w = raw as Record<string, unknown>;
  const condition = w.condition;
  if (condition !== 1 && condition !== 2 && condition !== 3) {
    throw new ToolInputError(`${ctx}: working_space.condition must be 1, 2 or 3 (NEC 110.26(A)(1))`);
  }
  const rawVolts = w.volts_to_ground ?? w.voltsToGround;
  if (rawVolts === undefined) return { condition };
  const voltsToGround = positive(rawVolts);
  if (voltsToGround === undefined) throw new ToolInputError(`${ctx}: working_space.volts_to_ground must be a positive finite number`);
  return { condition, voltsToGround };
}

const has = (op: Record<string, unknown>, ...keys: string[]): string | undefined => keys.find((k) => op[k] !== undefined);

/** The layout fields an op sets, validated; keys it does not mention are absent. */
export function parseEquipmentLayout(op: Record<string, unknown>, ctx: string): EquipmentLayoutPatch {
  const patch: EquipmentLayoutPatch = {};
  const facingKey = has(op, "facing_deg", "facingDeg");
  if (facingKey) {
    const v = op[facingKey];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new ToolInputError(`${ctx}: facing_deg must be a finite number (degrees counter-clockwise from east)`);
    patch.facingDeg = normalizeDeg(v);
  }
  if (op.dimensions !== undefined) patch.dimensions = parseDimensions(op.dimensions, ctx);
  if (op.size !== undefined) patch.size = requirePositive(op.size, "size", ctx);
  if (op.setting !== undefined) {
    if (op.setting !== "indoor" && op.setting !== "outdoor") throw new ToolInputError(`${ctx}: setting must be "indoor" or "outdoor"`);
    patch.setting = op.setting;
  }
  const wsKey = has(op, "working_space", "workingSpace");
  if (wsKey) patch.workingSpace = parseWorkingSpace(op[wsKey], ctx);
  const elevKey = has(op, "elevation_m", "elevationM");
  if (elevKey) {
    const v = op[elevKey];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new ToolInputError(`${ctx}: elevation_m must be a finite number (metres above grade)`);
    patch.elevationM = v;
  }
  const classKey = has(op, "equipment_class", "class");
  if (classKey) {
    const v = op[classKey];
    if (!isEquipmentClass(v)) throw new ToolInputError(`${ctx}: unknown equipment_class '${String(v)}'. Valid classes: ${EQUIPMENT_CLASSES.join(", ")}`);
    patch.class = v;
  }
  const urlKey = has(op, "model_url", "modelUrl");
  if (urlKey) {
    const v = op[urlKey];
    if (typeof v !== "string" || !/^https:\/\/\S+$/.test(v)) throw new ToolInputError(`${ctx}: model_url must be an https:// URL to a glTF model`);
    patch.modelUrl = v;
  }
  const sceneKey = has(op, "scene_type", "sceneType");
  if (sceneKey) {
    const v = op[sceneKey];
    if (typeof v !== "string" || v.trim().length === 0) throw new ToolInputError(`${ctx}: scene_type must be a non-empty string`);
    patch.sceneType = v;
  }
  return patch;
}

/** Studio's `withDerivedSetting`: indoors on a building's floor; a block parent is its roof, so outdoors, as at grade. */
export const settingOfParentKind = (parentKind: string | undefined): EquipmentSetting =>
  parentKind === "building" ? "indoor" : "outdoor";

export interface MergeLayoutInput {
  existing: EquipmentLayout | undefined;
  patch: EquipmentLayoutPatch;
  /** The category before the edit (undefined for a new piece) and after it. */
  previousCategory: string | undefined;
  category: string;
  /** The kind of the parent the piece stood on before the edit, and the one it stands on after. */
  previousParentKind: string | undefined;
  parentKind: string | undefined;
  /** The edit restated a rating (rated_power_kw, energy_kwh or a rating property): re-derive the size. */
  ratingTouched: boolean;
  rating: { ratedPowerKw?: unknown; properties?: Record<string, unknown> | undefined };
}

/**
 * The stored layout after an edit: the existing layout under the op's fields, the setting following
 * the location unless a person chose one (Studio's `chosenSetting`), and the size derived from the
 * ratings when the op gives none. A size is in its class's unit (kWh, sections, kVA…), so a change of
 * class drops the old one.
 */
export function mergeEquipmentLayout(input: MergeLayoutInput): EquipmentLayout {
  const { existing, patch, parentKind, previousParentKind } = input;
  const { dimensions, ...rest } = patch;
  const layout: EquipmentLayout = { ...(existing ?? {}), ...rest };
  if (dimensions === null) delete layout.dimensions;
  else if (dimensions) layout.dimensions = dimensions;

  if (patch.setting === undefined) {
    const stored = existing?.setting;
    const chosen = stored !== undefined && existing !== undefined && stored !== settingOfParentKind(previousParentKind);
    if (!chosen) layout.setting = settingOfParentKind(parentKind);
  }

  if (patch.size === undefined) {
    const cls = layout.class ?? classOfCategory(input.category);
    if (existing !== undefined) {
      const previousCls = existing.class ?? classOfCategory(input.previousCategory);
      if (previousCls !== cls) delete layout.size;
    }
    const derived = cls ? ratedSizeOf(cls, input.rating) : undefined;
    if (derived !== undefined && (input.ratingTouched || layout.size === undefined)) layout.size = derived;
  }
  return layout;
}

export interface ResolvedEquipmentLayout {
  class: EquipmentClass;
  size: number;
  facingDeg: number;
  setting: EquipmentSetting;
  envelope: Envelope;
  workingSpace: EquipmentWorkingSpace | null;
  elevationM: number;
}

/**
 * A stored layout over its class defaults, or null for a piece Studio still draws as a marker (no
 * class; entered dimensions alone do not make a model). The working space's voltage to ground is the
 * one entered, else the one the piece's voltage properties give, else absent (unknown, not checked).
 */
export function resolveEquipmentLayout(entity: Readonly<Record<string, unknown>>): ResolvedEquipmentLayout | null {
  const stored = (entity.layout && typeof entity.layout === "object" ? entity.layout : {}) as EquipmentLayout;
  const dims = stored.dimensions && positive(stored.dimensions.widthM) && positive(stored.dimensions.depthM) && positive(stored.dimensions.heightM)
    ? stored.dimensions
    : undefined;
  const cls = isEquipmentClass(stored.class) ? stored.class : classOfCategory(typeof entity.category === "string" ? entity.category : undefined);
  if (!cls) return null;
  const setting: EquipmentSetting = stored.setting === "indoor" ? "indoor" : "outdoor";
  const properties = entity.properties && typeof entity.properties === "object" ? (entity.properties as Record<string, unknown>) : {};
  const size = positive(stored.size) ?? ratedSizeOf(cls, { ratedPowerKw: entity.ratedPowerKw, properties }) ?? TYPICAL_SIZE[cls];
  const ws = stored.workingSpace === undefined ? defaultWorkingSpaceOf(cls, setting) : stored.workingSpace;
  const voltsToGround = ws ? positive(ws.voltsToGround) ?? voltsToGroundOfProperties(properties) : undefined;
  return {
    class: cls,
    size,
    facingDeg: typeof stored.facingDeg === "number" && Number.isFinite(stored.facingDeg) ? stored.facingDeg : 0,
    setting,
    envelope: dims ?? envelopeOf(cls, size, setting),
    workingSpace: ws ? { condition: ws.condition, ...(voltsToGround !== undefined ? { voltsToGround } : {}) } : null,
    elevationM: typeof stored.elevationM === "number" && Number.isFinite(stored.elevationM) ? stored.elevationM : 0,
  };
}

/** LayoutModel's `rectOf`: a rectangle `depth` along the facing and `width` across it, centred `ahead` of `at`. */
export function rectOf(at: XY, facingDeg: number, depth: number, width: number, ahead = 0): XY[] {
  const a = (facingDeg * Math.PI) / 180;
  const fx = Math.cos(a);
  const fy = Math.sin(a);
  const cx = at[0] + fx * ahead;
  const cy = at[1] + fy * ahead;
  const pt = (s: number, t: number): XY => [cx + fx * s - fy * t, cy + fy * s + fx * t];
  const hd = depth / 2;
  const hw = width / 2;
  return [pt(-hd, -hw), pt(hd, -hw), pt(hd, hw), pt(-hd, hw)];
}

const OVERLAP_EPS_M = 1e-3;

/** Two convex rings share area (separating-axis test); touching edges are clear. */
export function convexOverlap(a: XY[], b: XY[]): boolean {
  for (const ring of [a, b]) {
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % ring.length]!;
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (len === 0) continue;
      const nx = -(q[1] - p[1]) / len;
      const ny = (q[0] - p[0]) / len;
      const project = (r: XY[]) => r.map(([x, y]) => x * nx + y * ny);
      const pa = project(a);
      const pb = project(b);
      if (Math.min(...pa) >= Math.max(...pb) - OVERLAP_EPS_M || Math.min(...pb) >= Math.max(...pa) - OVERLAP_EPS_M) return false;
    }
  }
  return true;
}

export interface ClearanceSubject {
  id: string;
  label: string;
  at: LngLat;
  /** The floor or grade under the piece, metres above grade: its working space rises from here. */
  floorM: number;
  layout: ResolvedEquipmentLayout;
}

interface Placed {
  subject: ClearanceSubject;
  footprint: XY[];
  workingSpace: { ring: XY[]; depthM: number; topM: number; condition: WorkingSpaceCondition; volts: number } | null;
}

/** Longitude degrees normalized to [-180, 180). */
export function wrapLng(lng: number): number {
  const w = (((lng + 180) % 360) + 360) % 360 - 180;
  return Object.is(w, -0) ? 0 : w;
}

/** The working-space box of LayoutModel's `workingSpaceOf`: from the floor up to the 6.5 ft minimum or the top of the equipment. */
function placeIn(subject: ClearanceSubject, origin: LngLat): Placed {
  const m = metresPerDegree(origin[1]);
  const at: XY = [wrapLng(subject.at[0] - origin[0]) * m.east, (subject.at[1] - origin[1]) * m.north];
  const { envelope: env, facingDeg, workingSpace: ws, elevationM } = subject.layout;
  const footprint = rectOf(at, facingDeg, env.depthM, env.widthM);
  if (!ws || ws.voltsToGround === undefined) return { subject, footprint, workingSpace: null };
  const volts = ws.voltsToGround;
  const depthM = workingDepthM(volts, ws.condition);
  const widthM = Math.max(volts > NEC_110_26_MAX_VOLTS ? MIN_WIDTH_OVER_1000_V_M : MIN_WIDTH_M, env.widthM);
  const ring = rectOf(at, facingDeg, depthM, widthM, env.depthM / 2 + depthM / 2);
  const topM = subject.floorM + Math.max(MIN_HEIGHT_M, elevationM - subject.floorM + env.heightM);
  return { subject, footprint, workingSpace: { ring, depthM, topM, condition: ws.condition, volts } };
}

const nameOf = (s: ClearanceSubject) => (s.label && s.label !== s.id ? `'${s.label}' (${s.id})` : `'${s.id}'`);

const heightsOverlap = (aBase: number, aTop: number, bBase: number, bTop: number) => aBase < bTop && bBase < aTop;

function blockedWorkingSpace(owner: Placed, intruder: Placed): string | undefined {
  const ws = owner.workingSpace;
  if (!ws) return undefined;
  const ib = intruder.subject.layout.elevationM;
  if (!heightsOverlap(owner.subject.floorM, ws.topM, ib, ib + intruder.subject.layout.envelope.heightM)) return undefined;
  if (!convexOverlap(ws.ring, intruder.footprint)) return undefined;
  const rule = ws.volts > NEC_110_26_MAX_VOLTS ? "NEC 110.34(A)" : "NEC 110.26(A)";
  return `${rule} working space: ${nameOf(owner.subject)} needs ${ws.depthM.toFixed(2)} m clear in front of its face (facing ${owner.subject.layout.facingDeg.toFixed(0)}°, condition ${ws.condition}, ${ws.volts} V to ground) but ${nameOf(intruder.subject)} stands in it; move ${nameOf(intruder.subject)} or turn ${nameOf(owner.subject)} with facing_deg (engineer to verify against the adopted NEC and the AHJ)`;
}

/**
 * The warnings between one piece and one other, wherever each is parented (Studio's map compares
 * every placed piece in world coordinates): envelopes that clash at shared heights, and each one's
 * working space the other stands in.
 */
export function clearanceWarnings(a: ClearanceSubject, b: ClearanceSubject): string[] {
  const pa = placeIn(a, a.at);
  const pb = placeIn(b, a.at);
  const out: string[] = [];
  const ae = a.layout;
  const be = b.layout;
  if (heightsOverlap(ae.elevationM, ae.elevationM + ae.envelope.heightM, be.elevationM, be.elevationM + be.envelope.heightM) && convexOverlap(pa.footprint, pb.footprint)) {
    out.push(`Equipment overlap: ${nameOf(a)} (${ae.envelope.widthM.toFixed(2)} × ${ae.envelope.depthM.toFixed(2)} m) overlaps ${nameOf(b)} (${be.envelope.widthM.toFixed(2)} × ${be.envelope.depthM.toFixed(2)} m); move one apart or adjust facing_deg / dimensions`);
  }
  const ab = blockedWorkingSpace(pa, pb);
  if (ab) out.push(ab);
  const ba = blockedWorkingSpace(pb, pa);
  if (ba) out.push(ba);
  return out;
}

/** Studio's `unknownVoltageFindings`: a piece whose working space goes unchecked for want of a voltage. */
export function unknownVoltageWarning(subject: ClearanceSubject): string | undefined {
  const ws = subject.layout.workingSpace;
  if (!ws || ws.voltsToGround !== undefined) return undefined;
  return `NEC 110.26 / 110.34 working-space voltage unknown for ${nameOf(subject)}: its working space (condition ${ws.condition}) is not checked; set working_space.volts_to_ground or a voltage_v property (engineer to verify against the adopted NEC and the AHJ)`;
}

interface AnchoredEntity {
  id: string;
  kind: string;
  label?: string | undefined;
  parent?: string | undefined;
  anchor?: { lng: number; lat: number; elevationM?: number } | null | undefined;
  [k: string]: unknown;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A position to place from: finite, and for a piece on no parent not LayoutModel's unplaced (0, 0) (`isUnplacedPiece`). */
export function hasPlacedAnchor(entity: Pick<AnchoredEntity, "anchor" | "parent">): boolean {
  const a = entity.anchor;
  if (!a || !finite(a.lng) || !finite(a.lat)) return false;
  return Boolean(entity.parent) || a.lng !== 0 || a.lat !== 0;
}

function worldOf(entity: AnchoredEntity, entities: readonly AnchoredEntity[]): { at: LngLat; floorM: number } | undefined {
  if (!hasPlacedAnchor(entity)) return undefined;
  let lng = entity.anchor!.lng;
  let lat = entity.anchor!.lat;
  const seen = new Set([entity.id]);
  const chain: AnchoredEntity[] = [];
  let id = entity.parent;
  while (id) {
    const parent = entities.find((e) => e.id === id);
    if (!parent || seen.has(id) || !parent.anchor || !finite(parent.anchor.lng) || !finite(parent.anchor.lat)) return undefined;
    seen.add(id);
    chain.push(parent);
    lng += parent.anchor.lng;
    lat += parent.anchor.lat;
    id = parent.parent;
  }
  return { at: [wrapLng(lng), lat], floorM: floorUnder(entity, chain) };
}

/**
 * The highest surface at or below the piece's base: grade, its parent's floor, or the roof of the
 * block it stands on.
 */
function floorUnder(entity: AnchoredEntity, chain: readonly AnchoredEntity[]): number {
  const layout = (entity.layout && typeof entity.layout === "object" ? entity.layout : {}) as EquipmentLayout;
  const base = finite(layout.elevationM) ? layout.elevationM : 0;
  const parentElev = chain.reduce((sum, p) => sum + (finite(p.anchor?.elevationM) ? p.anchor!.elevationM! : 0), 0);
  const parent = chain[0];
  const roof = parent?.kind === "block" && positive(parent.wallHeight) !== undefined ? parentElev + (parent.wallHeight as number) : undefined;
  const surfaces = [0, ...(parent ? [parentElev] : []), ...(roof !== undefined ? [roof] : [])];
  return Math.max(...surfaces.filter((s) => s <= base + OVERLAP_EPS_M), Math.min(0, base));
}

/** A placed equipment entity as a clearance subject, or undefined for one drawn as a marker, unplaced, or with no resolvable position. */
export function clearanceSubjectOf(entity: AnchoredEntity, entities: readonly AnchoredEntity[]): ClearanceSubject | undefined {
  if (entity.kind !== "equipment") return undefined;
  const world = worldOf(entity, entities);
  if (!world) return undefined;
  const layout = resolveEquipmentLayout(entity);
  if (!layout) return undefined;
  return { id: entity.id, label: String(entity.name ?? entity.label ?? entity.id), at: world.at, floorM: world.floorM, layout };
}

/**
 * Pad and NEC 110.26 working-space warnings for `entity` against every other placed equipment piece
 * whose heights it shares, plus a warning when its own working space goes unchecked for an unknown
 * voltage. `against` narrows the others checked (a row checks each unit against the existing pieces
 * and the units before it).
 */
export function checkEquipmentClearances(
  entity: AnchoredEntity,
  allEntities: readonly AnchoredEntity[],
  against: (other: AnchoredEntity) => boolean = () => true,
): string[] {
  const subject = clearanceSubjectOf(entity, allEntities);
  if (!subject) return [];
  const out: string[] = [];
  const unknown = unknownVoltageWarning(subject);
  if (unknown) out.push(unknown);
  for (const other of allEntities) {
    if (other.id === entity.id || other.kind !== "equipment" || !against(other)) continue;
    const o = clearanceSubjectOf(other, allEntities);
    if (o) out.push(...clearanceWarnings(subject, o));
  }
  return out;
}
