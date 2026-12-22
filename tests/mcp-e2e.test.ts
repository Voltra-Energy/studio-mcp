import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createWorkerHandler } from "../src/transports/http-worker.js";
import { DESIGN, MockApi, ORG } from "./helpers/mock-api.js";
import { testServer, TEST_API_KEY } from "./helpers/server.js";

describe("MCP protocol end to end", () => {
  it("lists six tools and calls one through a real MCP client", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.mcp.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["studio_analyze", "studio_execute", "studio_export", "studio_inspect", "studio_mutate", "studio_search"]);
    expect(tools.tools.find((t) => t.name === "studio_mutate")!.annotations).toMatchObject({ readOnlyHint: false });

    const result = await client.callTool({ name: "studio_inspect", arguments: { view: "projects" } });
    expect(result.isError).toBeFalsy();
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ view: "projects", count: 2 });

    const bad = await client.callTool({ name: "studio_inspect", arguments: { view: "summary", bogus: 1 } });
    expect(bad.isError).toBe(true);

    const exec = await client.callTool({ name: "studio_execute", arguments: { code: `const d = await studio.get("/v1/designs/${DESIGN}"); return { name: d.attributes.name, link: deepLink({ design_id: "${DESIGN}", context: "sld" }) };` } });
    const execJson = JSON.parse((exec.content as { text: string }[])[0]!.text) as { ok: boolean; result: { name: string; link: string } };
    expect(execJson.ok).toBe(true);
    expect(execJson.result.name).toBe("Garlic Solar Package");
    expect(execJson.result.link).toContain("context=sld");
    expect(JSON.stringify(exec)).not.toContain(TEST_API_KEY);
    await client.close();
    await server.close();
  });

  const hints = (server: ReturnType<typeof testServer>["server"]) => Object.fromEntries(server.listTools().map((t) => [t.name, { readOnlyHint: t.annotations.readOnlyHint, destructiveHint: t.annotations.destructiveHint }]));

  it("annotates each tool by what it does, not by the --read-only gate", () => {
    const { server } = testServer(new MockApi());
    expect(hints(server)).toEqual({
      studio_search: { readOnlyHint: true, destructiveHint: false },
      studio_inspect: { readOnlyHint: true, destructiveHint: false },
      studio_mutate: { readOnlyHint: false, destructiveHint: true },
      studio_analyze: { readOnlyHint: false, destructiveHint: false },
      studio_export: { readOnlyHint: false, destructiveHint: false },
      studio_execute: { readOnlyHint: false, destructiveHint: true },
    });
    const ro = testServer(new MockApi(), { readOnly: true });
    expect(hints(ro.server)).toEqual({
      studio_search: { readOnlyHint: true, destructiveHint: false },
      studio_inspect: { readOnlyHint: true, destructiveHint: false },
      studio_mutate: { readOnlyHint: false, destructiveHint: true },
      studio_analyze: { readOnlyHint: true, destructiveHint: false },
      studio_export: { readOnlyHint: false, destructiveHint: false },
      studio_execute: { readOnlyHint: true, destructiveHint: false },
    });
    for (const t of ro.server.listTools()) expect(t.annotations).toMatchObject({ title: t.title, openWorldHint: true });
  });

  it("enforces --read-only inside studio_execute", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { readOnly: true });
    const res = await server.callTool("studio_execute", { code: `const ok = await studio.get("/v1/designs/${DESIGN}"); try { await studio.post("/v1/designs", { name: "x" }); return "wrote" } catch (e) { return { blocked: e.message, status: e.status } }` });
    const json = JSON.parse(res.content.find(c => c.type === "text")!.text) as { ok: boolean; result: { blocked: string; status: number }; read_only: boolean; mutated: boolean };
    expect(json.ok).toBe(true);
    expect(json.result.blocked).toContain("read-only mode");
    expect(json.result.status).toBe(403);
    expect(json.read_only).toBe(true);
    expect(json.mutated).toBe(false);
    expect(api.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("serves the Streamable HTTP worker handler with a Fetch Request", async () => {
    const api = new MockApi();
    const handler = createWorkerHandler({ fetch: api.fetch });
    const env = { VOLTRA_ENV: "dev", VOLTRA_API_URL: "https://api.voltra.test", VOLTRA_API_KEY: TEST_API_KEY, VOLTRA_MCP_READ_ONLY: "1", HOME: "/tmp" };
    const init = await handler.fetch(
      new Request("https://worker.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
      }),
      env,
    );
    expect(init.status).toBe(200);
    const initJson = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe("voltra-studio-mcp");

    const list = await handler.fetch(
      new Request("https://worker.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
      env,
    );
    const listJson = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(listJson.result.tools).toHaveLength(6);

    expect((await handler.fetch(new Request("https://worker.test/other"), env)).status).toBe(404);
    const info = await handler.fetch(new Request("https://worker.test/mcp"), env);
    expect(((await info.json()) as { transport: string }).transport).toBe("streamable-http");
  });

  it("with allowRequestBearer the caller's bearer is the only credential, and a missing one is 401", async () => {
    const api = new MockApi();
    const handler = createWorkerHandler({ fetch: api.fetch, allowRequestBearer: true });
    const env = { VOLTRA_ENV: "dev", VOLTRA_API_URL: "https://api.voltra.test", VOLTRA_API_KEY: TEST_API_KEY, VOLTRA_BEARER_TOKEN: "binding-token-should-never-be-used", VOLTRA_ORG_ID: ORG, HOME: "/tmp" };
    const rpc = (body: unknown, headers: Record<string, string> = {}) => new Request("https://worker.test/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
    const callProjects = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_inspect", arguments: { view: "projects" } } };

    const missing = await handler.fetch(rpc(callProjects), env);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");
    expect(api.calls).toHaveLength(0);

    const token = "caller-session-token-0123456789abcdef";
    const res = await handler.fetch(rpc(callProjects, { authorization: `Bearer ${token}` }), env);
    expect(res.status).toBe(200);
    const upstream = api.calls.find((c) => c.path === "/platform/v1/projects")!;
    expect(upstream.headers.authorization).toBe(`Bearer ${token}`);
    expect(upstream.headers["x-api-key"]).toBeUndefined();
    expect(JSON.stringify(api.calls)).not.toContain("binding-token-should-never-be-used");
    expect(JSON.stringify(api.calls)).not.toContain(TEST_API_KEY);
  });
});
