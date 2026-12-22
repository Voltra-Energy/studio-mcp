import { isDeepStrictEqual } from "node:util";
import { ToolInputError } from "../types.js";

const layoutCollections = ["buildings", "levels", "rooms", "yards", "placements", "routes"];
type Fields = Record<string, unknown>;
type Edit = { collection: string; id: string } & (
  | { create: Fields }
  | { set?: Fields; unset?: string[] }
  | { delete: true }
);

function records(collection: string, rows: unknown) {
  const result = new Map<string, Fields>();
  if (rows == null) return result;
  if (!Array.isArray(rows)) throw new ToolInputError("Unreadable " + collection);
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id.trim() || result.has(row.id)) {
      throw new ToolInputError("Missing or duplicate id in " + collection);
    }
    const { id, ...fields } = row;
    result.set(id, fields);
  }
  return result;
}

// Compare exactly what would be serialized. Ordered geometry and nested values
// are indivisible fields. An omitted field is distinct from an explicit null.
function changes(collection: string, before: unknown, after: unknown): Edit[] {
  const prev = records(collection, before);
  const next = records(collection, after === undefined ? undefined : JSON.parse(JSON.stringify(after)));
  const edits: Edit[] = [];
  for (const [id, fields] of next) {
    const original = prev.get(id);
    if (!original) {
      edits.push({ collection, id, create: fields });
      continue;
    }
    const set = Object.fromEntries(Object.entries(fields).filter(([k, v]) => !isDeepStrictEqual(v, original[k])));
    const unset = Object.keys(original).filter(k => !Object.hasOwn(fields, k));
    if (Object.keys(set).length || unset.length) {
      edits.push({ collection, id, ...(Object.keys(set).length ? { set } : {}), ...(unset.length ? { unset } : {}) });
    }
  }
  for (const id of prev.keys()) if (!next.has(id)) edits.push({ collection, id, delete: true });
  return edits;
}

export function geometryEdits(before: Fields, after: Fields, layout = false) {
  const edits = changes("entities", before.entities, after.entities);
  if (!layout) return { edits };
  const prev = before.layout as Fields | undefined;
  const next = after.layout as Fields;
  if (prev != null && prev.schema !== next.schema) throw new ToolInputError("Unsupported layout schema");
  for (const key of layoutCollections) edits.push(...changes(key, prev?.[key], next[key]));
  return { edits, ...(prev == null ? { layout_origin: { siteId: next.siteId, geo: next.geo } } : {}) };
}
