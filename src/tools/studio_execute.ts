import { z } from "zod";
import { ApiError, MUTATING_METHODS, type ServiceClient } from "../client/http.js";
import { redact } from "../config.js";
import { runInSandbox, DEFAULT_SANDBOX_TIMEOUT_MS, type BridgeRequest, type SandboxHost } from "../sandbox/vm.js";
import { buildStudioUrl, deepLinkParamsFrom } from "../studio/deep-link.js";
import { loadDesign } from "../studio/context.js";
import type { ToolContext, ToolDefinition } from "../types.js";

const inputSchema = z.object({
  code: z.string().min(1).describe("Body of an async JS function. In scope: studio, platform, assets (each .request(method, path, body?, {query?, raw?}) / .get / .post / .patch / .delete returning the unwrapped data), deepLink({design_id, context, mode, entity, cabinet, panel}), console.log. Use `return` for the result."),
  design_id: z.string().optional().describe("Design id or name; sets org/project context and reports presence"),
  timeout_ms: z.number().int().min(1000).max(DEFAULT_SANDBOX_TIMEOUT_MS).default(DEFAULT_SANDBOX_TIMEOUT_MS),
  project_id: z.string().optional(),
  org_id: z.string().optional(),
});

type Input = z.infer<typeof inputSchema>;

export class ReadOnlyViolation extends Error {
  readonly status = 403;
  readonly code = "read_only";
  constructor(method: string, path: string) {
    super(`read-only mode: ${method} ${path} is not allowed; only GET and HEAD requests may run`);
    this.name = "ReadOnlyViolation";
  }
}

const STRIPPED_HEADERS = new Set(["authorization", "x-api-key", "cookie", "x-organization-id", "x-project-id", "host"]);

/** Headers the sandbox may not set: credentials, session, tenant scope and proxy-trust headers. */
function strippedHeader(key: string): boolean {
  return STRIPPED_HEADERS.has(key) || key.startsWith("x-session-") || key.startsWith("x-forwarded-");
}

/** True when any segment of `path`, raw or percent-decoded once, is `..`. */
export function hasPathTraversal(path: string): boolean {
  const segmentsOf = (s: string): boolean => s.split(/[/\\?#]/).some((seg) => seg === "..") || /%2e%2e/i.test(s);
  if (segmentsOf(path)) return true;
  try {
    return segmentsOf(decodeURIComponent(path));
  } catch {
    return true;
  }
}

/** `body` with configured secrets and anything key-shaped scrubbed, keeping its JSON shape when it has one. */
function redactBody(body: unknown, secrets: string[]): unknown {
  if (body === undefined) return undefined;
  let text: string;
  try {
    text = redact(JSON.stringify(body) ?? "null", secrets);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function createSandboxHost(ctx: ToolContext, scope: { orgId?: string | undefined; projectId?: string | undefined }): SandboxHost {
  const clientFor = (service: BridgeRequest["service"]): ServiceClient => {
    const c = ctx.clients[service];
    if (!c) throw new Error(`unknown service '${String(service)}'; use studio, platform or assets`);
    return c;
  };
  return {
    async request(req, signal) {
      const method = String(req.method ?? "GET").toUpperCase();
      if (ctx.readOnly && (MUTATING_METHODS.has(method) || (method !== "GET" && method !== "HEAD"))) throw new ReadOnlyViolation(method, req.path);
      if (typeof req.path !== "string" || !req.path.startsWith("/")) throw new Error("path must start with '/'");
      if (/^https?:\/\//i.test(req.path) || req.path.startsWith("//")) throw new Error("absolute URLs are not allowed; pass a service-relative path");
      if (hasPathTraversal(req.path)) throw new Error("path traversal ('..') is not allowed");
      if (req.service === "studio" && MUTATING_METHODS.has(method)) {
        const url = new URL(req.path, "https://studio.invalid");
        const path = decodeURIComponent(url.pathname).replace(/\/+$/, "");
        const body = req.body as { data?: unknown; expected_version?: unknown } | null;
        if (method === "DELETE" && /^\/v2\/designs\/[^/]+\/protection-devices\/.+/.test(path)) {
          const expected = req.query?.expected_version ?? url.searchParams.get("expected_version");
          if (!/^\d+$/.test(String(expected))) throw new Error("Clearing settings requires the reviewed device expected_version");
        }
        if (method === "PATCH" && /^\/v1\/designs\/[^/]+$/.test(path) && body && Object.hasOwn(body, "data")) {
          throw new Error("Use studio_mutate or a versioned section edit instead of replacing design data");
        }
        if (method === "POST" && /^\/v2\/designs\/[^/]+\/single-line-diagram:generate$/.test(path) &&
            !z.number().int().nonnegative().safeParse(body?.expected_version).success) {
          throw new Error("Regeneration requires the reviewed expected_version");
        }
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers && typeof req.headers === "object" ? req.headers : {})) {
        const key = k.toLowerCase();
        if (strippedHeader(key)) continue;
        headers[key] = String(v);
      }
      try {
        const res = await clientFor(req.service).request(method, req.path, req.body, { ...(signal ? { signal } : {}), query: req.query, headers, orgId: scope.orgId, projectId: scope.projectId });
        return { status: res.status, headers: pickHeaders(res.headers), body: res.body };
      } catch (err) {
        if (err instanceof ApiError) {
          const e = new Error(err.message) as Error & { status?: number; code?: string; body?: unknown };
          e.name = "ApiError";
          e.status = err.status;
          if (err.code !== undefined) e.code = err.code;
          e.body = redactBody(err.body, ctx.secrets);
          throw e;
        }
        throw err;
      }
    },
    deepLink(params) {
      const p = deepLinkParamsFrom(params);
      return buildStudioUrl(ctx.config.studioUrl, { ...p, projectId: p.projectId ?? scope.projectId, orgId: p.orgId ?? scope.orgId ?? ctx.config.orgId });
    },
  };
}

function pickHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["content-type", "x-request-id", "x-design-version", "etag", "location"]) if (h[k]) out[k] = h[k]!;
  return out;
}

export const studioExecute: ToolDefinition<typeof inputSchema.shape> = {
  name: "studio_execute",
  pack: "core",
  title: "Run sandboxed JS against the Studio APIs",
  description:
    "Run trusted async JS in a time-limited local worker (node:vm provides no security boundary) with host-authenticated helpers studio/platform/assets.request(method, path, body?) and deepLink(params). Prefer studio_mutate for edits. 15 s limit. Read-only allows GET/HEAD.",
  inputSchema,
  mutates: false,
  annotations: (ctx) => ({ readOnlyHint: ctx.readOnly, destructiveHint: !ctx.readOnly }),
  async handler(input: Input, ctx) {
    let scope: { orgId?: string | undefined; projectId?: string | undefined } = { orgId: input.org_id ?? ctx.config.orgId, projectId: input.project_id ?? ctx.config.projectId };
    let designId: string | undefined;
    if (input.design_id) {
      const design = await loadDesign(ctx, input.design_id, scope);
      designId = design.id;
      scope = { orgId: design.orgId ?? scope.orgId, projectId: design.projectId ?? scope.projectId };
    }
    const host = createSandboxHost(ctx, scope);
    const run = await runInSandbox(input.code, host, { timeoutMs: input.timeout_ms });
    if (designId) ctx.presence.heartbeat({ designId, projectId: scope.projectId, orgId: scope.orgId, tool: "studio_execute" });
    const writes = run.requests.filter(r => MUTATING_METHODS.has(r.method));
    const indeterminate = writes.some(r => r.interrupted || r.status === 0);
    const wrote = writes.some(r => r.status !== undefined && r.status >= 200 && r.status < 400);
    return {
      json: {
        ok: run.ok,
        ...(run.ok ? { result: run.result } : { error: run.error }),
        logs: run.logs,
        requests: run.requests,
        duration_ms: run.duration_ms,
        timed_out: run.timed_out,
        read_only: ctx.readOnly,
        mutated: indeterminate ? "unknown" : wrote,
        ...(designId ? { design_id: designId } : {}),
      },
      isError: !run.ok,
    };
  },
};
