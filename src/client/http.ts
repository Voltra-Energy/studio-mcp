/**
 * Authenticated HTTP clients for the three services the tools talk to.
 * The clients are the only code that ever sees a credential; everything
 * above them receives already-redacted errors and plain response bodies.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import semver from "semver";
import manifest from "../../package.json" with { type: "json" };
import type { StudioMCPConfig } from "../config.js";
import { redact, secretsOf } from "../config.js";
import { UUID_RE } from "../middleware/name-resolver.js";

export const MCP_VERSION = manifest.version;

// A tool may issue concurrent requests, including lookups and downloads.
// Associate advisories with the call that received them.
export const upgradeAdvisory = new AsyncLocalStorage<{ warning?: string }>();

function checkUpgrade(headers: Headers): void {
  const call = upgradeAdvisory.getStore();
  if (!call || call.warning) return;
  const required = headers.get("x-voltra-mcp-upgrade-required")?.toLowerCase() === "true";
  const minimum = semver.valid(headers.get("x-voltra-mcp-min-version"));
  const outdated = minimum && semver.lt(MCP_VERSION, minimum);
  if (!required && !outdated) return;
  const version = outdated ? ` to ${minimum} or later` : "";
  call.warning = `Please upgrade @voltra-energy/studio-mcp${version} (installed ${MCP_VERSION}) and restart your MCP client.`;
}

export type ServiceName = "studio" | "platform" | "assets";

export interface RequestOptions {
  changeSummary?: string | undefined;
  query?: Record<string, string | number | boolean | undefined> | undefined;
  headers?: Record<string, string> | undefined;
  orgId?: string | undefined;
  projectId?: string | undefined;
  /** `json` (default) parses the body; `binary` returns bytes; `text` returns text. */
  as?: "json" | "binary" | "text";
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface HttpResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: T;
}

export class ApiError extends Error {
  constructor(
    public readonly service: ServiceName,
    public readonly method: string,
    public readonly path: string,
    public readonly status: number,
    public readonly code: string | undefined,
    public readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  get isMissingRoute(): boolean {
    return this.status === 404 && (this.code === "studio.route_not_found" || this.code === "studio.no_route");
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Public path prefixes of each service behind the API gateway. */
export const SERVICE_PREFIX: Record<ServiceName, string> = {
  studio: "/voltra-studio",
  platform: "/platform",
  assets: "/device-asset",
};

export const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Fetch headers must be single-line byte strings. Keep the same printable name in presence.
function headerText(value: string | undefined, limit: number): string {
  return (value ?? "").replace(/[^!-~]+/g, " ").trim().slice(0, limit).trimEnd();
}

export function resolveAgentName(clientName?: string, override?: string): string {
  const custom = headerText(override, 120);
  if (custom) return custom;
  const name = headerText(clientName, 120).replace(/[-_ ]+/g, " ").trim();
  switch (name.toLowerCase()) {
    case "claude code": return "Claude Code";
    case "claude ai":
    case "claude": return "Claude";
    case "codex": return "Codex";
    case "cursor": return "Cursor";
    case "antigravity": return "Antigravity";
    default: return name.replace(/\b[a-z]/g, (c) => c.toUpperCase()) || "Voltra Studio MCP";
  }
}

export class ServiceClient {
  readonly sessionId: string;
  private readonly secrets: string[];

  constructor(
    public readonly service: ServiceName,
    private readonly config: StudioMCPConfig,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
    private readonly clientName?: () => string | undefined,
  ) {
    this.secrets = secretsOf(config);
    const session = config.sessionId?.trim();
    this.sessionId = session && /^[ -~]{1,120}$/.test(session) ? session : randomUUID();
  }

  get agentName(): string {
    return resolveAgentName(this.clientName?.(), this.config.agentName);
  }

  /** The service root, e.g. `https://api.voltra.sh/voltra-studio`; paths like `/v2/designs` hang off it. */
  get baseUrl(): string {
    return this.config.serviceUrls[this.service];
  }

  url(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  private authHeaders(opts: RequestOptions): Record<string, string> {
    const headers: Record<string, string> = {
      accept: opts.as === "binary" ? "*/*" : "application/json",
      "user-agent": `voltra-studio-mcp/${MCP_VERSION}`,
    };
    if (this.config.bearerToken) headers.authorization = `Bearer ${this.config.bearerToken}`;
    if (this.config.apiKey) headers["x-api-key"] = this.config.apiKey;
    const orgId = opts.orgId ?? this.config.orgId;
    const projectId = opts.projectId ?? this.config.projectId;
    // The Platform organization lookup itself must run without a name header.
    if (orgId && UUID_RE.test(orgId)) headers["x-organization-id"] = orgId;
    if (projectId) headers["x-project-id"] = projectId;
    for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
    headers["x-voltra-mcp-version"] = MCP_VERSION;
    return headers;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<HttpResponse<T>> {
    const upper = method.toUpperCase();
    const headers = this.authHeaders(opts);
    if (this.service === "studio" && MUTATING_METHODS.has(upper)) {
      // Wave A3 normalizes both "agent" and "ai" to actor_kind "ai" and source "agent".
      headers["x-voltra-actor-kind"] = "agent";
      headers["x-voltra-actor-name"] = this.agentName;
      headers["x-voltra-session-id"] = this.sessionId;
      const summary = headerText(redact(opts.changeSummary ?? headers["x-voltra-change-summary"] ?? "", this.secrets), 200);
      if (summary) headers["x-voltra-change-summary"] = summary;
      else delete headers["x-voltra-change-summary"];
    }
    const init: RequestInit = { method: upper, headers };
    if (body !== undefined && upper !== "GET" && upper !== "HEAD") {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? this.config.requestTimeoutMs);
    init.signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ApiError(this.service, upper, path, 0, "network_error", undefined, redact(`${this.service} ${upper} ${path}: ${msg}`, this.secrets));
    }

    checkUpgrade(res.headers);
    const resHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      resHeaders[k.toLowerCase()] = v;
    });
    const contentType = resHeaders["content-type"] ?? "";

    let parsed: unknown;
    if (opts.as === "binary") {
      parsed = new Uint8Array(await res.arrayBuffer());
    } else if (opts.as === "text") {
      parsed = await res.text();
    } else if (contentType.includes("json")) {
      const text = await res.text();
      parsed = text.length === 0 ? undefined : safeJson(text);
    } else if (res.status === 204) {
      parsed = undefined;
    } else {
      parsed = await res.text();
    }

    if (!res.ok) {
      const errBody = (opts.as === "binary" ? undefined : parsed) as { error?: { code?: string; message?: string }; code?: string; message?: string } | undefined;
      const code = errBody?.error?.code ?? errBody?.code;
      const detail = errBody?.error?.message ?? errBody?.message ?? (typeof parsed === "string" ? parsed.slice(0, 200) : "");
      throw new ApiError(this.service, upper, path, res.status, code, parsed, redact(`${this.service} ${upper} ${path} -> ${res.status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`, this.secrets));
    }
    return { status: res.status, ok: true, headers: resHeaders, body: parsed as T };
  }

  /** Fetches a pre-signed URL (no credentials attached) and returns its bytes. */
  async downloadUrl(url: string, timeoutMs = this.config.requestTimeoutMs * 2): Promise<{ bytes: Uint8Array; contentType: string | undefined }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, { method: "GET", headers: { accept: "*/*", "x-voltra-mcp-version": MCP_VERSION }, signal: controller.signal });
      checkUpgrade(res.headers);
      if (!res.ok) throw new ApiError(this.service, "GET", url.split("?")[0] ?? url, res.status, "download_failed", undefined, `download of the signed URL failed with ${res.status}`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get("content-type") ?? undefined };
    } finally {
      clearTimeout(timer);
    }
  }

  get<T = unknown>(path: string, opts?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>("GET", path, undefined, opts);
  }

  post<T = unknown>(path: string, body?: unknown, opts?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>("POST", path, body, opts);
  }

  patch<T = unknown>(path: string, body?: unknown, opts?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>("PATCH", path, body, opts);
  }

  put<T = unknown>(path: string, body?: unknown, opts?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>("PUT", path, body, opts);
  }

  delete<T = unknown>(path: string, opts?: RequestOptions): Promise<HttpResponse<T>> {
    return this.request<T>("DELETE", path, undefined, opts);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface Clients {
  studio: ServiceClient;
  platform: ServiceClient;
  assets: ServiceClient;
}

export function createClients(config: StudioMCPConfig, fetchImpl?: FetchLike, clientName?: () => string | undefined): Clients {
  return {
    studio: new ServiceClient("studio", config, fetchImpl, clientName),
    platform: new ServiceClient("platform", config, fetchImpl),
    assets: new ServiceClient("assets", config, fetchImpl),
  };
}

/** Unwraps the `{ data, meta }` envelope every Studio v2 response uses. */
export function dataOf<T = unknown>(res: HttpResponse<unknown>): T {
  const body = res.body as { data?: T } | T;
  if (body && typeof body === "object" && "data" in (body as Record<string, unknown>)) return (body as { data: T }).data;
  return body as T;
}
