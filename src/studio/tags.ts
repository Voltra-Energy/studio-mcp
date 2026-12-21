import { z } from "zod";
import { ApiError, dataOf } from "../client/http.js";
import type { ToolContext } from "../types.js";
import { attributesOf, type DesignHandle, scopeOf, studioUrlFor } from "./context.js";

// Decimal references are reserved for versions. Separators must be single and internal.
const slug = z
  .string()
  .max(100)
  .regex(/^(?![0-9]+$)[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Expected a lowercase, non-numeric tag slug");
const version = z.number().int().min(0).max(2_147_483_647);
export const tagRef = z
  .union([z.string(), version])
  .refine(
    (ref) => typeof ref === "number" || slug.safeParse(ref).success || (/^[0-9]{1,10}$/.test(ref) && version.safeParse(Number(ref)).success),
    "Expected a tag slug or decimal version",
  );

const displayName = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((s) => Array.from(s).length <= max, `Expected at most ${max} characters`);
const tagVersion = z.strictObject({
  op: z.literal("tag_version"),
  slug,
  version: version.optional(),
  label: displayName(200).optional(),
  pinned: z.boolean().optional(),
});

export const tagOps = z.array(
  z.discriminatedUnion("op", [
    tagVersion,
    z.strictObject({ op: z.literal("delete_tag"), slug }),
    z
      .strictObject({
        op: z.literal("fork_option"),
        version: version.optional(),
        tag: slug.optional(),
        name: displayName(255).optional(),
      })
      .refine((op) => op.version === undefined || op.tag === undefined, "Pass either version or tag, never both"),
  ]),
);

interface TagResource {
  attributes: {
    design_version: number;
    slug: string;
    label: string;
    kind: string;
    pinned: boolean;
  };
}

interface TagPage {
  data: TagResource[];
  meta: { pagination: { has_more: boolean; cursors?: { after?: string } } };
}

type Counts = Record<"added" | "modified" | "removed" | "moved", number>;

interface TagDiff {
  from_version: number;
  to_version: number;
  semantic_diff: {
    identical: boolean;
    counts: Counts;
    by_section: Record<"entities" | "layout" | "sld" | "controls" | "cabinets" | "project", Counts>;
    truncated: boolean;
    items: {
      section: string;
      id: string;
      topology_id: string | null;
      label: string;
      type: string;
      change: keyof Counts;
      details: string[];
    }[];
  };
}

function base(design: DesignHandle) {
  return `/v2/designs/${encodeURIComponent(design.id)}`;
}

function rethrowTagError(err: unknown): never {
  if (err instanceof ApiError) {
    if (err.status === 409 && err.code === "studio.design_tag_exists") {
      err.message += "\nChoose another slug or run delete_tag first to reuse this one.";
    } else if (err.status === 404) {
      err.message += "\nRun studio_inspect(tags) or pass a recorded timeline version. Designs saved before timeline capture may need a save first.";
    } else if (err.status === 422 && err.code === "studio.design_version_partial") {
      err.message += "\nChoose a complete version.";
    }
  }
  throw err;
}

function revisionsUrl(ctx: ToolContext, design: DesignHandle) {
  // Studio reserves the revision parameter for sealed revision UUIDs.
  return studioUrlFor(ctx, design, { subtab: "revisions" });
}

function summarizeTag(ctx: ToolContext, design: DesignHandle, { attributes }: TagResource) {
  const { design_version: version, slug, label, kind, pinned } = attributes;
  return { slug, label, version, kind, pinned, studio_url: revisionsUrl(ctx, design) };
}

export async function listTags(ctx: ToolContext, design: DesignHandle, limit: number, after?: string) {
  const { body } = await ctx.clients.studio
    .get<TagPage>(`${base(design)}/tags`, {
      ...scopeOf(design),
      query: { limit: Math.min(limit, 100), after },
    })
    .catch(rethrowTagError);
  const tags = body.data.map((tag) => summarizeTag(ctx, design, tag));
  const page = body.meta.pagination;
  return {
    count: tags.length,
    tags,
    has_more: page.has_more,
    next_after: page.has_more ? page.cursors?.after : undefined,
    studio_url: revisionsUrl(ctx, design),
  };
}

export async function diffTags(ctx: ToolContext, design: DesignHandle, from: string | number, to: string | number, limit: number) {
  const res = await ctx.clients.studio.get(`${base(design)}/tags:diff`, { ...scopeOf(design), query: { from, to } }).catch(rethrowTagError);
  const { from_version, to_version, semantic_diff } = attributesOf<TagDiff>(res.body);
  const { identical, counts, by_section, items, truncated } = semantic_diff;
  // The service counts every change even when it caps the item list.
  return {
    from_version,
    to_version,
    semantic_diff: {
      identical,
      counts,
      by_section,
      truncated: truncated || items.length > limit,
      items: items.slice(0, limit).map(({ section, id, topology_id, type, label, change, details }) => ({
        section,
        id,
        topology_id,
        type,
        label,
        change,
        details,
      })),
    },
    studio_url: revisionsUrl(ctx, design),
  };
}

export async function createTag(ctx: ToolContext, design: DesignHandle, input: Omit<z.infer<typeof tagVersion>, "op">, changeSummary?: string) {
  const { slug, label = slug, version = design.version, pinned } = input;
  const res = await ctx.clients.studio
    .post(`${base(design)}/tags`, { slug, label, design_version: version, pinned }, { ...scopeOf(design), changeSummary: changeSummary ?? `Tagged v${version} as ${slug}` })
    .catch(rethrowTagError);
  return summarizeTag(ctx, design, dataOf<TagResource>(res));
}

export async function deleteTag(ctx: ToolContext, design: DesignHandle, slug: string, changeSummary?: string) {
  await ctx.clients.studio.delete(`${base(design)}/tags/${encodeURIComponent(slug)}`, { ...scopeOf(design), changeSummary: changeSummary ?? `Deleted tag ${slug}` }).catch(rethrowTagError);
  return { slug, deleted: true, studio_url: revisionsUrl(ctx, design) };
}

interface OptionResource {
  id: string;
  attributes: { name: string };
  meta: { version: number };
}

async function fork(ctx: ToolContext, design: DesignHandle, path: string, name?: string, changeSummary?: string) {
  const res = await ctx.clients.studio.post(`${base(design)}/${path}:fork`, { name }, { ...scopeOf(design), changeSummary: changeSummary ?? "Forked design option" }).catch(rethrowTagError);
  const option = dataOf<OptionResource>(res);
  ctx.resolver.invalidate("design");
  return {
    design_id: option.id,
    name: option.attributes.name,
    version: option.meta.version,
    studio_url: studioUrlFor(ctx, { ...scopeOf(design), id: option.id }),
  };
}

export function forkVersion(ctx: ToolContext, design: DesignHandle, version: number, name?: string, changeSummary?: string) {
  return fork(ctx, design, `versions/${encodeURIComponent(version)}`, name, changeSummary);
}

export function forkTag(ctx: ToolContext, design: DesignHandle, slug: string, name?: string, changeSummary?: string) {
  return fork(ctx, design, `tags/${encodeURIComponent(slug)}`, name, changeSummary);
}
