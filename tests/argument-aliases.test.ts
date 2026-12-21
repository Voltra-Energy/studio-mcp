import { describe, expect, it } from "vitest";
import { applyArgumentAliases, describeUnknownKeys } from "../src/middleware/argument-aliases.js";

const schema = {
  type: "object",
  properties: {
    design_id: { type: "string" },
    project_id: { type: "string" },
    view: { type: "string" },
    dry_run: { type: "boolean" },
    operations: { type: "array", items: { type: "object", properties: { op: { type: "string" }, cabinet_id: { type: "string" } } } },
  },
};

describe("argument aliases", () => {
  it("canonicalises designId / design / id onto design_id", () => {
    for (const alias of ["designId", "design", "id"]) {
      const r = applyArgumentAliases({ [alias]: "Garlic", view: "summary" }, schema);
      expect(r.args).toEqual({ design_id: "Garlic", view: "summary" });
      expect(r.rewritten).toEqual({ [alias]: "design_id" });
      expect(r.unknown).toEqual([]);
    }
  });

  it("maps projectId/project, mode (for view) and dryRun", () => {
    const r = applyArgumentAliases({ projectId: "p1", mode: "map", dryRun: true, design_id: "d" }, schema);
    expect(r.args).toEqual({ project_id: "p1", view: "map", dry_run: true, design_id: "d" });
  });

  it("keeps the canonical value when both canonical and alias are present", () => {
    const r = applyArgumentAliases({ design_id: "canonical", designId: "alias" }, schema);
    expect(r.args.design_id).toBe("canonical");
    expect(r.args).not.toHaveProperty("designId");
  });

  it("fills a null canonical from the alias", () => {
    const r = applyArgumentAliases({ design_id: null, designId: "alias" }, schema);
    expect(r.args.design_id).toBe("alias");
  });

  it("recurses into array items against the item schema", () => {
    const r = applyArgumentAliases({ design_id: "d", operations: [{ op: "x", cabinetId: "cab:1" }, { op: "y", cabinet: "cab:2" }] }, schema);
    expect(r.args.operations).toEqual([
      { op: "x", cabinet_id: "cab:1" },
      { op: "y", cabinet_id: "cab:2" },
    ]);
  });

  it("reports keys that are neither declared nor aliases", () => {
    const r = applyArgumentAliases({ design_id: "d", colour: "red", wibble: 1 }, schema);
    expect(r.unknown).toEqual(["colour", "wibble"]);
    const msg = describeUnknownKeys("studio_inspect", r.unknown, schema);
    expect(msg).toContain("Unknown parameters 'colour', 'wibble' for tool 'studio_inspect'");
    expect(msg).toContain("design_id");
  });

  it("does not rewrite a key the schema declares even if it is an alias elsewhere", () => {
    const s = { type: "object", properties: { id: { type: "string" }, design_id: { type: "string" } } };
    const r = applyArgumentAliases({ id: "keep-me" }, s);
    expect(r.args).toEqual({ id: "keep-me" });
  });

  it("passes everything through when the schema allows additional properties", () => {
    const r = applyArgumentAliases({ anything: 1 }, { type: "object", properties: {}, additionalProperties: true });
    expect(r.unknown).toEqual([]);
  });
});
