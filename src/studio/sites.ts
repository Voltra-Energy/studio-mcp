import { z } from "zod";
import { dataOf } from "../client/http.js";
import { UUID_RE } from "../middleware/name-resolver.js";
import type { ToolContext } from "../types.js";
import { buildStudioUrl } from "./deep-link.js";

const text = z.string().max(255).optional();
const locationFields = {
  address: text, city: text, state: text, postal_code: text, country: text, time_zone: text,
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
};
const location = z.strictObject(locationFields);

// Platform CreateSiteRequest accepts either a location id or a nested SiteLocationRequest.
export function siteOps(projectId?: string) {
  return z.array(z.strictObject({
    op: z.literal("create_site"),
    project_id: z.string().regex(UUID_RE, "Expected a project UUID").optional(),
    name: z.string().trim().min(1).max(255),
    directions: z.string().max(2000).optional(),
    help_phone: z.string().max(50).optional(),
    facilities: z.array(z.string()).optional(),
    charging_when_closed: z.boolean().optional(),
    energy_mix: z.record(z.string(), z.unknown()).optional(),
    location_id: z.number().int().optional(),
    location: location.optional(),
    ...locationFields,
  }).transform(({ op, project_id = projectId, location, address, city, state, postal_code, country, time_zone, latitude, longitude, ...fields }, ctx) => {
    if (!project_id || !UUID_RE.test(project_id)) {
      ctx.addIssue({ code: "custom", message: "create_site requires a project_id UUID", path: ["project_id"] });
      return z.NEVER;
    }
    const flat = { address, city, state, postal_code, country, time_zone, latitude, longitude };
    const hasFlat = Object.values(flat).some(v => v !== undefined);
    if ((hasFlat && location) || (fields.location_id !== undefined && (hasFlat || location))) {
      ctx.addIssue({ code: "custom", message: "Choose one of location_id, location or inline location fields" });
      return z.NEVER;
    }
    return { ...fields, project_id, location: hasFlat ? flat : location };
  }));
}

type SiteBody = z.infer<ReturnType<typeof siteOps>>[number];

export async function createSite(ctx: ToolContext, body: SiteBody, dryRun: boolean, orgId = ctx.config.orgId) {
  const plan = { op: "create_site", service: "platform", method: "POST", path: "/v1/sites" };
  const scope = { orgId, projectId: body.project_id };
  const link = (siteVrn?: string) => buildStudioUrl(ctx.config.studioUrl, { ...scope, siteVrn, context: "map", mode: "2d" });
  if (dryRun) return { ...plan, body, dry_run: true, studio_url: link() };

  const response = await ctx.clients.platform.post(plan.path, body, scope);
  ctx.resolver.invalidate("site");
  const site = dataOf<{ id: string; attributes?: { site_vrn?: string } }>(response);
  const site_vrn = site.attributes?.site_vrn;
  return { ...plan, site_id: site.id, site_vrn, project_id: body.project_id, name: body.name, studio_url: link(site_vrn) };
}
