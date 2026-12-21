import { describe, expect, it } from "vitest";
import { loadIndex, searchOperations, tokenize } from "../src/search/index.js";
import { MockApi } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const index = loadIndex();

describe("openapi index", () => {
  it("indexes 530+ Studio operations plus Platform and DeviceAsset entries", () => {
    const studio = index.operations.filter((o) => o.service === "studio");
    expect(studio.length).toBeGreaterThanOrEqual(530);
    expect(index.operations.filter((o) => o.service === "platform").length).toBeGreaterThan(0);
    expect(index.operations.filter((o) => o.service === "assets").length).toBeGreaterThan(0);
    const ids = new Set(index.operations.map((o) => `${o.method} ${o.path}`));
    expect(ids.size).toBe(index.operations.length);
  });

  it("has the schema scopes studio_search advertises", () => {
    expect(Object.keys(index.schemas).sort()).toEqual(["cabinets", "controls", "entities", "sld"]);
    expect(index.schemas.sld).toHaveProperty("SingleLineDiagramResource");
  });

  it("tokenizes camelCase and skips stop words", () => {
    expect(tokenize("getSingleLineDiagramV2 for the design")).toEqual(["single", "line", "diagram", "v2", "design"]);
  });

  it("finds the SLD generate endpoint by words", () => {
    const hits = searchOperations(index, "generate single line diagram");
    expect(hits[0]!.path).toBe("/v2/designs/{design_id}/single-line-diagram:generate");
  });

  it("finds by operationId and exact path", () => {
    expect(searchOperations(index, "getDesignHealthV2")[0]!.path).toBe("/v2/designs/{design_id}/health");
    expect(searchOperations(index, "/v2/designs/{design_id}/cabinets:generate")[0]!.id).toBe("generateDesignCabinetsV2");
  });

  it("filters by method, service and effect", () => {
    const writes = searchOperations(index, "design", { method: "DELETE" });
    expect(writes.every((h) => h.method === "DELETE")).toBe(true);
    const platform = searchOperations(index, "site", { service: "platform" });
    expect(platform.every((h) => h.service === "platform")).toBe(true);
    expect(platform.some((h) => h.path === "/v1/sites")).toBe(true);
    const reads = searchOperations(index, "controls", { effect: "read" });
    expect(reads.every((h) => h.effect === "read")).toBe(true);
  });

  it("covers every tag domain with at least one searchable hit", () => {
    const domains = new Set(index.operations.map((o) => o.domain));
    for (const d of domains) {
      const hits = searchOperations(index, d.replace(/-/g, " "), { limit: 5 });
      expect(hits.length, `domain ${d}`).toBeGreaterThan(0);
    }
  });
});

describe("studio_search tool", () => {
  it.each(["create site", "/v1/sites"])("finds the Platform createSite request for '%s'", async (query) => {
    const { server } = testServer(new MockApi());
    const result = await call(server, "studio_search", { query });
    expect(result.isError).toBe(false);
    expect(result.json.hits).toContainEqual(expect.objectContaining({
      op: "POST /v1/sites", id: "createSite", service: "platform", effect: "write",
      body: ["charging_when_closed", "directions", "energy_mix", "facilities", "help_phone", "location", "location_id", "name", "project_id"],
    }));
  });

  it("returns compact hits with a hint", async () => {
    const { server } = testServer(new MockApi());
    const r = await call(server, "studio_search", { query: "arc flash labels", limit: 3 });
    expect(r.isError).toBe(false);
    const hits = r.json.hits as { op: string }[];
    expect(hits.length).toBeLessThanOrEqual(3);
    expect(hits[0]!.op).toMatch(/arc-flash/);
    expect(r.json.total_indexed).toBe(index.operations.length);
    expect(String(r.json.hint)).toContain("studio_execute");
  });

  it("returns schemas for one group", async () => {
    const { server } = testServer(new MockApi());
    const r = await call(server, "studio_search", { query: "x", scope: "schemas", entity: "controls" });
    expect(r.json.groups).toEqual(["controls"]);
    expect(r.json.truncated).toBeUndefined();
    const named = await call(server, "studio_search", { query: "DesignControlsResource", scope: "schemas", entity: "controls" });
    const schemas = named.json.schemas as Record<string, Record<string, { properties?: unknown }>>;
    expect(schemas.controls!.DesignControlsResource!.properties).toHaveProperty("attributes");
    const all = await call(server, "studio_search", { query: "resource", scope: "schemas" });
    expect((all.json.groups as string[]).sort()).toEqual(["cabinets", "controls", "entities", "sld"]);
  });

  it("searches the catalog and control profiles", async () => {
    const api = new MockApi();
    api.on("GET", "/device-asset/v2/devices", () => ({ data: [{ id: "dev_1", type: "catalogue.device", attributes: { name: "SMA Sunny Tripower X 25", manufacturer_name: "SMA", category_slug: "solar_inverter", rated_power_kw: 25 } }], meta: {} }));
    api.on("GET", "/voltra-studio/v2/controls/profiles", () => ({ data: { id: "profiles", type: "studio.controls_profiles", attributes: { profiles: [{ id: "voltra/compulab/iot-din-adc8", name: "CompuLab IOT-DIN ADC8", protocols: ["modbus_tcp"] }], presets: [] } } }));
    const { server } = testServer(api);
    const r = await call(server, "studio_search", { query: "compulab", scope: "catalog" });
    expect((r.json.control_profiles as unknown[]).length).toBe(1);
    expect((r.json.devices as unknown[]).length).toBe(1);
    const devCall = api.calls.find((c) => c.path === "/device-asset/v2/devices")!;
    expect(devCall.url).toContain("search=compulab");
  });

  it("returns each catalogue device with its ratings and metre dimensions, under scope catalogue too", async () => {
    const api = new MockApi();
    api.on("GET", "/device-asset/v2/devices", () => ({
      data: [
        { id: "dev_mp", type: "catalogue.device", attributes: { name: "Megapack 2 XL", manufacturer_name: "Tesla", category_slug: "battery_inverter", stock_keeping_unit: "MP2XL", specs: { dimensions: "8800 x 1650 x 2785 mm", weight_kg: 38100, capability: { ac: { voltage_nominal_V: 480, power_rated_W: 979000, phases: 3 }, storage: { usable_energy_kwh: 3916 } } } } },
        { id: "dev_x", type: "catalogue.device", attributes: { name: "V48M28T75EE", manufacturer_name: "Eaton", category_slug: "transformer", specs: { capability: { rating_kva: 75, primary_voltage_v: 480, secondary_voltage_v: 208 } } } },
        { id: "dev_sst", type: "catalogue.device", attributes: { name: "Interport Flex Series 200 kVA", manufacturer_name: "DG Matrix", category_slug: "solid_state_transformer", rated_power_kw: null, specs: { device_type: "solid_state_transformer", capability: { rated_power_kva: 200, ac_voltage_v: 480, dc_voltage_v: 800 } } } },
      ],
      meta: {},
    }));
    api.on("GET", "/voltra-studio/v2/controls/profiles", () => ({ data: { attributes: { profiles: [], presets: [] } } }));
    const { server } = testServer(api);
    const r = await call(server, "studio_search", { query: "megapack", scope: "catalogue" });
    expect(r.isError).toBe(false);
    expect(r.json.scope).toBe("catalog");
    const [mp, xfmr, sst] = r.json.devices as Record<string, unknown>[];
    expect(mp).toEqual({ id: "dev_mp", category: "battery_inverter", manufacturer: "Tesla", model: "Megapack 2 XL", sku: "MP2XL", rated_kw: 979, energy_kwh: 3916, voltage_v: 480, dimensions_m: { width: 8.8, depth: 1.65, height: 2.785 } });
    expect(xfmr).toEqual({ id: "dev_x", category: "transformer", manufacturer: "Eaton", model: "V48M28T75EE", rating_kva: 75, voltage_v: 480 });
    expect(sst).toEqual({ id: "dev_sst", category: "solid_state_transformer", manufacturer: "DG Matrix", model: "Interport Flex Series 200 kVA", rating_kva: 200, voltage_v: 480 });
    expect(r.text).not.toContain("weight_kg");
    expect(String(r.json.hint)).toContain("catalog_id");
  });
});
