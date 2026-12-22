import { describe, expect, it } from "vitest";
import { DESIGN, MockApi, ORG, PROJECT, envelope, error, square } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";
import { applyMapOperations, worldAnchor, type StoredEntity } from "../src/studio/entities.js";
import { applyInteriorOperations, geoToSitePlan } from "../src/studio/interior.js";

const LNG = -121.57;
const LAT = 37.0;

function sldRoutes(api: MockApi): { patches: unknown[]; generates: unknown[] } {
  const patches: unknown[] = [];
  const generates: unknown[] = [];
  const attrs = (persisted: boolean) => ({ persisted, topology: { nodes: [{ id: "n1" }, { id: "n2" }], edges: [{ id: "e1" }] }, validations: [{ severity: "warning", code: "sld.unlabelled", message: "node n2 has no label" }], pins_in_the_way: [], design_facts: {}, control_power: null });
  api.on("GET", `/voltra-studio/v2/designs/{id}/single-line-diagram`, () => envelope("sld", "studio.single_line_diagram", attrs(true)));
  api.on("PATCH", `/voltra-studio/v2/designs/{id}/single-line-diagram`, (c, p) => {
    const d = api.designs.get(p.id!)!;
    const body = c.body as { expected_version: number };
    if (body.expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "Design was modified by another session", { current_version: d.version });
    patches.push(c.body);
    d.version += 1;
    return envelope("sld", "studio.single_line_diagram", attrs(true), { version: api.designs.get(DESIGN)!.version });
  });
  api.on("POST", `/voltra-studio/v2/designs/{id}/single-line-diagram:validate`, (c) => {
    patches.push({ validate: c.body });
    return envelope("sld", "studio.single_line_diagram_validation", { design_facts: {}, validations: [{ severity: "error", code: "sld.dangling", message: "edge e9 points nowhere" }] });
  });
  api.on("POST", `/voltra-studio/v2/designs/{id}/single-line-diagram:generate`, (c, p) => {
    generates.push(c.body);
    api.designs.get(p.id!)!.version += 1;
    return envelope("sld", "studio.single_line_diagram", attrs(true), { version: api.designs.get(DESIGN)!.version });
  });
  api.on("POST", `/voltra-studio/v2/designs/{id}/single-line-diagram:tidy`, (c, p) => {
    const d = api.designs.get(p.id!)!;
    if ((c.body as { expected_version: number }).expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
    d.version += 1;
    return envelope("sld", "studio.single_line_diagram", attrs(true), { version: api.designs.get(DESIGN)!.version });
  });
  api.on("POST", `/voltra-studio/v2/designs/{id}/single-line-diagram:sync-control-power`, (c, p) => {
    const d = api.designs.get(p.id!)!;
    const persisted = !(c.body as { dry_run: boolean }).dry_run;
    if (persisted) d.version++;
    return envelope("sld", "studio.single_line_diagram", { ...attrs(persisted), control_power: { drawn: 3 } }, { version: d.version });
  });
  api.on("POST", `/voltra-studio/v2/designs/{id}/single-line-diagram:fit-parts`, (c, p) => {
    const { node_id, device_ids } = c.body as { node_id: string; device_ids: string[] };
    return envelope("sld", "studio.single_line_diagram_fit_parts", {
      topology_id: "topo_default", node_id, parts: device_ids.map(device_id => ({ device_id, fits: true, checks: [] })),
    }, { version: api.designs.get(p.id!)!.version });
  });
  return { patches, generates };
}

const ENTITIES_ROUTE = `/voltra-studio/v2/designs/${DESIGN}/entities`;

describe("studio_mutate map", () => {
  it("dry-runs a boundary + building + solar array without saving", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const r = await call(server, "studio_mutate", {
      design: "Garlic Solar Package",
      tab: "map",
      dry_run: true,
      operations: [
        { op: "upsert_site_boundary", ring: square(LNG, LAT, 200) },
        { op: "upsert_building", label: "Warehouse", id: "b1", ring: square(LNG, LAT, 40), wall_height_m: 9 },
        { op: "upsert_solar_array", label: "Roof A", parent_id: "b1", parent_face_id: "b1:block-0", ring: square(LNG, LAT, 40), placement: "roof", tilt_deg: 10, row_spacing_m: 1 },
      ],
    });
    expect(r.isError).toBe(false);
    const changes = r.json.changes as Record<string, unknown>[];
    expect(changes.map((c) => c.kind)).toEqual(["site-boundary", "building", "solar-array"]);
    expect(changes[2]!.modules).toBeGreaterThan(200);
    expect(changes[2]!.kwdc).toBeGreaterThan(100);
    expect(r.json.entities_after).toBe(4);
    expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(api.designs.get(DESIGN)!.data.entities).toEqual([]);
    expect(String(r.json.studio_url)).toContain("context=map");
    expect(String(r.json.studio_url)).toContain(`design=${DESIGN}`);
    expect(String(r.json.studio_url)).toContain(`project=${PROJECT}`);
  });

  const MAP_OPS = [
    { op: "upsert_building", id: "bld_fixed", label: "Shop", ring: square(LNG, LAT, 30) },
    { op: "place_equipment", category: "solar_inverter", name: "INV-01", lng: LNG, lat: LAT, rated_power_kw: 125 },
  ];

  it("edits map labels without resending geometry or calculating new solar panels", async () => {
    const api = new MockApi();
    const original = { id: "pv", kind: "solar-array", label: "Old", geometry: { custom: true }, moduleCount: 32 };
    api.designs.get(DESIGN)!.data.entities = [{ ...original }];
    const { server } = testServer(api);
    const args = { design_id: DESIGN, tab: "map", expected_version: 3 };
    const op = { op: "patch", id: "pv", label: "Carport" };
    for (const operations of [[op, op], [{ ...op, id: "missing" }], [{ ...op, ring: [] }]]) {
      expect((await call(server, "studio_mutate", { ...args, operations })).isError).toBe(true);
    }
    expect((await call(server, "studio_mutate", { ...args, operations: [op] })).isError).toBe(false);
    expect(api.sectionPatches).toEqual([{ section: "entities", body: { expected_version: 3,
      edits: [{ collection: "entities", id: "pv", set: { label: "Carport" } }] } }]);
    expect(api.designs.get(DESIGN)!.data.entities).toEqual([{ ...original, label: "Carport" }]);
  });

  it("saves the entities section through PATCH /v2/designs/:id/entities with expected_version", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: MAP_OPS });
    expect(r.isError).toBe(false);
    expect(r.json.version).toEqual({ before: 3, after: 4, retried: false, route: "PATCH /v2/designs/:id/entities" });
    const patches = api.calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.path)).toEqual([ENTITIES_ROUTE]);
    const body = patches[0]!.body as { expected_version: number; edits: unknown[]; data?: unknown };
    expect(body.expected_version).toBe(3);
    expect(body.data).toBeUndefined();
    expect(Object.keys(body).sort()).toEqual(["edits", "expected_version"]);
    const saved = api.designs.get(DESIGN)!.data as { entities: { id: string; kind: string; parent?: string; geometry: { outerRing?: { id: string; position: number[] }[] }; anchor: { lng: number } }[] };
    expect(saved.entities.map((e) => e.kind)).toEqual(["building", "block", "equipment"]);
    expect(saved.entities[0]!.id).toBe("bld_fixed");
    expect(saved.entities[1]!.id).toBe("bld_fixed:block-0");
    expect(saved.entities[1]!.parent).toBe("bld_fixed");
    expect(saved.entities[0]!.geometry.outerRing![0]!.id).toBe("bld_fixed:outer:0");
    expect(Math.abs(saved.entities[0]!.geometry.outerRing![0]!.position[0]!)).toBeLessThan(0.001);
    expect(String(r.json.studio_url)).toContain("entity=bld_fixed");
    expect(String(r.json.studio_url)).not.toContain("equipment=");
  });

  it("fails closed without replacing the document when the section route is missing", async () => {
    const api = new MockApi();
    api.sectionRoutes = false;
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: MAP_OPS });
    expect(r.isError).toBe(true);
    expect(api.calls.filter(c => c.method === "PATCH").map(c => c.path)).toEqual([ENTITIES_ROUTE]);
    expect(api.designs.get(DESIGN)!.version).toBe(3);
  });

  it("rejects an invalid ring before touching the design", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "upsert_building", ring: [[0, 0], [0.001, 0.001], [0.001, 0], [0, 0.001]] }] });
    expect(r.isError).toBe(true);
    expect(String(r.json.message)).toContain("crosses itself");
    expect(api.calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("retries once on a version conflict, re-applying the operations to the reloaded design", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const theirs = { id: "other_1", kind: "keepout", label: "Theirs", anchor: { lng: LNG, lat: LAT, elevationM: 0 }, geometry: { outerRing: [], holes: [] } };
    let bumped = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/entities", (c, p) => {
      const d = api.designs.get(p.id!)!;
      const body = c.body as { expected_version: number; entities: { id: string }[] };
      if (!bumped) {
        bumped = true;
        d.version = 7;
        d.data = { ...d.data, entities: [theirs] };
        return error(409, "conflict_error", "studio.version_conflict", "Design was modified by another session", { current_version: 7 });
      }
      if (body.expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
      return api.patchSection("entities", c, p);
    });
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "upsert_keepout", id: "mine_1", ring: square(LNG, LAT, 5) }] });
    expect(r.isError).toBe(false);
    expect(r.json.version).toEqual({ before: 7, after: 8, retried: true, route: "PATCH /v2/designs/:id/entities" });
    const saved = api.designs.get(DESIGN)!.data as { entities: { id: string }[] };
    expect(saved.entities.map((e) => e.id)).toEqual(["other_1", "mine_1"]);
    expect((r.json.changes as { id: string }[]).map((c) => c.id)).toEqual(["mine_1"]);

    const pinned = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", expected_version: 2, operations: [{ op: "upsert_keepout", ring: square(LNG, LAT, 5) }] });
    expect(pinned.isError).toBe(true);
    expect(String(pinned.json.message)).toContain("expected version 2, current is 8");
  });

  it("does not replace a keepout created concurrently with the same id", async () => {
    const api = new MockApi();
    const theirs = { id: "same", kind: "keepout", label: "Supervisor", anchor: { lng: LNG, lat: LAT, elevationM: 0 }, geometry: { outerRing: [], holes: [] } };
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/entities", () => {
      const d = api.designs.get(DESIGN)!;
      d.version = 4;
      d.data = { ...d.data, entities: [theirs] };
      return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: 4 });
    });
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "map",
      operations: [{ op: "upsert_keepout", id: "same", ring: square(LNG, LAT, 5) }] });
    expect(r.isError).toBe(true);
    expect(api.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
  });

  it("deletes an entity and its children", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "upsert_building", id: "b1", ring: square(LNG, LAT, 30) }] });
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "delete_entity", id: "b1" }] });
    expect((r.json.changes as Record<string, unknown>[])[0]).toMatchObject({ action: "deleted", children_deleted: 1 });
    expect((api.designs.get(DESIGN)!.data as { entities: unknown[] }).entities).toEqual([]);
  });

  it("normalizes equipment category aliases and warns on coordinates > 2 km from design.data.project", async () => {
    const api = new MockApi();
    api.designs.get(DESIGN)!.data.project = { name: "Garlic Solar", latitude: LAT, longitude: LNG };
    const { server } = testServer(api);
    const farLat = LAT + 0.05; // ~5.56 km north
    const r = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      dry_run: true,
      operations: [
        { op: "upsert_building", id: "b1", ring: square(LNG, farLat, 30), wall_height_m: 10 },
        { op: "upsert_solar_array", id: "pv1", parent_id: "b1", ring: square(LNG, farLat, 25) },
        { op: "place_equipment", id: "eq1", category: "switchboard", name: "MSB-1", lng: LNG, lat: farLat },
      ],
    });
    expect(r.isError).toBe(false);
    const changes = r.json.changes as { id: string; warnings?: string[] }[];
    expect(changes[0]!.warnings?.some((w) => /5\.\d km/.test(w))).toBe(true);
    expect(changes[1]!.warnings?.some((w) => /5\.\d km/.test(w))).toBe(true);
    expect(changes[2]!.warnings?.some((w) => /normalized category 'switchboard' to 'switchgear'/.test(w))).toBe(true);
    expect(changes[2]!.warnings?.some((w) => /5\.\d km/.test(w))).toBe(true);
  });
});

describe("studio_mutate sld", () => {
  it("validates a patch on dry_run and applies it live with the design version", async () => {
    const api = new MockApi();
    const { patches } = sldRoutes(api);
    const { server } = testServer(api);
    const dry = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", dry_run: true, operations: [{ op: "patch", node_additions: [{ id: "n9", type: "circuit_breaker" }] }] });
    expect(dry.isError).toBe(false);
    expect((dry.json.applied as Record<string, unknown>[])[0]).toMatchObject({ op: "patch", dry_run: true, validation_errors: 1 });
    expect(patches[0]).toHaveProperty("validate");

    const live = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", operations: [{ op: "patch", node_additions: [{ id: "n9", type: "circuit_breaker" }] }, { op: "tidy", unpin_all: true }] });
    expect(live.isError).toBe(false);
    expect(patches[1]).toMatchObject({ expected_version: 3, author: "ai", node_additions: [{ id: "n9" }] });
    expect(live.json.version).toEqual({ before: 3, after: 5 });
    expect(String(live.json.studio_url)).toContain("context=sld");
    expect(String(live.json.studio_url)).toContain("node=n9");
  });

  it("does not call generate on dry_run and passes replace_hand_edits live", async () => {
    const api = new MockApi();
    const { generates } = sldRoutes(api);
    const { server } = testServer(api);
    const dry = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", dry_run: true, operations: [{ op: "generate" }] });
    expect((dry.json.applied as Record<string, unknown>[])[0]).toMatchObject({ would_call: expect.stringContaining(":generate") });
    expect(generates).toHaveLength(0);
    const unpinned = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", operations: [{ op: "tidy" }, { op: "generate" }] });
    expect(unpinned.json).toMatchObject({ error: "invalid_params" });
    expect(api.calls.some(c => c.path.endsWith(":tidy"))).toBe(false);
    expect(generates).toHaveLength(0);
    await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", expected_version: 3, operations: [{ op: "generate", replace_hand_edits: true, service: { amps: 800 } }, { op: "sync_control_power" }] });
    expect(generates[0]).toEqual({ expected_version: 3, replace_hand_edits: true, service: { amps: 800 } });
  });

  it("changes service voltage through validate and patch without rebuilding the SLD", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const args = { design_id: DESIGN, tab: "sld", expected_version: 3, operations: [{ op: "patch", service_voltage_v: 12470 }] };
    const { generates, patches } = sldRoutes(api);
    // Older services could silently ignore an unknown field. Verify the preview before saving.
    const unsupported = await call(server, "studio_mutate", args);
    expect(unsupported.isError).toBe(true);
    expect(api.calls.some(c => c.method === "PATCH")).toBe(false);
    const topology = { service: { voltage_v: 12470, phases: 3 }, nodes: [{ id: "n1" }], edges: [] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/single-line-diagram:validate",
      () => envelope("sld", "studio.single_line_diagram_validation", { topology, persisted: false }));
    const dry = await call(server, "studio_mutate", { ...args, dry_run: true });
    expect(dry.json.applied).toMatchObject([{ service_voltage_v: 12470, dry_run: true }]);
    expect(api.calls.some(c => c.method === "PATCH")).toBe(false);
    expect((await call(server, "studio_mutate", args)).isError).toBe(false);
    expect(patches.at(-1)).toEqual({ expected_version: 3, author: "ai", service_voltage_v: 12470 });
    expect(generates).toHaveLength(0);
  });

  it("pins generation after a patch to the version returned by the patch", async () => {
    const api = new MockApi();
    const { generates } = sldRoutes(api);
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN, tab: "sld", expected_version: 3,
      operations: [{ op: "patch", node_updates: [{ id: "n1", label: "Main" }] }, { op: "generate" }],
    });
    expect(r.isError).toBe(false);
    expect(generates).toEqual([{ expected_version: 4, replace_hand_edits: false }]);
  });

  it("does not replay a node update over a supervisor's edit", async () => {
    const api = new MockApi();
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/single-line-diagram", () =>
      error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: 4 }));
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN, tab: "sld", operations: [{ op: "patch", node_updates: [{ id: "n1", label: "Main" }] }],
    });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ status: 409, error: "studio.version_conflict", expected_version: 3, current_version: 4 });
    expect(api.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
  });

  it("reports the committed patch and stops at the first conflict in a batch", async () => {
    const api = new MockApi();
    sldRoutes(api);
    api.on("POST", "/voltra-studio/v2/designs/{id}/single-line-diagram:tidy", () =>
      error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: 5 }));
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN, tab: "sld",
      operations: [{ op: "patch", node_updates: [{ id: "n1", label: "Main" }] }, { op: "tidy" }, { op: "sync_control_power" }],
    });
    expect(r.json).toMatchObject({
      error: "studio.version_conflict", expected_version: 4, current_version: 5,
      partial_commit: true, last_committed_version: 4, failed_index: 1, failed_op: "tidy",
      applied: [{ op: "patch", version_after: 4 }],
    });
    expect(api.calls.filter(c => c.path.endsWith(":tidy"))).toHaveLength(1);
    expect(api.calls.some(c => c.path.endsWith(":sync-control-power"))).toBe(false);
  });

  it("tracks the version across a pinned multi-op batch without advancing it for fit_parts", async () => {
    const api = new MockApi();
    const { patches } = sldRoutes(api);
    const { server } = testServer(api);
    const pinned = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", expected_version: 3, operations: [{ op: "patch", node_additions: [{ id: "n9", type: "circuit_breaker" }] }, { op: "tidy" }] });
    expect(pinned.isError).toBe(false);
    expect(patches[0]).toMatchObject({ expected_version: 3 });
    const tidy = api.calls.find((c) => c.path.endsWith(":tidy"))!;
    expect((tidy.body as { expected_version: number }).expected_version).toBe(4);
    expect(pinned.json.version).toEqual({ before: 3, after: 5 });

    const stale = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", expected_version: 3, operations: [{ op: "tidy" }] });
    expect(stale.isError).toBe(true);
    expect(String(stale.json.message)).toContain("expected version 3, current is 5");

    const fitted = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", operations: [{ op: "fit_parts", node_id: "n9", device_ids: ["dev_1"] }, { op: "tidy" }] });
    expect(fitted.isError).toBe(false);
    const tidies = api.calls.filter((c) => c.path.endsWith(":tidy"));
    expect((tidies[tidies.length - 1]!.body as { expected_version: number }).expected_version).toBe(5);
    expect(fitted.json.version).toEqual({ before: 5, after: 6 });
  });

  it("stops a stale tidy instead of applying it to the next writer’s version", async () => {
    const api = new MockApi();
    sldRoutes(api);
    const { server } = testServer(api);
    api.designs.get(DESIGN)!.version = 3;
    const first = api.calls.length;
    api.on("GET", "/voltra-studio/v1/designs/{id}", (_c, p) => {
      const d = api.designs.get(p.id!)!;
      if (api.calls.length === first + 1) return { ...api.designResource({ ...d, version: 2 }, true) };
      return api.designResource(d, true);
    });
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", operations: [{ op: "tidy" }] });
    expect(r.isError).toBe(true);
    expect(r.json.message).toContain("expected version 2, current is 3");
    expect(api.calls.filter(c => c.path.endsWith(":tidy"))).toHaveLength(1);
    expect(api.designs.get(DESIGN)!.version).toBe(3);
  });
});

const proposals = {
  controls: { schema: "studio.controls/2", topology_id: "t1", basis: {}, settings: {}, power: {},
    devices: [], networks: [], memberships: [], signals: [], functions: [], allocations: [] },
  cabinets: { schema: "studio.cabinets/1", basis: {}, settings: {}, cabinets: [], panels: [], feeds: [], members: [], circuits: [] },
};

describe("studio_mutate controls", () => {
  it("preserves omitted settings when previewing generated controls", async () => {
    const api = new MockApi();
    const held = { battery_backed_supply: true, requirements: { load_shed: "required", alarms: "auto" } };
    api.designs.get(DESIGN)!.data.controls = { ...proposals.controls, settings: held };
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls:generate", () =>
      envelope("id", "proposal", { controls: proposals.controls }));
    const result = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "controls",
      operations: [{ op: "generate", settings: { requirements: { alarms: "required" } } }] });
    expect(api.calls.find(c => c.method === "POST")?.body).toEqual({
      settings: { ...held, requirements: { load_shed: "required", alarms: "required" } },
    });
    expect(result.json.applied).toMatchObject([{ op: "generate", proposal_only: true }]);
    expect(api.sectionPatches).toEqual([]);
  });

  it.each(["generate", "cabinets_generate"])("previews %s by default and requires a pin to persist", async op => {
    const api = new MockApi();
    const section = op === "generate" ? "controls" : "cabinets";
    api.on("POST", "/voltra-studio/v2/designs/{id}/" + section + ":generate",
      () => envelope("id", "proposal", { [section]: {}, changes: [{ kind: "removed", id: "manual" }] }));
    const { server } = testServer(api);
    const args = { design_id: DESIGN, tab: "controls" };
    const result = await call(server, "studio_mutate", { ...args, operations: [{ op }] });
    expect(result.json.applied).toMatchObject([{ proposal_only: true, change_preview: [{ id: "manual" }] }]);
    const live = await call(server, "studio_mutate", { ...args, operations: [{ op, persist: true }] });
    expect(live.json).toMatchObject({ error: "invalid_params" });
    expect(api.sectionPatches).toEqual([]);
  });

  it("stops after a write without a confirmed version and rejects malformed replacements", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const args = { design_id: DESIGN, tab: "controls", expected_version: 3 };
    const generate = { op: "generate", persist: true };
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls:generate", () => envelope("id", "proposal", { controls: {} }));
    expect((await call(server, "studio_mutate", { ...args, operations: [generate] })).isError).toBe(true);
    expect(api.sectionPatches).toHaveLength(0);

    api.designs.get(DESIGN)!.data.controls = { devices: [{ id: "a" }, { id: "b" }] };
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/controls", () => envelope("id", "design", {}));
    const operations = ["a", "b"].map(id => ({ op: "patch", section: "controls", edits: [{ collection: "devices", id, label: "Main" }] }));
    const result = await call(server, "studio_mutate", { ...args, operations });
    expect(result.isError).toBe(true);
    expect(result.json.message).toMatch(/version.*inspect/i);
    expect(api.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
  });

  it("changes only the requested controller label, without generating anything", async () => {
    const api = new MockApi();
    api.designs.get(DESIGN)!.data.controls = { devices: [{ id: "a", label: "Old", profile: "keep" }, { id: "b", label: "Other" }] };
    const edits = [{ collection: "devices", id: "a", label: "New" }];
    const args = { design_id: DESIGN, tab: "controls", expected_version: 3, operations: [{ op: "patch", section: "controls", edits }] };
    const { server } = testServer(api);
    expect((await call(server, "studio_mutate", { ...args, dry_run: true })).isError).toBe(false);
    expect(api.sectionPatches).toEqual([]);
    expect((await call(server, "studio_mutate", args)).isError).toBe(false);
    expect(api.sectionPatches).toEqual([{ section: "controls", body: { expected_version: 3, edits } }]);
    expect(api.calls.some(c => c.method === "POST")).toBe(false);
    expect(api.designs.get(DESIGN)!.data.controls).toEqual({ devices: [{ id: "a", label: "New", profile: "keep" }, { id: "b", label: "Other" }] });
    expect((await call(server, "studio_mutate", args)).json).toMatchObject({ status: 409, current_version: 4 });
    expect(api.sectionPatches).toHaveLength(1);
  });

  it("rejects custom or stale wire assignments without writing over a manual number", async () => {
    const api = new MockApi();
    api.designs.get(DESIGN)!.data.cabinets = { wires: [{ id: "a", number: "42" }] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/wiring:number", () =>
      envelope("id", "proposal", { numbers: [{ wire_id: "a", number: "51" }] }));
    for (const extras of [{}, { cabinets: { wires: [] } }, { controls: {} }]) {
      const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 3,
        operations: [{ op: "wiring_number", persist: true, ...extras }] });
      expect(r.isError).toBe(true);
    }
    expect(api.sectionPatches).toEqual([]);
  });

  it("generates controls and persists them into design.data.controls", async () => {
    const api = new MockApi();
    const controls = { ...proposals.controls, devices: [{ id: "dev1" }] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls:generate", (c) => envelope("controls", "studio.design_controls_proposal", { controls, changes: [{ kind: "added" }], kept: [], findings: [], summary: { devices: 1 }, settings: c.body }));
    const { server } = testServer(api);
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 3, operations: [{ op: "generate", persist: true, settings: { hold_up_minutes: 10 } }] });
    expect(r.isError).toBe(false);
    expect((r.json.applied as Record<string, unknown>[])[0]).toMatchObject({ op: "generate", changes: 1, persisted: "data.controls", version_after: 4, route: "PATCH /v2/designs/:id/controls" });
    expect(api.sectionPatches).toEqual([{ section: "controls", body: { expected_version: 3, controls } }]);
    expect(api.designs.get(DESIGN)!.data.controls).toEqual(controls);
    expect(String(r.json.studio_url)).toContain("context=controls");
    expect(String(r.json.studio_url)).toContain("mode=controls-diagram");
  });

  it("generates cabinets and numbers wires, persisting only when asked", async () => {
    const api = new MockApi();
    const cabinets = { ...proposals.cabinets, cabinets: [{ id: "cab:1", tag: "CP-01", kind: "control" }], wires: [{ id: "w1" }, { id: "w2" }] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/cabinets:generate", () => envelope("cab", "studio.design_cabinets_proposal", { cabinets, changes: [{}, {}], findings: [], summary: {} }));
    const numbers = [{ wire_id: "w1", number: "1001" }, { wire_id: "w2", number: "1002" }];
    api.on("POST", "/voltra-studio/v2/designs/{id}/wiring:number", (c) => {
      expect(c.body).toHaveProperty("cabinets");
      return envelope("wn", "studio.design_wire_numbers", { numbers, not_numbered: [], scheme: "sequential" });
    });
    const { server } = testServer(api);
    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 3, operations: [{ op: "cabinets_generate", persist: true }, { op: "wiring_number" }] });
    expect(r.isError).toBe(false);
    const applied = r.json.applied as Record<string, unknown>[];
    expect(applied[0]).toMatchObject({ op: "cabinets_generate", cabinets: 1, persisted: "data.cabinets" });
    expect(applied[1]).toMatchObject({ op: "wiring_number", numbered: 2, proposal_only: true });
    expect(String(r.json.studio_url)).toContain("cabinet=cab%3A1");
    expect(String(r.json.studio_url)).toContain("mode=controls-wiring");

    const persist = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 4, operations: [{ op: "wiring_number", persist: true }] });
    expect(persist.isError).toBe(false);
    expect(api.sectionPatches.map((p) => p.section)).toEqual(["cabinets", "cabinets"]);
    expect(persist.json.version).toMatchObject({ before: 4, after: 5, route: "PATCH /v2/designs/:id/cabinets" });
    const saved = api.designs.get(DESIGN)!.data.cabinets as { wires: { id: string; number?: string }[] };
    expect(api.sectionPatches.at(-1)?.body).toEqual({ expected_version: 4, edits: numbers.map(n => ({ collection: "wires", id: n.wire_id, number: n.number })) });
    expect(saved.wires.map((w) => w.number)).toEqual(["1001", "1002"]);
  });

  it("allows proposals in read-only mode and blocks saves", async () => {
    const api = new MockApi();
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls:generate", () => envelope("controls", "x", { controls: {}, changes: [], kept: [], findings: [] }));
    const { server } = testServer(api, { readOnly: true });
    const preview = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", operations: [{ op: "generate" }] });
    expect(preview.isError).toBe(false);
    const blocked = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", operations: [{ op: "generate", persist: true }] });
    expect(blocked.json).toMatchObject({ error: "read_only" });
    const dry = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", dry_run: true, operations: [{ op: "generate" }] });
    expect(dry.isError).toBe(false);
    expect(api.designs.get(DESIGN)!.data.controls).toBeUndefined();
  });
});

describe("mutation contracts", () => {
  it.each([
    ["generate", "controls:generate", "controls"],
    ["cabinets_generate", "cabinets:generate", "cabinets"],
    ["wiring_number", "wiring:number", "cabinets"],
  ] as const)("surfaces %s conflicts without replaying stale proposals", async (op, route, section) => {
    const api = new MockApi();
    const design = api.designs.get(DESIGN)!;
    design.data.cabinets = { wires: [{ id: "w1" }] };
    api.on("POST", "/voltra-studio/v2/designs/{id}/" + route, () => {
      design.data[section] = { edited: "concurrent" };
      design.version++;
      return envelope("id", "proposal", { [section]: proposals[section], numbers: [{ wire_id: "w1", number: "12" }] });
    });
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 3, operations: [{ op, persist: true }] });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ status: 409, error: "studio.version_conflict" });
    expect(api.calls.filter(c => c.method === "PATCH")).toMatchObject([
      { path: `/voltra-studio/v2/designs/${DESIGN}/${section}`, body: { expected_version: 3 } },
    ]);
    expect(design.data[section]).toEqual({ edited: "concurrent" });
  });

  it.each([
    ["sld", { op: "tidy" }, { op: "fit_parts", node_id: "n", device_ids: [42] }],
    ["sld", { op: "tidy" }, { op: "patch", node_updates: "bad" }],
    ["sld", { op: "tidy" }, { op: "patch", node_additions: [{ id: "missing-type" }] }],
    ["sld", { op: "tidy" }, { op: "generate", replace_hand_edits: "yes" }],
    ["controls", { op: "generate" }, { op: "unknown" }],
    ["controls", { op: "generate" }, { op: "wiring_number" }],
  ] as const)("validates the full %s batch before writing", async (tab, first, last) => {
    const api = new MockApi();
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab, operations: [first, last], expected_version: 3 });
    expect(r.json.error).toBe("invalid_params");
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
  });

  it.each(["controls", "sld"])("reports only confirmed %s operations on partial failure", async tab => {
    const api = new MockApi();
    sldRoutes(api);
    api.on("POST", "/voltra-studio/v2/designs/{id}/controls:generate", () => envelope("id", "proposal", { controls: proposals.controls }));
    api.on("POST", "/voltra-studio/v2/designs/{id}/cabinets:generate", () => envelope("id", "proposal", { cabinets: proposals.cabinets }));
    const fail = () => error(500, "api_error", "studio.failed", "failed");
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/cabinets", fail);
    api.on("POST", "/voltra-studio/v2/designs/{id}/single-line-diagram:sync-control-power", fail);
    const [op, next] = tab === "controls" ? ["generate", "cabinets_generate"] : ["tidy", "sync_control_power"];
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab, expected_version: 3, operations: tab === "controls" ? [{ op, persist: true }, { op: next, persist: true }] : [{ op }, { op: next }] });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ partial_commit: true, last_committed_version: 4, failed_index: 1, failed_op: next, applied: [{ op, version_after: 4 }] });
  });

  it("returns candidate evaluations and keeps a stale pin for the first write", async () => {
    const api = new MockApi();
    sldRoutes(api);
    const { server } = testServer(api);
    const fit = { op: "fit_parts", node_id: "n1", device_ids: ["dev"] };
    const args = { design_id: DESIGN, tab: "sld", expected_version: 2 };
    const only = await call(server, "studio_mutate", { ...args, operations: [fit] });
    expect(only.json).toMatchObject({ version: { before: 3, after: 3 }, applied: [{ node_id: "n1", topology_id: "topo_default", parts: [{ device_id: "dev", fits: true, checks: [] }] }] });
    expect(api.calls.filter(c => c.method === "GET")).toHaveLength(1);
    const stale = await call(server, "studio_mutate", { ...args, operations: [fit, { op: "tidy" }] });
    expect(stale.json.message).toContain("expected version 2, current is 3");
    expect(api.designs.get(DESIGN)!.version).toBe(3);
  });

  it("does not downgrade section saves on a missing design", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const args = { design_id: DESIGN, tab: "map", operations: [{ op: "upsert_building", ring: square(LNG, LAT, 10) }] };
    api.on("PATCH", ENTITIES_ROUTE, () => error(404, "not_found_error", "studio.design_not_found", "Design not found"));
    expect((await call(server, "studio_mutate", args)).json.error).toBe("studio.design_not_found");
    api.routes.delete("PATCH " + ENTITIES_ROUTE);
    expect((await call(server, "studio_mutate", args)).isError).toBe(false);
    expect(api.calls.filter(c => c.method === "PATCH").map(c => c.path)).toEqual([ENTITIES_ROUTE, ENTITIES_ROUTE]);
  });
});

const LAYOUT_ROUTE = `/voltra-studio/v2/designs/${DESIGN}/layout`;

/** A design with a building, a ground level + electrical room, and an SLD inverter node bound to an entity still at (0, 0). */
function seedInteriorDesign(api: MockApi): void {
  const design = api.designs.get(DESIGN)!;
  const map = applyMapOperations({ ...design.data }, [
    { op: "upsert_building", id: "bld_1", label: "Plant", ring: square(LNG, LAT, 30), wall_height_m: 6 },
  ]).data;
  (map.entities as StoredEntity[]).push({ id: "eq_inv", kind: "equipment", category: "solar_inverter", name: "INV-1", catalogId: "cat_inv", anchor: { lng: 0, lat: 0, elevationM: 0 }, geometry: { kind: "point" } });
  const interior = applyInteriorOperations(map, [
    { op: "upsert_level", id: "lvl_1", building_id: "bld_1", outline: [[-12, -12], [12, -12], [12, 12], [-12, 12]] },
    { op: "upsert_room", id: "rm_elec", level_id: "lvl_1", name: "Electrical", use: "electrical", outline: [[-10, -10], [0, -10], [0, 0], [-10, 0]] },
  ]).data;
  design.data = {
    ...interior,
    topologies: { topo_default: { id: "topo_default", nodes: [{ id: "n_inv", type: "inverter", label: "INV-1", equipment_id: "eq_inv" }, { id: "n_xfmr", type: "transformer", label: "T-1" }], edges: [] } },
    active_topology_id: "topo_default",
  };
}

const PLACE_INV = { op: "place_interior_equipment", register_item_id: "eq_inv", room_id: "rm_elec", tag: "INV-1", cls: "inverter", at: [-5, -5], facing_deg: 90, width_m: 1.1, depth_m: 0.6, height_m: 1.9 };

describe("studio_mutate interior equipment placement", () => {
  it.each([
    undefined,
    { originLat: LAT, originLng: LNG },
    { originLat: 91, originLng: LNG, trueNorthBearingDeg: 0 },
    { originLat: LAT, originLng: -181, trueNorthBearingDeg: 0 },
    { originLat: LAT, originLng: LNG, trueNorthBearingDeg: "north" },
  ])("refuses placement when the stored layout has invalid geo %j", async geo => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const { data } = api.designs.get(DESIGN)!;
    data.layout = { ...data.layout as object, geo };
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "interior", operations: [PLACE_INV] });
    expect(r.json).toMatchObject({ error: "invalid_params", message: expect.stringContaining("layout.geo") });
    expect(api.calls.some(c => c.method === "PATCH")).toBe(false);
  });

  it("saves only the changed equipment and placement in one version", async () => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "interior", operations: [PLACE_INV] });
    expect(r.isError).toBe(false);
    const patches = api.calls.filter((c) => c.method === "PATCH");
    expect(patches.map(c => c.path)).toEqual([LAYOUT_ROUTE]);
    expect(patches[0]!.body).toMatchObject({ expected_version: 3, edits: [
      { collection: "entities", id: "eq_inv", set: { parent: "bld_1" } },
      { collection: "placements", id: "eq_inv", create: { registerItemId: "eq_inv" } },
    ] });
    expect(r.json.version).toEqual({ before: 3, after: 4, retried: false, route: "PATCH /v2/designs/:id/layout" });
    expect(r.json.changes).toEqual([expect.objectContaining({ id: "eq_inv", equipment_id: "eq_inv", entity_action: "updated", room_id: "rm_elec" })]);
    expect(String(r.json.studio_url)).toContain("equipment=eq_inv");

    const saved = api.designs.get(DESIGN)!.data as { entities: StoredEntity[]; layout: { geo: { originLat: number; originLng: number; trueNorthBearingDeg: number }; placements: { id: string }[] } };
    const inv = saved.entities.find((e) => e.id === "eq_inv")!;
    expect(inv).toMatchObject({ parent: "bld_1", catalogId: "cat_inv", layout: { setting: "indoor", facingDeg: 90, dimensions: { widthM: 1.1, depthM: 0.6, heightM: 1.9 }, elevationM: 0 } });
    const back = geoToSitePlan(saved.layout.geo, worldAnchor(inv, saved.entities));
    expect(back[0]).toBeCloseTo(-5, 3);
    expect(back[1]).toBeCloseTo(-5, 3);
    expect(saved.layout.placements.map((p) => p.id)).toEqual(["eq_inv"]);
    expect(Object.keys(patches[0]!.body as object).sort()).toEqual(["edits", "expected_version"]);
  });

  it("writes only data.layout when the batch places no equipment", async () => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "interior", operations: [{ op: "upsert_yard", id: "y1", name: "Pad", outline: [[20, 0], [26, 0], [26, 6], [20, 6]] }] });
    expect(r.json.version).toEqual({ before: 3, after: 4, retried: false, route: "PATCH /v2/designs/:id/layout" });
    expect(api.calls.filter((c) => c.method === "PATCH").map((c) => c.path)).toEqual([LAYOUT_ROUTE]);
  });

  it.each([404, 409, 500])("leaves no partial interior equipment on error %i", async status => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const before = structuredClone(api.designs.get(DESIGN));
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", () =>
      error(status, "error", status === 409 ? "studio.version_conflict" : "studio.failed", "failed"));
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "interior",
      expected_version: 3, operations: [PLACE_INV] });
    expect(r.isError).toBe(true);
    expect(r.json.partial_commit).toBeUndefined();
    expect(api.calls.filter(c => c.method === "PATCH").map(c => c.path)).toEqual([LAYOUT_ROUTE]);
    expect(api.designs.get(DESIGN)).toEqual(before);
  });

  it("does not replay an interior change over another layout at the same coordinates", async () => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const design = api.designs.get(DESIGN)!;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", () => {
      design.version++;
      design.data.layout = { ...design.data.layout as object, name: "Revised" };
      return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: design.version });
    });
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN, tab: "interior",
      operations: [{ op: "upsert_yard", id: "y1", name: "Pad", outline: [[20, 0], [26, 0], [26, 6], [20, 6]] }],
    });
    expect(r.json).toMatchObject({ status: 409, expected_version: 3, current_version: 4 });
    expect(api.calls.filter(c => c.method === "PATCH")).toHaveLength(1);
  });

  it("does not retry a 409 when the derived layout geo moved, even with no layout.geo saved", async () => {
    const api = new MockApi();
    const design = api.designs.get(DESIGN)!;
    design.data.project = { latitude: 37, longitude: -120 };
    let conflicted = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/layout", (c, p) => {
      const d = api.designs.get(p.id!)!;
      if (!conflicted) {
        conflicted = true;
        d.version += 1;
        d.data = { ...d.data, project: { latitude: 37, longitude: -121 } };
        return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
      }
      return api.patchSection("layout", c, p);
    });
    const r = await call(testServer(api).server, "studio_mutate", { design_id: DESIGN, tab: "interior", operations: [{ op: "upsert_yard", id: "y1", name: "Pad", outline: [[0, 0], [5, 0], [5, 5], [0, 5]] }] });
    expect(r.isError).toBe(true);
    expect(String(r.json.message)).toContain("expected version 3, current is 4");
    expect(api.calls.filter((c) => c.method === "PATCH").map((c) => c.path)).toEqual([LAYOUT_ROUTE]);
    expect(api.designs.get(DESIGN)!.data.layout).toBeUndefined();
  });
});

describe("placing unplaced SLD equipment on the map", () => {
  it("moves the node's (0, 0) entity with map place_equipment, and binds a node with no entity through sld patch node_updates", async () => {
    const api = new MockApi();
    seedInteriorDesign(api);
    const { patches } = sldRoutes(api);
    const { server } = testServer(api);

    const before = await call(server, "studio_inspect", { view: "map", design_id: DESIGN });
    expect(before.json.unplaced_sld_equipment).toEqual([
      { node_id: "n_inv", kind: "inverter", label: "INV-1", equipment_id: "eq_inv" },
      { node_id: "n_xfmr", kind: "transformer", label: "T-1" },
    ]);

    const placed = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "place_equipment", id: "eq_inv", lng: LNG + 0.0002, lat: LAT }] });
    expect(placed.isError).toBe(false);
    expect(api.sectionPatches[0]!.body).toMatchObject({ edits: [{ collection: "entities", id: "eq_inv", set: { anchor: { lat: LAT } } }] });
    expect(JSON.stringify(api.sectionPatches[0]!.body)).not.toContain("cat_inv");
    expect(placed.json.changes).toEqual([expect.objectContaining({ id: "eq_inv", action: "updated" })]);
    const inv = (api.designs.get(DESIGN)!.data.entities as StoredEntity[]).find((e) => e.id === "eq_inv")!;
    expect(inv).toMatchObject({ category: "solar_inverter", catalogId: "cat_inv", anchor: { lng: LNG + 0.0002, lat: LAT } });

    const xfmr = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "place_equipment", id: "eq_xfmr", category: "transformer", name: "T-1", lng: LNG - 0.0003, lat: LAT }] });
    expect(xfmr.isError).toBe(false);
    const bound = await call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", operations: [{ op: "patch", node_updates: [{ id: "n_xfmr", equipment_id: "eq_xfmr" }] }] });
    expect(bound.isError).toBe(false);
    expect(patches.at(-1)).toMatchObject({ author: "ai", node_updates: [{ id: "n_xfmr", equipment_id: "eq_xfmr" }] });

    const after = await call(server, "studio_inspect", { view: "map", design_id: DESIGN });
    expect((after.json.unplaced_sld_equipment as unknown[]).some((n) => (n as { node_id: string }).node_id === "n_inv")).toBe(false);
    const row = (after.json.entities as { id: string; sld_node_id?: string; unplaced?: boolean }[]).find((e) => e.id === "eq_inv")!;
    expect(row.sld_node_id).toBe("n_inv");
    expect(row.unplaced).toBeUndefined();
  });
});

const XFMR_75 = {
  id: "dev_xfmr_75",
  attributes: {
    name: "V48M28T75EE",
    manufacturer_name: "Eaton",
    category_slug: "transformer",
    specs: { dimensions: "762 x 610 x 838 mm", capability: { rating_kva: 75, primary_voltage_v: 480, secondary_voltage_v: 208, power_factor: 0.9 } },
  },
};

const MEGAPACK = {
  id: "dev_megapack",
  attributes: {
    name: "Megapack 2 XL",
    manufacturer_name: "Tesla",
    category_slug: "battery_inverter",
    specs: {
      dimensions: "8800 x 1650 x 2785 mm",
      capability: { ac: { phases: 3, voltage_nominal_V: 480, power_rated_W: 979_000 }, storage: { usable_energy_kwh: 3916 } },
    },
  },
};

const DEVICE_ROUTE = "/device-asset/v2/devices/";

function catalogueRoutes(api: MockApi, devices: { id: string; attributes: Record<string, unknown> }[]): void {
  const byId = new Map(devices.map((d) => [d.id, d]));
  api.on("GET", "/device-asset/v2/devices/{id}", (_c, p) => {
    const d = byId.get(p.id!);
    return d ? envelope(d.id, "catalogue.device", d.attributes) : error(404, "not_found_error", "device_asset.not_found", "device not found");
  });
}

const deviceLookups = (api: MockApi) => api.calls.filter((c) => c.method === "GET" && c.path.startsWith(DEVICE_ROUTE)).map((c) => c.path);
const savedEquipment = (api: MockApi) => (api.designs.get(DESIGN)!.data.entities as StoredEntity[]).filter((e) => e.kind === "equipment");

describe("studio_mutate map catalogue hydration", () => {
  it("fills catalogue specs on place_equipment and place_equipment_row from one lookup, and keeps it across a 409 retry", async () => {
    const api = new MockApi();
    catalogueRoutes(api, [XFMR_75]);
    let conflicted = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/entities", (c, p) => {
      const d = api.designs.get(p.id!)!;
      if (!conflicted) {
        conflicted = true;
        d.version += 1;
        return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
      }
      return api.patchSection("entities", c, p);
    });
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [
        { op: "place_equipment", id: "eq_t1", category: "transformer", name: "T-1", lng: LNG, lat: LAT, catalog_id: "dev_xfmr_75" },
        { op: "place_equipment_row", id_prefix: "eq_row", catalog_id: "dev_xfmr_75", count: 3, start: [LNG + 0.0005, LAT], spacing_m: 3 },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.json.version).toMatchObject({ before: 4, after: 5, retried: true });
    expect(r.json).not.toHaveProperty("warnings");
    expect(deviceLookups(api)).toEqual([`${DEVICE_ROUTE}dev_xfmr_75`]);
    expect(api.calls.find((c) => c.path.startsWith(DEVICE_ROUTE))!.headers["x-organization-id"]).toBe(ORG);

    const saved = savedEquipment(api);
    expect(saved.map((e) => e.id)).toEqual(["eq_t1", "eq_row-1", "eq_row-2", "eq_row-3"]);
    for (const e of saved) {
      expect(e).toMatchObject({
        category: "transformer",
        catalogId: "dev_xfmr_75",
        manufacturer: "Eaton",
        model: "V48M28T75EE",
        ratedPowerKw: 67.5,
        properties: { rating_kva: 75, primary_voltage_v: 480, secondary_voltage_v: 208 },
        layout: { size: 75, dimensions: { widthM: 0.762, depthM: 0.61, heightM: 0.838 } },
      });
      expect(typeof (e.layout as { size: unknown }).size).toBe("number");
    }
  });

  it("keeps the caller's dimensions, rated_power_kw and dimensions: null over the catalogue values", async () => {
    const api = new MockApi();
    catalogueRoutes(api, [MEGAPACK]);
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [
        { op: "place_equipment", id: "eq_skid", category: "battery", lng: LNG, lat: LAT, catalog_id: "dev_megapack", dimensions: { width_m: 10, depth_m: 2, height_m: 3 }, rated_power_kw: 500 },
        { op: "place_equipment", id: "eq_bare", category: "battery", lng: LNG + 0.0003, lat: LAT, catalog_id: "dev_megapack" },
        { op: "update_equipment", id: "eq_bare", catalog_id: "dev_megapack", dimensions: null },
      ],
    });
    expect(r.isError).toBe(false);
    expect(deviceLookups(api)).toHaveLength(1);
    const [skid, bare] = savedEquipment(api);
    expect(skid).toMatchObject({ manufacturer: "Tesla", model: "Megapack 2 XL", ratedPowerKw: 500, properties: { energy_kwh: 3916 }, layout: { size: 3916, dimensions: { widthM: 10, depthM: 2, heightM: 3 } } });
    expect(bare).toMatchObject({ manufacturer: "Tesla", ratedPowerKw: 979, layout: { size: 3916 } });
    expect(bare!.layout).not.toHaveProperty("dimensions");
  });

  it("saves the batch and returns an actionable warning when a catalog_id is not in the catalogue", async () => {
    const api = new MockApi();
    catalogueRoutes(api, [XFMR_75]);
    const { server } = testServer(api);
    const ops = [
      { op: "place_equipment", id: "eq_ghost", category: "solar_inverter", name: "INV-9", lng: LNG, lat: LAT, catalog_id: "dev_missing", rated_power_kw: 100 },
      { op: "place_equipment", id: "eq_t1", category: "transformer", lng: LNG + 0.0003, lat: LAT, catalog_id: "dev_xfmr_75" },
    ];
    const dry = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", dry_run: true, operations: ops });
    expect(dry.isError).toBe(false);
    expect(dry.json.warnings).toEqual([expect.stringContaining("dev_missing")]);

    const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: ops });
    expect(r.isError).toBe(false);
    expect(r.json.version).toMatchObject({ before: 3, after: 4 });
    const warnings = r.json.warnings as string[];
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("catalog_id 'dev_missing' was not found");
    expect(warnings[0]).toContain("operations[0]");
    expect(warnings[0]).toContain('studio_search(scope: "catalog"');
    const [ghost, t1] = savedEquipment(api);
    expect(ghost).toMatchObject({ id: "eq_ghost", catalogId: "dev_missing", manufacturer: "", model: "", ratedPowerKw: 100 });
    expect(ghost!.layout).not.toHaveProperty("dimensions");
    expect(t1).toMatchObject({ id: "eq_t1", manufacturer: "Eaton" });
  });

  it("keeps an existing entity's properties under the catalogue's when a re-place passes none, on the snapshot a 409 retry reloads", async () => {
    const api = new MockApi();
    catalogueRoutes(api, [MEGAPACK]);
    const { server } = testServer(api);
    const seeded = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [{ op: "place_equipment", id: "eq_bess", category: "battery", lng: LNG, lat: LAT, properties: { custom_tag: "B-7", commissioned: true, capacity_kwh: 200 } }],
    });
    expect(seeded.isError).toBe(false);
    let conflicted = false;
    api.on("PATCH", "/voltra-studio/v2/designs/{id}/entities", (c, p) => {
      const d = api.designs.get(p.id!)!;
      if (!conflicted) {
        conflicted = true;
        const stored = (d.data.entities as StoredEntity[]).find((e) => e.id === "eq_bess")!;
        stored.properties = { ...(stored.properties as Record<string, unknown>), owner_note: "set by another session" };
        d.version += 1;
        return error(409, "conflict_error", "studio.version_conflict", "stale", { current_version: d.version });
      }
      return api.patchSection("entities", c, p);
    });

    const r = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [{ op: "place_equipment", id: "eq_bess", category: "battery", lng: LNG, lat: LAT, catalog_id: "dev_megapack" }],
    });
    expect(r.isError).toBe(false);
    expect(r.json.version).toMatchObject({ retried: true });
    const [bess] = savedEquipment(api);
    expect(bess).toMatchObject({
      category: "battery",
      catalogId: "dev_megapack",
      properties: { custom_tag: "B-7", commissioned: true, owner_note: "set by another session", energy_kwh: 3916 },
      layout: { size: 3916 },
    });
    expect(bess!.properties).not.toHaveProperty("capacity_kwh");
  });

  it("merges supplied properties on re-placement without dropping manual fields", async () => {
    const api = new MockApi();
    catalogueRoutes(api, [MEGAPACK]);
    const { server } = testServer(api);
    await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "place_equipment", id: "eq_bess", category: "battery", lng: LNG, lat: LAT, properties: { custom_tag: "B-7" } }] });
    const r = await call(server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [{ op: "place_equipment", id: "eq_bess", lng: LNG, lat: LAT, catalog_id: "dev_megapack", properties: { site_tag: "S-1" } }],
    });
    expect(r.isError).toBe(false);
    const [bess] = savedEquipment(api);
    expect(bess!.properties).toEqual({ custom_tag: "B-7", site_tag: "S-1", energy_kwh: 3916, voltage_v: 480, ac_voltage_v: 480, phases: 3 });
  });

  it.each([
    { device: MEGAPACK, category: "battery", given: { capacity_kwh: 500 }, size: 500, dropped: "energy_kwh" },
    { device: XFMR_75, category: "transformer", given: { kva: 100 }, size: 100, dropped: "rating_kva" },
    { device: XFMR_75, category: "transformer", given: { rated_power_kva: 250 }, size: 250, dropped: "rating_kva" },
  ])("sizes from the caller's $given over the catalogue's equivalent rating", async ({ device, category, given, size, dropped }) => {
    const api = new MockApi();
    catalogueRoutes(api, [device]);
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [{ op: "place_equipment", id: "eq_1", category, lng: LNG, lat: LAT, catalog_id: device.id, properties: given }],
    });
    expect(r.isError).toBe(false);
    const [saved] = savedEquipment(api);
    expect(saved).toMatchObject({ properties: given, layout: { size } });
    expect(saved!.properties).not.toHaveProperty(dropped);
    expect(saved!.properties).toHaveProperty(category === "battery" ? "voltage_v" : "primary_voltage_v");
  });

  it("keeps the caller's camelCase modelUrl over the catalogue's model_url", async () => {
    const api = new MockApi();
    const withModel = { ...XFMR_75, attributes: { ...XFMR_75.attributes, model_url: "https://cdn.example.com/catalogue.glb" } };
    catalogueRoutes(api, [withModel]);
    const r = await call(testServer(api).server, "studio_mutate", {
      design_id: DESIGN,
      tab: "map",
      operations: [{ op: "place_equipment", id: "eq_t1", category: "transformer", lng: LNG, lat: LAT, catalog_id: withModel.id, modelUrl: "https://cdn.example.com/mine.glb" }],
    });
    expect(r.isError).toBe(false);
    expect(savedEquipment(api)[0]!.layout).toMatchObject({ modelUrl: "https://cdn.example.com/mine.glb" });
  });

  it("names the failed catalog_id in the input error when the catalogue was to supply the category", async () => {
    const api = new MockApi();
    catalogueRoutes(api, []);
    const { server } = testServer(api);
    const ops = [{ op: "place_equipment", id: "eq_ghost", lng: LNG, lat: LAT, catalog_id: "dev_missing" }];
    for (const dry_run of [true, false]) {
      const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "map", dry_run, operations: ops });
      expect(r.isError).toBe(true);
      expect(r.json.error).toBe("invalid_params");
      expect(r.json.message).toContain("category is required");
      expect(r.json.message).toContain("catalog_id 'dev_missing' was not found");
      expect((r.json.details as { warnings: string[] }).warnings).toEqual([expect.stringContaining('studio_search(scope: "catalog"')]);
    }
    expect(api.designs.get(DESIGN)!.version).toBe(3);
  });
});
