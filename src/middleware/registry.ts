/**
 * Pack-gated tool registry and the per-call middleware pipeline:
 *
 *   aliases -> schema validation -> read-only policy -> name resolution
 *   -> schema validation again -> handler -> redaction -> bounded output
 *
 * Validation and the read-only gate run before any lookup, so a malformed or
 * refused call costs no request; the second validation re-reads the
 * arguments resolution rewrote (names to ids, the design's project).
 *
 * Tools belong to a pack; the `core` pack is enabled by default. A tool
 * declares whether a call mutates, either as a constant or as a predicate
 * over the validated input, so `--read-only` can refuse exactly the calls
 * that would write.
 */
import { z } from "zod";
import { ApiError } from "../client/http.js";
import { redact } from "../config.js";
import { isStudioContext } from "../studio/deep-link.js";
import { type AnyToolDefinition, type ToolContext, ToolInputError, type ToolResult, VersionConflictError } from "../types.js";
import { applyArgumentAliases, describeUnknownKeys, type JsonSchemaLike } from "./argument-aliases.js";
import { boundOutput, type SpilledOutput } from "./bounded-output.js";
import { renewPresence } from "./presence.js";

export interface RegistryOptions {
  enabledPacks?: string[];
  readOnly?: boolean;
  maxInlineBytes?: number;
}

export interface DispatchOutcome {
  image?: ToolResult["image"];
  imageFirst?: boolean;
  text: string;
  isError: boolean;
  spilled?: SpilledOutput;
  resolved?: Record<string, { from: string; to: string }>;
}

export interface ToolListing {
  name: string;
  title: string;
  description: string;
  pack: string;
  inputSchema: Record<string, unknown>;
}

const RESOLVABLE_KEYS = ["org_id", "project_id", "design_id", "site_id"] as const;

export class MCPToolRegistry {
  private readonly tools = new Map<string, AnyToolDefinition>();
  private readonly enabledPacks: Set<string>;
  readonly readOnly: boolean;
  private readonly maxInlineBytes: number | undefined;

  constructor(opts: RegistryOptions = {}) {
    this.enabledPacks = new Set(opts.enabledPacks ?? ["core"]);
    this.readOnly = opts.readOnly ?? false;
    this.maxInlineBytes = opts.maxInlineBytes;
  }

  register(tool: AnyToolDefinition): this {
    if (this.tools.has(tool.name)) throw new Error(`Tool '${tool.name}' is already registered`);
    this.tools.set(tool.name, tool);
    return this;
  }

  setPackEnabled(pack: string, enabled: boolean): void {
    if (enabled) this.enabledPacks.add(pack);
    else this.enabledPacks.delete(pack);
  }

  packs(): string[] {
    return [...new Set([...this.tools.values()].map((t) => t.pack))].sort();
  }

  get(name: string): AnyToolDefinition | undefined {
    const tool = this.tools.get(name);
    return tool && this.enabledPacks.has(tool.pack) ? tool : undefined;
  }

  list(): AnyToolDefinition[] {
    return [...this.tools.values()].filter((t) => this.enabledPacks.has(t.pack)).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The exact tool definitions a client sees in `tools/list`, for size budgeting. */
  listings(): ToolListing[] {
    return this.list().map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      pack: t.pack,
      inputSchema: jsonSchemaOf(t),
    }));
  }

  isMutating(tool: AnyToolDefinition, input: unknown): boolean {
    return typeof tool.mutates === "function" ? tool.mutates(input as never) : tool.mutates;
  }

  async dispatch(name: string, rawArgs: unknown, ctx: ToolContext): Promise<DispatchOutcome> {
    const tool = this.get(name);
    if (!tool) {
      return this.finish(name, { json: { error: "unknown_tool", message: `Unknown tool: ${name}`, available: this.list().map((t) => t.name) }, isError: true }, ctx);
    }
    const schema = jsonSchemaOf(tool) as JsonSchemaLike;
    const args = rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {};

    const aliased = applyArgumentAliases(args, schema);
    if (aliased.unknown.length > 0) {
      return this.finish(name, { json: { error: "invalid_params", message: describeUnknownKeys(name, aliased.unknown, schema), rewritten: aliased.rewritten }, isError: true }, ctx);
    }

    const first = tool.inputSchema.safeParse(aliased.args);
    if (!first.success) return this.finish(name, invalidParams(name, first.error, aliased.rewritten), ctx);
    if (this.readOnly && this.isMutating(tool, first.data)) {
      return this.finish(name, { json: { error: "read_only", message: `Tool '${name}' would modify Studio data, and this server runs with --read-only. Re-run without --read-only, or pass dry_run: true where the tool supports it.` }, isError: true }, ctx);
    }

    if (ctx.config.orgId && !aliased.args.org_id && "org_id" in tool.inputSchema.shape
        && aliased.args.view !== "workspaces" && (name !== "studio_search" || aliased.args.scope === "catalog")) {
      aliased.args.org_id = ctx.config.orgId;
    }
    const resolved: Record<string, { from: string; to: string }> = {};
    try {
      for (const key of RESOLVABLE_KEYS) {
        const value = aliased.args[key];
        if (typeof value !== "string" || value.length === 0) continue;
        const kind = key.replace(/_id$/, "") as "org" | "project" | "design" | "site";
        const hit = await ctx.resolver.resolve(kind, value, {
          orgId: stringOr(aliased.args.org_id, ctx.config.orgId),
          projectId: stringOr(aliased.args.project_id, ctx.config.projectId),
        });
        if (hit.id !== value) {
          resolved[key] = { from: value, to: hit.id };
          aliased.args[key] = hit.id;
        }
        if (kind === "design" && hit.projectId && typeof aliased.args.project_id !== "string") aliased.args.project_id = hit.projectId;
        if (kind === "project" && hit.orgId && typeof aliased.args.org_id !== "string") aliased.args.org_id = hit.orgId;
      }
    } catch (err) {
      return this.finish(name, errorResult(err, ctx), ctx);
    }

    const parsed = tool.inputSchema.safeParse(aliased.args);
    if (!parsed.success) return this.finish(name, invalidParams(name, parsed.error, aliased.rewritten), ctx);

    // A tool can spend multiple presence TTLs waiting on services. Scope
    // renewal to this invocation, including concurrent calls on other designs.
    const { tab, view, surface, cabinet_id } = aliased.args;
    const context = view === "cabinet" ? "controls" : tab ?? view;
    let renewal: NodeJS.Timeout | undefined;
    const callContext: ToolContext = {
      ...ctx,
      onDesignLoaded(design) {
        if (renewal || ctx.presence.disabledReason) return;
        renewal = renewPresence(ctx.presence, {
          designId: design.id, orgId: design.orgId, projectId: design.projectId, tool: name, caption: name,
          place: {
            site: design.siteVrn, context: isStudioContext(context) ? context : undefined,
            cabinet: typeof cabinet_id === "string" ? cabinet_id : undefined,
            surface: typeof surface === "string" ? surface : undefined,
          },
        });
      },
    };
    try {
      const result = await tool.handler(parsed.data as never, callContext);
      const outcome = this.finish(name, result, ctx);
      if (Object.keys(resolved).length > 0) outcome.resolved = resolved;
      return outcome;
    } catch (err) {
      return this.finish(name, errorResult(err, ctx), ctx);
    } finally {
      clearInterval(renewal);
    }
  }

  private finish(name: string, result: ToolResult, ctx: ToolContext): DispatchOutcome {
    const bounded = boundOutput({ json: result.json, text: result.text } as { json?: unknown; text?: string }, {
      artifactDir: ctx.config.artifactDir,
      label: name,
      redact: (text) => redact(text, ctx.secrets),
      ...(this.maxInlineBytes !== undefined ? { maxBytes: this.maxInlineBytes } : {}),
    });
    const outcome: DispatchOutcome = { text: bounded.text, isError: result.isError === true };
    if (result.image) outcome.image = result.image;
    if (result.imageFirst) outcome.imageFirst = true;
    if (bounded.spilled) outcome.spilled = bounded.spilled;
    return outcome;
  }
}

function invalidParams(name: string, error: z.ZodError, rewritten: unknown): ToolResult {
  const issues = error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  return { json: { error: "invalid_params", message: `Invalid parameters for tool '${name}': ${issues.join("; ")}`, issues, rewritten }, isError: true };
}

function stringOr(value: unknown, fallback: string | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function errorResult(err: unknown, ctx: Pick<ToolContext, "secrets">): ToolResult {
  if (err instanceof ApiError) {
    return {
      json: {
        error: err.code ?? (err.status === 0 ? "network_error" : `http_${err.status}`),
        status: err.status,
        service: err.service,
        message: redact(err.message, ctx.secrets),
        ...(err.body && typeof err.body === "object" ? { body: err.body } : {}),
      },
      isError: true,
    };
  }
  if (err instanceof VersionConflictError) {
    return {
      isError: true,
      json: {
        error: "studio.version_conflict", status: 409, message: err.message,
        expected_version: err.expected, current_version: err.current,
      },
    };
  }
  if (err instanceof ToolInputError) {
    return { json: { error: "invalid_params", message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) }, isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { json: { error: "tool_failed", message: redact(message, ctx.secrets) }, isError: true };
}

const schemaCache = new WeakMap<AnyToolDefinition, Record<string, unknown>>();

export function jsonSchemaOf(tool: AnyToolDefinition): Record<string, unknown> {
  let cached = schemaCache.get(tool);
  if (!cached) {
    cached = z.toJSONSchema(tool.inputSchema, { target: "draft-7", io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    delete cached.$schema;
    schemaCache.set(tool, cached);
  }
  return cached;
}
