import { z } from "zod";
import { ApiError, dataOf } from "../client/http.js";
import { areaSqM } from "../geometry/polygon.js";
import { attributesOf, type DesignHandle, loadDesign, round, scopeOf, studioUrlFor, touch } from "../studio/context.js";
import { buildStudioUrl } from "../studio/deep-link.js";
import { absoluteRing, type StoredEntity, worldAnchor } from "../studio/entities.js";
import { deriveGeoReference, type LayoutModel, ringAreaM2, ringBoundsM } from "../studio/interior.js";
import { protectionDevices, protectionLibrary } from "../studio/protection.js";
import { diffTags, listTags, tagRef } from "../studio/tags.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";
import { ToolInputError } from "../types.js";

const inputSchema = z.object({
  view: z.enum(["workspaces", "projects", "sites", "site_probe", "summary", "map", "interior", "interior_render", "documents", "protection", "sld", "controls", "cabinet", "estimate", "findings", "tags", "tag_diff"]),
  building_id: z.string().trim().min(1).optional(),
  level_id: z.string().trim().min(1).optional(),
  width_px: z.number().int().positive().optional(),
  include_clearances: z.boolean().optional(),
  include_cable_routes: z.boolean().optional(),
  document_id: z.string().trim().min(1).optional(),
  page: z.number().int().positive().optional(),
  max_chars: z.number().int().positive().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  radius_m: z.number().min(25).max(300).optional(),
  include_imagery: z.boolean().optional(),
  include_terrain: z.boolean().optional(),
  include_buildings: z.boolean().optional(),
  from: tagRef.optional().describe("tag_diff requires a starting tag slug or version"),
  to: tagRef.optional().describe("tag_diff requires an ending tag slug or version"),
  after: z.string().optional().describe("Pass next_after for tags or documents"),
  design_id: z.string().optional().describe("Design id or name for design views"),
  project_id: z.string().optional().describe("Project id or name"),
  org_id: z.string().optional().describe("Organization id or name"),
  surface: z.enum(["plate", "door"]).optional(),
  cabinet_id: z.string().optional().describe("cabinet view: one cabinet by id or tag"),
  limit: z.number().int().min(1).max(200).default(50),
});

type Input = z.infer<typeof inputSchema>;

interface Resource {
  id: string;
  attributes?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

function count<T>(items: T[], key: (t: T) => string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) {
    const k = key(i) ?? "unknown";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

interface Finding {
  severity?: string;
  level?: string;
  code?: string;
  message?: string;
  title?: string;
  node_id?: string;
  edge_id?: string;
  finding_id?: string;
  affectedNodeIds?: string[];
  affectedEdgeIds?: string[];
  label?: string;
  detail?: string;
  id?: string;
}

const severityOrder = { errors: 0, warnings: 1, info: 2 };

function severityOf(f: Finding): keyof typeof severityOrder {
  const s = String(f.severity ?? f.level ?? "").toLowerCase();
  if (s.startsWith("err") || s === "fail" || s === "critical" || s === "high" || s === "blocking") return "errors";
  return s.startsWith("warn") ? "warnings" : "info";
}

export function tally(findings: Finding[]): { errors: number; warnings: number; info: number } {
  const t = { errors: 0, warnings: 0, info: 0 };
  for (const f of findings) t[severityOf(f)]++;
  return t;
}

type FindingTarget = { kind: "node" | "edge" | "finding"; id: string };

function findingTarget(f: Finding): FindingTarget | undefined {
  const node = f.node_id ?? f.affectedNodeIds?.[0];
  const edge = f.edge_id ?? f.affectedEdgeIds?.[0];
  const finding = f.finding_id ?? f.id;
  if (node) return { kind: "node", id: node };
  if (edge) return { kind: "edge", id: edge };
  if (finding) return { kind: "finding", id: finding };
  return undefined;
}

export function topFindings(findings: Finding[], n = 5) {
  return [...findings]
    .sort((a, b) => severityOrder[severityOf(a)] - severityOrder[severityOf(b)])
    .slice(0, n)
    .map(f => {
      const target = findingTarget(f);
      return {
        severity: String(f.severity ?? f.level ?? "info"), code: f.code, id: f.finding_id ?? f.id,
        message: String(f.message ?? f.title ?? f.detail ?? f.label ?? ""), label: f.label, detail: f.detail,
        affectedNodeIds: f.affectedNodeIds, affectedEdgeIds: f.affectedEdgeIds, at: target?.id, target,
      };
    });
}

export function linkFindings(ctx: ToolContext, design: DesignHandle, findings: ReturnType<typeof topFindings>, topologyId?: string) {
  return findings.map(f => {
    const target = f.target;
    if (!target) return f;
    const destination = target.kind === "node" ? { nodeId: target.id } : target.kind === "edge" ? { edgeId: target.id } : { finding: target.id };
    return { ...f, studio_url: studioUrlFor(ctx, design, { context: "sld", panel: "analyze", topologyId, ...destination }) };
  });
}

function findingsOf(attrs: Record<string, unknown> | undefined, ...keys: string[]): Finding[] {
  for (const k of keys) {
    const v = attrs?.[k];
    if (Array.isArray(v)) return v as Finding[];
  }
  return [];
}

async function requireDesign(input: Input, ctx: ToolContext): Promise<DesignHandle> {
  if (!input.design_id) throw new ToolInputError(`view '${input.view}' needs design_id (an id or a design name)`);
  return loadDesign(ctx, input.design_id, { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId });
}

const MAX_IMAGE_BASE64_LENGTH = 4_000_000; // About 3 MiB decoded.

function withImage(
  json: Record<string, unknown> & { warnings?: string[] }, data: string | null | undefined,
  mimeType: string | undefined, imageFirst: boolean,
): ToolResult {
  if (!data) return { json };
  if (data.length > MAX_IMAGE_BASE64_LENGTH) {
    const hint = json.view === "site_probe" ? " Try a smaller radius_m." : "";
    const warning = "Image omitted because it exceeds the 4,000,000-character base64 limit." + hint;
    return { json: { ...json, warnings: [...(json.warnings ?? []), warning] } };
  }
  return { json, image: { type: "image", mimeType: mimeType || "image/png", data }, imageFirst };
}

interface RenderedPage {
  image_base64?: string | null;
  mime_type?: string;
  image_mime_type?: string;
  warnings?: string[];
  [key: string]: unknown;
}

async function inspectPage(
  ctx: ToolContext, path: string, body: Record<string, unknown>, scope: ReturnType<typeof scopeOf>,
  base: Record<string, unknown>, reason: "document_inspect_unavailable" | "interior_render_unavailable",
): Promise<ToolResult> {
  let page: RenderedPage;
  try {
    const response = await ctx.clients.studio.post(path, body, scope);
    page = attributesOf<RenderedPage>(response.body);
  } catch (err) {
    if (!(err instanceof ApiError && err.isMissingRoute)) throw err;
    return { json: { ...base, available: false, reason } };
  }
  const { image_base64, ...metadata } = page;
  return withImage({ ...metadata, ...base }, image_base64, metadata.image_mime_type || metadata.mime_type, true);
}

async function documents(input: Input, ctx: ToolContext): Promise<ToolResult> {
  const { document_id, page = 1, max_chars = 16000 } = input;
  let projectId = input.project_id ?? ctx.config.projectId;
  let orgId = input.org_id ?? ctx.config.orgId;
  if (!projectId && input.design_id) ({ projectId, orgId } = await requireDesign(input, ctx));
  const scope = { orgId, projectId };
  const base = { view: input.view, project_id: projectId };
  if (document_id) {
    return inspectPage(ctx, `/v2/documents/${encodeURIComponent(document_id)}:inspect`,
      { page, max_chars, render_image: true }, scope, { ...base, document_id, page }, "document_inspect_unavailable");
  }
  if (!projectId) throw new ToolInputError("Listing documents requires project_id or a design_id to infer it");
  type DocumentPage = { data: Resource[]; meta?: { pagination?: { has_more: boolean; cursors?: { after?: string } } } };
  const { body } = await ctx.clients.studio.get<DocumentPage>("/v2/documents", {
    ...scope, query: { project_id: projectId, limit: Math.min(input.limit, 100), after: input.after },
  });
  const pagination = body.meta?.pagination;
  const documents = body.data.map(({ id, attributes: a = {}, meta }) => {
    const latest = a.latest as Record<string, unknown> | null;
    return {
      id, source: a.source, url: a.url, title: a.title,
      filename: latest?.file_name ?? a.filename ?? a.file_name ?? a.title,
      content_type: latest?.content_type ?? a.content_type, byte_size: latest?.byte_size ?? a.byte_size,
      folder: a.folder ?? a.folder_id, links: a.links, created_at: meta?.created_at ?? a.created_at,
    };
  });
  return { json: { ...base, count: documents.length, documents, has_more: pagination?.has_more ?? false,
    next_after: pagination?.has_more ? pagination.cursors?.after : undefined } };
}

interface SiteProbe {
  imagery?: { base64?: string; mime_type?: string } | null;
  warnings?: string[];
  [key: string]: unknown;
}

async function probeSite(input: Input, ctx: ToolContext): Promise<ToolResult> {
  const { lat, lng, radius_m, design_id, include_imagery, include_terrain, include_buildings } = input;
  if (lat === undefined || lng === undefined) throw new ToolInputError("site_probe requires lat and lng");
  const design = design_id ? await requireDesign(input, ctx) : undefined;
  const scope = design ? scopeOf(design) : { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId };
  if (design) touch(ctx, "studio_inspect", design, { tab: "map", mode: "2d" });
  const studio_url = buildStudioUrl(ctx.config.studioUrl, { ...scope, designId: design_id, context: "map", mode: "2d" });
  const base = { view: "site_probe", center: { lat, lng }, design_id, studio_url };
  const body = { lat, lng, radius_m, design_id, include_imagery, include_terrain, include_buildings };
  let data: SiteProbe;
  try {
    const response = await ctx.clients.studio.post("/v2/site-context:probe", body, scope);
    data = attributesOf<SiteProbe>(response.body);
  } catch (err) {
    if (!(err instanceof ApiError && err.isMissingRoute)) throw err;
    if (include_buildings === false) {
      return { json: { ...base, coverage: "unavailable", note: "Site probe unavailable (404). Building preview was disabled." } };
    }
    const preview = attributesOf((await ctx.clients.studio.post("/v2/building-imports:preview", { lat, lng }, scope)).body);
    const hasFaces = Array.isArray(preview.faces) && preview.faces.length > 0;
    return { json: {
      ...base, coverage: hasFaces ? "partial" : "unavailable", buildings: preview,
      imagery: null, terrain: null, solar_flux: null,
      note: "Site probe unavailable (404). Building preview only. No imagery, terrain or design overlay."
        + (hasFaces ? "" : " No roof faces returned."),
    } };
  }
  const { imagery, ...context } = data;
  const { base64, ...metadata } = imagery ?? {};
  const json = { ...base, ...context, imagery: imagery ? metadata : imagery };
  return withImage(json, base64, metadata.mime_type, false);
}

type Entity = StoredEntity & {
  totalCapacityKw?: number;
  moduleCount?: number;
  ratedPowerKw?: number;
  category?: string;
};

export function mapSummary(data: Record<string, unknown>): Record<string, unknown> {
  const entities = (Array.isArray(data.entities) ? data.entities : []) as Entity[];
  const project = data.project as { latitude?: number; longitude?: number } | undefined;
  const byKind = count(entities, (e) => e.kind);
  const arrays = entities.filter((e) => e.kind === "solar-array");
  const kwdc = arrays.reduce((s, a) => s + (a.totalCapacityKw ?? 0), 0);
  const modules = arrays.reduce((s, a) => s + (a.moduleCount ?? 0), 0);
  const equipment = entities.filter((e) => e.kind === "equipment");
  const boundary = entities.find((e) => e.kind === "site-boundary");
  const boundaryRing = boundary?.anchor ? absoluteRing(boundary, entities) : undefined;
  return {
    center: project?.latitude != null && project.longitude != null ? { lat: project.latitude, lng: project.longitude } : undefined,
    entity_counts: byKind,
    site_boundary_m2: boundaryRing ? round(areaSqM(boundaryRing), 0) : undefined,
    buildings: entities.filter((e) => e.kind === "building").length,
    solar: { arrays: arrays.length, modules, kwdc: round(kwdc, 1) },
    equipment: { count: equipment.length, by_category: count(equipment, (e) => e.category), kw: round(equipment.reduce((s, e) => s + (e.ratedPowerKw ?? 0), 0), 1) },
  };
}

interface TopologyNode {
  id: string;
  kind?: string;
  type?: string;
  label?: string;
  tag?: string;
  name?: string;
  equipment_id?: string | null;
}

/** Studio's `PLACEABLE_TYPES`: the node types `ElectricalModel/spec/node-schema.json` marks `placement: "piece"`. */
const PLACEABLE_NODE_TYPES = new Set([
  "transformer", "solid_state_transformer", "switchgear", "transfer_switch", "ats_switch", "ups", "generator",
  "battery", "battery_rack", "battery_inverter", "solar_inverter", "hybrid_inverter", "inverter",
  "ac_to_dc_converter", "ac_dc_converter", "dc_dc_converter", "dc_link_capacitor_bank", "supercapacitor",
  "ev_charger", "dc_ev_charger", "load", "dc_load", "hvac", "motor", "vfd", "generic_device",
]);

function activeNodes(data: Record<string, unknown>): TopologyNode[] {
  const topologies = (data.topologies ?? {}) as Record<string, { nodes?: TopologyNode[] }>;
  const active = typeof data.active_topology_id === "string" ? data.active_topology_id : Object.keys(topologies)[0];
  const nodes = active ? topologies[active]?.nodes : undefined;
  return Array.isArray(nodes) ? nodes : [];
}

/** Studio's `isUnplacedPiece`: at (0, 0) and attached to nothing. */
const isUnplaced = (e: StoredEntity): boolean => !e.parent && (!e.anchor || (e.anchor.lng === 0 && e.anchor.lat === 0));

function equipmentDetail(e: Entity, sldNodeId: string | undefined): Record<string, unknown> {
  const layout = (e.layout && typeof e.layout === "object" ? e.layout : {}) as Record<string, unknown>;
  return {
    catalog_id: typeof e.catalogId === "string" && e.catalogId !== "" ? e.catalogId : undefined,
    facing_deg: layout.facingDeg,
    dimensions: layout.dimensions,
    setting: layout.setting,
    elevation_m: layout.elevationM,
    sld_node_id: sldNodeId,
    ...(isUnplaced(e) ? { unplaced: true } : {}),
  };
}

/** Placeable SLD nodes with no placed map equipment (Studio's `diagramEquipmentOffMap`): none bound, a missing entity, or one still waiting at (0, 0). */
export function unplacedSldEquipment(data: Record<string, unknown>): { node_id: string; kind: string; label?: string | undefined; equipment_id?: string | undefined }[] {
  const entities = (Array.isArray(data.entities) ? data.entities : []) as StoredEntity[];
  const byId = new Map(entities.map((e) => [e.id, e]));
  return activeNodes(data).flatMap((n) => {
    const kind = String(n.type ?? n.kind ?? "").toLowerCase().replace(/[\s-]+/g, "_");
    if (!PLACEABLE_NODE_TYPES.has(kind)) return [];
    const entity = n.equipment_id ? byId.get(n.equipment_id) : undefined;
    if (entity && !isUnplaced(entity)) return [];
    return [{ node_id: n.id, kind, label: n.label ?? n.tag ?? n.name, equipment_id: n.equipment_id ?? undefined }];
  });
}

const PLACE_SLD_HINT =
  "With equipment_id: studio_mutate interior place_interior_equipment {register_item_id: equipment_id} or map place_equipment {id: equipment_id, lng, lat}. Without: map place_equipment, then sld patch node_updates [{id: node_id, equipment_id}].";

function topologySummary(data: Record<string, unknown>): Record<string, unknown> {
  const topologies = (data.topologies ?? {}) as Record<string, { id: string; name?: string; nodes?: Record<string, unknown>[]; edges?: unknown[] }>;
  const active = typeof data.active_topology_id === "string" ? data.active_topology_id : Object.keys(topologies)[0];
  const t = active ? topologies[active] : undefined;
  const nodes = (t?.nodes ?? []) as { kind?: string; type?: string }[];
  return { active_topology_id: active, topologies: Object.keys(topologies).length, nodes: nodes.length, edges: (t?.edges ?? []).length, node_kinds: count(nodes, (n) => n.kind ?? n.type) };
}

export const studioInspect: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_inspect",
  pack: "core",
  title: "Inspect workspaces, projects, sites or a design",
  description:
    "Read by name or id. site_probe(lat,lng,design_id?) for imagery and terrain. documents(project_id) lists files, add document_id for a page. Design views need design_id. interior_render needs building_id. protection lists devices and settings fields. tag_diff needs from,to.",
  inputSchema,
  mutates: false,
  annotations: { readOnlyHint: true, destructiveHint: false },
  async handler(input: Input, ctx) {
    const orgId = input.org_id ?? ctx.config.orgId;
    const projectId = input.project_id ?? ctx.config.projectId;

    if (input.view === "documents") return documents(input, ctx);
    if (input.view === "interior_render" && !input.building_id) throw new ToolInputError("interior_render requires building_id");
    if (input.view === "site_probe") return probeSite(input, ctx);
    if (input.view === "workspaces") {
      const orgs = await ctx.resolver.list("org", { orgId });
      return { json: { view: "workspaces", count: orgs.length, organizations: orgs.slice(0, input.limit).map((o) => ({ id: o.id, name: o.name, studio_url: `${ctx.config.studioUrl}/studio?org=${encodeURIComponent(o.id)}` })) } };
    }
    if (input.view === "projects") {
      const projects = await ctx.resolver.list("project", { orgId });
      return { json: { view: "projects", org_id: orgId, count: projects.length, projects: projects.slice(0, input.limit).map((p) => ({ id: p.id, name: p.name, studio_url: `${ctx.config.studioUrl}/studio?project=${encodeURIComponent(p.id)}${orgId ? `&org=${encodeURIComponent(orgId)}` : ""}` })) } };
    }
    if (input.view === "sites") {
      const [sites, designs] = await Promise.all([ctx.resolver.list("site", { orgId, projectId }), projectId ? ctx.resolver.list("design", { orgId, projectId }).catch(() => []) : Promise.resolve([])]);
      const matchedDesignIds = new Set<string>();
      const siteRows = sites.slice(0, input.limit).map((s) => {
        const siteVrn = typeof s.extra?.site_vrn === "string" ? s.extra.site_vrn : undefined;
        const attached = designs.filter((d) => {
          const matches = (d.siteId !== undefined && d.siteId === s.id) || (siteVrn !== undefined && d.extra?.site_vrn === siteVrn);
          if (matches) matchedDesignIds.add(d.id);
          return matches;
        });
        return { id: s.id, name: s.name, site_vrn: s.extra?.site_vrn, city: s.extra?.city, state: s.extra?.state, designs: attached.map((d) => ({ id: d.id, name: d.name, status: d.extra?.status })) };
      });
      return {
        json: {
          view: "sites",
          project_id: projectId,
          count: sites.length,
          sites: siteRows,
          designs_without_site: designs.filter((d) => !matchedDesignIds.has(d.id) && !d.siteId).map((d) => ({ id: d.id, name: d.name, status: d.extra?.status })),
        },
      };
    }

    const design = await requireDesign(input, ctx);
    const scope = scopeOf(design);
    const base = { design_id: design.id, name: design.name, status: design.status, version: design.version, project_id: design.projectId, site_vrn: design.siteVrn };
    const sld = (path: string) => `/v2/designs/${encodeURIComponent(design.id)}${path}`;

    switch (input.view) {
      case "interior_render": {
        const { building_id, level_id, width_px = 1024, include_clearances = true, include_cable_routes = true } = input;
        const studio_url = studioUrlFor(ctx, design, { context: "map", mode: "2d", building: building_id, level: level_id });
        touch(ctx, "studio_inspect", design, { tab: "map", mode: "2d", entityId: building_id });
        return inspectPage(ctx, sld("/interior:render"), { building_id, level_id, width_px, include_clearances, include_cable_routes },
          scope, { view: input.view, ...base, building_id, ...(level_id && { level_id }), studio_url }, "interior_render_unavailable");
      }
      case "protection": {
        const [allDevices, library] = await Promise.all([protectionDevices(ctx, design), protectionLibrary(ctx, design)]);
        touch(ctx, "studio_inspect", design, { tab: "sld" });
        return { json: { view: input.view, ...base, count: allDevices.length, library,
          devices: allDevices.slice(0, input.limit), truncated: allDevices.length > input.limit,
          studio_url: studioUrlFor(ctx, design, { context: "sld", panel: "analyze" }) } };
      }
      case "tags": {
        const page = await listTags(ctx, design, input.limit, input.after);
        touch(ctx, "studio_inspect", design, { caption: "List design tags" });
        return { json: { view: input.view, ...base, ...page } };
      }
      case "tag_diff": {
        if (input.from === undefined || input.to === undefined) throw new ToolInputError("tag_diff requires from and to");
        const diff = await diffTags(ctx, design, input.from, input.to, input.limit);
        touch(ctx, "studio_inspect", design, { caption: `Compare v${diff.from_version} to v${diff.to_version}` });
        return { json: { view: input.view, ...base, ...diff } };
      }
      case "summary": {
        const [health, sldRes, controls] = await Promise.allSettled([ctx.clients.studio.get(sld("/health"), scope), ctx.clients.studio.get(sld("/single-line-diagram"), scope), ctx.clients.studio.get(sld("/controls"), scope)]);
        const healthAttrs = health.status === "fulfilled" ? attributesOf<Record<string, unknown>>(health.value.body) : undefined;
        const sldAttrs = sldRes.status === "fulfilled" ? attributesOf<Record<string, unknown>>(sldRes.value.body) : undefined;
        const controlsAttrs = controls.status === "fulfilled" ? attributesOf<Record<string, unknown>>(controls.value.body) : undefined;
        const validations = findingsOf(sldAttrs, "validations");
        const controlFindings = findingsOf(controlsAttrs, "findings");
        const url = studioUrlFor(ctx, design);
        touch(ctx, "studio_inspect", design);
        return {
          json: {
            view: "summary",
            ...base,
            updated_at: design.updatedAt,
            map: mapSummary(design.data),
            sld: { ...topologySummary(design.data), validations: tally(validations) },
            controls: controlsAttrs ? { present: Boolean(controlsAttrs.controls), stale: controlsAttrs.stale, findings: tally(controlFindings), summary: controlsAttrs.summary } : { present: Boolean(design.data.controls) },
            cabinets: { present: Boolean(design.data.cabinets) },
            health: healthAttrs ? { grade: healthAttrs.grade, score: healthAttrs.score ?? healthAttrs.total_score, readiness: healthAttrs.readiness ?? healthAttrs.scores } : undefined,
            open_findings: linkFindings(ctx, design, topFindings([...validations, ...controlFindings], 5)),
            studio_url: url,
          },
        };
      }
      case "map": {
        const entities = (Array.isArray(design.data.entities) ? design.data.entities : []) as Entity[];
        const nodeOf = new Map<string, string>();
        for (const n of activeNodes(design.data)) if (n.equipment_id && !nodeOf.has(n.equipment_id)) nodeOf.set(n.equipment_id, n.id);
        const unplaced = unplacedSldEquipment(design.data);
        const url = studioUrlFor(ctx, design, { context: "map" });
        touch(ctx, "studio_inspect", design, { tab: "map" });
        return {
          json: {
            view: "map",
            ...base,
            ...mapSummary(design.data),
            entities: entities.slice(0, input.limit).map((e) => {
              const ring = e.anchor && absoluteRing(e, entities);
              const point = e.anchor && worldAnchor(e, entities);
              return { id: e.id, kind: e.kind, label: e.label ?? e.name, parent: e.parent, area_m2: ring ? round(areaSqM(ring), 0) : undefined, kwdc: e.totalCapacityKw !== undefined ? round(e.totalCapacityKw, 1) : undefined, modules: e.moduleCount, category: e.category, rated_kw: e.ratedPowerKw, placement: e.placement, lng: point?.[0], lat: point?.[1], ...(e.kind === "equipment" ? equipmentDetail(e, nodeOf.get(e.id)) : {}) };
            }),
            truncated: entities.length > input.limit,
            unplaced_sld_equipment: unplaced.slice(0, input.limit),
            ...(unplaced.length > 0 ? { unplaced_sld_hint: PLACE_SLD_HINT } : {}),
            studio_url: url,
          },
        };
      }
      case "interior": {
        const raw = design.data.layout;
        const layout = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<LayoutModel>) : undefined;
        const buildings = Array.isArray(layout?.buildings) ? layout.buildings : [];
        const levels = Array.isArray(layout?.levels) ? layout.levels : [];
        const rooms = Array.isArray(layout?.rooms) ? layout.rooms : [];
        const yards = Array.isArray(layout?.yards) ? layout.yards : [];
        const placements = Array.isArray(layout?.placements) ? layout.placements : [];
        const routes = Array.isArray(layout?.routes) ? layout.routes : [];

        const levelById = new Map(levels.map((l) => [l.id, l]));
        const placedDetail = (p: (typeof placements)[number]) => ({
          id: p.id,
          tag: p.tag,
          cls: p.cls,
          room_id: p.roomId,
          facing_deg: p.facingDeg,
          dimensions: p.envelope,
          elevation_m: round((p.levelId ? (levelById.get(p.levelId)?.elevationM ?? 0) : 0) + (p.baseM ?? 0), 3),
        });
        const roomsByLevel = count(rooms, (r) => r.levelId);
        const placementsByRoom = count(placements, (p) => p.roomId ?? "unassigned");
        const placementsByLevel = count(placements, (p) => p.levelId ?? "unassigned");

        // Choose a hierarchically coherent (building, level, room) tuple for deep-link & presence.
        const targetRoom = rooms[0];
        const targetLevel = targetRoom ? levelById.get(targetRoom.levelId) : levels[0];
        const targetBuilding = targetLevel?.buildingId ?? buildings[0]?.id;
        const targetRoomId = targetLevel ? targetRoom?.id : undefined;
        const url = studioUrlFor(ctx, design, { context: "map", mode: "2d", building: targetBuilding, level: targetLevel?.id, room: targetRoomId });
        ctx.presence.heartbeat({
          designId: design.id,
          projectId: design.projectId,
          orgId: design.orgId ?? ctx.config.orgId,
          tool: "studio_inspect",
          status: "working",
          place: { context: "map", mode: "2d", site: design.siteVrn, building: targetBuilding, level: targetLevel?.id, room: targetRoomId },
          targetId: targetRoomId ?? targetLevel?.id ?? targetBuilding,
          caption: "studio_inspect (interior)",
        });

        const routeLen = (path: readonly [number, number, number][]) => {
          let total = 0;
          for (let i = 0; i < path.length - 1; i++) {
            const a = path[i]!;
            const b = path[i + 1]!;
            total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
          }
          return round(total, 2);
        };

        const geo = layout?.geo ?? deriveGeoReference(design.data);

        return {
          json: {
            view: "interior",
            ...base,
            present: Boolean(layout),
            schema: layout?.schema,
            geo,
            counts: {
              buildings: buildings.length,
              levels: levels.length,
              rooms: rooms.length,
              yards: yards.length,
              placements: placements.length,
              routes: routes.length,
            },
            buildings: buildings.slice(0, input.limit).map((b) => ({
              id: b.id,
              name: b.name,
              area_m2: round(ringAreaM2(b.footprint), 1),
              bounds_m: ringBoundsM(b.footprint),
              footprint: b.footprint,
              levels: levels.filter((l) => l.buildingId === b.id).length,
              studio_url: studioUrlFor(ctx, design, { context: "map", mode: "2d", building: b.id }),
            })),
            levels: levels.slice(0, input.limit).map((l) => ({
              id: l.id,
              building_id: l.buildingId,
              name: l.name,
              elevation_m: l.elevationM,
              height_m: l.heightM,
              area_m2: round(ringAreaM2(l.outline), 1),
              bounds_m: ringBoundsM(l.outline),
              outline: l.outline,
              rooms: roomsByLevel[l.id] ?? 0,
              placements: placementsByLevel[l.id] ?? 0,
              studio_url: studioUrlFor(ctx, design, { context: "map", mode: "2d", building: l.buildingId, level: l.id }),
            })),
            rooms: rooms.slice(0, input.limit).map((r) => {
              const buildingId = levelById.get(r.levelId)?.buildingId;
              return {
                id: r.id,
                level_id: r.levelId,
                building_id: buildingId,
                name: r.name,
                use: r.use,
                area_m2: round(ringAreaM2(r.outline), 1),
                height_m: r.heightM,
                outline: r.outline,
                doors: Array.isArray(r.doors) ? r.doors.length : 0,
                placements: placementsByRoom[r.id] ?? 0,
                equipment: placements.filter((p) => p.roomId === r.id).slice(0, input.limit).map(placedDetail),
                studio_url: studioUrlFor(ctx, design, { context: "map", mode: "2d", building: buildingId, level: r.levelId, room: r.id }),
              };
            }),
            yards: yards.slice(0, input.limit).map((y) => ({
              id: y.id,
              name: y.name,
              use: y.use,
              area_m2: round(ringAreaM2(y.outline), 1),
            })),
            placements: {
              count: placements.length,
              by_level: placementsByLevel,
              by_room: placementsByRoom,
              items: placements.slice(0, input.limit).map((p) => ({
                ...placedDetail(p),
                name: p.name,
                register_item_id: p.registerItemId,
                level_id: p.levelId,
                yard_id: p.yardId,
                at: p.at,
                electrical: p.electrical,
              })),
            },
            routes: routes.slice(0, input.limit).map((r) => ({
              id: r.id,
              kind: r.kind,
              level_id: r.levelId,
              from_placement_id: r.from?.placementId,
              to_placement_id: r.to?.placementId,
              width_m: r.sectionM?.width,
              depth_m: r.sectionM?.depth,
              length_m: Array.isArray(r.path) ? routeLen(r.path) : undefined,
              carries: Array.isArray(r.carries) ? r.carries.length : 0,
              penetrations: Array.isArray(r.penetrations) ? r.penetrations.length : 0,
            })),
            truncated: [buildings, levels, rooms, yards, placements, routes].some((xs) => xs.length > input.limit),
            studio_url: url,
          },
        };
      }
      case "sld": {
        const res = await ctx.clients.studio.get(sld("/single-line-diagram"), scope);
        const a = attributesOf<Record<string, unknown>>(res.body);
        const topology = (a.topology ?? {}) as { nodes?: { id: string; kind?: string; type?: string; label?: string; tag?: string }[]; edges?: unknown[] };
        const nodes = topology.nodes ?? [];
        const validations = findingsOf(a, "validations");
        const url = studioUrlFor(ctx, design, { context: "sld", mode: "diagram" });
        touch(ctx, "studio_inspect", design, { tab: "sld", mode: "diagram" });
        return {
          json: {
            view: "sld",
            ...base,
            nodes: nodes.length,
            edges: (topology.edges ?? []).length,
            node_kinds: count(nodes, (n) => n.kind ?? n.type),
            pins_in_the_way: Array.isArray(a.pins_in_the_way) ? a.pins_in_the_way.length : 0,
            validations: tally(validations),
            top_findings: linkFindings(ctx, design, topFindings(validations, 8)),
            node_list: nodes.slice(0, input.limit).map((n) => ({ id: n.id, kind: n.kind ?? n.type, label: n.label ?? n.tag })),
            studio_url: url,
          },
        };
      }
      case "controls": {
        const res = await ctx.clients.studio.get(sld("/controls"), scope);
        const a = attributesOf<Record<string, unknown>>(res.body);
        const findings = findingsOf(a, "findings");
        const controls = (a.controls ?? {}) as Record<string, unknown[]>;
        const url = studioUrlFor(ctx, design, { context: "controls", mode: "controls-diagram" });
        touch(ctx, "studio_inspect", design, { tab: "controls", mode: "controls-diagram" });
        return {
          json: {
            view: "controls",
            ...base,
            present: Boolean(a.controls),
            records: Object.fromEntries(["devices", "networks", "signals", "functions"].map(collection => [
              collection, (controls[collection] ?? []).slice(0, input.limit).map(row => {
                const { id, label, tag } = (row ?? {}) as { id?: string; label?: string; tag?: string };
                return { id, label, tag };
              }),
            ])),
            stale: a.stale,
            stale_reasons: a.stale_reasons,
            counts: { devices: controls.devices?.length ?? 0, networks: controls.networks?.length ?? 0, signals: controls.signals?.length ?? 0, functions: controls.functions?.length ?? 0, allocations: controls.allocations?.length ?? 0 },
            summary: a.summary,
            findings: tally(findings),
            top_findings: linkFindings(ctx, design, topFindings(findings, 8)),
            studio_url: url,
          },
        };
      }
      case "cabinet": {
        const res = await ctx.clients.studio.get(sld("/cabinets"), scope);
        const a = attributesOf<Record<string, unknown>>(res.body);
        const section = (a.cabinets ?? {}) as {
          cabinets?: { id: string; tag?: string; label?: string; kind?: string }[];
          members?: { cabinet_id: string }[];
          feeds?: unknown[];
          panels?: { id: string; label?: string; tag?: string }[];
          wires?: { id: string; cabinet_id?: string; number?: string; note?: string }[];
        };
        const cabinets = section.cabinets ?? [];
        const members = section.members ?? [];
        const findings = findingsOf(a, "findings");
        let selected = cabinets.length === 1 ? cabinets[0] : undefined;
        if (input.cabinet_id) {
          const hit = await ctx.resolver.resolve("cabinet", input.cabinet_id, { ...scope, designId: design.id });
          selected = cabinets.find((c) => c.id === hit.id);
          if (!selected) throw new ToolInputError(`cabinet '${input.cabinet_id}' resolved to ${hit.id} but the stored section has no cabinet with that id`);
        }
        const destination = { mode: "controls-cabinet", cabinetId: selected?.id, surface: input.surface };
        const url = studioUrlFor(ctx, design, { context: "controls", ...destination });
        touch(ctx, "studio_inspect", design, { tab: "controls", ...destination });
        const byCabinet = new Map<string, typeof members>();
        for (const member of members) {
          const group = byCabinet.get(member.cabinet_id);
          if (group) group.push(member);
          else byCabinet.set(member.cabinet_id, [member]);
        }
        return {
          json: {
            view: "cabinet",
            ...base,
            present: Boolean(a.cabinets),
            stale: a.stale,
            cabinets: (selected ? [selected] : cabinets.slice(0, input.limit)).map((c) => ({ id: c.id, tag: c.tag, label: c.label, kind: c.kind, members: byCabinet.get(c.id)?.length ?? 0 })),
            members: selected ? (byCabinet.get(selected.id) ?? []).slice(0, input.limit) : undefined,
            feeds: section.feeds?.length ?? 0,
            wires: section.wires?.length ?? 0,
            wire_list: (section.wires ?? []).filter(w => w && (!input.cabinet_id || w.cabinet_id === selected?.id))
              .slice(0, input.limit).map(({ id, number, note, cabinet_id }) => ({ id, number, note, cabinet_id })),
            panels: (section.panels ?? []).filter(Boolean).slice(0, input.limit).map(({ id, label, tag }) => ({ id, label, tag })),
            findings: tally(findings),
            top_findings: linkFindings(ctx, design, topFindings(findings, 8)),
            studio_url: url,
          },
        };
      }
      case "estimate": {
        const res = await ctx.clients.studio.get(sld("/controls-estimate"), scope);
        const a = attributesOf<Record<string, unknown>>(res.body);
        const url = studioUrlFor(ctx, design, { context: "controls", panel: "deliver", subtab: "estimate" });
        touch(ctx, "studio_inspect", design, { tab: "controls" });
        return {
          json: {
            view: "estimate",
            ...base,
            budgetary_price_usd: a.budgetary_price_usd,
            target_price_usd: a.target_price_usd,
            total_cost_usd: a.total_cost_usd,
            hardware_subtotal_usd: a.hardware_subtotal_usd,
            services_subtotal_usd: a.services_subtotal_usd,
            contingency_usd: a.contingency_usd,
            achieved_gross_margin_pct: a.achieved_gross_margin_pct,
            rows: Array.isArray(a.rows) ? a.rows.length : 0,
            alternates: Array.isArray(a.alternates) ? a.alternates.length : 0,
            unpriced_tags: a.unpriced_tags,
            unresolved_supply_tags: a.unresolved_supply_tags,
            studio_url: url,
          },
        };
      }
      case "findings": {
        const sources: { name: string; path: string; keys: string[] }[] = [
          { name: "sld", path: "/single-line-diagram", keys: ["validations"] },
          { name: "controls", path: "/controls", keys: ["findings"] },
          { name: "cabinets", path: "/cabinets", keys: ["findings"] },
          { name: "wiring", path: "/wiring", keys: ["findings"] },
          { name: "health", path: "/health", keys: ["deductions", "findings"] },
        ];
        const results = await Promise.allSettled(sources.map((s) => ctx.clients.studio.get(sld(s.path), scope)));
        const perSource: Record<string, unknown> = {};
        const all: Finding[] = [];
        results.forEach((r, i) => {
          const s = sources[i]!;
          if (r.status === "rejected") {
            perSource[s.name] = { error: (r.reason as Error).message };
            return;
          }
          const f = findingsOf(attributesOf<Record<string, unknown>>(r.value.body), ...s.keys);
          perSource[s.name] = tally(f);
          all.push(...f.map((x) => ({ ...x, code: x.code ?? s.name })));
        });
        const url = studioUrlFor(ctx, design, { panel: "analyze" });
        touch(ctx, "studio_inspect", design);
        return { json: { view: "findings", ...base, totals: tally(all), by_source: perSource, top_findings: linkFindings(ctx, design, topFindings(all, Math.min(input.limit, 25))), studio_url: url } };
      }
      default:
        throw new ToolInputError(`unknown view ${String(input.view)}`);
    }
  },
};

export function listResources(body: unknown): Resource[] {
  return dataOf<Resource[]>({ status: 200, ok: true, headers: {}, body }) ?? [];
}
