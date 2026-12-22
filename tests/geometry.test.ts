import { absoluteRing, applyMapOperations, worldAnchor, type StoredEntity } from "../src/studio/entities.js";
import { describe, expect, it } from "vitest";
import { areaSqM, metresPerDegree, pointInRing, shrinkPolygon, validateRing } from "../src/geometry/polygon.js";
import { arrayCapacityKw, fillSolarArray } from "../src/geometry/solar.js";
import { square } from "./helpers/mock-api.js";

describe("polygon validation", () => {
  it("accepts a sane ring and drops a closing duplicate", () => {
    const ring = square(-121.57, 37.0, 50);
    const r = validateRing([...ring, ring[0]]);
    expect(r.problems).toEqual([]);
    expect(r.ring).toHaveLength(4);
  });

  it("rejects too few vertices, bad numbers, out-of-range and self-intersections", () => {
    expect(validateRing([[0, 0], [1, 1]]).problems[0]!.code).toBe("too_few_vertices");
    expect(validateRing([[0, 0], ["x", 1], [1, 0]]).problems[0]!.code).toBe("not_finite");
    expect(validateRing([[0, 0], [200, 1], [1, 0]]).problems[0]!.code).toBe("out_of_range");
    const bowtie: [number, number][] = [[0, 0], [0.001, 0.001], [0.001, 0], [0, 0.001]];
    expect(validateRing(bowtie).problems.map((p) => p.code)).toContain("self_intersecting");
    expect(validateRing([[0, 0], [0, 0], [0.001, 0]]).problems.map((p) => p.code)).toContain("duplicate_vertex");
  });

  it("flags a degenerate sliver", () => {
    expect(validateRing([[0, 0], [0.000001, 0], [0.000002, 0.0000000001]]).problems.map((p) => p.code)).toContain("degenerate_area");
  });
});

describe("metres and areas", () => {
  it("matches WGS84 metres per degree at the equator and 45N", () => {
    const eq = metresPerDegree(0);
    expect(eq.east).toBeCloseTo(111_319.5, 0);
    expect(eq.north).toBeCloseTo(110_574.3, 0);
    const mid = metresPerDegree(45);
    expect(mid.east).toBeCloseTo(78_846.8, 0);
    expect(mid.north).toBeCloseTo(111_131.7, 0);
  });

  it("measures a 50 m square as ~2500 m²", () => {
    expect(areaSqM(square(-121.57, 37.0, 50))).toBeCloseTo(2500, -1);
  });

  it("shrinks a square inward by the setback", () => {
    const sq: [number, number][] = [[0, 0], [10, 0], [10, 10], [0, 10]];
    const inner = shrinkPolygon(sq, 1);
    expect(inner).toHaveLength(4);
    for (const [x, y] of inner) {
      expect(Math.min(x, 10 - x)).toBeCloseTo(1, 5);
      expect(Math.min(y, 10 - y)).toBeCloseTo(1, 5);
    }
    expect(pointInRing([5, 5], inner)).toBe(true);
    expect(pointInRing([0.5, 5], inner)).toBe(false);
    expect(shrinkPolygon(sq, 6)).toEqual([]);
  });
});

describe("solar fill", () => {
  it("computes kWdc from modules and watts", () => {
    expect(arrayCapacityKw(100, 620)).toBe(62);
  });

  it("fills a 40 m square roof with a plausible module count", () => {
    const r = fillSolarArray({ ring: square(-121.57, 37.0, 40), placement: "roof", tiltDeg: 10, azimuthDeg: 180, rowSpacing: 1, setbackM: 0.5 });
    expect(r.areaSqM).toBeCloseTo(1600, -1);
    expect(r.moduleCount).toBeGreaterThan(200);
    expect(r.moduleCount).toBeLessThan(420);
    expect(r.totalCapacityKw).toBeCloseTo((r.moduleCount * 620) / 1000, 6);
    expect(r.gcr).toBeGreaterThan(0.4);
    expect(r.gcr).toBeLessThan(0.85);
    expect(r.rows).toBeGreaterThan(5);
    expect(r.panels).toHaveLength(r.moduleCount);
    for (const [lng, lat] of r.panels) {
      expect(Math.abs(lng + 121.57)).toBeLessThan(0.001);
      expect(Math.abs(lat - 37.0)).toBeLessThan(0.001);
    }
  });

  it("respects keepouts and returns zero for a ring smaller than one module", () => {
    const ring = square(-121.57, 37.0, 30);
    const base = fillSolarArray({ ring, tiltDeg: 0, rowSpacing: 0.5, setbackM: 0 });
    const withKeepout = fillSolarArray({ ring, keepouts: [square(-121.57, 37.0, 12)], tiltDeg: 0, rowSpacing: 0.5, setbackM: 0 });
    expect(withKeepout.moduleCount).toBeLessThan(base.moduleCount);
    expect(fillSolarArray({ ring: square(-121.57, 37.0, 1.0) }).moduleCount).toBe(0);
  });

  it("uses latitude tilt for ground mounts and 5 degrees for carports", () => {
    expect(fillSolarArray({ ring: square(-121.57, 37.0, 20), placement: "ground" }).tiltDeg).toBeCloseTo(37, 0);
    expect(fillSolarArray({ ring: square(-121.57, 37.0, 20), placement: "carport" }).tiltDeg).toBe(5);
  });
});

// Same closed Shafter rectangle and grid fixtures as LayoutModel 5101d90b77.
function rectangle(width: number, height: number): [number, number][] {
  const [lng, lat] = [-119.2717, 35.5005] as const;
  const m = metresPerDegree(lat + height / (2 * metresPerDegree(lat).north));
  const east = lng + width / m.east, north = lat + height / m.north;
  return [[lng, lat], [east, lat], [east, north], [lng, north], [lng, lat]];
}

describe("LayoutModel solar parity", () => {
  it("matches the 33-acre Shafter array", () => {
    const result = fillSolarArray({ ring: rectangle(400, 333.86), tiltDeg: 20, azimuthDeg: 180 });
    expect(result).toMatchObject({ rows: 78, moduleCount: 23_478, totalCapacityKw: 14_556.36 });
  });

  it.each([[4, 4, 6], [4, 20, 5], [20, 4, 5], [4, 4, 2], [8, 8, 6]])("rejects a consumed %d by %d inset at %d metres", (w, h, setbackM) => {
    expect(fillSolarArray({ ring: rectangle(w, h), setbackM }).panels).toEqual([]);
  });

  it.each([{ tiltDeg: 90 }, { moduleHeight: Number.MIN_VALUE }, { moduleWidth: -0.02 }, { rowSpacing: -2 },
    { setbackM: -1 }, { tiltDeg: NaN }, { moduleHeight: Infinity }, { ring: rectangle(5000, 5000) }])("rejects unsafe grid %j", spec => {
    expect(() => fillSolarArray({ ring: rectangle(20, 20), rowSpacing: 0, ...spec })).toThrow(RangeError);
  });
  it("allows vertical panels at a positive pitch", () => {
    expect(fillSolarArray({ ring: rectangle(20, 20), tiltDeg: 90, rowSpacing: 2 }).moduleCount).toBeGreaterThan(0);
  });
});

describe("parent-relative storage", () => {
  const building = { id: "b", kind: "building", anchor: { lng: -120, lat: 35, elevationM: 12 } };
  const block = { id: "roof", kind: "block", parent: "b", anchor: { lng: 0, lat: 0, elevationM: 0 } };
  const data = { entities: [building, block] };
  // Southwest corner at -2 units, northeast at +3 so the closed-ring mean is the given centre.
  const ring = [[-120.0001, 34.9999], [-119.9996, 34.9999], [-119.9996, 35.0004], [-120.0001, 35.0004]];
  const solar = { op: "upsert_solar_array", id: "pv", parentId: "b", parentFaceId: "roof", ring, elevation_m: 22 };
  it("round trips rooftop and equipment world anchors, vertices, elevation and persisted stats", () => {
    const result = applyMapOperations(data, [solar, { op: "place_equipment", parent_id: "roof", category: "inverter", lng: -119.9999, lat: 35.0001, elevation_m: 22 }]);
    const entities = JSON.parse(JSON.stringify(result.data.entities)) as StoredEntity[];
    for (const child of entities.slice(2)) {
      expect(child.anchor.lng).toBeCloseTo(0.0001, 10);
      expect(child.anchor.lat).toBeCloseTo(0.0001, 10);
      expect(child.anchor.elevationM).toBe(10);
      const [lng, lat] = worldAnchor(child, entities);
      expect(lng).toBeCloseTo(-119.9999, 10);
      expect(lat).toBeCloseTo(35.0001, 10);
    }
    const pv = entities[2]!;
    expect(absoluteRing(pv, entities)).toEqual(ring);
    expect(pv.moduleCount).toBeGreaterThan(0);
    expect(pv).not.toHaveProperty("panels");
    for (const pending of [pv, { ...pv, panels: [] }, { ...pv, panels: [{}] }]) {
      const next = applyMapOperations({ entities: [building, block, pending] }, [{ op: "upsert_solar_array", id: "pv", ring }]);
      expect((next.data.entities as StoredEntity[])[2]).toEqual(pv);
    }
  });

  it("requires a building and its own roof block", () => {
    for (const overrides of [{ parentId: undefined }, { parentId: "roof" }, { parentFaceId: "unknown" }]) {
      expect(() => applyMapOperations(data, [{ ...solar, ...overrides }])).toThrow(/parent/i);
    }
    expect(() => applyMapOperations(data, [{ ...solar, tiltDeg: 90, rowSpacing: 0 }])).toThrow(/spacing/);
  });
});
