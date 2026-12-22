import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundOutput, DEFAULT_MAX_INLINE_BYTES, summariseJson } from "../src/middleware/bounded-output.js";

describe("bounded output", () => {
  const artifactDir = mkdtempSync(join(tmpdir(), "bounded-"));

  it("passes small JSON through unchanged", () => {
    const r = boundOutput({ json: { a: 1, b: [1, 2] } }, { artifactDir });
    expect(r.text).toBe('{"a":1,"b":[1,2]}');
    expect(r.spilled).toBeUndefined();
  });

  it("spills anything over 16 KiB to a file and returns path + summary", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ id: `node_${i}`, kind: "breaker", label: `Breaker ${i} with a longish label` }));
    const r = boundOutput({ json: { design_id: "d1", nodes: rows } }, { artifactDir, label: "studio_inspect" });
    expect(r.spilled).toBeDefined();
    expect(Buffer.byteLength(r.text)).toBeLessThan(DEFAULT_MAX_INLINE_BYTES);
    const notice = JSON.parse(r.text) as { truncated: boolean; artifact: { path: string; bytes: number; content_type: string }; summary: Record<string, unknown>; preview: string };
    expect(notice.truncated).toBe(true);
    expect(notice.artifact.content_type).toBe("application/json");
    expect(notice.artifact.path.startsWith(artifactDir)).toBe(true);
    expect(notice.artifact.path).toContain("studio_inspect");
    expect(existsSync(notice.artifact.path)).toBe(true);
    const full = JSON.parse(readFileSync(notice.artifact.path, "utf8")) as { nodes: unknown[] };
    expect(full.nodes).toHaveLength(2000);
    expect(notice.summary).toMatchObject({ design_id: "d1", nodes: "array[2000]" });
    expect(notice.preview.length).toBeLessThanOrEqual(1024);
  });

  it("spills large text as .txt", () => {
    const r = boundOutput({ text: "x".repeat(20_000) }, { artifactDir, label: "weird/label name" });
    expect(r.spilled?.content_type).toBe("text/plain");
    expect(r.spilled?.path.endsWith(".txt")).toBe(true);
    expect(r.spilled?.path).not.toContain("/label");
  });

  it("honours a custom cap", () => {
    const r = boundOutput({ json: { s: "y".repeat(3000) } }, { artifactDir, maxBytes: 1024 });
    expect(r.spilled?.bytes).toBeGreaterThan(1024);
  });

  it("summarises nested JSON shapes", () => {
    expect(summariseJson({ a: [1, 2, 3], b: { c: { d: 1 } }, s: "short", long: "z".repeat(100) })).toEqual({ a: "array[3]", b: { c: "object{1}" }, s: "short", long: `${"z".repeat(77)}...` });
  });
});

it.each([16 * 1024, 1500, 512, 256, 48, 2, 1])("bounds final UTF-8 JSON at %i bytes with nested and escaped content", maxBytes => {
  const artifactDir = mkdtempSync(join(tmpdir(), "bounded-"));
  const nested = (v: unknown) => Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["🔆" + i, v]));
  for (const json of [nested(nested("界".repeat(80))), { note: '☀️"\n'.repeat(8000) }]) {
    const result = boundOutput({ json }, { artifactDir, maxBytes });
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(maxBytes);
    const notice = JSON.parse(result.text);
    if (maxBytes >= 256) expect(notice.artifact.path).toEqual(result.spilled?.path);
    expect(readFileSync(result.spilled!.path, "utf8")).toEqual(JSON.stringify(json));
  }
});
