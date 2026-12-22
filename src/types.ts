import type { ImageContent } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import type { Clients } from "./client/http.js";
import type { StudioMCPConfig } from "./config.js";
import type { NameResolver } from "./middleware/name-resolver.js";
import type { PresenceReporter } from "./middleware/presence.js";
import type { OpenApiIndex } from "./search/index.js";
import type { DesignHandle } from "./studio/context.js";

export type JsonObject = Record<string, unknown>;

/** What a tool handler returns; the server turns it into MCP content. */
export interface ToolResult {
  /** Structured payload, serialised as compact JSON text. */
  json?: unknown;
  /** Free text, used instead of `json` when set. */
  text?: string;
  image?: ImageContent;
  imageFirst?: boolean;
  isError?: boolean;
}

export interface ToolContext {
  config: StudioMCPConfig;
  clients: Clients;
  resolver: NameResolver;
  presence: PresenceReporter;
  onDesignLoaded?: (design: DesignHandle) => void;
  index: OpenApiIndex;
  readOnly: boolean;
  /** Secrets to scrub from any output. */
  secrets: string[];
}

/** The MCP `annotations` a client sees in `tools/list`; independent of `mutates`, which gates `--read-only`. */
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
}

export interface ToolDefinition<TShape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  pack: string;
  title: string;
  description: string;
  inputSchema: z.ZodObject<TShape>;
  /** Whether a call with these arguments writes anything; `--read-only` refuses exactly these calls. */
  mutates: boolean | ((input: z.infer<z.ZodObject<TShape>>) => boolean);
  /** What the client is told about the tool, fixed or depending on the server's mode. */
  annotations: ToolAnnotations | ((ctx: Pick<ToolContext, "readOnly">) => ToolAnnotations);
  handler: (input: z.infer<z.ZodObject<TShape>>, ctx: ToolContext) => Promise<ToolResult>;
}

export type AnyToolDefinition = ToolDefinition<z.ZodRawShape>;

export class ToolInputError extends Error {
  constructor(message: string, public readonly details?: unknown) {
    super(message);
    this.name = "ToolInputError";
  }
}

export class VersionConflictError extends Error {
  constructor(public readonly expected: number, public readonly current: number | undefined) {
    super(`Design was modified by another session: expected version ${expected}, current is ${current ?? "unknown"}. Inspect the changes before submitting a revised edit.`);
    this.name = "VersionConflictError";
  }
}
