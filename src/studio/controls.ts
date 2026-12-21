import { z } from "zod";
import { ToolInputError } from "../types.js";

const id = z.string().regex(/\S/);
const object = z.record(z.string(), z.unknown());
const label = z.strictObject({
  collection: z.enum(["devices", "networks", "signals", "functions", "cabinets", "panels"]),
  id, label: id,
});
const wire = z.strictObject({ collection: z.literal("wires"), id, number: id.optional(), note: z.string().optional() })
  .refine(e => e.number !== undefined || e.note !== undefined, "Supply number or note");
const edit = z.union([label, wire]);
type Edit = z.infer<typeof edit>;
const persist = { persist: z.boolean().optional() };

export const controlOps = z.array(z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("patch"), section: z.enum(["controls", "cabinets"]), edits: z.array(edit).min(1) }),
  z.strictObject({ op: z.literal("generate"), ...persist, topology_id: id.optional(), settings: object.optional() }),
  z.strictObject({ op: z.literal("cabinets_generate"), ...persist, settings: object.optional(), add: z.array(z.looseObject({ kind: id })).optional() }),
  z.strictObject({ op: z.literal("wiring_number"), ...persist, cabinets: object.optional(), controls: object.optional() }),
]).superRefine((op, ctx) => {
  if (op.op === "wiring_number" && op.persist && (op.controls || op.cabinets)) {
    ctx.addIssue({ code: "custom", message: "Custom wire inputs are preview-only. Persist numbers from stored sections." });
  }
  if (op.op !== "patch") return;
  const seen = new Set<string>();
  for (const e of op.edits) {
    const section = ["cabinets", "panels", "wires"].includes(e.collection) ? "cabinets" : "controls";
    const key = e.collection + ":" + e.id;
    if (section !== op.section || seen.has(key)) ctx.addIssue({ code: "custom", message: "Invalid or duplicate target " + key });
    seen.add(key);
  }
}));

export function controlSettings(section: unknown, patch: Record<string, unknown>) {
  const current = object.safeParse(section);
  const held = object.safeParse(current.success ? current.data.settings : undefined);
  if (!held.success) return patch;
  const settings = { ...held.data, ...patch };
  if (patch.requirements !== undefined) {
    const old = object.safeParse(held.data.requirements);
    const changes = object.safeParse(patch.requirements);
    if (!changes.success) throw new ToolInputError("Supply requirements by preset id");
    settings.requirements = { ...(old.success ? old.data : {}), ...changes.data };
  }
  return settings;
}

const rows = z.array(object);
const generated = {
  controls: z.looseObject({
    schema: z.literal("studio.controls/2"), topology_id: id, basis: object, settings: object, power: object,
    devices: rows, networks: rows, memberships: rows, signals: rows, functions: rows, allocations: rows,
  }),
  cabinets: z.looseObject({
    schema: z.literal("studio.cabinets/1"), basis: object, settings: object,
    cabinets: rows, panels: rows, feeds: rows, members: rows, circuits: rows,
  }),
};

export function checkProposal(section: keyof typeof generated, value: unknown) {
  if (!generated[section].safeParse(value).success) {
    throw new Error("Incomplete or unsupported " + section + " proposal. No replacement sent.");
  }
}

export function numberEdits(numbers: unknown[]): Edit[] {
  return numbers.map(n => {
    const row = n as { wire_id?: string; id?: string; number?: string } | null;
    const parsed = wire.safeParse({ collection: "wires", id: row?.wire_id ?? row?.id, number: row?.number });
    if (!parsed.success) throw new ToolInputError("Invalid wire numbering proposal");
    return parsed.data;
  });
}

export function previewEdits(value: unknown, edits: Edit[]) {
  const section = object.safeParse(value);
  if (!section.success) throw new ToolInputError("Missing or unreadable section");
  const result = section.data;
  const groups = new Map<string, Map<string, Record<string, unknown>>>();
  for (const { collection, id, ...fields } of edits) {
    const changes = groups.get(collection) ?? new Map<string, Record<string, unknown>>();
    if (changes.has(id)) throw new ToolInputError("Duplicate edit for " + id);
    changes.set(id, fields);
    groups.set(collection, changes);
  }
  for (const [collection, changes] of groups) {
    const records = result[collection];
    if (!Array.isArray(records)) throw new ToolInputError("Missing " + collection);
    const matched = new Set<string>();
    result[collection] = records.map(row => {
      const fields = changes.get(row?.id);
      if (!fields) return row;
      if (matched.has(row.id)) throw new ToolInputError("Ambiguous record " + row.id);
      matched.add(row.id);
      if (fields.number && row.number != null && row.number !== "" && row.number !== fields.number) {
        throw new ToolInputError("Wire " + row.id + " already has a number");
      }
      return { ...row, ...fields };
    });
    if (matched.size !== changes.size) throw new ToolInputError("Unknown id in " + collection);
  }
  return result;
}
