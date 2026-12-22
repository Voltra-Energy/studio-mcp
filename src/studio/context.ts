/**
 * Shared design access for the tools: load a design with its version and
 * project scope, build its canonical deep link, and report presence.
 */
import { dataOf } from "../client/http.js";
import type { ToolContext } from "../types.js";
import { buildStudioUrl, type DeepLinkParams, type StudioContext } from "./deep-link.js";

export interface DesignHandle {
  id: string;
  name: string;
  orgId: string | undefined;
  projectId: string | undefined;
  siteId: string | undefined;
  siteVrn: string | undefined;
  status: string | undefined;
  version: number;
  updatedAt: string | undefined;
  data: Record<string, unknown>;
}

interface DesignResource {
  id: string;
  attributes?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export async function loadDesign(ctx: ToolContext, designId: string, scope: { orgId?: string | undefined; projectId?: string | undefined } = {}): Promise<DesignHandle> {
  const res = await ctx.clients.studio.get(`/v1/designs/${encodeURIComponent(designId)}`, { orgId: scope.orgId, projectId: scope.projectId });
  const r = dataOf<DesignResource>(res);
  const a = r.attributes ?? {};
  const data = (a.data && typeof a.data === "object" ? a.data : {}) as Record<string, unknown>;
  const design = {
    id: r.id,
    name: typeof a.name === "string" ? a.name : r.id,
    orgId: typeof a.organization_id === "string" ? a.organization_id : scope.orgId,
    projectId: typeof a.project_id === "string" ? a.project_id : scope.projectId,
    siteId: typeof a.site_id === "string" ? a.site_id : undefined,
    siteVrn: typeof a.site_vrn === "string" ? a.site_vrn : undefined,
    status: typeof a.status === "string" ? a.status : undefined,
    version: typeof r.meta?.version === "number" ? r.meta.version : Number(r.meta?.version ?? 0),
    updatedAt: typeof r.meta?.updated_at === "string" ? r.meta.updated_at : undefined,
    data,
  };
  ctx.onDesignLoaded?.(design);
  return design;
}

export function scopeOf(design: Pick<DesignHandle, "orgId" | "projectId">): { orgId: string | undefined; projectId: string | undefined } {
  return { orgId: design.orgId, projectId: design.projectId };
}

export function studioUrlFor(ctx: ToolContext, design: Pick<DesignHandle, "id" | "projectId" | "orgId">, extra: Omit<DeepLinkParams, "designId" | "projectId" | "orgId"> = {}): string {
  return buildStudioUrl(ctx.config.studioUrl, { designId: design.id, projectId: design.projectId, orgId: design.orgId ?? ctx.config.orgId, ...extra });
}

export interface TouchPlace {
  /** The shell context the tool worked in (map, sld, controls, plan). */
  tab?: StudioContext | undefined;
  mode?: string | undefined;
  /** The entity the tool touched: an SLD node in `sld`/`controls`, else a Map entity. */
  entityId?: string | undefined;
  cabinetId?: string | undefined;
  surface?: "plate" | "door" | undefined;
  caption?: string | undefined;
}

/** Reports where `tool` is working on `design`, as a presence heartbeat (`PresenceReporter`). */
export function touch(ctx: ToolContext, tool: string, design: Pick<DesignHandle, "id" | "projectId" | "orgId" | "siteVrn">, extra: TouchPlace = {}): void {
  const onSld = extra.tab === "sld" || extra.tab === "controls";
  ctx.presence.heartbeat({
    designId: design.id,
    projectId: design.projectId,
    orgId: design.orgId ?? ctx.config.orgId,
    tool,
    status: "working",
    place: { context: extra.tab, mode: extra.mode, site: design.siteVrn, node: onSld ? extra.entityId : undefined, cabinet: extra.cabinetId, surface: extra.cabinetId ? extra.surface ?? "plate" : undefined },
    targetId: extra.entityId ?? extra.cabinetId,
    caption: extra.caption ?? `${tool}${extra.tab ? ` (${extra.tab})` : ""}`,
  });
}

/** Studio v2 resources put the payload under `data.attributes`. */
export function attributesOf<T = Record<string, unknown>>(body: unknown): T {
  const data = (body as { data?: { attributes?: T } } | undefined)?.data;
  if (data && typeof data === "object" && "attributes" in data) return data.attributes as T;
  return (data ?? body) as T;
}

export function round(n: unknown, digits = 1): number | undefined {
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
