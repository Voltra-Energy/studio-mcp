import { z } from "zod";
import { dataOf } from "../client/http.js";
import { compactHit, searchOperations } from "../search/index.js";
import { compactCatalogueHit } from "../studio/catalogue.js";
import type { ToolDefinition } from "../types.js";

const inputSchema = z.object({
  query: z.string().min(1).describe("Keywords, a path fragment, an operationId, or a device/profile name"),
  scope: z.enum(["openapi", "catalog", "catalogue", "schemas"]).default("openapi"),
  limit: z.number().int().min(1).max(100).default(15),
  org_id: z.string().optional(),
  method: z.enum(["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]).optional(),
  service: z.enum(["studio", "platform", "assets"]).optional(),
  effect: z.enum(["read", "write", "command", "irreversible"]).optional(),
  entity: z.enum(["entities", "sld", "controls", "cabinets"]).optional().describe("schemas scope: which schema group"),
});

type Input = z.infer<typeof inputSchema>;

export const studioSearch: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_search",
  pack: "core",
  title: "Search Studio API, catalog and schemas",
  description:
    "scope=openapi finds METHOD /path and params for studio_execute. scope=catalog finds hardware ratings, dimensions and USM profiles. scope=schemas returns compact JSON schemas.",
  inputSchema,
  mutates: false,
  annotations: { readOnlyHint: true, destructiveHint: false },
  async handler(input: Input, ctx) {
    if (input.scope === "schemas") {
      const groups = input.entity ? [input.entity] : (Object.keys(ctx.index.schemas) as Input["entity"][]);
      const q = input.query.trim().toLowerCase();
      const out: Record<string, Record<string, unknown>> = {};
      let expanded = 0;
      for (const g of groups) {
        const group = g ? ctx.index.schemas[g] : undefined;
        if (!g || !group) continue;
        out[g] = {};
        for (const [name, schema] of Object.entries(group)) {
          const named = q.length > 1 && name.toLowerCase() === q;
          const small = Buffer.byteLength(JSON.stringify(schema)) <= 3 * 1024;
          if (named || (small && Boolean(input.entity))) {
            out[g][name] = schema;
            expanded++;
          } else {
            const props = (schema as { properties?: Record<string, unknown> }).properties;
            const attrs = (props?.attributes as { properties?: Record<string, unknown> } | undefined)?.properties;
            out[g][name] = { properties: Object.keys(attrs ?? props ?? {}), expand_with: `studio_search(scope:"schemas", entity:"${g}", query:"${name}")` };
          }
        }
      }
      return { json: { scope: "schemas", groups: Object.keys(out), expanded, schemas: out } };
    }

    if (input.scope === "catalog" || input.scope === "catalogue") {
      const [devices, profiles] = await Promise.allSettled([
        ctx.clients.assets.get("/v2/devices", { orgId: input.org_id, query: { search: input.query, limit: input.limit, status: "active" } }),
        ctx.clients.studio.get("/v2/controls/profiles", { orgId: input.org_id }),
      ]);
      const deviceHits = devices.status === "fulfilled" ? (dataOf<unknown[]>(devices.value) ?? []).map(compactCatalogueHit) : [];
      const q = input.query.toLowerCase();
      let profileHits: unknown[] = [];
      if (profiles.status === "fulfilled") {
        const attrs = (profiles.value.body as { data?: { attributes?: { profiles?: Record<string, unknown>[]; presets?: Record<string, unknown>[] } } }).data?.attributes;
        const all: Record<string, unknown>[] = [...(attrs?.profiles ?? []).map((p) => ({ ...p, kind: "profile" })), ...(attrs?.presets ?? []).map((p) => ({ ...p, kind: "preset" }))];
        profileHits = all
          .filter((p) => JSON.stringify(p).toLowerCase().includes(q))
          .slice(0, input.limit)
          .map((p) => ({ kind: p.kind, id: p.id, name: p.name ?? p.label, role: p.role ?? p.kind_of ?? undefined, protocols: p.protocols ?? p.networks ?? undefined }));
      }
      return {
        json: {
          scope: "catalog",
          query: input.query,
          devices: deviceHits,
          control_profiles: profileHits,
          ...(devices.status === "rejected" ? { devices_error: (devices.reason as Error).message } : {}),
          ...(profiles.status === "rejected" ? { profiles_error: (profiles.reason as Error).message } : {}),
          hint: "Pass a device id as catalog_id to studio_mutate map place_equipment/place_equipment_row (manufacturer, model, ratings and dimensions fill in from the catalogue), or to sld fit_parts; a profile id goes in controls generate settings.controller_preference.",
        },
      };
    }

    const hits = searchOperations(ctx.index, input.query, { limit: input.limit, method: input.method, service: input.service, effect: input.effect });
    return {
      json: {
        scope: "openapi",
        query: input.query,
        total_indexed: ctx.index.operations.length,
        hits: hits.map(compactHit),
        hint: "Use studio_mutate for edits. Example studio_execute read: await studio.request('GET', '/v2/designs/{design_id}/health'). Paths are relative to each service root; platform paths start with /v1, assets with /v2.",
      },
    };
  },
};
