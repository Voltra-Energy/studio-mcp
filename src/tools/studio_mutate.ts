import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ApiError } from "../client/http.js";
import { errorResult } from "../middleware/registry.js";
import { hydrateEquipmentOperations } from "../studio/catalogue.js";
import { attributesOf, type DesignHandle, loadDesign, scopeOf, studioUrlFor, touch } from "../studio/context.js";
import { checkProposal, controlOps, controlSettings, numberEdits, previewEdits } from "../studio/controls.js";
import { type ApplyOptions, applyMapOperations, type EntityChange } from "../studio/entities.js";
import { geometryEdits } from "../studio/geometry-edits.js";
import { type ApplyInteriorOptions, applyInteriorOperations, deriveGeoReference, type InteriorChange } from "../studio/interior.js";
import { planProtection, protectionOps, protectionPath } from "../studio/protection.js";
import { createSite, siteOps } from "../studio/sites.js";
import { createTag, deleteTag, forkTag, forkVersion, tagOps } from "../studio/tags.js";
import type { ToolContext, ToolDefinition } from "../types.js";
import { ToolInputError, VersionConflictError } from "../types.js";

const operationSchema = z.looseObject({ op: z.string().describe("Operation name") });

const inputSchema = z.object({
  design_id: z.string().optional().describe("Required except for site"),
  tab: z.enum(["map", "interior", "sld", "controls", "tags", "protection", "site"]),
  operations: z
    .array(operationSchema)
    .min(1)
    .max(50)
    .describe(
      "site: create_site {project_id,name,address?,latitude?,longitude?}. protection: patch_protection_settings {node_id,settings,expected_version} set_protection_device {node_id,family,library_id,settings,expected_version?} delete_protection_device {node_id,expected_version}. map: patch {id,label} separately or upsert_site_boundary|upsert_building|upsert_solar_array|upsert_keepout {id?,ring:[[lng,lat]..],parent_id?,parent_face_id?}. For upsert_building, supply blocks to keep or omit blocks and set replace_blocks: true to switch to one block. roof:{type:flat} or {type:imported_mesh,faces} or {type:hip|shed|gable|barrel|sawtooth,ridgeHeight}. Shed requires slope_angle_deg. Gable/barrel accept ridgeAngleDeg. Sawtooth accepts bays and orientationDeg. place_equipment {id?,name?,category,lng,lat,catalog_id?,rated_power_kw?} update_equipment|move_equipment {id,...} place_equipment_row {category,start,end?,count,spacing_m?} delete_entity {id}. interior: upsert_level|upsert_room|delete_room|upsert_yard|place_interior_equipment {register_item_id?,category?}|upsert_route. sld: patch {service_voltage_v?,node_additions?:[{id,type}],node_updates?,node_removals?,edge_additions?,edge_updates?,edge_removals?,bay_additions?,catalogue_fills?} generate {replace_hand_edits?,service?} tidy {unpin_all?} fit_parts {node_id,device_ids} place_equipment {equipment_id} sync_control_power. controls: patch {section:controls|cabinets,edits:[{collection,id,label or wire note/number}]} generate|cabinets_generate|wiring_number {persist?}. tags: tag_version {slug,version?,label?,pinned?} delete_tag {slug} fork_option {version? OR tag?,name?}. Use lowercase nonnumeric slugs, single internal ._- separators.",
    ),
  change_summary: z.string().trim().min(1).optional(),
  dry_run: z.boolean().default(false),
  expected_version: z.number().int().nonnegative().optional().describe("Reviewed design version. Pin protection per device."),
  project_id: z.string().optional(),
  org_id: z.string().optional(),
}).refine(input => input.tab === "site" || input.design_id?.trim(), { path: ["design_id"], message: "Required for design edits" });

type Input = z.infer<typeof inputSchema>;

/** The design document's top-level keys the service saves one at a time (`PATCH /v2/designs/:id/<section>`). */
type Section = "entities" | "controls" | "cabinets" | "layout";

function summarizeChanges(changes: (EntityChange | InteriorChange)[]): string {
  const groups = new Map<string, { verb: string; noun: string; count: number }>();
  const verbs = { created: "Added", updated: "Updated", deleted: "Deleted" };
  for (const { action, kind } of changes) {
    const noun = kind === "room" ? "interior room" : kind === "equipment" ? "equipment item" : kind.replaceAll("-", " ");
    const key = `${action}:${kind}`;
    const group = groups.get(key) ?? { verb: verbs[action], noun, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return Array.from(groups.values(), ({ verb, noun, count }) => {
    const plural = noun === "site boundary" ? "site boundaries" : noun + "s";
    return `${verb} ${count} ${count === 1 ? noun : plural}`;
  }).join(", ");
}

interface SaveResult {
  version_after: number;
  route: string;
  document?: Record<string, unknown> | undefined;
}

function conflictOf(err: unknown): { current: number | undefined } | undefined {
  if (!(err instanceof ApiError) || err.status !== 409) return undefined;
  const body = err.body as { error?: { code?: string; details?: { current_version?: number } } } | undefined;
  if (body?.error?.code && body.error.code !== "studio.version_conflict") return undefined;
  return { current: body?.error?.details?.current_version };
}

/** A retry can add independent records or fields, but must preserve every concurrent
 * change. Treat ordered arrays (geometry, terminals, etc.) as a single field. */
function preservesEdits(base: unknown, fresh: unknown, proposed: unknown): boolean {
  if (isDeepStrictEqual(base, fresh) || isDeepStrictEqual(fresh, proposed)) return true;
  const record = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!record(base) || !record(fresh) || !record(proposed)) return false;
  const keys = new Set([...Object.keys(base), ...Object.keys(fresh)]);
  for (const key of keys) {
    if (!preservesEdits(base[key], fresh[key], proposed[key])) return false;
  }
  return true;
}

function entitiesById(design: Record<string, unknown>) {
  const entities = (design.entities ?? []) as { id: string }[];
  return Object.fromEntries(entities.map(entity => [entity.id, entity]));
}

function savedVersion(body: unknown): number {
  const meta = (body as { data?: { meta?: { version?: number } } } | undefined)?.data?.meta;
  if (typeof meta?.version !== "number" || !Number.isSafeInteger(meta.version) || meta.version < 0) {
    throw new Error("Studio accepted a write without a valid version. Inspect the saved state before retrying.");
  }
  return meta.version;
}

/** Never downgrade a missing route to a full document replacement. */
async function patchSection(ctx: ToolContext, design: DesignHandle, section: Section, body: Record<string, unknown>,
  expected: number, changeSummary: string): Promise<SaveResult> {
  const res = await ctx.clients.studio.patch(`/v2/designs/${encodeURIComponent(design.id)}/${section}`,
    { expected_version: expected, ...body }, { ...scopeOf(design), changeSummary });
  const document = attributesOf<{ data?: Record<string, unknown> }>(res.body)?.data;
  return { version_after: savedVersion(res.body), route: `PATCH /v2/designs/:id/${section}`, document };
}

/** Runs `apply`; an input error it throws also names the catalogue lookups that failed, which often caused it (a missing category). */
function withHydrationWarnings<T>(warnings: string[], apply: () => T): T {
  try {
    return apply();
  } catch (err) {
    if (!(err instanceof ToolInputError) || warnings.length === 0) throw err;
    const details = err.details === undefined ? {} : err.details !== null && typeof err.details === "object" && !Array.isArray(err.details) ? err.details : { details: err.details };
    throw new ToolInputError(`${err.message}. Catalogue hydration warnings: ${warnings.join(" ")}`, { ...details, warnings });
  }
}

function projectCoordinates(data: DesignHandle["data"]) {
  const project = data.project as { latitude?: unknown; longitude?: unknown } | undefined;
  const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
  return { lat: finite(project?.latitude), lng: finite(project?.longitude) };
}

/** Map edits can be reapplied locally. Validate the whole batch each
 * time against the snapshot whose version guards the section write.
 * Catalogue specs are filled in once, before the retry loop, so a 409 does not refetch them. */
async function runMap(ctx: ToolContext, design: DesignHandle, input: Input) {
  const hydrated = await hydrateEquipmentOperations(ctx, scopeOf(design), input.operations);
  const warnings = hydrated.warnings;
  let handle = design;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { lat, lng } = projectCoordinates(handle.data);
    const opts: ApplyOptions = {
      ...(lat !== undefined ? { latitudeHint: lat } : {}),
      ...(lat !== undefined && lng !== undefined ? { siteLocation: { lat, lng } } : {}),
    };
    const result = withHydrationWarnings(warnings, () => applyMapOperations(handle.data, hydrated.operations, opts));
    const before = handle.version;
    if (attempt && !preservesEdits(entitiesById(design.data), entitiesById(handle.data), entitiesById(result.data))) {
      throw new VersionConflictError(design.version, before);
    }
    const body = geometryEdits(handle.data, result.data);
    if (input.expected_version !== undefined && input.expected_version !== before) {
      throw new VersionConflictError(input.expected_version, before);
    }
    if (input.dry_run || !body.edits.length) return { ...result, warnings, version: { before, after: before } };
    try {
      const saved = await patchSection(ctx, handle, "entities", body, before, input.change_summary ?? summarizeChanges(result.changes));
      return { ...result, warnings, version: { before, after: saved.version_after, retried: attempt > 0, route: saved.route } };
    } catch (err) {
      const conflict = conflictOf(err);
      if (!conflict) throw err;
      if (input.expected_version !== undefined || attempt === 1) throw new VersionConflictError(before, conflict.current);
      handle = await loadDesign(ctx, design.id, scopeOf(design));
    }
  }
  throw new Error("unreachable");
}

/** A layout and its register changes share one compare-and-save. */
async function runInterior(ctx: ToolContext, design: DesignHandle, input: Input) {
  let handle = design;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { lat, lng } = projectCoordinates(handle.data);
    const opts: ApplyInteriorOptions = {
      siteId: handle.siteId ?? handle.siteVrn,
      ...(lat !== undefined && lng !== undefined ? { siteLocation: { lat, lng } } : {}),
    };
    const before = handle.version;
    if (attempt && (!isDeepStrictEqual(design.data.layout, handle.data.layout) ||
        !isDeepStrictEqual(design.data.entities, handle.data.entities) ||
        (design.data.layout == null && !isDeepStrictEqual(deriveGeoReference(design.data), deriveGeoReference(handle.data))))) {
      throw new VersionConflictError(design.version, before);
    }
    const result = applyInteriorOperations(handle.data, input.operations, opts);
    const body = geometryEdits(handle.data, result.data, true);
    if (input.expected_version !== undefined && input.expected_version !== before) {
      throw new VersionConflictError(input.expected_version, before);
    }
    if (input.dry_run || !body.edits.length) return { ...result, version: { before, after: before } };
    try {
      const saved = await patchSection(ctx, handle, "layout", body, before, input.change_summary ?? summarizeChanges(result.changes));
      return { ...result, version: { before, after: saved.version_after, retried: attempt > 0, route: saved.route } };
    } catch (err) {
      const conflict = conflictOf(err);
      if (!conflict) throw err;
      if (input.expected_version !== undefined || attempt === 1) throw new VersionConflictError(before, conflict.current);
      handle = await loadDesign(ctx, design.id, scopeOf(design));
    }
  }
  throw new Error("unreachable");
}

function sldSummary(attrs: Record<string, unknown>): Record<string, unknown> {
  const topology = (attrs.topology ?? {}) as { nodes?: unknown[]; edges?: unknown[]; service?: { voltage_v?: number } };
  const validations = Array.isArray(attrs.validations) ? (attrs.validations as { severity?: string }[]) : [];
  return {
    persisted: attrs.persisted,
    service_voltage_v: topology.service?.voltage_v,
    nodes: topology.nodes?.length,
    edges: topology.edges?.length,
    validations: validations.length,
    validation_errors: validations.filter((v) => String(v.severity ?? "").startsWith("err")).length,
    pins_in_the_way: Array.isArray(attrs.pins_in_the_way) ? attrs.pins_in_the_way.length : 0,
  };
}

// Keep the advertised tool schema compact, but validate every operation before
// sending the first write. References to server-side state can still fail later.
const id = z.string().regex(/\S/);
const object = z.record(z.string(), z.unknown());
const topology = { topology_id: id.optional() };
const update = z.looseObject({ id });
const edge = z.looseObject({
  source: id.optional(), sourceTerminal: id.optional(), target: id.optional(), targetTerminal: id.optional(),
}).refine(e => (e.source || e.sourceTerminal) && (e.target || e.targetTerminal), "Both edge endpoints are required");
const patch = z.strictObject({
  op: z.literal("patch"), ...topology, service_voltage_v: z.number().positive().optional(), author: z.enum(["ai", "user"]).optional(),
  node_additions: z.array(z.looseObject({ id, type: id })).optional(), node_updates: z.array(update).optional(), node_removals: z.array(id).optional(),
  edge_additions: z.array(edge).optional(), edge_updates: z.array(update).optional(), edge_removals: z.array(id).optional(),
  bay_additions: z.array(z.looseObject({ bus_id: id })).optional(),
  catalogue_fills: z.array(z.object({ id, mode: z.enum(["refresh", "fill_empty"]) })).optional(),
}).refine((v) => v.service_voltage_v !== undefined || Object.values(v).some((a) => Array.isArray(a) && a.length), "Pass at least one SLD patch operation");
const sldOps = z.array(z.discriminatedUnion("op", [
  patch,
  z.strictObject({ op: z.literal("generate"), ...topology, replace_hand_edits: z.boolean().optional(), service: object.nullish(), layout_version: z.literal([1, 2]).optional() }),
  z.strictObject({ op: z.literal("tidy"), ...topology, unpin_all: z.boolean().optional() }),
  z.strictObject({ op: z.literal("fit_parts"), ...topology, node_id: id, device_ids: z.array(id).min(1).max(100) }),
  z.strictObject({ op: z.literal("place_equipment"), ...topology, equipment_id: id }),
  z.strictObject({ op: z.literal("sync_control_power"), ...topology }),
]));
type Applied = Record<string, unknown> & { op: string; version_after?: number };

function validate<T>(schema: z.ZodType<T>, input: Input): T {
  const parsed = schema.safeParse(input.operations);
  if (!parsed.success) throw new ToolInputError(input.tab + ": " + parsed.error.issues.map(i => `operations.${i.path.join(".")}: ${i.message}`).join("; "));
  return parsed.data;
}

async function runSld(ctx: ToolContext, design: DesignHandle, input: Input, applied: Applied[]) {
  const ops = validate(sldOps, input);
  if (!input.dry_run && ops.some(op => op.op === "generate") && input.expected_version === undefined) {
    throw new ToolInputError("Generate rebuilds the entire SLD. Inspect the design and supply expected_version, or use patch for a targeted edit.");
  }
  let entityId: string | undefined;
  let topologyId: string | undefined;
  let version = design.version;
  let expected = input.expected_version ?? version;
  const base = `/v2/designs/${encodeURIComponent(design.id)}/single-line-diagram`;
  const studio = ctx.clients.studio;
  for (const op of ops) {
    const { op: name, topology_id, ...args } = op;
    const summaries = { generate: "Generated SLD", patch: "Updated SLD", tidy: "Tidied SLD", place_equipment: "Placed SLD equipment", sync_control_power: "Synced control power", fit_parts: undefined };
    const scope = { ...scopeOf(design), query: { topology_id }, changeSummary: input.dry_run ? undefined : input.change_summary ?? summaries[name] };
    if (op.op === "fit_parts") {
      const res = await studio.post(base + ":fit-parts", args, scope);
      const fit = attributesOf(res.body);
      applied.push({ op: name, persisted: false, topology_id: fit.topology_id, node_id: fit.node_id, parts: fit.parts });
      entityId = op.node_id;
      topologyId = topology_id ?? (typeof fit.topology_id === "string" ? fit.topology_id : undefined);
      continue;
    }
    if (op.op === "patch") {
      const node = op.node_additions?.[0]?.id ?? op.node_updates?.[0]?.id;
      if (typeof node === "string") {
        entityId = node;
        topologyId = topology_id;
      }
    }
    const path = name === "patch" ? base + (input.dry_run ? ":validate" : "") : base + ":" + name.replaceAll("_", "-");
    const body = {
      ...(name === "patch" ? { author: "ai" } : {}),
      ...(name === "generate" ? { replace_hand_edits: false } : {}),
      ...(name === "tidy" ? { unpin_all: false } : {}),
      ...(name === "sync_control_power" ? { dry_run: input.dry_run } : {}),
      ...args,
    };
    if (input.dry_run && name !== "patch" && name !== "sync_control_power") {
      applied.push({ op: name, dry_run: true, would_call: "POST " + path, body });
      continue;
    }
    if (expected !== version) throw new VersionConflictError(expected, version);
    const payload = { ...body, expected_version: expected };
    const onConflict = (err: unknown): never => {
      const conflict = conflictOf(err);
      if (conflict) throw new VersionConflictError(expected, conflict.current);
      throw err;
    };
    const voltage = op.op === "patch" ? op.service_voltage_v : undefined;
    const preview = voltage !== undefined
      ? await studio.post(base + ":validate", payload, scope).catch(onConflict)
      : undefined;
    if (preview && sldSummary(attributesOf(preview.body)).service_voltage_v !== voltage) {
      throw new ToolInputError("This service did not preview the requested voltage. No patch was sent. Do not substitute Generate.");
    }
    const response = name === "patch" && !input.dry_run
      ? await studio.patch(path, payload, scope).catch(onConflict)
      : preview ?? await studio.post(path, payload, scope).catch(onConflict);
    const attrs = attributesOf(response.body);
    const result: Applied = { op: name, ...sldSummary(attrs), version_used: expected,
      ...(input.dry_run ? { dry_run: true } : {}),
      ...(name === "sync_control_power" ? { control_power: attrs.control_power } : {}) };
    if (input.dry_run || attrs.persisted === false) {
      applied.push(result);
      continue;
    }
    const before = expected;
    const after = savedVersion(response.body);
    if (after !== before) {
      result.version_after = after;
      expected = version = after;
    }
    applied.push(result);
  }
  return { entityId, topologyId, version };
}

async function runControls(ctx: ToolContext, design: DesignHandle, input: Input, applied: Applied[]) {
  const ops = validate(controlOps, input);
  if (!input.dry_run && ops.some(op => op.op !== "patch" && op.persist) && input.expected_version === undefined) {
    throw new ToolInputError("Persisting generated controls, cabinets or numbers requires the reviewed expected_version.");
  }
  if (input.expected_version !== undefined && input.expected_version !== design.version) {
    throw new VersionConflictError(input.expected_version, design.version);
  }
  let hasCabinets = !!design.data.cabinets;
  for (const op of ops) {
    if (op.op === "cabinets_generate" && op.persist) hasCabinets = true;
    if (op.op === "wiring_number" && !hasCabinets && !op.cabinets) {
      throw new ToolInputError("No stored cabinets. Generate and save cabinets before numbering.");
    }
  }

  const base = `/v2/designs/${encodeURIComponent(design.id)}`;
  const scope = scopeOf(design);
  let mode = "controls-diagram";
  let cabinetId: string | undefined;
  let data = design.data;
  let version = design.version;
  let save: SaveResult | undefined;
  for (const op of ops) {
    const name = op.op;
    const section = op.op === "patch" ? op.section : name === "generate" ? "controls" : "cabinets";
    const shouldSave = op.op === "patch" || op.persist === true;
    const result: Applied = { op: name, section, proposal_only: input.dry_run || !shouldSave };
    mode = section === "controls" ? "controls-diagram" : "controls-cabinet";
    let value: unknown;
    let edits;
    if (op.op === "patch") {
      edits = op.edits;
    } else if (op.op === "wiring_number") {
      mode = "controls-wiring";
      const cabinets = op.cabinets ?? data.cabinets;
      const controls = op.controls ?? data.controls;
      const res = await ctx.clients.studio.post(base + "/wiring:number", { cabinets, controls }, scope);
      const a = attributesOf(res.body);
      if (!Array.isArray(a.numbers)) throw new ToolInputError("Missing wire numbering proposal");
      edits = numberEdits(a.numbers);
      Object.assign(result, { scheme: a.scheme, numbered: edits.length, not_numbered: Array.isArray(a.not_numbered) ? a.not_numbered.length : 0 });
      if (edits.length) value = previewEdits(cabinets, edits);
    } else {
      const { op: _, persist: _persist, ...args } = op;
      if (op.op === "generate" && op.settings) args.settings = controlSettings(data.controls, op.settings);
      const res = await ctx.clients.studio.post(`${base}/${section}:generate`, args, scope);
      const a = attributesOf(res.body);
      value = a[section];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Missing ${section} proposal`);
      if (shouldSave && !input.dry_run) checkProposal(section, value);
      const changes = Array.isArray(a.changes) ? a.changes : [];
      Object.assign(result, { changes: changes.length, change_preview: changes.slice(0, 20), findings: Array.isArray(a.findings) ? a.findings.length : 0, summary: a.summary });
      if (name === "generate") result.kept = Array.isArray(a.kept) ? a.kept.length : 0;
      else {
        const cabinets = (value as { cabinets?: { id?: string }[] }).cabinets;
        cabinetId = cabinets?.[0]?.id;
        result.cabinets = cabinets?.length ?? 0;
      }
    }
    if (edits) {
      result.edits = edits;
      if (op.op === "patch") value = previewEdits(data[section], edits);
    }
    if (shouldSave && value !== undefined) {
      data = { ...data, [section]: value };
      if (!input.dry_run) {
        const summary = name === "wiring_number" ? "Numbered wiring" : name === "patch" ? `Edited ${section}` : `Generated ${section}`;
        save = await patchSection(ctx, design, section, edits ? { edits } : { [section]: value }, version, input.change_summary ?? summary);
        data = save.document ?? data;
        version = save.version_after;
        Object.assign(result, { version_after: version, route: save.route, persisted: name === "wiring_number" ? "data.cabinets.wires[].number" : "data." + section });
      }
    }
    applied.push(result);
  }
  return { mode, cabinetId, save };
}

async function runTags(ctx: ToolContext, design: DesignHandle, input: Input, applied: Applied[]) {
  const ops = validate(tagOps, input);
  if (input.expected_version !== undefined) {
    throw new ToolInputError("Tags do not support expected_version. Specify the source version on tag_version or fork_option.");
  }
  for (const op of ops) {
    if (input.dry_run) {
      const defaults =
        op.op === "tag_version"
          ? { version: design.version, label: op.slug }
          : op.op === "fork_option" && op.tag === undefined
            ? { version: design.version }
            : {};
      applied.push({ ...defaults, ...op, dry_run: true });
      continue;
    }
    switch (op.op) {
      case "tag_version": {
        const tag = await createTag(ctx, design, op, input.change_summary);
        applied.push({ op: op.op, ...tag });
        touch(ctx, "studio_mutate", design, { caption: `Tagged v${tag.version} as ${tag.slug}` });
        break;
      }
      case "delete_tag": {
        const result = await deleteTag(ctx, design, op.slug, input.change_summary);
        applied.push({ op: op.op, ...result });
        touch(ctx, "studio_mutate", design, { caption: `Deleted tag ${op.slug}` });
        break;
      }
      case "fork_option": {
        const option =
          op.tag === undefined ? await forkVersion(ctx, design, op.version ?? design.version, op.name, input.change_summary) : await forkTag(ctx, design, op.tag, op.name, input.change_summary);
        applied.push({ op: op.op, ...option });
        touch(ctx, "studio_mutate", design, { caption: `Forked Option ${option.name}` });
        if (ops.length === 1) return { source_design_id: design.id, ...option };
        break;
      }
    }
  }
  return { studio_url: applied.at(-1)?.studio_url ?? studioUrlFor(ctx, design) };
}

async function runSites(ctx: ToolContext, input: Input) {
  if (input.expected_version !== undefined) throw new ToolInputError("create_site does not support expected_version");
  const bodies = validate(siteOps(input.project_id ?? ctx.config.projectId), input);
  const common = { tab: input.tab, dry_run: input.dry_run, operations: bodies.length };
  const applied: Applied[] = [];
  const result = () => ({ ...common, applied, studio_url: applied.at(-1)?.studio_url });
  for (const body of bodies) {
    try {
      applied.push(await createSite(ctx, body, input.dry_run, input.org_id));
    } catch (err) {
      if (!applied.length) throw err;
      return { isError: true, json: { ...result(), partial_commit: true, failed_index: applied.length,
        failed_op: "create_site", ...errorResult(err, ctx).json as object } };
    }
  }
  return { json: result() };
}

async function runProtection(ctx: ToolContext, design: DesignHandle, input: Input, applied: Applied[]) {
  if (input.expected_version !== undefined) throw new ToolInputError("Pass expected_version per device, using the device version");
  const requested = validate(protectionOps, input);
  const ops = await planProtection(ctx, design, requested, input.dry_run);
  for (const [index, op] of ops.entries()) {
    const action = requested[index]!.op;
    const path = `${protectionPath(design)}/${encodeURIComponent(op.node_id)}`;
    const plan = { op: action, node_id: op.node_id, service: "studio", path };
    const scope = { ...scopeOf(design), changeSummary: input.change_summary ?? `${action} ${op.node_id}` };
    if (op.op === "delete_protection_device") {
      const query = { expected_version: op.expected_version };
      if (!input.dry_run) await ctx.clients.studio.delete(path, { ...scope, query });
      applied.push({ ...plan, method: "DELETE", query, dry_run: input.dry_run });
    } else {
      const { family, library_id, settings } = op;
      const { expected_version } = op;
      const body = { family, library_id, settings, expected_version };
      if (input.dry_run) {
        applied.push({ ...plan, method: "PUT", body, dry_run: true });
        continue;
      }
      const response = await ctx.clients.studio.put(path, body, scope);
      const device = attributesOf<{ version?: number }>(response.body);
      const device_version = device.version ?? savedVersion(response.body);
      applied.push({ ...plan, method: "PUT", family, library_id, device_version });
    }
  }
  const nodeId = ops.at(-1)?.node_id;
  if (!input.dry_run) touch(ctx, "studio_mutate", design, { tab: "sld", entityId: nodeId });
  return studioUrlFor(ctx, design, { context: "sld", mode: "diagram", nodeId });
}

export const studioMutate: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_mutate",
  pack: "core",
  title: "Create sites and edit designs",
  description:
    "Preview with dry_run. Prefer SLD patch or place_equipment. Rebuilds require expected_version. Controls proposals only save with persist:true and a pin. Batches may partially commit. fit_parts only evaluates.",
  inputSchema,
  mutates: (input) => !input.dry_run &&
    !(input.tab === "sld" && input.operations.every(op => op.op === "fit_parts")) &&
    !(input.tab === "controls" && input.operations.every(op => op.op !== "patch" && op.persist !== true)),
  annotations: { readOnlyHint: false, destructiveHint: true },
  async handler(input: Input, ctx) {
    if (input.tab === "site") return runSites(ctx, input);
    const design = await loadDesign(ctx, input.design_id!, { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId });
    const common = { design_id: design.id, name: design.name, tab: input.tab, dry_run: input.dry_run, operations: input.operations.length };

    if (input.tab === "map") {
      const result = await runMap(ctx, design, input);
      const entityId = result.changes[0]?.id;
      const url = studioUrlFor(ctx, design, { context: "map", mode: "2d", entityId });
      if (!input.dry_run) touch(ctx, "studio_mutate", design, { tab: "map", mode: "2d", entityId });
      return { json: { ...common, changes: result.changes, entities_after: (result.data.entities as unknown[]).length, version: result.version, ...(result.warnings.length ? { warnings: result.warnings } : {}), studio_url: url } };
    }

    if (input.tab === "interior") {
      const result = await runInterior(ctx, design, input);
      const { buildingId, levelId, roomId, equipmentId } = result.touched;
      const url = studioUrlFor(ctx, design, { context: "map", mode: "2d", building: buildingId, level: levelId, room: roomId, equipmentId });
      if (!input.dry_run) {
        ctx.presence.heartbeat({
          designId: design.id,
          projectId: design.projectId,
          orgId: design.orgId ?? ctx.config.orgId,
          tool: "studio_mutate",
          status: "working",
          place: { context: "map", mode: "2d", site: design.siteVrn, building: buildingId, level: levelId, room: roomId, equipment: equipmentId },
          targetId: equipmentId ?? roomId ?? levelId ?? buildingId,
          caption: "studio_mutate (interior)",
        });
      }
      return {
        json: {
          ...common,
          changes: result.changes,
          counts: {
            buildings: result.layout.buildings.length,
            levels: result.layout.levels.length,
            rooms: result.layout.rooms.length,
            yards: result.layout.yards.length,
            placements: result.layout.placements.length,
            routes: result.layout.routes.length,
          },
          version: result.version,
          studio_url: url,
        },
      };
    }

    const applied: Applied[] = [];
    try {
      if (input.tab === "protection") {
        const studio_url = await runProtection(ctx, design, input, applied);
        return { json: { ...common, applied, studio_url } };
      }

      if (input.tab === "tags") {
        const result = await runTags(ctx, design, input, applied);
        return { json: { ...common, applied, ...result } };
      }

      if (input.tab === "sld") {
        const r = await runSld(ctx, design, input, applied);
        const url = studioUrlFor(ctx, design, { context: "sld", mode: "diagram", nodeId: r.entityId, topologyId: r.topologyId });
        if (!input.dry_run) touch(ctx, "studio_mutate", design, { tab: "sld", mode: "diagram", entityId: r.entityId });
        return { json: { ...common, applied, version: { before: design.version, after: r.version }, studio_url: url } };
      }

      const r = await runControls(ctx, design, input, applied);
      const url = studioUrlFor(ctx, design, { context: "controls", mode: r.mode, cabinetId: r.cabinetId });
      if (!input.dry_run) touch(ctx, "studio_mutate", design, { tab: "controls", mode: r.mode, cabinetId: r.cabinetId });
      return { json: { ...common, applied, version: { before: design.version, after: r.save?.version_after ?? design.version, route: r.save?.route }, studio_url: url } };
    } catch (err) {
      const committed = input.tab === "tags" || input.tab === "protection" ? applied : applied.filter(op => op.version_after !== undefined);
      if (!committed.length) throw err;
      const failure = errorResult(err, ctx);
      return { isError: true, json: {
        ...common, partial_commit: true, last_committed_version: committed.at(-1)?.version_after,
        failed_index: applied.length, failed_op: input.operations[applied.length]?.op,
        applied, ...failure.json as object,
      } };
    }
  },
};
