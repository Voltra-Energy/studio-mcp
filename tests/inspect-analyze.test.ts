import { describe, expect, it } from "vitest";
import { DESIGN, MockApi, PROJECT, SITE, envelope, square } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";
import type { StoredEntity } from "../src/studio/entities.js";
import { LAYOUT_SCHEMA } from "../src/studio/interior.js";

function designRoutes(api: MockApi): void {
  api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", () => envelope("sld", "x", { topology: { nodes: [{ id: "n1", kind: "service" }, { id: "n2", kind: "breaker", label: "CB-1" }], edges: [{ id: "e1" }] }, validations: [{ severity: "warning", code: "sld.unlabelled", message: "n1 has no label", node_id: "n1" }], pins_in_the_way: [] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/controls", () => envelope("c", "x", { controls: { devices: [{ id: "dev1", label: "PLC" }, {}], networks: [{}], signals: [], functions: [{}], allocations: [{}] }, stale: false, findings: [{ severity: "error", code: "controls.unpowered", message: "device dev2 has no supply" }], summary: { devices: 2 } }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/cabinets", () => envelope("cab", "x", { cabinets: { cabinets: [{ id: "cab:1", tag: "CP-01", kind: "control" }, { id: "cab:2", tag: "IO-01", kind: "io" }], members: [{ cabinet_id: "cab:1", device_id: "dev1" }, { cabinet_id: "cab:1", device_id: "dev2" }], feeds: [], wires: [{ id: "wire-1", note: "reserved" }] }, stale: false, findings: [] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/wiring", () => envelope("w", "x", { conductors: [{}, {}, {}], numbers: [], findings: [{ severity: "warning", message: "3 conductors unnumbered" }] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/health", () => envelope("h", "x", { grade: "B", score: 82, deductions: [{ severity: "warning", code: "health.no_arc_flash", message: "no arc flash study" }] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/duty-check", () => envelope("d", "x", { findings: [] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/controls-estimate", () => envelope("e", "x", { budgetary_price_usd: 48250, rows: [{}, {}, {}], alternates: [], unpriced_tags: ["PLC-2"] }));
  api.on("GET", "/voltra-studio/v2/designs/{id}/simulation-runs", () => ({ data: [{ id: "run1", attributes: { status: "completed", stale: true, stale_reason: "design_changed", completed_modules: ["energy"], results: { annual_kwh: 1 } } }], meta: {} }));
  api.on("POST", "/voltra-studio/v2/designs/{id}/studies:run", (c) => {
    const type = (c.body as { type: string }).type;
    return envelope(`run_${type}`, "studio.study_run", { study_type: type, status: type === "arc_flash" ? "pending" : "completed", stale: false, violations: type === "short_circuit" ? [{ severity: "error", code: "sc.duty_exceeded", message: "CB-1 interrupting rating exceeded", node_id: "n2" }] : [], violation_counts: type === "short_circuit" ? { error: 1 } : {}, converged: true });
  });
  api.on("GET", "/voltra-studio/v2/designs/{id}/studies", () => ({ data: [{ id: "r", attributes: { study_type: "load_flow", status: "completed", violations: [], violation_counts: {} } }], meta: {} }));
}

describe("studio_inspect", () => {
  it("lists workspaces, projects and sites with designs attached", async () => {
    const { server } = testServer(new MockApi());
    const ws = await call(server, "studio_inspect", { view: "workspaces" });
    expect((ws.json.organizations as { name: string }[]).map((o) => o.name)).toEqual(["Garlic Energy", "Onion Power"]);
    const pr = await call(server, "studio_inspect", { view: "projects", org: "Garlic Energy" });
    expect((pr.json.projects as { id: string }[])[0]!.id).toBe(PROJECT);
    const sites = await call(server, "studio_inspect", { view: "sites", project: "Garlic Solar" });
    const list = sites.json.sites as { id: string; designs: { name: string }[] }[];
    expect(list.find((s) => s.id === SITE)!.designs.map((d) => d.name).sort()).toEqual(["Garlic BESS Option B", "Garlic Solar Package"]);
  });

  it("handles API-key Platform quirks: org fallback, /v1/sites without project_id query, cursors.after pagination, and site_vrn design matching", async () => {
    const api = new MockApi();
    const orgId = "11111111-1111-4111-8111-111111111111";
    const otherProj = "99999999-9999-4999-8999-999999999999";
    api.on("GET", "/platform/v1/organizations", () => ({ data: [], meta: { pagination: { has_more: false } } }));
    api.on("GET", `/platform/v1/organizations/${orgId}`, () => envelope(orgId, "platform.organization", { name: "Voltra" }));
    api.on("GET", "/platform/v1/sites", (c) => {
      const qs = new URL(c.url).searchParams;
      // Real PlatformService rejects `?project_id=...` without `name` with 400.
      if (qs.get("project_id") && !qs.get("name")) {
        return new Response(JSON.stringify({ error: { code: "platform.invalid_request", message: "'project_id' and 'name' must be provided together" } }), { status: 400, headers: { "content-type": "application/json" } });
      }
      if (!qs.get("after")) {
        return {
          data: [{ id: "1", type: "platform.site", attributes: { name: "Other Project Site", organization_id: orgId, project_id: otherProj, site_vrn: "vrn:other" } }],
          meta: { pagination: { has_more: true, limit: 1, cursors: { after: "c1" } } },
        };
      }
      return {
        data: [{ id: "886", type: "platform.site", attributes: { name: "Bus Depot", organization_id: orgId, project_id: PROJECT, site_vrn: "vrn:depot-886", city: "Lancaster", state: "CA" } }],
        meta: { pagination: { has_more: false, limit: 1, cursors: { after: null } } },
      };
    });
    api.on("GET", "/voltra-studio/v1/designs", () => ({
      data: [{ id: "d-vrn", type: "studio.design", attributes: { name: "Depot Option A", organization_id: orgId, project_id: PROJECT, site_vrn: "vrn:depot-886", status: "draft" }, meta: { version: 1 } }],
      meta: {},
    }));

    const { server } = testServer(api);
    const ws = await call(server, "studio_inspect", { view: "workspaces" });
    expect(ws.isError).toBe(false);
    expect(ws.json.organizations).toEqual([{ id: orgId, name: "Voltra", studio_url: `https://studio.voltra.test/studio?org=${orgId}` }]);

    const sites = await call(server, "studio_inspect", { view: "sites", project_id: PROJECT });
    expect(sites.isError).toBe(false);
    expect(sites.json.count).toBe(1);
    expect(sites.json.sites).toEqual([
      { id: "886", name: "Bus Depot", site_vrn: "vrn:depot-886", city: "Lancaster", state: "CA", designs: [{ id: "d-vrn", name: "Depot Option A", status: "draft" }] },
    ]);
    expect(sites.json.designs_without_site).toEqual([]);
  });

  it("summarises a design with map, sld, controls and health", async () => {
    const api = new MockApi();
    designRoutes(api);
    api.designs.get(DESIGN)!.data.entities = [
      { id: "b1", kind: "building", label: "Shop", anchor: { lng: -121.57, lat: 37, elevationM: 0 }, geometry: { outerRing: square(0, 0, 0).map((_p, i) => ({ id: `b1:outer:${i}`, position: [[-0.0001, -0.0001], [0.0001, -0.0001], [0.0001, 0.0001], [-0.0001, 0.0001]][i] })), holes: [] } },
      { id: "s1", kind: "solar-array", label: "Roof", anchor: { lng: -121.57, lat: 37, elevationM: 0 }, geometry: { outerRing: [], holes: [] }, moduleCount: 120, totalCapacityKw: 74.4 },
      { id: "q1", kind: "equipment", category: "inverter", name: "INV-1", anchor: { lng: -121.57, lat: 37, elevationM: 0 }, geometry: { kind: "point" }, ratedPowerKw: 60 },
    ];
    const { server } = testServer(api);
    const r = await call(server, "studio_inspect", { view: "summary", design_id: "Garlic Solar Package" });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ design_id: DESIGN, name: "Garlic Solar Package", version: 3 });
    expect(r.json.map).toMatchObject({ entity_counts: { building: 1, "solar-array": 1, equipment: 1 }, solar: { arrays: 1, modules: 120, kwdc: 74.4 }, equipment: { count: 1, kw: 60 } });
    expect(r.json.sld).toMatchObject({ nodes: 0, validations: { warnings: 1 } });
    expect(r.json.controls).toMatchObject({ present: true, findings: { errors: 1 } });
    expect(r.json.health).toMatchObject({ grade: "B", score: 82 });
    expect((r.json.open_findings as { severity: string }[])[0]!.severity).toBe("error");
    expect(String(r.json.studio_url)).toBe(`https://studio.voltra.test/studio?org=11111111-1111-4111-8111-111111111111&project=${PROJECT}&design=${DESIGN}`);
  });

  it("returns patch targets from stored controls and cabinets", async () => {
    const api = new MockApi();
    designRoutes(api);
    const { server } = testServer(api);
    const controls = await call(server, "studio_inspect", { view: "controls", design_id: DESIGN });
    expect(controls.json.records).toMatchObject({ devices: [{ id: "dev1", label: "PLC" }, {}] });
    const cabinet = await call(server, "studio_inspect", { view: "cabinet", design_id: DESIGN });
    expect(cabinet.json.wire_list).toMatchObject([{ id: "wire-1", note: "reserved" }]);
  });

  it("opens the only cabinet on the requested surface, including members and presence", async () => {
    const api = new MockApi();
    api.presenceStatus = 204;
    const members = [{ cabinet_id: "cab:1", device_id: "dev1" }, { cabinet_id: "cab:1", device_id: "dev2" }];
    const cabinets = { cabinets: [{ id: "cab:1", tag: "CP-01" }], members };
    api.on("GET", "/voltra-studio/v2/designs/{id}/cabinets", () => envelope("cab", "x", { cabinets }));
    const { server } = testServer(api, { realPresence: true });
    const r = await call(server, "studio_inspect", { view: "cabinet", design_id: DESIGN, surface: "door", limit: 1 });
    await server.close();
    expect(r.json).toMatchObject({
      cabinets: [{ id: "cab:1", tag: "CP-01", members: 2 }],
      members: [members[0]],
      studio_url: expect.stringContaining("cabinet=cab%3A1&surface=door"),
    });
    expect(api.calls.find(c => c.path.endsWith("/presence"))?.body).toMatchObject({
      status: "working", target_id: "cab:1", place: { cabinet: "cab:1", surface: "door" },
    });
  });

  it("keeps a multi-cabinet overview even when the limit shows just one cabinet", async () => {
    const api = new MockApi();
    designRoutes(api);
    const { server } = testServer(api);
    const r = await call(server, "studio_inspect", { view: "cabinet", design_id: DESIGN, surface: "door", limit: 1 });
    expect(r.json.cabinets).toHaveLength(1);
    expect(r.json).not.toHaveProperty("members");
    expect(r.json.studio_url).not.toMatch(/(?:cabinet|surface)=/);
  });

  it("inspects sld, controls, cabinet (one by tag), estimate and findings", async () => {
    const api = new MockApi();
    designRoutes(api);
    api.designs.get(DESIGN)!.data.cabinets = { cabinets: [{ id: "cab:1", tag: "CP-01" }, { id: "cab:2", tag: "IO-01" }] };
    const { server } = testServer(api);
    const sld = await call(server, "studio_inspect", { view: "sld", design_id: DESIGN });
    expect(sld.json).toMatchObject({ nodes: 2, edges: 1, node_kinds: { service: 1, breaker: 1 }, validations: { warnings: 1 } });
    expect(String(sld.json.studio_url)).toContain("context=sld&mode=diagram");

    const controls = await call(server, "studio_inspect", { view: "controls", design_id: DESIGN });
    expect(controls.json).toMatchObject({ counts: { devices: 2, networks: 1, functions: 1, allocations: 1 }, findings: { errors: 1 } });

    const cab = await call(server, "studio_inspect", { view: "cabinet", design_id: DESIGN, cabinet: "CP-01" });
    expect(cab.json.cabinets).toEqual([{ id: "cab:1", tag: "CP-01", label: undefined, kind: "control", members: 2 }]);
    expect(String(cab.json.studio_url)).toContain("mode=controls-cabinet");
    expect(String(cab.json.studio_url)).toContain("cabinet=cab%3A1");

    const est = await call(server, "studio_inspect", { view: "estimate", design_id: DESIGN });
    expect(est.json).toMatchObject({ budgetary_price_usd: 48250, rows: 3, unpriced_tags: ["PLC-2"] });
    expect(String(est.json.studio_url)).toContain("context=controls");
    expect(String(est.json.studio_url)).toContain("panel=deliver&subtab=estimate");
    expect(String(est.json.studio_url)).not.toContain("controls-estimate");

    const findings = await call(server, "studio_inspect", { view: "findings", design_id: DESIGN });
    expect(findings.json.totals).toEqual({ errors: 1, warnings: 3, info: 0 });
    expect(findings.json.by_source).toMatchObject({ sld: { warnings: 1 }, controls: { errors: 1 }, wiring: { warnings: 1 }, health: { warnings: 1 } });
    expect(String(findings.json.studio_url)).toContain("panel=analyze");
  });

  it("asks for a design on design views and reports missing ones", async () => {
    const { server } = testServer(new MockApi());
    const r = await call(server, "studio_inspect", { view: "summary" });
    expect(r.isError).toBe(true);
    expect(String(r.json.message)).toContain("needs design_id");
    const missing = await call(server, "studio_inspect", { view: "summary", design_id: "99999999-9999-4999-8999-999999999999" });
    expect(missing.isError).toBe(true);
    expect(missing.json).toMatchObject({ status: 404 });
  });
});

describe("studio_analyze", () => {
  it("runs the default checks and aggregates pass/warn/error with top findings", async () => {
    const api = new MockApi();
    designRoutes(api);
    const { server } = testServer(api);
    const r = await call(server, "studio_analyze", { design: "Garlic Solar Package" });
    expect(r.isError).toBe(false);
    const checks = Object.fromEntries((r.json.checks as { check: string; status: string; errors: number; top?: { message: string }[] }[]).map((c) => [c.check, c]));
    expect(checks.sld_validate).toMatchObject({ status: "warn" });
    expect(checks.load_flow).toMatchObject({ status: "pass", errors: 0 });
    expect(checks.short_circuit).toMatchObject({ status: "error", errors: 1 });
    expect(checks.short_circuit!.top![0]!.message).toContain("CB-1");
    expect(checks.controls_check).toMatchObject({ status: "error" });
    expect(checks.cabinet_check).toMatchObject({ status: "pass" });
    expect(checks.health).toMatchObject({ status: "warn" });
    expect(r.json.overall).toBe("error");
    expect(r.json.totals).toMatchObject({ error: 2, errors: 2 });
    expect(String(r.json.studio_url)).toContain("panel=analyze");
    const runs = api.calls.filter((c) => c.path.endsWith("/studies:run")).map((c) => (c.body as { type: string }).type).sort();
    expect(runs).toEqual(["load_flow", "short_circuit"]);
  });

  it("reports pending async studies and skipped energy sim details", async () => {
    const api = new MockApi();
    designRoutes(api);
    const { server } = testServer(api);
    const r = await call(server, "studio_analyze", { design_id: DESIGN, checks: ["arc_flash", "energy_sim", "wiring_check"] });
    const checks = Object.fromEntries((r.json.checks as { check: string; status: string }[]).map((c) => [c.check, c]));
    expect(checks.arc_flash!.status).toBe("pending");
    expect(checks.energy_sim).toMatchObject({ status: "warn", detail: { stale: true, stale_reason: "design_changed" } });
    expect(checks.wiring_check).toMatchObject({ status: "warn" });
    expect(r.json.overall).toBe("warn");
    const arc = api.calls.find((c) => c.path.endsWith("/studies:run"))!;
    expect(arc.body).toMatchObject({ type: "arc_flash", async: true });
  });

  it("does not run studies in --read-only; it summarises the stored run", async () => {
    const api = new MockApi();
    designRoutes(api);
    const { server } = testServer(api, { readOnly: true });
    const r = await call(server, "studio_analyze", { design_id: DESIGN, checks: ["load_flow", "short_circuit"] });
    expect(r.isError).toBe(false);
    const checks = Object.fromEntries((r.json.checks as { check: string; status: string; note?: string }[]).map((c) => [c.check, c]));
    expect(checks.load_flow).toMatchObject({ status: "pass", note: expect.stringContaining("read-only") });
    expect(checks.short_circuit).toMatchObject({ status: "skipped" });
    expect(api.calls.some((c) => c.path.endsWith("/studies:run"))).toBe(false);
  });
});

it("preserves typed SLD node, edge and finding destinations and violation details", async () => {
  const api = new MockApi();
  const validations = [
    { id: "f1", affectedNodeIds: ["n1", "n2"], affectedEdgeIds: ["e1"], label: "Trip", detail: "Check trip" },
    { id: "f2", affectedEdgeIds: ["e2"] }, { id: "f3" },
  ];
  api.on("GET", "/voltra-studio/v2/designs/{id}/single-line-diagram", () => envelope("sld", "x", { validations }));
  const r = await call(testServer(api).server, "studio_inspect", { view: "sld", design_id: DESIGN });
  expect(r.json.top_findings).toMatchObject([
    { ...validations[0], target: { kind: "node", id: "n1" }, studio_url: expect.stringContaining("node=n1") },
    { target: { kind: "edge", id: "e2" }, studio_url: expect.stringContaining("edge=e2") },
    { target: { kind: "finding", id: "f3" }, studio_url: expect.stringContaining("finding=f3") },
  ]);
});

describe("studio_inspect equipment placement detail", () => {
  it("map view: lists each equipment item's layout fields and SLD node, and every physical SLD node with no placed equipment", async () => {
    const api = new MockApi();
    const design = api.designs.get(DESIGN)!;
    const entities: StoredEntity[] = [
      { id: "bld_1", kind: "building", anchor: { lng: -121.57, lat: 37, elevationM: 0 }, geometry: { outerRing: [], holes: [] } },
      {
        id: "eq_swbd", kind: "equipment", parent: "bld_1", category: "switchgear", name: "SWBD-1", catalogId: "cat_swbd",
        anchor: { lng: 0.0001, lat: -0.0001, elevationM: 4.6 }, geometry: { kind: "point" },
        layout: { class: "switchboard", setting: "indoor", facingDeg: 90, dimensions: { widthM: 1.6, depthM: 0.9, heightM: 2.3 }, elevationM: 4.6 },
      },
      { id: "eq_bess", kind: "equipment", category: "battery", name: "BESS-1", catalogId: "", anchor: { lng: 0, lat: 0, elevationM: 0 }, geometry: { kind: "point" } },
    ];
    design.data = {
      ...design.data,
      entities,
      topologies: {
        topo_default: {
          id: "topo_default",
          nodes: [
            { id: "n_swbd", type: "switchboard", label: "SWBD-1", equipment_id: "eq_swbd" },
            { id: "n_bess", type: "battery", label: "BESS-1", equipment_id: "eq_bess" },
            { id: "n_inv", type: "battery_inverter", tag: "PCS-1", equipment_id: "eq_gone" },
            { id: "n_ev", type: "ev-charger", label: "EVSE-1", equipment_id: null },
            { id: "n_bus", type: "bus", label: "BUS-1" },
            { id: "n_cb", type: "breaker", label: "CB-1" },
            { id: "n_rcl", type: "recloser", label: "R-1" },
            { id: "n_pm", type: "power_meter", label: "PM-1" },
            { id: "n_hvac", type: "hvac", label: "RTU-1" },
            { id: "n_vfd", type: "vfd", label: "VFD-1" },
          ],
          edges: [],
        },
      },
      active_topology_id: "topo_default",
    };
    const r = await call(testServer(api).server, "studio_inspect", { view: "map", design_id: DESIGN });
    expect(r.isError).toBe(false);
    const rows = r.json.entities as Record<string, unknown>[];
    expect(rows.find((e) => e.id === "eq_swbd")).toMatchObject({
      kind: "equipment", parent: "bld_1", category: "switchgear", catalog_id: "cat_swbd", sld_node_id: "n_swbd",
      facing_deg: 90, setting: "indoor", elevation_m: 4.6, dimensions: { widthM: 1.6, depthM: 0.9, heightM: 2.3 },
    });
    expect(rows.find((e) => e.id === "eq_swbd")).not.toHaveProperty("unplaced");
    expect(rows.find((e) => e.id === "eq_bess")).toMatchObject({ sld_node_id: "n_bess", unplaced: true });
    expect(rows.find((e) => e.id === "eq_bess")).not.toHaveProperty("catalog_id");
    expect(rows.find((e) => e.id === "bld_1")).not.toHaveProperty("sld_node_id");
    expect(r.json.unplaced_sld_equipment).toEqual([
      { node_id: "n_bess", kind: "battery", label: "BESS-1", equipment_id: "eq_bess" },
      { node_id: "n_inv", kind: "battery_inverter", label: "PCS-1", equipment_id: "eq_gone" },
      { node_id: "n_ev", kind: "ev_charger", label: "EVSE-1" },
      { node_id: "n_hvac", kind: "hvac", label: "RTU-1" },
      { node_id: "n_vfd", kind: "vfd", label: "VFD-1" },
    ]);
    expect(String(r.json.unplaced_sld_hint)).toContain("place_interior_equipment {register_item_id: equipment_id}");
  });

  it("map view: an empty unplaced list and no hint when every physical node stands on the map", async () => {
    const r = await call(testServer(new MockApi()).server, "studio_inspect", { view: "map", design_id: DESIGN });
    expect(r.json.unplaced_sld_equipment).toEqual([]);
    expect(r.json).not.toHaveProperty("unplaced_sld_hint");
  });

  it("interior view: lists the equipment in each room with facing, dimensions and elevation above grade", async () => {
    const api = new MockApi();
    const design = api.designs.get(DESIGN)!;
    const outline = [[0, 0], [10, 0], [10, 8], [0, 8]];
    design.data = {
      ...design.data,
      layout: {
        schema: LAYOUT_SCHEMA, siteId: "s1", geo: { originLat: 37, originLng: -121.57, trueNorthBearingDeg: 0 }, buildings: [], yards: [], routes: [],
        levels: [{ id: "lvl_2", buildingId: "bld_1", name: "L2", elevationM: 4.5, heightM: 4, outline, provenance: { kind: "imported", source: "t" } }],
        rooms: [{ id: "rm_elec", levelId: "lvl_2", name: "Electrical", use: "electrical", outline, doors: [], provenance: { kind: "imported", source: "t" } }],
        placements: [
          { id: "eq_swbd", registerItemId: "eq_swbd", sldNodeId: "n_swbd", tag: "SWBD-1", levelId: "lvl_2", roomId: "rm_elec", cls: "switchboard", envelope: { widthM: 1.6, depthM: 0.9, heightM: 2.3 }, at: [3, 3], baseM: 0.1, facingDeg: 90, module: { generatorId: "box", params: {} }, electrical: null },
        ],
      },
    };
    const r = await call(testServer(api).server, "studio_inspect", { view: "interior", design_id: DESIGN });
    const detail = { id: "eq_swbd", tag: "SWBD-1", cls: "switchboard", room_id: "rm_elec", facing_deg: 90, dimensions: { widthM: 1.6, depthM: 0.9, heightM: 2.3 }, elevation_m: 4.6 };
    expect((r.json.rooms as { equipment: unknown[] }[])[0]!.equipment).toEqual([detail]);
    expect((r.json.placements as { items: unknown[] }).items[0]).toMatchObject({ ...detail, register_item_id: "eq_swbd", level_id: "lvl_2", at: [3, 3] });
  });
});
