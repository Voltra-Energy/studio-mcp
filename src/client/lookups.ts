/**
 * Record listings the name resolver matches against: organizations,
 * projects and sites from Platform, designs from Studio v1, cabinets from a
 * design's stored cabinets section.
 */

import type { Lookups, NamedRecord, ResolvableKind, ResolveScope } from "../middleware/name-resolver.js";
import { ApiError, type Clients, dataOf } from "./http.js";

interface Resource {
  id: string;
  attributes?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

async function listAll(fetchPage: (after: string | undefined) => Promise<{ items: Resource[]; next: string | undefined }>, maxPages = 10): Promise<Resource[]> {
  const out: Resource[] = [];
  let after: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(after);
    out.push(...page.items);
    if (!page.next || page.items.length === 0) break;
    after = page.next;
  }
  return out;
}

export function nextCursor(body: unknown): string | undefined {
  const meta = (body as { meta?: { pagination?: { next?: string; after?: string; next_cursor?: string; has_more?: boolean; end_cursor?: string; cursors?: { after?: string; next?: string } } } }).meta;
  const p = meta?.pagination;
  if (!p) return undefined;
  if (p.has_more === false) return undefined;
  return str(p.next) ?? str(p.after) ?? str(p.cursors?.after) ?? str(p.cursors?.next) ?? str(p.next_cursor) ?? str(p.end_cursor);
}

export class ApiLookups implements Lookups {
  constructor(private readonly clients: Clients) {}

  async list(kind: ResolvableKind, scope: ResolveScope): Promise<NamedRecord[]> {
    switch (kind) {
      case "org":
        return this.orgs(scope);
      case "project":
        return this.projects(scope);
      case "site":
        return this.sites(scope);
      case "design":
        return this.designs(scope);
      case "cabinet":
        return this.cabinets(scope);
      default:
        return [];
    }
  }

  private async orgs(scope: ResolveScope): Promise<NamedRecord[]> {
    const items = await listAll(async (after) => {
      const res = await this.clients.platform.get("/v1/organizations", { query: { limit: 100, after } });
      return { items: dataOf<Resource[]>(res) ?? [], next: nextCursor(res.body) };
    });
    if (items.length > 0) {
      return items.map((r) => ({ id: r.id, name: str(r.attributes?.name) ?? r.id }));
    }
    // API keys are scoped to an organization and do not have a user membership list,
    // so GET /v1/organizations returns []. Fall back to fetching the configured org directly.
    if (scope.orgId && UUID_RE.test(scope.orgId)) {
      try {
        const res = await this.clients.platform.get(`/v1/organizations/${encodeURIComponent(scope.orgId)}`, { orgId: scope.orgId });
        const org = dataOf<Resource>(res);
        if (org?.id) return [{ id: org.id, name: str(org.attributes?.name) ?? org.id }];
      } catch (err) {
        if (!(err instanceof ApiError) || ![400, 403, 404].includes(err.status)) throw err;
      }
    }
    return [];
  }

  private async projects(scope: ResolveScope): Promise<NamedRecord[]> {
    const items = await listAll(async (after) => {
      const res = await this.clients.platform.get("/v1/projects", { query: { limit: 100, after }, orgId: scope.orgId });
      return { items: dataOf<Resource[]>(res) ?? [], next: nextCursor(res.body) };
    });
    return items.map((r) => ({ id: r.id, name: str(r.attributes?.name) ?? r.id, orgId: str(r.attributes?.organization_id) }));
  }

  private async sites(scope: ResolveScope): Promise<NamedRecord[]> {
    // PlatformService rejects `?project_id=...` without `name` on GET /v1/sites (400).
    // List the org's sites (passing X-Project-Id in headers) and filter by attributes.project_id.
    const items = await listAll(async (after) => {
      const res = await this.clients.platform.get("/v1/sites", { query: { limit: 100, after }, orgId: scope.orgId, projectId: scope.projectId });
      return { items: dataOf<Resource[]>(res) ?? [], next: nextCursor(res.body) };
    });
    const mapped = items.map((r) => {
      const a = r.attributes ?? {};
      const aliases = [str(a.site_vrn), str(a.address)].filter((s): s is string => Boolean(s));
      return { id: r.id, name: str(a.name) ?? r.id, aliases, orgId: str(a.organization_id), projectId: str(a.project_id), extra: { site_vrn: a.site_vrn, city: a.city, state: a.state } };
    });
    return scope.projectId ? mapped.filter((s) => !s.projectId || s.projectId === scope.projectId) : mapped;
  }

  private async designs(scope: ResolveScope): Promise<NamedRecord[]> {
    const items = await listAll(async (after) => {
      const res = await this.clients.studio.get("/v1/designs", { query: { limit: 100, after, project_id: scope.projectId }, orgId: scope.orgId, projectId: scope.projectId });
      return { items: dataOf<Resource[]>(res) ?? [], next: nextCursor(res.body) };
    });
    return items.map((r) => {
      const a = r.attributes ?? {};
      return {
        id: r.id,
        name: str(a.name) ?? r.id,
        aliases: [str(a.site_vrn)].filter((s): s is string => Boolean(s)),
        orgId: str(a.organization_id),
        projectId: str(a.project_id),
        siteId: str(a.site_id),
        extra: { status: a.status, version: r.meta?.version, updated_at: r.meta?.updated_at, site_vrn: a.site_vrn },
      };
    });
  }

  private async cabinets(scope: ResolveScope): Promise<NamedRecord[]> {
    if (!scope.designId) return [];
    const res = await this.clients.studio.get(`/v1/designs/${encodeURIComponent(scope.designId)}`, { orgId: scope.orgId, projectId: scope.projectId });
    const design = dataOf<Resource>(res);
    const data = design?.attributes?.data as { cabinets?: { cabinets?: unknown[] } } | undefined;
    const cabinets = Array.isArray(data?.cabinets?.cabinets) ? (data.cabinets.cabinets as Record<string, unknown>[]) : [];
    return cabinets.map((c) => ({
      id: str(c.id) ?? "",
      name: str(c.label) ?? str(c.tag) ?? str(c.id) ?? "",
      aliases: [str(c.tag), str(c.name)].filter((s): s is string => Boolean(s)),
    })).filter((c) => c.id.length > 0);
  }
}
