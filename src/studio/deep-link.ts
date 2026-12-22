/**
 * Canonical Studio deep links, matching Studio's editor URL schema:
 * the editor's address (`org`, `project`, `plan`, `design`,
 * `site`, `context`, `mode`, an open building's `building`/`level`/`room`,
 * `drawer`, Plan's `area`/`tab`/`item`, the SLD's `node`/`edge`/`topology`,
 * the opened `equipment`, `revision`) and where the link lands: the right
 * panel's `panel` and `subtab`, a Map `entity`, a `cabinet` drawing and its
 * `surface`, a drawing `sheet` and a `finding`.
 *
 * One destination wins. Legacy SLD entity aliases become nodes only
 * in the absence of a more specific target.
 */

export type StudioContext = "map" | "sld" | "controls" | "plan";

export const STUDIO_MODES: Record<StudioContext, readonly string[]> = {
  map: ["2d", "3d", "simulate"],
  sld: ["diagram", "sheets", "whatif"],
  controls: ["controls-diagram", "controls-functions", "controls-io", "controls-cabinet", "controls-wiring"],
  plan: [],
};

export const DEEP_LINK_PANELS = ["details", "analyze", "deliver", "collaborate"] as const;
export type DeepLinkPanel = (typeof DEEP_LINK_PANELS)[number];

export const DEEP_LINK_SUBTABS = ["package", "estimate", "bom", "revisions", "export", "site-layout", "tables", "layout", "power-budget"] as const;
export type DeepLinkSubtab = (typeof DEEP_LINK_SUBTABS)[number];

export const DEEP_LINK_SURFACES = ["plate", "door"] as const;
export type DeepLinkSurface = (typeof DEEP_LINK_SURFACES)[number];

export const STUDIO_DRAWERS = ["inbox"] as const;
export type StudioDrawer = (typeof STUDIO_DRAWERS)[number];

export interface DeepLinkParams {
  designId?: string | undefined;
  projectId?: string | undefined;
  orgId?: string | undefined;
  planId?: string | undefined;
  context?: StudioContext | undefined;
  mode?: string | undefined;
  drawer?: StudioDrawer | undefined;
  panel?: DeepLinkPanel | undefined;
  subtab?: DeepLinkSubtab | undefined;
  entityId?: string | undefined;
  cabinetId?: string | undefined;
  surface?: DeepLinkSurface | undefined;
  sheet?: string | undefined;
  finding?: string | undefined;
  siteVrn?: string | undefined;
  building?: string | undefined;
  level?: string | undefined;
  room?: string | undefined;
  equipmentId?: string | undefined;
  nodeId?: string | undefined;
  edgeId?: string | undefined;
  topologyId?: string | undefined;
  revisionId?: string | undefined;
  area?: string | undefined;
  tab?: string | undefined;
  item?: string | undefined;
}

const has = (words: readonly string[], value: unknown): value is string => typeof value === "string" && words.includes(value);
export const isDeepLinkPanel = (value: unknown): value is DeepLinkPanel => has(DEEP_LINK_PANELS, value);
export const isDeepLinkSubtab = (value: unknown): value is DeepLinkSubtab => has(DEEP_LINK_SUBTABS, value);
export const isDeepLinkSurface = (value: unknown): value is DeepLinkSurface => has(DEEP_LINK_SURFACES, value);
export const isStudioDrawer = (value: unknown): value is StudioDrawer => has(STUDIO_DRAWERS, value);
export const isStudioContext = (value: unknown): value is StudioContext => value === "map" || value === "sld" || value === "controls" || value === "plan";

/** The panel a sub-tab lives under, so a link naming the sub-tab alone is whole; none for a Cabinet view's sub-tabs. */
export function panelOfSubtab(subtab: DeepLinkSubtab): DeepLinkPanel | undefined {
  if (subtab === "site-layout") return "details";
  if (subtab === "tables" || subtab === "layout" || subtab === "power-budget") return undefined;
  return "deliver";
}

/** Writes the link in Studio's canonical parameter order, with no empty parameter. */
export function buildStudioUrl(studioBase: string, p: DeepLinkParams): string {
  const base = studioBase.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const path = base.endsWith("/studio") ? base : base + "/studio";
  const q = new URLSearchParams();
  const set = (k: string, v: string | undefined): void => {
    if (v !== undefined && v.trim() !== "") q.set(k, v.trim());
  };
  set("org", p.orgId);
  set("project", p.projectId);
  set("plan", p.planId);
  set("design", p.designId);
  set("site", p.siteVrn);
  const context = isStudioContext(p.context) ? p.context : p.context == null && p.area?.trim() ? "plan" : undefined;
  set("context", context);
  if (p.mode && (context ? STUDIO_MODES[context] : Object.values(STUDIO_MODES).flat()).includes(p.mode)) set("mode", p.mode);
  set("building", p.building);
  set("level", p.level);
  set("room", p.room);
  if (isStudioDrawer(p.drawer)) set("drawer", p.drawer);
  if (context === "plan") {
    set("area", p.area);
    if (p.area?.trim()) {
      set("tab", p.tab);
      set("item", p.item);
    }
  }
  const targets = { node: p.nodeId, edge: p.edgeId, finding: p.finding, cabinet: p.cabinetId, sheet: p.sheet, entity: p.entityId };
  const destination = Object.entries(targets).find(([, value]) => value?.trim());
  const alias = destination?.[0] === "entity" && (context === "sld" || context === "controls");
  const key = alias ? "node" : destination?.[0];
  if (key === "node" || key === "edge") {
    set(key, destination?.[1]);
    set("topology", p.topologyId);
  }
  set("equipment", p.equipmentId);
  set("revision", p.revisionId);
  const subtab = !destination && isDeepLinkSubtab(p.subtab) ? p.subtab : undefined;
  set("panel", (subtab && panelOfSubtab(subtab)) ?? (isDeepLinkPanel(p.panel) ? p.panel : undefined));
  set("subtab", subtab);
  if (key && key !== "node" && key !== "edge") set(key, destination?.[1]);
  if (key === "cabinet" && isDeepLinkSurface(p.surface)) set("surface", p.surface);
  return q.size ? path + "?" + q : path;
}

/** Normalises the loose params Code Mode or a tool caller passes. */
export function deepLinkParamsFrom(input: Record<string, unknown>): DeepLinkParams {
  const s = (k: string, ...alts: string[]): string | undefined => {
    for (const key of [k, ...alts]) {
      const v = input[key];
      if (typeof v === "string" && v.length > 0) return v;
    }
    return undefined;
  };
  const ctx = s("context", "tab_context");
  const panel = s("panel");
  const subtab = s("subtab");
  const surface = s("surface");
  const drawer = s("drawer");
  return {
    designId: s("design_id", "designId", "design"),
    projectId: s("project_id", "projectId", "project"),
    orgId: s("org_id", "orgId", "org"),
    planId: s("plan_id", "planId", "plan"),
    context: isStudioContext(ctx) ? ctx : undefined,
    mode: s("mode"),
    drawer: isStudioDrawer(drawer) ? drawer : undefined,
    panel: isDeepLinkPanel(panel) ? panel : undefined,
    subtab: isDeepLinkSubtab(subtab) ? subtab : undefined,
    entityId: s("entity_id", "entityId", "entity"),
    cabinetId: s("cabinet_id", "cabinetId", "cabinet"),
    surface: isDeepLinkSurface(surface) ? surface : undefined,
    sheet: s("sheet", "sheet_id", "sheetId"),
    finding: s("finding", "finding_id", "findingId"),
    siteVrn: s("site_vrn", "siteVrn", "site"),
    building: s("building", "building_id", "buildingId"),
    level: s("level", "level_id", "levelId"),
    room: s("room", "room_id", "roomId"),
    equipmentId: s("equipment_id", "equipmentId", "equipment"),
    nodeId: s("node_id", "nodeId", "node"),
    edgeId: s("edge_id", "edgeId", "edge"),
    topologyId: s("topology_id", "topologyId", "topology"),
    revisionId: s("revision_id", "revisionId", "revision"),
    area: ctx && !isStudioContext(ctx) ? undefined : s("area"),
    tab: s("tab"),
    item: s("item"),
  };
}
