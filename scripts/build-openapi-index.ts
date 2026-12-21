#!/usr/bin/env tsx
/**
 * Builds the compact operation index `studio_search` loads at runtime.
 *
 * Reads the per-path OpenAPI fragments of VoltraStudioService (one JSON file
 * per URL-encoded path under `openapi/paths/`), adds the Platform and
 * DeviceAsset endpoints declared in `scripts/extra-operations.json`, and
 * extracts compact JSON schemas for the `schemas` scope. The result is a
 * single JSON file small enough to ship with the package and load in a few
 * milliseconds.
 *
 *   pnpm run build:index [--openapi <dir>] [--out <file>]
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");

type Json = Record<string, unknown>;

export interface IndexedOperation {
  id: string;
  method: string;
  path: string;
  service: "studio" | "platform" | "assets";
  tag: string;
  domain: string;
  summary: string;
  effect: "read" | "write" | "command" | "irreversible";
  params: string[];
  body?: string[];
}

export interface OpenApiIndex {
  source: string;
  operations: IndexedOperation[];
  schemas: Record<string, unknown>;
}

const HTTP_METHODS = new Set(["get", "head", "post", "put", "patch", "delete"]);

const SCHEMA_SCOPES: Record<string, string[]> = {
  entities: ["SiteFeatureResource", "SiteMapResource", "SiteNodeResource", "EquipmentNodeResource", "DesignFacts"],
  sld: ["SingleLineDiagramResource", "SingleLineDiagramValidationResource", "SldViolation", "SldViolationFix", "ControlPowerPlan"],
  controls: ["DesignControlsResource", "DesignControlsCheckResource", "DesignControlsProposalResource", "ControlsProfilesResource", "DesignControlLogicResource"],
  cabinets: ["DesignCabinetsResource", "DesignCabinetsCheckResource", "DesignCabinetsProposalResource", "DesignWiringResource", "DesignWireNumbersResource"],
};

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function decodePath(fileName: string): string {
  return decodeURIComponent(fileName.replace(/\.json$/, ""));
}

function domainOf(path: string, tag: string): string {
  const fromTag = tag.replace(/^v[12]\s+/, "").trim();
  if (fromTag) return fromTag.replace(/\s+/g, "-");
  const seg = path.split("/").filter(Boolean)[1] ?? "";
  return seg.replace(/[{}:]/g, "").split(":")[0] ?? "misc";
}

function stripVendor(schema: unknown, components: Record<string, Json>, depth: number, seen: Set<string>): unknown {
  if (Array.isArray(schema)) return schema.map((s) => stripVendor(s, components, depth, seen));
  if (!schema || typeof schema !== "object") return schema;
  const src = schema as Json;
  if (typeof src.$ref === "string") {
    const name = src.$ref.split("/").pop() ?? "";
    if (depth <= 0 || seen.has(name) || !components[name]) return { $ref: name };
    return stripVendor(components[name], components, depth - 1, new Set([...seen, name]));
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(src)) {
    if (k.startsWith("x-") || k === "example" || k === "examples" || k === "title") continue;
    if (k === "description" && typeof v === "string" && v.length > 100) {
      out[k] = `${v.slice(0, 97)}...`;
      continue;
    }
    out[k] = stripVendor(v, components, depth, seen);
  }
  return out;
}

function bodyKeys(op: Json, components: Record<string, Json>): string[] | undefined {
  const rb = op.requestBody as Json | undefined;
  const content = rb?.content as Record<string, Json> | undefined;
  const json = content?.["application/json"]?.schema as Json | undefined;
  if (!json) return undefined;
  let schema: Json | undefined = json;
  if (typeof json.$ref === "string") schema = components[json.$ref.split("/").pop() ?? ""];
  const props = schema?.properties as Json | undefined;
  if (!props) return undefined;
  return Object.keys(props).sort();
}

function loadComponents(openapiDir: string): Record<string, Json> {
  const dir = join(openapiDir, "components", "schemas");
  const out: Record<string, Json> = {};
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    out[f.replace(/\.json$/, "")] = JSON.parse(readFileSync(join(dir, f), "utf8")) as Json;
  }
  return out;
}

export function buildIndex(openapiDir: string): OpenApiIndex {
  const components = loadComponents(openapiDir);
  const pathsDir = join(openapiDir, "paths");
  const operations: IndexedOperation[] = [];

  for (const file of readdirSync(pathsDir).sort()) {
    if (!file.endsWith(".json")) continue;
    const path = decodePath(file);
    const item = JSON.parse(readFileSync(join(pathsDir, file), "utf8")) as Record<string, Json>;
    for (const [method, op] of Object.entries(item)) {
      if (!HTTP_METHODS.has(method)) continue;
      const tag = String((op.tags as string[] | undefined)?.[0] ?? "");
      const params = ((op.parameters as Json[] | undefined) ?? [])
        .filter((p) => p.in === "path" || p.in === "query")
        .map((p) => String(p.name));
      const effect = (op["x-voltra-effect"] as IndexedOperation["effect"] | undefined) ?? (method === "get" || method === "head" ? "read" : "write");
      const entry: IndexedOperation = {
        id: String(op.operationId ?? `${method}:${path}`),
        method: method.toUpperCase(),
        path,
        service: "studio",
        tag,
        domain: domainOf(path, tag),
        summary: String(op.summary ?? "").trim(),
        effect,
        params,
      };
      const body = bodyKeys(op, components);
      if (body && body.length > 0) entry.body = body;
      operations.push(entry);
    }
  }

  const extrasFile = join(here, "extra-operations.json");
  if (existsSync(extrasFile)) {
    const extras = JSON.parse(readFileSync(extrasFile, "utf8")) as IndexedOperation[];
    operations.push(...extras);
  }

  // Transitional snapshots from #11288 and #11291. The service spec wins
  // per route, including when only one of the two PRs has landed.
  const routes = new Set(operations.map(op => `${op.service} ${op.method} ${op.path}`));
  const fallbacks = JSON.parse(readFileSync(join(here, "studio-fallbacks.json"), "utf8")) as IndexedOperation[];
  for (const op of fallbacks) {
    if (!routes.has(`${op.service} ${op.method} ${op.path}`)) operations.push(op);
  }
  operations.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ids = new Set<string>();
  for (const op of operations) {
    if (ids.has(op.id)) throw new Error(`Duplicate operationId: ${op.id}`);
    ids.add(op.id);
  }

  const schemas: Record<string, unknown> = {};
  for (const [scope, names] of Object.entries(SCHEMA_SCOPES)) {
    const group: Record<string, unknown> = {};
    for (const name of names) {
      if (components[name]) group[name] = stripVendor(components[name], components, 1, new Set([name]));
    }
    schemas[scope] = group;
  }

  return {
    source: openapiDir.replace(/^.*\/(Services\/.*)$/, "$1"),
    operations,
    schemas,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const openapiDir = resolve(arg("--openapi") ?? join(packageRoot, "..", "..", "Services", "VoltraStudioService", "openapi"));
  const out = resolve(arg("--out") ?? join(packageRoot, "index", "openapi-index.json"));
  const index = buildIndex(openapiDir);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(index));
  const bytes = Buffer.byteLength(JSON.stringify(index));
  const byService = index.operations.reduce<Record<string, number>>((acc, op) => {
    acc[op.service] = (acc[op.service] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`openapi index: ${index.operations.length} operations (${JSON.stringify(byService)}), ${Object.keys(index.schemas).length} schema scopes, ${(bytes / 1024).toFixed(1)} KiB -> ${out}`);
}
