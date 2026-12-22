import { describe, expect, it, vi } from "vitest";
import { fromLocalMetres, type LngLat, toLocalMetres } from "../src/geometry/polygon.js";
import * as solar from "../src/geometry/solar.js";
import { absoluteRing, applyMapOperations, type StoredEntity, worldAnchor } from "../src/studio/entities.js";
import {
  convexOverlap,
  type EquipmentLayout,
  envelopeOf,
  normalizeDeg,
  rectOf,
  resolveEquipmentLayout,
  workingDepthM,
} from "../src/studio/equipment-layout.js";
import { geoToSitePlan } from "../src/studio/interior.js";
import { ToolInputError } from "../src/types.js";
import { square } from "./helpers/mock-api.js";

const LNG = -121.57;
const LAT = 37.0;

const VOLTAGE_UNKNOWN = /working-space voltage unknown/;
/** A change's warnings other than the unknown-voltage notice every un-rated piece with a working space carries. */
const otherWarnings = (c: { warnings?: string[] | undefined }) => {
  const w = (c.warnings ?? []).filter((x) => !VOLTAGE_UNKNOWN.test(x));
  return w.length > 0 ? w : undefined;
};

const CANONICAL_CATEGORIES = [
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

describe("place_equipment categories", () => {
  it("accepts every canonical category cleanly without warnings", () => {
    const ops = CANONICAL_CATEGORIES.map((category, i) => ({
      op: "place_equipment",
      id: `eq_${i}`,
      category,
      name: `EQ-${i}`,
      lng: LNG + i * 0.0003,
      lat: LAT,
    }));
    const result = applyMapOperations({ entities: [] }, ops);
    const entities = result.data.entities as StoredEntity[];
    expect(entities.map((e) => e.category)).toEqual([...CANONICAL_CATEGORIES]);
    for (const change of result.changes) {
      expect(otherWarnings(change)).toBeUndefined();
    }
    const derived = result.data.equipment as { category: string; kind: string }[];
    expect(derived.map((e) => e.category)).toEqual([...CANONICAL_CATEGORIES]);
    expect(derived.map((e) => e.kind)).toEqual([...CANONICAL_CATEGORIES]);
  });

  it.each([
    ["inverter", "solar_inverter", /solar_inverter.*battery_inverter.*hybrid_inverter/],
    ["pv_inverter", "solar_inverter", /solar_inverter.*battery_inverter.*hybrid_inverter/],
    ["PV-Inverter", "solar_inverter", /solar_inverter/],
    ["switchboard", "switchgear", /normalized category 'switchboard' to 'switchgear'/],
    ["panelboard", "switchgear", /normalized category 'panelboard' to 'switchgear'/],
    ["panel", "switchgear", /normalized category 'panel' to 'switchgear'/],
    ["main_switchboard", "switchgear", /normalized category 'main_switchboard' to 'switchgear'/],
    ["Main Switchboard", "switchgear", /normalized category 'Main Switchboard' to 'switchgear'/],
    ["bess", "battery", /normalized category 'bess' to 'battery'/],
    ["ess", "battery", /normalized category 'ess' to 'battery'/],
    ["pcs", "battery_inverter", /normalized category 'pcs' to 'battery_inverter'/],
    ["circuit_breaker", "breaker", /normalized category 'circuit_breaker' to 'breaker'/],
    ["power_meter", "meter", /normalized category 'power_meter' to 'meter'/],
    ["ats_switch", "ats", /normalized category 'ats_switch' to 'ats'/],
    [" Solar-Inverter ", "solar_inverter", /normalized category/],
  ])("normalizes alias '%s' to '%s' with a warning", (raw, expected, pattern) => {
    const result = applyMapOperations({ entities: [] }, [
      { op: "place_equipment", id: "eq1", category: raw, name: "Unit 1", lng: LNG, lat: LAT },
    ]);
    const entity = (result.data.entities as StoredEntity[])[0]!;
    expect(entity.category).toBe(expected);
    expect(otherWarnings(result.changes[0]!)).toHaveLength(1);
    expect(otherWarnings(result.changes[0]!)![0]).toMatch(pattern);
  });

  it("rejects unknown categories and solar_array with a ToolInputError listing canonical categories", () => {
    for (const bad of ["flux_capacitor", "solar_array", "pv_array"]) {
      expect(() =>
        applyMapOperations({ entities: [] }, [
          { op: "place_equipment", category: bad, lng: LNG, lat: LAT },
        ]),
      ).toThrow(ToolInputError);
      try {
        applyMapOperations({ entities: [] }, [
          { op: "place_equipment", category: bad, lng: LNG, lat: LAT },
        ]);
      } catch (err) {
        expect(err).toBeInstanceOf(ToolInputError);
        const msg = (err as Error).message;
        expect(msg).toContain("solar_inverter");
        expect(msg).toContain("switchgear");
        expect(msg).toContain("battery_inverter");
      }
    }
  });

  it("lists canonical categories when category is missing", () => {
    expect(() =>
      applyMapOperations({ entities: [] }, [
        { op: "place_equipment", lng: LNG, lat: LAT },
      ]),
    ).toThrow(/solar_inverter/);
  });
});

describe("rooftop upsert_solar_array auto-binding", () => {
  it("auto-binds parentFaceId and defaults roof elevation to wallHeight for a single flat-block building", () => {
    const building: StoredEntity = {
      id: "b1",
      kind: "building",
      anchor: { lng: LNG, lat: LAT, elevationM: 12 },
    };
    const block: StoredEntity = {
      id: "b1:block-0",
      kind: "block",
      parent: "b1",
      anchor: { lng: 0, lat: 0, elevationM: 0 },
      wallHeight: 9,
    };

    const roofRing = square(LNG, LAT, 30);
    const result = applyMapOperations({ entities: [building, block] }, [
      { op: "upsert_solar_array", id: "pv1", parent_id: "b1", ring: roofRing },
    ]);
    const entities = result.data.entities as StoredEntity[];
    const pv = entities.find((e) => e.id === "pv1")!;
    expect(pv.parent).toBe("b1");
    expect(pv.parentFaceId).toBe("b1:block-0");
    expect(pv.placement).toBe("roof");
    expect(pv.anchor.elevationM).toBe(9);
    expect(absoluteRing(pv, entities)).toEqual(roofRing);
    expect(Math.abs(worldAnchor(pv, entities)[0] - LNG)).toBeLessThan(0.001);
  });

  it("auto-binds when block explicitly has roof.type === 'flat' and works in the same batch after upsert_building", () => {
    const result = applyMapOperations({ entities: [] }, [
      { op: "upsert_building", id: "b1", ring: square(LNG, LAT, 40), wall_height_m: 11 },
      { op: "upsert_solar_array", id: "pv1", parent_id: "b1", ring: square(LNG, LAT, 30) },
    ]);
    const entities = result.data.entities as StoredEntity[];
    const pv = entities.find((e) => e.id === "pv1")!;
    expect(pv.parentFaceId).toBe("b1:block-0");
    expect(pv.anchor.elevationM).toBe(11);

    const flatBuilding: StoredEntity = { id: "b2", kind: "building", anchor: { lng: LNG, lat: LAT, elevationM: 0 } };
    const flatBlock: StoredEntity = {
      id: "b2:block-0",
      kind: "block",
      parent: "b2",
      anchor: { lng: 0, lat: 0, elevationM: 0 },
      wallHeight: 7.5,
      roof: { type: "flat" },
    };
    const r2 = applyMapOperations({ entities: [flatBuilding, flatBlock] }, [
      { op: "upsert_solar_array", id: "pv2", parent_id: "b2", ring: square(LNG, LAT, 25) },
    ]);
    const pv2 = (r2.data.entities as StoredEntity[]).find((e) => e.id === "pv2")!;
    expect(pv2.parentFaceId).toBe("b2:block-0");
    expect(pv2.anchor.elevationM).toBe(7.5);
  });

  it("preserves explicit elevation_m and explicit parent_face_id", () => {
    const building: StoredEntity = { id: "b1", kind: "building", anchor: { lng: LNG, lat: LAT, elevationM: 10 } };
    const block: StoredEntity = {
      id: "b1:block-0",
      kind: "block",
      parent: "b1",
      anchor: { lng: 0, lat: 0, elevationM: 0 },
      wallHeight: 8,
    };

    const withExplicitElev = applyMapOperations({ entities: [building, block] }, [
      { op: "upsert_solar_array", id: "pv1", parent_id: "b1", elevation_m: 25, ring: square(LNG, LAT, 25) },
    ]);
    const pv1 = (withExplicitElev.data.entities as StoredEntity[]).find((e) => e.id === "pv1")!;
    expect(pv1.parentFaceId).toBe("b1:block-0");
    expect(pv1.anchor.elevationM).toBe(15);

    const withZeroElev = applyMapOperations({ entities: [building, block] }, [
      { op: "upsert_solar_array", id: "pv_zero", parent_id: "b1", elevation_m: 10, ring: square(LNG, LAT, 25) },
    ]);
    const pvZero = (withZeroElev.data.entities as StoredEntity[]).find((e) => e.id === "pv_zero")!;
    expect(pvZero.parentFaceId).toBe("b1:block-0");
    expect(pvZero.anchor.elevationM).toBe(0);

    const withExplicitFace = applyMapOperations({ entities: [building, block] }, [
      { op: "upsert_solar_array", id: "pv2", parent_id: "b1", parent_face_id: "b1:block-0", ring: square(LNG, LAT, 25) },
    ]);
    const pv2 = (withExplicitFace.data.entities as StoredEntity[]).find((e) => e.id === "pv2")!;
    expect(pv2.parentFaceId).toBe("b1:block-0");
    expect(pv2.anchor.elevationM).toBe(-10);
  });

  it("does not auto-bind pitched roofs or multi-block buildings", () => {
    const pitchedBuilding: StoredEntity = { id: "bp", kind: "building", anchor: { lng: LNG, lat: LAT, elevationM: 0 } };
    const pitchedBlock: StoredEntity = {
      id: "bp:block-0",
      kind: "block",
      parent: "bp",
      anchor: { lng: 0, lat: 0, elevationM: 0 },
      wallHeight: 8,
      roof: { type: "gable", pitchDeg: 25 },
    };
    const rPitched = applyMapOperations({ entities: [pitchedBuilding, pitchedBlock] }, [
      { op: "upsert_solar_array", id: "pv_p", parent_id: "bp", ring: square(LNG, LAT, 25) },
    ]);
    const pvP = (rPitched.data.entities as StoredEntity[]).find((e) => e.id === "pv_p")!;
    expect(pvP.parentFaceId).toBeUndefined();
    expect(pvP.anchor.elevationM).toBe(0);

    const multiBuilding: StoredEntity = { id: "bm", kind: "building", anchor: { lng: LNG, lat: LAT, elevationM: 0 } };
    const block0: StoredEntity = { id: "bm:block-0", kind: "block", parent: "bm", anchor: { lng: 0, lat: 0, elevationM: 0 }, wallHeight: 8 };
    const block1: StoredEntity = { id: "bm:block-1", kind: "block", parent: "bm", anchor: { lng: 0, lat: 0, elevationM: 0 }, wallHeight: 12 };
    const rMulti = applyMapOperations({ entities: [multiBuilding, block0, block1] }, [
      { op: "upsert_solar_array", id: "pv_m", parent_id: "bm", ring: square(LNG, LAT, 25) },
    ]);
    const pvM = (rMulti.data.entities as StoredEntity[]).find((e) => e.id === "pv_m")!;
    expect(pvM.parentFaceId).toBeUndefined();
    expect(pvM.anchor.elevationM).toBe(0);
  });
});

describe("distant coordinate warnings (> 2 km)", () => {
  it("warns when placing a polygon or equipment > 2 km from siteLocation", () => {
    // ~5.5 km north of LAT (0.05 deg lat ~= 5.56 km)
    const farLat = LAT + 0.05;
    const result = applyMapOperations(
      { entities: [] },
      [
        { op: "upsert_site_boundary", ring: square(LNG, farLat, 100) },
        { op: "upsert_building", ring: square(LNG, farLat, 30) },
        { op: "place_equipment", category: "solar_inverter", name: "INV-1", lng: LNG, lat: farLat },
      ],
      { siteLocation: { lat: LAT, lng: LNG } },
    );
    expect(result.changes).toHaveLength(3);
    for (const change of result.changes) {
      expect(change.warnings?.some((w) => /5\.\d km/.test(w))).toBe(true);
    }
  });

  it("does not warn when placing entities within 2 km of siteLocation", () => {
    // ~550 m north of LAT
    const nearLat = LAT + 0.005;
    const result = applyMapOperations(
      { entities: [] },
      [
        { op: "upsert_site_boundary", ring: square(LNG, nearLat, 100) },
        { op: "upsert_building", ring: square(LNG, nearLat, 30) },
        { op: "place_equipment", category: "switchgear", name: "SWG-1", lng: LNG, lat: nearLat },
      ],
      { siteLocation: { lat: LAT, lng: LNG } },
    );
    for (const change of result.changes) {
      expect(otherWarnings(change)).toBeUndefined();
    }
  });

  it("warns when placing entities > 2 km from an existing site-boundary even without siteLocation", () => {
    const farLat = LAT + 0.1; // ~11.1 km north
    const result = applyMapOperations({ entities: [] }, [
      { op: "upsert_site_boundary", ring: square(LNG, LAT, 200) },
      { op: "upsert_building", ring: square(LNG, farLat, 30) },
      { op: "place_equipment", category: "inverter", name: "INV-1", lng: LNG, lat: farLat },
    ]);
    expect(result.changes[0]!.warnings).toBeUndefined();
    expect(result.changes[1]!.warnings?.some((w) => /11\.\d km/.test(w))).toBe(true);
    // Equipment gets both category alias warning and distance warning
    expect(otherWarnings(result.changes[2]!)).toHaveLength(2);
    expect(result.changes[2]!.warnings!.some((w) => /normalized category/.test(w))).toBe(true);
    expect(result.changes[2]!.warnings!.some((w) => /11\.\d km/.test(w))).toBe(true);
  });
});

const ALL_BUILDING_USES = [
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

describe("upsert_building rich massing, roofs, parapets, and uses", () => {
  it("accepts all 12 existing uses and 5 new Voltra uses and normalizes underscores/spaces", () => {
    const ops = ALL_BUILDING_USES.map((use, i) => ({
      op: "upsert_building",
      id: `b_use_${i}`,
      ring: square(LNG, LAT, 20),
      use,
    }));
    const res = applyMapOperations({ entities: [] }, ops);
    const buildings = (res.data.entities as StoredEntity[]).filter((e) => e.kind === "building");
    expect(buildings.map((b) => b.use)).toEqual([...ALL_BUILDING_USES]);

    const normalized = applyMapOperations({ entities: [] }, [
      { op: "upsert_building", id: "b_n1", ring: square(LNG, LAT, 20), use: "cold_storage" },
      { op: "upsert_building", id: "b_n2", ring: square(LNG, LAT, 20), use: "data_center" },
      { op: "upsert_building", id: "b_n3", ring: square(LNG, LAT, 20), use: "EV Hub" },
    ]);
    const normBuildings = (normalized.data.entities as StoredEntity[]).filter((e) => e.kind === "building");
    expect(normBuildings.map((b) => b.use)).toEqual(["cold-storage", "data-center", "ev-hub"]);
  });

  it("rejects unknown building uses with a ToolInputError listing valid uses", () => {
    expect(() =>
      applyMapOperations({ entities: [] }, [
        { op: "upsert_building", id: "b_bad", ring: square(LNG, LAT, 20), use: "spaceship" },
      ]),
    ).toThrow(ToolInputError);
    try {
      applyMapOperations({ entities: [] }, [
        { op: "upsert_building", id: "b_bad", ring: square(LNG, LAT, 20), use: "spaceship" },
      ]);
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("cold-storage");
      expect(msg).toContain("ev-hub");
      expect(msg).toContain("warehouse");
      expect(msg).toContain("data-center");
    }
  });

  it("supports flat, hip, shed, gable, barrel, and sawtooth roofs and parapet_m on single-block buildings", () => {
    const res = applyMapOperations({ entities: [] }, [
      { op: "upsert_building", id: "b_flat", ring: square(LNG, LAT, 30), roof: { type: "flat" }, parapet_m: 1.1 },
      { op: "upsert_building", id: "b_hip", ring: square(LNG, LAT, 30), roof: { type: "hip", ridge_height_m: 3.5 }, parapetM: 0 },
      { op: "upsert_building", id: "b_shed", ring: square(LNG, LAT, 30), roof: { type: "shed", ridge_height_m: 2.5, slope_angle_deg: 90 } },
      { op: "upsert_building", id: "b_gable", ring: square(LNG, LAT, 30), roof: { type: "gable", ridge_height_m: 4, ridge_angle_deg: 45 } },
      { op: "upsert_building", id: "b_gable_min", ring: square(LNG, LAT, 30), roof: { type: "gable", ridgeHeight: 3 } },
      { op: "upsert_building", id: "b_barrel", ring: square(LNG, LAT, 30), roof: { type: "barrel", ridgeHeight: 46 } },
      { op: "upsert_building", id: "b_angled", ring: square(LNG, LAT, 30), roof: { type: "barrel", ridgeHeight: 12, ridgeAngleDeg: 35 } },
      { op: "upsert_building", id: "b_saw", ring: square(LNG, LAT, 30), roof: { type: "sawtooth", ridge_height_m: 2.8, bays: 4, orientation_deg: 180 } },
    ]);
    const entities = res.data.entities as StoredEntity[];
    const blockOf = (id: string) => entities.find((e) => e.id === `${id}:block-0`)!;
    expect(blockOf("b_flat").roof).toEqual({ type: "flat" });
    expect(blockOf("b_flat").parapetM).toBe(1.1);
    expect(blockOf("b_hip").roof).toEqual({ type: "hip", ridgeHeight: 3.5 });
    expect(blockOf("b_hip").parapetM).toBe(0);
    expect(blockOf("b_shed").roof).toEqual({ type: "shed", ridgeHeight: 2.5, slopeAngleDeg: 90 });
    expect(blockOf("b_gable").roof).toEqual({ type: "gable", ridgeHeight: 4, ridgeAngleDeg: 45 });
    expect(blockOf("b_gable_min").roof).toEqual({ type: "gable", ridgeHeight: 3 });
    expect(blockOf("b_barrel").roof).toStrictEqual({ type: "barrel", ridgeHeight: 46 });
    expect(blockOf("b_angled").roof).toEqual({ type: "barrel", ridgeHeight: 12, ridgeAngleDeg: 35 });
    expect(blockOf("b_saw").roof).toEqual({ type: "sawtooth", ridgeHeight: 2.8, bays: 4, orientationDeg: 180 });
  });

  it.each([
    ["unknown roof type", { roof: { type: "dome", ridge_height_m: 3 } }],
    ["non-object roof", { roof: "flat" }],
    ["hip non-positive ridge", { roof: { type: "hip", ridge_height_m: 0 } }],
    ["hip negative ridge", { roof: { type: "hip", ridge_height_m: -2 } }],
    ["shed missing slope", { roof: { type: "shed", ridge_height_m: 2 } }],
    ["shed slope out of range", { roof: { type: "shed", ridge_height_m: 2, slope_angle_deg: 360 } }],
    ["gable angle out of range", { roof: { type: "gable", ridge_height_m: 2, ridge_angle_deg: -10 } }],
    ["barrel zero ridge", { roof: { type: "barrel", ridgeHeight: 0 } }],
    ["barrel negative ridge", { roof: { type: "barrel", ridgeHeight: -1 } }],
    ["barrel infinite ridge", { roof: { type: "barrel", ridgeHeight: Infinity } }],
    ["barrel non-finite angle", { roof: { type: "barrel", ridgeHeight: 12, ridgeAngleDeg: NaN } }],
    ["barrel angle out of range", { roof: { type: "barrel", ridge_height_m: 12, ridge_angle_deg: 360 } }],
    ["sawtooth invalid bays", { roof: { type: "sawtooth", ridge_height_m: 2, bays: 0 } }],
    ["imported mesh missing faces", { roof: { type: "imported_mesh" } }],
    ["imported mesh incomplete face", { roof: { type: "imported_mesh", faces: [{ id: "face" }] } }],
    ["sawtooth exceeds LayoutModel limit", { roof: { type: "sawtooth", ridge_height_m: 2, bays: 33 } }],
    ["sawtooth fractional bays", { roof: { type: "sawtooth", ridge_height_m: 2, bays: 2.5 } }],
    ["sawtooth angle out of range", { roof: { type: "sawtooth", ridge_height_m: 2, orientation_deg: 360 } }],
    ["negative parapet", { parapet_m: -0.5 }],
  ])("rejects invalid roof or parapet (%s)", (_label, extra) => {
    expect(() =>
      applyMapOperations({ entities: [] }, [
        { op: "upsert_building", id: "b_err", ring: square(LNG, LAT, 30), ...extra },
      ]),
    ).toThrow(ToolInputError);
  });

  it("keeps an explicit zero ridge angle on a barrel block", () => {
    const ring = square(LNG, LAT, 30);
    const { data } = applyMapOperations({}, [{
      op: "upsert_building", id: "b", ring,
      blocks: [{ ring, roof: { type: "barrel", ridge_height_m: 12, ridge_angle_deg: 0 } }],
    }]);
    expect(byId(data, "b:block-0").roof).toEqual({ type: "barrel", ridgeHeight: 12, ridgeAngleDeg: 0 });
  });

  it("creates multi-block massing with zero horizontal child anchors and building-relative outerRing coordinates", () => {
    const boundaryRing = square(LNG, LAT, 200);
    const footprint = square(LNG, LAT, 60);
    const westWing = square(LNG - 0.00015, LAT, 25);
    const eastTower = square(LNG + 0.00015, LAT + 0.00005, 20);

    const res = applyMapOperations({ entities: [] }, [
      { op: "upsert_site_boundary", id: "site_1", ring: boundaryRing },
      {
        op: "upsert_building",
        id: "b_multi",
        parent_id: "site_1",
        label: "Campus HQ",
        use: "manufacturing",
        ring: footprint,
        blocks: [
          {
            label: "West Hall",
            ring: westWing,
            wall_height_m: 10,
            storeys: 1,
            parapet_m: 0.8,
            setback_m: 1.5,
            roof: { type: "sawtooth", ridge_height_m: 2.5, bays: 3, orientation_deg: 0 },
          },
          {
            id: "b_multi:penthouse",
            label: "East Tower",
            ring: eastTower,
            elevation_m: 10,
            wall_height_m: 14,
            storeys: 3,
            parapet_m: 1.2,
            roof: { type: "flat" },
          },
        ],
      },
    ]);

    const entities = res.data.entities as StoredEntity[];
    const building = entities.find((e) => e.id === "b_multi")!;
    expect(building.typeSource).toEqual({ kind: "user", confidence: "high" });
    const blocks = entities.filter((e) => e.kind === "block" && e.parent === "b_multi");
    expect(blocks).toHaveLength(2);

    const b0 = blocks.find((b) => b.id === "b_multi:block-0")!;
    const b1 = blocks.find((b) => b.id === "b_multi:penthouse")!;

    expect(b0.label).toBe("West Hall");
    expect(b0.wallHeight).toBe(10);
    expect(b0.storeys).toBe(1);
    expect(b0.parapetM).toBe(0.8);
    expect(b0.setbackM).toBe(1.5);
    expect(b0.roof).toEqual({ type: "sawtooth", ridgeHeight: 2.5, bays: 3, orientationDeg: 0 });
    // Scene renders blocks relative to buildingWorld, ignoring horizontal child anchor
    expect(b0.anchor).toEqual({ lng: 0, lat: 0, elevationM: 0 });
    expect(b1.anchor).toEqual({ lng: 0, lat: 0, elevationM: 10 });
    // Separated wings must have distinct outerRing vertex offsets around buildingWorld (not collapsed onto identical local coords)
    const b0Geom = b0.geometry as { outerRing: { position: [number, number] }[] };
    const b1Geom = b1.geometry as { outerRing: { position: [number, number] }[] };
    const b0MeanLng = b0Geom.outerRing.reduce((s, v) => s + v.position[0], 0) / b0Geom.outerRing.length;
    const b1MeanLng = b1Geom.outerRing.reduce((s, v) => s + v.position[0], 0) / b1Geom.outerRing.length;
    expect(b0MeanLng).toBeLessThan(0);
    expect(b1MeanLng).toBeGreaterThan(0);
    expect(b1MeanLng - b0MeanLng).toBeCloseTo(0.0003, 5);
    expect(b0Geom.outerRing[0]!.position).not.toEqual(b1Geom.outerRing[0]!.position);
    expect(absoluteRing(b0, entities)).toEqual(westWing);

    expect(b1.label).toBe("East Tower");
    expect(b1.wallHeight).toBe(14);
    expect(b1.storeys).toBe(3);
    expect(b1.parapetM).toBe(1.2);
    expect(b1.roof).toEqual({ type: "flat" });
    expect(absoluteRing(b1, entities)).toEqual(eastTower);
  });

  it("writes a LayoutModel-valid TypeSource object and repairs legacy string typeSource on update", () => {
    const created = applyMapOperations({ entities: [] }, [
      { op: "upsert_building", id: "b_ts", ring: square(LNG, LAT, 30), use: "ev-hub" },
    ]);
    const b = (created.data.entities as StoredEntity[]).find((e) => e.id === "b_ts")!;
    expect(b.typeSource).toEqual({ kind: "user", confidence: "high" });

    const legacy: StoredEntity = {
      id: "b_legacy",
      kind: "building",
      anchor: { lng: LNG, lat: LAT, elevationM: 0 },
      typeSource: "agent",
    };
    const repaired = applyMapOperations({ entities: [legacy] }, [
      { op: "upsert_building", id: "b_legacy", ring: square(LNG, LAT, 30), use: "warehouse" },
    ]);
    const bRepaired = (repaired.data.entities as StoredEntity[]).find((e) => e.id === "b_legacy")!;
    expect(bRepaired.typeSource).toEqual({ kind: "user", confidence: "high" });
  });

  it("applies building-level defaults to blocks[] entries that omit them and warns on multi-block rooftop solar without parent_face_id", () => {
    const footprint = square(LNG, LAT, 60);
    const res = applyMapOperations({ entities: [] }, [
      {
        op: "upsert_building",
        id: "b_def",
        ring: footprint,
        wall_height_m: 11,
        storeys: 2,
        parapet_m: 0.9,
        setback_m: 1.2,
        roof: { type: "flat" },
        blocks: [
          { label: "Inherits All", ring: square(LNG - 0.0001, LAT, 25) },
          {
            label: "Overrides",
            ring: square(LNG + 0.0001, LAT, 25),
            wall_height_m: 16,
            storeys: 4,
            parapet_m: 1.5,
            setback_m: 2.0,
            roof: { type: "gable", ridge_height_m: 3 },
          },
        ],
      },
      { op: "upsert_solar_array", id: "pv_ambig", parent_id: "b_def", ring: square(LNG, LAT, 20) },
    ]);
    const entities = res.data.entities as StoredEntity[];
    const b0 = entities.find((e) => e.id === "b_def:block-0")!;
    const b1 = entities.find((e) => e.id === "b_def:block-1")!;
    expect(b0.wallHeight).toBe(11);
    expect(b0.storeys).toBe(2);
    expect(b0.parapetM).toBe(0.9);
    expect(b0.setbackM).toBe(1.2);
    expect(b0.roof).toEqual({ type: "flat" });
    expect(b1.wallHeight).toBe(16);
    expect(b1.storeys).toBe(4);
    expect(b1.parapetM).toBe(1.5);
    expect(b1.setbackM).toBe(2.0);
    expect(b1.roof).toEqual({ type: "gable", ridgeHeight: 3 });

    const solarChange = res.changes.find((c) => c.id === "pv_ambig")!;
    expect(solarChange.warnings?.some((w) => /multiple blocks.*parent_face_id/i.test(w))).toBe(true);
  });

  it("prunes stale auto-generated and custom-ID blocks when replacing blocks[] or switching back to single-block", () => {
    const footprint = square(LNG, LAT, 60);
    const first = applyMapOperations({ entities: [] }, [
      {
        op: "upsert_building",
        id: "b1",
        ring: footprint,
        blocks: [
          { ring: square(LNG - 0.0001, LAT, 20), wall_height_m: 6 },
          { ring: square(LNG, LAT, 20), wall_height_m: 10 },
          { ring: square(LNG + 0.0001, LAT, 20), wall_height_m: 8 },
        ],
      },
    ]);
    expect((first.data.entities as StoredEntity[]).filter((e) => e.kind === "block").map((e) => e.id)).toEqual([
      "b1:block-0",
      "b1:block-1",
      "b1:block-2",
    ]);

    const second = applyMapOperations(first.data, [
      {
        op: "upsert_building",
        id: "b1",
        ring: footprint,
        blocks: [
          { id: "b1:podium", ring: square(LNG, LAT, 40), wall_height_m: 6 },
          { id: "b1:tower", ring: square(LNG, LAT, 20), elevation_m: 6, wall_height_m: 15 },
        ],
      },
    ]);
    expect((second.data.entities as StoredEntity[]).filter((e) => e.kind === "block").map((e) => e.id)).toEqual([
      "b1:podium",
      "b1:tower",
    ]);

    // Replacing custom-ID blocks prunes removed custom-ID blocks too
    const third = applyMapOperations(second.data, [
      {
        op: "upsert_building",
        id: "b1",
        ring: footprint,
        blocks: [{ id: "b1:podium", ring: square(LNG, LAT, 40), wall_height_m: 7 }],
      },
    ]);
    expect((third.data.entities as StoredEntity[]).filter((e) => e.kind === "block").map((e) => e.id)).toEqual([
      "b1:podium",
    ]);

    expect(() => applyMapOperations(third.data, [
      { op: "upsert_building", id: "b1", ring: footprint, wall_height_m: 9 },
    ])).toThrow(/replace_blocks/);

    // Only an explicit switch back to single-block mode prunes custom-ID blocks.
    const fourth = applyMapOperations(third.data, [
      { op: "upsert_building", id: "b1", ring: footprint, replace_blocks: true, wall_height_m: 9 },
    ]);
    expect((fourth.data.entities as StoredEntity[]).filter((e) => e.kind === "block").map((e) => e.id)).toEqual([
      "b1:block-0",
    ]);
  });

  it("refuses to prune blocks referenced by equipment (parent) or rooftop solar arrays (parentFaceId)", () => {
    const footprint = square(LNG, LAT, 60);
    const wingA = square(LNG - 0.0001, LAT, 25);
    const wingB = square(LNG + 0.0001, LAT, 25);

    const withSolar = applyMapOperations({ entities: [] }, [
      {
        op: "upsert_building",
        id: "b_ref",
        ring: footprint,
        blocks: [
          { id: "b_ref:west", ring: wingA, wall_height_m: 8, roof: { type: "flat" } },
          { id: "b_ref:east", ring: wingB, wall_height_m: 8, roof: { type: "flat" } },
        ],
      },
      {
        op: "upsert_solar_array",
        id: "pv_east",
        parent_id: "b_ref",
        parent_face_id: "b_ref:east",
        ring: square(LNG + 0.0001, LAT, 15),
      },
    ]);

    // Removing b_ref:east while pv_east references it via parentFaceId must throw ToolInputError
    expect(() =>
      applyMapOperations(withSolar.data, [
        {
          op: "upsert_building",
          id: "b_ref",
          ring: footprint,
          blocks: [{ id: "b_ref:west", ring: wingA, wall_height_m: 8 }],
        },
      ]),
    ).toThrow(/b_ref:east.*pv_east/);

    // Switching back to single-block while pv_east references b_ref:east must also throw
    expect(() =>
      applyMapOperations(withSolar.data, [
        { op: "upsert_building", id: "b_ref", ring: footprint, replace_blocks: true, wall_height_m: 9 },
      ]),
    ).toThrow(/b_ref:east.*pv_east/);

    // Equipment parented to a block must also block removal
    const withEquip = applyMapOperations({ entities: [] }, [
      {
        op: "upsert_building",
        id: "b_eq",
        ring: footprint,
        blocks: [
          { id: "b_eq:west", ring: wingA, wall_height_m: 8 },
          { id: "b_eq:east", ring: wingB, wall_height_m: 8 },
        ],
      },
      { op: "place_equipment", id: "inv_1", parent_id: "b_eq:east", category: "solar_inverter", lng: LNG + 0.0001, lat: LAT },
    ]);
    expect(() =>
      applyMapOperations(withEquip.data, [
        {
          op: "upsert_building",
          id: "b_eq",
          ring: footprint,
          blocks: [{ id: "b_eq:west", ring: wingA, wall_height_m: 8 }],
        },
      ]),
    ).toThrow(/b_eq:east.*inv_1/);
  });

  it("rejects empty blocks[], non-array blocks, and duplicate block ids", () => {
    const ring = square(LNG, LAT, 30);
    expect(() =>
      applyMapOperations({ entities: [] }, [{ op: "upsert_building", id: "b1", ring, blocks: [] }]),
    ).toThrow(ToolInputError);
    expect(() =>
      applyMapOperations({ entities: [] }, [{ op: "upsert_building", id: "b1", ring, blocks: "invalid" }]),
    ).toThrow(ToolInputError);
    expect(() =>
      applyMapOperations({ entities: [] }, [
        {
          op: "upsert_building",
          id: "b1",
          ring,
          blocks: [
            { id: "dup", ring },
            { id: "dup", ring },
          ],
        },
      ]),
    ).toThrow(ToolInputError);
  });
});

const at = (eastM: number, northM: number): LngLat => fromLocalMetres([[eastM, northM]], [LNG, LAT])[0]!;
const local = (p: LngLat): [number, number] => toLocalMetres([p], [LNG, LAT])[0]!;
const byId = (data: Record<string, unknown>, id: string) => (data.entities as StoredEntity[]).find((e) => e.id === id)!;
const layoutOf = (e: StoredEntity) => e.layout as EquipmentLayout;
const BUILDING = { op: "upsert_building", id: "b1", ring: square(LNG, LAT, 60) };

describe("ground and carport solar equipment pads", () => {
  it.each(["ground", "carport"] as const)("excludes a rotated transformer from a %s array", (placement) => {
    const [lng, lat] = at(2.7, -1.1);
    const equipment = applyMapOperations({}, [{
      op: "place_equipment", id: "xf", category: "transformer", lng, lat,
      dimensions: { width_m: 8, depth_m: 4, height_m: 2 }, facing_deg: 45,
    }]);
    const ring = square(LNG, LAT, 24);
    const spec = { placement, moduleWidth: 1, moduleHeight: 1.2 };
    const baseline = solar.fillSolarArray({ ...spec, ring: [...ring, ring[0]!] });
    const ref = { originLng: lng, originLat: lat, trueNorthBearingDeg: 45 };
    const HALF_W_CLEAR = 8 / 2 + 1;
    const HALF_D_CLEAR = 4 / 2 + 1;
    const expected = baseline.panels.filter((p) => {
      const [x, y] = geoToSitePlan(ref, p);
      return Math.abs(x) >= HALF_W_CLEAR || Math.abs(y) >= HALF_D_CLEAR;
    });
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(baseline.moduleCount);

    using fill = vi.spyOn(solar, "fillSolarArray");
    const { data } = applyMapOperations(equipment.data, [{ op: "upsert_solar_array", id: "pv", ring, ...spec }]);
    const { panels, tiltDeg } = fill.mock.results[0]!.value as solar.SolarFillResult;
    expect(panels).toEqual(expected);
    expect(byId(data, "pv").moduleCount).toBe(expected.length);
    const pad = rectOf([0, 0], -45, 8, 4);
    const depth = spec.moduleHeight * Math.cos(tiltDeg * Math.PI / 180);
    for (const centre of toLocalMetres(panels, [lng, lat])) {
      expect(convexOverlap(pad, rectOf(centre, 0, spec.moduleWidth, depth))).toBe(false);
    }
  });

  it("pins the LayoutModel module count for the parity fixture ring with a 45° pad", () => {
    const ring = [[-120, 35], [-119.9998, 35], [-119.9998, 35.0002], [-120, 35.0002]];
    const array = { op: "upsert_solar_array", id: "pv", placement: "ground", tilt_deg: 20, ring };
    const { data, changes } = applyMapOperations({}, [
      array,
      {
        op: "place_equipment", category: "transformer", lng: -119.99992, lat: 35.00008,
        dimensions: { width_m: 8, depth_m: 4, height_m: 2 }, facing_deg: 45,
      },
      array,
    ]);
    expect(changes[0]!.modules).toBe(65);
    expect(byId(data, "pv")).toMatchObject({ moduleCount: 55, totalCapacityKw: 34.1 });
  });

  it("skips marker-only equipment and leaves roof arrays clear of ground pads", () => {
    const ring = square(LNG, LAT, 17);
    const { data } = applyMapOperations({}, [
      { op: "place_equipment", category: "breaker", lng: LNG, lat: LAT },
      { op: "upsert_solar_array", id: "ground", ring },
      BUILDING,
      { op: "place_equipment", category: "transformer", lng: LNG, lat: LAT },
      { op: "upsert_solar_array", id: "roof", parent_id: BUILDING.id, ring },
    ]);
    const full = solar.fillSolarArray({ ring: [...ring, ring[0]!] });
    expect(byId(data, "ground").moduleCount).toBe(full.moduleCount);
    expect(byId(data, "roof").moduleCount).toBe(full.moduleCount);
  });

  it.each([
    ["battery", { properties: { capacity_kwh: 2000 } }, 6.06, 2.44],
    ["generator", { rated_power_kw: 600 }, 7.5, 2.4],
    ["meter", {}, 1.2, 0.3],
    ["transformer", {}, 1.9, 1.7],
  ] as const)("resolves %s dimensions without a stored envelope", (category, rating, width, depth) => {
    const ring = square(LNG, LAT, 17);
    const { data } = applyMapOperations({}, [
      { op: "place_equipment", category, lng: LNG, lat: LAT, ...rating },
      { op: "upsert_solar_array", id: "pv", placement: "ground", ring },
    ]);
    const keepout = fromLocalMetres(rectOf([0, 0], 0, width + 2, depth + 2), [LNG, LAT]);
    const boundary = [...ring, ring[0]!];
    const expected = solar.fillSolarArray({ ring: boundary, keepouts: [keepout] });
    expect(expected.moduleCount).toBeLessThan(solar.fillSolarArray({ ring: boundary }).moduleCount);
    expect(byId(data, "pv").moduleCount).toBe(expected.moduleCount);
  });
});

describe("upsert_building material overrides", () => {
  it("stores facade_material and roof_finish on the building", () => {
    const { data } = applyMapOperations({ entities: [] }, [
      { ...BUILDING, facade_material: "metal-panel", roof_finish: "tile" },
    ]);
    expect(byId(data, BUILDING.id)).toMatchObject({ kind: "building", facadeMaterial: "metal-panel", roofFinish: "tile" });
  });

  it("rejects an invalid facade_material or roof_finish with a ToolInputError", () => {
    for (const invalid of [{ facade_material: "tile" }, { roof_finish: "brick" }]) {
      expect(() => applyMapOperations({ entities: [] }, [{ ...BUILDING, ...invalid }])).toThrow(ToolInputError);
    }
  });

  it("preserves both overrides when an update omits them", () => {
    const first = applyMapOperations({ entities: [] }, [
      { ...BUILDING, facade_material: "brick", roof_finish: "metal" },
    ]);
    const { data } = applyMapOperations(first.data, [{ ...BUILDING, use: "warehouse" }]);
    expect(byId(data, BUILDING.id)).toMatchObject({ use: "warehouse", facadeMaterial: "brick", roofFinish: "metal" });
  });
});

describe("equipment-layout geometry", () => {
  it("normalizes facing to [0, 360), reads the NEC depth table, and mirrors Studio's envelopes", () => {
    expect(normalizeDeg(-90)).toBe(270);
    expect(normalizeDeg(450)).toBe(90);
    expect(normalizeDeg(360)).toBe(0);
    expect(normalizeDeg(-0)).toBe(0);
    expect(workingDepthM(120, 3)).toBeCloseTo(0.9144, 4);
    expect(workingDepthM(480, 2)).toBeCloseTo(1.0668, 4);
    expect(workingDepthM(480, 3)).toBeCloseTo(1.2192, 4);
    expect(workingDepthM(4160, 3)).toBeCloseTo(1.8288, 4);
    expect(envelopeOf("bess", 1000, "outdoor").widthM).toBe(6.06);
    expect(envelopeOf("bess", 1000, "indoor").widthM).toBeCloseTo(5.2);
    expect(envelopeOf("bess", 4000, "outdoor").widthM).toBe(12.19);
    expect(envelopeOf("transformer", 1500)).toEqual({ depthM: 2.2, widthM: 2.3, heightM: 2.0 });
    expect(envelopeOf("switchgear", 3).widthM).toBeCloseTo(2.742);
  });

  it("turns the footprint with facing and treats touching rectangles as clear", () => {
    const east = rectOf([0, 0], 0, 2, 4);
    expect(Math.max(...east.map((p) => p[0]))).toBeCloseTo(1);
    expect(Math.max(...east.map((p) => p[1]))).toBeCloseTo(2);
    const north = rectOf([0, 0], 90, 2, 4);
    expect(Math.max(...north.map((p) => p[0]))).toBeCloseTo(2);
    expect(Math.max(...north.map((p) => p[1]))).toBeCloseTo(1);
    expect(convexOverlap(rectOf([0, 0], 0, 2, 2), rectOf([2, 0], 0, 2, 2))).toBe(false);
    expect(convexOverlap(rectOf([0, 0], 0, 2, 2), rectOf([1.9, 0], 0, 2, 2))).toBe(true);
    expect(convexOverlap(rectOf([0, 0], 0, 2, 2), rectOf([2.2, 0], 45, 2, 2))).toBe(true);
    expect(convexOverlap(rectOf([0, 0], 0, 2, 2), rectOf([2.5, 0], 45, 2, 2))).toBe(false);
  });
});

describe("place_equipment layout", () => {
  it("stores validated layout fields from snake_case and camelCase inputs", () => {
    const { data, changes } = applyMapOperations({ entities: [] }, [
      {
        op: "place_equipment", id: "msb", category: "switchgear", lng: LNG, lat: LAT,
        facing_deg: -90, dimensions: { width_m: 3.2, depth_m: 1.5, height_m: 2.3 }, size: 4,
        working_space: { condition: 2, volts_to_ground: 277 }, elevation_m: 0.15, equipment_class: "switchboard",
        model_url: "https://cdn.example.com/msb.glb", scene_type: "switchboard",
      },
      {
        op: "place_equipment", id: "inv", category: "solar_inverter", lng: at(40, 0)[0], lat: at(40, 0)[1],
        facingDeg: 450, dimensions: { widthM: 1, depthM: 0.4, heightM: 1.1 }, workingSpace: null, elevationM: 1.2,
        class: "inverter", modelUrl: "https://cdn.example.com/inv.glb", sceneType: "inverter",
      },
    ]);
    expect(layoutOf(byId(data, "msb"))).toEqual({
      facingDeg: 270, dimensions: { widthM: 3.2, depthM: 1.5, heightM: 2.3 }, size: 4,
      workingSpace: { condition: 2, voltsToGround: 277 }, elevationM: 0.15, class: "switchboard",
      modelUrl: "https://cdn.example.com/msb.glb", sceneType: "switchboard", setting: "outdoor",
    });
    expect(layoutOf(byId(data, "inv"))).toEqual({
      facingDeg: 90, dimensions: { widthM: 1, depthM: 0.4, heightM: 1.1 }, workingSpace: null, elevationM: 1.2,
      class: "inverter", modelUrl: "https://cdn.example.com/inv.glb", sceneType: "inverter", setting: "outdoor",
    });
    expect(changes.every((c) => c.warnings === undefined)).toBe(true);
  });

  it.each([
    [{ facing_deg: "north" }, /facing_deg must be a finite number/],
    [{ facing_deg: Number.NaN }, /facing_deg must be a finite number/],
    [{ dimensions: { width_m: 1, depth_m: -1, height_m: 2 } }, /dimensions.depth_m must be a positive/],
    [{ dimensions: { width_m: 1, depth_m: 1 } }, /dimensions.height_m must be a positive/],
    [{ dimensions: [1, 2, 3] }, /dimensions must be an object/],
    [{ size: 0 }, /size must be a positive/],
    [{ setting: "roof" }, /setting must be "indoor" or "outdoor"/],
    [{ working_space: { condition: 4 } }, /condition must be 1, 2 or 3/],
    [{ working_space: { condition: 1, volts_to_ground: -480 } }, /volts_to_ground must be a positive/],
    [{ elevation_m: "1m" }, /elevation_m must be a finite number/],
    [{ equipment_class: "substation" }, /unknown equipment_class 'substation'.*transformer, switchgear/],
    [{ model_url: "http://insecure.example.com/m.glb" }, /model_url must be an https:\/\/ URL/],
    [{ scene_type: " " }, /scene_type must be a non-empty string/],
  ])("rejects invalid layout input %j", (extra, message) => {
    const op = { op: "place_equipment", category: "switchgear", lng: LNG, lat: LAT, ...extra };
    expect(() => applyMapOperations({ entities: [] }, [op])).toThrow(ToolInputError);
    expect(() => applyMapOperations({ entities: [] }, [op])).toThrow(message);
  });

  it("defaults setting to indoor under a building, outdoor on a block's roof and at grade, keeping an explicit choice", () => {
    const { data } = applyMapOperations({ entities: [] }, [
      BUILDING,
      { op: "place_equipment", id: "in_b", category: "ups", parent_id: "b1", lng: LNG, lat: LAT },
      { op: "place_equipment", id: "in_blk", category: "ups", parent_id: "b1:block-0", lng: at(5, 0)[0], lat: at(5, 0)[1] },
      { op: "place_equipment", id: "grade", category: "ups", lng: at(200, 0)[0], lat: at(200, 0)[1] },
      { op: "place_equipment", id: "roof_out", category: "ups", parent_id: "b1", setting: "outdoor", lng: at(-10, 0)[0], lat: at(-10, 0)[1] },
    ]);
    expect(layoutOf(byId(data, "in_b")).setting).toBe("indoor");
    expect(layoutOf(byId(data, "in_blk")).setting).toBe("outdoor");
    expect(layoutOf(byId(data, "grade")).setting).toBe("outdoor");
    expect(layoutOf(byId(data, "roof_out")).setting).toBe("outdoor");
  });

  it("derives size from ratings so a 1000 kWh BESS is a container and a 1500 kVA transformer a pad-mount, never from a transformer's kW", () => {
    const { data } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment", id: "bess", category: "battery", energy_kwh: 1000, lng: LNG, lat: LAT },
      { op: "place_equipment", id: "bess_p", category: "battery", properties: { energy_kwh: 2000 }, lng: at(30, 0)[0], lat: at(30, 0)[1] },
      { op: "place_equipment", id: "xfmr", category: "transformer", properties: { rating_kva: 1500 }, lng: at(60, 0)[0], lat: at(60, 0)[1] },
      { op: "place_equipment", id: "xfmr_kw", category: "transformer", rated_power_kw: 750, lng: at(90, 0)[0], lat: at(90, 0)[1] },
      { op: "place_equipment", id: "inv", category: "solar_inverter", rated_power_kw: 500, lng: at(120, 0)[0], lat: at(120, 0)[1] },
      { op: "place_equipment", id: "ups", category: "ups", rated_power_kw: 400, properties: { rated_power_kva: 250 }, lng: at(210, 0)[0], lat: at(210, 0)[1] },
      { op: "place_equipment", id: "explicit", category: "battery", energy_kwh: 1000, size: 250, lng: at(150, 0)[0], lat: at(150, 0)[1] },
      { op: "place_equipment", id: "breaker", category: "breaker", rated_power_kw: 100, lng: at(180, 0)[0], lat: at(180, 0)[1] },
    ]);
    const bess = byId(data, "bess");
    expect(layoutOf(bess)).toMatchObject({ size: 1000, setting: "outdoor" });
    expect(bess.properties).toEqual({ energy_kwh: 1000 });
    expect(resolveEquipmentLayout(bess)?.envelope).toEqual({ depthM: 2.44, widthM: 6.06, heightM: 2.9 });
    expect(layoutOf(byId(data, "bess_p")).size).toBe(2000);
    const xfmr = byId(data, "xfmr");
    expect(layoutOf(xfmr)).toMatchObject({ size: 1500, setting: "outdoor" });
    expect(resolveEquipmentLayout(xfmr)?.envelope.widthM).toBe(2.3);
    expect(layoutOf(byId(data, "xfmr_kw")).size).toBeUndefined();
    expect(resolveEquipmentLayout(byId(data, "xfmr_kw"))?.size).toBe(500);
    expect(layoutOf(byId(data, "ups")).size).toBe(250);
    expect(layoutOf(byId(data, "inv")).size).toBe(500);
    expect(layoutOf(byId(data, "explicit")).size).toBe(250);
    expect(layoutOf(byId(data, "breaker")).size).toBeUndefined();
    expect(resolveEquipmentLayout(byId(data, "breaker"))).toBeNull();
  });

  it("merges a re-placed piece's layout with its existing one", () => {
    const first = applyMapOperations({ entities: [] }, [
      { op: "place_equipment", id: "msb", category: "switchgear", lng: LNG, lat: LAT, facing_deg: 90, dimensions: { width_m: 3, depth_m: 1.5, height_m: 2.3 } },
    ]);
    const { data } = applyMapOperations(first.data, [{ op: "place_equipment", id: "msb", lng: LNG, lat: LAT, working_space: { condition: 3 } }]);
    expect(layoutOf(byId(data, "msb"))).toEqual({
      facingDeg: 90, dimensions: { widthM: 3, depthM: 1.5, heightM: 2.3 }, workingSpace: { condition: 3 }, setting: "outdoor",
    });
  });
});

describe("update_equipment / move_equipment", () => {
  const seed = () =>
    applyMapOperations({ entities: [] }, [
      BUILDING,
      {
        op: "place_equipment", id: "inv1", category: "solar_inverter", name: "INV-1", lng: at(100, 0)[0], lat: at(100, 0)[1],
        catalog_id: "cat-1", manufacturer: "SMA", model: "Sunny Central", rated_power_kw: 200, properties: { mppt: 4, voltage_v: 480 },
        facing_deg: 0, elevation_m: 0.2,
      },
    ]).data;

  it("changes only the given fields, keeping coordinates, bindings and the rest of the layout", () => {
    const before = byId(seed(), "inv1");
    const { data, changes } = applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", facing_deg: 180, properties: { mppt: 6 } }]);
    const after = byId(data, "inv1");
    expect(changes[0]).toMatchObject({ op: "update_equipment", id: "inv1", action: "updated", label: "INV-1" });
    expect(after.anchor).toEqual(before.anchor);
    expect(after).toMatchObject({ category: "solar_inverter", name: "INV-1", catalogId: "cat-1", manufacturer: "SMA", model: "Sunny Central", ratedPowerKw: 200 });
    expect(after.properties).toEqual({ mppt: 6, voltage_v: 480 });
    expect(layoutOf(after)).toEqual({ facingDeg: 180, elevationM: 0.2, setting: "outdoor", size: 200 });
  });

  it("moves with lng/lat alone and re-derives size when the rating changes", () => {
    const [lng, lat] = at(120, 5);
    const { data } = applyMapOperations(seed(), [{ op: "move_equipment", id: "inv1", lng, lat, rated_power_kw: 400 }]);
    const after = byId(data, "inv1");
    expect(worldAnchor(after, data.entities as StoredEntity[])).toEqual([lng, lat]);
    expect(after.ratedPowerKw).toBe(400);
    expect(layoutOf(after)).toMatchObject({ size: 400, facingDeg: 0 });
    expect(resolveEquipmentLayout(after)?.envelope.widthM).toBe(6.0);
  });

  it("re-parents into a building at the same world spot, follows the setting there, and detaches with parent_id null", () => {
    const [lng, lat] = at(3, 3);
    const inside = applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", parent_id: "b1", lng, lat }]).data;
    const moved = byId(inside, "inv1");
    expect(moved.parent).toBe("b1");
    expect(worldAnchor(moved, inside.entities as StoredEntity[])[0]).toBeCloseTo(lng, 9);
    expect(layoutOf(moved).setting).toBe("indoor");
    const out = applyMapOperations(inside, [{ op: "update_equipment", id: "inv1", parent_id: null }]).data;
    const detached = byId(out, "inv1");
    expect(detached.parent).toBeUndefined();
    expect("parent" in detached).toBe(false);
    expect(worldAnchor(detached, out.entities as StoredEntity[])[0]).toBeCloseTo(lng, 9);
    expect(layoutOf(detached).setting).toBe("outdoor");
  });

  it("keeps a chosen setting when the piece moves", () => {
    const chosen = applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", setting: "indoor" }]).data;
    const { data } = applyMapOperations(chosen, [{ op: "update_equipment", id: "inv1", lng: at(130, 0)[0] }]);
    expect(layoutOf(byId(data, "inv1")).setting).toBe("indoor");
  });

  it("clears dimensions with null and validates category changes", () => {
    const withDims = applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", dimensions: { width_m: 1, depth_m: 1, height_m: 1 } }]).data;
    expect(layoutOf(byId(withDims, "inv1")).dimensions).toEqual({ widthM: 1, depthM: 1, heightM: 1 });
    const cleared = applyMapOperations(withDims, [{ op: "update_equipment", id: "inv1", dimensions: null }]).data;
    expect(layoutOf(byId(cleared, "inv1")).dimensions).toBeUndefined();
    const { data, changes } = applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", category: "pcs" }]);
    expect(byId(data, "inv1").category).toBe("battery_inverter");
    expect(changes[0]!.warnings).toEqual([expect.stringMatching(/normalized category 'pcs' to 'battery_inverter'/)]);
    expect(() => applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", category: "solar_array" }])).toThrow(/upsert_solar_array/);
  });

  it("requires the id of an existing equipment entity", () => {
    expect(() => applyMapOperations(seed(), [{ op: "update_equipment", facing_deg: 10 }])).toThrow(/id of an existing equipment entity is required/);
    expect(() => applyMapOperations(seed(), [{ op: "update_equipment", id: "nope", facing_deg: 10 }])).toThrow(/no equipment with id nope/);
    expect(() => applyMapOperations(seed(), [{ op: "move_equipment", id: "b1", lng: LNG, lat: LAT }])).toThrow(/b1 is a building, not equipment/);
    expect(() => applyMapOperations(seed(), [{ op: "update_equipment", id: "inv1", lat: 95 }])).toThrow(/needs finite lng\/lat within range/);
  });
});

describe("place_equipment_row", () => {
  it("spaces units evenly from start to end and faces them perpendicular to the row", () => {
    const { data, changes } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "battery", count: 4, start: at(0, 0), end: at(30, 0), energy_kwh: 1000, id_prefix: "bess", name_prefix: "BESS" },
    ]);
    const units = (data.entities as StoredEntity[]).filter((e) => e.kind === "equipment");
    expect(units.map((u) => u.id)).toEqual(["bess-1", "bess-2", "bess-3", "bess-4"]);
    expect(units.map((u) => u.name)).toEqual(["BESS-1", "BESS-2", "BESS-3", "BESS-4"]);
    units.forEach((u, i) => {
      const [x, y] = local([u.anchor.lng, u.anchor.lat]);
      expect(x).toBeCloseTo(i * 10, 3);
      expect(y).toBeCloseTo(0, 3);
      expect(layoutOf(u)).toMatchObject({ facingDeg: 270, size: 1000, setting: "outdoor" });
      expect(u.properties).toEqual({ energy_kwh: 1000 });
    });
    expect(changes.map((c) => [c.op, c.action])).toEqual(Array(4).fill(["place_equipment_row", "created"]));
    expect(changes.every((c) => otherWarnings(c) === undefined)).toBe(true);
    expect(data.equipment).toHaveLength(4);
  });

  it("faces a north-running row east or west and honours an explicit facing", () => {
    const north = applyMapOperations({ entities: [] }, [{ op: "place_equipment_row", category: "ups", count: 2, start: at(0, 0), end: at(0, 20), id_prefix: "u" }]).data;
    expect(layoutOf(byId(north, "u-1")).facingDeg).toBeCloseTo(0, 6);
    const explicit = applyMapOperations({ entities: [] }, [{ op: "place_equipment_row", category: "ups", count: 2, start: at(0, 0), end: at(0, 20), facing_deg: 180, id_prefix: "u" }]).data;
    expect(layoutOf(byId(explicit, "u-2")).facingDeg).toBe(180);
  });

  it("steps from start by the unit width plus 1 m along facing + 90° when end is omitted", () => {
    const { data, changes } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "ev_charger", count: 3, start: at(0, 0), rated_power_kw: 150, facing_deg: 0, id_prefix: "dcfc" },
    ]);
    [0, 1, 2].forEach((i) => {
      const [x, y] = local([byId(data, `dcfc-${i + 1}`).anchor.lng, byId(data, `dcfc-${i + 1}`).anchor.lat]);
      expect(x).toBeCloseTo(0, 3);
      expect(y).toBeCloseTo(i * 1.8, 3);
    });
    expect(changes.every((c) => otherWarnings(c) === undefined)).toBe(true);
    const spaced = applyMapOperations({ entities: [] }, [
      BUILDING,
      { op: "place_equipment_row", category: "ev_charger", count: 2, start: at(0, 0), facing_deg: 90, spacing_m: 4, id_prefix: "l2", parent_id: "b1" },
    ]).data;
    const second = byId(spaced, "l2-2");
    const [x, y] = local(worldAnchor(second, spaced.entities as StoredEntity[]));
    expect(x).toBeCloseTo(-4, 3);
    expect(y).toBeCloseTo(0, 3);
    expect(second.parent).toBe("b1");
    expect(layoutOf(second)).toMatchObject({ setting: "indoor", facingDeg: 90 });
  });

  it("warns on pads that overlap within the row and against existing equipment, once per pair", () => {
    const { changes } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment", id: "xfmr", category: "transformer", lng: at(0, -1)[0], lat: at(0, -1)[1], facing_deg: 0 },
      { op: "place_equipment_row", category: "battery", count: 3, start: at(0, 0), facing_deg: 0, spacing_m: 1.5, working_space: null, id_prefix: "cab" },
    ]);
    const overlaps = (i: number) => (changes[i]!.warnings ?? []).filter((w) => w.startsWith("Equipment overlap"));
    expect(overlaps(0)).toEqual([]);
    expect(overlaps(1)).toEqual([expect.stringContaining("'battery-1' (cab-1) (2.60 × 1.40 m) overlaps 'transformer' (xfmr)")]);
    expect(overlaps(2)).toEqual([expect.stringContaining("(cab-2) (2.60 × 1.40 m) overlaps 'battery-1' (cab-1)")]);
    expect(overlaps(3)).toEqual([expect.stringContaining("(cab-3) (2.60 × 1.40 m) overlaps 'battery-2' (cab-2)")]);
  });

  it("notes that spacing_m is ignored when end is given", () => {
    const { changes } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "ups", count: 3, start: at(0, 0), end: at(20, 0), spacing_m: 2 },
    ]);
    expect(otherWarnings(changes[0]!)).toEqual([expect.stringMatching(/spacing_m ignored.*10\.00 m apart/)]);
  });

  it.each([
    [{ count: 0 }, /count must be an integer from 1 to 50/],
    [{ count: 51 }, /count must be an integer from 1 to 50/],
    [{ count: 1.5 }, /count must be an integer from 1 to 50/],
    [{ start: [LNG] }, /start must be \[lng, lat\]/],
    [{ start: [LNG, 91] }, /start must be \[lng, lat\]/],
    [{ end: [LNG, LAT] }, /start and end coincide/],
    [{ spacing_m: 0 }, /spacing_m must be a positive finite number/],
    [{ category: undefined }, /category is required/],
    [{ facing_deg: "east" }, /facing_deg must be a finite number/],
  ])("rejects invalid row input %j", (extra, message) => {
    const op = { op: "place_equipment_row", category: "ups", count: 3, start: [LNG, LAT], ...extra };
    expect(() => applyMapOperations({ entities: [] }, [op])).toThrow(message);
  });

  it("accepts { lng, lat } objects for start and end", () => {
    const { data } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "ups", count: 2, start: { lng: at(0, 0)[0], lat: at(0, 0)[1] }, end: { lng: at(10, 0)[0], lat: at(10, 0)[1] }, id_prefix: "u" },
    ]);
    expect(local([byId(data, "u-2").anchor.lng, byId(data, "u-2").anchor.lat])[0]).toBeCloseTo(10, 3);
  });
});

describe("NEC 110.26 working-space clearance warnings", () => {
  const switchgear = (extra: Record<string, unknown> = {}) => ({ op: "place_equipment", id: "swgr", category: "switchgear", name: "SWGR-1", lng: LNG, lat: LAT, facing_deg: 0, properties: { voltage_v: 480 }, ...extra });
  const xfmrAt = (eastM: number, extra: Record<string, unknown> = {}) => ({ op: "place_equipment", id: "xfmr", category: "transformer", name: "T-1", lng: at(eastM, 0)[0], lat: at(eastM, 0)[1], facing_deg: 0, ...extra });

  it("warns when a piece stands in another's working space, naming depth, condition and the voltage its properties give", () => {
    const { changes } = applyMapOperations({ entities: [] }, [switchgear(), xfmrAt(2.3)]);
    expect(changes[0]!.warnings).toBeUndefined();
    expect(changes[1]!.warnings).toEqual([
      expect.stringMatching(/^NEC 110\.26\(A\) working space: 'SWGR-1' \(swgr\) needs 0\.91 m clear .*condition 1, 277 V to ground\).*'T-1' \(xfmr\) stands in it; move 'T-1' \(xfmr\) or turn 'SWGR-1' \(swgr\) with facing_deg/),
    ]);
  });

  it("derives volts to ground from voltage properties and checks a medium-voltage piece under NEC 110.34(A)", () => {
    const mv = applyMapOperations({ entities: [] }, [
      switchgear({ properties: { nominal_voltage_v: 12470 }, working_space: { condition: 2 } }),
      xfmrAt(2.7),
    ]);
    expect(mv.changes[1]!.warnings).toEqual([expect.stringMatching(/^NEC 110\.34\(A\) working space: .*needs 1\.52 m clear .*condition 2, 7200 V to ground\)/)]);
    const ac = applyMapOperations({ entities: [] }, [switchgear({ properties: { ac_voltage_v: 208 } }), xfmrAt(2.3)]);
    expect(ac.changes[1]!.warnings).toEqual([expect.stringMatching(/condition 1, 120 V to ground\)/)]);
    const entered = applyMapOperations({ entities: [] }, [switchgear({ working_space: { condition: 1, volts_to_ground: 120 }, properties: { voltage_v: 12470 } }), xfmrAt(2.3)]);
    expect(entered.changes[1]!.warnings).toEqual([expect.stringMatching(/condition 1, 120 V to ground\)/)]);
  });

  it("leaves the working space unchecked with an unknown-voltage warning when no voltage is known", () => {
    const { changes } = applyMapOperations({ entities: [] }, [switchgear({ properties: {} }), xfmrAt(2.3)]);
    expect(changes[0]!.warnings).toEqual([
      expect.stringMatching(/^NEC 110\.26 \/ 110\.34 working-space voltage unknown for 'SWGR-1' \(swgr\): its working space \(condition 1\) is not checked; set working_space\.volts_to_ground/),
    ]);
    expect(changes[1]!.warnings).toBeUndefined();
    expect(applyMapOperations({ entities: [] }, [switchgear({ properties: {}, working_space: null })]).changes[0]!.warnings).toBeUndefined();
  });

  it("clears a piece outside the working space, behind the face, or when no working space applies", () => {
    expect(applyMapOperations({ entities: [] }, [switchgear(), xfmrAt(2.7)]).changes[1]!.warnings).toBeUndefined();
    expect(applyMapOperations({ entities: [] }, [switchgear(), xfmrAt(-2.7)]).changes[1]!.warnings).toBeUndefined();
    expect(applyMapOperations({ entities: [] }, [switchgear({ working_space: null }), xfmrAt(2.3)]).changes[1]!.warnings).toBeUndefined();
    expect(applyMapOperations({ entities: [] }, [switchgear({ facing_deg: 180 }), xfmrAt(2.3)]).changes[1]!.warnings).toBeUndefined();
  });

  it("deepens the space with the voltage and condition given", () => {
    const { changes } = applyMapOperations({ entities: [] }, [switchgear({ working_space: { condition: 3, volts_to_ground: 480 } }), xfmrAt(2.7)]);
    expect(changes[1]!.warnings).toEqual([expect.stringMatching(/needs 1\.22 m clear .*condition 3, 480 V to ground\)/)]);
    const mv = applyMapOperations({ entities: [] }, [switchgear({ working_space: { condition: 2, volts_to_ground: 7200 } }), xfmrAt(2.7)]);
    expect(mv.changes[1]!.warnings).toEqual([expect.stringMatching(/^NEC 110\.34\(A\) working space: .*needs 1\.52 m/)]);
  });

  it("reports the working space of the piece being placed too, and an update that turns it", () => {
    const { data, changes } = applyMapOperations({ entities: [] }, [xfmrAt(2.3), switchgear({ facing_deg: 180 })]);
    expect(changes[1]!.warnings).toBeUndefined();
    const turned = applyMapOperations(data, [{ op: "update_equipment", id: "swgr", facing_deg: 0 }]);
    expect(turned.changes[0]!.warnings).toEqual([expect.stringMatching(/'SWGR-1' \(swgr\) needs 0\.91 m clear/)]);
  });

  it("checks pieces on different parents in world coordinates, and only where heights overlap", () => {
    const otherParent = applyMapOperations({ entities: [] }, [BUILDING, switchgear({ parent_id: "b1" }), xfmrAt(0)]);
    expect(otherParent.changes.at(-1)!.warnings).toEqual([
      expect.stringMatching(/^Equipment overlap: 'T-1' \(xfmr\) .* overlaps 'SWGR-1' \(swgr\)/),
      expect.stringMatching(/^NEC 110\.26\(A\) working space: 'SWGR-1' \(swgr\) needs 1\.07 m clear .*condition 2/),
    ]);
    const roof = applyMapOperations({ entities: [] }, [BUILDING, switchgear({ parent_id: "b1:block-0", elevation_m: 8 }), xfmrAt(0)]);
    expect(roof.changes.at(-1)!.warnings).toBeUndefined();
    const stacked = applyMapOperations({ entities: [] }, [switchgear(), xfmrAt(0, { elevation_m: 3 })]);
    expect(stacked.changes[1]!.warnings).toBeUndefined();
    const sameFloor = applyMapOperations({ entities: [] }, [BUILDING, switchgear({ parent_id: "b1" }), xfmrAt(0, { parent_id: "b1" })]);
    expect(sameFloor.changes.at(-1)!.warnings).toEqual([
      expect.stringMatching(/^Equipment overlap: 'T-1' \(xfmr\) .* overlaps 'SWGR-1' \(swgr\)/),
      expect.stringMatching(/^NEC 110\.26\(A\) working space: 'SWGR-1' \(swgr\) needs 1\.07 m clear .*condition 2/),
    ]);
  });

  it("uses entered dimensions over the class envelope", () => {
    const { changes } = applyMapOperations({ entities: [] }, [
      switchgear({ working_space: null, dimensions: { width_m: 1, depth_m: 0.5, height_m: 2 } }),
      xfmrAt(1.2, { dimensions: { width_m: 1, depth_m: 1, height_m: 1 } }),
    ]);
    expect(changes[1]!.warnings).toBeUndefined();
  });
});

describe("equipment layout review regressions", () => {
  const swgr = (id: string, extra: Record<string, unknown> = {}) => ({
    op: "place_equipment", id, category: "switchgear", name: id.toUpperCase(), facing_deg: 0, properties: { voltage_v: 480 }, ...extra,
  });

  it("skips equipment with a null, missing or unparented (0, 0) anchor instead of crashing or warning", () => {
    const unplaced = (id: string, anchor: unknown): StoredEntity =>
      ({ id, kind: "equipment", category: "switchgear", name: id, layout: { facingDeg: 0 }, properties: { voltage_v: 480 }, ...(anchor === "omit" ? {} : { anchor }) }) as unknown as StoredEntity;
    const data = { entities: [unplaced("nil", null), unplaced("missing", "omit"), unplaced("origin", { lng: 0, lat: 0, elevationM: 0 })] };
    const { changes } = applyMapOperations(data, [
      swgr("near_origin", { lng: 0.000005, lat: 0 }),
      swgr("site", { lng: LNG, lat: LAT }),
    ]);
    expect(changes.map((c) => c.warnings)).toEqual([undefined, undefined]);
    expect(() => applyMapOperations(data, [{ op: "update_equipment", id: "nil", facing_deg: 90 }])).toThrow(/needs finite lng\/lat within range/);
    const placed = applyMapOperations(data, [{ op: "move_equipment", id: "missing", lng: LNG, lat: LAT }]);
    expect(placed.data.entities as StoredEntity[]).toContainEqual(expect.objectContaining({ id: "missing", anchor: { lng: LNG, lat: LAT, elevationM: 0 } }));
  });

  it("drops a size in the old class's unit when the category changes the class, unless the op gives one", () => {
    const seed = applyMapOperations({ entities: [] }, [{ op: "place_equipment", id: "bess", category: "battery", energy_kwh: 1000, lng: LNG, lat: LAT }]).data;
    expect(layoutOf(byId(seed, "bess")).size).toBe(1000);
    const swgrData = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", category: "switchgear" }]).data;
    expect(layoutOf(byId(swgrData, "bess")).size).toBeUndefined();
    expect(resolveEquipmentLayout(byId(swgrData, "bess"))?.envelope.widthM).toBeCloseTo(3 * 0.914);
    const sized = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", category: "switchgear", size: 2 }]).data;
    expect(layoutOf(byId(sized, "bess")).size).toBe(2);
    const sameClass = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", category: "ess" }]).data;
    expect(layoutOf(byId(sameClass, "bess")).size).toBe(1000);
  });

  it("keeps an explicit size through unrelated property edits and re-derives it when a rating property changes", () => {
    const seed = applyMapOperations({ entities: [] }, [{ op: "place_equipment", id: "bess", category: "battery", energy_kwh: 1000, size: 250, lng: LNG, lat: LAT }]).data;
    const notes = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", properties: { notes: "east pad" } }]).data;
    expect(layoutOf(byId(notes, "bess")).size).toBe(250);
    const rerated = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", properties: { energy_kwh: 2000 } }]).data;
    expect(layoutOf(byId(rerated, "bess")).size).toBe(2000);
  });

  it("brings a stale capacity_kwh alias along when energy_kwh changes, and the reverse", () => {
    const seed = applyMapOperations({ entities: [] }, [{ op: "place_equipment", id: "bess", category: "battery", properties: { capacity_kwh: 500 }, lng: LNG, lat: LAT }]).data;
    const top = applyMapOperations(seed, [{ op: "update_equipment", id: "bess", energy_kwh: 1500 }]).data;
    expect(byId(top, "bess").properties).toEqual({ capacity_kwh: 1500, energy_kwh: 1500 });
    expect(layoutOf(byId(top, "bess")).size).toBe(1500);
    const back = applyMapOperations(top, [{ op: "update_equipment", id: "bess", properties: { capacity_kwh: 3000 } }]).data;
    expect(byId(back, "bess").properties).toEqual({ capacity_kwh: 3000, energy_kwh: 3000 });
    expect(layoutOf(byId(back, "bess")).size).toBe(3000);
  });

  it("raises the working space of wall-mounted equipment from the floor, catching a low obstruction in front", () => {
    const { changes } = applyMapOperations({ entities: [] }, [
      swgr("pnl", { equipment_class: "panelboard", elevation_m: 1.2, working_space: { condition: 2 }, lng: LNG, lat: LAT }),
      { op: "place_equipment", id: "curb", category: "load", name: "CURB", equipment_class: "generic", dimensions: { width_m: 1, depth_m: 1, height_m: 0.5 }, lng: at(0.8, 0)[0], lat: at(0.8, 0)[1] },
    ]);
    expect(changes[1]!.warnings).toEqual([expect.stringMatching(/^NEC 110\.26\(A\) working space: 'PNL' \(pnl\) needs 1\.07 m clear .*'CURB' \(curb\) stands in it/)]);
    const high = applyMapOperations({ entities: [] }, [
      swgr("pnl", { equipment_class: "panelboard", elevation_m: 1.2, working_space: { condition: 2 }, lng: LNG, lat: LAT }),
      { op: "place_equipment", id: "duct", category: "load", equipment_class: "generic", dimensions: { width_m: 1, depth_m: 1, height_m: 0.3 }, elevation_m: 3, lng: at(0.8, 0)[0], lat: at(0.8, 0)[1] },
    ]);
    expect(high.changes[1]!.warnings).toBeUndefined();
  });

  it("re-applies a row over 4,000 kWh containers at their container spacing when the rating is omitted", () => {
    const first = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "battery", count: 3, start: at(0, 0), energy_kwh: 4000, facing_deg: 0, working_space: null, id_prefix: "bess" },
    ]);
    const again = applyMapOperations(first.data, [
      { op: "place_equipment_row", category: "battery", count: 3, start: at(0, 0), facing_deg: 0, working_space: null, id_prefix: "bess" },
    ]);
    [first.data, again.data].forEach((data) =>
      [0, 1, 2].forEach((i) => expect(local(worldAnchor(byId(data, `bess-${i + 1}`), data.entities as StoredEntity[]))[1]).toBeCloseTo(i * 13.19, 3)),
    );
    expect(again.changes.every((c) => c.warnings === undefined)).toBe(true);
  });

  it("draws a category no class resolves as a marker even with dimensions, so it raises no clearance warnings", () => {
    const { data, changes } = applyMapOperations({ entities: [] }, [
      swgr("sw", { lng: LNG, lat: LAT }),
      { op: "place_equipment", id: "ld", category: "load", dimensions: { width_m: 2, depth_m: 2, height_m: 2 }, lng: LNG, lat: LAT },
    ]);
    expect(resolveEquipmentLayout(byId(data, "ld"))).toBeNull();
    expect(changes[1]!.warnings).toBeUndefined();
  });

  it("interpolates a row across the antimeridian the short way and checks clearance across it", () => {
    const { data } = applyMapOperations({ entities: [] }, [
      { op: "place_equipment_row", category: "ups", count: 3, start: [179.99995, 0], end: [-179.99995, 0], properties: { voltage_v: 480 }, id_prefix: "u" },
    ]);
    expect(Math.abs(byId(data, "u-2").anchor.lng)).toBeCloseTo(180, 6);
    const { changes } = applyMapOperations({ entities: [] }, [
      swgr("east", { lng: 179.999999, lat: 0, working_space: null }),
      swgr("west", { lng: -179.999999, lat: 0, working_space: null }),
    ]);
    expect(changes[1]!.warnings).toEqual([expect.stringMatching(/^Equipment overlap: 'WEST' \(west\) .* overlaps 'EAST' \(east\)/)]);
  });
});
