import { describe, expect, it } from "vitest";
import { metresPerDegree } from "../src/geometry/polygon.js";
import { applyMapOperations, worldAnchor, type StoredEntity } from "../src/studio/entities.js";
import { applyInteriorOperations, geoToSitePlan, LAYOUT_SCHEMA, MAX_ID_LENGTH, ROOM_USES, sitePlanToGeo, YARD_USES } from "../src/studio/interior.js";
import { DESIGN, MockApi, PROJECT, error, square } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const LNG = -121.57;
const LAT = 37.0;

function registerLayoutSectionRoute(api: MockApi, opts: { enabled?: boolean } = {}): { patches: { path: string; body: unknown }[] } {
  const patches: { path: string; body: unknown }[] = [];
  api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", (c, p) => {
    if (opts.enabled === false) {
      return error(404, "not_found_error", "studio.route_not_found", `no route for PATCH ${c.path}`);
    }
    patches.push({ path: c.path, body: c.body });
    return api.patchSection("layout", c, p);
  });
  return { patches };
}

function seedBuildingData(extra: { buildingId?: string; wallHeightM?: number; storeyHeightM?: number } = {}): Record<string, unknown> {
  const buildingId = extra.buildingId ?? "bld_1";
  const map = applyMapOperations(
    { entities: [] },
    [
      { op: "upsert_site_boundary", id: "site_1", ring: square(LNG, LAT, 100) },
      {
        op: "upsert_building",
        id: buildingId,
        label: "Main Electrical Building",
        ring: square(LNG, LAT, 20),
        wall_height_m: extra.wallHeightM ?? 9,
        ...(extra.storeyHeightM !== undefined ? { storey_height_m: extra.storeyHeightM } : {}),
        storeys: 2,
        setback_m: 1.5,
      },
    ],
  );
  return map.data;
}

describe("applyInteriorOperations (pure)", () => {
  it("initializes voltra.layout/1 from map entities with imported provenance and preserves wallHeight, roof, setback, obstructions, and storeys", () => {
    const mapData = seedBuildingData({ wallHeightM: 12, storeyHeightM: 4.5 });
    const entities = mapData.entities as Record<string, unknown>[];
    const blk = entities.find((e) => e.kind === "block")!;
    blk.roof = { type: "hip", ridgeHeight: 3.2 };
    blk.parapetM = 0.9;
    blk.heightSource = { kind: "measured", confidence: "high" };
    blk.roofObstructions = [
      { id: "obs_hvac", kind: "hvac", outline: square(LNG, LAT, 3), heightM: 1.4, status: "confirmed" },
    ];
    const snapshot = structuredClone(mapData);

    const res = applyInteriorOperations(mapData, [{ op: "upsert_level", id: "lvl_1", building_id: "bld_1", name: "Ground Floor" }], {
      siteId: "site-abc",
    });

    // Pure: original input is untouched
    expect(mapData).toEqual(snapshot);

    expect(res.layout.schema).toBe(LAYOUT_SCHEMA);
    expect(res.layout.siteId).toBe("site-abc");
    expect(res.layout.geo.originLat).toBeCloseTo(LAT, 4);
    expect(res.layout.geo.originLng).toBeCloseTo(LNG, 4);
    expect(res.layout.buildings).toHaveLength(1);
    const massing = res.layout.buildings[0]!.massing[0]!;
    expect(massing.heightM).toBe(12);
    expect(massing.storeys).toBe(2);
    expect(massing.parapetM).toBe(0.9);
    expect(massing.heightSource).toEqual({ kind: "measured", confidence: "high" });
    expect(massing.facade).toEqual({ storeyM: 4.5 });
    expect(massing.roof).toMatchObject({ kind: "hip", ridgeM: 3.2, setbackM: 1.5 });
    expect((massing.roof as { obstructions: { id: string }[] }).obstructions[0]!.id).toBe("obs_hvac");

    // Level uses non-generated provenance so Studio's designLayout() never discards it
    expect(res.layout.levels[0]!).toMatchObject({
      id: "lvl_1",
      buildingId: "bld_1",
      name: "Ground Floor",
      elevationM: 0,
      heightM: 4.5,
      provenance: { kind: "imported", source: "voltra-studio-mcp" },
    });
    expect(res.touched).toEqual({ buildingId: "bld_1", levelId: "lvl_1" });
  });

  it("preserves sibling barrel, gable, and sawtooth roofs and converts their angles to the site plan when adding a room", () => {
    const { data } = applyMapOperations(seedBuildingData(), [
      { op: "upsert_building", id: "hangar", ring: square(LNG + 0.0004, LAT, 20) },
      { op: "upsert_building", id: "annex", ring: square(LNG - 0.0004, LAT, 20), setback_m: 1.5 },
      { op: "upsert_building", id: "garage", ring: square(LNG, LAT + 0.0003, 20) },
      { op: "upsert_building", id: "factory", ring: square(LNG, LAT - 0.0003, 20), setback_m: 2 },
    ]);
    const entities = data.entities as StoredEntity[];
    const blockOf = (id: string) => entities.find((e) => e.kind === "block" && e.parent === id)!;
    blockOf("hangar").roof = { type: "barrel", ridgeHeight: 46 };
    blockOf("annex").roof = { type: "barrel", ridgeHeight: 12, ridgeAngleDeg: -35 };
    blockOf("garage").roof = { type: "gable", ridgeHeight: 4, ridgeAngleDeg: 0 };
    blockOf("factory").roof = { type: "sawtooth", ridgeHeight: 3, bays: 4, orientationDeg: 90, slopeAngleDeg: 30 };
    const geo = { originLat: LAT, originLng: LNG, trueNorthBearingDeg: 15 };
    const { layout } = applyInteriorOperations({ ...data, layout: { geo } }, [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", name: "Ground Floor" },
      { op: "upsert_room", id: "office", level_id: "lvl_1", name: "Office", use: "office", outline: [[0, 0], [4, 0], [4, 3], [0, 3]] },
    ]);
    const roofOf = (id: string) => layout.buildings.find((b) => b.id === id)!.massing[0]!.roof;
    expect(roofOf("hangar")).toStrictEqual({ kind: "barrel", ridgeM: 46 });
    const annex = roofOf("annex");
    expect(annex).toMatchObject({ kind: "barrel", ridgeM: 12, setbackM: 1.5 });
    const { east, north } = metresPerDegree(LAT);
    const rad = -35 * Math.PI / 180;
    const angle = Math.atan2(north * Math.sin(rad), east * Math.cos(rad)) * 180 / Math.PI;
    expect(annex.ridgeDeg).toBeCloseTo(360 + angle + geo.trueNorthBearingDeg, 5);
    expect(roofOf("garage")).toStrictEqual({ kind: "gable", ridgeM: 4, ridgeDeg: expect.closeTo(geo.trueNorthBearingDeg, 5) });
    expect(roofOf("factory")).toStrictEqual({
      kind: "sawtooth", ridgeM: 3, bays: 4, orientationDeg: expect.closeTo(90 + geo.trueNorthBearingDeg, 5), setbackM: 2,
    });
  });

  it("preserves existing traced provenance on level updates and promotes generated provenance to imported", () => {
    const mapData = seedBuildingData();
    const withTraced = {
      ...mapData,
      layout: {
        schema: LAYOUT_SCHEMA,
        siteId: "s1",
        geo: { originLat: LAT, originLng: LNG, trueNorthBearingDeg: 0 },
        buildings: [],
        levels: [
          {
            id: "lvl_traced",
            buildingId: "bld_1",
            name: "Traced L1",
            elevationM: 0,
            heightM: 4,
            outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]],
            provenance: { kind: "traced", underlay: "plan.pdf", snappedVertices: 4 },
          },
          {
            id: "bld_1:ground",
            buildingId: "bld_1",
            name: "Generated L1",
            elevationM: 0,
            heightM: 4,
            outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]],
            provenance: { kind: "generated", by: "studio", inputsHash: "abc" },
          },
        ],
        rooms: [],
        yards: [],
        placements: [],
        routes: [],
      },
    };
    const res = applyInteriorOperations(withTraced, [
      { op: "upsert_level", id: "lvl_traced", building_id: "bld_1", name: "Traced L1 Renamed" },
      { op: "upsert_level", id: "bld_1:ground", building_id: "bld_1", name: "Edited Ground" },
    ]);
    expect(res.layout.levels.find((l) => l.id === "lvl_traced")!.provenance).toEqual({
      kind: "traced",
      underlay: "plan.pdf",
      snappedVertices: 4,
    });
    expect(res.layout.levels.find((l) => l.id === "bld_1:ground")!.provenance).toEqual({
      kind: "imported",
      source: "voltra-studio-mcp",
    });
  });

  it("rejects unknown building_id, level/block ID collision, and >200-char IDs so readLayoutModel never breaks", () => {
    const mapData = seedBuildingData();

    // Unknown building_id is rejected instead of inventing a ghost building
    expect(() =>
      applyInteriorOperations(mapData, [
        { op: "upsert_level", id: "lvl_ghost", building_id: "bld_missing", outline: [[0, 0], [10, 0], [10, 10], [0, 10]] },
      ]),
    ).toThrow(/building 'bld_missing' not found/);

    // Level ID colliding with massing block ID is rejected
    expect(() =>
      applyInteriorOperations(mapData, [{ op: "upsert_level", id: "bld_1:block-0", building_id: "bld_1" }]),
    ).toThrow(/collides with a building massing block id/);

    // Overlong ID (> 200 chars) is rejected
    const tooLong = "x".repeat(MAX_ID_LENGTH + 1);
    expect(() =>
      applyInteriorOperations(mapData, [{ op: "upsert_level", id: tooLong, building_id: "bld_1" }]),
    ).toThrow(/between 1 and 200 characters/);
  });

  it("validates ROOM_USES, rejects overlapping rooms (> 0.01 m²), allows wall-sharing rooms, and keeps placements coherent when moving rooms across levels", () => {
    const base = applyInteriorOperations(seedBuildingData(), [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", outline: [[0, 0], [20, 0], [20, 12], [0, 12]] },
      { op: "upsert_level", id: "lvl_2", building_id: "bld_1", elevation_m: 4, outline: [[0, 0], [20, 0], [20, 12], [0, 12]] },
    ]).data;

    expect(() =>
      applyInteriorOperations(base, [
        { op: "upsert_room", level_id: "lvl_1", name: "Bad", use: "sauna", outline: [[0, 0], [5, 0], [5, 5], [0, 5]] },
      ]),
    ).toThrow(ROOM_USES.join(", "));

    // Adjacent rooms sharing x=8 wall succeed cleanly
    const adjacent = applyInteriorOperations(base, [
      {
        op: "upsert_room",
        id: "rm_elec",
        level_id: "lvl_1",
        name: "Main Electrical Room",
        use: "electrical",
        outline: [[0, 0], [8, 0], [8, 6], [0, 6]],
        doors: [{ at: [4, 0] }, { at: [8, 3], width_m: 1.2, height_m: 2.2 }],
      },
      {
        op: "upsert_room",
        id: "rm_mech",
        level_id: "lvl_1",
        name: "Mechanical Room",
        use: "mechanical",
        outline: [[8, 0], [16, 0], [16, 6], [8, 6]],
      },
    ]);
    expect(adjacent.changes[0]!.warnings).toBeUndefined();
    expect(adjacent.changes[1]!.warnings).toBeUndefined();
    expect(adjacent.changes[0]!.area_m2).toBe(48);
    expect(adjacent.changes[0]!.doors).toBe(2);

    // Overlapping room (> 0.01 m²) MUST throw ToolInputError (not merely warn)
    expect(() =>
      applyInteriorOperations(adjacent.data, [
        {
          op: "upsert_room",
          id: "rm_ov",
          level_id: "lvl_1",
          name: "Storage",
          use: "storage",
          outline: [[6, 0], [10, 0], [10, 4], [6, 4]],
        },
      ]),
    ).toThrow(/overlaps room 'Main Electrical Room'/);

    // Moving a room to lvl_2 updates child placements' levelId coherently
    const withPlacement = applyInteriorOperations(adjacent.data, [
      { op: "place_interior_equipment", id: "plc_1", room_id: "rm_elec", tag: "MSB-1", cls: "switchboard", at: [3, 3] },
    ]);
    const moved = applyInteriorOperations(withPlacement.data, [
      { op: "upsert_room", id: "rm_elec", level_id: "lvl_2" },
    ]);
    expect(moved.layout.placements[0]!.levelId).toBe("lvl_2");
    expect(moved.changes[0]!.warnings?.some((w) => w.includes("Moved 1 placement(s)"))).toBe(true);
  });

  it("deletes a room and clears roomId on placements inside it", () => {
    const setup = applyInteriorOperations(seedBuildingData(), [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", outline: [[0, 0], [20, 0], [20, 12], [0, 12]] },
      { op: "upsert_room", id: "rm_1", level_id: "lvl_1", name: "Elec", use: "electrical", outline: [[0, 0], [8, 0], [8, 6], [0, 6]] },
      { op: "place_interior_equipment", id: "plc_1", room_id: "rm_1", tag: "MSB-1", cls: "switchboard", at: [4, 3] },
    ]);
    expect(setup.layout.placements[0]!.roomId).toBe("rm_1");

    const after = applyInteriorOperations(setup.data, [{ op: "delete_room", id: "rm_1" }]);
    expect(after.layout.rooms).toHaveLength(0);
    expect(after.layout.placements[0]!.roomId).toBeNull();
    expect(after.changes[0]).toMatchObject({ op: "delete_room", id: "rm_1", action: "deleted", placements_unassigned: 1 });
  });

  it("upserts yards and validates YARD_USES", () => {
    expect(() =>
      applyInteriorOperations({}, [{ op: "upsert_yard", name: "Bad", use: "pool", outline: [[0, 0], [10, 0], [10, 10], [0, 10]] }]),
    ).toThrow(YARD_USES.join(", "));

    const res = applyInteriorOperations({}, [
      { op: "upsert_yard", id: "y_pad", name: "Transformer Pad", use: "pad", outline: [[22, 0], [30, 0], [30, 6], [22, 6]] },
    ]);
    expect(res.layout.yards).toHaveLength(1);
    expect(res.layout.yards[0]).toMatchObject({
      id: "y_pad",
      name: "Transformer Pad",
      use: "pad",
      provenance: { kind: "imported", source: "voltra-studio-mcp" },
    });
    expect(res.changes[0]!.area_m2).toBe(48);
  });

  it("binds place_interior_equipment to real map equipment, rejects invalid register_item_id, skips NEC for unrated equipment, and enforces NEC for rated equipment", () => {
    const mapWithEq = applyMapOperations(seedBuildingData(), [
      { op: "place_equipment", id: "eq_msb", category: "switchgear", name: "MSB-1", lng: LNG, lat: LAT, rated_power_kw: 500 },
    ]).data;
    const base = applyInteriorOperations(mapWithEq, [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", height_m: 3.5, outline: [[0, 0], [20, 0], [20, 12], [0, 12]] },
      {
        op: "upsert_room",
        id: "rm_elec",
        level_id: "lvl_1",
        name: "Electrical Room",
        use: "electrical",
        outline: [[0, 0], [6, 0], [6, 6], [0, 6]],
        doors: [{ at: [3, 0] }],
      },
    ]).data;

    // 1. An unknown register_item_id creates the map equipment entity under that id
    const created = applyInteriorOperations(base, [
      { op: "place_interior_equipment", register_item_id: "eq_new", room_id: "rm_elec", tag: "PNL-1", cls: "switchboard", at: [2, 3] },
    ]);
    expect(created.changes[0]).toMatchObject({ id: "eq_new", equipment_id: "eq_new", entity_action: "created" });
    expect((created.data.entities as StoredEntity[]).find((e) => e.id === "eq_new")).toMatchObject({ kind: "equipment", category: "switchgear", parent: "bld_1" });

    // 2. Unrated equipment near a wall does NOT emit false NEC violation; a class with no category is stored as a load
    const unrated = applyInteriorOperations(base, [
      { op: "place_interior_equipment", id: "plc_unrated", room_id: "rm_elec", tag: "RACK-1", cls: "rack", at: [5.4, 3], facing_deg: 0, width_m: 0.8, depth_m: 0.4 },
    ]);
    expect(unrated.changes[0]!.clearance_status).toBe("unrated");
    expect(unrated.changes[0]!.warnings).toEqual(["cls 'rack' names no equipment category; stored the map entity as 'load' (pass category to choose one)"]);
    expect(unrated.touched.equipmentId).toBe("plc_unrated");
    expect((unrated.data.entities as StoredEntity[]).find((e) => e.id === "plc_unrated")).toMatchObject({ category: "load", layout: { class: "rack" } });

    // 3. Bound to real map equipment entity & safely placed with rating -> clean, touched.equipmentId = eq_msb
    const ok = applyInteriorOperations(base, [
      {
        op: "place_interior_equipment",
        register_item_id: "eq_msb",
        room_id: "rm_elec",
        tag: "MSB-OK",
        cls: "switchboard",
        at: [2, 3],
        facing_deg: 0,
        width_m: 1.2,
        depth_m: 0.8,
        height_m: 2.2,
        volts_to_ground: 277,
        condition: 2,
      },
    ]);
    expect(ok.changes[0]!.warnings).toBeUndefined();
    expect(ok.changes[0]!.clearance_status).toBe("checked");
    expect(ok.layout.placements[0]!.id).toBe("eq_msb");
    expect(ok.touched.equipmentId).toBe("eq_msb");

    // 4. Rated equipment placed too close to wall emits NEC 110.26(A) warning
    const wallViolation = applyInteriorOperations(ok.data, [
      {
        op: "place_interior_equipment",
        id: "pnl_wall",
        room_id: "rm_elec",
        tag: "PNL-WALL",
        cls: "panelboard",
        at: [5.4, 3],
        facing_deg: 0,
        width_m: 0.8,
        depth_m: 0.4,
        height_m: 1.8,
        volts_to_ground: 277,
        condition: 2,
      },
    ]);
    expect(wallViolation.changes[0]!.warnings?.some((w) => w.includes("NEC 110.26(A) working clearance warning") && w.includes("wall of room"))).toBe(true);

    // 5. Overlapping another placement emits overlap warning
    const overlap = applyInteriorOperations(ok.data, [
      {
        op: "place_interior_equipment",
        id: "msb_clash",
        room_id: "rm_elec",
        tag: "MSB-CLASH",
        cls: "switchboard",
        at: [2.1, 3.0],
        facing_deg: 0,
        width_m: 1.0,
        depth_m: 0.8,
      },
    ]);
    expect(overlap.changes[0]!.warnings?.some((w) => w.includes("overlaps 'MSB-OK'"))).toBe(true);

    // 6. Large equipment (>= 1200 A and > 6 ft wide) in room with 1 door emits NEC 110.26(C)(2) egress warning
    const egress = applyInteriorOperations(base, [
      {
        op: "place_interior_equipment",
        register_item_id: "eq_msb",
        room_id: "rm_elec",
        tag: "SWGR-1600",
        cls: "switchgear",
        at: [2, 3],
        facing_deg: 0,
        width_m: 2.4,
        depth_m: 1.0,
        height_m: 2.2,
        volts_to_ground: 277,
        condition: 2,
        rated_amps: 1600,
      },
    ]);
    expect(egress.changes[0]!.warnings?.some((w) => w.includes("NEC 110.26(C)(2) egress warning"))).toBe(true);
  });

  it("upserts routes with 3D path length, carries, wall penetrations, and imported provenance", () => {
    const setup = applyInteriorOperations(seedBuildingData(), [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", outline: [[0, 0], [20, 0], [20, 12], [0, 12]] },
      { op: "upsert_room", id: "rm_a", level_id: "lvl_1", name: "Elec", use: "electrical", outline: [[0, 0], [8, 0], [8, 6], [0, 6]] },
      { op: "upsert_room", id: "rm_b", level_id: "lvl_1", name: "Mech", use: "mechanical", outline: [[8, 0], [16, 0], [16, 6], [8, 6]] },
      { op: "place_interior_equipment", id: "plc_1", room_id: "rm_a", tag: "MSB-1", cls: "switchboard", at: [3, 3] },
      { op: "place_interior_equipment", id: "plc_2", room_id: "rm_b", tag: "MCC-1", cls: "mcc", at: [11, 3] },
    ]);

    const routed = applyInteriorOperations(setup.data, [
      {
        op: "upsert_route",
        id: "rte_1",
        kind: "cable-tray",
        level_id: "lvl_1",
        width_m: 0.45,
        depth_m: 0.15,
        path: [[3, 3, 2.8], [11, 3, 2.8]],
        carries: ["FDR-01", "FDR-02"],
        from_placement_id: "plc_1",
        to_placement_id: "plc_2",
      },
    ]);

    expect(routed.layout.routes).toHaveLength(1);
    expect(routed.layout.routes[0]!).toMatchObject({
      id: "rte_1",
      kind: "cable-tray",
      levelId: "lvl_1",
      sectionM: { width: 0.45, depth: 0.15 },
      carries: ["FDR-01", "FDR-02"],
      from: { placementId: "plc_1" },
      to: { placementId: "plc_2" },
      provenance: { kind: "imported", source: "voltra-studio-mcp" },
    });
    expect(routed.layout.routes[0]!.penetrations).toHaveLength(1);
    expect(routed.layout.routes[0]!.penetrations[0]!.between).toEqual(["rm_a", "rm_b"]);
    const route = routed.layout.routes[0]!;
    Object.assign(route.from, { terminal: "A" });
    Object.assign(route.to, { terminal: "B" });
    Object.assign(route.sectionM, { finish: "galvanized" });
    const updated = applyInteriorOperations({ ...routed.data, layout: routed.layout }, [{ op: "upsert_route", id: "rte_1", width_m: 0.5 }]);
    expect(updated.layout.routes[0]).toMatchObject({
      from: { terminal: "A" }, to: { terminal: "B" }, sectionM: { width: 0.5, finish: "galvanized" },
    });
    expect(routed.changes[0]!.length_m).toBe(8);
  });
});

describe("place_interior_equipment writes the map equipment entity Studio draws", () => {
  function roomData(geo?: { originLat: number; originLng: number; trueNorthBearingDeg: number }): Record<string, unknown> {
    const seeded = seedBuildingData();
    const withGeo = geo ? { ...seeded, layout: { schema: LAYOUT_SCHEMA, siteId: "s1", geo, buildings: [], levels: [], rooms: [], yards: [], placements: [], routes: [] } } : seeded;
    return applyInteriorOperations(withGeo, [
      { op: "upsert_level", id: "lvl_1", building_id: "bld_1", height_m: 4, outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]] },
      { op: "upsert_level", id: "lvl_2", building_id: "bld_1", elevation_m: 4.5, height_m: 4, outline: [[-10, -10], [10, -10], [10, 10], [-10, 10]] },
      { op: "upsert_room", id: "rm_elec", level_id: "lvl_2", name: "Electrical", use: "electrical", outline: [[-8, -6], [2, -6], [2, 6], [-8, 6]], doors: [{ at: [-3, -6] }] },
    ]).data;
  }

  it("creates a building-relative equipment entity at the exact sitePlanToGeo position with the indoor layout, and derives data.equipment", () => {
    const data = roomData();
    const snapshot = structuredClone(data);
    const res = applyInteriorOperations(data, [
      {
        op: "place_interior_equipment",
        register_item_id: "eq_swbd",
        room_id: "rm_elec",
        tag: "SWBD-1",
        name: "Main switchboard",
        cls: "switchboard",
        at: [-4, 2.5],
        base_m: 0.1,
        facing_deg: 90,
        width_m: 1.6,
        depth_m: 0.9,
        height_m: 2.3,
        volts_to_ground: 277,
        condition: 2,
        rated_amps: 800,
      },
    ]);
    expect(data).toEqual(snapshot);
    expect(res.entitiesChanged).toBe(true);
    expect(res.changes[0]).toMatchObject({ id: "eq_swbd", equipment_id: "eq_swbd", entity_action: "created", building_id: "bld_1", level_id: "lvl_2", room_id: "rm_elec" });
    expect(res.touched).toEqual({ buildingId: "bld_1", levelId: "lvl_2", roomId: "rm_elec", equipmentId: "eq_swbd" });

    const entities = res.data.entities as StoredEntity[];
    const entity = entities.find((e) => e.id === "eq_swbd")!;
    const building = entities.find((e) => e.id === "bld_1")!;
    const [bLng, bLat] = worldAnchor(building, entities);
    const [lng, lat] = sitePlanToGeo(res.layout.geo, [-4, 2.5]);
    expect(entity).toMatchObject({
      kind: "equipment",
      category: "switchgear",
      name: "Main switchboard",
      label: "Main switchboard",
      parent: "bld_1",
      geometry: { kind: "point" },
      properties: { rated_current_a: 800 },
      layout: {
        class: "switchboard",
        setting: "indoor",
        facingDeg: 90,
        dimensions: { widthM: 1.6, depthM: 0.9, heightM: 2.3 },
        elevationM: 4.6,
        workingSpace: { voltsToGround: 277, condition: 2 },
      },
    });
    expect(entity.anchor.lng).toBe(lng - bLng);
    expect(entity.anchor.lat).toBe(lat - bLat);
    expect(entity.anchor.elevationM).toBe(4.6);
    const back = geoToSitePlan(res.layout.geo, worldAnchor(entity, entities));
    expect(back[0]).toBeCloseTo(-4, 3);
    expect(back[1]).toBeCloseTo(2.5, 3);

    expect(res.layout.placements).toEqual([expect.objectContaining({ id: "eq_swbd", registerItemId: "eq_swbd", levelId: "lvl_2", roomId: "rm_elec", at: [-4, 2.5], baseM: 0.1, facingDeg: 90 })]);
    expect(res.data.equipment).toContainEqual(expect.objectContaining({ id: "eq_swbd", kind: "switchgear", category: "switchgear", name: "Main switchboard" }));
  });

  it("applies trueNorthBearingDeg when converting room-local metres to lng/lat", () => {
    const geo = { originLat: LAT, originLng: LNG, trueNorthBearingDeg: 90 };
    const res = applyInteriorOperations(roomData(geo), [
      { op: "place_interior_equipment", id: "eq_ups", category: "ups", room_id: "rm_elec", tag: "UPS-1", cls: "ups", at: [0, 0] },
      { op: "place_interior_equipment", id: "eq_ups2", category: "ups", room_id: "rm_elec", tag: "UPS-2", cls: "ups", at: [1, 0] },
    ]);
    const entities = res.data.entities as StoredEntity[];
    const a = worldAnchor(entities.find((e) => e.id === "eq_ups")!, entities);
    const b = worldAnchor(entities.find((e) => e.id === "eq_ups2")!, entities);
    // Plan +x on a site rotated 90° is true south: 1 m further along x is 1 m south, same longitude.
    expect((b[0] - a[0]) * metresPerDegree(LAT).east).toBeCloseTo(0, 6);
    expect((b[1] - a[1]) * metresPerDegree(LAT).north).toBeCloseTo(-1, 6);
    expect(a[0]).toBeCloseTo(LNG, 9);
    expect(a[1]).toBeCloseTo(LAT, 9);
  });

  it("moves an existing map entity (an unplaced SLD piece at 0,0) into the room, keeps its catalogue fields, and updates it again without duplicating", () => {
    const data = roomData();
    (data.entities as StoredEntity[]).push({
      id: "eq_inv",
      kind: "equipment",
      category: "solar_inverter",
      name: "INV-1",
      catalogId: "cat_inv_125",
      manufacturer: "SMA",
      model: "STP 125",
      properties: { rated_power_kw: 125 },
      anchor: { lng: 0, lat: 0, elevationM: 0 },
      geometry: { kind: "point" },
      layout: { modelUrl: "https://models.voltra.test/inv.glb" },
    });
    const first = applyInteriorOperations(data, [
      { op: "place_interior_equipment", register_item_id: "eq_inv", room_id: "rm_elec", tag: "INV-1", cls: "inverter", at: [-6, 0], facing_deg: 0 },
    ]);
    expect(first.changes[0]).toMatchObject({ equipment_id: "eq_inv", entity_action: "updated", action: "created" });
    const moved = (first.data.entities as StoredEntity[]).find((e) => e.id === "eq_inv")!;
    expect(moved).toMatchObject({
      parent: "bld_1",
      category: "solar_inverter",
      catalogId: "cat_inv_125",
      manufacturer: "SMA",
      properties: { rated_power_kw: 125 },
      layout: { modelUrl: "https://models.voltra.test/inv.glb", class: "inverter", setting: "indoor", elevationM: 4.5 },
    });
    expect(moved.anchor.lng === 0 && moved.anchor.lat === 0).toBe(false);

    const second = applyInteriorOperations(first.data, [{ op: "place_interior_equipment", id: "eq_inv", at: [-5, 1], facing_deg: 180 }]);
    const entities = second.data.entities as StoredEntity[];
    expect(entities.filter((e) => e.id === "eq_inv")).toHaveLength(1);
    expect(second.layout.placements.filter((p) => p.id === "eq_inv")).toHaveLength(1);
    expect(second.changes[0]).toMatchObject({ action: "updated", entity_action: "updated", room_id: "rm_elec" });
    const again = entities.find((e) => e.id === "eq_inv")!;
    expect(again.layout).toMatchObject({ facingDeg: 180 });
    const back = geoToSitePlan(second.layout.geo, worldAnchor(again, entities));
    expect(back[0]).toBeCloseTo(-5, 3);
    expect(back[1]).toBeCloseTo(1, 3);
  });

  it("stores yard (no level) equipment outdoors with an absolute anchor, and rejects bad categories and non-equipment ids", () => {
    const data = applyInteriorOperations(roomData(), [{ op: "upsert_yard", id: "y_pad", name: "Pad", use: "pad", outline: [[22, 0], [30, 0], [30, 6], [22, 6]] }]).data;
    const res = applyInteriorOperations(data, [{ op: "place_interior_equipment", id: "eq_xfmr", yard_id: "y_pad", tag: "T-1", cls: "transformer", at: [26, 3] }]);
    const xfmr = (res.data.entities as StoredEntity[]).find((e) => e.id === "eq_xfmr")!;
    expect(xfmr.parent).toBeUndefined();
    expect(xfmr.layout).toMatchObject({ setting: "outdoor", elevationM: 0, class: "transformer" });
    expect([xfmr.anchor.lng, xfmr.anchor.lat]).toEqual(sitePlanToGeo(res.layout.geo, [26, 3]));

    expect(() =>
      applyInteriorOperations(data, [{ op: "place_interior_equipment", id: "eq_x", category: "toaster", room_id: "rm_elec", tag: "X", cls: "generic", at: [0, 0] }]),
    ).toThrow(/category 'toaster' is not an equipment category/);
    expect(() =>
      applyInteriorOperations(data, [{ op: "place_interior_equipment", id: "bld_1", room_id: "rm_elec", tag: "X", cls: "generic", at: [0, 0] }]),
    ).toThrow(/entity 'bld_1' is a building, not equipment/);
  });

  it("migrates route endpoints when a register_item_id match is given a new placement id, so every endpoint still names a placement", () => {
    const placed = applyInteriorOperations(roomData(), [
      { op: "place_interior_equipment", id: "P", register_item_id: "eq_a", category: "ups", room_id: "rm_elec", tag: "UPS-1", cls: "ups", at: [-6, 0] },
      { op: "place_interior_equipment", id: "Q", register_item_id: "eq_b", category: "ups", room_id: "rm_elec", tag: "UPS-2", cls: "ups", at: [0, 0] },
      { op: "upsert_route", id: "rte_1", kind: "cable-tray", level_id: "lvl_2", from_placement_id: "P", to_placement_id: "Q", path: [[-6, 0, 2.5], [0, 0, 2.5]] },
      { op: "upsert_route", id: "rte_2", kind: "cable-tray", level_id: "lvl_2", from_placement_id: "Q", to_placement_id: "P", path: [[0, 0, 2.5], [-6, 0, 2.5]] },
    ]);
    const res = applyInteriorOperations(placed.data, [{ op: "place_interior_equipment", id: "P2", register_item_id: "eq_a", at: [-5, 0] }]);
    expect(res.changes[0]).toMatchObject({ id: "P2", action: "updated", renamed_from: "P", equipment_id: "eq_a" });
    const ids = new Set(res.layout.placements.map((p) => p.id));
    expect([...ids].sort()).toEqual(["P2", "Q"]);
    expect(res.layout.routes.map((r) => [r.id, r.from.placementId, r.to.placementId])).toEqual([["rte_1", "P2", "Q"], ["rte_2", "Q", "P2"]]);
    for (const r of res.layout.routes) expect(ids.has(r.from.placementId) && ids.has(r.to.placementId)).toBe(true);
    expect((res.data.entities as StoredEntity[]).filter((e) => e.id === "eq_a")).toHaveLength(1);
  });

  it("keeps a moved entity's stored dimensions, facing, size, model, class and working space when the op does not restate them", () => {
    const data = roomData();
    const workingSpace = { voltsToGround: 480, condition: 3 };
    (data.entities as StoredEntity[]).push(
      {
        id: "eq_big",
        kind: "equipment",
        category: "switchgear",
        name: "SWGR-1",
        parent: "bld_1",
        anchor: { lng: 0.0001, lat: 0.0001, elevationM: 0 },
        geometry: { kind: "point" },
        layout: { class: "switchboard", size: 2, facingDeg: 75, dimensions: { widthM: 3, depthM: 2, heightM: 2.4 }, setting: "outdoor", modelUrl: "https://models.voltra.test/swgr.glb", workingSpace },
      },
      { id: "eq_plain", kind: "equipment", category: "ups", name: "UPS-9", anchor: { lng: 0, lat: 0, elevationM: 0 }, geometry: { kind: "point" }, layout: { setting: "outdoor", size: 1.5 } },
    );
    const res = applyInteriorOperations(data, [
      { op: "place_interior_equipment", register_item_id: "eq_big", room_id: "rm_elec", tag: "SWGR-1", at: [-3, 0] },
      { op: "place_interior_equipment", register_item_id: "eq_plain", room_id: "rm_elec", tag: "UPS-9", cls: "ups", at: [-7, 4] },
    ]);
    const entities = res.data.entities as StoredEntity[];
    expect(entities.find((e) => e.id === "eq_big")!.layout).toEqual({
      class: "switchboard",
      size: 2,
      facingDeg: 75,
      dimensions: { widthM: 3, depthM: 2, heightM: 2.4 },
      setting: "outdoor",
      modelUrl: "https://models.voltra.test/swgr.glb",
      workingSpace,
      elevationM: 4.5,
    });
    expect(res.layout.placements.find((p) => p.id === "eq_big")).toMatchObject({ cls: "switchboard", envelope: { widthM: 3, depthM: 2, heightM: 2.4 }, facingDeg: 75 });

    const plain = entities.find((e) => e.id === "eq_plain")!.layout as Record<string, unknown>;
    expect(plain).toMatchObject({ size: 1.5, setting: "indoor", facingDeg: 0, elevationM: 4.5 });
    expect(plain).not.toHaveProperty("dimensions");
    expect(res.layout.placements.find((p) => p.id === "eq_plain")).toMatchObject({ cls: "ups" });
  });

  it("re-seats equipment on a level when upsert_level changes its elevation, and does nothing on a repeat", () => {
    const placed = applyInteriorOperations(roomData(), [
      { op: "place_interior_equipment", id: "eq_ups", category: "ups", room_id: "rm_elec", tag: "UPS-1", cls: "ups", at: [0, 0], base_m: 0.1 },
      { op: "place_interior_equipment", id: "eq_low", category: "ups", level_id: "lvl_1", tag: "UPS-0", cls: "ups", at: [5, 5] },
    ]);
    const before = (placed.data.entities as StoredEntity[]).find((e) => e.id === "eq_ups")!;
    expect(before.layout).toMatchObject({ elevationM: 4.6 });

    const raised = applyInteriorOperations(placed.data, [{ op: "upsert_level", id: "lvl_2", building_id: "bld_1", elevation_m: 5 }]);
    expect(raised.entitiesChanged).toBe(true);
    const entities = raised.data.entities as StoredEntity[];
    const ups = entities.find((e) => e.id === "eq_ups")!;
    expect(ups.layout).toMatchObject({ elevationM: 5.1 });
    expect(ups.anchor.elevationM).toBeCloseTo(before.anchor.elevationM + 0.5, 6);
    expect([ups.anchor.lng, ups.anchor.lat]).toEqual([before.anchor.lng, before.anchor.lat]);
    expect(entities.find((e) => e.id === "eq_low")).toEqual((placed.data.entities as StoredEntity[]).find((e) => e.id === "eq_low"));

    const again = applyInteriorOperations(raised.data, [{ op: "upsert_level", id: "lvl_2", building_id: "bld_1", elevation_m: 5 }]);
    expect(again.entitiesChanged).toBe(false);
  });

  it("does not touch data.entities for level/room/yard/route-only batches", () => {
    const res = applyInteriorOperations(seedBuildingData(), [{ op: "upsert_level", id: "lvl_1", building_id: "bld_1" }]);
    expect(res.entitiesChanged).toBe(false);
  });
});

describe("studio_mutate(tab: 'interior') and studio_inspect(view: 'interior')", () => {
  it("saves via PATCH /v2/designs/:id/layout, emits coherent deep links + presence, and exposes outlines/geo in studio_inspect", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    const { patches } = registerLayoutSectionRoute(api);
    const { server } = testServer(api, { realPresence: true });

    await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [
        { op: "upsert_building", id: "bld_main", label: "Substation House", ring: square(LNG, LAT, 20), wall_height_m: 5 },
        { op: "place_equipment", id: "eq_msb", category: "switchgear", name: "MSB-01", lng: LNG, lat: LAT },
      ],
    });

    const dry = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      dry_run: true,
      operations: [{ op: "upsert_level", id: "lvl_g", building_id: "bld_main", name: "Ground" }],
    });
    expect(dry.isError).toBe(false);
    expect(patches).toHaveLength(0);
    expect(dry.json.version).toEqual({ before: 4, after: 4 });

    const live = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      operations: [
        { op: "upsert_level", id: "lvl_g", building_id: "bld_main", name: "Ground" },
        { op: "upsert_level", id: "lvl_2", building_id: "bld_main", name: "Second", elevation_m: 4 },
        {
          op: "upsert_room",
          id: "rm_swgr",
          level_id: "lvl_2",
          name: "Switchgear Room",
          use: "electrical",
          outline: [[-8, -5], [2, -5], [2, 5], [-8, 5]],
          doors: [{ at: [-3, -5] }],
        },
        { op: "upsert_yard", id: "yard_1", name: "Equipment Yard", use: "pad", outline: [[12, -5], [20, -5], [20, 5], [12, 5]] },
        {
          op: "place_interior_equipment",
          register_item_id: "eq_msb",
          room_id: "rm_swgr",
          tag: "MSB-01",
          cls: "switchboard",
          at: [-4, 0],
          facing_deg: 0,
          volts_to_ground: 277,
          condition: 2,
        },
        {
          op: "upsert_route",
          id: "rte_main",
          kind: "conduit",
          level_id: "lvl_2",
          path: [[-4, 0, 2.5], [1, 0, 2.5]],
          from_placement_id: "eq_msb",
        },
      ],
    });
    expect(live.isError).toBe(false);
    expect(patches).toHaveLength(1);
    expect(patches[0]!.path).toBe(`/voltra-studio/v2/designs/${DESIGN}/layout`);
    expect(live.json.version).toEqual({
      before: 4,
      after: 5,
      retried: false,
      route: "PATCH /v2/designs/:id/layout",
    });
    expect(live.json.counts).toEqual({ buildings: 1, levels: 2, rooms: 1, yards: 1, placements: 1, routes: 1 });
    expect(String(live.json.studio_url)).toContain(`design=${DESIGN}`);
    expect(String(live.json.studio_url)).toContain(`project=${PROJECT}`);
    expect(String(live.json.studio_url)).toContain("building=bld_main&level=lvl_2&room=rm_swgr");
    expect(String(live.json.studio_url)).toContain("equipment=eq_msb");

    // Inspect interior view: returns geo, building/level outlines & bounds, and coherent (bld_main, lvl_2, rm_swgr) deep link!
    const inspected = await call(server, "studio_inspect", { view: "interior", design_id: DESIGN });
    await server.close();
    expect(inspected.isError).toBe(false);
    expect(inspected.json).toMatchObject({
      view: "interior",
      present: true,
      schema: LAYOUT_SCHEMA,
      counts: { buildings: 1, levels: 2, rooms: 1, yards: 1, placements: 1, routes: 1 },
    });
    expect(inspected.json.geo).toMatchObject({ trueNorthBearingDeg: 0 });
    expect(String(inspected.json.studio_url)).toContain("building=bld_main&level=lvl_2&room=rm_swgr");
    const buildings = inspected.json.buildings as { id: string; footprint: unknown[]; bounds_m: Record<string, number> }[];
    expect(buildings[0]!.footprint).toHaveLength(4);
    expect(buildings[0]!.bounds_m).toMatchObject({ min_x: expect.any(Number), max_x: expect.any(Number) });
    const levels = inspected.json.levels as { id: string; outline: unknown[]; bounds_m: Record<string, number>; studio_url: string }[];
    expect(levels[0]!.outline).toHaveLength(4);
    expect(levels[0]!.bounds_m).toMatchObject({ min_x: expect.any(Number), max_y: expect.any(Number) });
    const rooms = inspected.json.rooms as { id: string; use: string; area_m2: number; doors: number; placements: number; outline: unknown[]; studio_url: string }[];
    expect(rooms[0]).toMatchObject({ id: "rm_swgr", use: "electrical", area_m2: 100, doors: 1, placements: 1 });
    expect(rooms[0]!.outline).toHaveLength(4);
    expect(rooms[0]!.studio_url).toContain("building=bld_main&level=lvl_2&room=rm_swgr");

    const presenceReports = api.calls
      .filter((c) => c.path.endsWith("/presence"))
      .map((c) => c.body as { place?: Record<string, string>; caption?: string });
    expect(
      presenceReports.some(
        (r) => r.caption === "studio_mutate (interior)" && r.place?.building === "bld_main" && r.place?.level === "lvl_2" && r.place?.room === "rm_swgr",
      ),
    ).toBe(true);
  });

  it("refuses whole-design fallback when /v2/designs/:id/layout returns 404 route_not_found", async () => {
    const api = new MockApi();
    registerLayoutSectionRoute(api, { enabled: false });
    const { server } = testServer(api);

    const r = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      operations: [{ op: "upsert_yard", id: "y1", name: "Pad", use: "pad", outline: [[0, 0], [10, 0], [10, 10], [0, 10]] }],
    });
    expect(r.isError).toBe(true);
    expect(api.calls.filter(c => c.method === "PATCH").map(c => c.path)).toEqual([`/voltra-studio/v2/designs/${DESIGN}/layout`]);
  });

  it("retries once on 409 conflict when geo is unchanged, and aborts retry if layout.geo shifted", async () => {
    const api = new MockApi();
    let conflicted = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", (c, p) => {
      const d = api.designs.get(p.id!)!;
      const body = c.body as { expected_version: number; layout: unknown };
      if (!conflicted) {
        conflicted = true;
        d.version = 8;
        return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: 8 });
      }
      if (body.expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
      return api.patchSection("layout", c, p);
    });
    const { server } = testServer(api);

    const retried = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      operations: [{ op: "upsert_yard", id: "y1", name: "Pad", outline: [[0, 0], [5, 0], [5, 5], [0, 5]] }],
    });
    expect(retried.isError).toBe(false);
    expect(retried.json.version).toEqual({ before: 8, after: 9, retried: true, route: "PATCH /v2/designs/:id/layout" });

    // Now simulate a concurrent writer changing layout.geo on 409 -> MUST NOT retry blindly!
    let geoShifted = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", (_c, p) => {
      const d = api.designs.get(p.id!)!;
      if (!geoShifted) {
        geoShifted = true;
        d.version = 10;
        const prev = d.data.layout as Record<string, unknown>;
        d.data = { ...d.data, layout: { ...prev, geo: { originLat: 38.0, originLng: -120.0, trueNorthBearingDeg: 15 } } };
        return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: 10 });
      }
      return api.designResource(d, true);
    });
    const aborted = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      operations: [{ op: "upsert_yard", id: "y2", name: "Pad 2", outline: [[10, 0], [15, 0], [15, 5], [10, 5]] }],
    });
    expect(aborted.isError).toBe(true);
    expect(String(aborted.json.message)).toContain("expected version 9, current is 10");

    const pinned = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "interior",
      expected_version: 3,
      operations: [{ op: "upsert_yard", id: "y3", name: "Pad 3", outline: [[20, 0], [25, 0], [25, 5], [20, 5]] }],
    });
    expect(pinned.isError).toBe(true);
    expect(String(pinned.json.message)).toContain("expected version 3, current is 10");
  });

  it("returns present: false with derived geo in studio_inspect(view: 'interior') when design has no layout", async () => {
    const api = new MockApi();
    api.designs.get(DESIGN)!.data.project = { latitude: 37.5, longitude: -122.1 };
    const { server } = testServer(api);
    const r = await call(server, "studio_inspect", { view: "interior", design_id: DESIGN });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({
      view: "interior",
      present: false,
      geo: { originLat: 37.5, originLng: -122.1, trueNorthBearingDeg: 0 },
      counts: { buildings: 0, levels: 0, rooms: 0, yards: 0, placements: 0, routes: 0 },
    });
  });
});
