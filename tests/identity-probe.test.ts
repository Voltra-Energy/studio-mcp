import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { resolveAgentName } from "../src/client/http.js";
import { DESIGN, envelope, error, MockApi, PROJECT, square } from "./helpers/mock-api.js";
import { call, testServer } from "./helpers/server.js";

async function connect(api: MockApi, env = {}) {
  const { server } = testServer(api, { realPresence: true, env });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.mcp.connect(remote);
  const client = new Client({ name: "claude-code", version: "1" });
  await client.connect(local);
  return { server, client };
}

describe("Studio session attribution", () => {
  it.each([
    ["claude-code", "Claude Code"], ["Claude", "Claude"], ["claude-ai", "Claude"],
    ["codex", "Codex"], ["cursor", "Cursor"], ["antigravity", "Antigravity"],
    ["my_host", "My Host"], [undefined, "Voltra Studio MCP"], ["\n🛠", "Voltra Studio MCP"],
  ])("normalizes %s", (name, expected) => {
    expect(resolveAgentName(name)).toBe(expected);
  });

  it.each([
    [{ VOLTRA_SESSION_ID: undefined }, "Claude Code"],
    [{ VOLTRA_AGENT_NAME: "  QA\r\nAgent 🚀  ", VOLTRA_SESSION_ID: "custom-session" }, "QA Agent"],
  ])("shares identity from initialize with presence and edits (%j)", async (env, expected) => {
    const api = new MockApi();
    api.presenceStatus = 204;
    const { client, server } = await connect(api, env);
    try {
      const result = await client.callTool({ name: "studio_mutate", arguments: {
        design_id: DESIGN, tab: "map", operations: [{ op: "upsert_building", ring: square(-121.57, 37, 30) }],
      } });
      expect(result.isError).toBeFalsy();
      await server.presence.flush();
      const write = api.calls.find(c => c.method === "PATCH");
      const presence = api.calls.find(c => c.path.endsWith("/presence"));
      const session = write?.headers["x-voltra-session-id"];
      expect(session).toEqual(env.VOLTRA_SESSION_ID ?? expect.stringMatching(/^[a-f0-9-]{36}$/));
      expect(write?.headers).toMatchObject({
        "x-voltra-actor-name": expected, "x-voltra-actor-kind": "agent", "x-voltra-change-summary": "Added 1 building",
      });
      expect(presence?.body).toMatchObject({ session_id: session, actor: { kind: "agent", name: expected } });
      expect(presence?.headers["x-voltra-session-id"]).toBe(session);
      expect(presence?.headers).not.toHaveProperty("x-voltra-change-summary");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("limits and isolates headers by method, service and session even without presence", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { env: { VOLTRA_AGENT_NAME: "Z".repeat(150), VOLTRA_SESSION_ID: "invalid\nvalue" } });
    for (const method of ["post", "PUT", "PATCH", "DELETE"]) {
      api.on(method, "/voltra-studio/test", () => ({}));
      await server.clients.studio.request(method, "/test", undefined, {
        headers: { "X-Voltra-Actor-Name": "other", "x-voltra-session-id": "other" },
        changeSummary: "Added 2 buildings\r\nand 420 kW rooftop PV",
      });
    }
    const id = api.calls[0]?.headers["x-voltra-session-id"];
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(testServer(api).server.clients.studio.sessionId).not.toBe(id);
    for (const c of api.calls) expect(c.headers).toMatchObject({
      "x-voltra-actor-kind": "agent", "x-voltra-actor-name": "Z".repeat(120), "x-voltra-session-id": id,
      "x-voltra-change-summary": "Added 2 buildings and 420 kW rooftop PV",
    });
    api.on("GET", "/voltra-studio/test", () => ({}));
    api.on("POST", "/platform/test", () => ({}));
    api.on("POST", "/device-asset/test", () => ({}));
    await server.clients.studio.get("/test");
    await server.clients.platform.post("/test");
    await server.clients.assets.post("/test");
    for (const c of api.calls.slice(4)) expect(Object.keys(c.headers).filter(k => k.startsWith("x-voltra-"))).toEqual(["x-voltra-mcp-version"]);
  });

  it("keeps summaries scoped to each invocation for simultaneous section and SLD edits", async () => {
    const api = new MockApi();
    api.on("POST", "/voltra-studio/v2/designs/{id}/single-line-diagram:generate", () => envelope("sld", "x", { persisted: true }, { version: 4 }));
    const { server } = testServer(api);
    const results = await Promise.all([
      call(server, "studio_mutate", { design_id: DESIGN, tab: "map", operations: [{ op: "upsert_building", ring: square(-120, 37, 10) }], change_summary: "Warehouse\nroof" }),
      call(server, "studio_mutate", { design_id: DESIGN, tab: "sld", expected_version: 3, operations: [{ op: "generate" }] }),
    ]);
    expect(results.map(r => r.isError)).toEqual([false, false]);
    expect(api.calls.filter(c => c.method === "PATCH").map(c => c.headers["x-voltra-change-summary"])).toEqual(["Warehouse roof"]);
    expect(api.calls.find(c => c.method === "POST")?.headers["x-voltra-change-summary"]).toBe("Generated SLD");
  });
});

const probe = "/voltra-studio/v2/site-context:probe";
const preview = "/voltra-studio/v2/building-imports:preview";
const point = { lat: 37, lng: -122 };

describe("site_probe", () => {
  it("returns one large PNG alongside compact metadata through the MCP SDK", async () => {
    const api = new MockApi();
    const base64 = "abcd".repeat(12000);
    const metadata = {
      center: point, coverage: "full", radius_m: 120, warnings: [],
      imagery: { width_px: 512, imagery_date: "2026-01-01", overlay_entity_count: 3 },
      terrain: { min_elevation_m: 88, mean_slope_pct: 2, buildable_fraction_lt_5pct: 0.88, elevation_grid_m: [[88, 89]] },
      solar_flux: { max: 1300 }, buildings: { faces: [{ id: "a", plane_height_at_center_m: 6 }], imagery_date: "2026-01-01" },
    };
    api.on("POST", probe, () => ({ data: { ...metadata, imagery: { ...metadata.imagery, base64 } } }));
    const { client, server } = await connect(api);
    const params = { ...point, radius_m: 120, design_id: DESIGN, include_imagery: true, include_buildings: true, include_terrain: true };
    try {
      const result = await client.callTool({ name: "studio_inspect", arguments: { view: "site_probe", ...params } });
      expect(api.calls.find(c => c.path === probe)).toMatchObject({ body: params, headers: { "x-project-id": PROJECT } });
      const blocks = result.content as [{ text: string }, unknown];
      expect(blocks).toHaveLength(2);
      expect(blocks[1]).toEqual({ type: "image", mimeType: "image/png", data: base64 });
      expect(blocks[0].text).not.toContain("base64");
      expect(blocks[0].text).not.toContain(base64);
      expect(JSON.parse(blocks[0].text)).toMatchObject({ ...metadata, studio_url: expect.stringContaining(DESIGN) });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("uses the server MIME type at the image limit and preserves warnings above it", async () => {
    const imagery = { mime_type: "image/jpeg", base64: "abcd".repeat(1_000_000) };
    const api = new MockApi().on("POST", probe, () => envelope("p", "x", { imagery, warnings: ["No terrain"] }));
    const { server } = testServer(api);
    const inspect = (radius_m: number) => server.callTool("studio_inspect", { view: "site_probe", ...point, radius_m });
    const atLimit = await inspect(25);
    expect(atLimit.content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    imagery.base64 += "abcd";
    const oversized = await inspect(300);
    expect(oversized.content).toHaveLength(1);
    const json = JSON.parse(oversized.content.find(c => c.type === "text")!.text);
    expect(json.imagery).toEqual({ mime_type: "image/jpeg" });
    expect(json.warnings).toEqual(["No terrain", expect.stringContaining("Image omitted")]);
  });

  it("supports a read-only probe without overlay or image", async () => {
    const api = new MockApi().on("POST", probe, () => envelope("p", "x", { imagery: null, buildings: [] }));
    const { server } = testServer(api, { readOnly: true });
    const result = await server.callTool("studio_inspect", { view: "site_probe", ...point, include_imagery: false });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content.find(c => c.type === "text")!.text)).toMatchObject({ center: point, imagery: null, buildings: [] });
    expect(api.calls[0]?.body).toEqual({ ...point, include_imagery: false });
  });

  it.each(["studio.route_not_found", "studio.no_route"])("keeps preview roof details on %s", async code => {
    const building = { height: 10, faces: [{ pitch: 15 }], imagery_date: "2025-10-01" };
    const api = new MockApi().on("POST", preview, () => envelope("p", "x", building));
    api.on("POST", probe, () => error(404, "not_found_error", code, "Route not found"));
    const { server } = testServer(api);
    const input = { view: "site_probe", ...point, radius_m: 75 };
    const result = await call(server, "studio_inspect", input);
    expect(result.json).toMatchObject({ buildings: building, coverage: "partial", note: expect.stringContaining("404"), center: point });
    expect(api.calls.at(-1)?.body).toEqual(point);
    api.on("POST", probe, () => new Response(null, { status: 403 }));
    expect((await call(server, "studio_inspect", input)).json.status).toBe(403);
    expect(api.calls.filter(c => c.path === preview)).toHaveLength(1);
  });

  it.each(["studio.design_not_found", "studio.not_found"])("surfaces %s without trying a roof preview", async code => {
    const api = new MockApi().on("POST", probe, () => error(404, "not_found_error", code, "Design not found"));
    const result = await call(testServer(api).server, "studio_inspect", { view: "site_probe", ...point, design_id: DESIGN });
    expect(result.isError).toBe(true);
    expect(result.json).toMatchObject({ status: 404, error: code });
    expect(api.calls.some(c => c.path === preview)).toBe(false);
  });

  it.each([{ lat: 0 }, { ...point, lat: 92 }, { ...point, radius_m: 24 }, { ...point, radius_m: 301 }])("rejects bad coordinates or radius %j", async args => {
    const api = new MockApi();
    expect((await call(testServer(api).server, "studio_inspect", { view: "site_probe", ...args })).json.error).toBe("invalid_params");
    expect(api.calls).toHaveLength(0);
  });
});
