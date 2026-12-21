import { describe, expect, it } from "vitest";
import { DESIGN, envelope, error, listEnvelope, MockApi, PROJECT } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

const render = `/voltra-studio/v2/designs/${DESIGN}/interior:render`;
const interior = { view: "interior_render", design_id: DESIGN, building_id: "b1" };
const documents = { view: "documents", document_id: "vrn:doc/1" };
const inspect = "/voltra-studio/v2/documents/vrn%3Adoc%2F1:inspect";
const list = "/voltra-studio/v2/documents";
const image_base64 = "YWJj".repeat(10000);
const image = { type: "image", data: image_base64, mimeType: "image/png" };

describe("interior_render", () => {
  it("renders a plan in read-only mode with defaults and compact metadata after the image", async () => {
    const metadata = { ...interior, level_id: "L1", level_name: "Ground", width_px: 1024, height_px: 800,
      bounds_m: [0, 0, 10, 8], rooms: 4, equipment: 5, clearances: 2, cable_routes_count: 3, unplaced_count: 1 };
    const api = new MockApi().on("POST", render, () => envelope("render", "studio.interior_render",
      { ...metadata, view: "wrong", building_id: "other", studio_url: "wrong", image_base64, mime_type: "image/png" }));
    const result = await testServer(api, { readOnly: true }).server.callTool("studio_inspect", interior);
    expect(api.calls.at(-1)).toMatchObject({ headers: { "x-project-id": PROJECT },
      body: { building_id: "b1", width_px: 1024, include_clearances: true, include_cable_routes: true } });
    expect(result.content).toEqual([image, { type: "text", text: expect.any(String) }]);
    const text = result.content.find(c => c.type === "text")!.text;
    expect(text).not.toContain("image_base64");
    expect(text).not.toContain(image_base64);
    expect(JSON.parse(text)).toMatchObject({ ...metadata, studio_url: expect.stringContaining("building=b1") });
  });

  it("sends explicit level, width and disabled overlays", async () => {
    const overrides = { level_id: "L2", width_px: 512, include_clearances: false, include_cable_routes: false };
    const api = new MockApi().on("POST", render, () => envelope("render", "studio.interior_render", { image_base64 }));
    await call(testServer(api).server, "studio_inspect", { ...interior, ...overrides });
    expect(api.calls.at(-1)?.body).toEqual({ building_id: "b1", ...overrides });
  });
});

describe("documents", () => {
  it.each([{ design_id: DESIGN }, { project_id: "Garlic Solar" }, {}])("lists compact latest versions with project scope %j", async args => {
    const latest = { file_name: "plan.pdf", byte_size: 1700, content_type: "application/pdf", url: "omit" };
    const api = new MockApi().on("GET", list, () => listEnvelope([
      { id: "file", attributes: { latest, folder_id: "floor", links: [{ id: "ref" }], versions: ["omit"] }, meta: { created_at: "now" } },
    ]));
    const { server } = testServer(api, Object.keys(args).length ? {} : { env: { VOLTRA_PROJECT_ID: PROJECT } });
    const result = await call(server, "studio_inspect", { view: "documents", ...args });
    expect(api.calls.at(-1)?.url).toContain("/v2/documents?project_id=" + PROJECT);
    expect(result.json.documents).toEqual([{ id: "file", filename: "plan.pdf", content_type: "application/pdf", byte_size: 1700,
      folder: "floor", links: [{ id: "ref" }], created_at: "now" }]);
  });

  it("preserves link metadata without a file version", async () => {
    const link = { source: "link", url: "https://example.com/plans", title: "Site plans" };
    const api = new MockApi().on("GET", list, () => listEnvelope([{ id: "plans", attributes: link }]));
    const result = await call(testServer(api).server, "studio_inspect", { view: "documents", project_id: PROJECT });
    expect(result.json.documents).toMatchObject([{ id: "plans", ...link }]);
  });

  it("passes document cursors and exposes further pages", async () => {
    const api = new MockApi().on("GET", list, () => ({
      data: [], meta: { pagination: { has_more: true, cursors: { after: "next" } } },
    }));
    const args = { view: "documents", project_id: PROJECT, limit: 10, after: "previous" };
    const result = await call(testServer(api).server, "studio_inspect", args);
    expect(result.json).toMatchObject({ has_more: true, next_after: "next" });
    expect(new URL(api.calls[0]!.url).searchParams.get("after")).toBe("previous");
  });

  it("inspects a document VRN directly, returning a page image and excerpt", async () => {
    const api = new MockApi().on("POST", inspect, () => envelope("doc", "studio.document_inspect",
      { image_base64, image_mime_type: "image/jpeg", text_excerpt: "Load profile" }));
    const result = await testServer(api, { readOnly: true }).server.callTool("studio_inspect", documents);
    expect(api.calls[0]?.body).toEqual({ page: 1, max_chars: 16000, render_image: true });
    expect(result.content).toEqual([{ ...image, mimeType: "image/jpeg" }, { type: "text", text: expect.stringContaining("Load profile") }]);
    expect(JSON.stringify(result.content[1])).not.toContain("image_base64");
  });

  it("supports text-only DXF responses and page options", async () => {
    const dxf_summary = { layers: ["WALLS"] };
    const api = new MockApi().on("POST", inspect, () => envelope("doc", "studio.document_inspect",
      { view: "wrong", document_id: "other", dxf_summary, image_base64: null }));
    const result = await call(testServer(api).server, "studio_inspect", { ...documents, page: 2, max_chars: 300 });
    expect(api.calls[0]?.body).toEqual({ page: 2, max_chars: 300, render_image: true });
    expect(result.json).toMatchObject({ ...documents, dxf_summary, page: 2 });
    expect(result.json).not.toHaveProperty("image_base64");
  });
});

describe.each([
  { input: interior, path: render, reason: "interior_render_unavailable" },
  { input: documents, path: inspect, reason: "document_inspect_unavailable" },
])("$input.view safeguards", ({ input, path, reason }) => {
  it("keeps the exact limit, omits oversized images and preserves warnings", async () => {
    let data = "abcd".repeat(1_000_000);
    const api = new MockApi().on("POST", path, () => envelope("id", "test", { image_base64: data, warnings: ["existing"] }));
    const { server } = testServer(api);
    const result = await server.callTool("studio_inspect", input);
    expect(result.content[0]?.type).toBe("image");
    data += "abcd";
    const oversized = await server.callTool("studio_inspect", input);
    expect(oversized.content).toHaveLength(1);
    const text = oversized.content.find(c => c.type === "text")!.text;
    expect(JSON.parse(text).warnings).toEqual(["existing", expect.stringContaining("Image omitted")]);
    expect(text).not.toContain("image_base64");
    expect(text.length).toBeLessThan(2000);
  });

  it("falls back only when the route is absent", async () => {
    const api = new MockApi().on("POST", path, () => error(404, "not_found", "studio.route_not_found", "missing route"));
    const { server } = testServer(api);
    const result = await call(server, "studio_inspect", input);
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ available: false, reason });
    for (const [status, code] of [[404, "studio.not_found"], [403, "studio.forbidden"], [500, "studio.route_not_found"]] as const) {
      api.on("POST", path, () => error(status, "error", code, "failed"));
      const failure = await call(server, "studio_inspect", input);
      expect(failure.isError).toBe(true);
      expect(failure.json).toMatchObject({ error: code, status });
    }
  });
});

it.each([{ view: "interior_render", design_id: DESIGN }, { view: "interior_render", building_id: "b" }, { ...interior, width_px: 0 },
  { view: "documents" }, { ...documents, page: 0 }, { ...documents, max_chars: -3 }])("rejects invalid inspection arguments %j", async input => {
  const api = new MockApi();
  expect((await call(testServer(api).server, "studio_inspect", input)).json.error).toBe("invalid_params");
  expect(api.calls).toHaveLength(0);
});
