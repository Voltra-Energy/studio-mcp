import { describe, expect, it } from "vitest";
import { MockApi } from "./helpers/mock-api.js";
import { testServer } from "./helpers/server.js";

describe("tool definitions stay small", () => {
  const { server } = testServer(new MockApi());
  const tools = server.listTools();

  it("exposes exactly the six core tools", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(["studio_analyze", "studio_execute", "studio_export", "studio_inspect", "studio_mutate", "studio_search"]);
  });

  it("serialises every tool definition in under 10 KB / ~2,500 tokens", () => {
    const json = JSON.stringify(tools);
    const bytes = Buffer.byteLength(json);
    const approxTokens = Math.ceil(bytes / 4);
    expect(bytes).toBeLessThan(10 * 1024);
    expect(approxTokens).toBeLessThan(2500);
  });

  it("keeps the input schemas alone under ~2,000 tokens", () => {
    const schemas = JSON.stringify(tools.map((t) => t.inputSchema));
    expect(Math.ceil(Buffer.byteLength(schemas) / 4)).toBeLessThan(2000);
  });

  it("marks read-only tools with readOnlyHint and the mutator without it", () => {
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.studio_inspect!.readOnlyHint).toBe(true);
    expect(byName.studio_search!.readOnlyHint).toBe(true);
    expect(byName.studio_mutate!.readOnlyHint).toBe(false);
  });

  it("every schema is a JSON object schema with properties and no $schema noise", () => {
    for (const t of tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema).toHaveProperty("properties");
      expect(t.inputSchema).not.toHaveProperty("$schema");
    }
  });
});
