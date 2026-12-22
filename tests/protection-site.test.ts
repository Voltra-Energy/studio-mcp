import { describe, expect, it } from "vitest";
import { DESIGN, envelope, error, listEnvelope, MockApi, ORG, PROJECT, SITE, SITE_VRN } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const base = `/voltra-studio/v2/designs/${DESIGN}`;
const devices = base + "/protection-devices";
const node_id = "bus/1:main";
const device = devices + "/bus%2F1%3Amain";
const family = "lv_breaker_electronic";
const library_id = "lv_breaker.electronic_lsig.generic";
const settings = { sensor_a: 800, ltpu: 0.9, ltd_s: 5, stpu: 4, std_s: 0.2, inst: 8, st_i2t: false };
const set = { op: "set_protection_device", node_id, family, library_id, settings };
const del = { op: "delete_protection_device", node_id, expected_version: 8 };
const protection = { tab: "protection", design_id: DESIGN };
const create = { op: "create_site", project_id: PROJECT, name: "Warehouse", address: "10 Main", latitude: 34, longitude: -118 };
const site = { tab: "site", operations: [create] };

function apiWithDevice() {
  return new MockApi().on("GET", devices, () => listEnvelope([
    { id: node_id, attributes: { family, library_id, settings }, meta: { version: 7 } },
  ]));
}

describe("protection", () => {
  it("patches one protection setting against the reviewed device version", async () => {
    const api = apiWithDevice().on("PUT", device, () => envelope(node_id, "studio.protection_device", { version: 8 }));
    const { server } = testServer(api);
    const op = { op: "patch_protection_settings", node_id, settings: { ltpu: 0.8 }, expected_version: 7 };
    for (const bad of [set, { ...op, expected_version: 5 }, { ...op, settings: { std_s: null } }]) {
      expect((await call(server, "studio_mutate", { ...protection, operations: [bad] })).isError).toBe(true);
    }
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
    expect((await call(server, "studio_mutate", { ...protection, operations: [op] })).isError).toBe(false);
    expect(api.calls.at(-1)?.body).toEqual({ family, library_id, expected_version: 7, settings: { ...settings, ltpu: 0.8 } });
  });

  it("exposes the device pin and design-scoped library fields", async () => {
    const fields = { ltpu: { min: 0.4, max: 1 } };
    const api = apiWithDevice().on("GET", base + "/protection-library", () =>
      envelope("lib", "studio.protection_library", { entries: [{ id: library_id, family, fields, source: "long" }] }));
    const { server } = testServer(api, { readOnly: true });
    const result = await call(server, "studio_inspect", { design_id: DESIGN, view: "protection" });
    expect(result.json).toMatchObject({ truncated: false, devices: [{ node_id, settings, version: 7 }], library: [{ family, library_id, fields }] });
    expect(result.text).not.toContain("source");
  });

  it("flags a limited device list and reports the full count", async () => {
    const api = new MockApi().on("GET", devices, () => listEnvelope([
      { id: node_id, attributes: { family } }, { id: "other", attributes: { family } },
    ])).on("GET", base + "/protection-library", () => envelope("lib", "studio.protection_library", { entries: [] }));
    const result = await call(testServer(api).server, "studio_inspect", { design_id: DESIGN, view: "protection", limit: 1 });
    expect(result.json).toMatchObject({ count: 2, truncated: true, devices: [{ node_id }] });
  });

  it("previews exact calls in read-only mode without writes", async () => {
    const api = apiWithDevice();
    const { server } = testServer(api, { readOnly: true });
    const args = { ...protection, operations: [set, del] };
    expect((await call(server, "studio_mutate", args)).json.error).toBe("read_only");
    const result = await call(server, "studio_mutate", { ...args, dry_run: true });
    expect(result.json.applied).toMatchObject([
      { method: "PUT", path: device.slice("/voltra-studio".length), body: { family, library_id, settings, expected_version: 7 } },
      { method: "DELETE", node_id },
    ]);
    expect(api.calls.every(c => c.method === "GET")).toBe(true);
  });

  it("uses device versions and encoded paths, including delete then re-create", async () => {
    const api = apiWithDevice()
      .on("PUT", device, () => envelope(node_id, "studio.protection_device", { version: 8 }))
      .on("DELETE", device, () => new Response(null, { status: 204 }));
    const { server } = testServer(api);
    const result = await call(server, "studio_mutate", { ...protection, operations: [{ ...set, expected_version: 7 }, del, set], change_summary: "Trip settings" });
    expect(result.isError).toBe(false);
    const writes = api.calls.filter(c => c.method !== "GET");
    expect(writes.map(c => c.method)).toEqual(["PUT", "DELETE", "PUT"]);
    expect(writes[0]?.body).toEqual({ family, library_id, settings, expected_version: 7 });
    expect(writes[1]?.body).toBeUndefined();
    expect(new URL(writes[1]!.url).searchParams.get("expected_version")).toBe("8");
    expect(writes[2]?.body).toMatchObject({ expected_version: 0 });
    expect(writes.every(c => c.headers["x-voltra-change-summary"] === "Trip settings")).toBe(true);
  });

  it("requires the reviewed version to delete and never retries a stale delete", async () => {
    const api = apiWithDevice().on("DELETE", device, () => error(409, "conflict", "studio.version_conflict", "changed"));
    const { server } = testServer(api);
    const missing = await call(server, "studio_mutate", { ...protection, operations: [{ op: del.op, node_id }] });
    expect(missing.json.error).toBe("invalid_params");
    const stale = await call(server, "studio_mutate", { ...protection, operations: [del] });
    expect(stale.json.status).toBe(409);
    expect(api.calls.filter(c => c.method === "DELETE")).toHaveLength(1);
  });

  it("accepts thermal-magnetic settings and pins a first write to zero", async () => {
    const op = { ...set, family: "lv_breaker_thermal_magnetic", library_id: "lv_breaker.thermal_magnetic.ul489", settings: { rating_a: 150 } };
    const api = new MockApi().on("GET", devices, () => listEnvelope([{ id: node_id, attributes: { version: 0 } }]))
      .on("PUT", device, () => envelope(node_id, "studio.protection_device", { version: 1 }));
    const result = await call(testServer(api).server, "studio_mutate", { ...protection, operations: [op] });
    expect(result.json.applied).toMatchObject([{ device_version: 1 }]);
    expect(api.calls.at(-1)?.body).toEqual({ family: op.family, library_id: op.library_id, settings: op.settings, expected_version: 0 });
  });

  it("honours a reviewed pin and reports partial commits on conflict", async () => {
    const api = new MockApi().on("DELETE", device, () => new Response(null, { status: 204 }))
      .on("PUT", device, () => error(409, "conflict", "studio.version_conflict", "stale"));
    const result = await call(testServer(api).server, "studio_mutate", { ...protection, operations: [del, { ...set, expected_version: 4 }] });
    expect(result.json).toMatchObject({ partial_commit: true, failed_index: 1, status: 409, applied: [{ op: del.op }] });
    expect(api.calls.at(-1)?.body).toMatchObject({ expected_version: 4 });
    expect(api.calls.some(c => c.path === devices)).toBe(false);
  });

  it.each([{ node_id: "" }, { settings: [] }, { settings: { ...settings, std_s: null } }, { family: "invalid" }, { library_id: "" }])(
    "prevalidates all operations including %j", async invalid => {
      const api = new MockApi();
      const args = { ...protection, operations: [del, { ...set, ...invalid }] };
      const { server } = testServer(api);
      for (const dry_run of [true, false]) expect((await call(server, "studio_mutate", { ...args, dry_run })).json.error).toBe("invalid_params");
      expect(api.calls.every(c => c.method === "GET")).toBe(true);
    });
});

describe("site creation", () => {
  it("creates a Platform site without a design and invalidates cached sites", async () => {
    const api = new MockApi().on("POST", "/platform/v1/sites", () => envelope(SITE, "site", { site_vrn: SITE_VRN }));
    const { server } = testServer(api);
    await call(server, "studio_inspect", { view: "sites" });
    const result = await call(server, "studio_mutate", site);
    const url = new URL(String(result.json.studio_url));
    expect(url.origin).toBe("https://studio.voltra.test");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ org: ORG, project: PROJECT, site: SITE_VRN, context: "map", mode: "2d" });
    expect(result.json.applied).toMatchObject([{ site_id: SITE, site_vrn: SITE_VRN, studio_url: result.json.studio_url }]);
    const request = api.calls.at(-1)!;
    expect(request.headers["x-project-id"]).toBe(PROJECT);
    expect(request.body).toEqual({ project_id: PROJECT, name: "Warehouse", location: { address: "10 Main", latitude: 34, longitude: -118 } });
    await call(server, "studio_inspect", { view: "sites" });
    expect(api.calls.map(c => c.method)).toEqual(["GET", "POST", "GET"]);
  });

  it("previews nested and optional locations with a configured project and blocks writes in read-only mode", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { readOnly: true, env: { VOLTRA_PROJECT_ID: PROJECT } });
    const args = { tab: "site", operations: [
      { op: "create_site", name: "A" },
      { op: "create_site", name: "B", location: { city: "Austin" }, facilities: ["CAFE"], charging_when_closed: true },
    ] };
    const result = await call(server, "studio_mutate", { ...args, dry_run: true });
    const url = new URL(String(result.json.studio_url));
    expect(url.searchParams.get("project")).toBe(PROJECT);
    expect(url.searchParams.has("site")).toBe(false);
    expect(result.json.applied).toMatchObject([
      { method: "POST", path: "/v1/sites", body: { project_id: PROJECT, name: "A" } },
      { body: { location: { city: "Austin" }, facilities: ["CAFE"], charging_when_closed: true } },
    ]);
    expect((await call(server, "studio_mutate", args)).json.error).toBe("read_only");
    expect(api.calls).toHaveLength(0);
  });

  it.each([{ project_id: undefined }, { project_id: "bad" }, { name: "  " }, { latitude: 91 }, { longitude: -181 }, { location_id: 12 }])(
    "rejects %j before any site creation", async invalid => {
      const api = new MockApi();
      const result = await call(testServer(api).server, "studio_mutate", { ...site, operations: [create, { ...create, ...invalid }] });
      expect(result.json.error).toBe("invalid_params");
      expect(api.calls).toHaveLength(0);
    });

  it("identifies saved sites when a later operation fails", async () => {
    const api = new MockApi().on("POST", "/platform/v1/sites", c => (c.body as { name: string }).name === "Warehouse"
      ? envelope(SITE, "site", { site_vrn: SITE_VRN }) : error(409, "conflict", "duplicate", "Duplicate site"));
    const args = { ...site, operations: [create, { ...create, name: "B" }] };
    const result = await call(testServer(api).server, "studio_mutate", args);
    expect(result.isError).toBe(true);
    expect(new URL(String(result.json.studio_url)).searchParams.get("site")).toBe(SITE_VRN);
    expect(result.json).toMatchObject({ partial_commit: true, failed_index: 1, status: 409, applied: [{ site_id: SITE }] });
  });

  it("still requires design_id on design tabs", async () => {
    const result = await call(testServer(new MockApi()).server, "studio_mutate", { tab: "protection", operations: [del] });
    expect(result.json).toMatchObject({ error: "invalid_params", message: expect.stringContaining("design_id") });
  });
});
