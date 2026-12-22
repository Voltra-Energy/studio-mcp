/**
 * Protocol-agnostic server assembly. A transport (stdio, Worker fetch)
 * creates one of these and connects it; the server itself knows nothing
 * about how bytes arrive.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, type ImageContent, ListToolsRequestSchema, type TextContent } from "@modelcontextprotocol/sdk/types.js";
import { type Clients, createClients, type FetchLike, MCP_VERSION, upgradeAdvisory } from "./client/http.js";
import { ApiLookups } from "./client/lookups.js";
import { type ConfigOverrides, loadConfig, type StudioMCPConfig, secretsOf } from "./config.js";
import { type Lookups, NameResolver } from "./middleware/name-resolver.js";
import { NoopPresenceReporter, type PresenceReporter, StudioPresenceReporter } from "./middleware/presence.js";
import { MCPToolRegistry, type RegistryOptions } from "./middleware/registry.js";
import { loadIndex, type OpenApiIndex } from "./search/index.js";
import { coreTools } from "./tools/index.js";
import type { AnyToolDefinition, ToolContext } from "./types.js";

export const SERVER_NAME = "voltra-studio-mcp";
export const SERVER_VERSION = MCP_VERSION;

export interface StudioMCPServerOptions extends ConfigOverrides {
  config?: StudioMCPConfig;
  tools?: AnyToolDefinition[];
  fetch?: FetchLike;
  lookups?: Lookups;
  presence?: PresenceReporter | false;
  index?: OpenApiIndex;
  indexPath?: string;
  registry?: Omit<RegistryOptions, "readOnly" | "enabledPacks">;
  log?: (line: string) => void;
}

export const INSTRUCTIONS = [
  "Use studio_inspect (workspaces → projects → sites → summary) to find ids. Return studio_url for review.",
  "For site design follow Probe → Tag Baseline → Build → Visual Verify → Validate → Simulate → Fork & Compare → Improve.",
  'Before placing buildings or solar, use studio_inspect(view: "site_probe", lat, lng, radius_m) to examine satellite imagery, DSM terrain, flux and roof faces.',
  'Tag the reviewed baseline and milestones with studio_mutate(design_id, tab: "tags", operations: [{op: "tag_version", slug, version}]).',
  "Build in stages. Preview with dry_run, pin expected_version where supported and give each edit a concise change_summary.",
  "Re-probe with design_id after placement. Check the satellite overlay for alignment. Report unavailable imagery or checks explicitly.",
  'After every major stage run studio_analyze(action: "validate", design_id). Review coverage_gaps and fix critical/high repair_backlog items before continuing.',
  'Use studio_analyze(action: "simulate", design_id, force: true) after changes. Read pending runs with run_id. In read-only mode omit force and config to read stored results.',
  'Before bold experiments fork_option from a tag. Validate and simulate each fork under matching assumptions, then use studio_analyze(action: "compare_options", design_ids) to weigh health, KPIs and estimates. Improve and recheck.',
  "Use studio_search for operations, hardware and control profiles, studio_execute for other API calls, and studio_export for local deliverables.",
].join("\n");

export class StudioMCPServer {
  readonly config: StudioMCPConfig;
  readonly clients: Clients;
  readonly registry: MCPToolRegistry;
  readonly resolver: NameResolver;
  readonly presence: PresenceReporter;
  readonly index: OpenApiIndex;
  readonly context: ToolContext;
  readonly mcp: Server;
  private upgradeReported = false;

  constructor(opts: StudioMCPServerOptions = {}) {
    this.config = opts.config ?? loadConfig(opts);
    // The SDK learns clientInfo only on initialize, after client construction.
    this.clients = createClients(this.config, opts.fetch, () => this.mcp.getClientVersion()?.name);
    this.index = opts.index ?? loadIndex(opts.indexPath);
    this.resolver = new NameResolver(opts.lookups ?? new ApiLookups(this.clients));
    this.presence =
      opts.presence === false
        ? new NoopPresenceReporter()
        : opts.presence ?? new StudioPresenceReporter(this.clients.studio, { readOnly: this.config.readOnly, onError: (m) => opts.log?.(`presence: ${m}`) });
    this.registry = new MCPToolRegistry({ enabledPacks: this.config.packs, readOnly: this.config.readOnly, ...(opts.registry ?? {}) });
    for (const tool of opts.tools ?? coreTools()) this.registry.register(tool);
    this.context = {
      config: this.config,
      clients: this.clients,
      resolver: this.resolver,
      presence: this.presence,
      index: this.index,
      readOnly: this.config.readOnly,
      secrets: secretsOf(this.config),
    };

    this.mcp = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
    this.mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.listTools() }));
    this.mcp.setRequestHandler(CallToolRequestSchema, async (req) => this.callTool(req.params.name, req.params.arguments ?? {}));
  }

  listTools(): { name: string; title: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }[] {
    return this.registry.listings().map((t) => {
      const def = this.registry.get(t.name)!;
      const hints = typeof def.annotations === "function" ? def.annotations(this.context) : def.annotations;
      return {
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: { type: "object", ...t.inputSchema },
        annotations: { title: t.title, readOnlyHint: hints.readOnlyHint, destructiveHint: hints.destructiveHint, openWorldHint: true },
      };
    });
  }

  async callTool(name: string, args: unknown): Promise<{ content: (TextContent | ImageContent)[]; isError?: boolean }> {
    const advisory: { warning?: string } = {};
    const outcome = await upgradeAdvisory.run(advisory, () => this.registry.dispatch(name, args, this.context));
    const content: (TextContent | ImageContent)[] = [{ type: "text", text: outcome.text }];
    if (outcome.image) {
      if (outcome.imageFirst) content.unshift(outcome.image);
      else content.push(outcome.image);
    }
    if (advisory.warning && !this.upgradeReported) {
      this.upgradeReported = true;
      content.push({ type: "text", text: advisory.warning });
    }
    return { content, ...(outcome.isError ? { isError: true } : {}) };
  }

  async close(): Promise<void> {
    await this.presence.close();
    await this.mcp.close();
  }
}

export function createStudioMCPServer(opts: StudioMCPServerOptions = {}): StudioMCPServer {
  return new StudioMCPServer(opts);
}
