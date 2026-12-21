import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClients } from "../src/client/http.js";
import { loadConfig } from "../src/config.js";
import { compactCatalogueHit, extractEquipmentSpecs, hydrateEquipmentOperations, parseDimensionString } from "../src/studio/catalogue.js";
import { BASE, MockApi, ORG, envelope, error } from "./helpers/mock-api.js";
import { TEST_API_KEY } from "./helpers/server.js";

const megapack = {
  id: "vrn:voltra:device::tesla-megapack-2-xl",
  type: "catalogue.device",
  attributes: {
    name: "Megapack 2 XL",
    manufacturer_name: "Tesla",
    category_slug: "battery_inverter",
    stock_keeping_unit: "MP2XL",
    rated_power_kw: null,
    specs: {
      device_type: "battery_inverter",
      dimensions: "8800 x 1650 x 2785 mm",
      weight_kg: 38_100,
      enclosure_rating: "NEMA_3R",
      capability: {
        dc: { voltage_min_V: 800, voltage_max_V: 1500, voltage_absolute_max_V: 1500, mppt_count: null },
        ac: { phases: 3, voltage_nominal_V: 480, frequency_hz: 60, power_rated_W: 979_000 },
        storage: { max_charge_rate_kw: 979, max_discharge_rate_kw: 979, usable_energy_kwh: 3916 },
      },
    },
  },
};

const transformer = {
  id: "dev_xfmr_75",
  type: "catalogue.device",
  attributes: {
    name: "V48M28T75EE",
    manufacturer_name: "Eaton",
    category_slug: "transformer",
    specs: {
      dimensions: "762 x 610 x 838 mm",
      capability: { rating_kva: 75, primary_voltage_v: 480, secondary_voltage_v: 208, impedance_pct: 5.75, vector_group: "Dyn11", power_factor: 0.9 },
    },
  },
};

const meter = {
  id: "dev_meter",
  attributes: {
    name: "ION 8650",
    manufacturer_name: "Schneider",
    category_slug: "meter",
    specs: { dimensions: { width_mm: 152, depth_mm: 152, height_mm: 76 }, capability: { ac_voltage_nominal_V: 480, ac_phases: 3, max_current_A: 5 } },
  },
};

const sst = {
  id: "dev_sst_200",
  type: "catalogue.device",
  attributes: {
    name: "Interport Flex Series 200 kVA (6-port: 2 AC, 4 DC)",
    manufacturer_name: "DG Matrix",
    category_slug: "solid_state_transformer",
    rated_power_kw: null,
    specs: { device_type: "solid_state_transformer", capability: { rated_power_kva: 200, ac_voltage_v: 480, dc_voltage_v: 800, efficiency_pct: 96 } },
  },
};

function clientsOver(api: MockApi) {
  const home = mkdtempSync(join(tmpdir(), "studio-mcp-cat-"));
  return createClients(loadConfig({ env: { VOLTRA_ENV: "dev", VOLTRA_API_URL: BASE, VOLTRA_API_KEY: TEST_API_KEY, VOLTRA_ORG_ID: ORG, HOME: home } }), api.fetch);
}

function catalogueApi(devices: Record<string, unknown>[]): MockApi {
  const api = new MockApi();
  const byId = new Map(devices.map((d) => [String(d.id), d]));
  api.on("GET", "/device-asset/v2/devices/{id}", (_c, p) => {
    const d = byId.get(p.id!);
    if (!d) return error(404, "not_found_error", "device_asset.not_found", "device not found");
    return envelope(String(d.id), "catalogue.device", (d as { attributes: Record<string, unknown> }).attributes);
  });
  return api;
}

describe("parseDimensionString", () => {
  it("converts millimetres to metres in width x depth x height order", () => {
    expect(parseDimensionString("8800 x 1650 x 2785 mm")).toEqual({ width_m: 8.8, depth_m: 1.65, height_m: 2.785 });
    expect(parseDimensionString("2278×1134×30mm")).toEqual({ width_m: 2.278, depth_m: 1.134, height_m: 0.03 });
  });

  it("handles inches, metres, two-axis footprints and unitless millimetres", () => {
    expect(parseDimensionString("71.7 x 40.0 x 1.2 in")).toEqual({ width_m: 1.8212, depth_m: 1.016, height_m: 0.0305 });
    expect(parseDimensionString("2.4 x 1.2 x 2.5 m")).toEqual({ width_m: 2.4, depth_m: 1.2, height_m: 2.5 });
    expect(parseDimensionString("600 x 400 mm")).toEqual({ width_m: 0.6, depth_m: 0.4 });
    expect(parseDimensionString("1200 x 800 x 2000")).toEqual({ width_m: 1.2, depth_m: 0.8, height_m: 2 });
  });

  it("converts each axis by its own unit, and unitless axes by the last stated unit or the container unit", () => {
    expect(parseDimensionString("2 ft x 12 in")).toEqual({ width_m: 0.6096, depth_m: 0.3048 });
    expect(parseDimensionString("2 ft x 12 in x 1 m")).toEqual({ width_m: 0.6096, depth_m: 0.3048, height_m: 1 });
    expect(parseDimensionString("2' x 30 x 40 in")).toEqual({ width_m: 0.6096, depth_m: 0.762, height_m: 1.016 });
    expect(parseDimensionString("15 x 10 x 8", 0.001)).toEqual({ width_m: 0.015, depth_m: 0.01, height_m: 0.008 });
    expect(parseDimensionString("15 x 10 x 8")).toEqual({ width_m: 15, depth_m: 10, height_m: 8 });
  });

  it("refuses text that is not a dimension", () => {
    expect(parseDimensionString("see datasheet")).toBeUndefined();
    expect(parseDimensionString("1 x 2 x 3 x 4 mm")).toBeUndefined();
  });
});

describe("extractEquipmentSpecs", () => {
  it("reads a battery inverter's power, energy, voltages and size from capability", () => {
    const s = extractEquipmentSpecs(megapack);
    expect(s).toMatchObject({ id: megapack.id, category: "battery_inverter", manufacturer: "Tesla", model: "Megapack 2 XL", sku: "MP2XL", rated_power_kw: 979, dimensions: { width_m: 8.8, depth_m: 1.65, height_m: 2.785 } });
    expect(s).not.toHaveProperty("size");
    expect(s.properties).toMatchObject({ energy_kwh: 3916, voltage_v: 480, ac_voltage_v: 480, phases: 3, frequency_hz: 60, max_dc_voltage_v: 1500, max_charge_kw: 979, max_discharge_kw: 979, weight_kg: 38_100, enclosure_rating: "NEMA_3R" });
    expect(s.properties).not.toHaveProperty("mppt_count");
  });

  it("reads transformer ratings and derives kW from kVA x power factor", () => {
    const s = extractEquipmentSpecs(transformer);
    expect(s.rated_power_kw).toBe(67.5);
    expect(s.properties).toMatchObject({ rating_kva: 75, primary_voltage_v: 480, secondary_voltage_v: 208, impedance_pct: 5.75, vector_group: "Dyn11" });
  });

  it("does not invent kW for a kVA rating without a stated power factor", () => {
    const s = extractEquipmentSpecs({ id: "x", attributes: { category_slug: "transformer", specs: { capability: { rating_kva: 500 } } } });
    expect(s.rated_power_kw).toBeUndefined();
    expect(s.properties.rating_kva).toBe(500);
  });

  it("reads the seeded DeviceAssetService keys capability.rated_power_kva and ac_voltage_v", () => {
    const s = extractEquipmentSpecs(sst);
    expect(s.category).toBe("solid_state_transformer");
    expect(s.rated_power_kw).toBeUndefined();
    expect(s.properties).toMatchObject({ rating_kva: 200, voltage_v: 480, ac_voltage_v: 480 });
    expect(compactCatalogueHit(sst)).toEqual({ id: sst.id, category: "solid_state_transformer", manufacturer: "DG Matrix", model: sst.attributes.name, rating_kva: 200, voltage_v: 480 });
  });

  it("reads a dimensions object in millimetres and current ratings", () => {
    const s = extractEquipmentSpecs(meter);
    expect(s.dimensions).toEqual({ width_m: 0.152, depth_m: 0.152, height_m: 0.076 });
    expect(s.properties).toMatchObject({ voltage_v: 480, phases: 3, rating_a: 5 });
  });

  it("accepts flat attributes, unit-tagged dimension objects and a glTF model url", () => {
    const s = extractEquipmentSpecs({ name: "Cab", manufacturer_name: "Voltra", rated_power_kw: 50, specs: { dimensions: { width: 47.2, depth: 23.6, height: 78.7, unit: "in" }, model_url: "https://cdn.voltra.test/cab.glb" } });
    expect(s.dimensions).toEqual({ width_m: 1.1989, depth_m: 0.5994, height_m: 1.999 });
    expect(s.model_url).toBe("https://cdn.voltra.test/cab.glb");
    expect(s.rated_power_kw).toBe(50);
  });

  it("keeps per-axis and container units, and returns no dimensions without all three axes", () => {
    const dims = (specs: Record<string, unknown>) => extractEquipmentSpecs({ attributes: { specs } }).dimensions;
    expect(dims({ dimensions: { width_ft: 2, depth_in: 12, height_m: 1 } })).toEqual({ width_m: 0.6096, depth_m: 0.3048, height_m: 1 });
    expect(dims({ dimensions_mm: "15 x 10 x 8" })).toEqual({ width_m: 0.015, depth_m: 0.01, height_m: 0.008 });
    expect(dims({ dimensions_mm: { width: 15, depth: 10, height: 8 } })).toEqual({ width_m: 0.015, depth_m: 0.01, height_m: 0.008 });
    expect(dims({ dimensions_m: { width: 30, depth: 2.5, height: 3 } })).toEqual({ width_m: 30, depth_m: 2.5, height_m: 3 });
    expect(dims({ dimensions_m: [30, 2.5, 3] })).toEqual({ width_m: 30, depth_m: 2.5, height_m: 3 });
    expect(dims({ dimensions: "600 x 400 mm" })).toBeUndefined();
    expect(dims({ dimensions: { width_mm: 600, depth_mm: 400 } })).toBeUndefined();
    expect(dims({ width_mm: 600, depth_mm: 400 })).toBeUndefined();
  });

  it("returns empty specs for a device with no specs", () => {
    expect(extractEquipmentSpecs({ id: "bare", attributes: {} })).toEqual({ id: "bare", properties: {} });
    expect(extractEquipmentSpecs(null)).toEqual({ properties: {} });
  });
});

describe("compactCatalogueHit", () => {
  it("returns identity plus sizing in metres", () => {
    expect(compactCatalogueHit(megapack)).toEqual({ id: megapack.id, category: "battery_inverter", manufacturer: "Tesla", model: "Megapack 2 XL", sku: "MP2XL", rated_kw: 979, energy_kwh: 3916, voltage_v: 480, dimensions_m: { width: 8.8, depth: 1.65, height: 2.785 } });
    expect(compactCatalogueHit(transformer)).toMatchObject({ rating_kva: 75, voltage_v: 480, dimensions_m: { width: 0.762, depth: 0.61, height: 0.838 } });
  });
});

describe("hydrateEquipmentOperations", () => {
  it("fills catalogue specs as defaults and keeps the caller's explicit fields", async () => {
    const api = catalogueApi([megapack]);
    const ops = [{ op: "place_equipment", category: "battery", lng: -121.5, lat: 37.0, catalog_id: megapack.id, model: "MP2XL custom", dimensions: { height_m: 3 }, properties: { voltage_v: 600, tag: "BESS-1" } }];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, { orgId: ORG }, ops);
    expect(r.warnings).toEqual([]);
    expect(r.hydrated).toBe(1);
    const op = r.operations[0] as Record<string, unknown>;
    expect(op).toMatchObject({ category: "battery", manufacturer: "Tesla", model: "MP2XL custom", rated_power_kw: 979, size: 3916, dimensions: { width_m: 8.8, depth_m: 1.65, height_m: 3 } });
    expect(op.properties).toMatchObject({ voltage_v: 600, tag: "BESS-1", energy_kwh: 3916, phases: 3 });
    expect(ops[0]!.properties).toEqual({ voltage_v: 600, tag: "BESS-1" });
    const devCall = api.calls.find((c) => c.path.startsWith("/device-asset/v2/devices/"))!;
    expect(devCall.headers["x-organization-id"]).toBe(ORG);
  });

  it("fetches each catalog_id once per batch across rows, updates and aliases", async () => {
    const api = catalogueApi([transformer, meter]);
    const ops = [
      { op: "place_equipment_row", catalog_id: "dev_xfmr_75", count: 4, start: [-121.5, 37.0], spacing_m: 3 },
      { op: "place_equipment", category: "transformer", lng: -121.5, lat: 37.0, catalogId: "dev_xfmr_75" },
      { op: "update_equipment", id: "eq_1", device_id: "dev_xfmr_75" },
      { op: "move_equipment", id: "eq_2", catalog_id: "dev_meter", lng: 1, lat: 2 },
      { op: "upsert_building", catalog_id: "dev_meter" },
      { op: "place_equipment", category: "meter", lng: 0, lat: 0 },
    ];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, {}, ops);
    const lookups = api.calls.filter((c) => c.path.startsWith("/device-asset/v2/devices/")).map((c) => c.path);
    expect(lookups.sort()).toEqual(["/device-asset/v2/devices/dev_meter", "/device-asset/v2/devices/dev_xfmr_75"]);
    expect(r.hydrated).toBe(4);
    for (const i of [0, 1, 2]) expect(r.operations[i]).toMatchObject({ catalog_id: "dev_xfmr_75", manufacturer: "Eaton" });
    expect(r.operations[0]).toMatchObject({ category: "transformer", size: 75, count: 4, spacing_m: 3, dimensions: { width_m: 0.762, depth_m: 0.61, height_m: 0.838 } });
    expect(r.operations[1]).toMatchObject({ category: "transformer", size: 75 });
    expect(r.operations[2]).not.toHaveProperty("category");
    expect(r.operations[2]).not.toHaveProperty("size");
    expect(r.operations[3]).toMatchObject({ manufacturer: "Schneider", lng: 1, lat: 2 });
    expect(r.operations[4]).toBe(ops[4]);
    expect(r.operations[5]).toBe(ops[5]);
  });

  it("sets a numeric size only in the unit of the op's equipment class", async () => {
    const api = catalogueApi([megapack, transformer, sst, meter]);
    const ops = [
      { op: "place_equipment", lng: 0, lat: 0, catalog_id: megapack.id },
      { op: "place_equipment", category: "bess", lng: 0, lat: 0, catalog_id: megapack.id },
      { op: "place_equipment", category: "battery_inverter", lng: 0, lat: 0, catalog_id: megapack.id, rated_power_kw: 500 },
      { op: "place_equipment", equipment_class: "bess", category: "battery_inverter", lng: 0, lat: 0, catalog_id: megapack.id },
      { op: "place_equipment_row", count: 2, start: [0, 0], catalog_id: sst.id },
      { op: "place_equipment", category: "ev_charger", lng: 0, lat: 0, catalog_id: sst.id },
      { op: "place_equipment", lng: 0, lat: 0, catalog_id: meter.id },
      { op: "place_equipment", category: "transformer", lng: 0, lat: 0, catalog_id: transformer.id, size: 112.5 },
    ];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, {}, ops);
    const sizes = r.operations.map((o) => (o as Record<string, unknown>).size);
    expect(sizes).toEqual([979, 3916, 500, 3916, 200, undefined, undefined, 112.5]);
    expect(r.operations[0]).toMatchObject({ category: "battery_inverter", rated_power_kw: 979, properties: { energy_kwh: 3916, ac_voltage_v: 480 } });
    expect(r.operations[4]).toMatchObject({ category: "solid_state_transformer", properties: { rating_kva: 200, ac_voltage_v: 480 } });
    expect(r.operations[4]).not.toHaveProperty("rated_power_kw");
    for (const o of r.operations) expect(typeof (o as Record<string, unknown>).size === "number" || (o as Record<string, unknown>).size === undefined).toBe(true);
  });

  it("keeps an explicit dimensions: null, merges camelCase axes, and never injects partial dimensions", async () => {
    const flat = { id: "dev_flat", attributes: { name: "Flat", category_slug: "meter", specs: { dimensions: "600 x 400 mm" } } };
    const api = catalogueApi([megapack, flat]);
    const ops = [
      { op: "update_equipment", id: "eq_1", catalog_id: megapack.id, dimensions: null },
      { op: "place_equipment", lng: 0, lat: 0, catalog_id: megapack.id, dimensions: { widthM: 9 } },
      { op: "place_equipment", lng: 0, lat: 0, catalog_id: "dev_flat" },
    ];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, {}, ops);
    expect((r.operations[0] as Record<string, unknown>).dimensions).toBeNull();
    expect((r.operations[1] as Record<string, unknown>).dimensions).toEqual({ width_m: 9, depth_m: 1.65, height_m: 2.785 });
    expect(r.operations[2]).not.toHaveProperty("dimensions");
  });

  it("reuses a shared cache across batches", async () => {
    const api = catalogueApi([meter]);
    const cache = new Map();
    const clients = clientsOver(api);
    await hydrateEquipmentOperations({ clients }, {}, [{ op: "place_equipment", catalog_id: "dev_meter" }], cache);
    await hydrateEquipmentOperations({ clients }, {}, [{ op: "update_equipment", catalog_id: "dev_meter" }], cache);
    expect(api.calls.filter((c) => c.path === "/device-asset/v2/devices/dev_meter")).toHaveLength(1);
  });

  it("turns a 404 into an actionable warning and leaves the op as given", async () => {
    const api = catalogueApi([meter]);
    const ops = [
      { op: "place_equipment", category: "inverter", lng: 0, lat: 0, catalog_id: "dev_missing", rated_power_kw: 100 },
      { op: "place_equipment", category: "meter", lng: 0, lat: 0, catalog_id: "dev_meter" },
      { op: "update_equipment", id: "eq_9", catalog_id: "dev_missing" },
    ];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, {}, ops);
    expect(r.operations[0]).toBe(ops[0]);
    expect(r.operations[2]).toBe(ops[2]);
    expect(r.operations[1]).toMatchObject({ manufacturer: "Schneider" });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("dev_missing");
    expect(r.warnings[0]).toContain("operations[0, 2]");
    expect(r.warnings[0]).toContain('studio_search(scope: "catalog"');
  });

  it("survives a transient lookup failure and retries on the next batch", async () => {
    const api = catalogueApi([meter]);
    let fail = true;
    api.on("GET", "/device-asset/v2/devices/{id}", () => (fail ? error(503, "api_error", "unavailable", "upstream down") : envelope("dev_meter", "catalogue.device", meter.attributes)));
    const cache = new Map();
    const clients = clientsOver(api);
    const first = await hydrateEquipmentOperations({ clients }, {}, [{ op: "place_equipment", catalog_id: "dev_meter" }], cache);
    expect(first.hydrated).toBe(0);
    expect(first.warnings[0]).toMatch(/could not be looked up .*503/);
    fail = false;
    const second = await hydrateEquipmentOperations({ clients }, {}, [{ op: "place_equipment", catalog_id: "dev_meter" }], cache);
    expect(second.warnings).toEqual([]);
    expect(second.operations[0]).toMatchObject({ manufacturer: "Schneider" });
  });

  it("makes no request when no op names a catalog_id", async () => {
    const api = catalogueApi([]);
    const ops = [{ op: "place_equipment", category: "meter", lng: 0, lat: 0 }];
    const r = await hydrateEquipmentOperations({ clients: clientsOver(api) }, {}, ops);
    expect(r).toEqual({ operations: ops, warnings: [], hydrated: 0 });
    expect(api.calls).toHaveLength(0);
  });
});
