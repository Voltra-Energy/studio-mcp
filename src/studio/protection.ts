import { z } from "zod";
import { dataOf } from "../client/http.js";
import { ToolInputError, type ToolContext } from "../types.js";
import { attributesOf, type DesignHandle, scopeOf } from "./context.js";

const node = z.string().trim().min(1).refine(v => v !== "." && v !== "..", "Invalid node_id");
const setDevice = z.strictObject({
  op: z.literal("set_protection_device"),
  node_id: node,
  family: z.enum(["lv_breaker_electronic", "lv_breaker_thermal_magnetic", "relay", "fuse"]),
  library_id: z.string().trim().min(1),
  settings: z.record(z.string(), z.unknown()).refine(s => Object.keys(s).length > 0, "Supply the device settings"),
  expected_version: z.number().int().nonnegative().optional(),
});

// Check required trip inputs locally, including paired short-time and ground-fault settings.
// The service owns the library-specific ranges and curve validation.
const tripInputs = {
  lv_breaker_electronic: z.object({
    sensor_a: z.number().positive(), ltpu: z.number().positive(), ltd_s: z.number().positive(),
    stpu: z.number().positive().nullish(), std_s: z.number().positive().nullish(),
    gf_pickup_a: z.number().positive().nullish(), gf_delay_s: z.number().positive().nullish(),
    inst: z.number().positive().nullish(),
  }).refine(s => (s.stpu == null) === (s.std_s == null), "Set stpu and std_s together")
    .refine(s => (s.gf_pickup_a == null) === (s.gf_delay_s == null), "Set gf_pickup_a and gf_delay_s together"),
  lv_breaker_thermal_magnetic: z.object({ rating_a: z.number().positive() }),
  relay: z.object({ pickup_a: z.number().positive(), dial: z.number().positive() }),
  fuse: z.union([z.object({ rating_a: z.number().positive() }), z.object({ r_number: z.number().positive() })]),
};

export const protectionOps = z.array(z.discriminatedUnion("op", [
  setDevice,
  z.strictObject({
    op: z.literal("patch_protection_settings"), node_id: node,
    settings: setDevice.shape.settings, expected_version: z.number().int().nonnegative(),
  }),
  z.strictObject({ op: z.literal("delete_protection_device"), node_id: node, expected_version: z.number().int().nonnegative() }),
]).superRefine((op, ctx) => {
  if (op.op !== "set_protection_device") return;
  const result = tripInputs[op.family].safeParse(op.settings);
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue({ code: "custom", path: ["settings", ...issue.path], message: issue.message });
  }
}));

export function protectionPath(design: DesignHandle) {
  return `/v2/designs/${encodeURIComponent(design.id)}/protection-devices`;
}

export async function protectionDevices(ctx: ToolContext, design: DesignHandle) {
  const res = await ctx.clients.studio.get(protectionPath(design), scopeOf(design));
  type Device = { id: string; attributes: { node_id?: string; version?: number; family?: string; library_id?: string; settings?: Record<string, unknown> }; meta?: { version?: number } };
  return dataOf<Device[]>(res).map(({ id, attributes, meta }) => ({
    ...attributes, node_id: attributes.node_id ?? id, version: attributes.version ?? meta?.version,
  }));
}

export async function protectionLibrary(ctx: ToolContext, design: DesignHandle) {
  const res = await ctx.clients.studio.get(`/v2/designs/${encodeURIComponent(design.id)}/protection-library`, scopeOf(design));
  type Entry = { id: string; family: string; label: string; fields: Record<string, unknown> };
  const { entries } = attributesOf<{ entries: Entry[] }>(res.body);
  return entries.map(({ id, family, label, fields }) => ({ library_id: id, family, label, fields }));
}

export async function planProtection(ctx: ToolContext, design: DesignHandle, ops: z.infer<typeof protectionOps>, dryRun: boolean) {
  const read = ops.some(op => op.op === "patch_protection_settings" ||
    (op.op === "set_protection_device" && op.expected_version === undefined));
  const devices = read ? await protectionDevices(ctx, design) : [];
  const versions = new Map(devices.map(d => [d.node_id, d.version]));
  return ops.map(op => {
    const id = op.node_id;
    if (op.op === "delete_protection_device") {
      versions.set(id, 0);
      return op;
    }
    if (op.op === "set_protection_device") {
      const version = versions.get(id) ?? 0;
      if (!dryRun && op.expected_version === undefined && version !== 0) {
        throw new ToolInputError("Replacing a device requires its expected_version. Use patch_protection_settings for individual settings.");
      }
      const expected_version = op.expected_version ?? version;
      versions.set(id, expected_version + 1);
      return { ...op, expected_version };
    }
    if (ops.some(other => other !== op && other.node_id === id)) {
      throw new ToolInputError("Combine all settings for " + id + " into a single patch");
    }
    const matches = devices.filter(d => d.node_id === id);
    const current = matches[0];
    if (matches.length !== 1 || !current || current.version !== op.expected_version ||
        !current.settings || typeof current.settings !== "object" || Array.isArray(current.settings)) {
      throw new ToolInputError("Inspect protection again. No unique readable device at the reviewed version for " + id);
    }
    const parsed = protectionOps.safeParse([{
      op: "set_protection_device", node_id: id, family: current.family, library_id: current.library_id,
      settings: { ...current.settings, ...op.settings }, expected_version: op.expected_version,
    }]);
    if (!parsed.success) throw new ToolInputError(parsed.error.message);
    const full = parsed.data[0];
    if (full?.op !== "set_protection_device") throw new ToolInputError("Invalid settings");
    return { ...full, expected_version: op.expected_version };
  });
}
