/**
 * In-memory stand-in for the Studio, Platform and DeviceAsset APIs.
 * Routes are matched on `METHOD /service-prefix/path`; the design store
 * enforces `expected_version` the way the real service does.
 */
import type { FetchLike } from "../../src/client/http.js";

export interface MockDesign {
  id: string;
  name: string;
  organization_id: string;
  project_id: string;
  site_id?: string;
  site_vrn?: string;
  status: string;
  version: number;
  data: Record<string, unknown>;
}

export interface RecordedCall {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export const ORG = "11111111-1111-4111-8111-111111111111";
export const PROJECT = "22222222-2222-4222-8222-222222222222";
export const SITE = "33333333-3333-4333-8333-333333333333";
export const DESIGN = "44444444-4444-4444-8444-444444444444";
export const SITE_VRN = "vrn:voltra:site::garlic-cp-01";

export const BASE = "https://api.voltra.test";

export function envelope(id: string, type: string, attributes: Record<string, unknown>, meta: Record<string, unknown> = {}): Record<string, unknown> {
  return { data: { id, type, attributes, meta: { request_id: "req_test", ...meta } }, meta: { request_id: "req_test" } };
}

export function listEnvelope(items: Record<string, unknown>[]): Record<string, unknown> {
  return { data: items, meta: { request_id: "req_test", pagination: { has_more: false } } };
}

export class MockApi {
  calls: RecordedCall[] = [];
  designs = new Map<string, MockDesign>();
  /** Signed-URL files served without auth. */
  files = new Map<string, { bytes: Uint8Array; contentType: string }>();
  /** `METHOD /prefix/path` -> handler; exact match first, then regex routes. */
  routes = new Map<string, (call: RecordedCall, params: Record<string, string>) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>>();
  regexRoutes: { method: string; re: RegExp; keys: string[]; handler: (call: RecordedCall, params: Record<string, string>) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>> }[] = [];
  /** Presence endpoint behaviour. */
  presenceStatus = 404;
  presenceCalls = 0;
  /** Whether the section routes (`PATCH /v2/designs/:id/entities|controls|cabinets`) exist; false = an older pod. */
  sectionRoutes = true;
  sectionPatches: { section: string; body: unknown }[] = [];

  constructor() {
    this.seedDefaults();
  }

  get fetch(): FetchLike {
    return async (input, init) => this.handle(input, init);
  }

  /** Register a route; `{key}` segments capture path params. */
  on(method: string, path: string, handler: (call: RecordedCall, params: Record<string, string>) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>): this {
    if (path.includes("{")) {
      const keys: string[] = [];
      const pattern = path
        .split(/(\{[a-z_]+\})/)
        .map((part) => {
          const m = /^\{([a-z_]+)\}$/.exec(part);
          if (m) {
            keys.push(m[1]!);
            return "([^/?]+)";
          }
          return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        })
        .join("");
      const re = new RegExp(`^${pattern}$`);
      const idx = this.regexRoutes.findIndex((r) => r.method === method.toUpperCase() && r.re.source === re.source);
      const route = { method: method.toUpperCase(), re, keys, handler };
      if (idx >= 0) this.regexRoutes[idx] = route;
      else this.regexRoutes.push(route);
      return this;
    }
    this.routes.set(`${method.toUpperCase()} ${path}`, handler);
    return this;
  }

  addDesign(partial: Partial<MockDesign> & { id: string }): MockDesign {
    const d: MockDesign = { name: "Design", organization_id: ORG, project_id: PROJECT, status: "draft", version: 3, data: { schemaVersion: 6, entities: [], topologies: { topo_default: { id: "topo_default", nodes: [], edges: [] } }, active_topology_id: "topo_default" }, ...partial };
    this.designs.set(d.id, d);
    return d;
  }

  designResource(d: MockDesign, full: boolean): Record<string, unknown> {
    return envelope(d.id, "studio.design", { organization_id: d.organization_id, project_id: d.project_id, site_id: d.site_id, site_vrn: d.site_vrn, name: d.name, status: d.status, schema_version: 6, ...(full ? { data: d.data } : {}) }, { version: d.version, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z" });
  }

  private seedDefaults(): void {
    this.addDesign({ id: DESIGN, name: "Garlic Solar Package", site_id: SITE, site_vrn: SITE_VRN });
    this.addDesign({ id: "55555555-5555-4555-8555-555555555555", name: "Garlic BESS Option B", site_id: SITE, site_vrn: SITE_VRN, version: 1 });

    this.on("GET", "/platform/v1/organizations", () => listEnvelope([{ id: ORG, type: "organization", attributes: { name: "Garlic Energy" }, meta: {} }, { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", type: "organization", attributes: { name: "Onion Power" }, meta: {} }]));
    this.on("GET", "/platform/v1/projects", () => listEnvelope([{ id: PROJECT, type: "project", attributes: { name: "Garlic Solar", organization_id: ORG }, meta: {} }, { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", type: "project", attributes: { name: "Garlic Wind", organization_id: ORG }, meta: {} }]));
    this.on("GET", "/platform/v1/sites", () => listEnvelope([{ id: SITE, type: "site", attributes: { name: "Garlic Solar — Voltra CP-01", organization_id: ORG, project_id: PROJECT, site_vrn: SITE_VRN, city: "Gilroy", state: "CA" }, meta: {} }, { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", type: "site", attributes: { name: "Garlic Solar — Voltra CP-02", organization_id: ORG, project_id: PROJECT, site_vrn: "vrn:voltra:site::garlic-cp-02" }, meta: {} }]));

    this.on("GET", "/voltra-studio/v1/designs", () => listEnvelope([...this.designs.values()].map((d) => (this.designResource(d, false) as { data: Record<string, unknown> }).data)));
    this.on("GET", "/voltra-studio/v1/designs/{id}", (_c, p) => {
      const d = this.designs.get(p.id!);
      return d ? this.designResource(d, true) : error(404, "not_found_error", "studio.not_found", "design not found");
    });
    this.on("PATCH", "/voltra-studio/v1/designs/{id}", (c, p) => {
      const d = this.designs.get(p.id!);
      if (!d) return error(404, "not_found_error", "studio.not_found", "design not found");
      const body = c.body as { data?: Record<string, unknown>; expected_version?: number; name?: string };
      if (typeof body.expected_version !== "number") return error(400, "invalid_request_error", "studio.missing_field", "expected_version is required");
      if (body.expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "Design was modified by another session", { current_version: d.version });
      if (body.data) d.data = body.data;
      if (body.name) d.name = body.name;
      d.version += 1;
      return this.designResource(d, false);
    });
    for (const section of ["entities", "controls", "cabinets", "layout"]) this.on("PATCH", `/voltra-studio/v2/designs/{id}/${section}`, (c, p) => this.patchSection(section, c, p));
    this.on("POST", "/voltra-studio/v2/designs/{id}/presence", () => {
      this.presenceCalls++;
      return this.presenceStatus === 404 ? error(404, "not_found_error", "studio.not_found", "no route") : new Response(null, { status: this.presenceStatus });
    });
  }

  patchSection(section: string, c: RecordedCall, p: Record<string, string>): Response | Record<string, unknown> {
    {
      if (!this.sectionRoutes) return error(404, "not_found_error", "studio.no_route", `no route for PATCH ${c.path}`);
      const d = this.designs.get(p.id!);
      if (!d) return error(404, "not_found_error", "studio.design_not_found", "Design not found");
      const body = c.body as Record<string, unknown>;
      if (typeof body.expected_version !== "number") return error(400, "invalid_request_error", "studio.missing_field", "expected_version is required");
      if (!(section in body) && !Array.isArray(body.edits)) return error(400, "invalid_request_error", "studio.missing_field", `${section} is required`);
      if (body.expected_version !== d.version) return error(409, "conflict_error", "studio.version_conflict", "Design was modified by another session", { current_version: d.version });
      this.sectionPatches.push({ section, body });
      if (Array.isArray(body.edits)) {
        const data = structuredClone(d.data);
        if (body.layout_origin) data.layout = {
          schema: "voltra.layout/1", ...body.layout_origin, buildings: [], levels: [], rooms: [], placements: [], yards: [], routes: [],
        };
        for (const { collection, id, create, set, unset, delete: remove, ...fields } of body.edits) {
          const parent = (collection === "entities" ? data : data[section]) as Record<string, Record<string, unknown>[]>;
          const rows = parent[collection] ??= [];
          const index = rows.findIndex(row => row.id === id);
          if (create) rows.push({ id, ...create });
          else if (index < 0) return error(400, "validation_error", "studio.validation_failed", "missing id");
          else if (remove) rows.splice(index, 1);
          else {
            Object.assign(rows[index]!, set ?? fields);
            for (const key of unset ?? []) delete rows[index]![key];
          }
        }
        d.data = data;
      } else d.data = { ...d.data, [section]: body[section] };
      d.version += 1;
      return this.designResource(d, true);
    }
  }

  async handle(input: string, init: RequestInit): Promise<Response> {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const body = typeof init.body === "string" && init.body.length > 0 ? (JSON.parse(init.body) as unknown) : undefined;
    const call: RecordedCall = { method, url: input, path: url.pathname, headers, body };
    this.calls.push(call);

    if (url.host === "files.voltra.test") {
      const file = this.files.get(url.pathname);
      if (!file) return new Response("missing file", { status: 404 });
      return new Response(Buffer.from(file.bytes), { status: 200, headers: { "content-type": file.contentType } });
    }

    const exact = this.routes.get(`${method} ${url.pathname}`);
    let result: Response | Record<string, unknown> | undefined;
    if (exact) result = await exact(call, {});
    else {
      for (const r of this.regexRoutes) {
        if (r.method !== method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const params: Record<string, string> = {};
        r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
        result = await r.handler(call, params);
        break;
      }
    }
    if (result === undefined) return error(404, "not_found_error", "studio.no_route", `no mock route for ${method} ${url.pathname}`);
    if (result instanceof Response) return result;
    return Response.json(result);
  }
}

export function error(status: number, type: string, code: string, message: string, details?: Record<string, unknown>): Response {
  return Response.json({ error: { type, code, message, param: null, doc_url: null, details: details ?? null }, meta: { request_id: "req_test" } }, { status });
}

export function fileDownload(api: MockApi, name: string, bytes: Uint8Array, contentType: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const path = `/signed/${encodeURIComponent(name)}`;
  api.files.set(path, { bytes, contentType });
  return envelope(`dl_${name}`, "studio.file_download", { url: `https://files.voltra.test${path}?sig=abc`, file_name: name, content_type: contentType, byte_size: bytes.byteLength, expires_at: "2026-12-31T00:00:00Z", ...extra });
}

export function square(lng: number, lat: number, metres: number): [number, number][] {
  const dLat = metres / 111_320;
  const dLng = metres / (111_320 * Math.cos((lat * Math.PI) / 180));
  return [
    [lng - dLng / 2, lat - dLat / 2],
    [lng + dLng / 2, lat - dLat / 2],
    [lng + dLng / 2, lat + dLat / 2],
    [lng - dLng / 2, lat + dLat / 2],
  ];
}
