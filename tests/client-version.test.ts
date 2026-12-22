import semver from "semver";
import { expect, it } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { SERVER_VERSION } from "../src/server.js";
import { MockApi } from "./helpers/mock-api.js";
import { testServer } from "./helpers/server.js";

it("sends the packaged version on all services and credential-free downloads", async () => {
  const api = new MockApi();
  const { clients } = testServer(api).server;
  expect(SERVER_VERSION).toBe(manifest.version);
  for (const client of Object.values(clients)) {
    api.on("GET", new URL(client.baseUrl).pathname + "/version", () => ({}));
    await client.get("/version", { headers: { "X-Voltra-MCP-Version": "other" } });
  }
  api.files.set("/file", { bytes: new Uint8Array([1]), contentType: "application/pdf" });
  await clients.studio.downloadUrl("https://files.voltra.test/file");
  expect(api.calls).toHaveLength(4);
  for (const c of api.calls) expect(c.headers["x-voltra-mcp-version"]).toBe(manifest.version);
  expect(api.calls.at(-1)?.headers).toEqual({ accept: "*/*", "x-voltra-mcp-version": manifest.version });
});

const nextMinor = semver.inc(manifest.version, "minor")!;
it.each([
  [manifest.version, "false", false],
  ["0.1.0", "false", false],
  [nextMinor, "false", true],
  [semver.inc(manifest.version, "patch")!, "false", true],
  ["0.10.0", "false", true],
  [`v${manifest.version}-rc.1`, "false", false],
  [`v${nextMinor}-rc.1`, "false", true],
  [`${manifest.version}+build.1`, "false", false],
  ["invalid", "false", false],
  [manifest.version, "unknown", false],
  [manifest.version, "true", true],
] as const)("checks minimum %s with upgrade-required=%s", async (minimum, required, warn) => {
  const api = new MockApi().on("POST", "/voltra-studio/v2/documents/doc:inspect", () =>
    Response.json({ data: { attributes: {} } }, {
      headers: { "x-voltra-mcp-min-version": minimum, "x-voltra-mcp-upgrade-required": required },
    }));
  const result = await testServer(api).server.callTool("studio_inspect", { view: "documents", document_id: "doc" });
  expect(result.isError).toBeFalsy();
  expect(result.content).toHaveLength(warn ? 2 : 1);
  if (warn) expect(result.content[1]).toMatchObject({ text: expect.stringContaining("upgrade @voltra-energy/studio-mcp") });
});

it.each(["x-voltra-mcp-upgrade-required", "x-voltra-mcp-min-version"])("shows %s once across concurrent tool calls", async header => {
  const value = header.endsWith("version") ? nextMinor : "true";
  const api = new MockApi().on("POST", "/voltra-studio/v2/documents/doc:inspect", () =>
    Response.json({ data: { attributes: { text_excerpt: "data" } } }, { headers: { [header]: value } }));
  const { server } = testServer(api);
  const inspect = () => server.callTool("studio_inspect", { view: "documents", document_id: "doc" });
  const results = await Promise.all([inspect(), inspect()]);
  expect(results.every(r => !r.isError)).toBe(true);
  const notes = results.flatMap(r => r.content.slice(1));
  expect(notes).toEqual([{ type: "text", text: expect.stringContaining("upgrade @voltra-energy/studio-mcp") }]);
  if (value !== "true") expect(JSON.stringify(notes)).toContain(value);
  expect((await inspect()).content).toEqual([{ type: "text", text: expect.stringContaining("data") }]);
});

it("keeps API failures visible with an advisory and ignores an explicit false flag", async () => {
  let flag = "false";
  const api = new MockApi().on("POST", "/voltra-studio/v2/documents/doc:inspect", () =>
    Response.json({ error: { code: "studio.not_found" } }, { status: 404, headers: { "x-voltra-mcp-upgrade-required": flag } }));
  const { server } = testServer(api);
  const inspect = () => server.callTool("studio_inspect", { view: "documents", document_id: "doc" });
  expect((await inspect()).content).toHaveLength(1);
  flag = "true";
  const failure = await inspect();
  expect(failure.isError).toBe(true);
  expect(failure.content[0]).toMatchObject({ text: expect.stringContaining("studio.not_found") });
  expect(failure.content[1]).toMatchObject({ text: expect.stringContaining("upgrade") });
});
