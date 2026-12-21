/**
 * Canonicalises intuitive parameter aliases against a tool's JSON schema.
 *
 * Each alias group is an equivalence class. The canonical key for a given
 * tool is the first group member its schema declares, so `id` becomes
 * `design_id` on one tool and `cabinet_id` on another. A key the schema
 * itself declares is never rewritten; when both canonical and alias are
 * present the canonical value wins. Keys that are neither declared nor an
 * alias of a declared key are reported so the caller can reject them.
 */

export const ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["design_id", "designId", "design", "id"],
  ["org_id", "orgId", "org", "organization_id", "organizationId", "organization"],
  ["project_id", "projectId", "project"],
  ["site_id", "siteId", "site"],
  ["cabinet_id", "cabinetId", "cabinet"],
  ["entity_id", "entityId", "entity", "node_id", "nodeId", "node"],
  ["expected_version", "expectedVersion", "version", "revision", "expectedRevision"],
  ["dry_run", "dryRun", "preview", "simulate"],
  ["query", "q", "search", "keyword", "keywords", "text"],
  ["limit", "max", "maxResults", "max_results", "top"],
  ["view", "mode", "kind"],
  ["scope", "domain", "area"],
  ["checks", "check", "analyses", "analysis", "studies", "study"],
  ["artifact", "deliverable", "format", "kind"],
  ["operations", "ops", "edits", "changes", "mutations"],
  ["code", "source", "script", "fn", "function", "js"],
  ["tab", "panel"],
  ["out_dir", "outDir", "output_dir", "outputDir", "dir", "directory"],
];

export interface JsonSchemaLike {
  properties?: Record<string, JsonSchemaLike>;
  items?: JsonSchemaLike;
  additionalProperties?: boolean | JsonSchemaLike;
  anyOf?: JsonSchemaLike[];
  oneOf?: JsonSchemaLike[];
  type?: string | string[];
}

export interface AliasResult {
  args: Record<string, unknown>;
  /** `{ alias -> canonical }` for every rewrite performed at the top level. */
  rewritten: Record<string, string>;
  /** Top-level keys the schema does not declare and no alias group explains. */
  unknown: string[];
}

function schemaProperties(schema: JsonSchemaLike | undefined): Record<string, JsonSchemaLike> | undefined {
  if (!schema) return undefined;
  if (schema.properties) return schema.properties;
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const merged: Record<string, JsonSchemaLike> = {};
    for (const v of variants) Object.assign(merged, schemaProperties(v) ?? {});
    return Object.keys(merged).length > 0 ? merged : undefined;
  }
  return undefined;
}

function canonicalise(value: unknown, schema: JsonSchemaLike | undefined, rewritten: Record<string, string> | null): unknown {
  if (Array.isArray(value)) {
    const itemSchema = schema?.items;
    return value.map((v) => canonicalise(v, itemSchema, null));
  }
  if (!value || typeof value !== "object") return value;
  const props = schemaProperties(schema);
  if (!props) return value;

  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const group of ALIAS_GROUPS) {
    const canonical: string | undefined = group.find((k) => k in props);
    if (!canonical) continue;
    for (const alias of group) {
      if (alias === canonical || alias in props || !(alias in out)) continue;
      if (out[canonical] === undefined || out[canonical] === null) {
        out[canonical] = out[alias];
        if (rewritten) rewritten[alias] = canonical;
      }
      delete out[alias];
    }
  }
  for (const [key, sub] of Object.entries(props)) {
    if (key in out) out[key] = canonicalise(out[key], sub, null);
  }
  return out;
}

export function applyArgumentAliases(args: Record<string, unknown>, schema: JsonSchemaLike): AliasResult {
  const rewritten: Record<string, string> = {};
  const normalised = canonicalise(args, schema, rewritten) as Record<string, unknown>;
  const props = schemaProperties(schema) ?? {};
  const allowsExtra = schema.additionalProperties === true || (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null);
  const unknown = allowsExtra ? [] : Object.keys(normalised).filter((k) => !(k in props)).sort();
  return { args: normalised, rewritten, unknown };
}

export function describeUnknownKeys(tool: string, unknown: string[], schema: JsonSchemaLike): string {
  const declared = Object.keys(schemaProperties(schema) ?? {}).sort();
  const plural = unknown.length === 1 ? "parameter" : "parameters";
  return `Unknown ${plural} ${unknown.map((k) => `'${k}'`).join(", ")} for tool '${tool}'. Declared: ${declared.join(", ")}.`;
}
