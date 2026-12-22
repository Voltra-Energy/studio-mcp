import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MCPToolRegistry } from "../src/middleware/registry.js";
import type { ToolDefinition } from "../src/types.js";
import { MockApi, DESIGN, ORG } from "./helpers/mock-api.js";
import { call, testServer, TEST_API_KEY } from "./helpers/server.js";

const echoSchema = z.object({ design_id: z.string(), note: z.string().optional(), dry_run: z.boolean().default(false) });
const echo: ToolDefinition<typeof echoSchema.shape> = {
  name: "echo_write",
  pack: "core",
  title: "Echo",
  description: "echo",
  inputSchema: echoSchema,
  mutates: (i) => !i.dry_run,
  annotations: { readOnlyHint: false, destructiveHint: false },
  async handler(input) {
    return { json: { got: input } };
  },
};
const extraPackTool: ToolDefinition<typeof echoSchema.shape> = { ...echo, name: "echo_extra", pack: "extra" };

describe("registry pipeline", () => {
  it("rewrites aliases, resolves names and passes canonical args to the handler", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { tools: [echo as never] });
    const r = await call(server, "echo_write", { designId: "Garlic Solar Package", dryRun: true });
    expect(r.isError).toBe(false);
    expect(r.json.got).toEqual({ design_id: DESIGN, dry_run: true });
  });

  it("rejects unknown keys naming the declared ones", async () => {
    const { server } = testServer(new MockApi(), { tools: [echo as never] });
    const r = await call(server, "echo_write", { design_id: DESIGN, colour: "red" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: "invalid_params" });
    expect(String(r.json.message)).toContain("'colour'");
    expect(String(r.json.message)).toContain("design_id");
  });

  it("returns zod issues for wrong types", async () => {
    const { server } = testServer(new MockApi(), { tools: [echo as never] });
    const r = await call(server, "echo_write", { design_id: DESIGN, note: 42 });
    expect(r.isError).toBe(true);
    expect(String(r.json.message)).toContain("note");
  });

  it("surfaces didYouMean when a design name does not resolve", async () => {
    const { server } = testServer(new MockApi(), { tools: [echo as never] });
    const r = await call(server, "echo_write", { design_id: "Garlic Solar Pakage" });
    expect(r.isError).toBe(true);
    expect(String(r.json.message)).toContain("Did you mean: Garlic Solar Package");
    expect((r.json.details as { didYouMean: unknown[] }).didYouMean[0]).toMatchObject({ id: DESIGN });
  });

  it("blocks mutating calls in --read-only and lets dry_run through", async () => {
    const { server } = testServer(new MockApi(), { tools: [echo as never], readOnly: true });
    const blocked = await call(server, "echo_write", { design_id: DESIGN });
    expect(blocked.isError).toBe(true);
    expect(blocked.json).toMatchObject({ error: "read_only" });
    const allowed = await call(server, "echo_write", { design_id: DESIGN, dry_run: true });
    expect(allowed.isError).toBe(false);
  });

  it("gates tools by pack", () => {
    const reg = new MCPToolRegistry({ enabledPacks: ["core"] });
    reg.register(echo as never).register(extraPackTool as never);
    expect(reg.list().map((t) => t.name)).toEqual(["echo_write"]);
    reg.setPackEnabled("extra", true);
    expect(reg.list().map((t) => t.name)).toEqual(["echo_extra", "echo_write"]);
    expect(reg.packs()).toEqual(["core", "extra"]);
  });

  it("answers unknown tools with the available list", async () => {
    const { server } = testServer(new MockApi());
    const r = await call(server, "nope", {});
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: "unknown_tool" });
    expect(r.json.available).toContain("studio_inspect");
  });

  it("never lets the API key through in outputs or errors", async () => {
    const api = new MockApi();
    api.on("GET", "/voltra-studio/v2/leak", (c) => ({ data: { attributes: { echoed: c.headers["x-api-key"], auth: `Bearer ${TEST_API_KEY}` } } }));
    const leak: ToolDefinition<Record<string, never>> = {
      name: "leak",
      pack: "core",
      title: "leak",
      description: "leak",
      inputSchema: z.object({}),
      mutates: false,
      annotations: { readOnlyHint: true, destructiveHint: false },
      async handler(_i, ctx) {
        const res = await ctx.clients.studio.get("/v2/leak");
        return { json: res.body };
      },
    };
    const { server } = testServer(api, { tools: [leak as never] });
    const r = await call(server, "leak", {});
    expect(r.text).not.toContain(TEST_API_KEY);
    expect(r.text).toContain("[REDACTED]");
  });

  it("redacts before spilling, so the artifact on disk never holds a secret", async () => {
    const api = new MockApi();
    const secret = "vk_test_secret_123456"; // gitleaks:allow
    const big: ToolDefinition<Record<string, never>> = {
      name: "big",
      pack: "core",
      title: "big",
      description: "big",
      inputSchema: z.object({}),
      mutates: false,
      annotations: { readOnlyHint: true, destructiveHint: false },
      async handler() {
        return { json: { key: secret, auth: `Bearer ${TEST_API_KEY}`, rows: Array.from({ length: 800 }, (_, i) => ({ i, key: secret, note: `row ${i} carries ${secret}` })) } };
      },
    };
    const { server } = testServer(api, { tools: [big as never] });
    const r = await call(server, "big", {});
    expect(r.json.truncated).toBe(true);
    expect(r.text).not.toContain(secret);
    expect(r.text).not.toContain(TEST_API_KEY);
    expect(String(r.json.preview)).toContain("vk_[REDACTED]");
    const onDisk = readFileSync(String((r.json.artifact as { path: string }).path), "utf8");
    expect(onDisk.length).toBeGreaterThan(16 * 1024);
    expect(onDisk).not.toContain(secret);
    expect(onDisk).not.toContain(TEST_API_KEY);
    expect(onDisk).toContain("vk_[REDACTED]");
    expect(onDisk).toContain("Bearer [REDACTED]");
  });

  it("validates and applies the read-only gate before any name lookup", async () => {
    const api = new MockApi();
    const { server } = testServer(api, { tools: [echo as never], readOnly: true });
    const before = api.calls.length;
    const blocked = await call(server, "echo_write", { design_id: "Garlic Solar Package" });
    expect(blocked.json).toMatchObject({ error: "read_only" });
    const invalid = await call(server, "echo_write", { design_id: "Garlic Solar Package", note: 42 });
    expect(invalid.json).toMatchObject({ error: "invalid_params" });
    expect(api.calls.length).toBe(before);
  });

  it("sends x-api-key and x-organization-id, not a bearer, for a vk_ key", async () => {
    const api = new MockApi();
    const { server } = testServer(api);
    await call(server, "studio_inspect", { view: "projects" });
    const platform = api.calls.find((c) => c.path === "/platform/v1/projects")!;
    expect(platform.headers["x-api-key"]).toBe(TEST_API_KEY);
    expect(platform.headers.authorization).toBeUndefined();
    expect(platform.headers["x-organization-id"]).toBeDefined();
  });
});

it("resolves the configured workspace unscoped and honors explicit overrides", async () => {
  const api = new MockApi();
  const { server } = testServer(api, { env: { VOLTRA_ORG_ID: "Garlic Energy" } });
  const r = await call(server, "studio_inspect", { view: "projects" });
  expect(r.json.org_id).toBe(ORG);
  expect(api.calls[0]?.path).toBe("/platform/v1/organizations");
  expect(api.calls[0]?.headers["x-organization-id"]).toBeUndefined();
  expect(api.calls[1]?.headers["x-organization-id"]).toBe(ORG);
  await call(server, "studio_inspect", { view: "projects", org_id: "Onion Power" });
  expect(api.calls.at(-1)?.headers["x-organization-id"]).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  await call(server, "studio_search", { scope: "catalog", query: "inv" });
  for (const c of api.calls.slice(-2)) expect(c.headers["x-organization-id"]).toBe(ORG);
});

it("refuses writes when the plugin sets VOLTRA_MCP_READ_ONLY", async () => {
  const api = new MockApi();
  const { server } = testServer(api, { env: { VOLTRA_MCP_READ_ONLY: "1" } });
  const r = await call(server, "studio_mutate", { design_id: DESIGN, tab: "controls", expected_version: 3, operations: [{ op: "generate", persist: true }] });
  expect(r.json.error).toBe("read_only");
  expect(api.calls).toHaveLength(0);
});
