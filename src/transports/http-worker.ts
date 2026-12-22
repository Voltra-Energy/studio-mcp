/**
 * Phase 2 prototype, non-production. Before deployment, define a per-caller
 * identity contract and explicit transport capabilities, provide Worker-native
 * execution, export storage and spilling, and isolate untrusted execution.
 * Uses the SDK's Web-standard Streamable HTTP transport in stateless mode.
 *
 * Configuration comes from the Worker `env` bindings using the same names
 * as the CLI environment (VOLTRA_API_KEY, VOLTRA_ENV, ...). With
 * `allowRequestBearer` the credential is the MCP client's own
 * `Authorization: Bearer <token>`, required on every request and the only
 * one forwarded: the binding's key and token are dropped so they can never
 * stand in for a caller. Every request builds its own server, so no
 * resolver cache, presence or config is shared between tenants.
 *
 * Node-only pieces (the vm sandbox behind studio_execute, disk writes in
 * studio_export and the artifact spill) need Worker equivalents before this
 * is deployed; pass `tools` to register a Worker-safe subset meanwhile.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { StudioMCPServer, type StudioMCPServerOptions } from "../server.js";

export interface WorkerEnv {
  [key: string]: unknown;
  VOLTRA_API_KEY?: string;
  VOLTRA_BEARER_TOKEN?: string;
  VOLTRA_ENV?: string;
  VOLTRA_ORG_ID?: string;
  VOLTRA_PROJECT_ID?: string;
  VOLTRA_STUDIO_URL?: string;
  VOLTRA_API_URL?: string;
  VOLTRA_MCP_READ_ONLY?: string;
  VOLTRA_MCP_PACKS?: string;
}

export interface WorkerHandlerOptions extends Omit<StudioMCPServerOptions, "env" | "config" | "lookups" | "presence"> {
  /** URL path the MCP endpoint answers on; other paths get 404. */
  path?: string;
  /** Accept a per-request bearer token from the MCP client and use it upstream. */
  allowRequestBearer?: boolean;
}

function envStrings(env: WorkerEnv): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === "string") out[k] = v;
  return out;
}

export function createWorkerHandler(opts: WorkerHandlerOptions = {}): { fetch(request: Request, env?: WorkerEnv): Promise<Response> } {
  const path = opts.path ?? "/mcp";
  return {
    async fetch(request: Request, env: WorkerEnv = {}): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== path) return new Response("not found", { status: 404 });
      if (url.pathname === path && request.method === "GET" && !request.headers.get("accept")?.includes("text/event-stream")) {
        return Response.json({ name: "voltra-studio-mcp", transport: "streamable-http", endpoint: path });
      }
      const envVars = envStrings(env);
      if (opts.allowRequestBearer) {
        delete envVars.VOLTRA_API_KEY;
        delete envVars.VOLTRA_BEARER_TOKEN;
        const auth = request.headers.get("authorization") ?? "";
        const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
        if (!token) return new Response("unauthorized: Authorization: Bearer <token> is required", { status: 401, headers: { "www-authenticate": "Bearer" } });
        envVars.VOLTRA_BEARER_TOKEN = token;
      }
      const server = new StudioMCPServer({ ...opts, env: envVars, presence: false });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.mcp.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        void server.close().catch(() => undefined);
      }
    },
  };
}

/** `export default` shape Cloudflare Workers expect; wire `tools` for a Worker-safe set before deploying. */
export default createWorkerHandler();
